import { createHash } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { WebSocketServer, type WebSocket } from 'ws';
import { GameHost, type Connection } from '../game/GameHost';
import { DEFAULT_PORT, PROTOCOL_VERSION } from '../shared/constants';
import { MAP_IDS } from '../shared/map/maps';
import { initPhysics } from '../shared/sim/physics';
import { Accounts } from './Accounts';
import { Gate } from './Gate';
import { Lobby } from '../game/Lobby';

let stopping = false;
/** Longest wait between two rounds of the main loop, in the last 5 to 10 seconds. Above about 15 ms, matches stutter. */
let lag = 0;
let lagBefore = 0;

const env = (k: string, d: number): number => {
  const v = Number(process.env[k]);
  return process.env[k] !== undefined && Number.isFinite(v) ? v : d;
};
const PORT = env('PORT', DEFAULT_PORT);
const HOST = process.env.HOST ?? '0.0.0.0';
const DIST = resolve(fileURLToPath(new URL('.', import.meta.url)), process.env.STATIC_DIR ?? '../dist');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.wasm': 'application/wasm', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.bin': 'application/octet-stream', '.hdr': 'application/octet-stream',
  '.ogg': 'audio/ogg', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.woff2': 'font/woff2',
};

/** Where progress is kept: a "data" folder where the server was started, unless told otherwise. */
const accounts = new Accounts(resolve(process.env.DATA_DIR ?? 'data', 'accounts.json'));
await initPhysics();
// The first match on a map works out where bots can walk, which takes up to a second. Do it now, while nobody is playing.
for (const map of MAP_IDS) {
  const trial = await GameHost.create({ map, teamSize: 5, bots: true, seed: 1, difficulty: 0.5 });
  for (let i = 0; i < 300; i++) trial.match.step();
  trial.dispose();
}
const lobby = new Lobby({
  teamSize: Math.min(5, Math.max(1, env('TEAM_SIZE', 5))),
  bots: process.env.BOTS !== '0',
  difficulty: env('BOT_DIFFICULTY', 0.5),
  wait: Math.max(0, env('QUEUE_WAIT', 15)),
  maxMatches: Math.max(1, env('MAX_MATCHES', 6)),
}, accounts);

/** Compressed copies of text files, made on first request. The game's code shrinks to about a third. */
const packed = new Map<string, Promise<Buffer>>();
const squeeze = promisify<Buffer, Buffer>(gzip);
const etagOf = (file: string): string => {
  const s = statSync(file);
  return `"${s.size.toString(36)}-${Math.floor(s.mtimeMs).toString(36)}-${createHash('sha1').update(file).digest('hex').slice(0, 6)}"`;
};

/** Serves the production client build. In development Vite does this instead. */
const http = createServer((req, res) => {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'same-origin');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' }).end();
    return;
  }
  if (req.url === '/health') {
    // Counts only: nothing here says who is playing or how to get into a lobby.
    const body = { status: stopping ? 'stopping' : 'ok', protocol: PROTOCOL_VERSION, uptime: Math.round(process.uptime()), connections: gate.size, lagMs: Math.round(Math.max(lag, lagBefore)), memoryMB: Math.round(process.memoryUsage().rss / 1048576), ...lobby.status };
    res.writeHead(stopping ? 503 : 200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
    return;
  }
  let path: string;
  try {
    path = normalize(decodeURIComponent((req.url ?? '/').split('?')[0]));
  } catch {
    res.writeHead(400).end();
    return;
  }
  const file = join(DIST, path.endsWith('/') || path.endsWith(sep) ? join(path, 'index.html') : path);
  if (!file.startsWith(DIST + sep) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
    return;
  }
  const type = MIME[extname(file)] ?? 'application/octet-stream';
  const head: Record<string, string> = {
    'content-type': type,
    // Vite puts a hash of the content in these names, so they never change.
    'cache-control': /-[\w-]{8}\.\w+$/.test(file) ? 'public, max-age=31536000, immutable' : 'no-cache',
    etag: etagOf(file),
  };
  if (req.headers['if-none-match'] === head.etag) {
    res.writeHead(304, head).end();
    return;
  }
  if (/^(text|application\/(json|wasm))/.test(type) && /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) {
    // On a worker thread: compressing megabytes here would freeze every match for a moment.
    let body = packed.get(head.etag);
    if (!body) packed.set(head.etag, (body = readFile(file).then((b) => squeeze(b))));
    body.then((b) => res.writeHead(200, { ...head, 'content-encoding': 'gzip', vary: 'accept-encoding' }).end(b), () => res.writeHead(500).end());
    return;
  }
  res.writeHead(200, head);
  createReadStream(file).pipe(res);
});

/** Sites allowed to connect, comma separated. Unset allows any. */
const ORIGINS = process.env.ALLOWED_ORIGINS?.split(',').map((s) => s.trim());
const gate = new Gate({
  perAddress: Math.max(1, env('MAX_PER_ADDRESS', 10)),
  total: Math.max(1, env('MAX_CONNECTIONS', 200)),
  perMinute: Math.max(1, env('CONNECTS_PER_MINUTE', 30)),
});
/** Behind a reverse proxy every socket has the proxy's address; TRUST_PROXY=1 reads the one it reports instead. */
const addressOf = (req: IncomingMessage): string =>
  (process.env.TRUST_PROXY === '1' ? String(req.headers['x-forwarded-for'] ?? '').split(',').pop()?.trim() : '') || (req.socket.remoteAddress ?? '');

const wss = new WebSocketServer({
  server: http, path: '/ws', maxPayload: 4096,
  verifyClient: ({ origin, req }: { origin: string; req: IncomingMessage }, answer: (ok: boolean, code?: number) => void) => {
    const refusal = stopping ? 503 : ORIGINS && !ORIGINS.includes(origin) ? 403 : gate.check(addressOf(req), performance.now());
    if (refusal) answer(false, refusal);
    else answer(true);
  },
});
wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
  const address = addressOf(req);
  gate.enter(address);
  ws.binaryType = 'nodebuffer';
  const conn: Connection = {
    // Snapshots are disposable: skip them for a client that is not draining its socket.
    sendBinary: (d) => {
      if (ws.readyState === ws.OPEN && ws.bufferedAmount < 256 * 1024) ws.send(d);
    },
    sendText: (d) => {
      // These cannot be skipped, so a client this far behind is beyond catching up.
      if (ws.bufferedAmount > 2 * 1024 * 1024) ws.terminate();
      else if (ws.readyState === ws.OPEN) ws.send(d);
    },
    close: () => ws.close(1008, 'Closed by the server'),
  };
  lobby.connect(conn);
  awake.add(ws);
  ws.on('pong', () => awake.add(ws));
  ws.on('message', (data, isBinary) => {
    const buf = data as Buffer;
    if (isBinary) lobby.onBinary(conn, buf);
    else lobby.onText(conn, buf.toString('utf8'));
  });
  ws.on('close', () => {
    lobby.disconnect(conn);
    gate.leave(address);
  });
  ws.on('error', () => ws.close());
});

/** A computer that loses its network says no goodbye. Anyone who misses a whole round of pings is gone. */
const awake = new WeakSet<WebSocket>();
setInterval(() => {
  gate.sweep(performance.now());
  lagBefore = lag;
  lag = 0;
  for (const ws of wss.clients) {
    if (!awake.has(ws)) ws.terminate();
    else {
      awake.delete(ws);
      ws.ping();
    }
  }
}, 5000);

let last = performance.now();
setInterval(() => {
  const now = performance.now();
  lag = Math.max(lag, now - last);
  last = now;
  lobby.pump(now);
}, 2);
http.listen(PORT, HOST, () => {
  console.log(`Fuseline server on http://localhost:${PORT} (ws path /ws, 64 Hz, bots ${process.env.BOTS !== '0' ? 'on' : 'off'})`);
  if (!existsSync(join(DIST, 'index.html'))) console.log('No client build found. Run "npm run build", or use "npm run dev".');
});
/** Says goodbye, saves, and goes. Nobody loses rating for a match the server ended. */
const stop = (): void => {
  if (stopping) return;
  stopping = true;
  for (const ws of wss.clients) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: 'error', msg: 'The server is restarting. Please join again in a minute.' }));
    ws.close(1001, 'Restarting');
  }
  accounts.flush();
  http.close();
  // Time for the goodbyes to arrive.
  setTimeout(() => {
    accounts.flush();
    process.exit(0);
  }, 500);
};
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, stop);
// The state can no longer be trusted: keep what people earned, and let whatever runs the server start it again.
process.on('uncaughtException', (e) => {
  console.error('Stopping after an unexpected fault:', e);
  accounts.flush();
  process.exit(1);
});

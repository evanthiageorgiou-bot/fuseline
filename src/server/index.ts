import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { GameHost, type Connection } from '../game/GameHost';
import { DEFAULT_PORT } from '../shared/constants';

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

const host = await GameHost.create({
  teamSize: Math.min(5, Math.max(1, env('TEAM_SIZE', 5))),
  bots: process.env.BOTS !== '0',
  seed: Date.now() >>> 0,
  difficulty: env('BOT_DIFFICULTY', 0.5),
});

/** Serves the production client build. In development Vite does this instead. */
const http = createServer((req, res) => {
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
  res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(res);
});

const wss = new WebSocketServer({ server: http, path: '/ws', maxPayload: 4096 });
wss.on('connection', (ws: WebSocket) => {
  ws.binaryType = 'nodebuffer';
  const conn: Connection = {
    // Snapshots are disposable: skip them for a client that is not draining its socket.
    sendBinary: (d) => {
      if (ws.readyState === ws.OPEN && ws.bufferedAmount < 256 * 1024) ws.send(d);
    },
    sendText: (d) => {
      if (ws.readyState === ws.OPEN) ws.send(d);
    },
  };
  host.connect(conn);
  ws.on('message', (data, isBinary) => {
    const buf = data as Buffer;
    if (isBinary) host.onBinary(conn, buf);
    else host.onText(conn, buf.toString('utf8'));
  });
  ws.on('close', () => host.disconnect(conn));
  ws.on('error', () => ws.close());
});

setInterval(() => host.pump(performance.now()), 2);
http.listen(PORT, HOST, () => {
  console.log(`Fuseline server on http://localhost:${PORT} (ws path /ws, 64 Hz, bots ${host.match.opts.bots ? 'on' : 'off'})`);
  if (!existsSync(join(DIST, 'index.html'))) console.log('No client build found. Run "npm run build", or use "npm run dev".');
});

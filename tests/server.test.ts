import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { Gate } from '../src/server/Gate';
import { PROTOCOL_VERSION } from '../src/shared/constants';
import type { ServerMsg } from '../src/shared/net/protocol';

describe('who may connect', () => {
  it('limits open connections per address and altogether', () => {
    const g = new Gate({ perAddress: 2, total: 3, perMinute: 100 });
    const join = (a: string): number => {
      const no = g.check(a, 0);
      if (!no) g.enter(a);
      return no;
    };
    expect([join('1.1.1.1'), join('1.1.1.1'), join('1.1.1.1')]).toEqual([0, 0, 429]);
    expect([join('2.2.2.2'), join('3.3.3.3')]).toEqual([0, 503]);
    g.leave('1.1.1.1');
    expect(join('3.3.3.3')).toBe(0);
  });
  it('slows down whoever connects over and over, such as to guess lobby codes, and forgives them later', () => {
    const g = new Gate({ perAddress: 10, total: 100, perMinute: 30 });
    let guesses = 0;
    for (let ms = 0; ms < 3_600_000; ms += 100) if (!g.check('1.1.1.1', ms)) guesses++;
    // 31 characters in 5 places. At this pace one address needs almost two years to try them all, and a lobby is gone in minutes.
    expect(guesses).toBeLessThan(30 * 61);
    expect(g.check('2.2.2.2', 3_600_000)).toBe(0);
    expect(g.check('1.1.1.1', 3_700_000)).toBe(0);
  });
  it('counts all addresses of one IPv6 network together, and IPv4 written either way', () => {
    expect(Gate.group('2001:db8:1:2:aaaa::1')).toBe(Gate.group('2001:0db8:0001:2::ffff'));
    expect(Gate.group('2001:db8:1:3::1')).not.toBe(Gate.group('2001:db8:1:2::1'));
    expect(Gate.group('::ffff:10.0.0.1')).toBe('10.0.0.1');
    expect(Gate.group('::1')).toBe('0:0:0:0');
  });
  it('forgets addresses that are gone', () => {
    const g = new Gate({ perAddress: 1, total: 5, perMinute: 30 });
    for (let i = 0; i < 500; i++) g.check(`10.0.${i >> 8}.${i & 255}`, 0);
    g.sweep(61_000);
    expect((g as unknown as { visitors: Map<string, unknown> }).visitors.size).toBe(0);
  });
});

describe('the running server', () => {
  let kid: ChildProcess;
  let port = 0;
  let dir = '';
  let log = '';
  const url = (): string => `ws://127.0.0.1:${port}/ws`;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'fuseline-'));
    port = await new Promise<number>((done) => {
      const s = createServer().listen(0, '127.0.0.1', () => {
        const a = s.address();
        s.close(() => done(typeof a === 'object' && a ? a.port : 0));
      });
    });
    kid = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], {
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dir, QUEUE_WAIT: '0', MAX_PER_ADDRESS: '3', CONNECTS_PER_MINUTE: '14', ALLOWED_ORIGINS: 'https://game.example' },
    });
    const say = (d: Buffer): void => void (log += d.toString());
    kid.stdout?.on('data', say);
    kid.stderr?.on('data', say);
    for (let i = 0; i < 150 && !log.includes('Fuseline server'); i++) await new Promise((r) => setTimeout(r, 100));
  }, 20_000);
  afterAll(() => {
    kid.kill('SIGKILL');
    rmSync(dir, { recursive: true });
  });
  /** Resolves with the open socket and its messages, or with the HTTP status it was refused with. */
  const dial = (origin = 'https://game.example'): Promise<{ ws: WebSocket; got: ServerMsg[] } | number> =>
    new Promise((done) => {
      const ws = new WebSocket(url(), { origin });
      const got: ServerMsg[] = [];
      ws.on('message', (d, bin) => void (bin || got.push(JSON.parse((d as Buffer).toString()) as ServerMsg)));
      ws.on('open', () => done({ ws, got }));
      ws.on('unexpected-response', (_, res) => done(res.statusCode ?? 0));
      ws.on('error', () => {});
    });
  const health = async () => {
    const r = await fetch(`http://127.0.0.1:${port}/health`);
    return { code: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  const until = async (ok: () => boolean): Promise<void> => {
    for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 50));
    expect(ok()).toBe(true);
  };

  it('reports its health without naming anyone, and refuses anything but reading', async () => {
    const { code, body } = await health();
    expect(code).toBe(200);
    expect(body).toMatchObject({ status: 'ok', protocol: PROTOCOL_VERSION, players: 0, matches: 0 });
    expect(Object.values(body).every((v) => typeof v === 'number' || v === 'ok')).toBe(true);
    expect((await fetch(`http://127.0.0.1:${port}/health`, { method: 'POST' })).status).toBe(405);
    expect((await fetch(`http://127.0.0.1:${port}/..%2f..%2fpackage.json`)).status).toBe(404);
  });
  it('turns away other websites, too many connections, oversized messages and rapid reconnecting, then stops cleanly', { timeout: 30_000 }, async () => {
    expect(await dial('https://evil.example')).toBe(403);
    const open = [await dial(), await dial(), await dial()];
    expect(open.every((c) => typeof c === 'object')).toBe(true);
    expect(await dial()).toBe(429);
    const [a, b, c] = open as Array<{ ws: WebSocket; got: ServerMsg[] }>;

    // Junk and a name that cannot be turned into text: this connection may suffer, the server may not.
    a.ws.send(Buffer.from([1, 255, 0]));
    a.ws.send('{"t":"join","v":' + PROTOCOL_VERSION + ',"name":{"toString":1}}');
    b.ws.send('x'.repeat(5000));
    await until(() => b.ws.readyState === WebSocket.CLOSED);
    c.ws.send(JSON.stringify({ t: 'join', v: PROTOCOL_VERSION, name: 'c', team: 0, lobby: '' }));
    await until(() => c.got.some((m) => m.t === 'lobby'));
    expect((await health()).body).toMatchObject({ status: 'ok', lobbies: 1, connections: 2 });

    const results: unknown[] = [];
    for (let i = 0; i < 14; i++) {
      const x = await dial();
      results.push(typeof x);
      if (typeof x === 'object') {
        x.ws.close();
        await new Promise((r) => setTimeout(r, 60));
      }
    }
    expect(results.at(-1)).toBe('number');

    const gone = new Promise<number | null>((done) => kid.once('exit', (code) => done(code)));
    kid.kill('SIGTERM');
    expect(await gone).toBe(0);
    expect(c.got.at(-1)).toMatchObject({ t: 'error', msg: expect.stringContaining('restarting') as string });
    expect(log).not.toMatch(/fault|Error/);
  });
});

import { MAX_PLAYERS, PROTOCOL_VERSION, SNAPSHOT_EVERY, TICK_MS, TICK_RATE } from '../shared/constants';
import { SALTWORKS } from '../shared/map/saltworks';
import { decodeInput, encodeSnapshot } from '../shared/net/codec';
import type { ClientMsg, ServerMsg } from '../shared/net/protocol';
import { initPhysics, PhysicsWorld } from '../shared/sim/physics';
import { Team } from '../shared/types';
import { Match, type MatchOptions } from './Match';

/** One connected client, whatever the transport. */
export interface Connection {
  sendBinary(data: Uint8Array<ArrayBuffer>): void;
  sendText(data: string): void;
}
interface Client {
  conn: Connection;
  playerId: number;
}

/** Binds a Match to a set of connections. The Node server and the offline worker both run this class. */
export class GameHost {
  private readonly clients = new Map<Connection, Client>();
  /** Smoothed cost of one simulation tick in milliseconds. */
  tickMs = 0;
  paused = false;
  private last = 0;
  private acc = 0;

  private constructor(readonly match: Match) {}

  static async create(opts: MatchOptions): Promise<GameHost> {
    await initPhysics();
    return new GameHost(new Match(new PhysicsWorld(SALTWORKS), opts));
  }

  connect(conn: Connection): void {
    this.clients.set(conn, { conn, playerId: 0 });
  }
  disconnect(conn: Connection): void {
    const c = this.clients.get(conn);
    if (c?.playerId) this.match.removeHuman(c.playerId);
    this.clients.delete(conn);
  }

  onBinary(conn: Connection, data: Uint8Array): void {
    const c = this.clients.get(conn);
    if (!c?.playerId) return;
    const cmds = decodeInput(data);
    if (cmds) this.match.pushInput(c.playerId, cmds);
  }

  onText(conn: Connection, text: string): void {
    const c = this.clients.get(conn);
    if (!c || text.length > 2048) return;
    let m: ClientMsg;
    try {
      m = JSON.parse(text) as ClientMsg;
    } catch {
      return;
    }
    if (typeof m !== 'object' || m === null) return;
    switch (m.t) {
      case 'join': {
        if (c.playerId) return;
        if (m.v !== PROTOCOL_VERSION) return this.send(conn, { t: 'error', msg: 'This client is out of date. Reload the page.' });
        const name = String(m.name ?? '').replace(/[^\p{L}\p{N} _.-]/gu, '').trim().slice(0, 16) || 'Player';
        const p = this.match.addHuman(name, m.team === Team.T || m.team === Team.CT ? m.team : Team.None);
        if (!p) return this.send(conn, { t: 'error', msg: `The server is full (${MAX_PLAYERS} players).` });
        c.playerId = p.id;
        this.send(conn, { t: 'welcome', id: p.id, tick: this.match.tick, v: PROTOCOL_VERSION, bots: this.match.opts.bots ? 1 : 0 });
        this.send(conn, { t: 'roster', list: this.match.roster() });
        // Late joiners still need to see smoke that is already out.
        const smokes = this.match.grenades.smokes.map((s) => ({ k: 'smoke' as const, pos: s.pos, until: s.until }));
        if (smokes.length) this.send(conn, { t: 'events', tick: this.match.tick, list: smokes });
        return;
      }
      case 'buy':
        // The answer goes back so the client only celebrates purchases that happened.
        if (c.playerId && typeof m.item === 'string') this.match.emitTo(c.playerId, { k: 'buy', ok: this.match.buy(c.playerId, m.item) });
        return;
      case 'ping': {
        const p = this.match.players.get(c.playerId);
        if (p && Number.isFinite(m.rtt)) p.ping = Math.max(0, Math.min(999, Math.round(m.rtt)));
        this.send(conn, { t: 'pong', at: Number(m.at) || 0, tickMs: this.tickMs });
      }
    }
  }

  private send(conn: Connection, m: ServerMsg): void {
    conn.sendText(JSON.stringify(m));
  }

  /** Runs however many fixed ticks have come due. Call as often as you like. */
  pump(now: number): void {
    if (this.last === 0) this.last = now;
    // After a long stall, drop the backlog instead of spiralling.
    this.acc = Math.min(this.acc + now - this.last, TICK_MS * 8);
    this.last = now;
    if (this.paused) {
      this.acc = 0;
      return;
    }
    while (this.acc >= TICK_MS) {
      this.acc -= TICK_MS;
      this.tick();
    }
  }

  private tick(): void {
    const { match } = this;
    const t0 = performance.now();
    match.step();
    this.tickMs += (performance.now() - t0 - this.tickMs) * 0.05;

    const { all, direct } = match.drainEvents();
    const shared = all.length ? JSON.stringify({ t: 'events', tick: match.tick, list: all } satisfies ServerMsg) : null;
    const roster = match.rosterDirty || match.tick % TICK_RATE === 0 ? JSON.stringify({ t: 'roster', list: match.roster() } satisfies ServerMsg) : null;
    match.rosterDirty = false;
    for (const c of this.clients.values()) {
      if (!c.playerId) continue;
      if (roster) c.conn.sendText(roster);
      if (shared) c.conn.sendText(shared);
      const mine = direct.get(c.playerId);
      if (mine) this.send(c.conn, { t: 'events', tick: match.tick, list: mine });
      if (match.tick % SNAPSHOT_EVERY === 0) c.conn.sendBinary(encodeSnapshot(match.snapshotFor(c.playerId)));
    }
  }
}

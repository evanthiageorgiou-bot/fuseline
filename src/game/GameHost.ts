import { MAX_PLAYERS, PROTOCOL_VERSION, SNAPSHOT_EVERY, TICK_MS, TICK_RATE } from '../shared/constants';
import { MAPS, type MapId } from '../shared/map/maps';
import { decodeInput, encodeSnapshot } from '../shared/net/codec';
import { cleanName, type ClientMsg, type ServerMsg } from '../shared/net/protocol';
import { initPhysics, PhysicsWorld } from '../shared/sim/physics';
import { levelOf } from '../shared/progress';
import { Team } from '../shared/types';
import { Match, type MatchOptions } from './Match';
import { Progression, type Account } from './Progression';
import type { ServerPlayer } from './ServerPlayer';

/** One connected client, whatever the transport. */
export interface Connection {
  sendBinary(data: Uint8Array<ArrayBuffer>): void;
  sendText(data: string): void;
  /** Ends the connection. */
  close?(): void;
}

/** Messages per second each client may send, and how many it may save up. Normal play uses 64 commands and about 1 text. */
const LIMITS = { binary: { rate: 100, burst: 240 }, text: { rate: 12, burst: 40 } } as const;
interface Client {
  conn: Connection;
  playerId: number;
  account: Account | null;
  allowance: { binary: number; text: number };
}

/** Binds a Match to a set of connections. The Node server and the offline worker both run this class. */
export class GameHost {
  private readonly clients = new Map<Connection, Client>();
  /** Accounts of people whose place is being kept, by player id. */
  private readonly away = new Map<number, Account | null>();
  private readonly progress: Progression;
  /** Smoothed cost of one simulation tick in milliseconds. */
  tickMs = 0;
  paused = false;
  private last = 0;
  private acc = 0;

  private constructor(readonly match: Match, private readonly offlineAccount: Account | null, counted: boolean) {
    this.progress = new Progression(match, (id) => this.clientOf(id)?.account ?? this.away.get(id) ?? undefined, counted);
  }

  /** `account` belongs to whoever joins by message, which only happens offline. Matches that are not `counted` earn nothing. */
  static async create({ map = 'saltworks', account = null, counted = true, ...opts }: MatchOptions & { map?: MapId; account?: Account | null; counted?: boolean }): Promise<GameHost> {
    await initPhysics();
    return new GameHost(new Match(new PhysicsWorld(MAPS[map]), opts), account, counted);
  }
  dispose(): void {
    this.clients.clear();
    this.match.phys.dispose();
  }

  private clientOf(id: number): Client | undefined {
    for (const c of this.clients.values()) if (c.playerId === id) return c;
    return undefined;
  }
  teamOf(conn: Connection): Team | undefined {
    return this.match.players.get(this.clients.get(conn)?.playerId ?? 0)?.team;
  }

  /** Puts a connected client into the match. False when there is no room. */
  admit(conn: Connection, name: string, team: Team, account: Account | null): boolean {
    const c = this.clients.get(conn);
    const p = c && !c.playerId ? this.match.addHuman(name, team) : null;
    if (!c || !p) return false;
    p.level = account ? levelOf(account.profile.xp) : 1;
    this.seat(c, p, account);
    return true;
  }
  /** Tells a client who they are and what they need to know about the match so far. */
  private seat(c: Client, p: ServerPlayer, account: Account | null): void {
    const { conn } = c;
    c.playerId = p.id;
    c.account = account;
    this.send(conn, { t: 'welcome', id: p.id, tick: this.match.tick, v: PROTOCOL_VERSION, bots: this.match.opts.bots ? 1 : 0, hidden: this.match.opts.hiddenSpread ? 1 : 0 });
    this.send(conn, { t: 'roster', list: this.match.roster(p.team) });
    // Late joiners still need to see smoke that is already out.
    const smokes = this.match.grenades.smokes.map((s) => ({ k: 'smoke' as const, pos: s.pos, until: s.until }));
    if (smokes.length) this.send(conn, { t: 'events', tick: this.match.tick, list: smokes });
  }

  /** The connection dropped: keeps the player's place and returns its number, or 0 if there was none. */
  hold(conn: Connection): number {
    const c = this.clients.get(conn);
    this.clients.delete(conn);
    if (!c?.playerId) return 0;
    c.account?.save();
    this.away.set(c.playerId, c.account);
    this.match.setAway(c.playerId);
    return c.playerId;
  }
  /** Puts a connected client back in the place kept for them. */
  resume(conn: Connection, id: number): boolean {
    const c = this.clients.get(conn);
    const p = c && !c.playerId && this.away.has(id) ? this.match.comeBack(id) : null;
    if (!c || !p) return false;
    const account = this.away.get(id) ?? null;
    this.away.delete(id);
    this.seat(c, p, account);
    return true;
  }
  /** They did not come back in time. */
  release(id: number): void {
    if (!this.away.has(id)) return;
    this.progress.abandon(id);
    this.away.delete(id);
    this.match.removeHuman(id);
  }

  connect(conn: Connection): void {
    this.clients.set(conn, { conn, playerId: 0, account: null, allowance: { binary: LIMITS.binary.burst, text: LIMITS.text.burst } });
  }
  disconnect(conn: Connection): void {
    const c = this.clients.get(conn);
    if (c?.playerId) {
      this.progress.abandon(c.playerId);
      c.account?.save();
      this.match.removeHuman(c.playerId);
    }
    this.clients.delete(conn);
  }

  /** Counts a message against the client's allowance. A client that floods the server is dropped. */
  private allow(c: Client, kind: 'binary' | 'text'): boolean {
    if (c.allowance[kind]-- > 0) return true;
    this.disconnect(c.conn);
    c.conn.close?.();
    return false;
  }

  onBinary(conn: Connection, data: Uint8Array): void {
    const c = this.clients.get(conn);
    if (!c || !this.allow(c, 'binary') || !c.playerId) return;
    const cmds = decodeInput(data);
    if (cmds) this.match.pushInput(c.playerId, cmds);
  }

  onText(conn: Connection, text: string): void {
    const c = this.clients.get(conn);
    if (!c || !this.allow(c, 'text') || text.length > 2048) return;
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
        const team = m.team === Team.T || m.team === Team.CT ? m.team : Team.None;
        if (!this.admit(conn, cleanName(m.name), team, this.offlineAccount)) this.send(conn, { t: 'error', msg: `The match is full (${MAX_PLAYERS} players).` });
        return;
      }
      case 'buy':
        // The answer goes back so the client only celebrates purchases that happened.
        if (c.playerId && typeof m.item === 'string') this.match.emitTo(c.playerId, { k: 'buy', ok: this.match.buy(c.playerId, m.item) });
        return;
      case 'ping': {
        const p = this.match.players.get(c.playerId);
        if (p && Number.isFinite(m.rtt)) p.ping = Math.max(0, Math.min(999, Math.round(m.rtt)));
        this.send(conn, { t: 'pong', at: typeof m.at === 'number' ? m.at : 0, tickMs: this.tickMs });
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
    const roster = match.rosterDirty || match.tick % TICK_RATE === 0;
    match.rosterDirty = false;
    this.progress.observe(all);
    for (const id of this.progress.take()) {
      const c = this.clientOf(id);
      const p = match.players.get(id);
      if (!c?.account || !p) continue;
      p.level = levelOf(c.account.profile.xp);
      this.send(c.conn, { t: 'profile', profile: c.account.profile });
    }
    for (const c of this.clients.values()) {
      for (const k of ['binary', 'text'] as const) c.allowance[k] = Math.min(LIMITS[k].burst, c.allowance[k] + LIMITS[k].rate / TICK_RATE);
      const me = match.players.get(c.playerId);
      if (!me) continue;
      if (roster) this.send(c.conn, { t: 'roster', list: match.roster(me.team) });
      const list = all.flatMap((e) => match.visibility.filter(me, e) ?? []);
      if (list.length) this.send(c.conn, { t: 'events', tick: match.tick, list });
      const mine = direct.get(c.playerId);
      if (mine) this.send(c.conn, { t: 'events', tick: match.tick, list: mine });
      if (match.tick % SNAPSHOT_EVERY === 0) c.conn.sendBinary(encodeSnapshot(match.snapshotFor(c.playerId)));
    }
  }
}

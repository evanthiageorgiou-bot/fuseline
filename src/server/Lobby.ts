import { GameHost, type Connection } from '../game/GameHost';
import type { Account } from '../game/Progression';
import { PROTOCOL_VERSION } from '../shared/constants';
import { MAP_IDS, type MapId } from '../shared/map/maps';
import { cleanName, type ClientMsg, type ServerMsg } from '../shared/net/protocol';
import { enemyOf, Phase, Team } from '../shared/types';
import { Accounts } from './Accounts';

export interface LobbyOptions {
  teamSize: number;
  bots: boolean;
  difficulty: number;
  /** Seconds to wait for more people before starting with bots in the empty places. */
  wait: number;
  maxMatches: number;
}
type State = 'new' | 'queued' | 'loading' | 'playing' | 'gone';
interface Guest {
  conn: Connection;
  state: State;
  accountId: string;
  account: Account | null;
  since: number;
  room: Room | null;
  team: Team;
  /** Messages sent before play begins. There is only ever reason to send two. */
  texts: number;
}
interface Room {
  host: GameHost;
  map: MapId;
  /** Everyone in the match, including those still loading the map. */
  guests: Set<Guest>;
  /** The match stands still until everyone has loaded, or until this time. */
  startBy: number;
}

/** Time allowed to load a map before the place goes to someone else. */
const LOAD_MS = 60_000;
/** How long those who are ready wait for the slowest. */
const HOLD_MS = 15_000;

/**
 * Matchmaking. People queue, and are put together ten at a time by skill. Anyone who has waited long enough joins a
 * running match that still has bots in it, or starts a new one with whoever else is waiting.
 */
export class Lobby {
  readonly rooms = new Set<Room>();
  private readonly guests = new Map<Connection, Guest>();
  private now = 0;
  private lastMatch = 0;
  private opening = false;
  private nextMap = 0;

  constructor(private readonly opts: LobbyOptions, private readonly accounts: Accounts) {}

  get players(): number {
    return [...this.guests.values()].filter((g) => g.state === 'playing').length;
  }

  connect(conn: Connection): void {
    this.guests.set(conn, { conn, state: 'new', accountId: '', account: null, since: 0, room: null, team: Team.None, texts: 0 });
  }
  disconnect(conn: Connection): void {
    const g = this.guests.get(conn);
    if (!g) return;
    this.guests.delete(conn);
    g.state = 'gone';
    const { room } = g;
    if (!room) return;
    room.host.disconnect(conn);
    room.guests.delete(g);
    if (room.guests.size === 0) {
      this.rooms.delete(room);
      room.host.dispose();
    }
  }
  private drop(g: Guest, msg: string): void {
    this.send(g.conn, { t: 'error', msg });
    this.disconnect(g.conn);
    g.conn.close?.();
  }

  onBinary(conn: Connection, data: Uint8Array): void {
    const g = this.guests.get(conn);
    if (g?.state === 'playing') g.room?.host.onBinary(conn, data);
  }
  onText(conn: Connection, text: string): void {
    const g = this.guests.get(conn);
    if (!g) return;
    if (g.state === 'playing') {
      g.room?.host.onText(conn, text);
      return;
    }
    if (++g.texts > 8 || text.length > 2048) return this.drop(g, 'Too many messages.');
    let m: ClientMsg;
    try {
      m = JSON.parse(text) as ClientMsg;
    } catch {
      return;
    }
    if (typeof m !== 'object' || m === null) return;
    if (m.t === 'join' && g.state === 'new') this.join(g, m);
    else if (m.t === 'ready' && g.state === 'loading') this.admit(g);
  }

  private join(g: Guest, m: Extract<ClientMsg, { t: 'join' }>): void {
    if (m.v !== PROTOCOL_VERSION) return this.drop(g, 'This client is out of date. Reload the page.');
    const name = cleanName(m.name);
    if (typeof m.code === 'string' && /^[0-9a-f]{32}$/.test(m.code)) {
      g.accountId = Accounts.idOf(m.code);
      for (const other of this.guests.values()) if (other !== g && other.accountId === g.accountId) this.drop(other, 'You joined from another window.');
      g.account = this.accounts.open(g.accountId, name);
    } else {
      // Playable without an account, but nothing is remembered.
      g.account = { ...this.accounts.open('', name), save: () => {} };
    }
    g.state = 'queued';
    g.since = this.now;
    this.send(g.conn, { t: 'profile', profile: g.account.profile });
    this.tellQueue();
  }

  /** The map is loaded: put them in the match. */
  private admit(g: Guest): void {
    const { room, account } = g;
    if (!room || !account) return;
    room.host.connect(g.conn);
    if (!room.host.admit(g.conn, account.profile.name, g.team, account)) return this.drop(g, 'That match has filled up. Search again.');
    g.state = 'playing';
  }

  // --- Matchmaking --------------------------------------------------------------------------------------------------
  private get waiting(): Guest[] {
    return [...this.guests.values()].filter((g) => g.state === 'queued').sort((a, b) => a.since - b.since);
  }
  private skill(g: Guest): number {
    return g.account?.profile.rating ?? 1000;
  }

  private async matchmake(): Promise<void> {
    const size = this.opts.teamSize * 2;
    for (;;) {
      const queue = this.waiting;
      if (!queue.length) return;
      if (queue.length >= size && this.rooms.size < this.opts.maxMatches) {
        // Build around whoever has waited longest, with the people closest to them in skill.
        const [first, ...rest] = queue;
        rest.sort((a, b) => Math.abs(this.skill(a) - this.skill(first)) - Math.abs(this.skill(b) - this.skill(first)));
        await this.open([first, ...rest.slice(0, size - 1)]);
        continue;
      }
      const due = queue.filter((g) => this.now - g.since >= this.opts.wait * 1000);
      if (!due.length) return;
      if (this.backfill(due[0])) continue;
      if (this.rooms.size >= this.opts.maxMatches) return;
      await this.open(queue.slice(0, size));
    }
  }

  /** Gives a bot's place in a running match to a person. */
  private backfill(g: Guest): boolean {
    const count = (r: Room, t: Team): number => [...r.guests].filter((x) => this.sideOf(x) === t).length;
    const free = [...this.rooms]
      .filter((r) => r.guests.size < this.opts.teamSize * 2 && r.host.match.phase !== Phase.MatchEnd && !r.host.match.nearlyOver)
      .sort((a, b) => b.guests.size - a.guests.size)[0];
    if (!free) return false;
    this.assign(g, free, count(free, Team.T) <= count(free, Team.CT) ? Team.T : Team.CT);
    return true;
  }
  /** Sides swap at half time, so ask the match about anyone already in it. */
  private sideOf(g: Guest): Team {
    return (g.state === 'playing' ? g.room?.host.teamOf(g.conn) : undefined) ?? g.team;
  }

  private async open(group: Guest[]): Promise<void> {
    const map = MAP_IDS[this.nextMap++ % MAP_IDS.length];
    const { teamSize, bots, difficulty } = this.opts;
    const host = await GameHost.create({ teamSize, bots, difficulty, map, seed: Math.floor(Math.random() * 2 ** 32), hiddenSpread: true });
    const here = group.filter((g) => g.state === 'queued');
    if (!here.length) return host.dispose();
    const room: Room = { host, map, guests: new Set(), startBy: this.now + HOLD_MS };
    this.rooms.add(room);
    // Strongest first, dealt out so that both sides add up to about the same: 1 4 5 8 9 against 2 3 6 7 10.
    here.sort((a, b) => this.skill(b) - this.skill(a));
    const first = Math.random() < 0.5 ? Team.T : Team.CT;
    here.forEach((g, i) => this.assign(g, room, i % 4 === 0 || i % 4 === 3 ? first : enemyOf(first)));
  }

  private assign(g: Guest, room: Room, team: Team): void {
    g.state = 'loading';
    g.since = this.now;
    g.room = room;
    g.team = team;
    room.guests.add(g);
    this.send(g.conn, { t: 'match', map: room.map });
  }

  private tellQueue(): void {
    const queue = this.waiting;
    const need = this.opts.teamSize * 2;
    for (const g of queue) {
      const left = Math.max(0, Math.ceil(this.opts.wait - (this.now - g.since) / 1000));
      this.send(g.conn, { t: 'queue', waiting: queue.length, need, left, full: this.rooms.size >= this.opts.maxMatches });
    }
  }

  private send(conn: Connection, m: ServerMsg): void {
    conn.sendText(JSON.stringify(m));
  }

  pump(now: number): void {
    this.now = now;
    for (const r of this.rooms) {
      const loading = [...r.guests].some((g) => g.state === 'loading');
      if (!loading || now >= r.startBy) r.startBy = 0;
      r.host.paused = r.startBy > 0;
      r.host.pump(now);
    }
    if (now - this.lastMatch < 1000) return;
    this.lastMatch = now;
    for (const g of [...this.guests.values()]) if (g.state === 'loading' && now - g.since > LOAD_MS) this.drop(g, 'The map took too long to load.');
    this.tellQueue();
    if (this.opening) return;
    this.opening = true;
    void this.matchmake().catch((e: unknown) => console.error('Matchmaking failed:', e)).finally(() => (this.opening = false));
  }
}

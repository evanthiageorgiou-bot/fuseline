import { GameHost, type Connection } from './GameHost';
import type { Account } from './Progression';
import { PROTOCOL_VERSION } from '../shared/constants';
import { MAP_IDS, type MapId } from '../shared/map/maps';
import { cleanName, type ClientMsg, type ServerMsg } from '../shared/net/protocol';
import { enemyOf, Phase, Team } from '../shared/types';

export interface LobbyOptions {
  teamSize: number;
  bots: boolean;
  difficulty: number;
  /** Seconds to wait for more people before starting with bots in the empty places. */
  wait: number;
  maxMatches: number;
  /** The one private lobby there is, for a match run by a player's own browser. Everyone who connects lands in it. */
  only?: string;
}
/** Where players' progress is kept. */
export interface AccountStore {
  /** The name an account code is filed under. */
  idOf(code: string): string;
  open(id: string, name: string): Account;
}
type State = 'new' | 'queued' | 'lobby' | 'loading' | 'playing' | 'gone';
interface Guest {
  conn: Connection;
  state: State;
  accountId: string;
  account: Account | null;
  since: number;
  room: Room | null;
  team: Team;
  lobby: PrivateLobby | null;
  /** Recent messages sent before play begins. Falls off over time. */
  texts: number;
}
interface Room {
  host: GameHost;
  map: MapId;
  /** Everyone in the match, including those still loading the map. */
  guests: Set<Guest>;
  /** Places kept for people who lost their connection, by account. */
  kept: Map<string, { id: number; account: Account; until: number }>;
  /** Set for a match among friends: nobody else is put in it. */
  lobby: PrivateLobby | null;
  /** The match stands still until everyone has loaded, or until this time. */
  startBy: number;
}

/** Friends waiting to play each other. Whoever knows the code can come in, also once the match is running. */
interface PrivateLobby {
  code: string;
  members: Set<Guest>;
  leader: Guest;
  map: MapId;
  room: Room | null;
  starting: boolean;
}

/** How long a dropped player's place is kept. */
const KEEP_MS = 90_000;
/** Time to say hello after connecting. */
const HELLO_MS = 15_000;
/** Letters and digits that cannot be mistaken for each other when read out. */
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const lobbyCode = (): string => Array.from(crypto.getRandomValues(new Uint32Array(5)), (n) => CODE_CHARS[n % CODE_CHARS.length]).join('');
/** Time allowed to load a map before the place goes to someone else. */
const LOAD_MS = 60_000;
/** How long those who are ready wait for the slowest. */
const HOLD_MS = 15_000;

/**
 * Matchmaking. People queue, and are put together ten at a time by skill. Anyone who has waited long enough joins a
 * running match that still has bots in it, or starts a new one with whoever else is waiting. Someone whose connection
 * drops can come back to their place for a while. Private lobbies let friends play each other, outside the queue.
 */
export class Lobby {
  readonly rooms = new Set<Room>();
  private readonly guests = new Map<Connection, Guest>();
  private readonly lobbies = new Map<string, PrivateLobby>();
  private now = 0;
  private lastMatch = 0;
  private opening = false;
  private nextMap = 0;

  constructor(private readonly opts: LobbyOptions, private readonly accounts: AccountStore) {}

  /** For the health check. */
  get status(): { players: number; matches: number; maxMatches: number; lobbies: number; waiting: number; tickMs: number } {
    const tickMs = Math.max(0, ...[...this.rooms].map((r) => r.host.tickMs));
    return { players: this.players, matches: this.rooms.size, maxMatches: this.opts.maxMatches, lobbies: this.lobbies.size, waiting: this.waiting.length, tickMs: +tickMs.toFixed(2) };
  }
  get players(): number {
    return [...this.guests.values()].filter((g) => g.state === 'playing').length;
  }

  connect(conn: Connection): void {
    this.guests.set(conn, { conn, state: 'new', accountId: '', account: null, since: this.now, room: null, team: Team.None, lobby: null, texts: 0 });
  }
  /** `left` is true when they meant to go. Otherwise their place in a match is kept for a while. */
  disconnect(conn: Connection, left = false): void {
    const g = this.guests.get(conn);
    if (!g) return;
    const was = g.state;
    this.guests.delete(conn);
    g.state = 'gone';
    this.leaveLobby(g);
    const { room } = g;
    if (!room) return;
    room.guests.delete(g);
    if (was === 'playing' && !left && g.accountId && g.account) {
      const id = room.host.hold(conn);
      if (id) room.kept.set(g.accountId, { id, account: g.account, until: this.now + KEEP_MS });
    } else room.host.disconnect(conn);
    this.closeIfEmpty(room);
  }
  private closeIfEmpty(room: Room): void {
    if (room.guests.size || room.kept.size) return;
    this.rooms.delete(room);
    room.host.dispose();
    if (!room.lobby) return;
    room.lobby.room = null;
    if (!room.lobby.members.size) this.lobbies.delete(room.lobby.code);
  }
  private release(room: Room, accountId: string): void {
    const k = room.kept.get(accountId);
    if (!k) return;
    room.kept.delete(accountId);
    room.host.release(k.id);
    this.closeIfEmpty(room);
  }
  private drop(g: Guest, msg: string): void {
    this.send(g.conn, { t: 'error', msg });
    this.disconnect(g.conn);
    g.conn.close?.();
  }

  onBinary(conn: Connection, data: Uint8Array): void {
    const g = this.guests.get(conn);
    if (g?.state === 'playing') this.guard(conn, () => g.room?.host.onBinary(conn, data));
  }
  onText(conn: Connection, text: string): void {
    this.guard(conn, () => this.read(conn, text));
  }
  /** A message that manages to break something costs its sender the connection, not everyone the server. */
  private guard(conn: Connection, run: () => void): void {
    try {
      run();
    } catch (e) {
      console.error('A message could not be handled:', e);
      const g = this.guests.get(conn);
      if (g) this.drop(g, 'The server could not understand your game.');
    }
  }
  /** Ends a match that has hit a fault, so the others can go on. */
  private fail(room: Room, e: unknown): void {
    console.error('A match was stopped by a fault:', e);
    this.rooms.delete(room);
    room.kept.clear();
    for (const g of room.guests) {
      this.guests.delete(g.conn);
      g.state = 'gone';
      this.leaveLobby(g);
      this.send(g.conn, { t: 'error', msg: 'This match was stopped by a fault on the server. Please search again.' });
      g.conn.close?.();
    }
    if (room.lobby) this.lobbies.delete(room.lobby.code);
    room.host.dispose();
  }
  private read(conn: Connection, text: string): void {
    const g = this.guests.get(conn);
    if (!g) return;
    if (text === '{"t":"leave"}') {
      this.disconnect(conn, true);
      conn.close?.();
      return;
    }
    if (g.state === 'playing') {
      g.room?.host.onText(conn, text);
      return;
    }
    if (++g.texts > 20 || text.length > 2048) return this.drop(g, 'Too many messages.');
    let m: ClientMsg;
    try {
      m = JSON.parse(text) as ClientMsg;
    } catch {
      return;
    }
    if (typeof m !== 'object' || m === null) return;
    if (m.t === 'join' && g.state === 'new') this.join(g, m);
    else if (m.t === 'ready' && g.state === 'loading') this.admit(g);
    else if (m.t === 'lobby' && g.state === 'lobby' && g.lobby) this.arrange(g, g.lobby, m);
  }

  private join(g: Guest, m: Extract<ClientMsg, { t: 'join' }>): void {
    if (m.v !== PROTOCOL_VERSION) return this.drop(g, 'This client is out of date. Reload the page.');
    const name = cleanName(m.name);
    if (typeof m.code === 'string' && /^[0-9a-f]{32}$/.test(m.code)) {
      g.accountId = this.accounts.idOf(m.code);
      for (const other of this.guests.values()) if (other !== g && other.accountId === g.accountId) this.drop(other, 'You joined from another window.');
      g.account = this.accounts.open(g.accountId, name);
    } else {
      // Playable without an account, but nothing is remembered.
      g.account = { ...this.accounts.open('', name), save: () => {} };
    }
    const mine = g.accountId ? [...this.rooms].find((r) => r.kept.has(g.accountId)) : undefined;
    if (m.back === true && !mine) return this.drop(g, 'Your place in that match is gone. The match has ended, or you were away too long.');
    this.send(g.conn, { t: 'profile', profile: g.account.profile });
    const wanted = this.opts.only ?? m.lobby;
    if (typeof wanted === 'string') {
      // Going to play with friends means giving up the match that was left behind, unless it is the same one.
      if (mine && !(wanted && mine.lobby?.code === wanted.toUpperCase())) this.release(mine, g.accountId);
      else if (mine) return this.assign(g, mine, Team.None);
      return this.enterLobby(g, wanted.trim().toUpperCase());
    }
    if (mine) return this.assign(g, mine, Team.None);
    g.state = 'queued';
    g.since = this.now;
    this.tellQueue();
  }

  /** The map is loaded: put them in the match. */
  private admit(g: Guest): void {
    const { room, account } = g;
    if (!room || !account) return;
    room.host.connect(g.conn);
    const kept = room.kept.get(g.accountId);
    if (kept) {
      room.kept.delete(g.accountId);
      if (!room.host.resume(g.conn, kept.id)) return this.drop(g, 'Your place in that match is gone. Search again.');
      g.account = kept.account;
      g.state = 'playing';
      return;
    }
    if (!room.host.admit(g.conn, account.profile.name, g.team, account)) return this.drop(g, 'That match has filled up. Search again.');
    g.state = 'playing';
  }

  // --- Private lobbies ----------------------------------------------------------------------------------------------
  private enterLobby(g: Guest, code: string): void {
    const size = this.opts.teamSize * 2;
    let l = this.lobbies.get(code);
    if (code && !l && code !== this.opts.only) return this.drop(g, 'No lobby has that code. It may have closed.');
    if (l && this.crowd(l) >= size) return this.drop(g, 'That lobby is full.');
    if (!l) {
      let fresh = this.opts.only ?? lobbyCode();
      while (this.lobbies.has(fresh)) fresh = lobbyCode();
      l = { code: fresh, members: new Set(), leader: g, map: MAP_IDS[0], room: null, starting: false };
      this.lobbies.set(fresh, l);
    }
    if (!l.members.size) l.leader = g;
    l.members.add(g);
    g.lobby = l;
    if (l.room) return this.assign(g, l.room, this.smallerSide(l.room));
    const on = (t: Team): number => [...(l?.members ?? [])].filter((x) => x !== g && x.team === t).length;
    g.team = on(Team.T) <= on(Team.CT) ? Team.T : Team.CT;
    g.state = 'lobby';
    this.tellLobby(l);
  }
  private crowd(l: PrivateLobby): number {
    return l.members.size + (l.room?.kept.size ?? 0);
  }
  private leaveLobby(g: Guest): void {
    const l = g.lobby;
    if (!l) return;
    g.lobby = null;
    l.members.delete(g);
    if (!l.members.size) {
      if (!l.room) this.lobbies.delete(l.code);
      return;
    }
    if (l.leader === g) [l.leader] = l.members;
    this.tellLobby(l);
  }
  private arrange(g: Guest, l: PrivateLobby, m: Extract<ClientMsg, { t: 'lobby' }>): void {
    if ((m.team === Team.T || m.team === Team.CT) && [...l.members].filter((x) => x !== g && x.team === m.team).length < this.opts.teamSize) g.team = m.team;
    if (g === l.leader && m.map && MAP_IDS.includes(m.map)) l.map = m.map;
    if (g === l.leader && m.start === true && !l.starting) {
      if (this.rooms.size >= this.opts.maxMatches) return this.tellLobby(l, 'Every match on this server is taken. Try again in a few minutes.');
      l.starting = true;
      void this.startLobby(l).catch((e: unknown) => console.error('Could not start a private match:', e)).finally(() => (l.starting = false));
      return;
    }
    this.tellLobby(l);
  }
  private async startLobby(l: PrivateLobby): Promise<void> {
    const room = await this.build(l.map, l);
    const here = [...l.members].filter((g) => g.state === 'lobby');
    if (!here.length) return this.closeIfEmpty(room);
    l.room = room;
    for (const g of here) this.assign(g, room, g.team);
  }
  private tellLobby(l: PrivateLobby, note?: string): void {
    const all = [...l.members];
    const members = all.map((g) => ({ name: g.account?.profile.name ?? '', team: g.team, leader: g === l.leader }));
    all.forEach((g, you) => {
      if (g.state === 'lobby') this.send(g.conn, { t: 'lobby', code: l.code, map: l.map, size: this.opts.teamSize, bots: this.opts.bots, you, members, ...(note ? { note } : {}) });
    });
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
    const free = [...this.rooms]
      .filter((r) => !r.lobby && r.guests.size + r.kept.size < this.opts.teamSize * 2 && r.host.match.phase !== Phase.MatchEnd && !r.host.match.nearlyOver)
      .sort((a, b) => b.guests.size - a.guests.size)[0];
    if (!free) return false;
    this.assign(g, free, this.smallerSide(free));
    return true;
  }
  private smallerSide(r: Room): Team {
    const count = (t: Team): number => [...r.guests].filter((x) => this.sideOf(x) === t).length + [...r.kept.values()].filter((k) => r.host.match.players.get(k.id)?.team === t).length;
    return count(Team.T) <= count(Team.CT) ? Team.T : Team.CT;
  }
  /** Sides swap at half time, so ask the match about anyone already in it. */
  private sideOf(g: Guest): Team {
    return (g.state === 'playing' ? g.room?.host.teamOf(g.conn) : undefined) ?? g.team;
  }

  private async open(group: Guest[]): Promise<void> {
    const map = MAP_IDS[this.nextMap++ % MAP_IDS.length];
    const room = await this.build(map, null);
    const here = group.filter((g) => g.state === 'queued');
    if (!here.length) return this.closeIfEmpty(room);
    // Strongest first, dealt out so that both sides add up to about the same: 1 4 5 8 9 against 2 3 6 7 10.
    here.sort((a, b) => this.skill(b) - this.skill(a));
    const first = Math.random() < 0.5 ? Team.T : Team.CT;
    here.forEach((g, i) => this.assign(g, room, i % 4 === 0 || i % 4 === 3 ? first : enemyOf(first)));
  }

  private async build(map: MapId, lobby: PrivateLobby | null): Promise<Room> {
    const { teamSize, bots, difficulty } = this.opts;
    const host = await GameHost.create({ teamSize, bots, difficulty, map, seed: Math.floor(Math.random() * 2 ** 32), hiddenSpread: true, counted: !lobby });
    const room: Room = { host, map, guests: new Set(), kept: new Map(), lobby, startBy: this.now + HOLD_MS };
    this.rooms.add(room);
    return room;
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
      // With everyone disconnected the match waits for the first to return.
      r.host.paused = r.startBy > 0 || ![...r.guests].some((g) => g.state === 'playing');
      try {
        r.host.pump(now);
      } catch (e) {
        this.fail(r, e);
      }
    }
    if (now - this.lastMatch < 1000) return;
    this.lastMatch = now;
    for (const g of [...this.guests.values()]) {
      g.texts = Math.max(0, g.texts - 4);
      if (g.state === 'loading' && now - g.since > LOAD_MS) this.drop(g, 'The map took too long to load.');
      else if (g.state === 'new' && now - g.since > HELLO_MS) this.drop(g, 'No answer from the game.');
    }
    for (const r of [...this.rooms]) {
      for (const [account, k] of [...r.kept]) {
        const returning = [...r.guests].some((g) => g.state === 'loading' && g.accountId === account);
        if (now > k.until && !returning) this.release(r, account);
      }
    }
    this.tellQueue();
    if (this.opening) return;
    this.opening = true;
    void this.matchmake().catch((e: unknown) => console.error('Matchmaking failed:', e)).finally(() => (this.opening = false));
  }
}

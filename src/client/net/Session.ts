import { PROTOCOL_VERSION } from '../../shared/constants';
import { decodeSnapshot, encodeInput } from '../../shared/net/codec';
import type { MapId } from '../../shared/map/maps';
import type { BuyItem, ClientMsg, GameEvent, RosterEntry, ServerMsg, Snapshot } from '../../shared/net/protocol';
import type { Profile } from '../../shared/progress';
import type { PhysicsWorld } from '../../shared/sim/physics';
import type { InputCmd, Team } from '../../shared/types';
import { Interpolation } from './Interpolation';
import { Prediction } from './Prediction';
import type { Transport } from './Transport';

/** Events about yourself apply at once; events about others wait until the world is drawn at that tick. */
const IMMEDIATE = new Set<GameEvent['k']>(['hit', 'hurt', 'blind', 'phase', 'bomb', 'kill', 'buy', 'report']);

/** A server that has said nothing for this long is gone. */
const SILENCE_MS = 6000;

export interface JoinHooks {
  /** The world already loaded, for a match whose map was chosen here. */
  current(): PhysicsWorld;
  /** Loads the map the server picked. */
  level(id: MapId): Promise<PhysicsWorld>;
  profile(p: Profile): void;
  queue?(q: Extract<ServerMsg, { t: 'queue' }>): void;
  /** Waiting in a private lobby. `send` changes it. */
  lobby?(l: Extract<ServerMsg, { t: 'lobby' }>, send: (m: Omit<Extract<ClientMsg, { t: 'lobby' }>, 't'>) => void): void;
  /** Gives up looking. */
  signal?: AbortSignal;
}

/** One connection to an authority: handshake, clocks, prediction, interpolation and event timing. */
export class Session {
  id = 0;
  latest: Snapshot | null = null;
  roster = new Map<number, RosterEntry>();
  readonly interp = new Interpolation();
  prediction: Prediction;
  rtt = 0;
  serverTickMs = 0;
  /** The server keeps spread secret: draw your own impacts from its events. */
  hiddenSpread = false;
  bytesIn = 0;
  private queue: Array<{ tick: number; e: GameEvent }> = [];
  private pinger = 0;
  /** When the server was last heard from. It answers a ping every second even while the match stands still. */
  private heard = performance.now();
  /** Why the server ended this, when it said so. */
  farewell = '';
  onEvent: (e: GameEvent) => void = () => {};
  onRoster: () => void = () => {};
  onProfile: (p: Profile) => void = () => {};

  private constructor(readonly transport: Transport, phys: PhysicsWorld, id: number) {
    this.id = id;
    this.prediction = new Prediction(phys, id);
  }

  /** Joins a match. Offline that is immediate; online the server first finds one, then names the map to load. */
  static join(transport: Transport, hello: { name: string; team: Team; code?: string; lobby?: string; back?: boolean }, on: JoinHooks): Promise<Session> {
    return new Promise((resolve, reject) => {
      let phys: PhysicsWorld | null = null;
      on.signal?.addEventListener('abort', () => reject(new Error('')));
      transport.onClose = (why) => reject(new Error(why));
      transport.onMsg = (m) => {
        switch (m.t) {
          case 'error':
            return reject(new Error(m.msg));
          case 'queue':
            return on.queue?.(m);
          case 'lobby':
            return on.lobby?.(m, (c) => transport.sendMsg({ t: 'lobby', ...c }));
          case 'profile':
            return on.profile(m.profile);
          case 'match':
            on.level(m.map).then((p) => {
              phys = p;
              transport.sendMsg({ t: 'ready' });
            }, reject);
            return;
          case 'welcome': {
            const s = new Session(transport, phys ?? on.current(), m.id);
            s.hiddenSpread = m.hidden === 1;
            s.onProfile = on.profile;
            s.bind();
            resolve(s);
          }
        }
      };
      transport.sendMsg({ t: 'join', v: PROTOCOL_VERSION, ...hello });
    });
  }

  private bind(): void {
    const { transport } = this;
    transport.onBinary = (d) => {
      this.heard = performance.now();
      this.bytesIn += d.byteLength;
      const s = decodeSnapshot(d);
      if (!s) return;
      // Between browsers snapshots can overtake each other. A late one is old news.
      if (this.latest && s.tick <= this.latest.tick && this.latest.tick - s.tick < 64) return;
      this.latest = s;
      this.interp.push(s, performance.now());
      this.prediction.reconcile(s.self?.sim ?? null, s.ack);
    };
    transport.onMsg = (m) => {
      this.heard = performance.now();
      switch (m.t) {
        case 'error':
          this.farewell = m.msg;
          break;
        case 'roster':
          this.roster = new Map(m.list.map((r) => [r.id, r]));
          this.onRoster();
          break;
        case 'events':
          for (const e of m.list) {
            if (IMMEDIATE.has(e.k) || (e.k === 'shot' && e.id === this.id)) this.onEvent(e);
            else this.queue.push({ tick: m.tick, e });
          }
          break;
        case 'pong':
          this.rtt = performance.now() - m.at;
          this.serverTickMs = m.tickMs;
          break;
        case 'profile':
          this.onProfile(m.profile);
          break;
        default:
          break;
      }
    };
    this.pinger = window.setInterval(() => {
      transport.sendMsg({ t: 'ping', at: performance.now(), rtt: this.rtt });
      // Without this, pulling out the network cable would freeze the world for minutes before the browser notices.
      if (transport.kind === 'online' && performance.now() - this.heard > SILENCE_MS) transport.drop?.();
    }, 1000);
  }

  /** Releases queued world events whose tick has now been reached on screen. */
  flushEvents(renderTick: number): void {
    while (this.queue.length && this.queue[0].tick <= renderTick) {
      const q = this.queue.shift();
      if (q) this.onEvent(q.e);
    }
  }
  sendCommands(cmds: InputCmd[]): void {
    if (cmds.length) this.transport.send(encodeInput(cmds));
  }
  buy(item: BuyItem): void {
    this.transport.sendMsg({ t: 'buy', item });
  }
  get me(): RosterEntry | undefined {
    return this.roster.get(this.id);
  }
  close(): void {
    clearInterval(this.pinger);
    this.transport.close();
  }
}

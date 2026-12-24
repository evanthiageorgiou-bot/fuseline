import { PROTOCOL_VERSION } from '../../shared/constants';
import { decodeSnapshot, encodeInput } from '../../shared/net/codec';
import type { BuyItem, GameEvent, RosterEntry, Snapshot } from '../../shared/net/protocol';
import type { PhysicsWorld } from '../../shared/sim/physics';
import type { InputCmd, Team } from '../../shared/types';
import { Interpolation } from './Interpolation';
import { Prediction } from './Prediction';
import type { Transport } from './Transport';

/** Events about yourself apply at once; events about others wait until the world is drawn at that tick. */
const IMMEDIATE = new Set<GameEvent['k']>(['hit', 'hurt', 'blind', 'phase', 'bomb', 'kill', 'buy']);

/** One connection to an authority: handshake, clocks, prediction, interpolation and event timing. */
export class Session {
  id = 0;
  latest: Snapshot | null = null;
  roster = new Map<number, RosterEntry>();
  readonly interp = new Interpolation();
  prediction: Prediction;
  rtt = 0;
  serverTickMs = 0;
  bytesIn = 0;
  private queue: Array<{ tick: number; e: GameEvent }> = [];
  private pinger = 0;
  onEvent: (e: GameEvent) => void = () => {};
  onRoster: () => void = () => {};

  private constructor(readonly transport: Transport, phys: PhysicsWorld, id: number) {
    this.id = id;
    this.prediction = new Prediction(phys, id);
  }

  static join(transport: Transport, phys: PhysicsWorld, name: string, team: Team): Promise<Session> {
    return new Promise((resolve, reject) => {
      transport.onClose = (why) => reject(new Error(why));
      transport.onMsg = (m) => {
        if (m.t === 'error') reject(new Error(m.msg));
        if (m.t !== 'welcome') return;
        const s = new Session(transport, phys, m.id);
        s.bind();
        resolve(s);
      };
      transport.sendMsg({ t: 'join', v: PROTOCOL_VERSION, name, team });
    });
  }

  private bind(): void {
    const { transport } = this;
    transport.onBinary = (d) => {
      this.bytesIn += d.byteLength;
      const s = decodeSnapshot(d);
      if (!s) return;
      this.latest = s;
      this.interp.push(s, performance.now());
      this.prediction.reconcile(s.self?.sim ?? null, s.ack);
    };
    transport.onMsg = (m) => {
      switch (m.t) {
        case 'roster':
          this.roster = new Map(m.list.map((r) => [r.id, r]));
          this.onRoster();
          break;
        case 'events':
          for (const e of m.list) {
            if (IMMEDIATE.has(e.k)) this.onEvent(e);
            else this.queue.push({ tick: m.tick, e });
          }
          break;
        case 'pong':
          this.rtt = performance.now() - m.at;
          this.serverTickMs = m.tickMs;
          break;
        case 'welcome':
        case 'error':
          break;
      }
    };
    this.pinger = window.setInterval(() => transport.sendMsg({ t: 'ping', at: performance.now(), rtt: this.rtt }), 1000);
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

import { secs, SNAPSHOT_EVERY } from '../shared/constants';
import { clamp, dist, v3, type Vec3 } from '../shared/math';
import type { GameEvent, NetSound } from '../shared/net/protocol';
import { BombState, bodyHeight, eyePos, Phase, Team } from '../shared/types';
import type { Match } from './Match';
import type { ServerPlayer } from './ServerPlayer';

/** An enemy stays known this long after last being in view, so nobody flickers at the edge of a corner. */
const HOLD = secs(0.5);
/** Someone already in view is only checked again this often. */
const RECHECK = SNAPSHOT_EVERY * 4;
/** Hidden pairs are checked on alternate snapshots, half of them each time. The look-ahead is three times longer. */
const HIDDEN_RECHECK = SNAPSHOT_EVERY * 2;
/** Base time to look ahead, covering interpolation. The player's latency is added to it. */
const LEAD = 0.2;
/** Furthest a sidestep is assumed to reach while a packet is on its way. */
const STEP = 0.9;

/** Metres at which an unseen enemy's sounds stop being sent. Beyond these they would be too quiet to use. */
const AUDIBLE: Record<NetSound, number> = {
  step: 24, jump: 18, land: 26, reload: 22, draw: 16, dry: 12, bounce: 40, plant: 40, defuse: 40, swing: 18,
};
/** Unseen sources are placed to the nearest metre: enough to hear a direction, too coarse to aim at. */
const coarse = (p: Vec3): Vec3 => v3(Math.round(p.x), p.y, Math.round(p.z));

/**
 * Decides what each player is allowed to know. Whatever this leaves out never reaches the client, so a modified
 * client has nothing to draw through walls. It errs on the side of sending: an enemy is included slightly before
 * they can be seen, because one that pops into view late would be worse for honest players.
 */
export class Visibility {
  /** Tick until which two enemies know about each other. Sight lines work both ways, so one entry serves both. */
  private readonly until = new Map<number, number>();

  constructor(private readonly match: Match) {}

  private static key(a: number, b: number): number {
    return Math.min(a, b) * 256 + Math.max(a, b);
  }
  /** Call when a player leaves or is moved, so what was true at the old place is not trusted. */
  forget(id: number): void {
    for (const k of this.until.keys()) if (k % 256 === id || Math.floor(k / 256) === id) this.until.delete(k);
  }

  /** Whose eyes count for this player: their own, or their living teammates' while they spectate. */
  private viewers(me: ServerPlayer): ServerPlayer[] {
    return me.alive ? [me] : this.match.team(me.team).filter((p) => p.alive);
  }

  /** Where a player will be shortly, stopping at walls so nothing is seen from inside one. */
  private ahead(p: ServerPlayer, from: Vec3, seconds: number): Vec3 {
    return this.reach(from, v3(p.sim.vx * seconds, 0, p.sim.vz * seconds));
  }
  private reach(from: Vec3, by: Vec3): Vec3 {
    const l = Math.hypot(by.x, by.z);
    if (l < 0.05) return from;
    const d = v3(by.x / l, 0, by.z / l);
    const hit = this.match.phys.raycast(from, d, l + 0.1);
    const t = hit ? Math.max(0, hit.t - 0.1) : l;
    return v3(from.x + d.x * t, from.y, from.z + d.z * t);
  }

  /** The player's eyes now, in a moment, and after a step to either side. */
  private eyes(p: ServerPlayer, sx: number, sz: number): Vec3[] {
    const eye = eyePos(p.sim);
    return [eye, this.ahead(p, eye, LEAD + clamp(p.ping, 0, 200) / 1000), this.reach(eye, v3(sx * STEP, 0, sz * STEP)), this.reach(eye, v3(-sx * STEP, 0, -sz * STEP))];
  }
  private static body({ sim }: ServerPlayer, sx: number, sz: number): Vec3[] {
    const { x, y, z, duck } = sim;
    const chest = y + bodyHeight(duck) * 0.6;
    return [v3(x + sx * 0.4, chest, z + sz * 0.4), v3(x - sx * 0.4, chest, z - sz * 0.4), v3(x, y + 0.15, z), v3(x, y + bodyHeight(duck), z)];
  }

  /** True when either of two enemies can see the other, or may be able to very soon. */
  private inView(a: ServerPlayer, b: ServerPlayer): boolean {
    const { phys } = this.match;
    const [ea, eb] = [eyePos(a.sim), eyePos(b.sim)];
    if (phys.lineOfSight(ea, eb)) return true;
    // Sideways, as seen along the line between the two.
    const l = Math.hypot(eb.x - ea.x, eb.z - ea.z) || 1;
    const [sx, sz] = [-(eb.z - ea.z) / l, (eb.x - ea.x) / l];
    const [as, bs] = [this.eyes(a, sx, sz), this.eyes(b, sx, sz)];
    return as.some((p) => bs.some((q) => phys.lineOfSight(p, q)))
      || Visibility.body(b, sx, sz).some((q) => phys.lineOfSight(ea, q) || phys.lineOfSight(as[1], q))
      || Visibility.body(a, sx, sz).some((q) => phys.lineOfSight(eb, q) || phys.lineOfSight(bs[1], q));
  }

  /** True when `me` may be told where this enemy is right now. */
  knows(me: ServerPlayer, target: ServerPlayer): boolean {
    const { tick, phase } = this.match;
    if (!target.alive || target.team === me.team || phase === Phase.MatchEnd) return true;
    const viewers = this.viewers(me);
    // The whole team is out: there is nobody left to pass anything on to.
    if (!viewers.length) return true;
    return viewers.some((v) => {
      const k = Visibility.key(v.id, target.id);
      const until = this.until.get(k);
      if (until !== undefined) {
        if (until - tick > HOLD - RECHECK) return true;
        if (until <= tick && (tick + (k % 7) * SNAPSHOT_EVERY) % HIDDEN_RECHECK >= SNAPSHOT_EVERY) return false;
      }
      if (this.inView(v, target)) {
        this.until.set(k, tick + HOLD);
        return true;
      }
      this.until.set(k, until ?? 0);
      return (until ?? 0) > tick;
    });
  }

  /** The version of an event this player may receive, or null for none. */
  filter(me: ServerPlayer, e: GameEvent): GameEvent | null {
    if (e.k === 'bomb') return me.team === Team.CT && (e.state === BombState.Dropped || e.state === BombState.Carried) ? null : e;
    const near = (p: Vec3): number => Math.min(Infinity, ...this.viewers(me).map((v) => dist(eyePos(v.sim), p)));
    if (e.k === 'blood') {
      const at = v3(e.pos.x, e.pos.y + 0.05, e.pos.z);
      const viewers = this.viewers(me);
      return !viewers.length || viewers.some((v) => this.match.phys.lineOfSight(eyePos(v.sim), at)) ? e : null;
    }
    if (e.k !== 'sound' && e.k !== 'shot') return e;
    const source = this.match.players.get(e.id);
    if (!source || source.team === me.team || this.knows(me, source)) return e;
    if (e.k === 'shot') return { ...e, o: coarse(e.o) };
    return near(e.pos) > AUDIBLE[e.s] ? null : { ...e, id: 0, pos: coarse(e.pos) };
  }
}

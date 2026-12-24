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
/** Share of a smoke cloud's radius that is certainly opaque. */
const SMOKE_CORE = 0.6;
/** Furthest a sidestep is assumed to reach while a packet is on its way. */
const STEP = 0.9;

/** Metres at which an unseen enemy's sounds stop being sent. Beyond these they would be too quiet to use. */
const AUDIBLE: Record<NetSound, number> = {
  step: 24, jump: 18, land: 26, reload: 22, draw: 16, dry: 12, bounce: 40, plant: 40, defuse: 40, swing: 18,
};
/** Unseen sources are placed to the nearest metre: enough to hear a direction, too coarse to aim at. */
export const coarse = (p: Vec3): Vec3 => v3(Math.round(p.x), p.y, Math.round(p.z));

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

  /** Clear of walls, and not through the thick of a smoke cloud. */
  private sees(a: Vec3, b: Vec3): boolean {
    return !this.match.grenades.smokeBlocks(a, b, SMOKE_CORE) && this.match.phys.lineOfSight(a, b);
  }
  /** A grenade in the air points back to whoever threw it, so it is only sent to people who can see it, or whose side threw it. */
  seesGrenade(me: ServerPlayer, g: Vec3 & { team: Team }): boolean {
    if (g.team === me.team) return true;
    const viewers = this.viewers(me);
    return !viewers.length || viewers.some((v) => this.match.phys.lineOfSight(eyePos(v.sim), g));
  }

  /** True when either of two enemies can see the other, or may be able to very soon. */
  private inView(a: ServerPlayer, b: ServerPlayer): boolean {
    const [ea, eb] = [eyePos(a.sim), eyePos(b.sim)];
    if (this.sees(ea, eb)) return true;
    // Sideways, as seen along the line between the two.
    const l = Math.hypot(eb.x - ea.x, eb.z - ea.z) || 1;
    const [sx, sz] = [-(eb.z - ea.z) / l, (eb.x - ea.x) / l];
    const [as, bs] = [this.eyes(a, sx, sz), this.eyes(b, sx, sz)];
    return as.some((p) => bs.some((q) => this.sees(p, q)))
      || Visibility.body(b, sx, sz).some((q) => this.sees(ea, q) || this.sees(as[1], q))
      || Visibility.body(a, sx, sz).some((q) => this.sees(eb, q) || this.sees(bs[1], q));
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
    const source = this.match.players.get(e.k === 'kill' ? e.killer : e.k === 'sound' || e.k === 'shot' ? e.id : 0);
    const unseen = source !== undefined && source.team !== me.team && !this.knows(me, source);
    if (e.k === 'kill') {
      if (!unseen) return e;
      // Together with the place of the body, the exact direction would be a line to the killer. A quarter turn is enough for the fall.
      const alongX = Math.abs(e.dir.x) > Math.abs(e.dir.z);
      return { ...e, dir: v3(alongX ? Math.sign(e.dir.x) : 0, 0, alongX ? 0 : Math.sign(e.dir.z) || 1) };
    }
    const near = (p: Vec3): number => Math.min(Infinity, ...this.viewers(me).map((v) => dist(eyePos(v.sim), p)));
    if (e.k === 'blood') {
      const at = v3(e.pos.x, e.pos.y + 0.05, e.pos.z);
      const viewers = this.viewers(me);
      return !viewers.length || viewers.some((v) => this.match.phys.lineOfSight(eyePos(v.sim), at)) ? e : null;
    }
    if (e.k !== 'sound' && e.k !== 'shot') return e;
    if (e.k === 'sound' && !e.id) return near(e.pos) > AUDIBLE[e.s] ? null : e;
    if (!unseen) {
      if (e.k !== 'shot') return e;
      // A bullet that stops in an enemy this player cannot see would end exactly where that enemy stands.
      const inside = [...this.match.players.values()].some((p) => Math.hypot(p.sim.x - e.end.x, p.sim.z - e.end.z) < 1 && !this.knows(me, p));
      return inside ? { ...e, end: coarse(e.end) } : e;
    }
    if (e.k === 'shot') {
      // Exact marks out of sight would show the line of fire, and two such lines cross at the shooter.
      const sees = (p: Vec3, n?: Vec3): boolean => {
        const at = n ? v3(p.x + n.x * 0.05, p.y + n.y * 0.05, p.z + n.z * 0.05) : p;
        return this.viewers(me).some((v) => this.match.phys.lineOfSight(eyePos(v.sim), at));
      };
      const imp = e.imp.filter(([p, n]) => sees(p, n));
      return { ...e, id: 0, o: coarse(e.o), end: imp.some(([p]) => dist(p, e.end) < 0.01) ? e.end : coarse(e.end), imp };
    }
    return near(e.pos) > AUDIBLE[e.s] ? null : { ...e, id: 0, pos: coarse(e.pos) };
  }
}

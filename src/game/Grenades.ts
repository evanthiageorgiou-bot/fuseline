import type RAPIER from '@dimforge/rapier3d-compat';
import { secs } from '../shared/constants';
import { RULES } from '../shared/config/rules';
import { WeaponId } from '../shared/config/weapons';
import { add, copy, dist, dot, len, mad, norm, scale, sub, viewDir, type Vec3 } from '../shared/math';
import type { NetProjectile } from '../shared/net/protocol';
import { chestCenter } from '../shared/sim/hitboxes';
import { THROW_SPEED } from '../shared/sim/weapon';
import { eyePos, type Team } from '../shared/types';
import type { Match } from './Match';
import type { ServerPlayer } from './ServerPlayer';

interface Projectile {
  id: number;
  weapon: WeaponId;
  owner: number;
  team: Team;
  body: RAPIER.RigidBody;
  bornAt: number;
  lastVel: Vec3;
}
export interface SmokeCloud {
  pos: Vec3;
  until: number;
}

/** Thrown grenades: Rapier rigid bodies in flight, then an area effect. */
export class Grenades {
  private live: Projectile[] = [];
  smokes: SmokeCloud[] = [];
  private nextId = 1;

  constructor(private readonly match: Match) {}

  clear(): void {
    for (const p of this.live) this.match.phys.removeBody(p.body);
    this.live = [];
    this.smokes = [];
  }

  throw(owner: ServerPlayer, weapon: WeaponId, origin: Vec3, dir: Vec3): void {
    const up = norm(add(dir, { x: 0, y: 0.12, z: 0 }));
    const inherit = scale({ x: owner.sim.vx, y: Math.max(0, owner.sim.vy) * 0.5, z: owner.sim.vz }, 0.7);
    // Start slightly ahead unless a wall is right there.
    const start = this.match.phys.blocked(origin, dir, 0.5) ? origin : mad(origin, dir, 0.4);
    const vel = add(scale(up, THROW_SPEED), inherit);
    this.live.push({
      id: this.nextId++ & 0xffff, weapon, owner: owner.id, team: owner.team, body: this.match.phys.spawnProjectile(start, vel), bornAt: this.match.tick, lastVel: vel,
    });
  }

  /** Everything in the air, with the side that threw it. */
  net(): Array<NetProjectile & { team: Team }> {
    return this.live.map((p) => {
      const t = p.body.translation();
      return { id: p.id, weapon: p.weapon, team: p.team, x: t.x, y: t.y, z: t.z };
    });
  }

  /**
   * True when a smoke cloud hides b from a. `core` is how much of the cloud counts. Deciding what a client may know uses
   * a small core of a cloud that has fully formed, because its edges are thin and somebody might be glimpsed there.
   */
  smokeBlocks(a: Vec3, b: Vec3, core = 0.85): boolean {
    const d = sub(b, a);
    const l2 = dot(d, d) || 1;
    for (const s of this.smokes) {
      const left = s.until - this.match.tick;
      if (core < 0.8 && (left < secs(1.5) || left > RULES.smokeDuration - secs(1.5))) continue;
      const c = add(s.pos, { x: 0, y: 1.2, z: 0 });
      const t = Math.min(1, Math.max(0, dot(sub(c, a), d) / l2));
      if (dist(mad(a, d, t), c) < RULES.smokeRadius * core) return true;
    }
    return false;
  }

  update(): void {
    const { match } = this;
    this.smokes = this.smokes.filter((s) => s.until > match.tick);
    if (this.live.length === 0) return;
    match.phys.step();
    const done: Projectile[] = [];
    for (const p of this.live) {
      const v = copy(p.body.linvel());
      if (len(sub(v, p.lastVel)) > 2.5) match.emit({ k: 'sound', id: 0, s: 'bounce', pos: copy(p.body.translation()) });
      p.lastVel = v;
      const age = match.tick - p.bornAt;
      const ready = p.weapon === WeaponId.Smoke ? (age > secs(0.8) && len(v) < 0.6) || age > secs(4) : age > secs(1.6);
      if (ready || p.body.translation().y < -5) done.push(p);
    }
    for (const p of done) {
      const pos = copy(p.body.translation());
      match.phys.removeBody(p.body);
      this.live.splice(this.live.indexOf(p), 1);
      if (p.weapon === WeaponId.HE) this.explode(pos, match.players.get(p.owner) ?? null);
      else if (p.weapon === WeaponId.Flash) this.flash(pos, p.owner);
      else {
        const until = match.tick + RULES.smokeDuration;
        this.smokes.push({ pos, until });
        match.emit({ k: 'smoke', pos, until });
      }
    }
  }

  private explode(pos: Vec3, owner: ServerPlayer | null): void {
    const { match } = this;
    match.emit({ k: 'boom', pos, big: false });
    if (owner) match.hear(pos, 40, owner);
    const from = add(pos, { x: 0, y: 0.15, z: 0 });
    for (const p of match.players.values()) {
      if (!p.alive || (owner && p.team === owner.team && p !== owner)) continue;
      const c = chestCenter({ ...p.sim, yaw: p.yaw });
      const d = dist(from, c);
      if (d > 8 || (!match.phys.lineOfSight(from, c) && !match.phys.lineOfSight(from, eyePos(p.sim)))) continue;
      match.damage(p, owner, 98 * Math.exp(-(d * d) / 18), 'chest', WeaponId.HE, norm(sub(c, from)), false);
    }
  }

  private flash(pos: Vec3, owner: number): void {
    const { match } = this;
    match.emit({ k: 'pop', pos });
    const from = add(pos, { x: 0, y: 0.1, z: 0 });
    for (const p of match.players.values()) {
      if (!p.alive) continue;
      const eye = eyePos(p.sim);
      const d = dist(eye, from);
      if (d > 35 || !match.phys.lineOfSight(eye, from) || this.smokeBlocks(eye, from)) continue;
      const facing = dot(viewDir(p.yaw, p.pitch), norm(sub(from, eye)));
      const strength = (facing > 0.5 ? 1 : facing > -0.2 ? 0.5 : 0.15) * (1 - (d / 35) * 0.7);
      const until = match.tick + secs(3.6 * strength);
      if (until > p.blindUntil) {
        p.blindUntil = until;
        match.emitTo(p.id, { k: 'blind', until, from: owner });
      }
    }
  }
}

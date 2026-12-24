import { secs, TICK_DT } from '../../shared/constants';
import { recoilOffset, WeaponId, WEAPONS, gunIndex } from '../../shared/config/weapons';
import { MOVE } from '../../shared/config/movement';
import { clamp, dist, dist2d, lerp, mad, norm, pitchTo, sub, v3, wrapAngle, yawTo, type Vec3 } from '../../shared/math';
import type { Zone } from '../../shared/map/schema';
import { chestCenter, headCenter } from '../../shared/sim/hitboxes';
import { bestWeapon, THROW_SPEED } from '../../shared/sim/weapon';
import { BombState, Btn, eyePos, owns, Phase, Team, type InputCmd } from '../../shared/types';
import type { Match } from '../Match';
import type { ServerPlayer } from '../ServerPlayer';

interface Contact {
  id: number;
  pos: Vec3;
  /** Tick it came into view, for reaction time. */
  since: number;
  seen: number;
  visible: boolean;
}
/** Where the five defenders start. `Match.stack` picks a row each round. */
const POSTS: ReadonlyArray<ReadonlyArray<'A' | 'B' | 'Mid'>> = [['A', 'B', 'Mid', 'A', 'B'], ['A', 'B', 'Mid', 'A', 'B'], ['A', 'B', 'A', 'Mid', 'A'], ['B', 'A', 'B', 'Mid', 'B']];
type Stance = 'objective' | 'cover' | 'peek';

/**
 * Tactical bot. It only outputs an InputCmd each tick, so it is bound by the same movement, recoil and
 * reload rules as a human. Senses are limited to field of view, line of sight, smoke, flashes and hearing.
 */
export class BotBrain {
  private yaw = 0;
  private pitch = 0;
  private seq = 0;
  private path: Vec3[] = [];
  private pathGoal: Vec3 | null = null;
  private route: string[] = [];
  private hold: Vec3 | null = null;
  private holdUntil = 0;
  private area: 'A' | 'B' | 'Mid' = 'Mid';
  private contact: Contact | null = null;
  private stance: Stance = 'objective';
  private stanceUntil = 0;
  private aimError = { yaw: 0, pitch: 0, next: 0 };
  private headshots = false;
  private burst = 0;
  private burstPause = 0;
  private strafe = 0;
  private strafeUntil = 0;
  private lookAt: Vec3 | null = null;
  private lookUntil = 0;
  private buyAt = -1;
  private stuckAt = v3();
  private stuckCheck = 0;
  private stuckCount = 0;
  private jumpUntil = 0;
  /** When this defender will leave its post to help the site under attack. */
  private rotateAt = 0;
  private nade: { weapon: WeaponId; at: Vec3; until: number } | null = null;
  private readonly skill: number;
  private readonly reaction: number;

  constructor(private readonly match: Match, private readonly me: ServerPlayer) {
    this.skill = clamp(match.opts.difficulty + (match.rnd() - 0.5) * 0.3, 0, 1);
    this.reaction = secs(lerp(0.55, 0.22, this.skill));
  }

  onSpawn(): void {
    const { match, me } = this;
    this.yaw = me.yaw;
    this.pitch = 0;
    this.path = [];
    this.pathGoal = null;
    this.hold = null;
    this.contact = null;
    this.stance = 'objective';
    this.nade = null;
    this.lookAt = null;
    this.rotateAt = 0;
    this.buyAt = match.tick + secs(0.5 + match.rnd() * 2.5);
    const site = match.attackSite;
    const options = match.phys.map.tactics.routes[site];
    this.route = me.team === Team.T ? [...options[Math.floor(match.rnd() * options.length)], `${site} Site`] : [];
    // Defenders cover both sites and the middle, not the same way every round.
    this.area = POSTS[Math.floor(match.stack * POSTS.length)][match.team(me.team).indexOf(me) % 5];
  }
  onSound(pos: Vec3): void {
    if (this.contact?.visible) return;
    this.lookAt = v3(pos.x, pos.y + 1.3, pos.z);
    this.lookUntil = this.match.tick + secs(1.6);
  }
  onHurt(from: Vec3): void {
    if (this.contact?.visible) return;
    this.lookAt = from;
    this.lookUntil = this.match.tick + secs(2);
  }

  think(): InputCmd {
    const { match, me } = this;
    let buttons = 0;
    let select = WeaponId.None;
    if (this.buyAt >= 0 && match.tick >= this.buyAt) this.buy();
    if ((match.tick + me.id * 3) % 6 === 0) this.perceive();

    const wish = this.decide();
    const foe = this.contact;
    const engaged = foe !== null && foe.visible && match.tick - foe.since >= this.reaction;

    // --- Weapon choice ---
    const gun = bestWeapon(me.sim);
    const planting = wish.use && match.phase === Phase.Live;
    if (this.nade) select = this.nade.weapon;
    else if (planting && !engaged) select = WeaponId.Bomb;
    else if (me.sim.active !== gun) select = gun;
    const def = WEAPONS[me.sim.active];
    const gi = gunIndex(me.sim.active);

    // --- Aim ---
    const eye = eyePos(me.sim);
    let targetYaw = this.yaw;
    let targetPitch = 0;
    let speed = 7;
    if (this.nade) {
      const a = this.throwAngles(eye, this.nade.at);
      targetYaw = a.yaw;
      targetPitch = a.pitch;
      speed = 14;
    } else if (foe && (foe.visible ? engaged : match.tick - foe.seen < secs(3.5))) {
      this.refreshAimError(foe);
      targetYaw = yawTo(eye, foe.pos) + this.aimError.yaw;
      targetPitch = pitchTo(eye, foe.pos) + this.aimError.pitch;
      speed = lerp(9, 17, this.skill);
      if (gi >= 0) {
        const [up, right] = recoilOffset(def, me.sim.recoil);
        const control = lerp(0.4, 0.9, this.skill);
        targetPitch -= up * control;
        targetYaw += right * control;
      }
    } else if (this.lookAt && match.tick < this.lookUntil) {
      targetYaw = yawTo(eye, this.lookAt);
      targetPitch = pitchTo(eye, this.lookAt);
      speed = 9;
    } else if (wish.look) {
      targetYaw = yawTo(eye, wish.look);
      targetPitch = clamp(pitchTo(eye, wish.look), -0.35, 0.35);
    }
    if (match.tick < me.blindUntil) speed = 1.2;
    const k = 1 - Math.exp(-speed * TICK_DT);
    this.yaw = wrapAngle(this.yaw + wrapAngle(targetYaw - this.yaw) * k);
    this.pitch = clamp(this.pitch + (targetPitch - this.pitch) * k, -1.4, 1.4);

    // --- Fire control ---
    let hold = false;
    if (this.nade) {
      const n = this.nade;
      hold = true;
      if (match.tick > n.until || !owns(me.sim, n.weapon)) this.nade = null;
      else if (me.sim.active === n.weapon && (!me.sim.primed || match.tick < n.until - secs(0.5))) buttons |= Btn.Fire;
    } else if (engaged && foe) {
      const range = dist(eye, foe.pos);
      const off = Math.hypot(wrapAngle(yawTo(eye, foe.pos) - this.yaw), pitchTo(eye, foe.pos) - this.pitch);
      hold = range > 5 && this.burstPause <= match.tick;
      if (gi < 0) {
        hold = false;
        if (range < 1.8) buttons |= Btn.Fire;
      } else if (this.burstPause <= match.tick && off < Math.atan(0.45 / range) + (range < 8 ? 0.05 : 0.015) + me.sim.recoil * 0.004) {
        const still = Math.hypot(me.sim.vx, me.sim.vz) < def.speed * 0.4 || range < 7;
        // Semi-automatic weapons need the trigger released between shots.
        if (still && (def.auto || !me.sim.fireHeld)) buttons |= Btn.Fire;
        if (me.sim.lastShot === me.sim.clock) this.burst--;
        if (this.burst <= 0) {
          this.burst = range > 22 ? 3 + Math.floor(match.rnd() * 2) : range > 11 ? 6 : 14;
          this.burstPause = match.tick + secs(range > 11 ? 0.28 + match.rnd() * 0.2 : 0.12);
        }
      }
    }
    if (gi >= 0 && !engaged && !this.nade) {
      const calm = !foe || match.tick - foe.seen > secs(1.5);
      if (me.sim.mag[gi] < def.mag * (calm ? 0.6 : 0.15)) buttons |= Btn.Reload;
    }

    // --- Movement ---
    let dir: { x: number; z: number } | null = null;
    if (wish.use) buttons |= Btn.Use;
    else if (engaged && foe && this.stance !== 'cover') {
      if (!hold && gi >= 0) dir = this.strafeDir(foe.pos);
      else if (gi < 0) dir = this.steer(foe.pos);
      if (hold && dist(eye, foe.pos) > 18 && this.skill > 0.45) buttons |= Btn.Duck;
    } else if (wish.goal && !hold) dir = this.steer(wish.goal);
    if (dir) buttons |= this.toButtons(dir);
    if (wish.walk) buttons |= Btn.Walk;
    if (match.tick < this.jumpUntil) buttons |= Btn.Jump;
    if (me.sim.frozen) this.stuckCheck = match.tick + secs(1);
    this.checkStuck(dir !== null && !me.sim.frozen);

    return { seq: ++this.seq, buttons, yaw: Math.fround(this.yaw), pitch: Math.fround(this.pitch), select, viewTick: match.tick };
  }

  // --- Senses -------------------------------------------------------------------------------------------------------
  private perceive(): void {
    const { match, me } = this;
    if (match.tick < me.blindUntil - secs(0.6)) {
      if (this.contact) this.contact.visible = false;
      return;
    }
    const eye = eyePos(me.sim);
    let best: { p: ServerPlayer; aim: Vec3; score: number } | null = null;
    for (const p of match.players.values()) {
      if (p.team === me.team || !p.alive) continue;
      const pose = { ...p.sim, yaw: p.yaw };
      const chest = chestCenter(pose);
      const d = dist(eye, chest);
      if (d > 75) continue;
      const known = this.contact?.id === p.id && this.contact.visible;
      if (!known && Math.abs(wrapAngle(yawTo(eye, chest) - this.yaw)) > 1.05 && d > 2.5) continue;
      const head = headCenter(pose);
      const seesChest = match.phys.lineOfSight(eye, chest);
      if (!seesChest && !match.phys.lineOfSight(eye, head)) continue;
      if (match.grenades.smokeBlocks(eye, chest)) continue;
      const score = d - (known ? 6 : 0);
      if (!best || score < best.score) best = { p, aim: this.headshots || !seesChest ? head : chest, score };
    }
    const c = this.contact;
    if (best) {
      if (me.team === Team.CT) match.intel.report(best.p.id, best.p.sim, match.tick);
      if (!c || c.id !== best.p.id || !c.visible) {
        const again = c?.id === best.p.id && match.tick - c.seen < secs(1.5);
        // Standing still with the crosshair already there is quicker than meeting someone on the run.
        const ready = Math.hypot(me.sim.vx, me.sim.vz) < 1 && Math.abs(wrapAngle(yawTo(eye, best.aim) - this.yaw)) < 0.3;
        this.contact = { id: best.p.id, pos: best.aim, since: again ? match.tick - this.reaction * 0.5 : ready ? match.tick - this.reaction * 0.35 : match.tick, seen: match.tick, visible: true };
        this.headshots = match.rnd() < lerp(0.1, 0.5, this.skill);
        this.burst = 0;
        this.maybeRetreat();
      } else {
        c.pos = best.aim;
        c.seen = match.tick;
      }
    } else if (c) {
      const target = match.players.get(c.id);
      if (!target?.alive || match.tick - c.seen > secs(6)) {
        this.contact = null;
        if (this.stance !== 'objective') this.stance = 'objective';
      } else if (c.visible) {
        c.visible = false;
        this.afterLosing(c);
      }
    }
  }

  /** Wounded or empty bots fall back behind cover, then peek the same angle again. */
  private maybeRetreat(): void {
    const { me, match } = this;
    const gi = gunIndex(me.sim.active);
    const dry = gi >= 0 && me.sim.mag[gi] <= 3;
    // Holding alone against several: stay alive until help comes.
    const swamped = me.team === Team.CT && match.phase === Phase.Live && this.area !== 'Mid' && match.intel.count(this.area, match.tick) >= 2
      && !match.team(me.team).some((p) => p !== me && p.alive && dist(p.sim, me.sim) < 12);
    if (!(dry || swamped || (me.hp < 45 && match.rnd() < 0.6)) || !this.contact) return;
    const threat = this.contact.pos;
    const spot = match.nav.search(me.sim, 220, (n) => !match.phys.lineOfSight(v3(n.x, n.y + 1.3, n.z), threat));
    if (!spot) return;
    this.hold = spot;
    this.stance = 'cover';
    this.stanceUntil = match.tick + secs(2.4);
  }

  private afterLosing(c: Contact): void {
    const { match, me } = this;
    if (this.stance === 'cover') return;
    const d = dist(me.sim, c.pos);
    for (const w of [WeaponId.HE, WeaponId.Flash]) {
      if (owns(me.sim, w) && d > 9 && d < 24 && match.rnd() < 0.4) {
        this.nade = { weapon: w, at: c.pos, until: match.tick + secs(1.7) };
        return;
      }
    }
    if (match.rnd() < 0.5) this.startPeek(c.pos);
  }

  private startPeek(threat: Vec3): void {
    const { match, me } = this;
    const spot = match.nav.search(me.sim, 200, (n) => match.phys.lineOfSight(v3(n.x, n.y + MOVE.standEye, n.z), threat));
    if (!spot) return;
    this.hold = spot;
    this.stance = 'peek';
    this.stanceUntil = match.tick + secs(2.5);
  }

  private refreshAimError(foe: Contact): void {
    const { match } = this;
    if (match.tick < this.aimError.next) return;
    const settle = Math.exp(-(match.tick - foe.since) / secs(0.7));
    const size = lerp(0.05, 0.016, this.skill) * (0.4 + 0.9 * settle);
    this.aimError = { yaw: (match.rnd() - 0.5) * 2 * size, pitch: (match.rnd() - 0.5) * size, next: match.tick + secs(0.18 + match.rnd() * 0.2) };
  }

  private throwAngles(from: Vec3, to: Vec3): { yaw: number; pitch: number } {
    const g = MOVE.gravity * 0.6;
    const v2 = THROW_SPEED * THROW_SPEED;
    const d = Math.max(1, dist2d(from, to));
    const h = to.y - from.y;
    const disc = v2 * v2 - g * (g * d * d + 2 * h * v2);
    const angle = disc > 0 ? Math.atan((v2 - Math.sqrt(disc)) / (g * d)) : 0.7;
    // The throw itself adds a little upward bias.
    return { yaw: yawTo(from, to), pitch: clamp(angle - 0.08, -1, 1) };
  }

  // --- Decisions ----------------------------------------------------------------------------------------------------------
  private decide(): { goal: Vec3 | null; look: Vec3 | null; use: boolean; walk: boolean } {
    const { match, me } = this;
    const out = { goal: null as Vec3 | null, look: this.lookAhead(), use: false, walk: false };
    if (this.stance !== 'objective' && this.hold) {
      out.goal = this.hold;
      if (dist2d(me.sim, this.hold) < 0.6 && this.contact) out.look = this.contact.pos;
      if (match.tick > this.stanceUntil) {
        const wasCover = this.stance === 'cover';
        this.stance = 'objective';
        this.hold = null;
        if (wasCover && this.contact) this.startPeek(this.contact.pos);
      }
      return out;
    }

    const { bomb } = match;
    const zones = match.phys.map.callouts;
    const zone = (id: string): Zone => zones.find((z) => z.id === id) ?? zones[0];
    const visible = this.contact?.visible ?? false;

    if (bomb.state === BombState.Planted) {
      if (me.team === Team.CT) {
        const others = match.team(Team.CT).filter((p) => p.alive);
        const closest = others.every((p) => p === me || dist(p.sim, bomb.pos) >= dist(me.sim, bomb.pos));
        // Arrive together where time allows, instead of one after another.
        const gap = dist(me.sim, bomb.pos);
        const late = others.some((p) => p !== me && dist(p.sim, bomb.pos) > gap + 9);
        if (late && gap > 13 && gap < 22 && match.bombTimeLeft() > 20) out.goal = this.hold ??= v3(me.sim.x, me.sim.y, me.sim.z);
        else if (closest || gap > 14) {
          this.hold = null;
          out.goal = bomb.pos;
        }
        else out.goal = this.holdNear(bomb.pos, 8);
        if (closest && match.canDefuse(me) && !visible) out.use = true;
        if (out.use) out.look = bomb.pos;
      } else {
        out.goal = this.holdNear(bomb.pos, 11);
        if (dist2d(me.sim, out.goal) < 1) out.look = this.nearestThreatAngle(bomb.site === 'B' ? 'B' : 'A');
      }
      return out;
    }

    if (me.team === Team.T) {
      if (bomb.state === BombState.Dropped) {
        const mates = match.team(Team.T).filter((p) => p.alive);
        if (mates.every((p) => p === me || dist(p.sim, bomb.pos) >= dist(me.sim, bomb.pos))) {
          out.goal = bomb.pos;
          return out;
        }
      }
      const carrying = bomb.carrier === me.id;
      if (carrying && match.phase === Phase.Live && match.siteAt(me.sim) === match.attackSite && !visible) {
        if (!this.hold || match.siteAt(this.hold) === '') this.hold = match.nav.randomIn(match.phys.map.sites[match.attackSite], match.rnd);
        if (this.hold && dist2d(me.sim, this.hold) < 0.8) out.use = true;
        out.goal = this.hold;
        return out;
      }
      const next = this.route[0];
      if (next) {
        if (!this.hold) this.hold = match.nav.randomIn(next.endsWith('Site') ? match.phys.map.sites[match.attackSite] : zone(next), match.rnd);
        out.goal = this.hold;
        if (this.hold && dist2d(me.sim, this.hold) < 2.2) {
          this.route.shift();
          this.hold = null;
          if (owns(me.sim, WeaponId.Smoke) && match.rnd() < 0.7) {
            const site = match.phys.map.sites[match.attackSite];
            const at = v3((site.min.x + site.max.x) / 2, 0.5, (site.min.z + site.max.z) / 2);
            if (dist(at, me.sim) < 25) this.nade = { weapon: WeaponId.Smoke, at, until: match.tick + secs(1.7) };
          }
        }
        return out;
      }
      out.goal = this.patrol(zone(`${match.attackSite} Site`), 5);
      if (out.goal && dist2d(me.sim, out.goal) < 1) out.look = this.nearestThreatAngle(match.attackSite);
      return out;
    }

    this.rotate();
    out.goal = this.patrol(zone(this.area === 'Mid' ? 'CT Mid' : `${this.area} Site`), 26);
    if (out.goal && dist2d(me.sim, out.goal) < 1) out.look = this.nearestThreatAngle(this.area);
    return out;
  }

  /** Goes to help the site being attacked. One defender stays behind until nearly the whole attack has shown itself. */
  private rotate(): void {
    const { match, me } = this;
    const [a, b] = [match.intel.count('A', match.tick), match.intel.count('B', match.tick)];
    const hot = a > b ? 'A' : 'B';
    const n = Math.max(a, b);
    if (a === b || this.area === hot) {
      this.rotateAt = 0;
      return;
    }
    const post = match.team(me.team).filter((p) => p.alive && p.brain?.area === this.area);
    const stays = this.area !== 'Mid' && post[0] === me;
    if (n < (this.area === 'Mid' ? 1 : stays ? 4 : 2)) return;
    this.rotateAt ||= match.tick + secs(1.5 + match.rnd() * 2.5);
    if (match.tick < this.rotateAt) return;
    this.rotateAt = 0;
    this.area = hot;
    this.hold = null;
  }

  /** Holds a random spot with a view of a likely approach, moving on every few seconds. */
  private patrol(z: Zone, seconds: number): Vec3 | null {
    const { match } = this;
    if (!this.hold || match.tick > this.holdUntil) {
      const { watch } = match.phys.map.tactics;
      const angles = z.id === 'CT Mid' ? watch.Mid : z.id === 'A Site' ? watch.A : watch.B;
      this.hold = this.post(z, angles);
      this.holdUntil = match.tick + secs(seconds * (0.7 + match.rnd()));
    }
    return this.hold;
  }
  /** Of a few random spots watching an approach, the one with cover a step away that is open to the fewest other angles. */
  private post(z: Zone, angles: Vec3[]): Vec3 | null {
    const { match } = this;
    const { phys } = match;
    const eye = (n: Vec3): Vec3 => v3(n.x, n.y + MOVE.standEye, n.z);
    let best: { at: Vec3; score: number } | null = null;
    for (let i = 0; i < 6; i++) {
      const at = match.nav.randomIn(z, match.rnd, (n) => angles.some((a) => phys.lineOfSight(eye(n), a)));
      if (!at) return null;
      const open = angles.filter((a) => phys.lineOfSight(eye(at), a));
      const l = dist2d(at, open[0] ?? at) || 1;
      const [sx, sz] = open[0] ? [-(open[0].z - at.z) / l, (open[0].x - at.x) / l] : [0, 0];
      const covered = open[0] && [-1.3, 1.3].some((k) => !phys.lineOfSight(v3(at.x + sx * k, at.y + MOVE.standEye, at.z + sz * k), open[0]));
      const score = (covered ? 2 : 0) - open.length + clamp(l / 15, 0, 1) - (match.team(this.me.team).some((p) => p !== this.me && p.alive && dist2d(p.sim, at) < 3) ? 2 : 0);
      if (!best || score > best.score) best = { at, score };
    }
    return best?.at ?? null;
  }
  private holdNear(p: Vec3, radius: number): Vec3 {
    const { match } = this;
    if (!this.hold || dist2d(this.hold, p) > radius + 1) {
      const z: Zone = { id: `near_${match.round}_${Math.round(p.x)}_${Math.round(p.z)}_${radius}`, min: v3(p.x - radius, -1, p.z - radius), max: v3(p.x + radius, 4, p.z + radius) };
      this.hold = match.nav.randomIn(z, match.rnd, (n) => dist2d(n, p) > 3 && dist2d(n, p) < radius && match.phys.lineOfSight(v3(n.x, n.y + 1.5, n.z), v3(p.x, p.y + 0.4, p.z))) ?? p;
    }
    return this.hold;
  }
  private nearestThreatAngle(area: 'A' | 'B' | 'Mid'): Vec3 {
    const eye = eyePos(this.me.sim);
    const all = this.match.phys.map.tactics.watch[area];
    const open = all.filter((a) => this.match.phys.lineOfSight(eye, a));
    const list = open.length ? open : all;
    // Alternate between angles every few seconds.
    return list[Math.floor(this.match.tick / secs(3) + this.me.id) % list.length];
  }

  // --- Locomotion ------------------------------------------------------------------------------------------------------------
  private lookAhead(): Vec3 | null {
    const p = this.path[Math.min(7, this.path.length - 1)];
    return p && dist2d(p, this.me.sim) > 0.8 ? v3(p.x, p.y + 1.5, p.z) : null;
  }

  private steer(goal: Vec3): { x: number; z: number } | null {
    const { match, me } = this;
    if (dist2d(me.sim, goal) < 0.45 && Math.abs(me.sim.y - goal.y) < 1) return null;
    if (!this.pathGoal || dist(this.pathGoal, goal) > 1.2 || this.path.length === 0) {
      this.pathGoal = goal;
      this.path = match.nav.path(me.sim, goal, 0.15 + (me.id % 5) * 0.12);
      if (this.path.length === 0) return null;
    }
    while (this.path.length > 1 && dist2d(this.path[0], me.sim) < 0.55 && Math.abs(this.path[0].y - me.sim.y) < 1.2) this.path.shift();
    // Cut corners where the straight line is clear.
    if ((match.tick + me.id) % 8 === 0) {
      for (const i of [10, 5, 2]) {
        if (i < this.path.length && match.nav.walkable(me.sim, this.path[i])) {
          this.path.splice(0, i);
          break;
        }
      }
    }
    const next = this.path[0];
    const d = norm(v3(next.x - me.sim.x, 0, next.z - me.sim.z));
    if (this.path.length === 1 && dist2d(next, me.sim) < 0.4) {
      this.path = [];
      return null;
    }
    // Keep a little space between teammates.
    for (const p of match.players.values()) {
      if (p === me || !p.alive || p.team !== me.team) continue;
      const gap = dist2d(p.sim, me.sim);
      if (gap < 0.9 && gap > 0.01) {
        d.x += ((me.sim.x - p.sim.x) / gap) * 0.5;
        d.z += ((me.sim.z - p.sim.z) / gap) * 0.5;
      }
    }
    return d;
  }

  private strafeDir(foe: Vec3): { x: number; z: number } {
    const { match, me } = this;
    if (match.tick > this.strafeUntil) {
      this.strafe = match.rnd() < 0.5 ? -1 : 1;
      this.strafeUntil = match.tick + secs(0.3 + match.rnd() * 0.4);
    }
    const f = norm(sub(foe, me.sim));
    const side = { x: -f.z * this.strafe, z: f.x * this.strafe };
    // Do not strafe off a ledge or into a wall.
    if (!match.nav.walkable(me.sim, mad(me.sim, v3(side.x, 0, side.z), 1.2))) this.strafe *= -1;
    return side;
  }

  private toButtons(d: { x: number; z: number }): number {
    const f = -Math.sin(this.yaw) * d.x - Math.cos(this.yaw) * d.z;
    const r = Math.cos(this.yaw) * d.x - Math.sin(this.yaw) * d.z;
    return (f > 0.38 ? Btn.Forward : f < -0.38 ? Btn.Back : 0) | (r > 0.38 ? Btn.Right : r < -0.38 ? Btn.Left : 0);
  }

  private checkStuck(moving: boolean): void {
    const { match, me } = this;
    if (match.tick < this.stuckCheck) return;
    if (moving && dist2d(this.stuckAt, me.sim) < 0.35) {
      this.stuckCount++;
      this.jumpUntil = match.tick + 6;
      this.path = [];
      if (this.stuckCount > 2) {
        this.hold = null;
        this.stuckCount = 0;
      }
    } else this.stuckCount = 0;
    this.stuckAt = v3(me.sim.x, me.sim.y, me.sim.z);
    this.stuckCheck = match.tick + secs(0.7);
  }

  private buy(): void {
    const { match, me } = this;
    this.buyAt = -1;
    if (match.phase !== Phase.Buy) return;
    const buy = (i: Parameters<Match['buy']>[1]): boolean => match.buy(me.id, i);
    if (!owns(me.sim, WeaponId.Rifle)) {
      if (me.money >= 3700) buy('rifle');
      else if (me.money >= 2300 && !owns(me.sim, WeaponId.Smg)) buy('smg');
    }
    if (!buy('helmet')) buy('armor');
    if (me.team === Team.CT && match.rnd() < 0.5) buy('kit');
    for (const i of ['he', 'smoke', 'flash'] as const) if (match.rnd() < 0.55 && me.money > 500) buy(i);
  }
}

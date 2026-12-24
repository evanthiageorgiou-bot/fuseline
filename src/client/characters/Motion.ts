import { clamp, lerp, wrapAngle } from '../../shared/math';

/** Where one foot is this frame. Offsets run along the direction of travel. */
export interface Step {
  /** Metres ahead of (or behind) its resting place. */
  along: number;
  lift: number;
  /** Heel up is positive. */
  roll: number;
  /** Turn relative to the body. */
  yaw: number;
}
export interface MotionInput {
  vx: number;
  vz: number;
  yaw: number;
  duck: number;
  grounded: boolean;
  reloading: boolean;
  /** Seconds a full reload of the held weapon takes. */
  reloadTime: number;
}

/** Body turn at which someone standing still has to move their feet. */
const TWIST = 0.8;
const TURN_TIME = 0.34;
const ease = (t: number): number => t * t * (3 - 2 * t);
const fract = (v: number): number => v - Math.floor(v);

/**
 * The part of an animation that has memory: footfalls, turning on the spot, landing, recoil and the stages of a reload.
 * It never moves the head, because that has to stay where the server's hitbox is.
 */
export class Motion {
  /** Walk cycle, in cycles. */
  private cycle = 0;
  private speed = 0;
  private lastVx = 0;
  private lastVz = 0;
  /** World heading of the right and left foot. */
  private feet: [number, number] | null = null;
  private turn: { t: number; from: [number, number]; to: number } | null = null;
  private fallSpeed = 0;
  private airborne = 0;
  private dip = 0;
  private dipV = 0;
  private kickV = 0;
  private reloadFor = -1;
  private reloadTime = 1;
  time = Math.random() * 10;
  /** 0 to about 1: how far the last shot has thrown the weapon back. */
  kick = 0;
  /** Hips pushed against the acceleration, in world metres, so the body leans into a start and out of a stop. */
  leanX = 0;
  leanZ = 0;
  readonly steps: [Step, Step] = [{ along: 0, lift: 0, roll: 0, yaw: 0 }, { along: 0, lift: 0, roll: 0, yaw: 0 }];

  /** A round was fired. */
  fire(strength: number): void {
    this.kickV += 17 * strength;
  }
  /** Knees giving after a landing, in metres. */
  get crouch(): number {
    return clamp(this.dip, 0, 0.24);
  }
  get air(): number {
    return clamp(this.airborne / 0.12, 0, 1);
  }
  /** 0 to 1 through a reload, or -1. */
  get reload(): number {
    return this.reloadFor < 0 ? -1 : clamp(this.reloadFor / this.reloadTime, 0, 1);
  }
  /** Rises and falls twice per cycle, highest between footfalls. */
  get bob(): number {
    return Math.abs(Math.sin(this.cycle * Math.PI * 2)) * 0.03 * clamp(this.speed / 5, 0, 1) * (1 - this.air);
  }
  /** Weight shifting over whichever foot is down. */
  get sway(): number {
    return Math.sin(this.cycle * Math.PI * 2) * 0.022 * clamp(this.speed / 2.5, 0, 1);
  }

  /** Metres covered by one full cycle, the share of it each foot spends on the ground, and how far it reaches. */
  static gait(speed: number): { length: number; duty: number; reach: number } {
    const length = clamp(0.62 + 0.32 * speed, 0.7, 2.2);
    const duty = lerp(0.6, 0.38, clamp(speed / 5, 0, 1));
    // A planted foot must slide back under the body exactly as fast as the body moves over it.
    return { length, duty, reach: (duty * length) / 2 };
  }

  update(dt: number, i: MotionInput): void {
    this.time += dt;
    this.speed = Math.hypot(i.vx, i.vz);
    const { length, duty, reach } = Motion.gait(this.speed);
    this.cycle = fract(this.cycle + (this.speed * dt) / length);
    const walking = clamp((this.speed - 0.15) / 0.5, 0, 1);

    this.turnFeet(dt, i, walking);
    [0, 1].forEach((n) => {
      const s = this.steps[n];
      const u = fract(this.cycle + n * 0.5);
      if (u < duty) {
        const t = u / duty;
        s.along = reach * (1 - 2 * t) * walking;
        s.lift = 0;
        // Heel strikes first, then the foot rolls onto the toes.
        s.roll = (t < 0.15 ? -0.3 * (1 - t / 0.15) : t > 0.7 ? 0.55 * ((t - 0.7) / 0.3) : 0) * walking;
      } else {
        const t = (u - duty) / (1 - duty);
        s.along = reach * (2 * ease(t) - 1) * walking;
        s.lift = Math.sin(Math.PI * t) * lerp(0.09, 0.2, clamp(this.speed / 5, 0, 1)) * walking * (1 - i.duck * 0.55);
        s.roll = lerp(0.75, -0.3, t) * walking;
      }
      if (this.turn) s.lift = Math.max(s.lift, Math.sin(Math.PI * clamp(this.turn.t * 2 - n, 0, 1)) * 0.07);
    });

    const k = 1 - Math.exp(-dt * 7);
    if (dt > 0) {
      const push = (a: number): number => clamp(a * 0.006, -0.09, 0.09);
      this.leanX += (-push((i.vx - this.lastVx) / dt) - i.vx * 0.007 - this.leanX) * k;
      this.leanZ += (-push((i.vz - this.lastVz) / dt) - i.vz * 0.007 - this.leanZ) * k;
    }
    this.lastVx = i.vx;
    this.lastVz = i.vz;

    if (!i.grounded) {
      this.airborne += dt;
      this.fallSpeed = Math.min(1, this.airborne / 0.6);
    } else {
      // Harder landings bend the knees further.
      if (this.airborne > 0.1) this.dipV += 1.1 + 2.2 * this.fallSpeed;
      this.airborne = 0;
    }
    [this.dip, this.dipV] = spring(this.dip, this.dipV, 190, 21, dt);
    [this.kick, this.kickV] = spring(this.kick, this.kickV, 420, 32, dt);

    if (!i.reloading) this.reloadFor = -1;
    else {
      this.reloadFor = this.reloadFor < 0 ? 0 : this.reloadFor + dt;
      this.reloadTime = Math.max(0.3, i.reloadTime);
    }
  }

  /** Standing still, feet stay where they are until the body has twisted too far; then they step round one after the other. */
  private turnFeet(dt: number, i: MotionInput, walking: number): void {
    this.feet ??= [i.yaw, i.yaw];
    const { feet } = this;
    if (walking > 0 || !i.grounded) {
      this.turn = null;
      const k = 1 - Math.exp(-dt * 16);
      feet[0] += wrapAngle(i.yaw - feet[0]) * k;
      feet[1] += wrapAngle(i.yaw - feet[1]) * k;
    } else {
      if (!this.turn && Math.max(...feet.map((f) => Math.abs(wrapAngle(i.yaw - f)))) > TWIST) this.turn = { t: 0, from: [...feet], to: i.yaw };
      if (this.turn) {
        const { turn } = this;
        turn.t = Math.min(1, turn.t + dt / TURN_TIME);
        // Follow someone who keeps turning.
        turn.to = i.yaw;
        [0, 1].forEach((n) => (feet[n] = turn.from[n] + wrapAngle(turn.to - turn.from[n]) * ease(clamp(turn.t * 2 - n, 0, 1))));
        if (turn.t >= 1) this.turn = null;
      }
    }
    [0, 1].forEach((n) => {
      // A knee only twists so far, even if a flick turns the body faster than the feet can follow.
      const d = clamp(wrapAngle(feet[n] - i.yaw), -1.25, 1.25);
      feet[n] = i.yaw + d;
      this.steps[n].yaw = d;
    });
  }
}

/** Damped spring toward zero. Steps are short, so a slow frame cannot make it blow up. */
const spring = (x: number, v: number, stiff: number, damp: number, dt: number): [number, number] => {
  for (let left = Math.min(dt, 0.1); left > 1e-6; left -= 0.008) {
    const h = Math.min(left, 0.008);
    v += (-stiff * x - damp * v) * h;
    x += v * h;
  }
  return [x, v];
};

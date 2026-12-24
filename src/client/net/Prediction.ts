import { TICK_DT } from '../../shared/constants';
import { lerp, v3, type Vec3 } from '../../shared/math';
import type { PhysicsWorld } from '../../shared/sim/physics';
import { stepPlayer } from '../../shared/sim/player';
import { cloneSim, eyeHeight, type InputCmd, type PlayerSim, type SimEvent } from '../../shared/types';

/** Runs the local player ahead of the server and replays unacknowledged input whenever a snapshot arrives. */
export class Prediction {
  sim: PlayerSim | null = null;
  private prev: PlayerSim | null = null;
  private pending: InputCmd[] = [];
  /** Visual offset that hides corrections; decays to zero. */
  private readonly error = v3();
  /** Hides the vertical pop of stair steps. */
  private stepOffset = 0;
  lastError = 0;
  corrections = 0;

  constructor(private readonly phys: PhysicsWorld, private readonly id: number) {}

  get pendingCount(): number {
    return this.pending.length;
  }

  predict(cmd: InputCmd): SimEvent[] {
    if (!this.sim) return [];
    this.pending.push(cmd);
    if (this.pending.length > 128) this.pending.shift();
    this.prev = cloneSim(this.sim);
    const events: SimEvent[] = [];
    stepPlayer(this.sim, cmd, this.id, this.phys, events);
    const dy = this.sim.y - this.prev.y;
    if (this.sim.grounded && this.prev.grounded && Math.abs(dy) > 0.06) this.stepOffset -= dy;
    return events;
  }

  reconcile(server: PlayerSim | null, ack: number): void {
    if (!server) {
      this.sim = this.prev = null;
      this.pending = [];
      return;
    }
    this.pending = this.pending.filter((c) => c.seq > ack);
    const old = this.sim;
    const replay = cloneSim(server);
    for (const c of this.pending) stepPlayer(replay, c, this.id, this.phys, []);
    if (old) {
      const dx = old.x - replay.x;
      const dy = old.y - replay.y;
      const dz = old.z - replay.z;
      this.lastError = Math.hypot(dx, dy, dz);
      if (this.lastError > 1e-4) this.corrections++;
      if (this.lastError > 2) {
        // Teleport or respawn: do not smooth across the map.
        this.error.x = this.error.y = this.error.z = 0;
        this.stepOffset = 0;
        this.prev = cloneSim(replay);
      } else {
        this.error.x += dx;
        this.error.y += dy;
        this.error.z += dz;
        if (this.prev && this.lastError > 1e-4) {
          this.prev.x -= dx;
          this.prev.y -= dy;
          this.prev.z -= dz;
        }
      }
    }
    this.sim = replay;
    this.prev ??= cloneSim(replay);
  }

  /** Smoothed eye position between the last two predicted ticks. `alpha` is the fraction into the next tick. */
  eye(alpha: number, dt: number): Vec3 | null {
    const { sim, prev } = this;
    if (!sim || !prev) return null;
    const k = Math.exp(-dt * 12);
    this.error.x *= k;
    this.error.y *= k;
    this.error.z *= k;
    this.stepOffset *= Math.exp(-dt * 14);
    return v3(
      lerp(prev.x, sim.x, alpha) + this.error.x,
      lerp(prev.y + eyeHeight(prev.duck), sim.y + eyeHeight(sim.duck), alpha) + this.error.y + this.stepOffset,
      lerp(prev.z, sim.z, alpha) + this.error.z,
    );
  }
  static readonly dt = TICK_DT;
}

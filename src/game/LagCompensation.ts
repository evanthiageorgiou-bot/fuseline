import { SNAPSHOT_EVERY } from '../shared/constants';
import { clamp, lerp, lerpAngle } from '../shared/math';
import type { Pose } from '../shared/sim/hitboxes';

const SIZE = 64;

/** Ring buffer of recent poses per player, indexed by server tick. */
export class LagCompensation {
  private readonly tracks = new Map<number, Array<(Pose & { tick: number }) | undefined>>();
  private latest = 0;

  record(tick: number, id: number, p: Pose): void {
    this.latest = tick;
    let t = this.tracks.get(id);
    if (!t) this.tracks.set(id, (t = new Array<undefined>(SIZE).fill(undefined)));
    t[tick % SIZE] = { tick, x: p.x, y: p.y, z: p.z, yaw: p.yaw, duck: p.duck };
  }
  /** Call on respawn or teleport so nobody can be hit along the path between the two places. */
  forget(id: number): void {
    this.tracks.delete(id);
  }

  /**
   * Pose at a fractional tick. Interpolates between the same snapshot ticks the client blended,
   * so the rewound hitbox sits where the shooter actually saw the model.
   */
  poseAt(id: number, tick: number): Pose | null {
    const track = this.tracks.get(id);
    if (!track) return null;
    const get = (t: number) => {
      const e = track[t % SIZE];
      return e && e.tick === t ? e : null;
    };
    const t = clamp(tick, 0, this.latest);
    const a = Math.floor(t / SNAPSHOT_EVERY) * SNAPSHOT_EVERY;
    const p = get(a);
    const q = get(Math.min(a + SNAPSHOT_EVERY, this.latest));
    if (!p || !q) return p ?? q ?? get(this.latest);
    const k = clamp((t - a) / SNAPSHOT_EVERY, 0, 1);
    return { x: lerp(p.x, q.x, k), y: lerp(p.y, q.y, k), z: lerp(p.z, q.z, k), yaw: lerpAngle(p.yaw, q.yaw, k), duck: lerp(p.duck, q.duck, k) };
  }
}

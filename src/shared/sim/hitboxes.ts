import { add, rayCapsule, raySphere, v3, type Vec3 } from '../math';
import { bodyHeight } from '../types';
import { MOVE } from '../config/movement';

export type HitGroup = 'head' | 'chest' | 'stomach' | 'legs';
export const GROUP_MUL: Record<Exclude<HitGroup, 'head'>, number> = { chest: 1, stomach: 1.25, legs: 0.75 };

/** The part of a player that lag compensation has to rewind. */
export interface Pose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  duck: number;
}
export interface BodyHit {
  t: number;
  group: HitGroup;
}

/** Offsets match the procedural character rig in client/characters. */
export const HEAD_RADIUS = 0.135;
export const headCenter = (p: Pose): Vec3 => {
  const k = bodyHeight(p.duck) / MOVE.standHeight;
  const fwd = 0.05 + 0.08 * p.duck;
  return v3(p.x - Math.sin(p.yaw) * fwd, p.y + 1.67 * k, p.z - Math.cos(p.yaw) * fwd);
};
export const chestCenter = (p: Pose): Vec3 => v3(p.x, p.y + 1.25 * (bodyHeight(p.duck) / MOVE.standHeight), p.z);

/** Nearest hit of a ray on a posed player. */
export const rayPlayer = (o: Vec3, d: Vec3, p: Pose, maxT: number): BodyHit | null => {
  const k = bodyHeight(p.duck) / MOVE.standHeight;
  const feet = v3(p.x, p.y, p.z);
  // Broad test first: most rays miss most players.
  if (rayCapsule(o, d, add(feet, v3(0, 0.3, 0)), add(feet, v3(0, 1.6 * k, 0)), 0.5) < 0) return null;
  const rx = Math.cos(p.yaw) * 0.12;
  const rz = -Math.sin(p.yaw) * 0.12;
  const at = (y: number, side: number): Vec3 => v3(p.x + rx * side, p.y + y * k, p.z + rz * side);
  let best: BodyHit | null = null;
  const consider = (t: number, group: HitGroup): void => {
    if (t >= 0 && t <= maxT && (!best || t < best.t)) best = { t, group };
  };
  consider(raySphere(o, d, headCenter(p), HEAD_RADIUS), 'head');
  consider(rayCapsule(o, d, at(1.38, -1), at(1.38, 1), 0.17), 'chest');
  consider(rayCapsule(o, d, at(1.12, -0.7), at(1.12, 0.7), 0.17), 'stomach');
  consider(rayCapsule(o, d, at(0.12, -0.9), at(0.92, -0.75), 0.105), 'legs');
  consider(rayCapsule(o, d, at(0.12, 0.9), at(0.92, 0.75), 0.105), 'legs');
  return best;
};

/** Source-style movement values converted to metres (1 unit = 0.0254 m). */
export const MOVE = {
  radius: 0.36,
  standHeight: 1.83,
  duckHeight: 1.37,
  standEye: 1.63,
  duckEye: 1.17,
  duckTime: 0.16,
  accelerate: 5.6,
  friction: 5.2,
  stopSpeed: 2.03,
  airAccelerate: 12,
  /** Cap on the speed air acceleration can add along the wish direction: this is what makes strafing work. */
  airSpeedCap: 0.76,
  gravity: 20.3,
  jumpSpeed: 7.65,
  maxFall: 60,
  walkMul: 0.52,
  duckMul: 0.36,
  ladderSpeed: 3.6,
  stepHeight: 0.46,
  maxSlopeDeg: 46,
  snapDistance: 0.3,
  /** Speed above which footsteps are audible. */
  audibleSpeed: 3.6,
  strideLength: 2.05,
  /** Fall speed where damage starts, and damage per m/s beyond it. */
  safeFall: 13.5,
  fallDamage: 9,
} as const;

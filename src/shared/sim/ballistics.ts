import { SURFACES, type SurfaceId } from '../config/surfaces';
import { WeaponId, WEAPONS } from '../config/weapons';
import { mad, type Vec3 } from '../math';
import { GROUP_MUL, rayPlayer, type HitGroup, type Pose } from './hitboxes';
import type { PhysicsWorld } from './physics';

export interface Target extends Pose {
  id: number;
}
export interface Impact {
  pos: Vec3;
  normal: Vec3;
  surface: SurfaceId;
  exit: boolean;
}
export interface ShotHit {
  id: number;
  group: HitGroup;
  /** Before armour. */
  damage: number;
  pos: Vec3;
  wallbang: boolean;
}
export interface ShotResult {
  impacts: Impact[];
  hit: ShotHit | null;
  end: Vec3;
}

const MAX_WALLS = 3;
const FALLOFF_STEP = 12.7;

/**
 * Traces one hitscan round through the level and a set of posed players, spending penetration power on
 * each wall according to its surface tag. Stops at the first player hit.
 */
export const traceShot = (phys: PhysicsWorld, origin: Vec3, dir: Vec3, weapon: WeaponId, targets: Iterable<Target>): ShotResult => {
  const def = WEAPONS[weapon];
  const impacts: Impact[] = [];
  let power = def.penetration;
  let keep = 1;
  let travelled = 0;
  let from = origin;

  for (let wall = 0; ; wall++) {
    const remaining = def.range - travelled;
    const world = phys.raycast(from, dir, remaining);
    const limit = world ? world.t : remaining;

    let bestT = limit;
    let hit: ShotHit | null = null;
    for (const target of targets) {
      const h = rayPlayer(from, dir, target, bestT);
      if (!h) continue;
      bestT = h.t;
      const mul = h.group === 'head' ? def.headMul : GROUP_MUL[h.group];
      hit = {
        id: target.id, group: h.group, pos: mad(from, dir, h.t), wallbang: wall > 0,
        damage: def.damage * Math.pow(def.falloff, (travelled + h.t) / FALLOFF_STEP) * mul * keep,
      };
    }
    if (hit) return { impacts, hit, end: hit.pos };
    if (!world) return { impacts, hit: null, end: mad(from, dir, remaining) };

    impacts.push({ pos: world.point, normal: world.normal, surface: world.surface, exit: false });
    const surf = SURFACES[world.surface];
    if (wall >= MAX_WALLS || power <= 0) return { impacts, hit: null, end: world.point };
    const depth = phys.thickness(world, dir, power / surf.resistance + 0.02);
    const cost = depth * surf.resistance;
    if (!Number.isFinite(cost) || cost > power) return { impacts, hit: null, end: world.point };

    keep *= surf.entryKeep * (1 - 0.6 * (cost / def.penetration));
    power -= cost;
    const exit = mad(world.point, dir, depth);
    impacts.push({ pos: exit, normal: { x: -world.normal.x, y: -world.normal.y, z: -world.normal.z }, surface: world.surface, exit: true });
    from = mad(exit, dir, 0.005);
    travelled += world.t + depth;
  }
};

/** Damage to health and armour after protection. */
export const applyArmor = (raw: number, armor: number, armorPen: number, covered: boolean): { hp: number; armor: number } => {
  if (!covered || armor <= 0) return { hp: Math.floor(raw), armor };
  const through = raw * armorPen;
  const absorbed = Math.ceil((raw - through) * 0.5);
  if (absorbed > armor) return { hp: Math.floor(raw - armor * 2), armor: 0 };
  return { hp: Math.floor(through), armor: armor - absorbed };
};

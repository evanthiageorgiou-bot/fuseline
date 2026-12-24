import type { SurfaceId } from '../config/surfaces';
import type { Vec3 } from '../math';

export type BlockShape = 'box' | 'ramp' | 'cylinder' | 'cone';

/** A convex, axis-aligned-or-yawed piece of the level. Physics, rendering and nav all derive from these. */
export interface Block {
  id: string;
  shape: BlockShape;
  /** Centre. */
  pos: Vec3;
  /** Full extents. Ramps rise from -Z to +Z in local space. */
  size: Vec3;
  yaw: number;
  surface: SurfaceId;
  /** Rendered. The physics-only ground slab sets this to false. */
  visible: boolean;
  /** Colliding. Per-material floor patches set this to false. */
  solid: boolean;
  /** Part of the building mass generated from the layout grid. */
  building: boolean;
  /** Key into the asset manifest: a loaded GLB replaces the whitebox mesh. */
  prop?: string;
}

export interface Zone {
  id: string;
  min: Vec3;
  max: Vec3;
}
export interface Ladder {
  min: Vec3;
  max: Vec3;
  /** Points away from the wall. */
  normal: Vec3;
}
export interface Spawn {
  pos: Vec3;
  yaw: number;
}
export interface Lamp {
  pos: Vec3;
  color: [number, number, number];
  intensity: number;
}

export interface MapDef {
  name: string;
  cols: number;
  rows: number;
  cell: number;
  origin: { x: number; z: number };
  layout: string[];
  blocks: Block[];
  ladders: Ladder[];
  sites: { A: Zone; B: Zone };
  callouts: Zone[];
  spawnsT: Spawn[];
  spawnsCT: Spawn[];
  lamps: Lamp[];
  sunDir: Vec3;
  tactics: Tactics;
  /** Turns the distant scenery half way round, so two maps do not share a horizon. */
  farSideTurned?: boolean;
}

/** What bots know about a map. Names are callout ids; every map needs 'A Site', 'B Site' and 'CT Mid'. */
export interface Tactics {
  /** Ways attackers can reach each site. */
  routes: Record<'A' | 'B', string[][]>;
  /** Where defenders in each area expect trouble from. */
  watch: Record<'A' | 'B' | 'Mid', Vec3[]>;
}

export const inZone = (z: Zone, p: Vec3): boolean =>
  p.x >= z.min.x && p.x <= z.max.x && p.y >= z.min.y && p.y <= z.max.y && p.z >= z.min.z && p.z <= z.max.z;

export const cellAt = (m: MapDef, x: number, z: number): string => {
  const c = Math.floor((x - m.origin.x) / m.cell);
  const r = Math.floor((z - m.origin.z) / m.cell);
  if (r < 0 || c < 0 || r >= m.rows || c >= m.cols) return '#';
  return m.layout[r][c];
};

export const FLOOR_SURFACE: Record<string, SurfaceId> = { '.': 'paving', a: 'tile', b: 'concrete', t: 'concrete' };
export const floorSurfaceAt = (m: MapDef, x: number, z: number): SurfaceId => FLOOR_SURFACE[cellAt(m, x, z)] ?? 'paving';

/** True when the point is inside the block's volume. */
export const pointInBlock = (b: Block, p: Vec3, pad = 0): boolean => {
  const dx = p.x - b.pos.x;
  const dz = p.z - b.pos.z;
  const c = Math.cos(-b.yaw);
  const s = Math.sin(-b.yaw);
  const lx = dx * c + dz * s;
  const lz = -dx * s + dz * c;
  const ly = p.y - b.pos.y;
  const hx = b.size.x / 2 + pad;
  const hy = b.size.y / 2 + pad;
  const hz = b.size.z / 2 + pad;
  if (Math.abs(ly) > hy) return false;
  switch (b.shape) {
    case 'box':
      return Math.abs(lx) <= hx && Math.abs(lz) <= hz;
    case 'ramp':
      return Math.abs(lx) <= hx && Math.abs(lz) <= hz && ly <= -hy + (2 * hy * (lz + hz)) / (2 * hz);
    case 'cylinder':
      return Math.hypot(lx, lz) <= hx;
    case 'cone':
      return Math.hypot(lx, lz) <= hx * (0.5 - ly / (2 * hy));
  }
};

import { hash2, v3, type Vec3 } from '../../shared/math';
import type { Block, MapDef } from '../../shared/map/schema';

/** One cell-wide stretch of building wall facing open ground. */
export interface WallSegment {
  r: number;
  c: number;
  /** Unit step from the open cell into the wall. */
  dc: number;
  dr: number;
  /** Centre of the wall's foot. */
  x: number;
  z: number;
  /** Building height, and the building itself. */
  h: number;
  building: Block | null;
  /** Turns local +Z to face away from the wall. */
  yaw: number;
  /** Cell index along the wall, and stable per-segment randomness. */
  along: number;
  seed: number;
  kind: number;
  /** Layout character of the open cell. */
  floor: string;
}

/** A window opening. Rendered as a real recess; collision stays flat, so marks on it are pushed back by `depth`. */
export interface WindowHole {
  segment: WallSegment;
  center: Vec3;
  normal: Vec3;
  w: number;
  h: number;
  depth: number;
}

export const WINDOW = { w: 0.86, h: 1.3, y: 4.3, depth: 0.2 };

export const cellChar = (map: MapDef, r: number, c: number): string => map.layout[r]?.[c] ?? '#';

const segments = new WeakMap<MapDef, WallSegment[]>();
export const wallSegments = (map: MapDef): WallSegment[] => {
  const known = segments.get(map);
  if (known) return known;
  const { cell, origin } = map;
  const buildings = map.blocks.filter((b) => b.building);
  const out: WallSegment[] = [];
  for (let r = 0; r < map.rows; r++) {
    for (let c = 0; c < map.cols; c++) {
      const floor = cellChar(map, r, c);
      if (floor === '#') continue;
      for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        if (cellChar(map, r + dr, c + dc) !== '#') continue;
        const x = origin.x + (c + 0.5 + dc / 2) * cell;
        const z = origin.z + (r + 0.5 + dr / 2) * cell;
        const building = buildings.find((b) => Math.abs(x + dc * 0.2 - b.pos.x) < b.size.x / 2 && Math.abs(z + dr * 0.2 - b.pos.z) < b.size.z / 2) ?? null;
        const seed = hash2(c * 7 + dc * 3, r * 13 + dr * 5);
        out.push({ r, c, dc, dr, x, z, h: building?.size.y ?? 0, building, yaw: Math.atan2(-dc, -dr), along: dc !== 0 ? r : c, seed, kind: seed % 10, floor });
      }
    }
  }
  segments.set(map, out);
  return out;
};

export const hasWindow = (s: WallSegment): boolean => s.floor !== 't' && s.along % 2 === 0 && s.h > 6 && s.kind < 6;

const holes = new WeakMap<MapDef, WindowHole[]>();
export const windowHoles = (map: MapDef): WindowHole[] => {
  let list = holes.get(map);
  if (!list) {
    list = wallSegments(map).filter(hasWindow).map((s) => ({ segment: s, center: v3(s.x, WINDOW.y, s.z), normal: v3(-s.dc, 0, -s.dr), w: WINDOW.w, h: WINDOW.h, depth: WINDOW.depth }));
    holes.set(map, list);
  }
  return list;
};

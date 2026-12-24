import type { SurfaceId } from '../config/surfaces';
import { v3 } from '../math';
import type { Block, BlockShape, Spawn, Zone } from './schema';

interface Opt {
  y?: number;
  yaw?: number;
  shape?: BlockShape;
  prop?: string;
}

/** Helpers for placing things on a map. Everything placed ends up in `blocks`, in order. */
export class MapKit {
  readonly blocks: Block[] = [];

  /** x/z are the centre, y is the underside. */
  put(surface: SurfaceId, x: number, z: number, w: number, h: number, d: number, o: Opt = {}): void {
    this.blocks.push({
      id: `p${this.blocks.length}`, shape: o.shape ?? 'box', pos: v3(x, (o.y ?? 0) + h / 2, z), size: v3(w, h, d), yaw: o.yaw ?? 0, surface,
      visible: true, solid: true, building: false, ...(o.prop ? { prop: o.prop } : {}),
    });
  }
  crate(x: number, z: number, s = 1.2, y = 0, yaw = 0): void {
    this.put('wood', x, z, s, s, s, { y, yaw, prop: 'crate' });
  }
  barrel(x: number, z: number, y = 0): void {
    this.put('metal', x, z, 0.62, 0.95, 0.62, { y, shape: 'cylinder', prop: 'barrel' });
  }
  saltPile(x: number, z: number, r: number, h: number): void {
    this.put('salt', x, z, r * 2, h, r * 2, { shape: 'cone' });
  }
  /** `yaw` 0 climbs toward +Z, PI/2 climbs toward +X. */
  ramp(s: SurfaceId, x: number, z: number, w: number, h: number, d: number, yaw: number, y = 0): void {
    this.put(s, x, z, w, h, d, { y, yaw, shape: 'ramp' });
  }
}

export const zone = (id: string, x0: number, z0: number, x1: number, z1: number, y0 = -1, y1 = 8): Zone => ({ id, min: v3(x0, y0, z0), max: v3(x1, y1, z1) });
/** Five spawns in a row. */
export const line = (x0: number, z0: number, dx: number, dz: number, yaw: number): Spawn[] =>
  Array.from({ length: 5 }, (_, i) => ({ pos: v3(x0 + dx * i, 0.03, z0 + dz * i), yaw }));

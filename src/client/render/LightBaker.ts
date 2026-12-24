import { SURFACES } from '../../shared/config/surfaces';
import { cross, dot, mad, norm, v3, type Vec3 } from '../../shared/math';
import { pointInBlock, type MapDef } from '../../shared/map/schema';
import type { PhysicsWorld } from '../../shared/sim/physics';
import { BakedLight, lightStamp, meshKey } from './BakedLight';

export const SUN = { intensity: 5.2, color: [1, 0.89, 0.73] as [number, number, number] };
/** Raise this after changing how light is worked out below, then save the light files again (see the README). */
export const BAKE_VERSION = 1;
const RAYS = 28;
/** One fixed set for every vertex: shared directions give smooth gradients where random ones give blotches. */
const DIRS: Vec3[] = Array.from({ length: RAYS }, (_, i) => {
  const r = Math.sqrt((i + 0.5) / RAYS);
  const a = i * 2.399963;
  return v3(r * Math.cos(a), r * Math.sin(a), Math.sqrt(1 - r * r));
});

const basis = (n: Vec3): [Vec3, Vec3] => {
  const t = norm(cross(Math.abs(n.y) > 0.9 ? v3(1, 0, 0) : v3(0, 1, 0), n));
  return [t, cross(n, t)];
};

/**
 * Bakes sky visibility plus one bounce of sunlight and lamp light into vertices, using the same collision
 * world the game runs on. Cheap stand-in for lightmaps: no UV2, no external baker, always matches the map.
 */
export class LightBaker {
  private readonly sun = SUN;
  /** Everything baked or loaded so far, for saving to a file. */
  readonly light: BakedLight;

  /** `saved` is this map's light file, if there is one. Meshes it does not cover are worked out here. */
  constructor(private readonly phys: PhysicsWorld, private readonly map: MapDef, saved: ArrayBuffer | null = null) {
    const stamp = lightStamp(map, SUN, BAKE_VERSION);
    this.light = (saved && BakedLight.read(saved, stamp)) ?? new BakedLight(stamp);
  }

  /** Returns rgb = bounced radiance, a = sky visibility, for one surface point. */
  sample(p: Vec3, n: Vec3, out: Float32Array, at: number, rays = RAYS): boolean {
    const o = mad(p, n, 0.04);
    for (const b of this.map.blocks) if (b.solid && pointInBlock(b, o, -0.01)) return false;
    const [t, bt] = basis(n);
    let open = 0;
    let r = 0;
    let g = 0;
    let b = 0;
    const step = Math.max(1, Math.floor(RAYS / rays));
    let count = 0;
    for (let i = 0; i < RAYS; i += step) {
      count++;
      const s = DIRS[i];
      const d = v3(t.x * s.x + bt.x * s.y + n.x * s.z, t.y * s.x + bt.y * s.y + n.y * s.z, t.z * s.x + bt.z * s.y + n.z * s.z);
      const hit = this.phys.raycast(o, d, 40);
      if (!hit) {
        open++;
        continue;
      }
      const facing = dot(hit.normal, this.map.sunDir);
      if (facing <= 0 || this.phys.blocked(mad(hit.point, hit.normal, 0.03), this.map.sunDir, 60)) continue;
      const c = SURFACES[hit.surface].color;
      // 1.35 stands in for the bounces after the first.
      const e = (this.sun.intensity * facing * 1.35) / Math.PI;
      r += c[0] * e * this.sun.color[0];
      g += c[1] * e * this.sun.color[1];
      b += c[2] * e * this.sun.color[2];
    }
    r /= count;
    g /= count;
    b /= count;
    for (const l of this.map.lamps) {
      const dx = l.pos.x - o.x;
      const dy = l.pos.y - 0.15 - o.y;
      const dz = l.pos.z - o.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > 140) continue;
      const len = Math.sqrt(d2) || 1;
      const dir = v3(dx / len, dy / len, dz / len);
      // Wrapped cosine approximates light scattered around the tunnel.
      const c = (dot(dir, n) + 0.35) / 1.35;
      if (c <= 0 || this.phys.blocked(o, dir, len - 0.05)) continue;
      const e = (l.intensity * c) / (Math.max(d2, 0.5) * Math.PI);
      r += e * l.color[0];
      g += e * l.color[1];
      b += e * l.color[2];
    }
    out[at] = r;
    out[at + 1] = g;
    out[at + 2] = b;
    out[at + 3] = Math.max(0.03, open / count);
    return true;
  }

  /** Bakes arrays of vertices in time slices so the loading screen keeps moving. */
  async bake(positions: Float32Array, normals: Float32Array, onProgress: (f: number) => void): Promise<Float32Array> {
    const id = meshKey(positions, normals);
    const known = this.light.get(id);
    if (known) return known;
    const n = positions.length / 3;
    const out = new Float32Array(n * 4);
    const cache = new Map<string, number>();
    const invalid: number[] = [];
    let slice = performance.now();
    for (let i = 0; i < n; i++) {
      const p = v3(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]);
      const nn = v3(normals[i * 3], normals[i * 3 + 1], normals[i * 3 + 2]);
      const key = `${Math.round(p.x * 50)},${Math.round(p.y * 50)},${Math.round(p.z * 50)},${Math.round(nn.x * 4)},${Math.round(nn.y * 4)},${Math.round(nn.z * 4)}`;
      const seen = cache.get(key);
      if (seen !== undefined) out.copyWithin(i * 4, seen * 4, seen * 4 + 4);
      else {
        if (!this.sample(p, nn, out, i * 4)) invalid.push(i);
        cache.set(key, i);
      }
      if ((i & 63) === 0 && performance.now() - slice > 30) {
        onProgress(i / n);
        await new Promise((r) => setTimeout(r));
        slice = performance.now();
      }
    }
    // Vertices buried in other geometry borrow the average of their quad, so no black corners leak out.
    for (const i of invalid) {
      const q = i - (i % 4);
      let c = 0;
      const sum = [0, 0, 0, 0];
      for (let j = q; j < q + 4 && j < n; j++) {
        if (out[j * 4 + 3] <= 0) continue;
        c++;
        for (let k = 0; k < 4; k++) sum[k] += out[j * 4 + k];
      }
      for (let k = 0; k < 4; k++) out[i * 4 + k] = c ? sum[k] / c : k === 3 ? 0.2 : 0;
    }
    this.light.set(id, out);
    return out;
  }
}

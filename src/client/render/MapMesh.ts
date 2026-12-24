import { BufferAttribute, BufferGeometry, Group, Mesh, MeshBasicNodeMaterial } from 'three/webgpu';
import { dot, hash2, sub, v3, type Vec3 } from '../../shared/math';
import { pointInBlock, type Block, type MapDef } from '../../shared/map/schema';
import type { AssetLoader, ModelAsset } from '../assets/AssetLoader';
import type { LightBaker } from './LightBaker';
import { addDecor } from './MapDecor';
import { fbm, smooth } from './noise';
import type { MaterialLibrary } from './MaterialLibrary';
import { PropBatch, wallMatrix } from './PropBatch';
import type { MaterialId } from './ProceduralTextures';
import { buildSkyline } from './Skyline';
import { addClutter, buildGrounding } from './GroundDetail';
import { WINDOW, windowHoles, type WindowHole } from './WallSegments';

export type Tint = [number, number, number];
const WHITE: Tint = [1, 1, 1];
const PLASTER_TINTS: Tint[] = [[0.93, 0.8, 0.6], [0.95, 0.88, 0.74], [0.86, 0.66, 0.48], [0.9, 0.84, 0.76], [0.78, 0.72, 0.62]];
const PAINT_TINTS: Tint[] = [[0.16, 0.4, 0.4], [0.5, 0.2, 0.12], [0.2, 0.3, 0.42], [0.62, 0.46, 0.18]];

interface Bucket {
  pos: number[];
  /** Where each vertex samples baked light. Differs from `pos` for detail sunk into, or lying on, other geometry. */
  lit: number[];
  nrm: number[];
  uv: number[];
  col: number[];
}

/** How a surface's colour shifts from place to place: broad patches that hide tiling, and dirt gathering near the ground. */
export const weathering = (mat: MaterialId, p: Vec3, n: Vec3): Tint => {
  const macro = 0.9 + 0.2 * fbm((p.x + 50) / 100, (p.z + p.y * 1.7 + 50) / 110, 24, 2, 80);
  // Props pick up less, but enough to sit on the floor instead of hovering over it.
  const upright = Math.abs(n.y) < 0.5;
  const grime = !upright ? 1 : mat === 'plaster' || mat === 'brick' ? 1 - 0.38 * smooth(1.6, 0, p.y) : mat === 'wood' || mat === 'concrete' ? 1 - 0.34 * smooth(0.7, 0, p.y) : 1;
  return [macro * grime, macro * (grime * 0.98 + 0.02 * grime * grime), macro * grime ** 1.45];
};

/** Moves the nearest free inner grid line onto each value, or adds one when both neighbours are taken. */
const snap = (grid: number[], pinned: Set<number>, lo: number, hi: number): void => {
  for (const [x, away] of [[lo, hi], [hi, lo]]) {
    const same = grid.find((g) => Math.abs(g - x) < 1e-6);
    if (same !== undefined) {
      pinned.add(same);
      continue;
    }
    let best = -1;
    for (let i = 1; i < grid.length - 1; i++) {
      const free = !pinned.has(grid[i]) && Math.abs(grid[i] - away) > 1e-6;
      if (free && (best < 0 || Math.abs(grid[i] - x) < Math.abs(grid[best] - x))) best = i;
    }
    if (best > 0 && grid[best - 1] < x && x < grid[best + 1]) grid[best] = x;
    else grid.splice(grid.findIndex((g) => g > x), 0, x);
    pinned.add(x);
  }
};

/** Collects quads per material, dropping any that are hidden inside other blocks. */
export class MeshBuilder {
  readonly buckets = new Map<MaterialId, Bucket>();
  /** While set, everything added shares the light at this point: right for small detail, and nearly free to bake. */
  probe: Vec3 | null = null;
  /** Openings cut out of building walls. */
  holes: WindowHole[] = [];
  /** With `coarse`, faces stay whole and unweathered: for a renderer that keeps light in a picture instead of in corners. */
  constructor(private readonly solids: Block[], private readonly tile: (id: MaterialId) => number, private readonly coarse = false) {}

  /** Corners in counter-clockwise order; u runs a->b, v runs a->d. `fit` maps the whole face to 0..1. `nEnd` is the normal at u = 1, for smooth shading. */
  quad(mat: MaterialId, a: Vec3, b: Vec3, c: Vec3, d: Vec3, n: Vec3, tint: Tint, seg: number, fit: boolean, self?: Block, nEnd: Vec3 = n, turn = false): void {
    const lu = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    const lv = Math.hypot(d.x - a.x, d.y - a.y, d.z - a.z);
    const nu = this.coarse ? 1 : Math.max(1, Math.ceil(lu / seg));
    const nv = this.coarse ? 1 : Math.max(1, Math.ceil(lv / seg));
    const t = this.tile(mat);
    const point = (u: number, v: number): Vec3 => {
      const w = [(1 - u) * (1 - v), u * (1 - v), u * v, (1 - u) * v];
      return v3(
        a.x * w[0] + b.x * w[1] + c.x * w[2] + d.x * w[3],
        a.y * w[0] + b.y * w[1] + c.y * w[2] + d.y * w[3],
        a.z * w[0] + b.z * w[1] + c.z * w[2] + d.z * w[3],
      );
    };
    let k = this.buckets.get(mat);
    if (!k) this.buckets.set(mat, (k = { pos: [], lit: [], nrm: [], uv: [], col: [] }));
    // World-anchored UVs keep neighbouring blocks' textures aligned.
    const coord = (p: Vec3): [number, number] =>
      Math.abs(n.y) > 0.6 ? [p.x / t, -p.z / t] : Math.abs(n.x) > Math.abs(n.z) ? [(-Math.sign(n.x) * p.z) / t, p.y / t] : [(Math.sign(n.z) * p.x) / t, p.y / t];
    const us = Array.from({ length: nu + 1 }, (_, i) => i / nu);
    const vs = Array.from({ length: nv + 1 }, (_, j) => j / nv);
    // Move grid lines onto the edges of any openings, so whole cells can be left out.
    const open = self?.building && Math.abs(n.y) < 0.1 ? this.holes.filter((h) => dot(h.normal, n) > 0.99 && Math.abs(dot(sub(h.center, a), n)) < 0.05) : [];
    const gaps = open.map((h) => {
      const rel = sub(h.center, a);
      const u = dot(rel, sub(b, a)) / (lu * lu);
      const v = dot(rel, sub(d, a)) / (lv * lv);
      return { u0: u - h.w / 2 / lu, u1: u + h.w / 2 / lu, v0: v - h.h / 2 / lv, v1: v + h.h / 2 / lv };
    }).filter((g) => g.u0 > 0 && g.u1 < 1);
    const [pinU, pinV] = [new Set<number>(), new Set<number>()];
    for (const g of gaps) {
      snap(us, pinU, g.u0, g.u1);
      snap(vs, pinV, g.v0, g.v1);
    }
    for (let j = 0; j < vs.length - 1; j++) {
      for (let i = 0; i < us.length - 1; i++) {
        const um = (us[i] + us[i + 1]) / 2;
        const vm = (vs[j] + vs[j + 1]) / 2;
        if (gaps.some((g) => um > g.u0 && um < g.u1 && vm > g.v0 && vm < g.v1)) continue;
        const mid = point(um, vm);
        // Drop a cell only when all of it is buried; a partly covered one would leave a visible hole.
        const buried = (p: Vec3): boolean => {
          const probe = v3(p.x * 0.96 + mid.x * 0.04 + n.x * 0.03, p.y * 0.96 + mid.y * 0.04 + n.y * 0.03, p.z * 0.96 + mid.z * 0.04 + n.z * 0.03);
          return this.solids.some((s) => s !== self && pointInBlock(s, probe));
        };
        // Probed detail is placed by hand, often inside a wall on purpose.
        if (!this.probe && buried(mid) && [[0, 0], [1, 0], [1, 1], [0, 1]].every(([du, dv]) => buried(point(us[i + du], vs[j + dv])))) {
          // A whole face can have hidden corners and a hidden middle, yet show in between.
          const steps = Array.from({ length: 24 }, (_, k) => (k + 0.5) / 24);
          if (!this.coarse || steps.every((s) => steps.every((t) => buried(point(us[i] + (us[i + 1] - us[i]) * s, vs[j] + (vs[j + 1] - vs[j]) * t))))) continue;
        }
        for (const [du, dv] of [[0, 0], [1, 0], [1, 1], [0, 1]] as const) {
          const u = us[i + du];
          const v = vs[j + dv];
          const p = point(u, v);
          k.pos.push(p.x, p.y, p.z);
          const l = this.probe ?? p;
          k.lit.push(l.x, l.y, l.z);
          k.nrm.push(n.x + (nEnd.x - n.x) * u, n.y + (nEnd.y - n.y) * u, n.z + (nEnd.z - n.z) * u);
          const st = fit ? ([u, v] as [number, number]) : coord(p);
          k.uv.push(...(turn ? st.reverse() : st));
          // Baked per vertex: free at runtime.
          const w = this.coarse ? WHITE : weathering(mat, p, n);
          k.col.push(tint[0] * w[0], tint[1] * w[1], tint[2] * w[2]);
        }
      }
    }
  }

  box(mat: MaterialId, c: Vec3, s: Vec3, yaw: number, tint: Tint, o: { seg?: number; fit?: boolean; top?: boolean; bottom?: boolean; self?: Block; turn?: boolean } = {}): void {
    const { seg = 1, fit = false, top = true, bottom = false, self, turn = false } = o;
    const cos = Math.cos(yaw);
    const sin = Math.sin(yaw);
    const P = (x: number, y: number, z: number): Vec3 => {
      const lx = (x * s.x) / 2;
      const lz = (z * s.z) / 2;
      return v3(c.x + lx * cos + lz * sin, c.y + (y * s.y) / 2, c.z - lx * sin + lz * cos);
    };
    const N = (x: number, z: number): Vec3 => v3(x * cos + z * sin, 0, -x * sin + z * cos);
    this.quad(mat, P(-1, -1, 1), P(1, -1, 1), P(1, 1, 1), P(-1, 1, 1), N(0, 1), tint, seg, fit, self, undefined, turn);
    this.quad(mat, P(1, -1, -1), P(-1, -1, -1), P(-1, 1, -1), P(1, 1, -1), N(0, -1), tint, seg, fit, self, undefined, turn);
    this.quad(mat, P(1, -1, 1), P(1, -1, -1), P(1, 1, -1), P(1, 1, 1), N(1, 0), tint, seg, fit, self, undefined, turn);
    this.quad(mat, P(-1, -1, -1), P(-1, -1, 1), P(-1, 1, 1), P(-1, 1, -1), N(-1, 0), tint, seg, fit, self, undefined, turn);
    if (top) this.quad(mat, P(-1, 1, 1), P(1, 1, 1), P(1, 1, -1), P(-1, 1, -1), v3(0, 1, 0), tint, seg, fit, self, undefined, turn);
    if (bottom) this.quad(mat, P(-1, -1, -1), P(1, -1, -1), P(1, -1, 1), P(-1, -1, 1), v3(0, -1, 0), tint, seg, fit, self, undefined, turn);
  }

  /** Planked crate with a raised frame. Its outline matches the collision box exactly. */
  crate(b: Block, tint: Tint): void {
    const { pos, size: s, yaw } = b;
    const w = Math.min(0.15, s.x * 0.11);
    const t = 0.035;
    const cos = Math.cos(yaw);
    const sin = Math.sin(yaw);
    const part = (x: number, y: number, z: number, sx: number, sy: number, sz: number, shade: number, turn = false): void =>
      this.box('wood', v3(pos.x + x * cos + z * sin, pos.y + y, pos.z - x * sin + z * cos), v3(sx, sy, sz), yaw, [tint[0] * shade, tint[1] * shade, tint[2] * shade], { seg: 2, bottom: true, self: b, turn });
    part(0, 0, 0, s.x - t * 2, s.y - t * 2, s.z - t * 2, 0.8);
    for (const a of [-1, 1]) {
      for (const c of [-1, 1]) {
        // Uprights, then the rails between them on each pair of faces.
        part((a * (s.x - w)) / 2, 0, (c * (s.z - w)) / 2, w, s.y, w, 1.12);
        part(0, (a * (s.y - w)) / 2, (c * (s.z - w)) / 2, s.x - w * 2, w, w, 1.05, true);
        part((c * (s.x - w)) / 2, (a * (s.y - w)) / 2, 0, w, w, s.z - w * 2, 1.05, true);
      }
      part(0, 0, (a * (s.z - t)) / 2, s.x - w * 2, w, t * 0.9, 1, true);
      part((a * (s.x - t)) / 2, 0, 0, t * 0.9, w, s.z - w * 2, 1, true);
    }
  }

  /** Upright tyre with a hub, axle along Z. `side` is the outward direction. */
  wheel(c: Vec3, r: number, w: number, side: number): void {
    const S = 20;
    const ring = (radius: number, z: number, i: number): Vec3 => v3(c.x + Math.sin((i / S) * Math.PI * 2) * radius, c.y + Math.cos((i / S) * Math.PI * 2) * radius, c.z + z);
    const face = v3(0, 0, side);
    for (let i = 0; i < S; i++) {
      const n0 = v3(Math.sin((i / S) * Math.PI * 2), Math.cos((i / S) * Math.PI * 2), 0);
      this.quad('paint', ring(r, w / 2, i), ring(r, -w / 2, i), ring(r, -w / 2, i + 1), ring(r, w / 2, i + 1), n0, [0.045, 0.045, 0.05], 9, false, undefined, n0);
      for (const [r0, r1, z, tint] of [[r, r * 0.6, w / 2, [0.05, 0.05, 0.055]], [r * 0.6, 0, w / 2 - 0.03, [0.34, 0.33, 0.3]]] as Array<[number, number, number, Tint]>) {
        const q = [ring(r0, z * side, i), ring(r0, z * side, i + 1), ring(r1, z * side, i + 1), ring(r1, z * side, i)] as const;
        if (side < 0) this.quad('paint', q[0], q[1], q[2], q[3], face, tint, 9, false);
        else this.quad('paint', q[1], q[0], q[3], q[2], face, tint, 9, false);
      }
    }
  }

  ramp(mat: MaterialId, b: Block, tint: Tint): void {
    const cos = Math.cos(b.yaw);
    const sin = Math.sin(b.yaw);
    const P = (x: number, y: number, z: number): Vec3 => {
      const lx = (x * b.size.x) / 2;
      const lz = (z * b.size.z) / 2;
      return v3(b.pos.x + lx * cos + lz * sin, b.pos.y + (y * b.size.y) / 2, b.pos.z - lx * sin + lz * cos);
    };
    const l = Math.hypot(b.size.y, b.size.z);
    const ny = b.size.z / l;
    const nz = -b.size.y / l;
    this.quad(mat, P(1, -1, -1), P(-1, -1, -1), P(-1, 1, 1), P(1, 1, 1), v3(nz * sin, ny, nz * cos), tint, 1, false, b);
    this.quad(mat, P(-1, -1, 1), P(1, -1, 1), P(1, 1, 1), P(-1, 1, 1), v3(sin, 0, cos), tint, 1, false, b);
    // Side triangles are quads with a collapsed edge.
    this.quad(mat, P(1, -1, 1), P(1, -1, -1), P(1, -1, -1), P(1, 1, 1), v3(cos, 0, -sin), tint, 1, false, b);
    this.quad(mat, P(-1, -1, -1), P(-1, -1, 1), P(-1, 1, 1), P(-1, -1, -1), v3(-cos, 0, sin), tint, 1, false, b);
  }

  /** Cylinder, or cone when `tip` is true. */
  round(mat: MaterialId, c: Vec3, r: number, h: number, tint: Tint, tip: boolean, self?: Block, S = tip ? 24 : 18, rows = Math.max(1, Math.round(h / 0.5))): void {
    const slope = tip ? r / Math.hypot(r, h) : 0;
    const flat = tip ? h / Math.hypot(r, h) : 1;
    const y0 = c.y - h / 2;
    for (let i = 0; i < S; i++) {
      const a0 = (i / S) * Math.PI * 2;
      const a1 = ((i + 1) / S) * Math.PI * 2;
      const at = (a: number, f: number): Vec3 => {
        const rr = tip ? r * (1 - f) + 0.02 : r;
        return v3(c.x + Math.sin(a) * rr, y0 + h * f, c.z + Math.cos(a) * rr);
      };
      const n0 = v3(Math.sin(a0) * flat, slope, Math.cos(a0) * flat);
      const n1 = v3(Math.sin(a1) * flat, slope, Math.cos(a1) * flat);
      for (let j = 0; j < rows; j++) this.quad(mat, at(a0, j / rows), at(a1, j / rows), at(a1, (j + 1) / rows), at(a0, (j + 1) / rows), n0, tint, 9, false, self, n1);
      if (!tip) this.quad(mat, v3(c.x, y0 + h, c.z), at(a0, 1), at(a1, 1), v3(c.x, y0 + h, c.z), v3(0, 1, 0), tint, 9, false, self);
    }
  }
}

const visualFor = (b: Block): { mat: MaterialId; tint: Tint; fit: boolean } => {
  const h = hash2(Math.round(b.pos.x * 10), Math.round(b.pos.z * 10));
  if (b.prop === 'crate') {
    const k = 0.85 + (h % 100) / 350;
    return { mat: 'crate', tint: [k, k, k * 0.97], fit: true };
  }
  if (b.prop === 'truck_bed') return { mat: 'wood', tint: [1.15, 1.1, 1], fit: false };
  if (b.surface === 'metal') return { mat: b.prop === 'container' ? 'corrugated' : 'paint', tint: PAINT_TINTS[h % PAINT_TINTS.length], fit: false };
  if (b.surface === 'plaster') return { mat: 'plaster', tint: PLASTER_TINTS[h % PLASTER_TINTS.length], fit: false };
  return { mat: b.surface, tint: WHITE, fit: false };
};

/**
 * Invisible building cores drawn first, writing depth only. Each map mesh spans the whole level, so without this the GPU
 * would fully shade walls that nearer buildings then cover. Inset further than the window recesses, so nothing visible is cut.
 */
const buildOccluder = (map: MapDef): Mesh => {
  const inset = WINDOW.depth + 0.06;
  const mb = new MeshBuilder([], () => 1);
  for (const b of map.blocks) {
    if (!b.building) continue;
    // Neighbouring buildings share a face; both stop short of it, which leaves only a sliver to look through.
    const s = v3(b.size.x - inset * 2, b.size.y - 0.05, b.size.z - inset * 2);
    if (s.x > 0.2 && s.z > 0.2) mb.box('paint', v3(b.pos.x, b.pos.y - 0.025, b.pos.z), s, b.yaw, WHITE, { seg: 999 });
  }
  const k = mb.buckets.get('paint');
  const g = new BufferGeometry();
  const pos = new Float32Array(k?.pos ?? []);
  g.setAttribute('position', new BufferAttribute(pos, 3));
  g.setIndex(Array.from({ length: pos.length / 12 }, (_, q) => [0, 1, 2, 0, 2, 3].map((i) => i + q * 4)).flat());
  const mesh = new Mesh(g, new MeshBasicNodeMaterial({ colorWrite: false, fog: false }));
  mesh.name = 'occluder';
  mesh.renderOrder = -10;
  return mesh;
};

/** Lays out everything in a map: flat surfaces in the builder, models in the batch. Nothing is lit yet. */
export const layOutMap = async (map: MapDef, tile: (id: MaterialId) => number, assets: AssetLoader, baker: LightBaker, coarse = false): Promise<{ mb: MeshBuilder; batch: PropBatch }> => {
  // Load prop models first: a block shown as a model must not hide the floor under it.
  const models = new Map<string, ModelAsset>();
  await Promise.all([...new Set(map.blocks.flatMap((b) => b.prop ?? []))].map(async (k) => {
    const m = await assets.model(assets.manifest.props?.[k]);
    if (m) models.set(k, m);
  }));
  const solids = map.blocks.filter((b) => b.solid && b.id !== 'ground' && !models.has(b.prop ?? ''));
  const mb = new MeshBuilder(solids, tile, coarse);
  mb.holes = windowHoles(map);
  const batch = new PropBatch(baker);
  // The drawn-on frame of the procedural crate texture is only a stand-in for when there is no real wood texture.
  const framed = !!assets.manifest.textures?.wood?.albedo;

  for (const b of map.blocks) {
    if (!b.visible) continue;
    const model = models.get(b.prop ?? '');
    if (model) {
      batch.fit(model, b.pos, b.size, b.yaw, model.slot.repeat);
      continue;
    }
    const { mat, tint, fit } = visualFor(b);
    if (framed && b.prop === 'crate') {
      mb.crate(b, tint);
      continue;
    }
    const roofless = b.building && b.pos.y + b.size.y / 2 > 5.5;
    switch (b.shape) {
      case 'box':
        if (roofless) {
          mb.box(mat, b.pos, b.size, b.yaw, tint, { top: false, self: b });
          // Roofs are never seen up close but still have to block the sun.
          const y = b.pos.y + b.size.y / 2;
          const x = b.size.x / 2;
          const z = b.size.z / 2;
          mb.quad(mat, v3(b.pos.x - x, y, b.pos.z + z), v3(b.pos.x + x, y, b.pos.z + z), v3(b.pos.x + x, y, b.pos.z - z), v3(b.pos.x - x, y, b.pos.z - z), v3(0, 1, 0), tint, 99, false, b);
        } else mb.box(mat, b.pos, b.size, b.yaw, tint, { fit, seg: fit ? 0.8 : 1, bottom: b.pos.y - b.size.y / 2 > 0.1, self: b });
        break;
      case 'ramp':
        mb.ramp(mat, b, tint);
        break;
      case 'cylinder':
      case 'cone':
        mb.round(mat, b.pos, b.size.x / 2, b.size.y, tint, b.shape === 'cone', b);
    }
  }
  const { shutter, wall_lamp: lamp, utility_box: cabinet } = assets.manifest.props ?? {};
  const wall = { shutter: await assets.model(shutter), lamp: await assets.model(lamp), cabinet: await assets.model(cabinet) };
  const EXTENT = { shutter: v3(1.1, 2.4, 0.3), lamp: v3(0.3, 0.45, 0.3), cabinet: v3(0.55, 1.15, 0.45) };
  addDecor(map, mb, (kind, at, facing) => {
    const model = wall[kind];
    if (model) batch.add(model, wallMatrix(at, facing), EXTENT[kind]);
    return model !== null;
  });
  addClutter(map, mb);
  return { mb, batch };
};

/** Turns the map definition into a few merged, light-baked meshes (one draw call per material). */
export const buildMapMesh = async (
  map: MapDef, mats: MaterialLibrary, assets: AssetLoader, baker: LightBaker, onProgress: (f: number) => void,
): Promise<Group> => {
  const root = new Group();
  root.name = 'map';
  const { mb, batch } = await layOutMap(map, (id) => mats.tileSize(id), assets, baker);
  batch.build(root);
  root.add(buildOccluder(map), buildSkyline(map), buildGrounding(map, mats.noise));

  const total = [...mb.buckets.values()].reduce((s, k) => s + k.pos.length, 0);
  let done = 0;
  for (const [id, k] of mb.buckets) {
    const pos = new Float32Array(k.pos);
    const nrm = new Float32Array(k.nrm);
    const baked = await baker.bake(new Float32Array(k.lit), nrm, (f) => onProgress((done + f * pos.length) / total));
    done += pos.length;
    const g = new BufferGeometry();
    g.setAttribute('position', new BufferAttribute(pos, 3));
    g.setAttribute('normal', new BufferAttribute(nrm, 3));
    g.setAttribute('uv', new BufferAttribute(new Float32Array(k.uv), 2));
    g.setAttribute('color', new BufferAttribute(new Float32Array(k.col), 3));
    g.setAttribute('bakedLight', new BufferAttribute(baked, 4));
    const quads = pos.length / 12;
    const idx = new Uint32Array(quads * 6);
    for (let q = 0; q < quads; q++) {
      const v = q * 4;
      // Split along the diagonal with less AO contrast to avoid the usual vertex-AO creases.
      const flip = baked[v * 4 + 3] + baked[(v + 2) * 4 + 3] < baked[(v + 1) * 4 + 3] + baked[(v + 3) * 4 + 3];
      idx.set(flip ? [v + 1, v + 2, v + 3, v + 1, v + 3, v] : [v, v + 1, v + 2, v, v + 2, v + 3], q * 6);
    }
    g.setIndex(new BufferAttribute(idx, 1));
    const mesh = new Mesh(g, mats.get(id));
    mesh.castShadow = id !== 'paving' && id !== 'tile';
    mesh.receiveShadow = true;
    mesh.name = `map_${id}`;
    root.add(mesh);
  }
  return root;
};

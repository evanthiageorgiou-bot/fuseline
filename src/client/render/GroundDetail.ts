import { BufferAttribute, BufferGeometry, Mesh, MeshStandardNodeMaterial, type Texture } from 'three/webgpu';
import { attribute, mix, positionWorld, smoothstep, step, texture } from 'three/tsl';
import { setPaint } from './Paint';
import { hash2, v3, type Vec3 } from '../../shared/math';
import { pointInBlock, type MapDef } from '../../shared/map/schema';
import type { MeshBuilder, Tint } from './MapMesh';
import { cellChar, wallSegments, type WallSegment } from './WallSegments';

const GRIME: Tint = [0.022, 0.018, 0.013];
const OIL: Tint = [0.012, 0.011, 0.01];
const SALT: Tint = [0.5, 0.475, 0.42];

const rnd = (a: number, b: number): number => hash2(a, b) / 4294967295;

/** Points beside a wall: `u` along it, `out` from it. */
const beside = (s: WallSegment, u: number, y: number, out: number): Vec3 => v3(s.x + Math.cos(s.yaw) * u - s.dc * out, y, s.z - Math.sin(s.yaw) * u - s.dr * out);

const freeFloor = (map: MapDef, p: Vec3): boolean => !map.blocks.some((b) => b.solid && !b.building && b.id !== 'ground' && pointInBlock(b, v3(p.x, 0.05, p.z), 0.12));

/** Pebbles, salt lumps and loose planks along walls. All under 5 cm tall, so none of it can hide anything. */
export const addClutter = (map: MapDef, mb: MeshBuilder): void => {
  for (const s of wallSegments(map)) {
    const id = s.seed % 9973;
    const salty = rnd(id, 5) > 0.55;
    const n = s.floor === '.' ? Math.floor(rnd(id, 1) * 5) : Math.floor(rnd(id, 1) * 2.5);
    mb.probe = beside(s, 0, 0.12, 0.3);
    for (let i = 0; i < n; i++) {
      const p = beside(s, (rnd(id, i * 5 + 10) - 0.5) * 1.9, 0, 0.1 + rnd(id, i * 5 + 11) ** 2 * 0.75);
      if (!freeFloor(map, p)) continue;
      const r = 0.022 + rnd(id, i * 5 + 12) * 0.045;
      const k = 0.55 + rnd(id, i * 5 + 13) * 0.5;
      mb.box(salty ? 'salt' : 'concrete', v3(p.x, r * 0.3, p.z), v3(r * 1.7, r * 0.7, r * 1.2), rnd(id, i * 5 + 14) * 3, [k, k * 0.97, k * 0.9], { seg: 9 });
    }
    if (s.floor === '.' && rnd(id, 2) > 0.86) {
      for (let i = 0; i < 2 + (id % 2); i++) {
        const p = beside(s, (rnd(id, i + 40) - 0.5) * 0.7, 0, 0.28 + i * 0.17);
        if (!freeFloor(map, p)) continue;
        const k = 0.6 + rnd(id, i + 50) * 0.35;
        mb.box('wood', v3(p.x, 0.014 + i * 0.004, p.z), v3(0.75 + rnd(id, i + 60) * 0.6, 0.026, 0.11), s.yaw + (rnd(id, i + 70) - 0.5) * 0.7, [k, k * 0.95, k * 0.88], { seg: 9, turn: true });
      }
    }
  }
  mb.probe = null;
};

class Sheet {
  readonly pos: number[] = [];
  readonly nrm: number[] = [];
  readonly col: number[] = [];
  tri(n: Vec3, tint: Tint, ...corners: Array<[Vec3, number]>): void {
    for (const [p, a] of corners) {
      this.pos.push(p.x, p.y, p.z);
      this.nrm.push(n.x, n.y, n.z);
      this.col.push(...tint, a);
    }
  }
  /** a and b on the dark side, c and d on the faded side, counter-clockwise. */
  strip(n: Vec3, tint: Tint, a: Vec3, b: Vec3, c: Vec3, d: Vec3, alpha: number): void {
    this.tri(n, tint, [a, alpha], [b, alpha], [c, 0]);
    this.tri(n, tint, [a, alpha], [c, 0], [d, 0]);
  }
  /** Soft-edged patch, or a slice of one between two angles. */
  blob(x: number, z: number, r: number, squash: number, tint: Tint, alpha: number, seed: number, from = 0, to = Math.PI * 2): void {
    const S = Math.max(4, Math.round(((to - from) / Math.PI) * 6));
    const at = (i: number): Vec3 => {
      const a = from + ((to - from) * i) / S;
      const rr = r * (0.75 + 0.5 * rnd(seed, to - from > 6 ? i % S : i));
      return v3(x + Math.sin(a) * rr, UP_Y, z + Math.cos(a) * rr * squash);
    };
    for (let i = 0; i < S; i++) this.tri(UP, tint, [v3(x, UP_Y, z), alpha], [at(i), 0], [at(i + 1), 0]);
  }
}
const UP = v3(0, 1, 0);
const UP_Y = 0.008;

/**
 * One transparent draw call laid over the floor and wall feet: contact darkening where things meet the ground,
 * stains, and salt blown into corners. Vertex alpha gives the falloff and shared noise breaks up the edges.
 */
export const buildGrounding = (map: MapDef, noise: Texture): Mesh => {
  const g = new Sheet();
  const { cell } = map;
  const W = 0.62;
  for (const s of wallSegments(map)) {
    const at = (u: number, out: number): Vec3 => beside(s, u, UP_Y, out);
    g.strip(UP, GRIME, at(1, 0), at(-1, 0), at(-1, W), at(1, W), 0.95);
    const n = v3(-s.dc, 0, -s.dr);
    g.strip(n, GRIME, beside(s, -1, 0, 0.064), beside(s, 1, 0, 0.064), beside(s, 1, 0.42, 0.064), beside(s, -1, 0.42, 0.064), 0.6);
    // Continue the strip around outer corners.
    for (const k of [-1, 1]) {
      const du = Math.round(Math.cos(s.yaw)) * k;
      const dv = Math.round(-Math.sin(s.yaw)) * k;
      if (cellChar(map, s.r + s.dr + dv, s.c + s.dc + du) === '#' || cellChar(map, s.r + dv, s.c + du) === '#') continue;
      const [a, b, c] = [at(k, 0), at(k, W), at(k + k * W * 0.7, W * 0.7)];
      if (k > 0) g.tri(UP, GRIME, [a, 0.95], [b, 0], [c, 0]);
      else g.tri(UP, GRIME, [a, 0.95], [c, 0], [b, 0]);
    }
  }
  for (const b of map.blocks) {
    const y0 = b.pos.y - b.size.y / 2;
    if (b.building || !b.solid || b.id === 'ground' || b.shape === 'ramp' || b.shape === 'cone' || y0 > 0.4) continue;
    const S = b.shape === 'cylinder' ? 12 : 4;
    const reach = Math.min(0.42, 0.16 + b.size.y * 0.2);
    // Raised things such as the truck bed get a wider, fainter pool that also fills in underneath.
    const inset = y0 > 0.05 ? 0.4 : 0.06;
    const alpha = y0 > 0.05 ? 0.7 : 0.82;
    const ring = (i: number, grow: number): Vec3 => {
      let lx: number;
      let lz: number;
      if (S === 4) {
        lx = [1, 1, -1, -1][i % 4] * (b.size.x / 2 + grow);
        lz = [1, -1, -1, 1][i % 4] * (b.size.z / 2 + grow);
      } else {
        const a = (-i / S) * Math.PI * 2;
        lx = Math.cos(a) * (b.size.x / 2 + grow) * -1;
        lz = Math.sin(a) * (b.size.x / 2 + grow) * -1;
      }
      const c = Math.cos(b.yaw);
      const s = Math.sin(b.yaw);
      return v3(b.pos.x + lx * c + lz * s, UP_Y, b.pos.z - lx * s + lz * c);
    };
    for (let i = 0; i < S; i++) {
      g.strip(UP, GRIME, ring(i + 1, -inset), ring(i, -inset), ring(i, reach), ring(i + 1, reach), alpha);
      if (y0 > 0.05) g.tri(UP, GRIME, [v3(b.pos.x, UP_Y, b.pos.z), alpha], [ring(i, -inset), alpha], [ring(i + 1, -inset), alpha]);
    }
    if (b.prop === 'truck_cab' || b.prop === 'car') g.blob(b.pos.x + 0.6, b.pos.z + b.size.z / 2 + 0.2, 1.1, 0.7, OIL, 0.75, 7);
    if (b.prop === 'barrel') g.blob(b.pos.x + 0.35, b.pos.z + 0.25, 0.7, 0.8, OIL, 0.7, Math.round(b.pos.x * 10));
  }
  // Salt drifts where two walls meet, and stains out in the open.
  for (let r = 0; r < map.rows; r++) {
    for (let c = 0; c < map.cols; c++) {
      const f = cellChar(map, r, c);
      if (f === '#' || f === 't') continue;
      const x = map.origin.x + (c + 0.5) * cell;
      const z = map.origin.z + (r + 0.5) * cell;
      const k = rnd(r * 31 + 7, c * 17 + 3);
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          if (cellChar(map, r, c + sx) !== '#' || cellChar(map, r + sz, c) !== '#') continue;
          const from = sx > 0 ? (sz > 0 ? Math.PI : Math.PI * 1.5) : sz > 0 ? Math.PI / 2 : 0;
          g.blob(x + sx * (cell / 2 - 0.05), z + sz * (cell / 2 - 0.05), 1 + k * 0.8, 1, SALT, 1, r * 40 + c, from, from + Math.PI / 2);
        }
      }
      if (k > 0.93) g.blob(x + (rnd(r, c) - 0.5), z + (rnd(c, r) - 0.5), 0.6 + (k - 0.93) * 12, 0.7 + rnd(c, r + 9) * 0.5, f === '.' ? OIL : GRIME, 0.55, r * 50 + c);
      if (k < 0.07) g.blob(x, z, 0.7 + k * 10, 0.6 + rnd(c, r + 5) * 0.6, SALT, 0.8, r * 60 + c);
    }
  }

  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(new Float32Array(g.pos), 3));
  geo.setAttribute('normal', new BufferAttribute(new Float32Array(g.nrm), 3));
  geo.setAttribute('stain', new BufferAttribute(new Float32Array(g.col), 4));
  const m = new MeshStandardNodeMaterial({ transparent: true, depthWrite: false, roughness: 0.95, metalness: 0, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
  m.name = 'grounding';
  setPaint(m, { noise, needs: ['STAIN'] });
  const stain = attribute('stain', 'vec4');
  const n = texture(noise, positionWorld.xz.add(positionWorld.y).mul(2.3)).b;
  m.colorNode = stain.rgb;
  // Dirt fades out softly; salt ends in a broken, grainy edge.
  const soft = stain.a.mul(stain.a.mul(0.5).add(0.5)).mul(n.mul(0.5).add(0.72)).clamp(0, 1);
  const grainy = smoothstep(0.25, 1.15, stain.a.add(n.sub(0.5).mul(0.9))).mul(0.8);
  m.opacityNode = mix(soft, grainy, step(0.3, stain.r));
  const mesh = new Mesh(geo, m);
  mesh.name = 'grounding';
  mesh.receiveShadow = true;
  mesh.renderOrder = 1;
  return mesh;
};

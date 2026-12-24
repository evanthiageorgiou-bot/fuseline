import { BufferAttribute, BufferGeometry, Mesh, MeshStandardNodeMaterial } from 'three/webgpu';
import { float } from 'three/tsl';
import { setPaint } from './Paint';
import { cross, hash2, norm, sub, v3, type Vec3 } from '../../shared/math';
import { pointInBlock, type MapDef } from '../../shared/map/schema';
import { MeshBuilder, type Tint } from './MapMesh';
import { cellChar, wallSegments, type WallSegment } from './WallSegments';

const STEEL: Tint = [0.16, 0.17, 0.18];
const RUST: Tint = [0.3, 0.13, 0.07];
const PALE: Tint = [0.36, 0.31, 0.24];
const SALT: Tint = [0.6, 0.58, 0.54];
const SIGNAL: Tint = [0.32, 0.045, 0.025];
const DARK: Tint = [0.05, 0.06, 0.07];
const CABLE: Tint = [0.018, 0.018, 0.02];

/** Square bar between any two points. */
const beam = (mb: MeshBuilder, a: Vec3, b: Vec3, w: number, tint: Tint): void => {
  const d = norm(sub(b, a));
  const side = norm(cross(Math.abs(d.y) > 0.95 ? v3(1, 0, 0) : v3(0, 1, 0), d));
  const up = cross(d, side);
  const k = w / 2;
  for (const n of [side, up, v3(-side.x, -side.y, -side.z), v3(-up.x, -up.y, -up.z)]) {
    const t = cross(d, n);
    const at = (p: Vec3, s: number): Vec3 => v3(p.x + (n.x + t.x * s) * k, p.y + (n.y + t.y * s) * k, p.z + (n.z + t.z * s) * k);
    mb.quad('paint', at(a, -1), at(a, 1), at(b, 1), at(b, -1), n, tint, 999, false);
  }
};

/** Tapered round tower with banded colours, bottom to top. */
const drum = (mb: MeshBuilder, x: number, y: number, z: number, r0: number, r1: number, h: number, tints: Tint[], cap: Tint | null = DARK, sides = 12): void => {
  const at = (i: number, f: number): Vec3 => {
    const a = (i / sides) * Math.PI * 2;
    const r = r0 + (r1 - r0) * f;
    return v3(x + Math.sin(a) * r, y + h * f, z + Math.cos(a) * r);
  };
  const slope = (r0 - r1) / h;
  for (let i = 0; i < sides; i++) {
    const n = (k: number): Vec3 => norm(v3(Math.sin((k / sides) * Math.PI * 2), slope, Math.cos((k / sides) * Math.PI * 2)));
    tints.forEach((t, j) => mb.quad('paint', at(i, j / tints.length), at(i + 1, j / tints.length), at(i + 1, (j + 1) / tints.length), at(i, (j + 1) / tints.length), n(i), t, 999, false, undefined, n(i + 1)));
    if (cap && r1 > 0.1) mb.quad('paint', v3(x, y + h, z), at(i, 1), at(i + 1, 1), v3(x, y + h, z), v3(0, 1, 0), cap, 999, false);
  }
};

const block = (mb: MeshBuilder, x: number, z: number, w: number, h: number, d: number, tint: Tint, yaw = 0, y = 0): void =>
  mb.box('paint', v3(x, y + h / 2, z), v3(w, h, d), yaw, tint, { seg: 999 });

/** Low-rise block with rows of dark windows on every side. */
const lowRise = (mb: MeshBuilder, x: number, z: number, w: number, h: number, d: number, tint: Tint, seed: number): void => {
  block(mb, x, z, w, h, d, tint);
  block(mb, x + ((seed % 5) - 2) * w * 0.1, z, w * 0.24, 2.4, Math.min(4, d * 0.4), tint, 0, h);
  if (seed % 3 === 0) drum(mb, x - w * 0.28, h, z, 1.5, 1.5, 2.6, [RUST], STEEL, 10);
  const floors = Math.floor((h - 5) / 3.2);
  for (let f = 0; f <= floors; f++) {
    const y = h - 2.4 - f * 3.2;
    for (const s of [-1, 1]) {
      // One dark band per floor, broken by piers: reads as windows at this distance for a fraction of the triangles.
      for (const [len, wide] of [[w, true], [d, false]] as const) {
        const n = Math.max(2, Math.round(len / 3.4));
        for (let i = 0; i < n; i++) {
          if (hash2(seed + i * 7, f * 3 + s) % 6 === 0) continue;
          const u = ((i + 0.5) / n - 0.5) * len;
          const e = 0.65;
          const q = (a: number, yy: number): Vec3 => (wide ? v3(x + (u + a * e) * s, yy, z + s * (d / 2 + 0.04)) : v3(x + s * (w / 2 + 0.04), yy, z - (u + a * e) * s));
          mb.quad('paint', q(-1, y - 0.8), q(1, y - 0.8), q(1, y + 0.8), q(-1, y + 0.8), wide ? v3(0, 0, s) : v3(s, 0, 0), DARK, 999, false);
        }
      }
    }
  }
};

/** Lattice mast or boom: four chords with zigzag bracing on two faces. */
const lattice = (mb: MeshBuilder, a: Vec3, b: Vec3, w: number, bays: number, tint: Tint): void => {
  const d = norm(sub(b, a));
  const side = norm(cross(Math.abs(d.y) > 0.95 ? v3(1, 0, 0) : v3(0, 1, 0), d));
  const up = cross(d, side);
  const at = (f: number, i: number, j: number): Vec3 => v3(
    a.x + (b.x - a.x) * f + ((side.x * i + up.x * j) * w) / 2, a.y + (b.y - a.y) * f + ((side.y * i + up.y * j) * w) / 2, a.z + (b.z - a.z) * f + ((side.z * i + up.z * j) * w) / 2,
  );
  for (const i of [-1, 1]) for (const j of [-1, 1]) beam(mb, at(0, i, j), at(1, i, j), w * 0.14, tint);
  for (let k = 0; k < bays; k++) {
    const s = k % 2 ? 1 : -1;
    beam(mb, at(k / bays, s, 1), at((k + 1) / bays, -s, 1), w * 0.09, tint);
    beam(mb, at(k / bays, 1, s), at((k + 1) / bays, 1, -s), w * 0.09, tint);
  }
};

const towerCrane = (mb: MeshBuilder, x: number, z: number, h: number, yaw: number): void => {
  const dx = Math.cos(yaw);
  const dz = -Math.sin(yaw);
  const at = (l: number, y: number): Vec3 => v3(x + dx * l, y, z + dz * l);
  lattice(mb, v3(x, 0, z), v3(x, h, z), 1.7, 12, [0.42, 0.23, 0.03]);
  lattice(mb, at(-9, h), at(26, h), 1.3, 14, [0.42, 0.23, 0.03]);
  beam(mb, v3(x, h, z), v3(x, h + 6, z), 0.7, [0.42, 0.23, 0.03]);
  for (const l of [-8.5, 12, 24]) beam(mb, v3(x, h + 6, z), at(l, h + 0.6), 0.12, STEEL);
  mb.box('paint', at(-7.5, h - 1.4), v3(2.6, 2.4, 1.8), yaw, STEEL, { seg: 999, bottom: true });
  beam(mb, at(17, h), at(17, h * 0.62), 0.1, CABLE);
  mb.box('paint', at(17, h * 0.62), v3(0.9, 1, 0.9), yaw, SIGNAL, { seg: 999, bottom: true });
};

/** Harbour crane: portal legs, machine house, and a boom out over the water. */
const quayCrane = (mb: MeshBuilder, x: number, z: number, h: number, out: number): void => {
  for (const sx of [-5, 5]) {
    for (const sz of [-6, 6]) beam(mb, v3(x + sx, 0, z + sz), v3(x + sx * 0.8, h, z + sz * 0.7), 1.1, SIGNAL);
    beam(mb, v3(x + sx * 0.9, h * 0.45, z - 5.1), v3(x + sx * 0.9, h * 0.45, z + 5.1), 0.8, SIGNAL);
  }
  for (const sz of [-3.4, 3.4]) beam(mb, v3(x - out * 24, h, z + sz), v3(x + out * 12, h, z + sz), 1, SIGNAL);
  beam(mb, v3(x, h, z), v3(x, h + 10, z), 0.9, SIGNAL);
  for (const l of [-22, 11]) beam(mb, v3(x, h + 10, z), v3(x + out * l, h + 0.5, z), 0.25, STEEL);
  block(mb, x + out * 7, z, 6, 3.6, 5.5, PALE, 0, h + 0.4);
};

/** Distant salt works outside the walls. Tall enough to clear a 9 m roofline from inside the lanes. */
const addSkyline = (mb: MeshBuilder): void => {
  // Salt flats: only ever seen from above, but they stop the world ending at the last wall.
  mb.quad('paint', v3(-230, -0.6, 230), v3(230, -0.6, 230), v3(230, -0.6, -230), v3(-230, -0.6, -230), v3(0, 1, 0), [0.2, 0.18, 0.15], 60, false);

  // North: boiler house with its two stacks, silos fed by a conveyor, tower crane.
  drum(mb, -14, 0, -76, 3, 2, 46, [PALE, PALE, PALE, PALE, PALE, SIGNAL, SALT, SIGNAL]);
  drum(mb, -4, 0, -84, 2.6, 1.8, 38, [RUST, RUST, RUST, RUST, RUST, RUST, STEEL]);
  block(mb, 12, -72, 34, 17, 16, [0.22, 0.12, 0.08]);
  for (let i = 0; i < 5; i++) block(mb, -1.6 + i * 6.8, -72, 3, 3.4, 15, STEEL, 0, 17);
  for (let i = 0; i < 3; i++) {
    drum(mb, -52 + i * 9.4, 0, -66, 4.4, 4.4, 23, [PALE, SALT]);
    drum(mb, -52 + i * 9.4, 23, -66, 4.4, 0.6, 2.4, [STEEL], STEEL);
  }
  lattice(mb, v3(-30, 25, -66), v3(-14, 6, -58), 2.2, 9, RUST);
  towerCrane(mb, 40, -70, 40, 2.7);
  // East: the quay.
  quayCrane(mb, 82, -26, 30, 1);
  quayCrane(mb, 86, 12, 34, 1);
  drum(mb, 70, 0, 40, 5.5, 5.5, 17, [SALT, PALE], STEEL, 14);
  // South: water tower, salt stacker and a lone kiln chimney.
  for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) beam(mb, v3(18 + a * 4, 0, 74 + b * 4), v3(18 + a * 2.6, 22, 74 + b * 2.6), 0.6, STEEL);
  for (const y of [7, 14.5]) for (const s of [-1, 1]) {
    beam(mb, v3(18 - 3.4, y, 74 + s * 3.4), v3(18 + 3.4, y + 5, 74 + s * 3.2), 0.3, STEEL);
    beam(mb, v3(18 + s * 3.4, y, 74 - 3.4), v3(18 + s * 3.2, y + 5, 74 + 3.4), 0.3, STEEL);
  }
  drum(mb, 18, 22, 74, 4.8, 4.8, 6.5, [PALE, RUST], null, 14);
  drum(mb, 18, 28.5, 74, 5.1, 0.4, 2.6, [STEEL], STEEL, 14);
  drum(mb, -22, 0, 84, 2.4, 1.5, 40, [RUST, RUST, RUST, RUST, SALT, RUST]);
  // West: conveyor gallery climbing to a headhouse over the salt heap.
  lattice(mb, v3(-62, 3, 34), v3(-74, 27, -4), 3, 12, RUST);
  block(mb, -75, -8, 9, 33, 9, [0.17, 0.19, 0.2]);
  for (const [x, z, y] of [[-65.6, 22.6, 10], [-69.2, 11.2, 17]]) beam(mb, v3(x, 0, z), v3(x, y, z), 0.9, STEEL);
  towerCrane(mb, -66, 52, 34, 0.5);
  for (const [x, z, r, h] of [[-92, -30, 26, 19], [68, -64, 24, 17], [54, 84, 22, 15]]) drum(mb, x, 0, z, r, 0.05, h, [SALT], null, 18);

  // Ring of ordinary town blocks, taller further out.
  const near: Array<[number, number]> = [];
  for (let i = -3; i <= 3; i++) near.push([i * 15 + 3, -53], [i * 15 - 4, 53], [-52, i * 13 + 2], [52, i * 13 - 3]);
  near.forEach(([x, z], i) => {
    const s = hash2(i * 17 + 3, 91);
    if (s % 7 === 0) return;
    const far = 1 + ((s >>> 4) % 10) / 14;
    const tint = [PALE, [0.31, 0.21, 0.13], [0.26, 0.25, 0.23], [0.22, 0.11, 0.07]][(s >>> 8) % 4] as Tint;
    lowRise(mb, x * far, z * far, 9 + (s % 5), 8.5 + ((s >>> 12) % 5) * 2.1, 8 + ((s >>> 16) % 4), tint, s);
  });
};

/** Sagging power lines between facing walls, high enough to stay out of every sight line that matters. */
const addCables = (map: MapDef, mb: MeshBuilder): void => {
  const { cell } = map;
  const byCell = new Map<string, WallSegment>();
  for (const s of wallSegments(map)) byCell.set(`${s.r},${s.c},${s.dr},${s.dc}`, s);
  const solids = map.blocks.filter((b) => b.solid && !b.building && b.pos.y + b.size.y / 2 > 4.4);
  for (const s of wallSegments(map)) {
    // Start from west and north walls only, so each span is found once.
    if (s.dc + s.dr > 0 || s.floor === 't') continue;
    if (hash2(s.r * 5 + s.dr, s.c * 3 + 11) % 6 !== 0) continue;
    let n = 1;
    while (n < 14 && cellChar(map, s.r - s.dr * n, s.c - s.dc * n) !== '#') n++;
    const end = byCell.get(`${s.r - s.dr * (n - 1)},${s.c - s.dc * (n - 1)},${-s.dr},${-s.dc}`);
    if (!end || n < 3 || n >= 14) continue;
    const y0 = s.h - 0.75;
    const y1 = end.h - 0.75;
    const len = n * cell;
    const sag = 0.25 + len * 0.028;
    const strands = 2 + (s.seed % 2);
    const point = (f: number, k: number): Vec3 => {
      const off = (k - (strands - 1) / 2) * 0.3;
      return v3(s.x + (end.x - s.x) * f + s.dr * off, y0 + (y1 - y0) * f - 4 * f * (1 - f) * sag * (1 + k * 0.13), s.z + (end.z - s.z) * f + s.dc * off);
    };
    if ([0.1, 0.3, 0.5, 0.7, 0.9].some((f) => solids.some((b) => pointInBlock(b, point(f, 0), 0.4)))) continue;
    const steps = Math.max(6, Math.round(len / 2));
    for (let k = 0; k < strands; k++) for (let i = 0; i < steps; i++) beam(mb, point(i / steps, k), point((i + 1) / steps, k), 0.028, CABLE);
    for (const e of [s, end]) {
      const y = e === s ? y0 : y1;
      mb.box('paint', v3(e.x - e.dc * 0.06, y, e.z - e.dr * 0.06), v3(0.95, 0.08, 0.12), e.yaw, STEEL, { seg: 9, bottom: true });
      for (let k = 0; k < strands; k++) {
        const p = point(e === s ? 0 : 1, k);
        mb.box('paint', v3(p.x - e.dc * 0.14, p.y, p.z - e.dr * 0.14), v3(0.07, 0.13, 0.07), e.yaw, [0.3, 0.16, 0.1], { seg: 9, bottom: true });
      }
    }
    // A few spans carry a street lamp.
    if (s.seed % 3 === 0) {
      const p = point(0.5, 0);
      mb.box('paint', v3(p.x, p.y - 0.14, p.z), v3(0.05, 0.28, 0.05), 0, STEEL, { seg: 9 });
      drum(mb, p.x, p.y - 0.46, p.z, 0.26, 0.07, 0.18, [STEEL], STEEL, 8);
      drum(mb, p.x, p.y - 0.56, p.z, 0.08, 0.1, 0.12, [SALT], SALT, 6);
    }
  }
};

/** Everything overhead and out of bounds: one untextured draw call that casts no shadows and needs no light bake. */
/** `cables` adds the wires strung between the map's own roofs. */
export const buildSkyline = (map: MapDef, cables = true): Mesh => {
  const mb = new MeshBuilder([], () => 1);
  addSkyline(mb);
  if (map.farSideTurned) {
    for (const a of [mb.buckets.get('paint')?.pos, mb.buckets.get('paint')?.nrm]) {
      if (a) for (let i = 0; i < a.length; i += 3) [a[i], a[i + 2]] = [-a[i], -a[i + 2]];
    }
  }
  if (cables) addCables(map, mb);
  const g = new BufferGeometry();
  const k = mb.buckets.get('paint');
  if (!k) throw new Error('Skyline is empty');
  g.setAttribute('position', new BufferAttribute(new Float32Array(k.pos), 3));
  g.setAttribute('normal', new BufferAttribute(new Float32Array(k.nrm), 3));
  g.setAttribute('color', new BufferAttribute(new Float32Array(k.col), 3));
  g.setIndex(quadIndex(k.pos.length / 12));
  const m = new MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.92, metalness: 0 });
  m.name = 'skyline';
  // No bake out here, so stand in for it: buildings this size shade each other and the ground.
  m.aoNode = float(0.5);
  setPaint(m, { open: 0.5 });
  const mesh = new Mesh(g, m);
  mesh.name = 'skyline';
  // After the map, which hides most of it.
  mesh.renderOrder = 1;
  return mesh;
};

const quadIndex = (quads: number): BufferAttribute => {
  const idx = new Uint32Array(quads * 6);
  for (let q = 0; q < quads; q++) idx.set([0, 1, 2, 0, 2, 3].map((i) => i + q * 4), q * 6);
  return new BufferAttribute(idx, 1);
};

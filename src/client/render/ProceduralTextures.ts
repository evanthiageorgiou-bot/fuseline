import { DataTexture, LinearFilter, LinearMipmapLinearFilter, NoColorSpace, RepeatWrapping, RGBAFormat, SRGBColorSpace, UnsignedByteType, type Texture } from 'three/webgpu';
import { hash2 } from '../../shared/math';
import { fbm, smooth, tileNoise } from './noise';

export interface PbrSet {
  map: Texture;
  normalMap: Texture;
  /** AO in R, roughness in G, metalness in B. */
  orm: Texture;
}
export type MaterialId = 'plaster' | 'brick' | 'concrete' | 'paving' | 'tile' | 'wood' | 'crate' | 'paint' | 'corrugated' | 'salt' | 'glass';

interface Texel {
  /** Height 0..1, drives normals and cavity AO. */
  h: number;
  /** sRGB-ish display colour 0..1. */
  r: number;
  g: number;
  b: number;
  rough: number;
  metal: number;
}
type Shader = (u: number, v: number, o: Texel) => void;

const set = (o: Texel, h: number, r: number, g: number, b: number, rough: number, metal = 0): void => {
  o.h = h;
  o.r = r;
  o.g = g;
  o.b = b;
  o.rough = rough;
  o.metal = metal;
};
const rand = (a: number, b: number): number => hash2(a, b) / 4294967295;
/** Distance to the nearest tile edge, 0 at the joint. */
const joint = (x: number): number => Math.min(x - Math.floor(x), 1 - (x - Math.floor(x)));

/** Albedos are near white where the map tints them per building through vertex colour. */
const SHADERS: Record<MaterialId, { size: number; bump: number; fn: Shader }> = {
  plaster: {
    size: 512, bump: 3.2,
    fn: (u, v, o) => {
      const broad = fbm(u, v, 3, 4, 1);
      const fine = fbm(u, v, 40, 3, 2);
      const trowel = fbm(u * 1, v, 12, 3, 3);
      // Patches where the render coat has fallen away.
      const chip = smooth(0.735, 0.76, fbm(u, v, 5, 5, 4)) * 0.8;
      const stain = smooth(0.5, 0.95, tileNoise(u * 14, v * 2, 14, 5)) * 0.045;
      const l = 0.8 + 0.12 * (broad - 0.5) + 0.07 * (fine - 0.5) - stain;
      const k = 1 - chip;
      set(o, 0.55 + 0.25 * trowel + 0.12 * fine - 0.32 * chip, l * k + 0.6 * chip, (l * 0.985) * k + 0.52 * chip, (l * 0.955) * k + 0.43 * chip, 0.86 + 0.1 * fine);
    },
  },
  brick: {
    size: 512, bump: 6,
    fn: (u, v, o) => {
      const rows = 16;
      const cols = 8;
      const row = Math.floor(v * rows);
      const x = u * cols + (row % 2) * 0.5;
      const col = Math.floor(x) % cols;
      const wob = (fbm(u, v, 24, 2, 6) - 0.5) * 0.09;
      const e = Math.min(joint(x) * 2, joint(v * rows)) + wob;
      const m = smooth(0.06, 0.14, e);
      const id = rand(col, row);
      const n = fbm(u, v, 30, 3, 7);
      const l = 0.75 + 0.35 * id + 0.25 * (n - 0.5);
      set(o, m * (0.6 + 0.2 * id + 0.2 * n), (0.53 * l) * m + 0.52 * (1 - m), (0.36 * l + 0.03 * id) * m + 0.47 * (1 - m), (0.29 * l + 0.02 * id) * m + 0.4 * (1 - m), 0.88);
    },
  },
  concrete: {
    size: 512, bump: 4,
    fn: (u, v, o) => {
      const a = fbm(u, v, 4, 5, 8);
      const f = fbm(u, v, 64, 2, 9);
      const pit = 0.6 * smooth(0.9, 0.95, tileNoise(u * 60, v * 60, 60, 10));
      const crack = smooth(0.006, 0, Math.abs(fbm(u, v, 3, 4, 11) - 0.5)) * smooth(0.5, 0.65, fbm(u, v, 2, 2, 12)) * 0.8;
      const seam = smooth(0.006, 0.002, Math.min(joint(u), joint(v)));
      const l = 0.62 + 0.2 * (a - 0.5) + 0.08 * (f - 0.5) - 0.16 * crack - 0.12 * pit - 0.2 * seam;
      set(o, 0.6 + 0.2 * a + 0.1 * f - 0.4 * pit - 0.4 * crack - 0.4 * seam, l, l * 0.985, l * 0.95, 0.82 + 0.12 * f - 0.1 * a);
    },
  },
  paving: {
    size: 512, bump: 4.5,
    fn: (u, v, o) => {
      // Irregular courses of worn limestone setts with sand in the joints.
      const rows = 8;
      const row = Math.floor(v * rows);
      const cols = 5 + (row % 3);
      const x = u * cols + rand(row, 77);
      const col = ((Math.floor(x) % cols) + cols) % cols;
      const wob = (fbm(u, v, 16, 3, 12) - 0.5) * 0.12;
      const e = Math.min(joint(x) * 1.3, joint(v * rows)) + wob;
      const m = smooth(0.03, 0.12, e);
      const id = rand(col + 13, row);
      const n = fbm(u, v, 20, 4, 13);
      const sand = smooth(0.5, 0.68, fbm(u, v, 3, 4, 14));
      const l = 0.6 + 0.16 * (id - 0.5) + 0.2 * (n - 0.5);
      const k = m * (1 - 0.75 * sand);
      const s = 0.66 + 0.12 * (n - 0.5);
      set(o, k * (0.7 + 0.15 * id) + 0.18 * n, l * k + s * (1 - k), l * 0.93 * k + s * 0.87 * (1 - k), l * 0.82 * k + s * 0.68 * (1 - k), 0.9 - 0.22 * k * (1 - n));
    },
  },
  tile: {
    size: 512, bump: 5,
    fn: (u, v, o) => {
      const N = 4;
      const c = Math.floor(u * N);
      const r = Math.floor(v * N);
      const e = Math.min(joint(u * N), joint(v * N));
      const m = smooth(0.012, 0.03, e + (fbm(u, v, 40, 2, 15) - 0.5) * 0.012);
      const id = rand(c, r + 40);
      const n = fbm(u, v, 14, 4, 16);
      const wear = smooth(0.55, 0.75, fbm(u, v, 5, 4, 17));
      const dark = (c + r) % 2 === 0 ? 1 : 0.86;
      const l = (0.63 * dark + 0.06 * (id - 0.5) + 0.1 * (n - 0.5)) * (1 - 0.1 * wear);
      set(o, m * (0.8 + 0.08 * id) + 0.06 * n, l * m + 0.4 * (1 - m), l * 0.95 * m + 0.36 * (1 - m), l * 0.86 * m + 0.3 * (1 - m), 0.5 + 0.3 * wear + 0.15 * n + 0.2 * (1 - m));
    },
  },
  wood: {
    size: 512, bump: 5,
    fn: (u, v, o) => {
      const N = 5;
      const p = Math.floor(u * N);
      const id = rand(p, 91);
      const m = smooth(0.01, 0.04, joint(u * N));
      const grain = tileNoise(u * 90, v * 5 + id * 9, 90, 18) * 0.6 + tileNoise(u * 40, v * 3, 40, 19) * 0.4;
      const l = 0.75 + 0.35 * (id - 0.5) + 0.45 * (grain - 0.5);
      set(o, m * (0.7 + 0.25 * grain), 0.56 * l * m + 0.08, 0.4 * l * m + 0.05, 0.26 * l * m + 0.03, 0.72 + 0.18 * grain);
    },
  },
  crate: {
    size: 512, bump: 7,
    fn: (u, v, o) => {
      const edge = Math.min(u, v, 1 - u, 1 - v);
      const frame = edge < 0.12;
      const diag = !frame && Math.abs(u - v) < 0.075;
      const raised = frame || diag;
      const along = frame ? (Math.min(u, 1 - u) < Math.min(v, 1 - v) ? v : u) : diag ? u + v : v;
      const across = frame ? edge * 3 : diag ? (u - v) * 3 : u;
      const plank = Math.floor(u * 6);
      const id = raised ? (diag ? 0.35 : 0.6) : rand(plank, 55);
      const g = tileNoise(across * 60 + 200, along * 6 + id * 7, 512, 20) * 0.6 + tileNoise(across * 25 + 200, along * 3, 512, 21) * 0.4;
      const gap = raised ? 1 : smooth(0.02, 0.06, joint(u * 6));
      const lip = frame ? smooth(0.12, 0.112, edge) : diag ? smooth(0.075, 0.066, Math.abs(u - v)) : 1;
      const cu = Math.min(Math.abs(u - 0.06), Math.abs(u - 0.94));
      const cv = Math.min(Math.abs(v - 0.06), Math.abs(v - 0.94));
      const nail = smooth(0.012, 0.008, Math.hypot(cu, cv));
      const l = (0.78 + 0.3 * (id - 0.5) + 0.4 * (g - 0.5)) * (0.35 + 0.65 * gap) * (0.6 + 0.4 * lip);
      const k = 1 - nail * 0.7;
      set(o, (raised ? 0.95 : 0.45) * (0.6 + 0.4 * lip) * (0.5 + 0.5 * gap) + 0.08 * g, 0.66 * l * k, 0.49 * l * k, 0.31 * l * k, 0.78 + 0.12 * g - 0.3 * nail, nail * 0.8);
    },
  },
  paint: {
    size: 512, bump: 2,
    fn: (u, v, o) => {
      const n = fbm(u, v, 16, 4, 22);
      const chip = smooth(0.79, 0.83, fbm(u, v, 22, 4, 23));
      const l = 0.82 + 0.12 * (n - 0.5);
      set(o, 0.6 - 0.3 * chip + 0.1 * n, l * (1 - chip) + 0.4 * chip, l * (1 - chip) + 0.25 * chip, l * (1 - chip) + 0.17 * chip, 0.48 + 0.2 * n + 0.3 * chip, 0.15);
    },
  },
  corrugated: {
    size: 256, bump: 14,
    fn: (u, v, o) => {
      const w = 0.5 + 0.5 * Math.cos(u * Math.PI * 2 * 8);
      const n = fbm(u, v, 12, 4, 24);
      const rust = smooth(0.6, 0.72, fbm(u, v, 4, 5, 25) + 0.08 * (1 - w));
      const l = 0.78 + 0.14 * (n - 0.5) - 0.12 * (1 - w);
      set(o, w * 0.9 + 0.05 * n, l * (1 - rust) + 0.42 * rust, l * (1 - rust) + 0.24 * rust, l * (1 - rust) + 0.14 * rust, 0.45 + 0.4 * rust + 0.1 * n, 0.35 * (1 - rust));
    },
  },
  salt: {
    size: 256, bump: 7,
    fn: (u, v, o) => {
      const n = fbm(u, v, 10, 5, 26);
      const g = tileNoise(u * 120, v * 120, 120, 27);
      const l = 0.87 + 0.12 * (n - 0.5) + 0.07 * (g - 0.5);
      set(o, n * 0.7 + 0.3 * g, l, l * 0.99, l * 0.975, 0.62 + 0.25 * g);
    },
  },
  glass: {
    size: 64, bump: 0.5,
    fn: (u, v, o) => {
      const n = fbm(u, v, 4, 3, 28);
      set(o, 0.5, 0.13 + 0.05 * n, 0.16 + 0.05 * n, 0.18 + 0.05 * n, 0.12 + 0.25 * n, 0);
    },
  },
};

const toTexture = (data: Uint8Array<ArrayBuffer>, size: number, srgb: boolean): Texture => {
  const t = new DataTexture(data, size, size, RGBAFormat, UnsignedByteType);
  t.wrapS = t.wrapT = RepeatWrapping;
  t.magFilter = LinearFilter;
  t.minFilter = LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = 4;
  t.colorSpace = srgb ? SRGBColorSpace : NoColorSpace;
  t.needsUpdate = true;
  return t;
};

/** Synthesises a tileable PBR texture set on the CPU. Normals and cavity AO are derived from the height field. */
export const generatePbr = (id: MaterialId): PbrSet => {
  const { size: N, bump, fn } = SHADERS[id];
  const albedo = new Uint8Array(N * N * 4);
  const normal = new Uint8Array(N * N * 4);
  const orm = new Uint8Array(N * N * 4);
  const height = new Float32Array(N * N);
  const t: Texel = { h: 0, r: 0, g: 0, b: 0, rough: 1, metal: 0 };
  const b8 = (x: number): number => Math.max(0, Math.min(255, Math.round(x * 255)));
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      fn((x + 0.5) / N, (y + 0.5) / N, t);
      const i = y * N + x;
      height[i] = t.h;
      albedo.set([b8(t.r), b8(t.g), b8(t.b), 255], i * 4);
      orm.set([255, b8(t.rough), b8(t.metal), 255], i * 4);
    }
  }
  const at = (x: number, y: number): number => height[((y + N) % N) * N + ((x + N) % N)];
  const k = (bump * N) / 512;
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const i = (y * N + x) * 4;
      const dx = (at(x - 1, y) - at(x + 1, y)) * k;
      const dy = (at(x, y - 1) - at(x, y + 1)) * k;
      const l = Math.hypot(dx, dy, 1);
      normal[i] = b8((dx / l) * 0.5 + 0.5);
      normal[i + 1] = b8((dy / l) * 0.5 + 0.5);
      normal[i + 2] = b8((1 / l) * 0.5 + 0.5);
      normal[i + 3] = 255;
      const around = (at(x - 3, y) + at(x + 3, y) + at(x, y - 3) + at(x, y + 3)) / 4;
      orm[i] = b8(1 - Math.max(0, around - at(x, y)) * 1.4);
    }
  }
  return { map: toTexture(albedo, N, true), normalMap: toTexture(normal, N, false), orm: toTexture(orm, N, false) };
};

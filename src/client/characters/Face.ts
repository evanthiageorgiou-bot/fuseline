import { BufferAttribute, BufferGeometry, DataTexture, LinearFilter, LinearMipmapLinearFilter, MeshStandardNodeMaterial, SkinnedMesh, SRGBColorSpace, type Texture } from 'three/webgpu';
import { texture, uv } from 'three/tsl';
import { hash2 } from '../../shared/math';
import { Team } from '../../shared/types';
import { tileNoise } from '../render/noise';
import { setPaint } from '../render/Paint';

/*
 * Sculpted face for the imported soldier, whose own was flattened when the model was compressed. Everything here is in
 * the soldier mesh's own rest-pose units (about 0.9 m each): +Z is forward, eyes at y = 0.835.
 */
const CX = -0.006;
const Z0 = 0.035;
/** Area the skin texture covers: metres along the skin from the nose, and height. */
const TEX = { half: 0.14, top: 0.91, bottom: 0.69, w: 768, h: 608 };

type P3 = [number, number, number];
type Cover = 'none' | 'balaclava' | 'scarf';
interface Look {
  /** Multiplies the light base skin, per channel. */
  tone: [number, number, number];
  hair: [number, number, number];
  /** 0 clean, 0.4 stubble, 1 full beard. */
  beard: number;
  cover: Cover;
  cloth: [number, number, number];
  glasses: boolean;
}
const FAIR: Look['tone'] = [1.04, 1, 0.97];
const OLIVE: Look['tone'] = [0.9, 0.84, 0.76];
const BROWN: Look['tone'] = [0.62, 0.565, 0.51];
const DARK: Look['tone'] = [0.41, 0.385, 0.37];
const BLACK: Look['hair'] = [24, 19, 17];
const BRUNET: Look['hair'] = [52, 35, 25];
const SANDY: Look['hair'] = [104, 74, 46];

const LOOKS: Partial<Record<Team, Look[]>> = {
  [Team.T]: [
    { tone: OLIVE, hair: BLACK, beard: 1, cover: 'none', cloth: [0, 0, 0], glasses: false },
    { tone: FAIR, hair: BRUNET, beard: 0.4, cover: 'scarf', cloth: [142, 58, 34], glasses: false },
    { tone: BROWN, hair: BLACK, beard: 0.5, cover: 'none', cloth: [0, 0, 0], glasses: true },
    { tone: FAIR, hair: SANDY, beard: 0.85, cover: 'none', cloth: [0, 0, 0], glasses: false },
    { tone: OLIVE, hair: BLACK, beard: 0, cover: 'balaclava', cloth: [92, 74, 50], glasses: false },
  ],
  [Team.CT]: [
    { tone: FAIR, hair: BRUNET, beard: 0.32, cover: 'none', cloth: [0, 0, 0], glasses: false },
    { tone: DARK, hair: BLACK, beard: 0.45, cover: 'none', cloth: [0, 0, 0], glasses: false },
    { tone: OLIVE, hair: BLACK, beard: 0.25, cover: 'none', cloth: [0, 0, 0], glasses: true },
    { tone: FAIR, hair: BRUNET, beard: 0, cover: 'balaclava', cloth: [34, 42, 54], glasses: false },
    { tone: BROWN, hair: BLACK, beard: 0.95, cover: 'none', cloth: [0, 0, 0], glasses: true },
  ],
};

const GAITER: Record<'T' | 'CT', P3> = { T: [82, 66, 44], CT: [30, 36, 46] };

// --- Shape -----------------------------------------------------------------------------------------------------------------
/** Height, half width, depth in front of Z0. */
const PROFILE: Array<[number, number, number]> = [
  [0.7, 0.046, 0.028], [0.704, 0.052, 0.06], [0.709, 0.056, 0.084], [0.716, 0.061, 0.1], [0.726, 0.066, 0.108], [0.738, 0.0725, 0.1095], [0.757, 0.079, 0.1125],
  [0.775, 0.0835, 0.1145], [0.8, 0.0875, 0.1165], [0.82, 0.0885, 0.1175], [0.836, 0.088, 0.1185], [0.852, 0.0875, 0.1215], [0.868, 0.087, 0.1205], [0.899, 0.084, 0.113],
];
const profile = (y: number): [number, number] => {
  let i = 0;
  while (i < PROFILE.length - 2 && PROFILE[i + 1][0] < y) i++;
  const [a, b] = [PROFILE[i], PROFILE[i + 1]];
  const t = Math.min(1, Math.max(0, (y - a[0]) / (b[0] - a[0])));
  return [a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
};
const step = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const bell = (x: number, y: number, cx: number, cy: number, sx: number, sy: number): number => Math.exp(-0.5 * (((x - cx) / sx) ** 2 + ((y - cy) / sy) ** 2));

/** Forward relief of the features at a point seen from the front. */
const relief = (x: number, y: number): number => {
  const m = Math.abs(x);
  // Nose: a ridge that widens and rises toward the tip, then tucks under.
  const down = step(0.852, 0.796, y);
  const nose = (0.005 + 0.0215 * down ** 1.25) * Math.exp(-0.5 * (m / (0.0062 + 0.0036 * down)) ** 2) * step(0.7845, 0.794, y) * step(0.862, 0.846, y);
  let z = nose + 0.0092 * bell(m, y, 0.0128, 0.7925, 0.0048, 0.0052);
  z += 0.006 * bell(m, y, 0.03, 0.8555, 0.021, 0.0055) - 0.0098 * bell(m, y, 0.034, 0.839, 0.0135, 0.0095) - 0.004 * bell(m, y, 0.0165, 0.838, 0.006, 0.008);
  z += 0.0068 * bell(m, y, 0.0355, 0.8352, 0.0095, 0.0058) - 0.0014 * bell(m, y, 0.0355, 0.8412, 0.012, 0.0013);
  z += 0.0062 * bell(m, y, 0.052, 0.811, 0.016, 0.0125) - 0.005 * bell(m, y, 0.054, 0.77, 0.014, 0.014);
  z += 0.0065 * bell(m, y, 0, 0.764, 0.024, 0.017) - 0.0022 * bell(m, y, 0.03, 0.772, 0.004, 0.012) - 0.0016 * bell(m, y, 0, 0.776, 0.0028, 0.007);
  z += 0.0042 * bell(m, y, 0.005, 0.7618, 0.0115, 0.0025) + 0.0048 * bell(m, y, 0, 0.7532, 0.0125, 0.0031) - 0.0036 * bell(m, y, 0, 0.7576, 0.019, 0.0011);
  z += 0.0085 * bell(m, y, 0, 0.7265, 0.0165, 0.0095) - 0.0036 * bell(m, y, 0, 0.7425, 0.016, 0.0038);
  return z;
};
/** How much cloth covers a point, 0 to 1. */
const covered = (cover: Cover, x: number, y: number): number => {
  const m = Math.abs(x);
  if (cover === 'balaclava') return 1 - step(0.0205, 0.0185, Math.hypot(Math.max(0, m - 0.046), y - 0.8385)) ;
  if (cover === 'scarf') return step(0.0015, -0.0015, y - (0.8045 + 0.006 * Math.exp(-((m / 0.014) ** 2)) + 0.012 * step(0.03, 0.085, m)));
  return 0;
};

/** Point on the face at angle `a` around the head. `lift` moves it outward; `smoothed` leaves the features out. */
const surface = (a: number, y: number, cover: Cover, lift = 0, smoothed = false): P3 => {
  const [w, d] = profile(y);
  const s = Math.sin(a);
  const c = Math.cos(a);
  const x = (w + lift) * Math.sign(s) * Math.abs(s) ** 0.92;
  const z = c > 0 ? (d + lift) * c ** 0.8 : (0.05 + lift) * c;
  if (smoothed || c <= 0) return [x + CX, y, Z0 + z];
  let f = relief(x, y);
  const k = covered(cover, x, y);
  if (k > 0) {
    if (cover === 'scarf') {
      // Cloth hangs from the nose and folds under the cheekbones.
      const drape = 0.004 + 0.55 * Math.max(0, relief(x * 0.8, Math.max(y, 0.795))) + 0.0022 * Math.sin((y - Math.abs(x) * 0.55) * 420 + Math.sin(x * 60) * 1.6);
      f += (Math.max(f * 0.6, drape) + 0.0035 - f) * k;
    } else f += (f * 0.72 + 0.0034 - f) * k;
  }
  return [x + CX, y, Z0 + z + f * Math.min(1, c * 1.8)];
};

// --- Mesh ------------------------------------------------------------------------------------------------------------------
/** Solid colours for straps and glasses live in the hidden forehead strip at the top of the texture. */
const SWATCH = { web: 0.125, frame: 0.375, lens: 0.625, cloth: 0.875 };
type Swatch = keyof typeof SWATCH;

class Shell {
  private readonly pos: number[] = [];
  private readonly uvs: number[] = [];
  private readonly idx: number[] = [];
  /** How much of each vertex follows the neck bone; the rest follows the head. */
  private readonly neck: number[] = [];

  /** Quad grid. `at` is sampled over 0..1 in both directions, u to the soldier's left and v upward. */
  grid(us: number[], vs: number[], at: (u: number, v: number) => { p: P3; uv: [number, number]; neck?: number }): void {
    const base = this.pos.length / 3;
    for (const v of vs) {
      for (const u of us) {
        const q = at(u, v);
        this.pos.push(...q.p);
        this.uvs.push(...q.uv);
        this.neck.push(q.neck ?? 0);
      }
    }
    const n = us.length;
    for (let j = 0; j < vs.length - 1; j++) for (let i = 0; i < n - 1; i++) {
      const k = base + j * n + i;
      this.idx.push(k, k + 1, k + n + 1, k, k + n + 1, k + n);
    }
  }
  /** Band following a path across the face, with bevelled edges. Widths may vary along it. */
  band(steps: number, path: (t: number) => { a: number; lo: number; hi: number; lift: number }, thick: number, colour: Swatch, smoothed: boolean, cover: Cover): void {
    const uv: [number, number] = [SWATCH[colour], 0.012];
    const cross: Array<[number, number]> = [[0, -0.6], [0.02, 0.7], [0.12, 1], [0.5, 1.12], [0.88, 1], [0.98, 0.7], [1, -0.6]];
    this.grid(Array.from({ length: steps + 1 }, (_, i) => i / steps), cross.map((_, i) => i), (t, i) => {
      const { a, lo, hi, lift } = path(t);
      const [f, k] = cross[i];
      const y = lo + (hi - lo) * f;
      const p = surface(a, y, cover, 0, smoothed);
      const o = lift + thick * k;
      return { p: [p[0] + Math.sin(a) * o, p[1], p[2] + Math.cos(a) * o], uv };
    });
  }
  build(head: number, neck: number): BufferGeometry {
    const g = new BufferGeometry();
    g.setAttribute('position', new BufferAttribute(new Float32Array(this.pos), 3));
    g.setAttribute('uv', new BufferAttribute(new Float32Array(this.uvs), 2));
    g.setAttribute('skinIndex', new BufferAttribute(new Uint16Array(this.neck.flatMap(() => [head, neck, 0, 0])), 4));
    g.setAttribute('skinWeight', new BufferAttribute(new Float32Array(this.neck.flatMap((k) => [1 - k, k, 0, 0])), 4));
    g.setIndex(this.idx);
    g.computeVertexNormals();
    return g;
  }
}

/** Rows packed where the lips, nose and eyelids need them. */
const rowsFor = (fine: boolean): number[] => {
  const out: number[] = [];
  let y = 0.7;
  while (y < 0.899) {
    out.push(y);
    const detail = (y > 0.746 && y < 0.768) || (y > 0.783 && y < 0.8) || (y > 0.827 && y < 0.846);
    y += fine ? (detail ? 0.0016 : 0.0036) : detail ? 0.006 : 0.011;
  }
  return [...out, 0.899];
};
const buildFace = (look: Look, fine: boolean, head: number, neck: number): BufferGeometry => {
  const shell = new Shell();
  const n = fine ? 26 : 9;
  // Columns bunch toward the nose.
  const us = Array.from({ length: n * 2 + 1 }, (_, i) => (i - n) / n);
  const edge = 1.75;
  const angle = (u: number): number => Math.sign(u) * (Math.abs(u) ** 1.35) * edge;
  shell.grid(us, rowsFor(fine), (u, y) => {
    const a = angle(u);
    const p = surface(a, y, look.cover);
    // Straight projection over the features, then unrolled around the cheeks.
    const turn = 0.95;
    const [w] = profile(y);
    const s = Math.abs(a) < turn ? p[0] - CX : Math.sign(a) * (w * Math.sin(turn) ** 0.92 + (Math.abs(a) - turn) * 0.075);
    return { p, uv: [0.5 + s / (2 * TEX.half), (TEX.top - y) / (TEX.top - TEX.bottom)] };
  });
  // Chin strap up both sides to the helmet, and its cup.
  const strap = (t: number): { a: number; lo: number; hi: number; lift: number } => {
    const u = t * 2 - 1;
    const m = Math.abs(u);
    const y = 0.7225 + 0.012 * m + 0.128 * Math.max(0, m - 0.42) ** 1.25 * 1.9;
    return { a: Math.sign(u) * (0.08 + 1.3 * m ** 0.8) * Math.min(1, m * 8), lo: y - 0.005, hi: y + 0.005, lift: 0.0008 };
  };
  shell.band(fine ? 36 : 14, strap, 0.0026, 'web', false, look.cover);
  shell.band(fine ? 12 : 6, (t) => {
    const u = t * 2 - 1;
    const h = 0.0112 * Math.sqrt(Math.max(0.05, 1 - u * u * 0.9));
    return { a: u * 0.34, lo: 0.7235 - h, hi: 0.7235 + h, lift: 0.001 };
  }, 0.0046, 'web', false, look.cover);
  if (look.glasses) {
    const lens = (t: number): { a: number; lo: number; hi: number; lift: number } => {
      const a = (t * 2 - 1) * 1.12;
      const bridge = Math.exp(-((a / 0.13) ** 2));
      const slim = step(0.75, 1.12, Math.abs(a)) * 0.007;
      return { a, lo: 0.8215 + bridge * 0.0165 + slim, hi: 0.852 - slim * 0.6, lift: 0.0085 };
    };
    shell.band(fine ? 34 : 12, lens, 0.0022, 'lens', true, 'none');
    shell.band(fine ? 34 : 12, (t) => {
      const l = lens(t);
      return { a: l.a, lo: l.hi - 0.0022, hi: l.hi + 0.0022, lift: 0.0095 };
    }, 0.0028, 'frame', true, 'none');
    for (const k of [-1, 1]) shell.band(4, (t) => ({ a: k > 0 ? 1.08 + t * 0.6 : -1.68 + t * 0.6, lo: 0.8365, hi: 0.844, lift: 0.0085 - 0.0055 * (k > 0 ? t : 1 - t) }), 0.0024, 'frame', true, 'none');
  }
  // Neck gaiter from inside the collar up to the jaw and the back of the helmet.
  const ring = fine ? 28 : 12;
  const rise = fine ? 9 : 4;
  shell.grid(Array.from({ length: ring + 1 }, (_, i) => (i / ring) * Math.PI * 2 - Math.PI), Array.from({ length: rise + 1 }, (_, i) => i / rise), (a, v) => {
    const [s, c] = [Math.sin(a), Math.cos(a)];
    const back = step(0.5, -0.1, c);
    const y = 0.615 + v * (0.107 + 0.085 * back);
    const fold = fine ? 0.0022 * Math.sin(v * 24 + Math.sin(a * 2) * 1.4) : 0;
    // Tucked in where the collar closes around it.
    const tuck = 0.87 + 0.13 * step(0.3, 0.75, v);
    const x = s * (0.089 + fold) * tuck;
    const z = 0.004 + (c > 0 ? c * (0.066 + 0.012 * v) * tuck : c * 0.112) + c * fold;
    return { p: [x + CX, y, z], uv: [SWATCH.cloth, 0.012], neck: 1 - step(0.1, 0.8, v) };
  });
  // Headset cups over the ears.
  const cup = fine ? 18 : 9;
  for (const k of [-1, 1]) shell.grid(Array.from({ length: cup + 1 }, (_, i) => -(i / cup) * Math.PI * 2 * k), [0, 1, 2, 3, 4], (a, i) => {
    const [size, out] = [[1.02, 0.076], [1.04, 0.106], [0.94, 0.115], [0.6, 0.118], [0, 0.1185]][i];
    const [s, c] = [Math.sin(a), Math.cos(a)];
    const round = (n: number): number => Math.sign(n) * Math.abs(n) ** 0.75;
    return { p: [CX + k * out, 0.795 + round(s) * 0.037 * size, -0.002 + round(c) * 0.029 * size], uv: [i > 1 ? SWATCH.web : SWATCH.frame, 0.012] };
  });
  return shell.build(head, neck);
};

// --- Skin ------------------------------------------------------------------------------------------------------------------
const paint = (src: ImageData, look: Look, team: Team): DataTexture => {
  const { w: W, h: H } = TEX;
  const out = new Uint8Array(W * H * 4);
  const swatch: Record<Swatch, [number, number, number, number]> = {
    web: team === Team.T ? [104, 82, 52, 0.92] : [36, 44, 56, 0.92], frame: [20, 21, 23, 0.4], lens: [17, 20, 24, 0.06], cloth: [...(look.cover === 'none' ? GAITER[team === Team.T ? 'T' : 'CT'] : look.cloth), 0.95],
  };
  const order: Swatch[] = ['web', 'frame', 'lens', 'cloth'];
  for (let j = 0; j < H; j++) {
    const y = TEX.top - ((j + 0.5) / H) * (TEX.top - TEX.bottom);
    for (let i = 0; i < W; i++) {
      const o = (j * W + i) * 4;
      if (j < 26) {
        const s = swatch[order[Math.floor((i / W) * 4)]];
        out.set([s[0], s[1], s[2], s[3] * 255], o);
        continue;
      }
      const s = ((i + 0.5) / W - 0.5) * 2 * TEX.half;
      const at = (j * W * 2 + i) * 4;
      const c: P3 = [src.data[at] * look.tone[0], src.data[at + 1] * look.tone[1], src.data[at + 2] * look.tone[2]];
      let rough = 0.56;
      // Wet eyes, slightly glossy lips.
      const eye = bell(Math.abs(s), y, 0.0355, 0.8352, 0.0085, 0.0028);
      rough -= 0.4 * step(0.35, 0.8, eye) + 0.12 * bell(s, y, 0, 0.757, 0.016, 0.005);
      const area = src.data[(j * W * 2 + W + i) * 4] / 255;
      if (look.beard > 0 && area > 0) {
        // Short strands running down and outward, thinning toward the edge of the beard.
        const grain = tileNoise(s * 2100, (y + Math.abs(s) * 0.5) * 520, 997, 7) * 0.6 + tileNoise(s * 900, y * 260, 991, 9) * 0.4;
        const full = Math.max(0, look.beard - 0.5) * 2;
        const k = Math.min(0.94, area * (look.beard * 0.62 + full * step(0.25, 0.6, grain + area * 0.32 - 0.2) * 0.6) * (0.62 + 0.6 * grain));
        for (let q = 0; q < 3; q++) c[q] += (look.hair[q] * (0.75 + 0.7 * grain) - c[q]) * k;
        rough += k * 0.3;
      }
      const k = covered(look.cover, s, y);
      if (k > 0) {
        const knit = look.cover === 'balaclava' ? 0.82 + 0.2 * Math.sin(s * 4200) * Math.sin(y * 3600) : 0.8 + 0.14 * Math.sin((s + y) * 2600) + 0.14 * Math.sin((s - y) * 2600);
        const check = look.cover === 'scarf' && (Math.abs(((s * 1000) % 22) - 11) < 1.4 || Math.abs(((y * 1000) % 22) - 11) < 1.4) ? 0.5 : 1;
        const hem = 1 - 0.45 * (1 - Math.abs(k * 2 - 1));
        const worn = 0.86 + 0.28 * tileNoise(s * 90 + 50, y * 90, 64, 3);
        for (let q = 0; q < 3; q++) c[q] += (look.cloth[q] * knit * check * hem * worn - c[q]) * k;
        rough += (0.95 - rough) * k;
      }
      out.set([Math.min(255, c[0]), Math.min(255, c[1]), Math.min(255, c[2]), rough * 255], o);
    }
  }
  const t = new DataTexture(out, W, H);
  t.colorSpace = SRGBColorSpace;
  t.magFilter = LinearFilter;
  t.minFilter = LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = 4;
  t.needsUpdate = true;
  return t;
};

let source: ImageData | null = null;
const read = (skin: Texture): ImageData => {
  if (source) return source;
  const c = document.createElement('canvas');
  c.width = TEX.w * 2;
  c.height = TEX.h;
  const g = c.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
  g.drawImage(skin.image as CanvasImageSource, 0, 0);
  return (source = g.getImageData(0, 0, c.width, c.height));
};

const cache = new Map<string, { near: BufferGeometry; far: BufferGeometry; material: MeshStandardNodeMaterial }>();

/** Removes the flattened original from a soldier mesh: the skin and strap in front of the ears, below the helmet brim. */
const cutOldFace = (g: BufferGeometry): void => {
  if (g.userData.faceless || !g.index) return;
  g.userData.faceless = true;
  const p = g.getAttribute('position');
  const src = g.index;
  const keep: number[] = [];
  for (let i = 0; i < src.count; i += 3) {
    const t = [src.getX(i), src.getX(i + 1), src.getX(i + 2)];
    const mean = (f: (v: number) => number): number => (f(t[0]) + f(t[1]) + f(t[2])) / 3;
    const y = mean((v) => p.getY(v));
    const front = y > 0.708 && y < 0.874 && mean((v) => p.getZ(v)) > 0.045 && t.every((v) => Math.abs(p.getX(v) - CX) < 0.101 && p.getY(v) < 0.892);
    if (!front) keep.push(...t);
  }
  g.setIndex(keep);
};

/** One soldier's face, two detail levels, skinned to the same skeleton as the body. */
export class Face {
  private readonly near: SkinnedMesh;
  private readonly far: SkinnedMesh;

  private constructor(body: SkinnedMesh, head: number, neck: number, look: Look, key: string, team: Team, skin: Texture) {
    let c = cache.get(key);
    if (!c) {
      const material = new MeshStandardNodeMaterial({ metalness: 0 });
      material.name = `face_${key}`;
      // Colour in RGB, roughness in A.
      const picture = paint(read(skin), look, team);
      material.userData.picture = picture;
      setPaint(material, { map: picture, needs: ['FACE'] });
      const t = texture(picture, uv());
      material.colorNode = t.rgb;
      material.roughnessNode = t.a;
      cache.set(key, (c = { near: buildFace(look, true, head, neck), far: buildFace(look, false, head, neck), material }));
    }
    const make = (g: BufferGeometry): SkinnedMesh => {
      const m = new SkinnedMesh(g, c.material);
      m.position.copy(body.position);
      m.quaternion.copy(body.quaternion);
      m.scale.copy(body.scale);
      m.bind(body.skeleton, body.bindMatrix);
      m.boundingSphere = body.boundingSphere?.clone() ?? null;
      m.receiveShadow = true;
      body.parent?.add(m);
      return m;
    };
    this.near = make(c.near);
    this.far = make(c.far);
    this.far.visible = false;
  }

  /** `seed` picks the look, so a player keeps the same face all match. Null when this model has no known head. */
  static attach(bodies: SkinnedMesh[], team: Team, seed: number, skin: Texture | null): Face | null {
    const body = bodies[0];
    const at = (name: string): number => body?.skeleton.bones.findIndex((b) => b.name === name) ?? -1;
    const [head, neck] = [at('Head'), at('neck')];
    const looks = LOOKS[team];
    if (!skin || head < 0 || neck < 0 || !looks) return null;
    for (const b of bodies) cutOldFace(b.geometry);
    const i = (seed < 0 ? hash2(-seed, 5) : seed) % looks.length;
    return new Face(body, head, neck, looks[i], `${team}-${i}`, team, skin);
  }

  update(distance: number): void {
    this.near.visible = distance <= 7;
    this.far.visible = distance > 7;
  }
}

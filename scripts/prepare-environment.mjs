/**
 * Turns raw Poly Haven / OpenGameArt downloads into the files in public/assets/{textures,sky,models}.
 * Only needed when you change a source.
 *
 *   npm i --no-save @gltf-transform/core @gltf-transform/extensions @gltf-transform/functions meshoptimizer sharp
 *   node scripts/prepare-environment.mjs <raw folder> [output folder] [textures,sky,props]
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const RAW = path.resolve(process.argv[2] ?? 'raw');
const OUT = path.resolve(process.argv[3] ?? 'public/assets');
const only = process.argv[4]?.split(',');
const want = (k) => !only || only.includes(k);
const req = createRequire(path.join(process.cwd(), 'x.js'));
const load = (name) => import(pathToFileURL(req.resolve(name)).href);
const { default: sharp } = await load('sharp');
for (const d of ['textures', 'sky', 'models']) fs.mkdirSync(path.join(OUT, d), { recursive: true });
const size = (f) => `${(fs.statSync(f).size / 1024).toFixed(0)} KB`;

const toLin = Float32Array.from({ length: 256 }, (_, i) => (i / 255 <= 0.04045 ? i / 255 / 12.92 : ((i / 255 + 0.055) / 1.055) ** 2.4));
const toSrgb = (v) => 255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.min(1, v) ** (1 / 2.4) - 0.055);

// --- Surfaces ------------------------------------------------------------------------------------------------------------
/** `mean`: target average brightness (linear). `neutral`: how far to pull the hue toward grey, for surfaces the map tints. */
const SURFACES = {
  plaster: { src: 'white_plaster_02', px: 2048, mean: 0.6, neutral: 0.8 },
  brick: { src: 'castle_brick_02_red', px: 1024, mean: 0.17, neutral: 0 },
  concrete: { src: 'concrete_wall_007', px: 1024, mean: 0.31, neutral: 0.35 },
  paving: { src: 'cobblestone_floor_08', px: 2048, mean: 0.27, neutral: 0 },
  tile: { src: 'precast_stone_paving', px: 1024, mean: 0.3, neutral: 0.1 },
  wood: { src: 'brown_planks_03', px: 1024, mean: 0.25, neutral: 0 },
  corrugated: { src: 'corrugated_iron_02', px: 1024, mean: 0.5, neutral: 0.9 },
  salt: { src: 'snow_02', px: 1024, mean: 0.72, neutral: 0.5 },
};
if (want('textures')) {
  await Promise.all(Object.entries(SURFACES).map(async ([id, s]) => {
    const read = (f, px) => sharp(path.join(RAW, s.src, `${f}.jpg`)).removeAlpha().toColourspace('srgb').resize(px, px).raw().toBuffer();
    const [base, normal, orm] = await Promise.all([read('Diffuse', s.px), read('nor_gl', s.px), read('arm', 1024)]);
    const avg = [0, 0, 0];
    for (let i = 0; i < base.length; i++) avg[i % 3] += toLin[base[i]];
    for (let c = 0; c < 3; c++) avg[c] /= base.length / 3;
    const lum = avg[0] * 0.2126 + avg[1] * 0.7152 + avg[2] * 0.0722;
    const lut = avg.map((a) => {
      const gain = (s.mean / lum) * (1 + (lum / a - 1) * s.neutral);
      return Uint8Array.from({ length: 256 }, (_, i) => {
        const v = toLin[i] * gain;
        return Math.round(toSrgb(v > 0.7 ? 0.7 + 0.25 * (1 - Math.exp(-(v - 0.7) / 0.25)) : v)); // soft shoulder, no clipped whites
      });
    });
    for (let i = 0; i < base.length; i++) base[i] = lut[i % 3][base[i]];
    const save = async (kind, data, px, quality) => {
      const file = path.join(OUT, 'textures', `${id}_${kind}.webp`);
      await sharp(data, { raw: { width: px, height: px, channels: 3 } }).webp({ quality, smartSubsample: true }).toFile(file);
      return size(file);
    };
    console.log(id, avg.map((v) => v.toFixed(3)).join(' '), await save('albedo', base, s.px, 80), await save('normal', normal, s.px, 84), await save('orm', orm, 1024, 80));
  }));
}

// --- Sky -----------------------------------------------------------------------------------------------------------------
const encodeHdr = (rgb, w, h) => {
  const out = [Buffer.from(`#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${h} +X ${w}\n`)];
  const line = [0, 1, 2, 3].map(() => new Uint8Array(w));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      const m = Math.max(rgb[i], rgb[i + 1], rgb[i + 2]);
      const e = m > 1e-32 ? Math.ceil(Math.log2(m) + 1e-9) : -128;
      const f = m > 1e-32 ? 256 / 2 ** e : 0;
      for (let c = 0; c < 3; c++) line[c][x] = Math.min(255, rgb[i + c] * f);
      line[3][x] = m > 1e-32 ? e + 128 : 0;
    }
    const bytes = [2, 2, w >> 8, w & 255];
    for (const ch of line) {
      let x = 0;
      while (x < w) {
        let run = 1;
        while (x + run < w && run < 127 && ch[x + run] === ch[x]) run++;
        if (run > 2) {
          bytes.push(128 + run, ch[x]);
          x += run;
          continue;
        }
        let n = 1;
        while (x + n < w && n < 128 && !(ch[x + n] === ch[x + n + 1] && ch[x + n] === ch[x + n + 2])) n++;
        bytes.push(n, ...ch.subarray(x, x + n));
        x += n;
      }
    }
    out.push(Buffer.from(bytes));
  }
  return Buffer.concat(out);
};
if (want('sky')) {
  const three = path.dirname(req.resolve('three'));
  const { HDRLoader } = await import(pathToFileURL(path.join(three, '../examples/jsm/loaders/HDRLoader.js')).href);
  const { FloatType } = await import(pathToFileURL(path.join(three, 'three.module.js')).href);
  const file = fs.readFileSync(path.join(RAW, 'kloofendal_48d_partly_cloudy_puresky/kloofendal_48d_partly_cloudy_puresky.hdr'));
  const { data, width: w, height: h } = new HDRLoader().setDataType(FloatType).parse(file.buffer.slice(file.byteOffset, file.byteOffset + file.length));
  const lum = (i) => data[i] * 0.2126 + data[i + 1] * 0.7152 + data[i + 2] * 0.0722;
  let best = 0;
  for (let i = 0; i < data.length; i += 4) if (lum(i) > lum(best)) best = i;
  const px = (best / 4) % w;
  const py = Math.floor(best / 4 / w);
  // Same mapping three.js uses: u = atan2(z, x) / 2pi + 0.5. Sun direction copied from src/shared/map/saltworks.ts.
  const sun = [-0.52, 0.74, 0.42];
  const target = (Math.atan2(sun[2], sun[0]) / (2 * Math.PI) + 0.5) * w;
  console.log(`sun at elevation ${(90 - (py / h) * 180).toFixed(1)} deg, peak ${lum(best).toFixed(0)}, shifting ${Math.round(target - px)} px`);
  // The sun itself is a separate light with real shadows, so clamp it here or it would light the scene twice.
  const CLAMP = 14;
  let mean = 0;
  let weight = 0;
  for (let y = 0; y < h / 2; y++) {
    const c = Math.cos((0.5 - (y + 0.5) / h) * Math.PI);
    for (let x = 0; x < w; x++) {
      mean += Math.min(CLAMP, lum((y * w + x) * 4)) * c;
      weight += c;
    }
  }
  mean /= weight;
  const gain = 0.62 / mean;
  const rgb = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const from = (y * w + ((x - Math.round(target - px) + 2 * w) % w)) * 4;
      const cap = Math.min(1, CLAMP / Math.max(1e-6, lum(from) * gain));
      // Below the horizon only matters as bounce light: use warm ground instead of mirrored sky.
      const t = Math.min(1, Math.max(0, (y / h - 0.505) / 0.06));
      const ground = [0.4, 0.34, 0.26];
      for (let c = 0; c < 3; c++) rgb[(y * w + x) * 3 + c] = data[from + c] * gain * cap * (1 - t) + ground[c] * t;
    }
  }
  const out = path.join(OUT, 'sky/day.hdr');
  fs.writeFileSync(out, encodeHdr(rgb, w, h));
  console.log(`sky: mean ${mean.toFixed(3)}, gain ${gain.toFixed(2)}, ${size(out)}`);
}

// --- Props and small weapons -----------------------------------------------------------------------------------------------
if (want('props')) {
  const { NodeIO } = await load('@gltf-transform/core');
  const { ALL_EXTENSIONS } = await load('@gltf-transform/extensions');
  const { dedup, flatten, join, meshopt, prune, simplify, textureCompress, unpartition, weld } = await load('@gltf-transform/functions');
  const { MeshoptEncoder, MeshoptSimplifier } = await load('meshoptimizer');
  await Promise.all([MeshoptEncoder.ready, MeshoptSimplifier.ready]);
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.encoder': MeshoptEncoder });
  const ph = (n) => `${n}/${n}.gltf`;
  const MODELS = [
    { out: 'barrel', src: ph('Barrel_01'), px: 1024 },
    { out: 'car', src: ph('covered_car'), px: 1024 },
    { out: 'barrier', src: ph('concrete_road_barrier_02'), px: 1024, ratio: 0.12 },
    { out: 'wall_lamp', src: ph('industrial_wall_lamp'), px: 512, ratio: 0.5 },
    { out: 'shutter', src: ph('rollershutter_door'), px: 1024, keep: 'rollershutter_door' },
    { out: 'utility_box', src: ph('utility_box_01'), px: 1024, ratio: 0.5 },
    { out: 'machete', src: ph('machete'), px: 1024 },
    { out: 'mk2', src: 'mk2/x/mk2_grenade.glb', px: 1024 },
  ];
  await Promise.all(MODELS.map(async (m) => {
    const doc = await io.read(path.join(RAW, m.src));
    if (m.keep) for (const n of doc.getRoot().listNodes()) if (n.getName() !== m.keep) n.dispose();
    for (const p of doc.getRoot().listMeshes().flatMap((x) => x.listPrimitives())) for (const s of p.listSemantics()) if (/TANGENT|COLOR|TEXCOORD_[1-9]/.test(s)) p.setAttribute(s, null);
    await doc.transform(
      dedup(), flatten(), join({ keepNamed: false }), weld(),
      ...(m.ratio ? [simplify({ simplifier: MeshoptSimplifier, ratio: m.ratio, error: 0.004 })] : []),
      textureCompress({ encoder: sharp, targetFormat: 'webp', resize: [m.px, m.px], quality: 84 }),
      prune(), unpartition(), meshopt({ encoder: MeshoptEncoder, level: 'medium' }),
    );
    const file = path.join(OUT, 'models', `${m.out}.glb`);
    await io.write(file, doc);
    const tris = doc.getRoot().listMeshes().flatMap((x) => x.listPrimitives()).reduce((s, p) => s + p.getIndices().getCount() / 3, 0);
    console.log(`${m.out}: ${tris} tris, ${size(file)}`);
  }));
}

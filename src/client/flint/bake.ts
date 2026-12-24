import { DataUtils, HalfFloatType, Mesh, PerspectiveCamera, Scene, type BufferAttribute, type BufferGeometry, type DataTexture, type MeshStandardNodeMaterial, type Object3D } from 'three/webgpu';
import { WeaponId } from '../../shared/config/weapons';
import { pointInBlock, type MapDef } from '../../shared/map/schema';
import { cross, dot, mad, norm, sub, v3, type Vec3 } from '../../shared/math';
import type { PhysicsWorld } from '../../shared/sim/physics';
import { Team } from '../../shared/types';
import { CharacterView } from '../characters/CharacterView';
import type { FullWorld } from '../render/FullWorld';
import { LightBaker, SUN } from '../render/LightBaker';
import { layOutMap, weathering } from '../render/MapMesh';
import { MATERIAL_IDS } from '../render/MaterialLibrary';
import { buildSkyline } from '../render/Skyline';
import { Viewmodel } from '../viewmodel/Viewmodel';
import { createWeaponModel } from '../viewmodel/WeaponModels';
import { pixels } from './Flint';
import { shapeKey } from './FlintWorld';
import { FACE, flintStamp, pack, PROP, writeMap, writeThin } from './FlintMap';
import { simplify } from './simplify';

// Makes the files in public/assets/flint/. Only used in development, from the console hook in main.ts.

/** Light dots per metre. */
const DENSITY = 4;
const SKY_SIZE = 512;
const PROP_SIZE = 128;
/** Stretches faces by a hair, so that neighbours which do not share corners leave no pinholes. */
const OVERLAP = 0.002;

const linear = (x: number): number => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
/** The main renderer's whole film curve, including how it mixes strong colours. */
const film = (c: number[]): number[] => {
  const [r, g, b] = c.map((x) => (x * 0.82) / 0.6);
  const curve = (v: number): number => (v * (v + 0.0245786) - 0.000090537) / (v * (0.983729 * v + 0.432951) + 0.238081);
  const a = [0.59719 * r + 0.35458 * g + 0.04823 * b, 0.076 * r + 0.90834 * g + 0.01566 * b, 0.0284 * r + 0.13383 * g + 0.83777 * b].map(curve);
  return [1.60475 * a[0] - 0.53108 * a[1] - 0.07367 * a[2], -0.10208 * a[0] + 1.10813 * a[1] - 0.00605 * a[2], -0.00327 * a[0] - 0.07276 * a[1] + 1.07602 * a[2]].map((x) => {
    const y = Math.min(1, Math.max(0, x));
    return y <= 0.0031308 ? y * 12.92 : 1.055 * y ** (1 / 2.4) - 0.055;
  });
};

/** Light from the open sky on a surface facing each way: +X, -X, up, down, +Z, -Z. */
const skyCube = (hdr: DataTexture): number[][] => {
  const { data, width, height } = hdr.image as unknown as { data: Uint16Array | Float32Array; width: number; height: number };
  const at = (i: number): number => (hdr.type === HalfFloatType ? DataUtils.fromHalfFloat(data[i]) : data[i]);
  const sum = [v3(1, 0, 0), v3(-1, 0, 0), v3(0, 1, 0), v3(0, -1, 0), v3(0, 0, 1), v3(0, 0, -1)].map((n) => ({ n, c: [0, 0, 0] }));
  for (let y = 0; y < height; y += 2) for (let x = 0; x < width; x += 2) {
    const v = hdr.flipY ? 1 - (y + 0.5) / height : (y + 0.5) / height;
    const lat = (0.5 - v) * Math.PI * (hdr.flipY ? -1 : 1);
    const lon = ((x + 0.5) / width - 0.5) * 2 * Math.PI;
    const d = v3(Math.cos(lat) * Math.cos(lon), Math.sin(lat), Math.cos(lat) * Math.sin(lon));
    const area = Math.cos(lat) * (Math.PI / height) * ((2 * Math.PI) / width) * 4;
    for (const s of sum) {
      const k = Math.max(0, dot(s.n, d)) * area;
      if (k > 0) for (let i = 0; i < 3; i++) s.c[i] += at((y * width + x) * 4 + i) * k;
    }
  }
  return sum.map((s) => s.c.map((x) => (x / Math.PI) * 0.85));
};

/** The mean colour of a picture, as light rather than as stored. */
const mean = (d: ImageData): number[] => {
  const c = [0, 0, 0];
  for (let i = 0; i < d.data.length; i++) if (i % 4 < 3) c[i % 4] += linear(d.data[i] / 255);
  return c.map((x) => x / (d.data.length / 4));
};
const stored = (x: number): number => (x <= 0.0031308 ? x * 12.92 : 1.055 * x ** (1 / 2.4) - 0.055);
const blob = (c: HTMLCanvasElement, quality: number): Promise<Uint8Array<ArrayBuffer>> =>
  new Promise((done, fail) => c.toBlob((b) => (b ? void b.arrayBuffer().then((a) => done(new Uint8Array(a))) : fail(new Error('no picture'))), 'image/webp', quality));

/** Works out everything Flint needs to draw one map. */
export const bakeMap = async (id: string, map: MapDef, phys: PhysicsWorld, world: FullWorld): Promise<Record<string, Uint8Array<ArrayBuffer>>> => {
  const { assets, mats } = world;
  const baker = new LightBaker(phys, map);
  const { mb, batch } = await layOutMap(map, (m) => mats.tileSize(m), assets, baker, true);
  const cube = skyCube(world.sky);
  console.info('[flint] sky light', JSON.stringify(cube.map((c) => c.map((x) => Number(x.toFixed(3))))));
  const sky = (n: Vec3): number[] => [0, 1, 2].map((k) => n.x * n.x * cube[n.x > 0 ? 0 : 1][k] + n.y * n.y * cube[n.y > 0 ? 2 : 3][k] + n.z * n.z * cube[n.z > 0 ? 4 : 5][k]);
  const solid = map.blocks.filter((b) => b.solid);
  const up = norm(cross(map.sunDir, v3(0, 1, 0)));
  const side = cross(map.sunDir, up);
  /** Part of the sun that reaches a point, softened by its size in the sky. */
  const sunlit = (p: Vec3, n: Vec3): number => {
    const facing = dot(n, map.sunDir);
    if (facing <= 0) return 0;
    let o = mad(p, n, 0.03);
    // Models sit inside their collision boxes: start from where the ray leaves them.
    for (let i = 0; i < 40 && solid.some((b) => b.prop && pointInBlock(b, o, 0.01)); i++) o = mad(o, map.sunDir, 0.08);
    let open = 0;
    for (const [a, b] of [[1, 1], [-1, 1], [1, -1], [-1, -1]]) if (!phys.blocked(o, norm(mad(mad(map.sunDir, up, a * 0.006), side, b * 0.006)), 70)) open++;
    return (open / 4) * facing;
  };

  // --- Flat faces and their light picture
  const names = [...mb.buckets.keys()].sort((a, b) => MATERIAL_IDS.indexOf(a) - MATERIAL_IDS.indexOf(b));
  interface Item { w: number; h: number; x: number; y: number; data: Float32Array; face: number[] }
  const items: Item[] = [];
  const lit = new Float32Array(4);
  let slice = performance.now();
  for (const [s, name] of names.entries()) {
    const k = mb.buckets.get(name);
    if (!k) continue;
    const albedo = await assets.texture(assets.manifest.textures?.[name]?.albedo?.replace(/^textures\//, 'textures/small/'), true);
    const base = albedo ? mean(pixels(albedo.image as CanvasImageSource, 64, 64)) : [linear(150 / 255), linear(150 / 255), linear(150 / 255)];
    for (let q = 0; q < k.pos.length / 12; q++) {
      const V = (a: number[], c: number): Vec3 => v3(a[(q * 4 + c) * 3], a[(q * 4 + c) * 3 + 1], a[(q * 4 + c) * 3 + 2]);
      const [P, L, N, T] = [k.pos, k.lit, k.nrm, k.col].map((a) => [0, 1, 2, 3].map((c) => V(a, c)));
      const long = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
      const [lu, lv] = [Math.max(long(P[0], P[1]), long(P[3], P[2])), Math.max(long(P[0], P[3]), long(P[1], P[2]))];
      if (lu < 0.004 || lv < 0.004) continue;
      // Detail with one shared light needs no dots of its own.
      const probed = k.lit.slice(q * 12, q * 12 + 12).every((x, i) => x === k.lit[q * 12 + (i % 3)]);
      const density = Math.max(lu, lv) > 60 ? 1 : DENSITY;
      const w = probed ? 2 : Math.max(2, Math.ceil(lu * density) + 1);
      const h = probed ? 2 : Math.max(2, Math.ceil(lv * density) + 1);
      const data = new Float32Array(w * h * 3).fill(-1);
      const mix = (a: Vec3[], u: number, v: number): Vec3 => {
        const c = [(1 - u) * (1 - v), u * (1 - v), u * v, (1 - u) * v];
        return v3(a.reduce((t, p, i) => t + p.x * c[i], 0), a.reduce((t, p, i) => t + p.y * c[i], 0), a.reduce((t, p, i) => t + p.z * c[i], 0));
      };
      let known: Float32Array | null = null;
      for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
        const [u, v] = [i / (w - 1), j / (h - 1)];
        const n = norm(mix(N, u, v));
        // A little inside the face, or corners would look into whatever stands next to them.
        const inset = (x: number, len: number): number => Math.min(0.5, 0.03 / len) * (1 - 2 * x) + x;
        const o = mix(L, inset(u, lu), inset(v, lv));
        if (!(probed && known)) {
          if (!baker.sample(o, n, lit, 0)) continue;
          known = lit;
        }
        const sun = sunlit(o, n);
        const amb = sky(n);
        const tint = mix(T, u, v);
        const dirt = weathering(name, mix(P, u, v), n);
        const t = [tint.x * dirt[0], tint.y * dirt[1], tint.z * dirt[2]];
        const seen = film([0, 1, 2].map((c) => base[c] * t[c] * (amb[c] * known![3] + known![c] + (SUN.color[c] * SUN.intensity * sun) / Math.PI)));
        for (let c = 0; c < 3; c++) data[(j * w + i) * 3 + c] = (seen[c] / Math.max(0.02, stored(base[c]))) * 128;
      }
      if (performance.now() - slice > 200) {
        await new Promise((r) => setTimeout(r));
        slice = performance.now();
      }
      // Dots inside something else take after the nearest ones that are not.
      if (data.every((x) => x < 0)) continue;
      for (let left = true; left; ) {
        left = false;
        const old = data.slice();
        for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
          if (old[(j * w + i) * 3] >= 0) continue;
          const near = [[-1, 0], [1, 0], [0, -1], [0, 1]].map(([a, b]) => [i + a, j + b]).filter(([a, b]) => a >= 0 && b >= 0 && a < w && b < h && old[(b * w + a) * 3] >= 0);
          if (!near.length) left = true;
          else for (let c = 0; c < 3; c++) data[(j * w + i) * 3 + c] = near.reduce((t, [a, b]) => t + old[(b * w + a) * 3 + c], 0) / near.length;
        }
      }
      const grown = P.map((p, c) => {
        let o = p;
        for (const other of [P[c ^ 1], P[3 - c]]) {
          const d = sub(p, other);
          if (Math.hypot(d.x, d.y, d.z) > 0.01) o = mad(o, norm(d), OVERLAP);
        }
        return o;
      });
      const uv = [0, 1, 2, 3].flatMap((c) => [k.uv[(q * 4 + c) * 2], k.uv[(q * 4 + c) * 2 + 1]]);
      items.push({ w, h, x: 0, y: 0, data, face: [...grown.flatMap((p) => [p.x, p.y, p.z]), ...uv, 0, 0, w - 1, 0, w - 1, h - 1, 0, h - 1, s] });
    }
  }
  // Neighbours together, so whole groups can be skipped at once: by 6 m squares, and by surface within them.
  const cell = (i: Item): number => Math.floor((i.face[0] + i.face[6] + 200) / 12) * 100 + Math.floor((i.face[2] + i.face[8] + 200) / 12);
  items.sort((a, b) => cell(a) - cell(b));
  // Shelf packing, tallest first. One spare dot around each patch keeps neighbours from bleeding in.
  const lightWidth = 1024;
  let [x, y, row] = [0, 0, 0];
  for (const i of [...items].sort((a, b) => b.h - a.h)) {
    if (x + i.w + 1 > lightWidth) [x, y, row] = [0, y + row, 0];
    [i.x, i.y] = [x, y];
    x += i.w + 1;
    row = Math.max(row, i.h + 1);
  }
  const light = new Uint8Array(lightWidth * (y + row) * 3);
  const faces = new Float32Array(items.length * FACE);
  items.forEach((i, n) => {
    for (let c = 0; c < 4; c++) {
      i.face[20 + c * 2] += i.x;
      i.face[21 + c * 2] += i.y;
    }
    faces.set(i.face, n * FACE);
    for (let j = 0; j <= i.h; j++) for (let k = 0; k <= i.w; k++) for (let c = 0; c < 3; c++)
      light[((i.y + j) * lightWidth + i.x + k) * 3 + c] = Math.min(255, Math.round(i.data[(Math.min(j, i.h - 1) * i.w + Math.min(k, i.w - 1)) * 3 + c]));
  });

  // --- Models standing in the level
  const pictures: ImageData[] = [];
  const props: Array<{ picture: number; verts: Float32Array; index: Uint16Array }> = [];
  for (const [mat, list] of batch.parts) {
    const m = mat as MeshStandardNodeMaterial;
    const glass = m.transparent;
    const c = m.color;
    const d = m.map ? pixels(m.map.image as CanvasImageSource, PROP_SIZE, PROP_SIZE) : new ImageData(new Uint8ClampedArray(PROP_SIZE * PROP_SIZE * 4).fill(255), PROP_SIZE, PROP_SIZE);
    const paint = glass ? film([0.62, 0.5, 0.32]) : [c.r, c.g, c.b].map(stored);
    for (let i = 0; i < d.data.length; i++) d.data[i] = i % 4 === 3 ? 255 : glass ? paint[i % 4] * 255 : d.data[i] * paint[i % 4];
    const base = mean(d);
    const picture = pictures.push(d) - 1;
    for (const g of list) {
      const [pos, nrm, uv, baked] = ['position', 'normal', 'uv', 'bakedLight'].map((a) => g.getAttribute(a) as BufferAttribute);
      const all = g.index?.array ?? [];
      const thin = simplify(pos.array, uv.array, 2, all, Math.max(24, Math.min(700, (all.length / 3) * 0.16)), 0.012);
      const place = new Map<number, number>();
      const verts: number[] = [];
      const index = Uint16Array.from(thin, (i) => {
        const have = place.get(i);
        if (have !== undefined) return have;
        const [p, n] = [v3(pos.getX(i), pos.getY(i), pos.getZ(i)), norm(v3(nrm.getX(i), nrm.getY(i), nrm.getZ(i)))];
        const [sun, amb] = [sunlit(p, n), sky(n)];
        const seen = film([0, 1, 2].map((k) => base[k] * (amb[k] * baked.getComponent(i, 3) + baked.getComponent(i, k) + (SUN.color[k] * SUN.intensity * sun) / Math.PI)));
        verts.push(p.x, p.y, p.z, uv.getX(i), uv.getY(i), ...[0, 1, 2].map((k) => (glass ? 128 : Math.min(400, (seen[k] / Math.max(0.02, stored(base[k]))) * 128))));
        place.set(i, place.size);
        return place.size - 1;
      });
      if (verts.length / PROP > 65535) throw new Error('A model is too large');
      props.push({ picture, verts: new Float32Array(verts), index });
    }
    await new Promise((r) => setTimeout(r));
  }
  const sheet = document.createElement('canvas');
  sheet.width = PROP_SIZE * pictures.length;
  sheet.height = PROP_SIZE;
  pictures.forEach((d, i) => sheet.getContext('2d')?.putImageData(d, i * PROP_SIZE, 0));

  // --- The sky with the town around the map, as five pictures
  const { display } = world;
  const { renderer } = display;
  const scene = new Scene();
  scene.backgroundNode = display.scene.backgroundNode;
  scene.background = display.scene.background;
  scene.environment = display.scene.environment;
  scene.environmentIntensity = display.scene.environmentIntensity;
  scene.fog = display.scene.fog;
  const town = buildSkyline(map, false);
  const sun = display.scene.children.find((o) => (o as { isDirectionalLight?: boolean }).isDirectionalLight)?.clone();
  scene.add(town, ...(sun ? [sun] : []));
  const cam = new PerspectiveCamera(90, 1, 0.5, 300);
  const strip = document.createElement('canvas');
  strip.width = SKY_SIZE * 5;
  strip.height = SKY_SIZE;
  renderer.setPixelRatio(1);
  renderer.setSize(SKY_SIZE, SKY_SIZE, false);
  for (const [i, d] of [v3(1, 0, 0), v3(-1, 0, 0), v3(0, 0, 1), v3(0, 0, -1), v3(0, 1, 0)].entries()) {
    cam.position.set(0, 3, 0);
    cam.up.set(0, i === 4 ? 0 : 1, i === 4 ? 1 : 0);
    cam.lookAt(d.x, 3 + d.y, d.z);
    // The first try only readies the shaders.
    for (let k = 0; k < 3; k++) {
      renderer.render(scene, cam);
      strip.getContext('2d')?.drawImage(renderer.domElement, i * SKY_SIZE, 0);
      await new Promise((r) => requestAnimationFrame(r));
    }
  }
  town.geometry.dispose();
  display.resize();
  console.info('[flint]', id, items.length, 'faces', y + row, 'rows of light', props.length, 'props', props.reduce((s, p) => s + p.index.length / 3, 0), 'triangles');
  return { [`${id}.bin`]: await pack(writeMap({ surfaces: names, faces, lightWidth, light, props }, flintStamp(map))), [`${id}_sky.webp`]: await blob(strip, 0.86), [`${id}_props.webp`]: await blob(sheet, 0.9) };
};

const ALL = [WeaponId.Rifle, WeaponId.Smg, WeaponId.Pistol, WeaponId.Knife, WeaponId.HE, WeaponId.Flash, WeaponId.Smoke, WeaponId.Bomb];

/** Thins every model that moves: soldiers, faces, hands and weapons. */
export const bakeModels = async (world: FullWorld): Promise<Uint8Array<ArrayBuffer>> => {
  const { assets } = world;
  const scene = new Scene();
  const camera = new PerspectiveCamera(74, 1.7, 0.03, 260);
  scene.add(camera);
  const out = new Map<number, Uint32Array>();
  const note: string[] = [];
  const add = (root: Object3D, limit: number, detail: number): void => root.traverse((o) => {
    if (!(o instanceof Mesh)) return;
    const g = o.geometry as BufferGeometry;
    const key = shapeKey(g);
    if (out.has(key)) return;
    const pos = g.getAttribute('position');
    const index = g.index?.array ?? Uint32Array.from({ length: pos.count }, (_, i) => i);
    const tris = index.length / 3;
    if (tris < 60) return;
    g.computeBoundingSphere();
    // A SkinnedMesh's rest shape may be in other units, so error is measured against its own size.
    const size = g.boundingSphere?.radius ?? 1;
    const p = Float32Array.from({ length: pos.count * 3 }, (_, i) => pos.getComponent(Math.floor(i / 3), i % 3));
    const map = (o.material as { map?: unknown }).map ?? o.material.userData.picture;
    const look = map ? g.getAttribute('uv') : g.getAttribute('color');
    const t = look ? Float32Array.from({ length: look.count * look.itemSize }, (_, i) => look.getComponent(Math.floor(i / look.itemSize), i % look.itemSize)) : null;
    const thin = simplify(p.map((x) => x / size), t, look?.itemSize ?? 0, index, Math.max(40, Math.min(limit, tris * 0.5)), g.index ? detail : detail * 4);
    out.set(key, Uint32Array.from(thin));
    note.push(`${o.name || o.type} ${tris} > ${thin.length / 3}`);
  });
  for (const team of [Team.T, Team.CT]) {
    // Every face a player can get.
    for (let seed = 0; seed < 12; seed++) {
      const c = new CharacterView(scene, team, assets, seed);
      add(c.root, 1100, 0.03);
      c.dispose();
      await new Promise((r) => setTimeout(r));
    }
    const v = new Viewmodel(camera, assets, team);
    for (const weapon of ALL) {
      // Models arrive when a weapon is first drawn, and only then join the scene.
      for (let k = 0; k < 40; k++) v.update(0.05, { weapon, move: 0, grounded: true, duck: 0, ads: 0, yaw: 0, pitch: 0, reload: -1, primed: false, visible: true });
      await new Promise((r) => setTimeout(r, 30));
      add(camera, 520, 0.022);
    }
    camera.clear();
  }
  for (const id of ALL) for (const near of [false, true]) add(createWeaponModel(id, near).root, near ? 650 : 260, 0.02);
  console.info('[flint] models', note.join(', '));
  return pack(writeThin(out));
};

import {
  InstancedMesh, Matrix4, Mesh, PerspectiveCamera, PointLight, Scene, SkinnedMesh, Sphere, Vector3, type BufferAttribute, type BufferGeometry, type InstancedBufferGeometry, type Material, type Object3D, type Texture,
} from 'three/webgpu';
import type { MapDef } from '../../shared/map/schema';
import { v3, type Vec3 } from '../../shared/math';
import type { PhysicsWorld } from '../../shared/sim/physics';
import type { AssetLoader } from '../assets/AssetLoader';
import type { Display, DisplayStats, Scenery, World } from '../render/Display';
import { SUN } from '../render/LightBaker';
import { viewAmbient } from '../viewmodel/WeaponModels';
import { Flint, pixels, shown } from './Flint';
import { FACE, flintStamp, PROP, readMap, readThin, unpack } from './FlintMap';

const BASE = 'assets/flint/';
/** Side of the pictures on walls and on models. Small ones stay in the processor's cache, which is most of the speed. */
const WALL_SIZE = 256;
export const MODEL_SIZE = 256;
/** Skylight from above and below, as the main renderer's sky gives it. */
const SKY = { up: [0.62, 0.68, 0.76], down: [0.3, 0.27, 0.23] };
/** Heights the picture is drawn at. The page stretches it to fill the window. */
const HEIGHTS = [216, 252, 288, 324, 360, 432, 504, 576, 648, 720, 864, 1080];

/** Names a geometry by its size and a sample of its corners, so the thinned version made for it can be found again. */
export const shapeKey = (g: BufferGeometry): number => {
  const pos = g.getAttribute('position');
  let h = 0x811c9dc5;
  const add = (v: number): void => void (h = Math.imul(h ^ (v & 0xffff), 0x01000193) >>> 0);
  add(pos.count);
  add(g.index?.count ?? 0);
  const step = Math.max(1, Math.floor(pos.count / 40));
  for (let i = 0; i < pos.count; i += step) for (let k = 0; k < 3; k++) add(Math.round(pos.getComponent(i, k) * 1000));
  return h;
};

interface Model {
  verts: number;
  count: number;
  index: number;
  indices: number;
  skin: number;
  coloured: boolean;
}
interface Look {
  texture: number;
  tint: [number, number, number];
  /** Two-sided. */
  flags: number;
  textured: boolean;
}
/** Light around one moving thing, looked up now and then and eased in between. */
interface Around {
  sky: number;
  sun: number;
  floor: number | null;
  next: number;
}

/** Shows the game through Flint. Three.js only keeps the scene's structure and animation here: it never draws. */
class FlintDisplay implements Display {
  readonly scene = new Scene();
  readonly camera = new PerspectiveCamera(74, 1, 0.03, 260);
  readonly flashLight = new PointLight(0xffb871, 0, 9, 1.7);
  readonly backend = 'Flint (no graphics card needed)';
  private readonly ctx: CanvasRenderingContext2D;
  private size = 4;
  private width = 640;
  private height = 360;
  private busy = 0;
  private slow = 0;
  private calm = 0;
  private frameNo = 0;
  private phys: PhysicsWorld | null = null;
  private sunDir: Vec3 = v3(0, 1, 0);
  /** Models that belong to the level, already lit. */
  standing: Array<{ verts: number; count: number; index: number; indices: number; texture: number; centre: Vector3; r: number }> = [];

  /** Everything below points into the renderer's memory and is forgotten when a new map is loaded. */
  private models = new WeakMap<BufferGeometry, Model>();
  private looks = new WeakMap<Material, Look>();
  private pictures = new Map<Texture, number>();
  /** Shrunk pictures, by the image they came from: several textures may share one. */
  private readonly kept = new WeakMap<object, ImageData>();
  private around = new WeakMap<Object3D, Around>();
  private scratch = 0;
  private shade = 0;
  private shapes = false;
  private readonly base: number;

  constructor(private readonly canvas: HTMLCanvasElement, readonly flint: Flint, private readonly thin: Map<number, Uint32Array>) {
    const ctx = canvas.getContext('2d', { alpha: false, desynchronized: false });
    if (!ctx) throw new Error('This browser cannot draw pictures.');
    this.ctx = ctx;
    this.camera.rotation.order = 'YXZ';
    this.scene.add(this.camera, this.flashLight);
    this.base = flint.core.mark();
    this.reset();
    window.addEventListener('resize', () => this.resize());
    this.resize();
  }

  /** Forgets the last map and every model, and starts filling memory again from the beginning. */
  reset(): void {
    const { core } = this.flint;
    core.rewind_to(this.base);
    core.textures(1);
    this.models = new WeakMap();
    this.looks = new WeakMap();
    this.pictures = new Map();
    this.scratch = core.alloc(420 * 40);
    this.shapes = false;
    const n = 32;
    const spot = new ImageData(n, n);
    for (let i = 0; i < n * n; i++) spot.data[i * 4 + 3] = 150 * Math.max(0, 1 - Math.hypot((i % n) - 15.5, Math.floor(i / n) - 15.5) / 15.5) ** 1.3;
    this.shade = this.flint.texture(spot);
  }
  enter(phys: PhysicsWorld, map: MapDef): void {
    this.phys = phys;
    this.sunDir = map.sunDir;
    this.around = new WeakMap();
  }

  setQuality(): void {}
  resize(): void {
    const w = Math.max(1, window.innerWidth);
    const h = Math.max(1, window.innerHeight);
    this.height = Math.min(HEIGHTS[this.size], Math.max(HEIGHTS[0], h));
    this.width = Math.min(1920, Math.max(64, Math.round((this.height * w) / h / 8) * 8));
    this.canvas.width = this.width;
    this.canvas.height = this.height;
    this.flint.core.resize(this.width, this.height);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  /** Raises or lowers the number of pixels to keep the picture smooth. */
  adapt(frameMs: number): void {
    if (document.hidden || frameMs > 400) return;
    this.slow = this.slow * 0.95 + (frameMs > 19 || this.busy > 13 ? 0.05 : 0);
    // Room for the next size up is judged from the work itself, since the screen caps the frame rate.
    const next = this.size + 1 < HEIGHTS.length ? (HEIGHTS[this.size + 1] / HEIGHTS[this.size]) ** 2 : 9;
    this.calm = this.busy * next < 10 && frameMs < 18 ? this.calm + 1 : 0;
    if (this.slow > 0.6 && this.size > 0) this.step(-1);
    else if (this.calm > 90 && HEIGHTS[this.size] < window.innerHeight) this.step(1);
  }
  private step(by: number): void {
    this.size += by;
    this.slow = 0;
    this.calm = by < 0 ? -600 : 0;
    this.resize();
  }
  stats(): DisplayStats {
    const [faces, tris] = this.flint.u32(this.flint.core.counters(), 3);
    return { draws: faces, tris: faces * 2 + tris, note: `${this.width} x ${this.height}   ${this.busy.toFixed(1)} ms drawing   ${(this.flint.core.memory.buffer.byteLength / 1048576).toFixed(0)} MB` };
  }
  loop(frame: () => void): void {
    const go = (): void => {
      requestAnimationFrame(go);
      frame();
    };
    requestAnimationFrame(go);
  }

  // --- Getting models and pictures into the renderer's memory ---------------------------------------------------------------
  private picture(t: Texture): number {
    const known = this.pictures.get(t);
    if (known !== undefined) return known;
    let data = this.kept.get(t.image as object);
    if (!data) {
      const image = t.image as { width: number; height: number; data?: ArrayLike<number> } & CanvasImageSource;
      if (!image?.width) return this.flint.white;
      if (image.data) {
        const c = document.createElement('canvas');
        c.width = image.width;
        c.height = image.height;
        // The fourth channel can hold something other than transparency here.
        c.getContext('2d')?.putImageData(new ImageData(Uint8ClampedArray.from(image.data, (v, i) => (i % 4 === 3 ? 255 : v)), image.width, image.height), 0, 0);
        data = pixels(c, MODEL_SIZE, MODEL_SIZE, t.flipY);
      } else {
        const small = Math.min(MODEL_SIZE, 2 ** Math.round(Math.log2(image.width)));
        data = pixels(image, small, small, t.flipY);
        // The full-size picture is not needed again, and takes far more memory than the small one.
        if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) image.close();
      }
      this.kept.set(image, data);
    }
    const id = this.flint.texture(data);
    this.pictures.set(t, id);
    return id;
  }

  private look(m: Material): Look {
    let l = this.looks.get(m);
    if (l) return l;
    const s = m as Material & { map?: Texture | null; color?: { r: number; g: number; b: number }; vertexColors: boolean };
    const map = (m.userData.picture as Texture | undefined) ?? s.map ?? null;
    const c = s.color ?? { r: 1, g: 1, b: 1 };
    const t = (m.userData.tint as [number, number, number] | undefined) ?? [1, 1, 1];
    l = { texture: map ? this.picture(map) : this.flint.white, tint: [c.r * t[0], c.g * t[1], c.b * t[2]], flags: m.side === 2 ? 1 : 0, textured: map !== null };
    this.looks.set(m, l);
    return l;
  }

  private model(g: BufferGeometry, look: Look): Model {
    let m = this.models.get(g);
    if (m) return m;
    const { core } = this.flint;
    const pos = g.getAttribute('position');
    const index = this.thin.get(shapeKey(g)) ?? g.index?.array ?? Uint32Array.from({ length: pos.count }, (_, i) => i);
    // Keep only the corners still in use.
    const place = new Map<number, number>();
    const order: number[] = [];
    const small = Uint16Array.from(index, (i) => {
      let k = place.get(i);
      if (k === undefined) {
        place.set(i, (k = order.length));
        order.push(i);
      }
      return k;
    });
    const [nrm, uv, col, bone, weight] = ['normal', 'uv', 'color', 'skinIndex', 'skinWeight'].map((n) => g.getAttribute(n) as BufferAttribute | undefined);
    const size = look.textured ? this.sizeOf(look.texture) : [8, 8];
    const verts = core.alloc(order.length * 48);
    const idx = core.alloc(small.length * 2);
    const skin = bone && weight ? core.alloc(order.length * 20) : 0;
    const v = this.flint.f32(verts, order.length * 12);
    order.forEach((i, k) => {
      const at = k * 12;
      for (let c = 0; c < 3; c++) {
        v[at + c] = pos.getComponent(i, c);
        v[at + 3 + c] = nrm ? nrm.getComponent(i, c) : c === 1 ? 1 : 0;
        v[at + 8 + c] = look.tint[c] * (col ? col.getComponent(i, c) : 1);
      }
      v[at + 6] = (uv?.getX(i) ?? 0) * size[0];
      v[at + 7] = (uv?.getY(i) ?? 0) * size[1];
    });
    this.flint.u16(idx, small.length).set(small);
    if (skin && bone && weight) {
      const b = this.flint.u8(skin, order.length * 20);
      const w = this.flint.f32(skin, order.length * 5);
      order.forEach((i, k) => {
        // Heaviest first: drawing stops at the first empty one.
        const list = [0, 1, 2, 3].map((c) => [bone.getComponent(i, c), weight.getComponent(i, c)]).sort((p, q) => q[1] - p[1]);
        const sum = list.reduce((s, p) => s + p[1], 0) || 1;
        list.forEach(([j, x], c) => {
          b[k * 20 + c] = j;
          w[k * 5 + 1 + c] = x / sum;
        });
      });
    }
    m = { verts, count: order.length, index: idx, indices: small.length, skin, coloured: col !== undefined };
    this.models.set(g, m);
    return m;
  }
  private sizeOf(id: number): [number, number] {
    for (const [t, i] of this.pictures) if (i === id) {
      const d = this.kept.get(t.image as object);
      return [d?.width ?? 8, d?.height ?? 8];
    }
    return [8, 8];
  }

  // --- Drawing -------------------------------------------------------------------------------------------------------------------------
  private readonly m4 = new Matrix4();
  private readonly tmp = new Matrix4();
  private readonly p = new Vector3();
  private readonly ball = new Sphere();
  private readonly rows = new Float32Array(12);

  private row(m: Matrix4, out: Float32Array, at = 0): void {
    const e = m.elements;
    for (let r = 0; r < 3; r++) for (let c = 0; c < 4; c++) out[at + r * 4 + c] = e[c * 4 + r];
  }

  private light(sky: number, sun: number): void {
    const out = this.flint.f32(this.flint.core.lighting(), 12);
    const f = this.flashLight;
    const d = f.intensity > 0 ? this.p.distanceToSquared(f.position) : 0;
    const flash = f.intensity > 0 && d < f.distance ** 2 ? f.intensity / (d + 1) / Math.PI / 2 : 0;
    const add = [flash, flash * 0.5, flash * 0.17];
    for (let i = 0; i < 3; i++) {
      out[i] = SKY.up[i] * sky + add[i];
      out[3 + i] = SKY.down[i] * sky + add[i];
      out[6 + i] = (SUN.color[i] * SUN.intensity * sun) / Math.PI;
    }
    out[9] = this.sunDir.x;
    out[10] = this.sunDir.y;
    out[11] = this.sunDir.z;
  }

  /** How much sky and sun reach a thing. Looked up a few times a second, spread over frames. */
  private lookAround(o: Object3D, at: Vec3): Around {
    let a = this.around.get(o);
    const fresh = !a;
    if (!a) this.around.set(o, (a = { sky: 1, sun: 1, floor: null, next: 0 }));
    const { phys } = this;
    if (phys && (fresh || this.frameNo >= a.next)) {
      a.next = this.frameNo + 7 + (o.id % 3);
      const from = v3(at.x, at.y + 0.25, at.z);
      let open = 0;
      for (const [x, y, z] of [[0, 1, 0], [0.7, 0.7, 0], [-0.7, 0.7, 0], [0, 0.7, 0.7], [0, 0.7, -0.7]]) if (!phys.blocked(from, v3(x, y, z), 20)) open++;
      const k = fresh ? 1 : 0.45;
      a.sky += (0.22 + (0.78 * open) / 5 - a.sky) * k;
      a.sun += ((phys.blocked(from, this.sunDir, 60) ? 0 : 1) - a.sun) * k;
      a.floor = phys.raycast(from, v3(0, -1, 0), 4)?.point.y ?? null;
    }
    return a;
  }

  private mesh(o: Mesh): void {
    const { core } = this.flint;
    const g = o.geometry as BufferGeometry;
    const look = this.look(o.material as Material);
    const skinned = o instanceof SkinnedMesh;
    const bounds = skinned ? o.boundingSphere : g.boundingSphere ?? (g.computeBoundingSphere(), g.boundingSphere);
    const many = o instanceof InstancedMesh ? o.count : 0;
    if (bounds && !many) {
      this.ball.copy(bounds).applyMatrix4(o.matrixWorld);
      if (!core.shows(this.ball.center.x, this.ball.center.y, this.ball.center.z, this.ball.radius)) return;
    }
    const m = this.model(g, look);
    const matrix = this.scratch;
    const draw = (): void => core.draw_mesh(m.verts, m.count, m.index, m.indices, skinned ? m.skin : 0, matrix, look.texture, look.flags, look.textured ? 1 : 0, 0);
    if (skinned) {
      const s = o as SkinnedMesh;
      s.skeleton.update();
      const bones = this.flint.f32(core.bone_data(), 256 * 12);
      const from = s.skeleton.boneMatrices;
      if (!from) return;
      const outer = this.m4.multiplyMatrices(s.matrixWorld, s.bindMatrixInverse);
      for (let i = 0; i < s.skeleton.bones.length; i++) this.row(this.tmp.fromArray(from, i * 16).premultiply(outer).multiply(s.bindMatrix), bones, i * 12);
      draw();
    } else if (many) {
      for (let i = 0; i < many; i++) {
        (o as InstancedMesh).getMatrixAt(i, this.tmp);
        this.row(this.tmp.premultiply(o.matrixWorld), this.rows);
        this.flint.f32(matrix, 12).set(this.rows);
        draw();
      }
    } else {
      this.row(o.matrixWorld, this.rows);
      this.flint.f32(matrix, 12).set(this.rows);
      draw();
    }
  }
  private walk(o: Object3D): void {
    if (!o.visible) return;
    if (o instanceof Mesh && !o.userData.flint) this.mesh(o);
    for (const c of o.children) this.walk(c);
  }

  /** Bullet holes, scorch and blood: flat pictures lying on surfaces. */
  private marks(o: InstancedMesh): void {
    const { core } = this.flint;
    const picture = this.picture(o.userData.picture as Texture);
    const [w] = this.sizeOf(picture);
    const [crop, turn] = [o.geometry.getAttribute('crop'), o.geometry.getAttribute('turn')];
    const e = o.instanceMatrix.array;
    const eye = this.camera.position;
    for (let i = 0; i < o.count; i++) {
      const k = i * 16;
      const [x, y, z] = [e[k + 12], e[k + 13], e[k + 14]];
      const r = Math.hypot(e[k], e[k + 1], e[k + 2]) + Math.hypot(e[k + 4], e[k + 5], e[k + 6]);
      if (Math.hypot(x - eye.x, y - eye.y, z - eye.z) > 12 + r * 60 || !core.sees(x, y, z, r)) continue;
      const q = this.flint.f32(this.scratch, 20);
      [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]].forEach(([a, b], c) => {
        for (let j = 0; j < 3; j++) q[c * 5 + j] = e[k + 12 + j] + e[k + j] * a + e[k + 4 + j] * b;
        const u = crop.getX(i) + (a + 0.5) * crop.getZ(i) - 0.5;
        const v = crop.getY(i) + (b + 0.5) * crop.getW(i) - 0.5;
        q[c * 5 + 3] = (u * turn.getX(i) - v * turn.getY(i) + 0.5) * w;
        q[c * 5 + 4] = (u * turn.getY(i) + v * turn.getX(i) + 0.5) * w;
      });
      core.draw_mark(this.scratch, picture, 0.85);
    }
  }

  /** A soft dark patch under a soldier, stretched away from the sun. */
  private shadow(at: Vec3, a: Around): void {
    if (a.floor === null || at.y - a.floor > 2.5) return;
    const { x, z } = this.sunDir;
    const l = Math.hypot(x, z) || 1;
    const [dx, dz] = [-x / l, -z / l];
    const [far, near, side] = [0.35 + a.sun * 0.75, 0.4, 0.42];
    const q = this.flint.f32(this.scratch, 20);
    [[-near, -side, 0, 0], [far, -side, 32, 0], [far, side, 32, 32], [-near, side, 0, 32]].forEach(([f, s, u, v], c) => {
      q.set([at.x + dx * f - dz * s, (a.floor ?? 0) + 0.015, at.z + dz * f + dx * s, u, v], c * 5);
    });
    this.flint.core.draw_mark(this.scratch, this.shade, 0);
  }

  private sprites(o: Mesh, glow: boolean): void {
    const { core } = this.flint;
    if (!this.shapes) {
      this.shapes = true;
      const atlas = pixels((o.userData.picture as Texture).image as CanvasImageSource, 192, 64);
      const out = this.flint.u8(core.shape_data(), 3 * 4096);
      for (let s = 0; s < 3; s++) for (let i = 0; i < 4096; i++) out[s * 4096 + i] = atlas.data[(Math.floor(i / 64) * 192 + s * 64 + (i % 64)) * 4 + 3];
    }
    const g = o.geometry as InstancedBufferGeometry;
    const n = g.instanceCount;
    if (!n) return;
    const [pos, col, misc] = ['iPos', 'iCol', 'iMisc'].map((k) => g.getAttribute(k).array as Float32Array);
    const at = this.scratch;
    this.flint.f32(at, n * 4).set(pos.subarray(0, n * 4));
    const c = this.flint.f32(at + 420 * 16, n * 4);
    for (let i = 0; i < n * 4; i++) c[i] = i % 4 === 3 ? col[i] : shown(col[i]) * 255;
    this.flint.f32(at + 420 * 32, n * 2).set(misc.subarray(0, n * 2));
    core.draw_sprites(at, at + 420 * 16, at + 420 * 32, n, glow ? 1 : 0);
  }
  private streaks(o: Mesh): void {
    const g = o.geometry as InstancedBufferGeometry;
    const [a, b, c] = ['iA', 'iB', 'iC'].map((k) => g.getAttribute(k).array);
    for (let i = 0; i < g.instanceCount; i++) {
      const [p, q] = [i * 4, i * 3];
      this.flint.core.draw_streak(a[p], a[p + 1], a[p + 2], b[q], b[q + 1], b[q + 2], a[p + 3], ...([0, 1, 2].map((k) => shown(c[q + k]) * 255) as [number, number, number]));
    }
  }

  render(): void {
    const t0 = performance.now();
    const { core } = this.flint;
    const { camera, scene } = this;
    this.frameNo++;
    scene.updateMatrixWorld();
    const e = camera.matrixWorld.elements;
    const k = camera.projectionMatrix.elements;
    const [w, h] = [this.width / 2, this.height / 2];
    this.flint.f32(core.camera(), 16).set([e[0], e[1], e[2], e[4], e[5], e[6], -e[8], -e[9], -e[10], e[12], e[13], e[14], w * k[0], h * k[5], w * (1 - k[8]), h * (1 + k[9])]);
    core.begin();
    if (this.phys) core.draw_level();
    this.flint.f32(this.scratch, 12).set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
    for (const s of this.standing) if (core.shows(s.centre.x, s.centre.y, s.centre.z, s.r)) core.draw_mesh(s.verts, s.count, s.index, s.indices, 0, this.scratch, s.texture, 0, 1, 1);
    const late: Mesh[] = [];
    for (const o of scene.children) {
      if (!o.visible) continue;
      if (o.userData.flint) {
        late.push(o as Mesh);
        continue;
      }
      if (o === camera) continue;
      const parts = o.name === 'soldier' ? [o] : o.children.length ? o.children : [o];
      for (const part of parts) {
        if (!part.visible) continue;
        part.getWorldPosition(this.p);
        const chest = o.name === 'soldier' ? 1 : 0.1;
        // Light is only looked up for what may be seen.
        if (!core.shows(this.p.x, this.p.y + chest, this.p.z, o.name === 'soldier' ? 1.3 : 0.6)) continue;
        this.p.y += chest;
        const a = this.lookAround(part, this.p);
        if (o.name === 'soldier') this.shadow({ x: this.p.x, y: this.p.y - chest, z: this.p.z }, a);
        this.light(a.sky, a.sun);
        this.walk(part);
      }
    }
    camera.getWorldPosition(this.p);
    const held = this.lookAround(camera, this.p);
    this.light(viewAmbient.value, held.sun);
    for (const c of camera.children) this.walk(c);
    core.draw_sky();
    // Order matters where things are see-through: marks, then smoke, then light.
    for (const kind of ['marks', 'puffs', 'glow', 'streaks']) for (const o of late) {
      if (o.userData.flint !== kind) continue;
      if (kind === 'marks') this.marks(o as InstancedMesh);
      else if (kind === 'streaks') this.streaks(o);
      else this.sprites(o, kind === 'glow');
    }
    this.ctx.putImageData(this.flint.image(this.width, this.height), 0, 0);
    this.busy += (performance.now() - t0 - this.busy) * 0.08;
  }
}

const fetched = async (name: string): Promise<ArrayBuffer | null> => {
  const res = await fetch(BASE + name).catch(() => null);
  return res?.ok ? unpack(await res.arrayBuffer()) : null;
};
const picture = async (name: string): Promise<HTMLImageElement> => {
  const i = new Image();
  i.src = BASE + name;
  await i.decode();
  return i;
};

export class FlintWorld implements World {
  private constructor(readonly display: FlintDisplay, private readonly assets: AssetLoader) {}

  static async create(canvas: HTMLCanvasElement, assets: AssetLoader): Promise<FlintWorld> {
    const [flint, thin] = await Promise.all([Flint.create(), fetched('models.bin')]);
    return new FlintWorld(new FlintDisplay(canvas, flint, thin ? readThin(thin) : new Map()), assets);
  }

  async build(id: string, map: MapDef, phys: PhysicsWorld, onProgress: (f: number) => void): Promise<Scenery> {
    const { display } = this;
    const { flint } = display;
    const { core } = flint;
    const [data, sky, props] = await Promise.all([fetched(`${id}.bin`), picture(`${id}_sky.webp`), picture(`${id}_props.webp`)]);
    const file = data && readMap(data, flintStamp(map));
    if (!file) throw new Error(`The light for ${map.name} is missing or out of date`);
    onProgress(0.4);
    const walls: ImageData[] = [];
    for (const name of file.surfaces) {
      const t = await this.assets.texture(this.assets.manifest.textures?.[name]?.albedo?.replace(/^textures\//, 'textures/small/'), true);
      walls.push(t ? pixels(t.image as CanvasImageSource, WALL_SIZE, WALL_SIZE, true) : new ImageData(new Uint8ClampedArray(64 * 4).fill(150), 8, 8));
      onProgress(0.4 + (0.5 * walls.length) / file.surfaces.length);
    }
    // From here on nothing waits, so no frame is drawn with half a map.
    display.reset();
    const surfaces = walls.map((d) => ({ id: flint.texture(d), size: d.width }));
    const count = file.faces.length / FACE;
    const at = core.level(count, file.lightWidth, file.light.length / 3 / file.lightWidth);
    const light = flint.u32(core.light_data(), file.light.length / 3);
    for (let i = 0; i < light.length; i++) light[i] = file.light[i * 3] | (file.light[i * 3 + 1] << 8) | (file.light[i * 3 + 2] << 16) | 0x80000000;
    const f = flint.f32(at, count * 40);
    const ids = flint.u32(at, count * 40);
    for (let i = 0; i < count; i++) {
      const s = i * FACE;
      const o = i * 40;
      const { id: texture, size } = surfaces[file.faces[s + 28]];
      const P = (c: number): Vector3 => new Vector3(file.faces[s + c * 3], file.faces[s + c * 3 + 1], file.faces[s + c * 3 + 2]);
      const p = [0, 1, 2, 3].map(P);
      // Whole repeats do not matter, and small numbers stay exact.
      const base = [0, 1].map((k) => Math.floor(Math.min(...[0, 1, 2, 3].map((c) => file.faces[s + 12 + c * 2 + k]))));
      const mid = p[0].clone().add(p[1]).add(p[2]).add(p[3]).multiplyScalar(0.25);
      p.forEach((v, c) => f.set([v.x, v.y, v.z, (file.faces[s + 12 + c * 2] - base[0]) * size, (file.faces[s + 13 + c * 2] - base[1]) * size, file.faces[s + 20 + c * 2], file.faces[s + 21 + c * 2]], o + c * 7));
      const n = p[2].clone().sub(p[0]).cross(p[3].clone().sub(p[1])).normalize();
      f.set([n.x, n.y, n.z, n.dot(mid), mid.x, mid.y, mid.z, Math.max(...p.map((v) => v.distanceTo(mid)))], o + 28);
      ids[o + 36] = texture;
    }
    core.seal_level();
    const side = sky.height;
    const strip = pixels(sky, side * 5, side);
    const panels = flint.u32(core.sky_data(side), side * side * 5);
    const from = new Uint32Array(strip.data.buffer);
    for (let k = 0; k < 5; k++) for (let y = 0; y < side; y++) panels.set(from.subarray(y * side * 5 + k * side, y * side * 5 + (k + 1) * side), (k * side + y) * side);
    const cell = props.height;
    const propStrip = document.createElement('canvas');
    propStrip.width = propStrip.height = cell;
    const g = propStrip.getContext('2d') as CanvasRenderingContext2D;
    const propIds = Array.from({ length: Math.round(props.width / cell) }, (_, k) => {
      g.drawImage(props, -k * cell, 0);
      return flint.texture(pixels(propStrip, cell, cell));
    });
    display.standing = file.props.map((q) => {
      const n = q.verts.length / PROP;
      const verts = core.alloc(n * 48);
      const v = flint.f32(verts, n * 12);
      const centre = new Vector3();
      for (let i = 0; i < n; i++) {
        const s = q.verts.subarray(i * PROP, i * PROP + PROP);
        v.set([s[0], s[1], s[2], 0, 1, 0, s[3] * cell, s[4] * cell, s[5], s[6], s[7]], i * 12);
        centre.add(new Vector3(s[0], s[1], s[2]).multiplyScalar(1 / n));
      }
      let r = 0;
      for (let i = 0; i < n; i++) r = Math.max(r, centre.distanceTo(new Vector3(v[i * 12], v[i * 12 + 1], v[i * 12 + 2])));
      const index = core.alloc(q.index.length * 2);
      flint.u16(index, q.index.length).set(q.index);
      return { verts, count: n, index, indices: q.index.length, texture: propIds[q.picture], centre, r };
    });
    display.enter(phys, map);
    onProgress(1);
    return { dispose: () => {} };
  }

  settled(): void {}
}

import {
  Frustum, InstancedMesh, Matrix4, Mesh, OrthographicCamera, PerspectiveCamera, PointLight, Scene, SkinnedMesh, Sphere, Vector3, Box3, type BufferGeometry, type DataTexture, type InstancedBufferGeometry,
  type Material, type Object3D, type Texture,
} from 'three/webgpu';
import type { MapDef } from '../../../shared/map/schema';
import type { Display, DisplayStats, QualitySetting } from '../../render/Display';
import { SUN } from '../../render/LightBaker';
import { bumpOf, paintOf, type Paint } from '../../render/Paint';
import { viewAmbient } from '../../viewmodel/WeaponModels';
import { shapeKey } from '../FlintMap';
import { Card, type Program, type Target } from './Card';
import { Hidden } from './Hidden';
import { COLOR_RANGE, CORNER, type PackedLevel, type Piece } from './level';
import * as S from './shaders';
import { gatherSky } from './skylight';
import { Pace } from './Pace';

export type Level = 'minimum' | 'low' | 'medium' | 'high' | 'ultra';
interface Preset {
  /** Dots along one side of the sun's shadow picture: of the level, drawn once, and of what moves, drawn every frame. */
  still: number;
  moving: number;
  samples: number;
  /** Size of the picture relative to the window, before screens with finer dots are taken into account. */
  scale: number;
  maxDpr: number;
  bloom: boolean;
  /** Contact shadows in creases. */
  creases: boolean;
  sharpness: number;
}
const PRESETS: Record<Level, Preset> = {
  minimum: { still: 1024, moving: 1024, samples: 0, scale: 0.55, maxDpr: 1, bloom: false, creases: false, sharpness: 1 },
  low: { still: 2048, moving: 1024, samples: 0, scale: 0.8, maxDpr: 1, bloom: false, creases: false, sharpness: 2 },
  medium: { still: 2048, moving: 2048, samples: 2, scale: 1, maxDpr: 1, bloom: true, creases: false, sharpness: 4 },
  high: { still: 4096, moving: 2048, samples: 4, scale: 1, maxDpr: 2, bloom: true, creases: false, sharpness: 8 },
  ultra: { still: 4096, moving: 4096, samples: 4, scale: 1, maxDpr: 2, bloom: true, creases: true, sharpness: 8 },
};

const SKY_STRENGTH = 0.85;
const SKY_SIDE = 128;
const SKY_STEPS = 6;
const GLOW_STEPS = 5;
/** Metres beyond which soldiers and weapons are drawn with fewer triangles. */
const THIN_FROM = 22;

interface Moving {
  mesh: Mesh;
  held: boolean;
  /** Distance from the eye, to draw near things first. */
  far: number;
  seen: boolean;
  /** Whether it throws a shadow into the level. */
  shades: boolean;
  ball: Sphere;
  bones: WebGLBuffer | null;
}
interface Ground {
  pieces: Array<Piece & { box: Box3; far: number; calm: boolean; solid: boolean; sunBox: Box3 }>;
  vao: WebGLVertexArrayObject;
  depth: WebGLVertexArrayObject;
  buffers: WebGLBuffer[];
  casters: Set<number>;
}
interface Buffers {
  width: number;
  height: number;
  /** Where the scene is drawn. With smooth edges this holds several samples per dot, and is averaged into `flat`. */
  frame: WebGLFramebuffer;
  stores: WebGLRenderbuffer[];
  flat: Target;
  /** Distance at half size, drawn on its own: cheaper than averaging the samples of the full one. */
  distance: Target | null;
  half: Target[];
  glow: Target[];
}

/**
 * Flint on a graphics card. Three.js only keeps the scene's structure and animation: everything seen is drawn here.
 *
 * What makes it quick is doing less. The level's shadows are drawn once instead of every frame, only what moves is added
 * on top. Distance is settled before anything is painted, so each dot is lit once. What is out of view is never sent.
 */
export class CardDisplay implements Display {
  readonly scene = new Scene();
  readonly camera = new PerspectiveCamera(74, 1, 0.03, 260);
  readonly flashLight = new PointLight(0xffb871, 0, 9, 1.7);
  readonly backend: string;
  private readonly card: Card;
  private readonly gl: WebGL2RenderingContext;
  private readonly pace: Pace;
  private level: Level = 'medium';
  private buffers: Buffers | null = null;
  private ground: Ground | null = null;
  private shadows: { still: Target; moving: Target } | null = null;
  private stillDone = false;
  private hidden = new Hidden([]);
  private skyCube: WebGLTexture | null = null;
  private skyPicture: { texture: Texture; squeezed: boolean } | null = null;
  private readonly frameData = new Float32Array(100);
  private readonly frameBuffer: WebGLBuffer;
  private readonly sun = new OrthographicCamera();
  private readonly sunFrustum = new Frustum();
  private readonly sunMatrix = new Matrix4();
  private sunDir = new Vector3(0, 1, 0);
  private readonly thinned = new WeakMap<BufferGeometry, Uint32Array | null>();
  private readonly paints = new WeakMap<Material, { paint: Paint; needs: string }>();
  private readonly boneBuffers = new WeakMap<SkinnedMesh, WebGLBuffer>();
  private draws = 0;
  private tris = 0;
  private query: WebGLQuery | null = null;
  private waiting = false;
  private lost = false;
  /** Called when automatic quality has nowhere left to go. */
  tooSlow: () => void = () => {};

  constructor(private readonly canvas: HTMLCanvasElement, quality: QualitySetting, private readonly thin: Map<number, Uint32Array>) {
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'high-performance' });
    if (!gl) throw new Error('This browser cannot use the graphics card.');
    this.gl = gl;
    this.card = new Card(gl);
    this.backend = `Flint on ${/ANGLE \([^,]*, ([^,(]*)/.exec(this.card.name)?.[1].trim() ?? 'the graphics card'}`;
    this.frameBuffer = gl.createBuffer();
    gl.bindBuffer(gl.UNIFORM_BUFFER, this.frameBuffer);
    gl.bufferData(gl.UNIFORM_BUFFER, this.frameData.byteLength, gl.DYNAMIC_DRAW);
    this.camera.rotation.order = 'YXZ';
    this.scene.add(this.camera, this.flashLight);
    this.pace = new Pace((level) => this.apply(level), () => this.tooSlow());
    this.setQuality(quality);
    window.addEventListener('resize', () => this.resize());
    // The driver restarted. Everything on the card is gone, so start the page again; a match in progress is rejoined by code.
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.lost = true;
    });
    canvas.addEventListener('webglcontextrestored', () => location.reload());
  }

  // --- Quality ----------------------------------------------------------------------------------------------------------------------------
  setQuality(q: QualitySetting): void {
    this.pace.set(q);
  }
  adapt(frameMs: number): void {
    this.pace.add(frameMs);
  }
  private apply(level: Level): void {
    this.level = level;
    this.card.sharpness = PRESETS[level].sharpness;
    this.makeShadows();
    this.resize();
  }

  /** A picture that holds only distance. `compare` lets shaders ask whether something is nearer, for shadows. */
  private makeDepth(width: number, height: number, store: number, kind: number, compare: boolean): Target {
    const { card, gl } = this;
    const texture = card.blank(width, height, store, gl.DEPTH_COMPONENT, kind, compare, compare);
    const frame = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, texture, 0);
    gl.drawBuffers([gl.NONE]);
    gl.readBuffer(gl.NONE);
    return { frame, texture, width, height };
  }
  private makeShadows(): void {
    const { gl } = this;
    const p = PRESETS[this.level];
    const make = (size: number, old?: Target): Target => {
      if (old?.width === size) return old;
      this.card.drop(old ?? null);
      // Sixteen bits split the 140 metres of depth into steps of 2 millimetres.
      return this.makeDepth(size, size, gl.DEPTH_COMPONENT16, gl.UNSIGNED_SHORT, true);
    };
    const still = make(p.still, this.shadows?.still);
    if (still !== this.shadows?.still) this.stillDone = false;
    this.shadows = { still, moving: make(p.moving, this.shadows?.moving) };
  }

  resize(): void {
    const w = Math.max(1, window.innerWidth);
    const h = Math.max(1, window.innerHeight);
    const p = PRESETS[this.level];
    const dpr = Math.min(window.devicePixelRatio, p.maxDpr) * Math.min(1, p.scale);
    const size = [Math.max(1, Math.round(w * dpr)), Math.max(1, Math.round(h * dpr))];
    if (this.canvas.width !== size[0] || this.canvas.height !== size[1]) [this.canvas.width, this.canvas.height] = size;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.makeBuffers(Math.max(2, Math.round(size[0] * this.pace.scale)), Math.max(2, Math.round(size[1] * this.pace.scale)), p);
  }

  private makeBuffers(width: number, height: number, p: Preset): void {
    const { card, gl } = this;
    const old = this.buffers;
    if (old) {
      gl.deleteFramebuffer(old.frame);
      for (const s of old.stores) gl.deleteRenderbuffer(s);
      for (const t of [old.flat, old.distance, ...old.half, ...old.glow]) card.drop(t);
    }
    const flat = card.target(width, height, gl.R11F_G11F_B10F, gl.RGB, gl.UNSIGNED_INT_10F_11F_11F_REV);
    const samples = Math.min(p.samples, gl.getParameter(gl.MAX_SAMPLES) as number);
    const stores: WebGLRenderbuffer[] = [];
    let { frame } = flat;
    const store = (kind: number, attach: number): void => {
      const s = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, s);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, kind, width, height);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, attach, gl.RENDERBUFFER, s);
      stores.push(s);
    };
    if (samples) {
      frame = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
      store(gl.R11F_G11F_B10F, gl.COLOR_ATTACHMENT0);
      store(gl.DEPTH_COMPONENT24, gl.DEPTH_ATTACHMENT);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
      store(gl.DEPTH_COMPONENT24, gl.DEPTH_ATTACHMENT);
    }
    const [hw, hh] = [Math.max(1, width >> 1), Math.max(1, height >> 1)];
    const distance = p.creases ? this.makeDepth(hw, hh, gl.DEPTH_COMPONENT24, gl.UNSIGNED_INT, false) : null;
    const half = p.creases ? [0, 1].map(() => card.target(hw, hh, gl.RG16F, gl.RG, gl.HALF_FLOAT)) : [];
    const glow = p.bloom ? Array.from({ length: GLOW_STEPS }, (_, i) => card.target(Math.max(1, width >> (i + 2)), Math.max(1, height >> (i + 2)), gl.R11F_G11F_B10F, gl.RGB, gl.UNSIGNED_INT_10F_11F_11F_REV)) : [];
    this.buffers = { width, height, frame, stores, flat, distance, half, glow };
  }

  // --- The level --------------------------------------------------------------------------------------------------------------------------
  /** Swaps in a new map: `packed` holds all that never moves, `casters` which of its parts throw shadows. */
  enter(map: MapDef, packed: PackedLevel, casters: Set<number>): () => void {
    const { card, gl } = this;
    const buffers = [card.buffer(packed.corners), card.buffer(packed.places), 0 as unknown as WebGLBuffer];
    const vao = gl.createVertexArray();
    card.array(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffers[0]);
    const { position, normal, uv, color, bakedLight } = S.SLOT;
    for (const [slot, size, type, normalized, at] of [
      [position, 3, gl.FLOAT, false, 0], [normal, 4, gl.INT_2_10_10_10_REV, true, 12], [uv, 2, gl.FLOAT, false, 16], [color, 4, gl.UNSIGNED_BYTE, true, 24], [bakedLight, 4, gl.HALF_FLOAT, false, 28],
    ] as const) {
      gl.enableVertexAttribArray(slot);
      gl.vertexAttribPointer(slot, size, type, normalized, CORNER, at);
    }
    buffers[2] = card.buffer(packed.index, gl.ELEMENT_ARRAY_BUFFER);
    const depth = gl.createVertexArray();
    card.array(depth);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffers[1]);
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffers[2]);
    card.array(null);
    const ground: Ground = {
      vao, depth, buffers, casters,
      pieces: packed.pieces.map((p) => ({ ...p, far: 0, calm: true, solid: false, sunBox: new Box3(), box: new Box3(new Vector3(...p.min), new Vector3(...p.max)) })),
    };
    this.ground = ground;
    this.hidden = new Hidden(map.blocks.filter((b) => b.building));
    this.stillDone = false;

    this.sunDir.set(map.sunDir.x, map.sunDir.y, map.sunDir.z).normalize();
    const reach = Math.hypot(map.cols, map.rows) * map.cell * 0.5 * 0.92;
    Object.assign(this.sun, { left: -reach, right: reach, top: reach, bottom: -reach, near: 10, far: 150 });
    this.sun.position.copy(this.sunDir).multiplyScalar(80);
    this.sun.lookAt(0, 0, 0);
    this.sun.updateMatrixWorld();
    this.sun.updateProjectionMatrix();
    const m = new Matrix4().multiplyMatrices(this.sun.projectionMatrix, this.sun.matrixWorldInverse);
    this.sunFrustum.setFromProjectionMatrix(m);
    this.sunMatrix.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1).multiply(m);
    for (const p of ground.pieces) p.sunBox.copy(p.box).applyMatrix4(this.sun.matrixWorldInverse);
    this.prepareLevel();
    return () => {
      for (const b of buffers) gl.deleteBuffer(b);
      card.array(null);
      gl.deleteVertexArray(vao);
      gl.deleteVertexArray(depth);
      if (this.ground === ground) this.ground = null;
    };
  }

  /** `sky` lights the scene. `view` is the sharper picture seen behind it. */
  setSky(sky: DataTexture, view: Texture | null): void {
    const { card, gl } = this;
    this.skyPicture = view ? { texture: view, squeezed: true } : { texture: sky, squeezed: false };
    this.frameData.set(gatherSky(sky, SKY_STRENGTH), 64);
    const { width } = sky.image as { width: number };
    // Smaller copies are needed for the blur, whatever the file asked for.
    sky.generateMipmaps = true;
    sky.needsUpdate = true;
    const cube = gl.createTexture();
    card.bind(S.UNIT.sky, cube, gl.TEXTURE_CUBE_MAP);
    gl.activeTexture(gl.TEXTURE0 + S.UNIT.sky);
    gl.texStorage2D(gl.TEXTURE_CUBE_MAP, SKY_STEPS, gl.R11F_G11F_B10F, SKY_SIDE, SKY_SIDE);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    const frame = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.depthMask(false);
    const p = card.use(S.SCREEN_VERTEX, S.BLUR_SKY_FRAGMENT, '');
    card.picture(S.UNIT.map, sky);
    card.array(card.empty);
    for (let step = 0; step < SKY_STEPS; step++) {
      gl.viewport(0, 0, SKY_SIDE >> step, SKY_SIDE >> step);
      for (let face = 0; face < 6; face++) {
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_CUBE_MAP_POSITIVE_X + face, cube, step);
        gl.uniform4f(p.at.lens, face, step / (SKY_STEPS - 1), width, SKY_STRENGTH);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
    }
    gl.deleteFramebuffer(frame);
    if (this.skyCube) card.forget(this.skyCube);
    this.skyCube = cube;
  }

  // --- Drawing ----------------------------------------------------------------------------------------------------------------------------
  private readonly frustum = new Frustum();
  private readonly ball = new Sphere();
  private readonly tmpBall = new Sphere();
  private readonly m4 = new Matrix4();
  private readonly tmp = new Matrix4();
  private readonly rows = new Float32Array(12);
  private readonly boneRows = new Float32Array(S.MAX_BONES * 12);
  private readonly late: Mesh[] = [];
  private readonly list: Moving[] = [];
  private seen: Ground['pieces'] = [];
  private seenSolid: Ground['pieces'] = [];

  private toRows(m: Matrix4, out: Float32Array, at = 0): void {
    const e = m.elements;
    for (let r = 0; r < 3; r++) for (let c = 0; c < 4; c++) out[at + r * 4 + c] = e[c * 4 + r];
  }

  /** Finds everything that moves, and moves its bones. */
  private gather(o: Object3D, held: boolean): void {
    if (!o.visible) return;
    if (o instanceof Mesh) {
      if (o.userData.flint) this.late.push(o);
      else if (!(o instanceof InstancedMesh && o.count === 0)) {
        const g = o.geometry as BufferGeometry;
        const skinned = o instanceof SkinnedMesh;
        const bounds = skinned ? o.boundingSphere : (g.boundingSphere ?? (g.computeBoundingSphere(), g.boundingSphere));
        let seen = true;
        let shades = o.castShadow;
        // Things drawn many times could be anywhere.
        this.ball.set(this.camera.position, 1000);
        let far = 0;
        if (bounds && !(o instanceof InstancedMesh)) {
          this.ball.copy(bounds).applyMatrix4(o.matrixWorld);
          far = this.ball.center.distanceTo(this.camera.position);
          const { center: c, radius: q } = this.ball;
          seen = !o.frustumCulled || (this.frustum.intersectsSphere(this.ball) && !this.hidden.box(c.x - q, c.y - q, c.z - q, c.x + q, c.y + q, c.z + q));
          shades &&= this.sunFrustum.intersectsSphere(this.ball);
        }
        if (seen || shades) this.list.push({ mesh: o, held, far: held ? -1 : far, seen, shades: shades && !held, ball: this.ball.clone(), bones: skinned ? this.pose(o as SkinnedMesh) : null });
      }
    }
    for (const c of o.children) this.gather(c, held);
  }

  private pose(o: SkinnedMesh): WebGLBuffer {
    const { gl } = this;
    let b = this.boneBuffers.get(o);
    if (!b) {
      this.boneBuffers.set(o, (b = gl.createBuffer()));
      gl.bindBuffer(gl.UNIFORM_BUFFER, b);
      gl.bufferData(gl.UNIFORM_BUFFER, S.MAX_BONES * 48, gl.STREAM_DRAW);
    }
    const { bones, boneInverses } = o.skeleton;
    this.m4.multiplyMatrices(o.matrixWorld, o.bindMatrixInverse);
    const n = Math.min(bones.length, S.MAX_BONES);
    for (let i = 0; i < n; i++) {
      this.tmp.multiplyMatrices(bones[i].matrixWorld, boneInverses[i]).premultiply(this.m4).multiply(o.bindMatrix);
      this.toRows(this.tmp, this.boneRows, i * 12);
    }
    gl.bindBuffer(gl.UNIFORM_BUFFER, b);
    gl.bufferSubData(gl.UNIFORM_BUFFER, 0, this.boneRows, 0, n * 12);
    return b;
  }

  private look(m: Material, g: BufferGeometry | null): { paint: Paint; needs: string } {
    let l = this.paints.get(m);
    if (!l) {
      const paint = paintOf(m);
      const has = (name: string): boolean => g !== null && g.getAttribute(name) !== undefined;
      const needs = [...paint.needs];
      if (paint.map) needs.push('MAP');
      if (paint.normalMap) needs.push('NORMAL_MAP');
      if (paint.roughMap && paint.roughMap === paint.metalMap) needs.push('ORM');
      else {
        if (paint.roughMap) needs.push('ROUGH_MAP');
        if (paint.metalMap) needs.push('METAL_MAP');
      }
      if (paint.twoSided) needs.push('TWO_SIDED');
      if (needs.includes('GLOVE') || needs.includes('GRAIN')) needs.push('SHAPE');
      if (g) {
        if (has('color')) needs.push('COLOR', 'COLOR_SCALE');
        if (has('pbr')) needs.push('PBR');
        if (has('skinIndex')) needs.push('SKIN');
      }
      this.paints.set(m, (l = { paint, needs: needs.join(';') }));
      // Freed with the material. The pictures are looked up again each time, since finer ones may replace them.
      m.addEventListener('dispose', () => this.paints.delete(m));
    }
    // Finer pictures arrive while playing.
    const now = m.userData.paint as Partial<Paint> | undefined;
    if (now?.map && now.map !== l.paint.map) Object.assign(l.paint, { map: now.map });
    if (now?.normalMap && now.normalMap !== l.paint.normalMap) Object.assign(l.paint, { normalMap: now.normalMap });
    if (now?.roughMap && now.roughMap !== l.paint.roughMap) Object.assign(l.paint, { roughMap: now.roughMap, metalMap: now.metalMap });
    return l;
  }

  private dress(p: Program, paint: Paint, m: Material, relief: WebGLTexture | null = null): void {
    const { card, gl } = this;
    if (paint.map) card.picture(S.UNIT.map, paint.map);
    if (relief) card.bind(S.UNIT.normalMap, relief);
    else if (paint.normalMap) card.picture(S.UNIT.normalMap, paint.normalMap);
    if (paint.roughMap && !relief) card.picture(S.UNIT.rough, paint.roughMap);
    if (paint.metalMap && paint.metalMap !== paint.roughMap) card.picture(S.UNIT.metal, paint.metalMap);
    if (paint.noise) card.picture(S.UNIT.noise, paint.noise);
    gl.uniform4f(p.at.tint, ...paint.tint, paint.opacity);
    gl.uniform4f(p.at.finish, paint.rough, paint.metal, paint.open, paint.tile);
    gl.uniform2f(p.at.bump, ...(bumpOf(m) as [number, number]));
    gl.uniform3f(p.at.glow, ...(paint.glow as [number, number, number]));
    gl.uniform1f(p.at.side, paint.side);
  }

  private thinOf(g: BufferGeometry): Uint32Array | null {
    let t = this.thinned.get(g);
    if (t === undefined) this.thinned.set(g, (t = this.thin.get(shapeKey(g)) ?? null));
    return t;
  }

  private drawMoving(o: Moving, pass: 'sun' | 'distance' | 'solid' | 'clear'): void {
    const { card, gl } = this;
    const { mesh } = o;
    const g = mesh.geometry as BufferGeometry;
    const m = mesh.material as Material;
    const { paint, needs } = this.look(m, g);
    const bare = pass === 'sun' || pass === 'distance';
    if (pass !== 'sun' && (paint.blend === 'none') !== (pass !== 'clear')) return;
    const many = mesh instanceof InstancedMesh ? mesh.count : 0;
    // Shadows and creases never show the difference, and neither does the eye from far enough away.
    const thin = many || (pass !== 'sun' && pass !== 'distance' && o.far < THIN_FROM) ? null : this.thinOf(g);
    const shape = card.shape(g, {}, mesh instanceof InstancedMesh ? [[mesh.instanceMatrix, S.SLOT.instance]] : [], thin);
    let p: Program;
    if (bare) p = card.use(S.SOLID_VERTEX, S.DEPTH_FRAGMENT, `DEPTH;${pass === 'sun' ? 'SUN_VIEW' : ''}${o.bones ? ';SKIN' : ''}${many ? ';INSTANCE' : ''}`);
    else {
      p = card.use(S.SOLID_VERTEX, S.SOLID_FRAGMENT, `${needs}${many ? ';INSTANCE' : ''}`);
      this.dress(p, paint, m);
      if (paint.twoSided) gl.disable(gl.CULL_FACE);
      else gl.enable(gl.CULL_FACE);
      gl.frontFace(mesh.matrixWorld.determinant() < 0 ? gl.CW : gl.CCW);
      if (pass === 'clear') gl.blendFunc(gl.SRC_ALPHA, paint.blend === 'add' ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA);
    }
    if (o.bones) gl.bindBufferBase(gl.UNIFORM_BUFFER, 1, o.bones);
    else {
      this.toRows(mesh.matrixWorld, this.rows);
      gl.uniform4fv(p.at.world, this.rows);
    }
    card.array(shape.vao);
    if (many) card.refill(shape, many);
    if (shape.type) {
      if (many) gl.drawElementsInstanced(gl.TRIANGLES, shape.count, shape.type, 0, many);
      else gl.drawElements(gl.TRIANGLES, shape.count, shape.type, 0);
    } else gl.drawArrays(gl.TRIANGLES, 0, shape.count);
    this.draws++;
    this.tris += (shape.count / 3) * Math.max(1, many);
  }

  /** Draws the pieces of the level that pass `want`, joining neighbours in the list into one call. */
  private drawPieces(want: (p: Ground['pieces'][number]) => boolean, sorted?: Ground['pieces']): void {
    const { gl } = this;
    const list = sorted ?? this.ground?.pieces ?? [];
    let first = 0;
    let count = 0;
    const flush = (): void => {
      if (!count) return;
      gl.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_INT, first * 4);
      this.draws++;
      this.tris += count / 3;
      count = 0;
    };
    for (const p of list) {
      if (!want(p)) continue;
      if (count && p.first === first + count) count += p.count;
      else {
        flush();
        first = p.first;
        count = p.count;
      }
    }
    flush();
  }

  private sunPass(): void {
    const { card, gl, shadows, ground } = this;
    if (!shadows) return;
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.depthFunc(gl.LESS);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(1.5, 3);
    if (!this.stillDone && ground) {
      this.stillDone = true;
      gl.bindFramebuffer(gl.FRAMEBUFFER, shadows.still.frame);
      gl.viewport(0, 0, shadows.still.width, shadows.still.height);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      card.use(S.SOLID_VERTEX, S.DEPTH_FRAGMENT, 'DEPTH;SUN_VIEW;STILL');
      card.array(ground.depth);
      this.drawPieces((p) => ground.casters.has(p.mesh));
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, shadows.moving.frame);
    gl.viewport(0, 0, shadows.moving.width, shadows.moving.height);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    for (const o of this.list) if (o.shades) this.drawMoving(o, 'sun');
    gl.disable(gl.POLYGON_OFFSET_FILL);
  }

  /** Finds the parts of the level in view. */
  private lookAhead(): void {
    const eye = this.camera.position;
    this.seen = (this.ground?.pieces ?? []).filter((p) => this.frustum.intersectsBox(p.box) && !this.hidden.box(...p.min, ...p.max));
    for (const p of this.seen) p.far = p.box.distanceToPoint(eye);
    // Which of them something that moves may throw its shadow on, as the sun sees it: overlapping, and nearer to the sun.
    const movers = this.list.filter((o) => o.shades).map((o) => this.tmpBall.copy(o.ball).applyMatrix4(this.sun.matrixWorldInverse).clone());
    for (const p of this.seen) {
      const b = p.sunBox;
      p.calm = !movers.some(({ center: c, radius: q }) => c.x + q > b.min.x && c.x - q < b.max.x && c.y + q > b.min.y && c.y - q < b.max.y && c.z + q > b.min.z);
    }
    for (const p of this.seen) {
      const { paint } = this.look(p.material, null);
      p.solid = paint.blend === 'none' && !paint.twoSided;
    }
    this.seenSolid = this.seen.filter((p) => p.solid).sort((a, b) => a.far - b.far);
  }
  private levelDepth(sorted = true): void {
    const { card, gl, ground } = this;
    if (!ground) return;
    gl.enable(gl.CULL_FACE);
    gl.frontFace(gl.CCW);
    card.use(S.SOLID_VERTEX, S.DEPTH_FRAGMENT, 'DEPTH;STILL');
    card.array(ground.depth);
    // Near to far spares the card work, but only where dots are costly. Otherwise fewer, longer calls win.
    this.drawPieces((p) => p.solid, sorted ? this.seenSolid : this.seen);
  }
  private distancePass(to: Target): void {
    const { gl } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, to.frame);
    gl.viewport(0, 0, to.width, to.height);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    for (const o of this.list) if (o.seen) this.drawMoving(o, 'distance');
    this.levelDepth(false);
  }

  private reliefOf(paint: Paint): WebGLTexture | null {
    return paint.packs && paint.normalMap?.image && paint.roughMap?.image ? this.card.relief(paint.normalMap, paint.roughMap) : null;
  }
  private levelProgram(needs: string, relief: boolean, calm: boolean): Program {
    return this.card.use(S.SOLID_VERTEX, S.SOLID_FRAGMENT, `${needs};STILL;COLOR;COLOR_SCALE * ${COLOR_RANGE}.0;BAKED${relief ? ';RELIEF' : ''}${calm ? ';CALM' : ''}`);
  }
  /** Sends every picture of the level and builds every program it may need, so turning a corner never waits for one. */
  private prepareLevel(): void {
    const { gl, ground } = this;
    if (!ground) return;
    for (const material of new Set(ground.pieces.map((p) => p.material))) {
      const { paint, needs } = this.look(material, null);
      if (paint.blend !== 'none') continue;
      const relief = this.reliefOf(paint);
      for (const calm of [true, false]) this.dress(this.levelProgram(needs, relief !== null, calm), paint, material, relief);
    }
    gl.flush();
  }

  private levelPass(): void {
    const { card, gl, ground } = this;
    if (!ground) return;
    // Distance first, near to far, so everything is painted at most once.
    gl.colorMask(false, false, false, false);
    this.levelDepth();
    gl.colorMask(true, true, true, true);
    card.array(ground.vao);
    let last = -1;
    const inView = new Set(this.seen);
    for (const p of inView) {
      if (p.mesh === last) continue;
      last = p.mesh;
      const { paint, needs } = this.look(p.material, null);
      if (paint.blend !== 'none') continue;
      const relief = this.reliefOf(paint);
      if (paint.twoSided) gl.disable(gl.CULL_FACE);
      else gl.enable(gl.CULL_FACE);
      gl.depthMask(paint.twoSided);
      for (const calm of [true, false]) {
        if (!this.seen.some((q) => q.mesh === p.mesh && q.calm === calm)) continue;
        const program = this.levelProgram(needs, relief !== null, calm);
        this.dress(program, paint, p.material, relief);
        this.drawPieces((q) => q.mesh === p.mesh && q.calm === calm && inView.has(q));
      }
    }
    gl.depthMask(true);
  }
  /** Dirt and stains lying on the ground. */
  private stains(): void {
    const { card, gl, ground } = this;
    if (!ground) return;
    card.array(ground.vao);
    for (const p of this.seen) {
      const { paint, needs } = this.look(p.material, null);
      if (paint.blend === 'none') continue;
      const program = card.use(S.SOLID_VERTEX, S.SOLID_FRAGMENT, `${needs};STILL;BAKED;DULL`);
      this.dress(program, paint, p.material);
      gl.polygonOffset(-paint.lift, -paint.lift);
      this.drawPieces((q) => q === p);
    }
  }

  private overlays(): void {
    const { card, gl } = this;
    this.late.sort((a, b) => a.renderOrder - b.renderOrder);
    for (const o of this.late) {
      const kind = o.userData.flint as 'marks' | 'puffs' | 'glow' | 'streaks';
      const g = o.geometry as BufferGeometry;
      const n = kind === 'marks' ? (o as InstancedMesh).count : (g as InstancedBufferGeometry).instanceCount;
      if (!n) continue;
      let shape;
      if (kind === 'marks') {
        const m = o.material as Material & { roughness: number };
        shape = card.shape(g, { crop: 6, turn: 7 }, [[(o as InstancedMesh).instanceMatrix, S.SLOT.instance]]);
        const p = card.use(S.MARK_VERTEX, S.MARK_FRAGMENT, '');
        gl.uniform4f(p.at.finish, m.roughness, 0, 1, 1);
        gl.enable(gl.POLYGON_OFFSET_FILL);
        gl.polygonOffset(-4, -4);
      } else if (kind === 'streaks') {
        shape = card.shape(g, { iC: 3, iA: 4, iB: 5 });
        card.use(S.STREAK_VERTEX, S.STREAK_FRAGMENT, '');
      } else {
        shape = card.shape(g, { iCol: 3, iPos: 4, iMisc: 5 });
        const p = card.use(S.PUFF_VERTEX, S.PUFF_FRAGMENT, '');
        gl.uniform1f(p.at.hazy, kind === 'puffs' ? 1 : 0);
      }
      if (o.userData.picture) card.picture(S.UNIT.map, o.userData.picture as Texture);
      gl.blendFunc(gl.SRC_ALPHA, kind === 'glow' || kind === 'streaks' ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA);
      card.array(shape.vao);
      card.refill(shape, n);
      gl.drawElementsInstanced(gl.TRIANGLES, shape.count, shape.type, 0, n);
      gl.disable(gl.POLYGON_OFFSET_FILL);
      this.draws++;
      this.tris += n * 2;
    }
  }

  /** Runs one full-screen program into `to`, or onto the page. */
  private screen(fragment: string, to: Target | null, needs = ''): Program {
    const { card, gl } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, to?.frame ?? null);
    gl.viewport(0, 0, to?.width ?? this.canvas.width, to?.height ?? this.canvas.height);
    card.array(card.empty);
    return card.use(S.SCREEN_VERTEX, fragment, needs);
  }
  private readonly cover = (): void => {
    this.gl.drawArrays(this.gl.TRIANGLES, 0, 3);
    this.draws++;
  };

  private finish(b: Buffers, lens: [number, number, number, number]): void {
    const { card, gl } = this;
    const { map, normalMap, rough } = S.UNIT;
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);
    gl.depthMask(false);
    const { distance } = b;
    if (distance) {
      const [raw, smooth] = b.half;
      gl.uniform4f(this.screen(S.CREASE_FRAGMENT, raw).at.lens, ...lens);
      card.bind(map, distance.texture);
      this.cover();
      for (const [from, to, x, y] of [[raw, smooth, 1, 0], [smooth, raw, 0, 1]] as const) {
        gl.uniform4f(this.screen(S.SMOOTH_FRAGMENT, to).at.lens, x, y, 0, 0);
        card.bind(map, from.texture);
        this.cover();
      }
    }
    if (b.glow.length) {
      this.screen(S.BRIGHT_FRAGMENT, b.glow[0]);
      card.bind(map, b.flat.texture);
      this.cover();
      for (let i = 1; i < b.glow.length; i++) {
        this.screen(S.SHRINK_FRAGMENT, b.glow[i]);
        card.bind(map, b.glow[i - 1].texture);
        this.cover();
      }
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      for (let i = b.glow.length - 1; i > 0; i--) {
        this.screen(S.GROW_FRAGMENT, b.glow[i - 1]);
        card.bind(map, b.glow[i].texture);
        this.cover();
      }
      gl.disable(gl.BLEND);
    }
    this.screen(S.FINISH_FRAGMENT, null, [distance ? 'CREASES' : '', b.glow.length ? 'BLOOM' : ''].filter(Boolean).join(';'));
    card.bind(map, b.flat.texture);
    if (distance) card.bind(normalMap, b.half[0].texture);
    if (b.glow.length) card.bind(rough, b.glow[0].texture);
    this.cover();
  }

  private writeFrame(): void {
    const { camera, frameData: f, flashLight: l, shadows, gl } = this;
    const e = camera.matrixWorld.elements;
    this.m4.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.m4);
    this.hidden.look(this.m4.elements);
    this.m4.toArray(f, 0);
    this.sunMatrix.toArray(f, 16);
    f.set([e[12], e[13], e[14], viewAmbient.value, -e[8], -e[9], -e[10], 0], 32);
    f.set([this.sunDir.x, this.sunDir.y, this.sunDir.z, 1 / (shadows?.still.width ?? 1)], 40);
    f.set([...SUN.color.map((c) => c * SUN.intensity), 1 / (shadows?.moving.width ?? 1)], 44);
    f.set([l.position.x, l.position.y, l.position.z, l.distance, l.color.r * l.intensity, l.color.g * l.intensity, l.color.b * l.intensity, 0], 48);
    f.set([e[0], e[1], e[2], 0, e[4], e[5], e[6], 0], 56);
    gl.bindBuffer(gl.UNIFORM_BUFFER, this.frameBuffer);
    gl.bufferSubData(gl.UNIFORM_BUFFER, 0, f);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, this.frameBuffer);
  }

  /** Asks the card how long the last picture took it, without waiting for the answer. */
  private startClock(): boolean {
    const { gl } = this;
    const t = this.card.timer;
    if (!t) return false;
    this.query ??= gl.createQuery();
    if (this.waiting && this.query) {
      if (!gl.getQueryParameter(this.query, gl.QUERY_RESULT_AVAILABLE)) return false;
      this.waiting = false;
      if (!gl.getParameter(t.GPU_DISJOINT_EXT)) this.pace.card(Number(gl.getQueryParameter(this.query, gl.QUERY_RESULT)) / 1e6);
    }
    gl.beginQuery(t.TIME_ELAPSED_EXT, this.query as WebGLQuery);
    return true;
  }

  render(): void {
    const { gl, card, scene, camera, buffers: b, shadows } = this;
    if (this.lost || !b || !shadows) return;
    const timed = this.startClock();
    this.draws = this.tris = 0;
    scene.updateMatrixWorld();
    this.writeFrame();
    this.list.length = this.late.length = 0;
    for (const o of scene.children) if (o !== camera) this.gather(o, false);
    for (const o of camera.children) this.gather(o, true);
    this.list.sort((p, q) => p.far - q.far);
    this.lookAhead();
    this.sunPass();
    if (b.distance) this.distancePass(b.distance);

    card.bind(S.UNIT.still, shadows.still.texture);
    card.bind(S.UNIT.moving, shadows.moving.texture);
    card.bind(S.UNIT.sky, this.skyCube, gl.TEXTURE_CUBE_MAP);
    gl.bindFramebuffer(gl.FRAMEBUFFER, b.frame);
    gl.viewport(0, 0, b.width, b.height);
    gl.depthFunc(gl.LEQUAL);
    gl.clearColor(0.7, 0.7, 0.69, 1);
    // The sky covers every dot nothing else does, so colour is only cleared to spare the card reading the old one.
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    for (const o of this.list) if (o.seen) this.drawMoving(o, 'solid');
    this.levelPass();

    const k = camera.projectionMatrix.elements;
    const lens: [number, number, number, number] = [1 / k[0], 1 / k[5], camera.near, camera.far];
    gl.frontFace(gl.CCW);
    gl.disable(gl.CULL_FACE);
    gl.depthMask(false);
    if (this.skyPicture) {
      const p = card.use(S.SCREEN_VERTEX, S.SKY_FRAGMENT, '');
      gl.uniform4f(p.at.lens, lens[0], lens[1], this.skyPicture.squeezed ? 1 : 0, 0);
      card.picture(S.UNIT.map, this.skyPicture.texture);
      card.array(card.empty);
      this.cover();
    }
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.enable(gl.CULL_FACE);
    gl.enable(gl.POLYGON_OFFSET_FILL);
    this.stains();
    gl.disable(gl.POLYGON_OFFSET_FILL);
    for (const o of this.list) if (o.seen) this.drawMoving(o, 'clear');
    gl.disable(gl.CULL_FACE);
    this.overlays();

    if (b.frame !== b.flat.frame) {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, b.frame);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, b.flat.frame);
      gl.blitFramebuffer(0, 0, b.width, b.height, 0, 0, b.width, b.height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      gl.invalidateFramebuffer(gl.READ_FRAMEBUFFER, [gl.COLOR_ATTACHMENT0, gl.DEPTH_ATTACHMENT]);
    }
    this.finish(b, lens);
    if (timed && card.timer) {
      gl.endQuery(card.timer.TIME_ELAPSED_EXT);
      this.waiting = true;
    }
  }

  stats(): DisplayStats {
    const b = this.buffers;
    return { draws: this.draws, tris: this.tris, note: `${b?.width}×${b?.height}   ${this.level} quality${this.pace.cardMs ? `   ${this.pace.cardMs.toFixed(1)} ms on the card` : ''}` };
  }
  loop(frame: () => void): void {
    const next = (): void => {
      requestAnimationFrame(next);
      frame();
    };
    requestAnimationFrame(next);
  }
}

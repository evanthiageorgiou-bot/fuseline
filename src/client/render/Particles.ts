import {
  AdditiveBlending, CanvasTexture, DynamicDrawUsage, InstancedBufferAttribute, InstancedBufferGeometry, BufferAttribute, Mesh, MeshBasicNodeMaterial, NormalBlending,
  SRGBColorSpace, Vector3, type PerspectiveCamera, type Scene,
} from 'three/webgpu';
import { attribute, cameraPosition, cross, float, mix, normalize, positionGeometry, texture, uniform, uv, vec2, vec4 } from 'three/tsl';
import type { Vec3 } from '../../shared/math';
import { fbm, smooth } from './noise';

export enum Sprite {
  Soft = 0,
  Puff = 1,
  Flash = 2,
}

const quadGeometry = (): InstancedBufferGeometry => {
  const g = new InstancedBufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]), 3));
  g.setAttribute('normal', new BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]), 3));
  g.setAttribute('uv', new BufferAttribute(new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), 2));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  g.instanceCount = 0;
  return g;
};
const dyn = (n: number, size: number): InstancedBufferAttribute => {
  const a = new InstancedBufferAttribute(new Float32Array(n * size), size);
  a.setUsage(DynamicDrawUsage);
  return a;
};

/** Three-sprite atlas: soft dot, smoke puff, star-shaped muzzle flash. */
const makeAtlas = (): CanvasTexture => {
  const S = 128;
  const c = document.createElement('canvas');
  c.width = S * 3;
  c.height = S;
  const ctx = c.getContext('2d') as CanvasRenderingContext2D;
  const img = ctx.createImageData(S * 3, S);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S * 3; x++) {
      const u = ((x % S) + 0.5) / S;
      const v = (y + 0.5) / S;
      const d = Math.hypot(u - 0.5, v - 0.5) * 2;
      const kind = Math.floor(x / S);
      let a: number;
      if (kind === Sprite.Soft) a = Math.pow(Math.max(0, 1 - d), 1.6);
      else if (kind === Sprite.Puff) a = smooth(1, 0.25, d + (fbm(u, v, 5, 4, 60) - 0.5) * 0.9) * smooth(1, 0.8, d);
      else {
        const ang = Math.atan2(v - 0.5, u - 0.5);
        const spike = 0.35 + 0.65 * Math.pow(Math.abs(Math.cos(ang * 2.5 + 0.4)), 5) * (0.7 + 0.3 * Math.cos(ang * 3));
        a = Math.pow(Math.max(0, 1 - d / spike), 1.3);
      }
      const i = (y * S * 3 + x) * 4;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = 255;
      img.data[i + 3] = a * 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  return t;
};

interface P {
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  size: number; grow: number;
  r: number; g: number; b: number; a: number;
  rot: number; spin: number;
  life: number; max: number;
  gravity: number; drag: number;
  sprite: Sprite;
}
export interface EmitOptions {
  pos: Vec3;
  vel?: Vec3;
  size: number;
  grow?: number;
  color: readonly [number, number, number];
  alpha?: number;
  life: number;
  gravity?: number;
  drag?: number;
  sprite?: Sprite;
}

/**
 * One pooled billboard batch: a single draw call no matter how many particles are alive. It stays visible while empty, which
 * draws nothing but lets its shader be ready after a change of quality instead of stalling the first explosion.
 */
class Billboards {
  readonly mesh: Mesh;
  private readonly list: P[] = [];
  private readonly geo = quadGeometry();
  private readonly pos: InstancedBufferAttribute;
  private readonly col: InstancedBufferAttribute;
  private readonly misc: InstancedBufferAttribute;

  constructor(private readonly cap: number, atlas: CanvasTexture, additive: boolean, right: Vector3, up: Vector3) {
    this.pos = dyn(cap, 4);
    this.col = dyn(cap, 4);
    this.misc = dyn(cap, 2);
    this.geo.setAttribute('iPos', this.pos);
    this.geo.setAttribute('iCol', this.col);
    this.geo.setAttribute('iMisc', this.misc);
    const m = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false, blending: additive ? AdditiveBlending : NormalBlending, fog: !additive });
    const ip = attribute('iPos', 'vec4');
    const im = attribute('iMisc', 'vec2');
    const s = im.x.sin();
    const c = im.x.cos();
    const q = positionGeometry.xy;
    const corner = vec2(q.x.mul(c).sub(q.y.mul(s)), q.x.mul(s).add(q.y.mul(c))).mul(ip.w);
    m.positionNode = ip.xyz.add(uniform(right).mul(corner.x)).add(uniform(up).mul(corner.y));
    const col = attribute('iCol', 'vec4');
    const tex = texture(atlas, vec2(uv().x.add(im.y).div(3), uv().y));
    m.colorNode = vec4(col.rgb, col.a.mul(tex.a));
    this.mesh = new Mesh(this.geo, m);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = additive ? 20 : 10;
    this.mesh.userData = { flint: additive ? 'glow' : 'puffs', picture: atlas };
  }

  emit(o: EmitOptions): void {
    if (this.list.length >= this.cap) this.list.shift();
    const v = o.vel ?? { x: 0, y: 0, z: 0 };
    this.list.push({
      x: o.pos.x, y: o.pos.y, z: o.pos.z, vx: v.x, vy: v.y, vz: v.z, size: o.size, grow: o.grow ?? 0, r: o.color[0], g: o.color[1], b: o.color[2],
      a: o.alpha ?? 1, rot: Math.random() * 6.28, spin: (Math.random() - 0.5) * 1.2, life: 0, max: o.life, gravity: o.gravity ?? 0, drag: o.drag ?? 0, sprite: o.sprite ?? Sprite.Soft,
    });
  }

  clear(): void {
    this.list.length = 0;
  }
  update(dt: number, eye: Vec3, sorted: boolean): void {
    const { list } = this;
    for (let i = list.length - 1; i >= 0; i--) {
      const p = list[i];
      p.life += dt;
      if (p.life >= p.max) {
        list.splice(i, 1);
        continue;
      }
      const k = Math.exp(-p.drag * dt);
      p.vx *= k;
      p.vy = p.vy * k - p.gravity * dt;
      p.vz *= k;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;
      p.size += p.grow * dt;
      p.rot += p.spin * dt;
    }
    const d2 = (p: P): number => (p.x - eye.x) ** 2 + (p.y - eye.y) ** 2 + (p.z - eye.z) ** 2;
    if (sorted) list.sort((a, b) => d2(b) - d2(a));
    list.forEach((p, i) => {
      const t = p.life / p.max;
      // Quick fade in, long fade out.
      const fade = Math.min(1, t * 12) * (1 - t * t);
      this.pos.setXYZW(i, p.x, p.y, p.z, p.size);
      this.col.setXYZW(i, p.r, p.g, p.b, p.a * fade);
      this.misc.setXY(i, p.rot, p.sprite);
    });
    this.geo.instanceCount = list.length;
    this.pos.needsUpdate = this.col.needsUpdate = this.misc.needsUpdate = true;
  }
}

interface Streak {
  ax: number; ay: number; az: number;
  dx: number; dy: number; dz: number;
  /** Distance the head has travelled, total distance, speed and trail length. */
  at: number; total: number; speed: number; trail: number;
  width: number;
  color: readonly [number, number, number];
}

/** Camera-facing ribbons for bullet tracers. */
class Streaks {
  readonly mesh: Mesh;
  private readonly geo = quadGeometry();
  private readonly a: InstancedBufferAttribute;
  private readonly b: InstancedBufferAttribute;
  private readonly c: InstancedBufferAttribute;
  private list: Streak[] = [];

  constructor(private readonly cap: number) {
    this.a = dyn(cap, 4);
    this.b = dyn(cap, 3);
    this.c = dyn(cap, 3);
    this.geo.setAttribute('iA', this.a);
    this.geo.setAttribute('iB', this.b);
    this.geo.setAttribute('iC', this.c);
    const m = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false, blending: AdditiveBlending, fog: false });
    const a = attribute('iA', 'vec4');
    const b = attribute('iB', 'vec3');
    const p = mix(a.xyz, b, positionGeometry.y.add(0.5));
    const side = normalize(cross(b.sub(a.xyz), cameraPosition.sub(p)));
    m.positionNode = p.add(side.mul(positionGeometry.x).mul(a.w));
    const soft = float(1).sub(uv().x.sub(0.5).abs().mul(2));
    m.colorNode = vec4(attribute('iC', 'vec3'), soft.mul(uv().y));
    this.mesh = new Mesh(this.geo, m);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 21;
    this.mesh.userData.flint = 'streaks';
  }

  add(from: Vec3, to: Vec3, color: readonly [number, number, number], width: number, speed: number, trail: number): void {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dz = to.z - from.z;
    const total = Math.hypot(dx, dy, dz);
    if (total < 2 || this.list.length >= this.cap) return;
    this.list.push({ ax: from.x, ay: from.y, az: from.z, dx: dx / total, dy: dy / total, dz: dz / total, at: 0, total, speed, trail, width, color });
  }

  update(dt: number): void {
    this.list = this.list.filter((s) => {
      s.at += s.speed * dt;
      return s.at - s.trail < s.total;
    });
    this.list.forEach((s, i) => {
      const head = Math.min(s.at, s.total);
      const tail = Math.max(0, Math.min(s.at - s.trail, s.total));
      this.a.setXYZW(i, s.ax + s.dx * tail, s.ay + s.dy * tail, s.az + s.dz * tail, s.width);
      this.b.setXYZ(i, s.ax + s.dx * head, s.ay + s.dy * head, s.az + s.dz * head);
      this.c.setXYZ(i, ...s.color);
    });
    this.geo.instanceCount = this.list.length;
    this.a.needsUpdate = this.b.needsUpdate = this.c.needsUpdate = true;
  }
}

/** All transient particles. Three draw calls in total. */
export class Particles {
  readonly blend: Billboards;
  readonly glow: Billboards;
  readonly tracers = new Streaks(96);
  private readonly right = new Vector3(1, 0, 0);
  private readonly up = new Vector3(0, 1, 0);

  constructor(scene: Scene) {
    const atlas = makeAtlas();
    this.blend = new Billboards(420, atlas, false, this.right, this.up);
    this.glow = new Billboards(420, atlas, true, this.right, this.up);
    scene.add(this.blend.mesh, this.glow.mesh, this.tracers.mesh);
  }

  clear(): void {
    this.blend.clear();
    this.glow.clear();
  }
  update(dt: number, camera: PerspectiveCamera): void {
    camera.matrixWorld.extractBasis(this.right, this.up, new Vector3());
    this.blend.update(dt, camera.position, true);
    this.glow.update(dt, camera.position, false);
    this.tracers.update(dt);
  }
}

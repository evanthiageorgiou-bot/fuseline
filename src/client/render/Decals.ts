import { CanvasTexture, InstancedBufferAttribute, InstancedMesh, Matrix4, MeshStandardNodeMaterial, PlaneGeometry, Quaternion, SRGBColorSpace, Vector3, type Scene } from 'three/webgpu';
import { attribute, texture, uv, vec2 } from 'three/tsl';
import { cross, dot, norm, scale, sub, v3, type Vec3 } from '../../shared/math';
import type { PhysicsWorld } from '../../shared/sim/physics';
import { fbm, smooth } from './noise';
import { windowHoles } from './WallSegments';

export type DecalKind = 'bullet' | 'scorch' | 'blood';

const paint = (kind: DecalKind): CanvasTexture => {
  const S = 128;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const ctx = c.getContext('2d') as CanvasRenderingContext2D;
  const img = ctx.createImageData(S, S);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const u = (x + 0.5) / S;
      const v = (y + 0.5) / S;
      const n = fbm(u, v, 6, 4, kind === 'blood' ? 72 : 71);
      const d = Math.hypot(u - 0.5, v - 0.5) * 2 + (n - 0.5) * (kind === 'bullet' ? 0.35 : 0.8);
      let rgb = [18, 16, 14];
      let a = 0;
      if (kind === 'bullet') {
        const hole = smooth(0.3, 0.2, d);
        const rim = smooth(0.72, 0.35, d) * (1 - hole);
        rgb = hole > 0.4 ? [16, 14, 12] : [176, 166, 150];
        a = Math.max(hole, rim * 0.75);
      } else if (kind === 'scorch') a = smooth(1, 0.1, d) * 0.85;
      else {
        rgb = [74, 8, 6];
        a = smooth(0.62, 0.45, d) * 0.85;
      }
      a *= smooth(1, 0.9, Math.hypot(u - 0.5, v - 0.5) * 2);
      img.data.set([...rgb, a * 255], (y * S + x) * 4);
    }
  }
  ctx.putImageData(img, 0, 0);
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  t.generateMipmaps = true;
  return t;
};

/** Ring buffers of surface-aligned quads: the oldest mark is recycled first. Each quad is trimmed where its surface ends. */
export class Decals {
  private readonly pools: Record<DecalKind, { mesh: InstancedMesh; crop: InstancedBufferAttribute; turn: InstancedBufferAttribute; next: number; cap: number }>;
  private readonly m = new Matrix4();
  private readonly q = new Quaternion();
  private readonly basis = new Matrix4();

  constructor(scene: Scene, public phys: PhysicsWorld) {
    const make = (kind: DecalKind, cap: number) => {
      const mat = new MeshStandardNodeMaterial({ transparent: true, depthWrite: false, roughness: kind === 'blood' ? 0.35 : 0.95, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 });
      // The quad covers only the part that fits; `crop` maps it back to the matching part of the picture, then `turn` spins that.
      const geo = new PlaneGeometry(1, 1);
      const crop = new InstancedBufferAttribute(new Float32Array(cap * 4), 4);
      const turn = new InstancedBufferAttribute(new Float32Array(cap * 2), 2);
      geo.setAttribute('crop', crop);
      geo.setAttribute('turn', turn);
      const c = attribute('crop', 'vec4');
      const r = attribute('turn', 'vec2');
      const p = c.xy.add(uv().mul(c.zw)).sub(0.5);
      const picture = paint(kind);
      const image = texture(picture, vec2(p.x.mul(r.x).sub(p.y.mul(r.y)), p.x.mul(r.y).add(p.y.mul(r.x))).add(0.5));
      mat.colorNode = image.rgb;
      mat.opacityNode = image.a;
      const mesh = new InstancedMesh(geo, mat, cap);
      mesh.count = 0;
      mesh.visible = false;
      mesh.frustumCulled = false;
      mesh.receiveShadow = true;
      mesh.renderOrder = 2;
      mesh.userData.flint = 'marks';
      mesh.userData.picture = picture;
      scene.add(mesh);
      return { mesh, crop, turn, next: 0, cap };
    };
    this.pools = { bullet: make('bullet', 256), scorch: make('scorch', 24), blood: make('blood', 64) };
  }

  /** How far the surface runs from `o` along `d`, up to `max`: stops at outer edges, inner corners and anything standing on it. */
  private reach(o: Vec3, d: Vec3, n: Vec3, max: number): number {
    const lift = 0.02;
    const from = v3(o.x + n.x * lift, o.y + n.y * lift, o.z + n.z * lift);
    const wall = this.phys.raycast(from, d, max);
    let hi = wall ? wall.t : max;
    const back = scale(n, -1);
    const flat = (t: number): boolean => {
      const hit = this.phys.raycast(v3(from.x + d.x * t, from.y + d.y * t, from.z + d.z * t), back, lift + 0.03);
      return hit !== null && dot(hit.normal, n) > 0.98;
    };
    if (flat(hi - 0.002)) return hi;
    let lo = 0;
    for (let i = 0; i < 6; i++) {
      const mid = (lo + hi) / 2;
      if (flat(mid)) lo = mid;
      else hi = mid;
    }
    return lo;
  }

  add(kind: DecalKind, pos: Vec3, normal: Vec3, size: number): void {
    const p = this.pools[kind];
    const n = norm(normal);
    // Square to the world, so edges of walls and crates cut straight across it.
    const t = Math.abs(n.y) > 0.99 ? v3(1, 0, 0) : norm(cross(v3(0, 1, 0), n));
    const b = cross(n, t);
    const half = size / 2;
    const right = this.reach(pos, t, n, half);
    const left = this.reach(pos, scale(t, -1), n, half);
    const up = this.reach(pos, b, n, half);
    const down = this.reach(pos, scale(b, -1), n, half);
    if (right + left < 0.004 || up + down < 0.004) return;
    // Collision is flat across window openings; the glass you see sits deeper.
    const hole = windowHoles(this.phys.map).find((h) => {
      const d = sub(pos, h.center);
      return dot(h.normal, n) > 0.99 && Math.abs(dot(d, n)) < 0.05 && Math.abs(dot(d, t)) < h.w / 2 && Math.abs(d.y) < h.h / 2;
    });
    const lift = 0.004 - (hole ? hole.depth - 0.05 : 0);
    const x = (right - left) / 2;
    const y = (up - down) / 2;
    this.basis.makeBasis(new Vector3(t.x, t.y, t.z), new Vector3(b.x, b.y, b.z), new Vector3(n.x, n.y, n.z));
    this.q.setFromRotationMatrix(this.basis);
    this.m.compose(
      new Vector3(pos.x + t.x * x + b.x * y + n.x * lift, pos.y + t.y * x + b.y * y + n.y * lift, pos.z + t.z * x + b.z * y + n.z * lift),
      this.q, new Vector3(right + left, up + down, 1),
    );
    const a = Math.random() * Math.PI * 2;
    p.crop.setXYZW(p.next, 0.5 - left / size, 0.5 - down / size, (right + left) / size, (up + down) / size);
    p.turn.setXY(p.next, Math.cos(a), Math.sin(a));
    p.crop.needsUpdate = p.turn.needsUpdate = true;
    p.mesh.setMatrixAt(p.next, this.m);
    p.next = (p.next + 1) % p.cap;
    p.mesh.count = Math.min(p.cap, Math.max(p.mesh.count, p.next || p.cap));
    p.mesh.visible = true;
    p.mesh.instanceMatrix.needsUpdate = true;
  }

  clear(): void {
    for (const p of Object.values(this.pools)) {
      p.next = 0;
      p.mesh.count = 0;
      p.mesh.visible = false;
    }
  }
}

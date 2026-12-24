import {
  BoxGeometry, BufferAttribute, CapsuleGeometry, CylinderGeometry, Euler, ExtrudeGeometry, Matrix4, Quaternion, Shape, SphereGeometry, TorusGeometry, Vector3,
  type BufferGeometry,
} from 'three/webgpu';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/** Look of one part: linear colour, roughness, metalness. */
export interface Finish {
  color: [number, number, number];
  rough: number;
  metal: number;
}
export const FINISH = {
  steel: { color: [0.2, 0.2, 0.21], rough: 0.36, metal: 1 },
  dark: { color: [0.075, 0.077, 0.082], rough: 0.46, metal: 0.85 },
  polymer: { color: [0.028, 0.029, 0.031], rough: 0.68, metal: 0 },
  tan: { color: [0.24, 0.17, 0.1], rough: 0.7, metal: 0 },
  wood: { color: [0.24, 0.095, 0.035], rough: 0.42, metal: 0 },
  brass: { color: [0.75, 0.5, 0.2], rough: 0.3, metal: 1 },
  blade: { color: [0.55, 0.56, 0.58], rough: 0.2, metal: 1 },
  olive: { color: [0.085, 0.1, 0.05], rough: 0.6, metal: 0.1 },
  grey: { color: [0.3, 0.31, 0.32], rough: 0.5, metal: 0.5 },
  red: { color: [0.55, 0.03, 0.02], rough: 0.5, metal: 0 },
  glove: { color: [0.045, 0.043, 0.04], rough: 0.85, metal: 0 },
  gloveTan: { color: [0.2, 0.145, 0.09], rough: 0.85, metal: 0 },
} satisfies Record<string, Finish>;

type Rot = [number, number, number];
type At = [number, number, number];

/** Assembles primitives into one geometry carrying per-vertex colour and PBR values, so a whole gun is one draw call. */
export class PartBuilder {
  /** 'high' for the first-person view, 'mid' for characters, 'low' for guns in other players' hands. */
  constructor(private readonly detail: 'high' | 'mid' | 'low' = 'high') {}
  private readonly parts: BufferGeometry[] = [];

  add(g: BufferGeometry, at: At, f: Finish, rot: Rot = [0, 0, 0], scale: At = [1, 1, 1]): this {
    const geo = g.index ? g.toNonIndexed() : g;
    geo.applyMatrix4(new Matrix4().compose(new Vector3(...at), new Quaternion().setFromEuler(new Euler(...rot)), new Vector3(...scale)));
    const n = geo.getAttribute('position').count;
    const col = new Float32Array(n * 3);
    const pbr = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
      col.set(f.color, i * 3);
      pbr[i * 2] = f.rough;
      pbr[i * 2 + 1] = f.metal;
    }
    geo.setAttribute('color', new BufferAttribute(col, 3));
    geo.setAttribute('pbr', new BufferAttribute(pbr, 2));
    geo.deleteAttribute('uv');
    this.parts.push(geo);
    return this;
  }
  private round(n: number): number {
    return this.detail === 'high' ? n : Math.max(6, Math.round(n * (this.detail === 'mid' ? 0.6 : 0.4)));
  }
  /** Rounded box: width, height, depth. */
  box(w: number, h: number, d: number, at: At, f: Finish, rot?: Rot, bevel = 0.0025): this {
    const r = Math.min(bevel, w / 2.2, h / 2.2, d / 2.2);
    return this.add(r > 0.0004 && this.detail !== 'low' ? new RoundedBoxGeometry(w, h, d, this.detail === 'high' ? 2 : 1, r) : new BoxGeometry(w, h, d), at, f, rot);
  }
  /** Cylinder along Z. */
  tube(r: number, l: number, at: At, f: Finish, r2 = r, seg = 18): this {
    return this.add(new CylinderGeometry(r2, r, l, this.round(seg)), at, f, [-Math.PI / 2, 0, 0]);
  }
  cyl(r: number, l: number, at: At, f: Finish, rot?: Rot, seg = 18): this {
    return this.add(new CylinderGeometry(r, r, l, this.round(seg)), at, f, rot);
  }
  ball(r: number, at: At, f: Finish, scale?: At): this {
    return this.add(new SphereGeometry(r, this.round(18), this.round(12)), at, f, undefined, scale);
  }
  capsule(r: number, l: number, at: At, f: Finish, rot?: Rot, scale?: At): this {
    return this.add(new CapsuleGeometry(r, l, this.detail === 'high' ? 5 : 2, this.round(12)), at, f, rot, scale);
  }
  ring(r: number, t: number, at: At, f: Finish, rot?: Rot): this {
    return this.add(new TorusGeometry(r, t, this.detail === 'high' ? 8 : 4, this.round(20)), at, f, rot);
  }
  /** Extruded side profile given as [z, y] points, centred on x. */
  profile(points: Array<[number, number]>, width: number, at: At, f: Finish, bevel = 0.002): this {
    if (this.detail === 'low') bevel = 0;
    const s = new Shape();
    points.forEach(([z, y], i) => (i ? s.lineTo(-z, y) : s.moveTo(-z, y)));
    s.closePath();
    const g = new ExtrudeGeometry(s, { depth: Math.max(0.0005, width - bevel * 2), bevelEnabled: bevel > 0, bevelThickness: bevel, bevelSize: bevel, bevelSegments: this.detail === 'high' ? 2 : 1, curveSegments: 6 });
    g.translate(0, 0, -(width - bevel * 2) / 2);
    // Shape X maps to -Z, extrusion to X.
    g.rotateY(Math.PI / 2);
    return this.add(g, at, f);
  }
  build(): BufferGeometry {
    const g = mergeGeometries(this.parts, false);
    if (!g) throw new Error('Part merge failed: mismatched attributes');
    return g;
  }
}

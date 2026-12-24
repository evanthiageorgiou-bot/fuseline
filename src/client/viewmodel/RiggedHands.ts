import { Bone, Euler, Group, Matrix4, Mesh, MeshStandardNodeMaterial, Quaternion, Vector3, type Object3D } from 'three/webgpu';
import { float, mix, mx_noise_float, normalGeometry, positionGeometry, positionLocal, smoothstep, vec3 } from 'three/tsl';
import { WeaponId } from '../../shared/config/weapons';
import { Team } from '../../shared/types';
import type { AssetLoader } from '../assets/AssetLoader';
import { setPaint } from '../render/Paint';
import { FINISH as F, PartBuilder, type Finish } from './PartBuilder';
import { toViewMaterial, viewAmbient, viewMaterial } from './WeaponModels';

type V = [number, number, number];
/** One hand on one weapon. Curls are degrees per joint: knuckle, middle, tip. */
interface Grip {
  /** Offset of the palm centre from the weapon's hand point. */
  at: V;
  /** Direction the straight fingers would point, and the direction the palm faces. */
  fingers: V;
  palm: V;
  index: V;
  rest: V;
  /** Extra curl per finger from middle to little. */
  fan?: number;
  /** Thumb: base swing toward the palm, base bend, middle, tip. */
  thumb: [number, number, number, number];
}
interface GripPair {
  right: Grip;
  left?: Grip;
}

const TRIGGER: Grip = { at: [0.018, 0.0, 0.012], fingers: [0.05, -0.28, -1], palm: [-1, 0, 0], index: [14, 42, 26], rest: [74, 98, 58], fan: 3, thumb: [18, 8, 22, 18] };
const CUP: Grip = { at: [0, -0.034, 0.0], fingers: [0.75, 0.1, -0.62], palm: [0.1, 1, 0.05], index: [50, 52, 32], rest: [52, 56, 34], fan: 2, thumb: [-6, 4, 14, 10] };
const BALL: Grip = { at: [0.028, -0.004, 0.012], fingers: [0.1, 0.25, -1], palm: [-1, 0.05, 0], index: [42, 52, 30], rest: [44, 56, 32], fan: 2, thumb: [24, 12, 24, 20] };
export const GRIPS: Partial<Record<WeaponId, GripPair>> = {
  [WeaponId.Rifle]: { right: { ...TRIGGER, at: [0.017, 0.004, 0.02] }, left: CUP },
  [WeaponId.Smg]: { right: TRIGGER, left: { at: [-0.016, 0, 0.004], fingers: [0.1, -0.12, -1], palm: [1, 0, 0], index: [72, 98, 56], rest: [76, 102, 58], fan: 2, thumb: [10, 4, 16, 12] } },
  [WeaponId.Pistol]: { right: TRIGGER, left: { at: [-0.03, 0.002, 0.004], fingers: [0.25, -0.34, -1], palm: [1, 0.05, 0.1], index: [58, 70, 34], rest: [60, 72, 36], fan: 2, thumb: [-4, 2, 10, 8] } },
  [WeaponId.Knife]: { right: { ...TRIGGER, at: [0.016, 0, 0.004], fingers: [0.15, -0.95, -0.35], index: [64, 88, 46], thumb: [22, 14, 30, 20] } },
  [WeaponId.Bomb]: { right: { ...BALL, at: [0.012, 0, 0] }, left: { ...BALL, at: [-0.012, 0, 0], palm: [1, 0.05, 0], fingers: [-0.1, 0.25, -1] } },
};

const FINGERS = ['index', 'middle', 'ring', 'pinky'] as const;
const rad = Math.PI / 180;

/** Tactical glove: knitted back, leather palm, moulded knuckle guard. Painted from the rest shape, so it needs no textures. */
const gloveMaterial = (side: 1 | -1, team: Team): MeshStandardNodeMaterial => {
  const m = new MeshStandardNodeMaterial();
  const p = positionGeometry;
  const tan = team === Team.T;
  const back = normalGeometry.x.mul(side);
  const palm = smoothstep(0.05, 0.4, back.negate());
  const weave = p.y.mul(1500).sin().mul(p.z.mul(1500).sin()).mul(0.5).add(0.5);
  const grain = mx_noise_float(p.mul(260)).mul(0.5).add(0.5);
  const guard = smoothstep(0.55, 0.8, back).mul(smoothstep(0.013, 0.009, p.y.add(0.03).abs()));
  const strap = smoothstep(0.009, 0.007, p.y.sub(0.058).abs());
  const knit = tan ? vec3(0.13, 0.095, 0.058) : vec3(0.028, 0.032, 0.038);
  const hide = tan ? vec3(0.052, 0.033, 0.019) : vec3(0.009, 0.0095, 0.011);
  const hard = vec3(0.011, 0.011, 0.012);
  m.colorNode = mix(mix(knit.mul(weave.mul(0.5).add(0.6)), hide.mul(grain.mul(0.7).add(0.65)), palm), hard, guard.max(strap));
  m.userData.tint = tan ? [0.085, 0.06, 0.036] : [0.021, 0.023, 0.027];
  m.roughnessNode = mix(mix(float(0.95), grain.mul(0.2).add(0.74), palm), float(0.42), guard.max(strap));
  m.aoNode = viewAmbient;
  setPaint(m, { side, needs: ['HELD', 'GLOVE', ...(tan ? ['TAN'] : [])] });
  // Fabric thickness over the bare hand, more on the guard and strap.
  m.positionNode = positionLocal.add(normalGeometry.mul(guard.mul(0.0022).add(strap.mul(0.0014)).add(0.0009)));
  return m;
};

class Hand {
  readonly root = new Group();
  private readonly bones = new Map<string, { bone: Object3D; rest: Quaternion }>();
  private readonly holder = new Group();
  private readonly wrist = new Vector3();
  private readonly q = new Quaternion();
  private readonly e = new Euler();

  constructor(model: Group, private readonly side: 1 | -1, team: Team) {
    this.root.add(this.holder);
    this.holder.add(model);
    model.updateMatrixWorld(true);
    model.traverse((o) => {
      if (o instanceof Mesh) {
        o.material = gloveMaterial(side, team);
        o.frustumCulled = false;
        o.castShadow = false;
      }
    });
    const get = (n: string): Object3D => {
      const b = model.getObjectByName(n);
      if (!b) throw new Error(`Hand model has no ${n} joint`);
      return b;
    };
    // The file stores every joint flat. Chain them so bending a knuckle carries the fingertip along.
    const wrist = get('wrist');
    const chain = (names: string[]): void => {
      let parent = wrist;
      for (const n of names) {
        const b = get(n);
        parent.attach(b);
        parent = b;
      }
    };
    for (const f of FINGERS) chain(['metacarpal', 'phalanx-proximal', 'phalanx-intermediate', 'phalanx-distal', 'tip'].map((j) => `${f}-finger-${j}`));
    chain(['metacarpal', 'phalanx-proximal', 'phalanx-distal', 'tip'].map((j) => `thumb-${j}`));
    model.traverse((o) => {
      if (o instanceof Bone || o.name.includes('phalanx') || o.name.includes('metacarpal')) this.bones.set(o.name, { bone: o, rest: o.quaternion.clone() });
    });
    wrist.getWorldPosition(this.wrist);
  }

  private bend(name: string, x: number, y = 0): void {
    const b = this.bones.get(name);
    if (b) b.bone.quaternion.copy(b.rest).multiply(this.q.setFromEuler(this.e.set(-x * rad, y * rad, 0)));
  }

  pose(g: Grip): void {
    FINGERS.forEach((f, i) => {
      const [a, b, c] = i === 0 ? g.index : g.rest;
      const more = i === 0 ? 0 : (g.fan ?? 0) * (i - 1);
      this.bend(`${f}-finger-phalanx-proximal`, a + more);
      this.bend(`${f}-finger-phalanx-intermediate`, b + more);
      this.bend(`${f}-finger-phalanx-distal`, c);
    });
    const [swing, base, mid, tip] = g.thumb;
    this.bend('thumb-metacarpal', base, swing * this.side);
    this.bend('thumb-phalanx-proximal', mid);
    this.bend('thumb-phalanx-distal', tip);
    // Rest pose: fingers along -Y, palm facing -X on the right hand and +X on the left.
    const basis = (f: Vector3, p: Vector3): Matrix4 => {
      const y = f.clone().normalize().negate();
      const x = p.clone().addScaledVector(y, -p.dot(y)).normalize();
      return new Matrix4().makeBasis(x, y, x.clone().cross(y));
    };
    const rest = basis(new Vector3(0, -1, 0), new Vector3(-this.side, 0, 0));
    const want = basis(new Vector3(...g.fingers), new Vector3(...g.palm));
    this.holder.quaternion.setFromRotationMatrix(want.multiply(rest.invert()));
    // Palm centre of the rest pose lands on the grip point.
    this.holder.position.set(...g.at).sub(new Vector3(this.side * 0.004, 0.004, 0.012).applyQuaternion(this.holder.quaternion));
  }

  wristPoint(out: Vector3): Vector3 {
    return out.copy(this.wrist).applyMatrix4(this.holder.matrixWorld);
  }
}

/** Off-screen elbow positions in rig space. Two-handed pistol grips tuck them in and down, so less sleeve crosses the view. */
const ELBOWS: { r: V; l: V } = { r: [0.27, -0.44, 0.3], l: [-0.3, -0.44, 0.12] };
const PISTOL_ELBOWS: { r: V; l: V } = { r: [0.27, -0.52, 0.06], l: [-0.16, -0.54, 0.02] };

/** First-person arms: finger-jointed gloves on the sleeves of whichever character the team uses. */
export class RiggedHands {
  readonly right = new Group();
  readonly left = new Group();
  private readonly hands: { r: Hand; l: Hand };
  private readonly arms: { r: Group; l: Group };
  private readonly a = new Vector3();
  private elbows = ELBOWS;

  private constructor(rig: Object3D, r: Hand, l: Hand, sleeves: { r: Mesh | null; l: Mesh | null }, team: Team) {
    this.hands = { r, l };
    this.right.add(r.root);
    this.left.add(l.root);
    this.arms = { r: sleeveArm(sleeves.r, team), l: sleeveArm(sleeves.l, team) };
    rig.add(this.arms.r, this.arms.l);
  }

  static async load(assets: AssetLoader, rig: Object3D, team: Team): Promise<RiggedHands | null> {
    const { hands, characters } = assets.manifest;
    const [l, r, body] = await Promise.all([assets.model(hands?.left), assets.model(hands?.right), assets.model(characters?.[team === Team.T ? 'T' : 'CT'])]);
    if (!l || !r) return null;
    const scene = body?.instantiate();
    scene?.updateMatrixWorld(true);
    const sleeve = (n: string): Mesh | null => {
      const m = scene?.getObjectByName(n);
      if (!scene || !(m instanceof Mesh)) return null;
      const at = (b: string): Vector3 => scene.getObjectByName(b)?.getWorldPosition(new Vector3()) ?? new Vector3();
      const s = n.endsWith('R') ? 'Right' : 'Left';
      const wrist = at(`${s}Hand`);
      const elbow = at(`${s}ForeArm`);
      // Bring the rest-pose arm to the origin with the elbow toward +Z.
      const turn = new Matrix4().makeRotationFromQuaternion(new Quaternion().setFromUnitVectors(elbow.sub(wrist).normalize(), new Vector3(0, 0, 1)));
      const out = new Mesh(m.geometry, toViewMaterial(m.material));
      out.matrixAutoUpdate = false;
      out.matrix.copy(turn).multiply(new Matrix4().makeTranslation(-wrist.x, -wrist.y, -wrist.z)).multiply(m.matrixWorld);
      return out;
    };
    try {
      return new RiggedHands(rig, new Hand(r.instantiate(), 1, team), new Hand(l.instantiate(), -1, team), { r: sleeve('sleeveR'), l: sleeve('sleeveL') }, team);
    } catch (e) {
      console.warn('[assets] hand model unusable, using fallback:', e);
      return null;
    }
  }

  setGrip(id: WeaponId): void {
    const g = GRIPS[id] ?? { right: BALL };
    this.elbows = id === WeaponId.Pistol ? PISTOL_ELBOWS : ELBOWS;
    this.hands.r.pose(g.right);
    if (g.left) this.hands.l.pose(g.left);
  }

  /** Points each forearm from its wrist to an off-screen elbow. Call after the weapon transform is final. */
  update(rig: Object3D, showLeft: boolean): void {
    this.arms.r.visible = this.right.visible;
    this.aim(rig, this.arms.r, this.hands.r, this.elbows.r);
    this.arms.l.visible = this.left.visible = showLeft;
    if (showLeft) this.aim(rig, this.arms.l, this.hands.l, this.elbows.l);
  }
  private aim(rig: Object3D, arm: Group, hand: Hand, elbow: V): void {
    hand.root.updateWorldMatrix(true, true);
    rig.worldToLocal(hand.wristPoint(this.a));
    arm.position.copy(this.a);
    arm.quaternion.setFromUnitVectors(new Vector3(0, 0, 1), new Vector3(...elbow).sub(this.a).normalize());
  }
  dispose(): void {
    for (const o of [this.right, this.left, this.arms.r, this.arms.l]) o.removeFromParent();
  }
}

/** Sleeve with a glove cuff over its open end. Falls back to a plain tube when the character has no sleeve mesh. */
const sleeveArm = (sleeve: Mesh | null, team: Team): Group => {
  const g = new Group();
  const glove = team === Team.T ? F.gloveTan : F.glove;
  const p = new PartBuilder();
  const cloth: Finish = { color: team === Team.T ? [0.16, 0.1, 0.052] : [0.03, 0.04, 0.056], rough: 0.95, metal: 0 };
  const strap: Finish = { color: [0.012, 0.012, 0.013], rough: 0.8, metal: 0 };
  // Glove gauntlet: ribbed knit, then a strap with its tab and buckle, so the wrist has a shape instead of a smooth tube.
  p.tube(0.0295, 0.05, [0, 0, 0.002], glove, 0.0232, 20);
  for (let i = 0; i < 4; i++) p.ring(0.0245 + i * 0.00125, 0.0013, [0, 0, -0.012 + i * 0.0065], glove);
  p.tube(0.0308, 0.014, [0, 0, 0.018], strap, 0.0304, 20);
  p.box(0.024, 0.004, 0.0125, [0, 0.0306, 0.018], strap, undefined, 0.0015).box(0.006, 0.0052, 0.0165, [0.014, 0.0288, 0.018], F.dark, [0, 0, -0.35], 0.001);
  // Rolled sleeve hem with a stitched band behind it.
  p.ring(0.0312, 0.002, [0, 0, 0.034], cloth).tube(0.0328, 0.018, [0, 0, 0.043], cloth, 0.0318, 22).ring(0.0328, 0.0011, [0, 0, 0.052], cloth);
  if (!sleeve) p.tube(0.052, 0.3, [0, 0, 0.17], { color: team === Team.T ? [0.21, 0.125, 0.062] : [0.05, 0.062, 0.076], rough: 0.92, metal: 0 }, 0.035, 16);
  const cuff = new Mesh(p.build(), viewMaterial);
  g.add(cuff);
  if (sleeve) {
    // Tighter toward the wrist than the third-person sleeve, which is cut to be seen from metres away.
    const fit = new Group();
    fit.scale.set(0.7, 0.7, 1);
    fit.position.z = 0.036;
    fit.add(sleeve);
    g.add(fit);
  }
  g.traverse((o) => {
    o.receiveShadow = true;
    o.frustumCulled = false;
  });
  return g;
};

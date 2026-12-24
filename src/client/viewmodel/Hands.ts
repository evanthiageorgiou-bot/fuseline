import { CapsuleGeometry, Euler, Group, Mesh, Quaternion, Vector3, type Object3D } from 'three/webgpu';
import { WeaponId } from '../../shared/config/weapons';
import { Team } from '../../shared/types';
import { FINISH as F, PartBuilder, type Finish } from './PartBuilder';
import { viewMaterial } from './WeaponModels';

type V = [number, number, number];
const segment = (p: PartBuilder, a: V, b: V, r: number, f: Finish): void => {
  const va = new Vector3(...a);
  const vb = new Vector3(...b);
  const d = vb.clone().sub(va);
  const q = new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), d.clone().normalize());
  const e = new Euler().setFromQuaternion(q);
  const m = va.add(vb).multiplyScalar(0.5);
  p.add(new CapsuleGeometry(r, d.length(), 4, 10), [m.x, m.y, m.z], f, [e.x, e.y, e.z]);
};

/** Gloved hand wrapped around a pistol grip; origin at the middle of the grip. */
const gripHand = (f: Finish): PartBuilder => {
  const p = new PartBuilder();
  p.box(0.03, 0.082, 0.062, [0.017, -0.004, 0.022], f, [0.22, 0, 0.05], 0.014);
  p.box(0.05, 0.07, 0.03, [0.006, 0.004, 0.042], f, [0.22, 0, 0], 0.013);
  for (let i = 0; i < 3; i++) {
    const y = 0.006 - i * 0.021;
    const z = i * 0.005;
    segment(p, [0.024, y, 0.006 + z], [0.021, y - 0.002, -0.026 + z], 0.0098, f);
    segment(p, [0.021, y - 0.002, -0.026 + z], [-0.013, y - 0.003, -0.029 + z], 0.0095, f);
    segment(p, [-0.013, y - 0.003, -0.029 + z], [-0.021, y - 0.002, -0.004 + z], 0.009, f);
  }
  // Trigger finger and thumb.
  segment(p, [0.024, 0.028, 0.004], [0.021, 0.029, -0.034], 0.0094, f);
  segment(p, [0.021, 0.029, -0.034], [0.006, 0.026, -0.05], 0.0085, f);
  segment(p, [-0.004, 0.034, 0.04], [-0.022, 0.034, 0.018], 0.0112, f);
  segment(p, [-0.022, 0.034, 0.018], [-0.022, 0.032, -0.014], 0.0098, f);
  return p;
};
/** Off hand for pistols: mirrored grip, fingers laid over the firing hand. */
const wrapHand = (f: Finish): PartBuilder => {
  const p = new PartBuilder();
  p.box(0.028, 0.076, 0.066, [-0.027, -0.008, 0.012], f, [0.22, 0, -0.08], 0.013);
  p.box(0.04, 0.06, 0.03, [-0.022, -0.016, 0.04], f, [0.22, 0.3, 0], 0.013);
  for (let i = 0; i < 4; i++) {
    const y = 0.014 - i * 0.02;
    const z = i * 0.005;
    segment(p, [-0.033, y, -0.006 + z], [-0.026, y - 0.004, -0.04 + z], 0.0098, f);
    segment(p, [-0.026, y - 0.004, -0.04 + z], [0.012, y - 0.007, -0.046 + z], 0.0094, f);
    segment(p, [0.012, y - 0.007, -0.046 + z], [0.034, y - 0.007, -0.028 + z], 0.0088, f);
  }
  segment(p, [-0.026, 0.026, 0.026], [-0.027, 0.04, -0.004], 0.0112, f);
  segment(p, [-0.027, 0.04, -0.004], [-0.024, 0.042, -0.034], 0.0096, f);
  return p;
};
/** Support hand cupping a handguard from below and to the left. */
const supportHand = (f: Finish): PartBuilder => {
  const p = new PartBuilder();
  p.box(0.06, 0.028, 0.086, [-0.006, -0.018, 0.004], f, [0, 0, -0.18], 0.013);
  for (let i = 0; i < 4; i++) {
    const z = -0.034 + i * 0.022;
    segment(p, [0.018, -0.018, z], [0.032, 0.008, z - 0.002], 0.0096, f);
    segment(p, [0.032, 0.008, z - 0.002], [0.026, 0.034, z - 0.003], 0.0088, f);
  }
  segment(p, [-0.026, -0.01, 0.026], [-0.034, 0.016, 0.004], 0.0115, f);
  segment(p, [-0.034, 0.016, 0.004], [-0.031, 0.032, -0.022], 0.0098, f);
  return p;
};
/** Sleeve and cuff, wrist at the origin, elbow toward +Z. */
const forearm = (sleeve: Finish, glove: Finish): PartBuilder =>
  new PartBuilder()
    .tube(0.031, 0.05, [0, 0, 0.03], glove, 0.028, 16)
    .ring(0.0325, 0.005, [0, 0, 0.054], glove)
    .tube(0.052, 0.3, [0, 0, 0.2], sleeve, 0.037, 16)
    .ring(0.038, 0.004, [0, 0, 0.064], sleeve)
    .ring(0.043, 0.0035, [0, 0, 0.12], sleeve)
    .ring(0.047, 0.003, [0, 0, 0.18], sleeve);

const SLEEVE: Record<number, Finish> = {
  [Team.T]: { color: [0.21, 0.125, 0.062], rough: 0.92, metal: 0 },
  [Team.CT]: { color: [0.05, 0.062, 0.076], rough: 0.92, metal: 0 },
};

const meshOf = (p: PartBuilder): Mesh => {
  const m = new Mesh(p.build(), viewMaterial);
  m.receiveShadow = true;
  m.frustumCulled = false;
  return m;
};

/** Fallback first-person arms: four meshes posed procedurally from wrist and elbow positions. */
export class Hands {
  readonly right = new Group();
  readonly left = new Group();
  private readonly armR: Mesh;
  private readonly armL: Mesh;
  private readonly support: Mesh;
  private readonly wrap: Mesh;
  private readonly a = new Vector3();

  constructor(rig: Object3D, team: Team) {
    const glove = team === Team.T ? F.gloveTan : F.glove;
    const sleeve = SLEEVE[team] ?? SLEEVE[Team.CT];
    this.right.add(meshOf(gripHand(glove)));
    this.support = meshOf(supportHand(glove));
    this.wrap = meshOf(wrapHand(glove));
    this.left.add(this.support, this.wrap);
    this.armR = meshOf(forearm(sleeve, glove));
    this.armL = meshOf(forearm(sleeve, glove));
    rig.add(this.armR, this.armL);
  }

  /** Chooses the off-hand shape for the weapon in use. */
  setGrip(id: WeaponId): void {
    const on = id === WeaponId.Pistol;
    this.wrap.visible = on;
    this.support.visible = !on;
  }
  /** Points each forearm from its wrist to an off-screen elbow. Call after the weapon transform is final. */
  update(rig: Object3D, showLeft: boolean): void {
    this.pose(rig, this.armR, this.right, [0.012, -0.012, 0.055], [0.3, -0.42, 0.24]);
    this.armR.visible = this.right.visible;
    this.armL.visible = this.left.visible = showLeft;
    if (showLeft) this.pose(rig, this.armL, this.left, [-0.022, -0.026, 0.045], [-0.3, -0.44, 0.1]);
  }
  dispose(): void {
    for (const o of [this.right, this.left, this.armR, this.armL]) o.removeFromParent();
  }
  private pose(rig: Object3D, arm: Mesh, hand: Group, wrist: V, elbow: V): void {
    hand.updateWorldMatrix(true, false);
    this.a.set(...wrist).applyMatrix4(hand.matrixWorld);
    rig.worldToLocal(this.a);
    arm.position.copy(this.a);
    const d = new Vector3(...elbow).sub(this.a).normalize();
    arm.quaternion.setFromUnitVectors(new Vector3(0, 0, 1), d);
  }
}

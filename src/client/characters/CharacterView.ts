import {
  AnimationMixer, Bone, BufferAttribute, Euler, Group, LoopOnce, Matrix4, Object3D, Quaternion, Skeleton, SkinnedMesh, Sphere, Vector3, type AnimationAction, type BufferGeometry, type Scene, type Texture,
} from 'three/webgpu';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { WeaponId, WEAPONS } from '../../shared/config/weapons';
import { clamp, lerp } from '../../shared/math';
import { headCenter } from '../../shared/sim/hitboxes';
import { Team } from '../../shared/types';
import type { AssetLoader, ModelAsset } from '../assets/AssetLoader';
import { FINISH as F, PartBuilder, type Finish } from '../viewmodel/PartBuilder';
import { Face } from './Face';
import { Motion } from './Motion';
import { createWeaponModel, worldMaterial, type WeaponModel } from '../viewmodel/WeaponModels';

/** Interpolated state a character is posed from each frame. */
export interface CharacterPose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  duck: number;
  grounded: boolean;
  weapon: WeaponId;
  reloading: boolean;
  /** Head pitch, when it should not follow the weapon. */
  look?: number;
}

const enum B {
  Pelvis, Torso, Head, ArmUR, ArmUL, ArmLR, ArmLL, LegUR, LegUL, LegLR, LegLL, FootR, FootL, Count,
}
const THIGH = 0.43;
const SHIN = 0.43;
const UPPER_ARM = 0.3;
const FORE_ARM = 0.29;

const cloth = (r: number, g: number, b: number): Finish => ({ color: [r, g, b], rough: 0.92, metal: 0 });
const SKIN: Finish = { color: [0.42, 0.24, 0.16], rough: 0.62, metal: 0 };

/** Limbs are modelled along -Y from their joint so a bone only needs an origin and a direction. */
const buildBody = (team: Team): BufferGeometry => {
  const t = team === Team.T;
  // Distinct silhouettes and hues: attackers warm with a scarf and cap, defenders cool with helmet and plates.
  const jacket = t ? cloth(0.3, 0.17, 0.075) : cloth(0.055, 0.095, 0.15);
  const trousers = t ? cloth(0.115, 0.1, 0.075) : cloth(0.045, 0.055, 0.075);
  const vest = t ? cloth(0.1, 0.085, 0.045) : cloth(0.028, 0.036, 0.048);
  const accent = t ? cloth(0.5, 0.13, 0.045) : cloth(0.1, 0.24, 0.3);
  const glove = t ? F.gloveTan : F.glove;
  const parts: Array<[B, PartBuilder]> = [];
  const on = (b: B): PartBuilder => {
    const p = new PartBuilder('mid');
    parts.push([b, p]);
    return p;
  };
  on(B.Pelvis).capsule(0.115, 0.13, [0, 0.03, 0], trousers, [0, 0, Math.PI / 2], [1, 1, 0.85]).box(0.33, 0.05, 0.225, [0, 0.085, 0], F.polymer, undefined, 0.02)
    .box(0.07, 0.08, 0.05, [0.15, 0.04, -0.06], vest, [0, 0.5, 0], 0.012).box(0.06, 0.12, 0.05, [0.19, -0.03, 0.02], F.polymer, undefined, 0.012);
  // Torso origin at the hips, up is +Y, front is -Z.
  const torso = on(B.Torso);
  torso.capsule(0.15, 0.2, [0, 0.27, 0.005], jacket, undefined, [1.12, 1, 0.78]).capsule(0.075, 0.26, [0, 0.43, 0.005], jacket, [0, 0, Math.PI / 2]);
  torso.box(0.32, 0.33, 0.245, [0, 0.285, 0], vest, undefined, 0.045);
  for (const x of [-0.09, 0, 0.09]) torso.box(0.072, 0.115, 0.045, [x, 0.21, -0.135], t ? cloth(0.14, 0.11, 0.06) : vest, undefined, 0.012);
  if (t) torso.ring(0.075, 0.032, [0, 0.505, -0.012], accent, [Math.PI / 2 - 0.25, 0, 0]).box(0.13, 0.13, 0.02, [0.02, 0.42, -0.125], accent, [0.1, 0, 0.7], 0.008).box(0.26, 0.3, 0.12, [0, 0.29, 0.165], cloth(0.16, 0.12, 0.07), undefined, 0.04);
  else torso.box(0.27, 0.1, 0.03, [0, 0.37, -0.13], accent, undefined, 0.01).box(0.23, 0.27, 0.07, [0, 0.29, 0.15], vest, undefined, 0.025).box(0.045, 0.11, 0.03, [0.13, 0.42, 0.13], F.polymer);
  // Head origin at the hitbox centre.
  const head = on(B.Head);
  // The neck hangs from the head, which always sits a fixed distance above the torso however far they crouch.
  head.cyl(0.054, 0.18, [0, -0.15, 0.03], t ? accent : SKIN);
  head.ball(0.106, [0, 0, 0], SKIN, [0.88, 1.12, 1]).box(0.09, 0.05, 0.05, [0, -0.075, -0.045], SKIN, undefined, 0.02);
  if (t) {
    head.ball(0.114, [0, 0.028, 0.008], jacket, [0.94, 0.94, 1.02]).box(0.15, 0.012, 0.09, [0, 0.045, -0.125], jacket, [0.12, 0, 0], 0.005);
    head.box(0.175, 0.07, 0.12, [0, -0.062, -0.05], accent, undefined, 0.03);
  } else {
    head.ball(0.128, [0, 0.034, 0.006], vest, [0.94, 0.92, 1.05]).box(0.19, 0.05, 0.03, [0, 0.012, -0.112], F.polymer, undefined, 0.014);
    for (const s of [-1, 1]) head.box(0.03, 0.085, 0.07, [s * 0.108, -0.012, 0.01], F.polymer, undefined, 0.012);
    head.box(0.04, 0.035, 0.03, [0, 0.1, -0.11], F.polymer);
  }
  for (const [u, l] of [[B.ArmUR, B.ArmLR], [B.ArmUL, B.ArmLL]] as const) {
    on(u).capsule(0.058, UPPER_ARM - 0.05, [0, -UPPER_ARM / 2, 0], jacket).ball(0.075, [0, -0.01, 0], jacket).box(0.02, 0.075, 0.07, [0.052, -0.11, 0], accent, undefined, 0.008);
    on(l).capsule(0.047, FORE_ARM - 0.09, [0, -FORE_ARM / 2 + 0.02, 0], jacket).box(0.075, 0.07, 0.085, [0, 0, 0.02], vest, undefined, 0.02)
      .box(0.07, 0.1, 0.05, [0, -FORE_ARM + 0.005, 0], glove, undefined, 0.022);
  }
  for (const [u, l, f] of [[B.LegUR, B.LegLR, B.FootR], [B.LegUL, B.LegLL, B.FootL]] as const) {
    on(u).capsule(0.082, THIGH - 0.1, [0, -THIGH / 2, 0], trousers, undefined, [1, 1, 1.1]);
    on(l).capsule(0.06, SHIN - 0.08, [0, -SHIN / 2, 0.005], trousers).box(0.105, 0.13, 0.06, [0, -0.015, -0.052], vest, undefined, 0.022);
    // Foot origin at the ankle, toes toward -Z.
    on(f).box(0.098, 0.085, 0.265, [0, -0.035, -0.045], F.polymer, undefined, 0.03).cyl(0.056, 0.13, [0, 0.03, 0.01], F.polymer);
  }
  const geos = parts.map(([bone, p]) => {
    const g = p.build();
    const n = g.getAttribute('position').count;
    const idx = new Uint16Array(n * 4);
    const w = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) {
      idx[i * 4] = bone;
      w[i * 4] = 1;
    }
    g.setAttribute('skinIndex', new BufferAttribute(idx, 4));
    g.setAttribute('skinWeight', new BufferAttribute(w, 4));
    return g;
  });
  const g = mergeGeometries(geos, false);
  if (!g) throw new Error('Character merge failed');
  return g;
};

/** Bone lengths and joint offsets a pose is solved for, so any rig can share the solver. */
interface Proportions {
  thigh: number;
  shin: number;
  upperArm: number;
  foreArm: number;
  hipStand: number;
  hipDuck: number;
  /** Hips to neck. */
  torso: number;
  /** Head centre above the neck. */
  neck: number;
  ankle: number;
  legX: number;
  legDrop: number;
  armX: number;
  /** Shoulder joint below the neck. */
  armDrop: number;
}
const BLOCKY: Proportions = { thigh: THIGH, shin: SHIN, upperArm: UPPER_ARM, foreArm: FORE_ARM, hipStand: 0.915, hipDuck: 0.55, torso: 9, neck: 0.19, ankle: 0.085, legX: 0.095, legDrop: 0.02, armX: 0.195, armDrop: 0.055 };

interface Leg {
  side: 1 | -1;
  top: Vector3;
  knee: Vector3;
  foot: Vector3;
  /** Which way this leg's knee and toes point, and how the foot is turned. */
  front: Vector3;
  turn: Quaternion;
}
interface Arm {
  side: 1 | -1;
  top: Vector3;
  elbow: Vector3;
  hand: Vector3;
}
interface Solved {
  hip: Vector3;
  neck: Vector3;
  head: Vector3;
  legs: Leg[];
  arms: Arm[];
}

const FRONT = new Vector3(0, 0.15, -1);
const UP = new Vector3(0, 1, 0);
const ease = (t: number): number => t * t * (3 - 2 * t);
/** Two-bone IK. Clamps the target into reach and returns the middle joint. */
const joint = (a: Vector3, target: Vector3, l1: number, l2: number, pole: Vector3): Vector3 => {
  const d = target.clone().sub(a);
  const len = clamp(d.length(), 0.05, l1 + l2 - 0.002);
  d.normalize();
  target.copy(a).addScaledVector(d, len);
  const along = (l1 * l1 - l2 * l2 + len * len) / (2 * len);
  const off = Math.sqrt(Math.max(0, l1 * l1 - along * along));
  const side = pole.clone().addScaledVector(d, -pole.dot(d)).normalize();
  return a.clone().addScaledVector(d, along).addScaledVector(side, off);
};

/** Joint positions for one frame, in character space (front is -Z), matched to the server hitboxes. Also places the gun. */
const solvePose = (p: CharacterPose, m: Motion, mx: number, mz: number, limp: number, onSide: number, model: WeaponModel | null, k: Proportions): Solved => {
  const { duck } = p;
  const h = headCenter({ x: 0, y: 0, z: 0, yaw: 0, duck });
  const head = new Vector3(h.x, h.y, h.z);
  const neck = new Vector3(0, h.y - k.neck, h.z + 0.05);
  const hip = new Vector3(0, Math.max(neck.y - k.torso, Math.max(k.hipDuck * 0.9, lerp(k.hipStand, k.hipDuck, duck) - m.bob - m.crouch)), 0.03 + 0.09 * duck);
  // A real spine has a fixed length: lean the hips back until it fits.
  if (k.torso < 2) hip.z = neck.z + Math.sqrt(Math.max(0, k.torso ** 2 - (neck.y - hip.y) ** 2));
  // The head stays on its hitbox, so the body leans by moving the hips out from under it.
  const s = Math.sin(p.yaw);
  const c = Math.cos(p.yaw);
  const awake = 1 - limp;
  hip.x += (m.leanX * c - m.leanZ * s + m.sway) * awake;
  hip.z += (m.leanX * s + m.leanZ * c) * awake;

  const legs = ([1, -1] as const).map((side): Leg => {
    const step = m.steps[side > 0 ? 0 : 1];
    const top = new Vector3(side * k.legX + hip.x, hip.y - k.legDrop, hip.z);
    const round = new Quaternion().setFromAxisAngle(UP, step.yaw * awake);
    // Resting place: feet apart, the right one a little back, turned as far as the feet lag behind the body.
    const still = 1 - clamp(Math.hypot(mx, mz) * 2, 0, 1);
    const foot = new Vector3(side * lerp(0.13, 0.17, duck), 0, (side > 0 ? 0.13 : -0.12) * still + (duck > 0.5 ? side * 0.12 : 0)).applyQuaternion(round);
    const ground = (1 - m.air) * awake;
    foot.x += mx * step.along * ground;
    foot.z += mz * step.along * ground;
    foot.y = k.ankle + step.lift * ground + Math.max(0, step.roll) * 0.07 * ground;
    // In the air the leading knee comes up and the other leg trails.
    foot.y += m.air * (side > 0 ? 0.2 : 0.3) * awake;
    foot.z += m.air * (side > 0 ? 0.3 : -0.06) * awake;
    const front = FRONT.clone().applyQuaternion(round);
    const roll = lerp(step.roll, side > 0 ? 0.8 : 0.35, m.air) * awake;
    return { side, top, knee: joint(top, foot, k.thigh, k.shin, front), foot, front, turn: round.multiply(new Quaternion().setFromEuler(new Euler(-roll, -side * 0.18, 0))) };
  });

  /** Lying on one side, the upper arm drops across the chest instead of pointing at the sky. */
  const across = (side: number): Vector3 => new Vector3(-side * 0.02, neck.y - 0.42, neck.z - 0.36);
  // Weapon in front of the shoulder, then both arms reach for it.
  const cls = WEAPONS[p.weapon].cls;
  const long = WEAPONS[p.weapon].slot === 1;
  const reach = long ? 0.3 : cls === 'gun' ? 0.46 : 0.36;
  // Breathing, and a barrel that dips a little at a run.
  const aim = p.pitch + (Math.sin(m.time * 1.7) * 0.012 + m.kick * (long ? 0.09 : 0.2)) * awake;
  const dir = new Vector3(0, Math.sin(aim), -Math.cos(aim));
  const at = new Vector3(cls === 'gun' ? 0.075 : 0.17, h.y - 0.19 + (long ? 0.015 : 0.05), neck.z).addScaledVector(dir, reach);
  if (cls !== 'gun') at.y -= 0.16;
  at.addScaledVector(dir, -m.kick * 0.07);
  at.x -= m.sway * 0.8;
  const { reload } = m;
  const busy = reload < 0 ? 0 : clamp(Math.min(reload, 1 - reload) / 0.12, 0, 1);
  at.y -= 0.07 * busy;
  const q = new Quaternion().setFromUnitVectors(new Vector3(0, 0, -1), dir);
  if (busy) q.multiply(new Quaternion().setFromEuler(new Euler(0.14 * busy, 0, 0.5 * busy)));
  if (limp) {
    // The weapon falls away from the shoulder with the arm that held it.
    at.lerp(new Vector3(0.48, neck.y - 0.42, neck.z + 0.04).lerp(across(1), Math.max(0, -onSide)), limp);
    q.slerp(new Quaternion().setFromEuler(new Euler(-Math.PI / 2, 0, 1.2)), limp);
  }
  if (model) {
    model.root.position.copy(at);
    model.root.quaternion.copy(q);
  }
  const grip = (v: readonly [number, number, number]): Vector3 => new Vector3(...v).applyQuaternion(q).add(at);
  const left = model?.handL ? grip(model.handL) : new Vector3(-0.2, neck.y - 0.3, neck.z - 0.24);
  if (busy) {
    // Down to the belt with the empty magazine, back up with a full one, then over the top to charge the weapon.
    const belt = new Vector3(-0.2, hip.y + 0.1, hip.z - 0.12);
    const toBelt = clamp((reload - 0.16) / 0.18, 0, 1) * (1 - clamp((reload - 0.46) / 0.18, 0, 1));
    left.lerp(belt, ease(toBelt));
    const charge = clamp(1 - Math.abs(reload - 0.8) / 0.1, 0, 1);
    left.y += 0.09 * charge;
    left.z += 0.1 * charge;
  }
  if (limp) left.lerp(new Vector3(-0.42, neck.y - 0.3, neck.z + 0.02).lerp(across(-1), Math.max(0, onSide)), limp);
  const arms = ([1, -1] as const).map((side): Arm => {
    const top = new Vector3(side * k.armX, neck.y - k.armDrop, neck.z + 0.02);
    const hand = side > 0 ? grip(model?.handR ?? [0, 0, 0]) : left;
    return { side, top, hand, elbow: joint(top, hand, k.upperArm, k.foreArm, side > 0 ? new Vector3(0.55, -1, 0.35) : new Vector3(-0.5, -1, 0.1)) };
  });
  return { hip, neck, head, legs, arms };
};

const bodies = new Map<Team, BufferGeometry>();
const BACK = new Vector3(0, 0, 1);

/** Fallback humanoid: one skinned draw call, posed entirely by two-bone IK to match the server hitboxes. */
class ProceduralBody {
  readonly mesh: SkinnedMesh;
  private readonly bones: Bone[] = [];
  private readonly m = new Matrix4();
  private readonly x = new Vector3();
  private readonly y = new Vector3();
  private readonly z = new Vector3();

  constructor(team: Team) {
    let geo = bodies.get(team);
    if (!geo) bodies.set(team, (geo = buildBody(team)));
    for (let i = 0; i < B.Count; i++) this.bones.push(new Bone());
    this.mesh = new SkinnedMesh(geo, worldMaterial);
    this.mesh.add(...this.bones);
    this.mesh.bind(new Skeleton(this.bones, this.bones.map(() => new Matrix4())), new Matrix4());
    this.mesh.castShadow = this.mesh.receiveShadow = true;
    this.mesh.boundingSphere = new Sphere(new Vector3(0, 0.9, 0), 1.5);
  }

  /** Places a limb bone at `a` pointing at `b`, with its front facing `hint`. */
  private aim(bone: B, a: Vector3, b: Vector3, hint: Vector3): void {
    this.y.copy(a).sub(b).normalize();
    this.x.crossVectors(this.y, hint).normalize();
    this.z.crossVectors(this.x, this.y);
    this.m.makeBasis(this.x, this.y, this.z);
    this.bones[bone].quaternion.setFromRotationMatrix(this.m);
    this.bones[bone].position.copy(a);
  }

  apply(j: Solved, p: CharacterPose): void {
    this.bones[B.Pelvis].position.copy(j.hip);
    this.bones[B.Pelvis].rotation.set(-0.12 * p.duck, 0, 0);
    this.aim(B.Torso, j.hip, j.hip.clone().multiplyScalar(2).sub(j.neck), BACK);
    this.bones[B.Head].position.copy(j.head);
    this.bones[B.Head].rotation.set(p.look ?? p.pitch * 0.75, 0, 0);
    for (const l of j.legs) {
      const [u, s, f] = l.side > 0 ? [B.LegUR, B.LegLR, B.FootR] : [B.LegUL, B.LegLL, B.FootL];
      this.aim(u, l.top, l.knee, BACK);
      this.aim(s, l.knee, l.foot, BACK);
      this.bones[f].position.copy(l.foot);
      this.bones[f].quaternion.copy(l.turn);
    }
    for (const a of j.arms) {
      const [u, l] = a.side > 0 ? [B.ArmUR, B.ArmLR] : [B.ArmUL, B.ArmLL];
      this.aim(u, a.top, a.elbow, BACK);
      this.aim(l, a.elbow, a.hand, UP);
    }
  }
}

const AXIS = new Vector3();
const SPINE = ['Hips', 'Spine02', 'Spine01', 'Spine2', 'Spine1', 'Spine'];
/** Orientation with +Y along `dir` and +X along the hinge normal. */
const frame = (dir: Vector3, normal: Vector3): Quaternion => {
  const y = dir.clone().normalize();
  const x = normal.clone().addScaledVector(y, -normal.dot(y)).normalize();
  return new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, x.clone().cross(y)));
};
const minus = (a: Vector3, b: Vector3): Vector3 => a.clone().sub(b);

/**
 * Imported soldier posed by the same solver as the fallback body. Works with any Mixamo-style skeleton in an A or T
 * pose: each bone keeps its rest orientation relative to the limb it belongs to, whatever its own axes are.
 */
class HumanoidBody {
  readonly root: Group;
  readonly k: Proportions;
  private readonly bones = new Map<string, { bone: Object3D; restQ: Quaternion; restP: Vector3 }>();
  private readonly order: string[] = [];
  private readonly near: Object3D[] = [];
  private readonly far: Object3D[] = [];
  private readonly rest: Record<'R' | 'L', { upper: Quaternion; fore: Quaternion; thigh: Quaternion; shin: Quaternion }>;
  private readonly restTorso: Vector3;
  /** Rotation of the rig's container, between bone parents and character space. */
  private readonly base = new Quaternion();
  private readonly baseInv = new Matrix4();
  private readonly face: Face | null;

  constructor(asset: ModelAsset, team: Team, seed: number, skin: Texture | null) {
    this.root = asset.instantiate();
    this.root.updateMatrixWorld(true);
    this.root.traverse((o) => {
      const name = o.name.replace(/^mixamorig\d*:?/, '');
      if (o instanceof Bone) {
        this.bones.set(name, { bone: o, restQ: o.getWorldQuaternion(new Quaternion()), restP: o.getWorldPosition(new Vector3()) });
        this.order.push(name);
      }
      if (o instanceof SkinnedMesh) {
        (o.name === 'far' || o.parent?.name === 'far' ? this.far : this.near).push(o);
        // Exact animated bounds would need recomputing every frame. A fixed sphere around the reach of any pose, lying down
        // included, still lets the camera and the shadow pass skip soldiers they cannot see.
        const toMesh = o.matrixWorld.clone().invert();
        o.boundingSphere = new Sphere(new Vector3(0, 0.8, 0), 2.1).applyMatrix4(toMesh);
      } else if (/^sleeve[LR]$/.test(o.name)) o.visible = false;
    });
    const at = (n: string): Vector3 => {
      const b = this.bones.get(n);
      if (!b) throw new Error(`Character rig has no ${n} bone`);
      return b.restP;
    };
    const hips = this.bones.get('Hips')?.bone.parent;
    if (hips) {
      hips.getWorldQuaternion(this.base);
      this.baseInv.copy(hips.matrixWorld).invert();
    }
    const [hip, neck] = [at('Hips'), at('neck' in Object.fromEntries(this.bones) ? 'neck' : 'Neck')];
    this.restTorso = minus(neck, hip);
    const len = (a: string, b: string): number => at(a).distanceTo(at(b));
    this.k = {
      thigh: len('LeftUpLeg', 'LeftLeg'), shin: len('LeftLeg', 'LeftFoot'), upperArm: len('LeftArm', 'LeftForeArm'), foreArm: len('LeftForeArm', 'LeftHand') + 0.05,
      hipStand: hip.y - 0.025, hipDuck: 0.56, torso: this.restTorso.length(), neck: 0.165, ankle: at('LeftFoot').y,
      legX: Math.abs(at('LeftUpLeg').x - hip.x), legDrop: hip.y - at('LeftUpLeg').y, armX: Math.abs(at('LeftArm').x - neck.x), armDrop: neck.y - at('LeftArm').y,
    };
    const limb = (s: 'Left' | 'Right'): (typeof this.rest)['L'] => {
      const [sh, el, wr] = [at(`${s}Arm`), at(`${s}ForeArm`), at(`${s}Hand`)];
      const [th, kn, an] = [at(`${s}UpLeg`), at(`${s}Leg`), at(`${s}Foot`)];
      const n = minus(el, sh).cross(minus(wr, el));
      const legN = FRONT.clone().cross(minus(an, th));
      return { upper: frame(minus(el, sh), n).invert(), fore: frame(minus(wr, el), n).invert(), thigh: frame(minus(kn, th), legN).invert(), shin: frame(minus(an, kn), legN).invert() };
    };
    this.rest = { R: limb('Right'), L: limb('Left') };
    this.face = Face.attach([...this.near, ...this.far].filter((o): o is SkinnedMesh => o instanceof SkinnedMesh), team, seed, skin);
  }

  apply(j: Solved, p: CharacterPose, distance: number): void {
    // Two detail levels share one skeleton and one texture.
    const lod = distance > 11 && this.far.length > 0;
    for (const m of this.near) m.visible = !lod;
    for (const m of this.far) m.visible = lod;
    this.face?.update(distance);

    const turn = new Map<string, Quaternion>();
    const lean = new Quaternion().setFromUnitVectors(this.restTorso.clone().normalize(), minus(j.neck, j.hip).normalize());
    SPINE.forEach((n, i) => turn.set(n, new Quaternion().slerp(lean, i === 0 ? 0.55 : 1)));
    for (const n of ['LeftShoulder', 'RightShoulder', 'neck', 'Neck']) turn.set(n, lean);
    turn.set('Head', new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), p.look ?? p.pitch * 0.75));
    for (const l of j.legs) {
      const s = l.side > 0 ? 'Right' : 'Left';
      const r = this.rest[l.side > 0 ? 'R' : 'L'];
      const n = l.front.clone().cross(minus(l.foot, l.top));
      turn.set(`${s}UpLeg`, frame(minus(l.knee, l.top), n).multiply(r.thigh));
      turn.set(`${s}Leg`, frame(minus(l.foot, l.knee), n).multiply(r.shin));
      turn.set(`${s}Foot`, l.turn);
      turn.set(`${s}ToeBase`, l.turn);
    }
    for (const a of j.arms) {
      const s = a.side > 0 ? 'Right' : 'Left';
      const r = this.rest[a.side > 0 ? 'R' : 'L'];
      const n = minus(a.elbow, a.top).cross(minus(a.hand, a.elbow));
      turn.set(`${s}Arm`, frame(minus(a.elbow, a.top), n).multiply(r.upper));
      const fore = frame(minus(a.hand, a.elbow), n).multiply(r.fore);
      turn.set(`${s}ForeArm`, fore);
      turn.set(`${s}Hand`, fore);
    }

    // `turn` holds rotations away from the rest pose in character space; convert to each bone's local space, parents first.
    const world = new Map<Object3D, Quaternion>();
    for (const name of this.order) {
      const b = this.bones.get(name);
      if (!b) continue;
      const parentQ = (b.bone.parent && world.get(b.bone.parent)) || this.base;
      const t = turn.get(name);
      const q = t ? t.clone().multiply(b.restQ) : parentQ.clone().multiply(b.bone.quaternion);
      world.set(b.bone, q);
      b.bone.quaternion.copy(parentQ).invert().multiply(q);
      if (name === 'Hips') b.bone.position.copy(j.hip).applyMatrix4(this.baseInv);
    }
  }
}

/** Authored rig driven by clip blending. Used when the manifest has a character GLB. */
class GltfBody {
  readonly root: Group;
  readonly hand: Object3D | null;
  private readonly mixer: AnimationMixer;
  private readonly actions = new Map<string, AnimationAction>();
  private playing = '';

  constructor(asset: ModelAsset) {
    this.root = asset.instantiate();
    this.mixer = new AnimationMixer(this.root);
    for (const [key, name] of Object.entries(asset.slot.clips ?? {})) {
      const clip = asset.clips.find((c) => c.name === name);
      if (clip) this.actions.set(key, this.mixer.clipAction(clip));
    }
    const hand = asset.slot.nodes?.hand;
    this.hand = hand ? (this.root.getObjectByName(hand) ?? null) : null;
  }
  update(dt: number, speed: number, p: CharacterPose, dead: boolean): void {
    const want = dead ? 'death' : !p.grounded ? 'jump' : p.duck > 0.5 ? 'crouch' : speed > 3.6 ? 'run' : speed > 0.4 ? 'walk' : 'idle';
    const key = this.actions.has(want) ? want : this.actions.has('idle') ? 'idle' : '';
    if (key && key !== this.playing) {
      const next = this.actions.get(key);
      const prev = this.actions.get(this.playing);
      next?.reset().fadeIn(0.15).play();
      if (key === 'death' && next) {
        next.setLoop(LoopOnce, 1);
        next.clampWhenFinished = true;
      }
      prev?.fadeOut(0.15);
      this.playing = key;
    }
    this.mixer.update(dt);
  }
}

/** One remote player: body, held weapon, gait and death fall. */
export class CharacterView {
  readonly root = new Group();
  private readonly tilt = new Group();
  private body: ProceduralBody | null;
  private rig: GltfBody | null = null;
  private human: HumanoidBody | null = null;
  private gun: WeaponModel | null = null;
  private weapon = WeaponId.None;
  private readonly motion = new Motion();
  private speed = 0;
  private vx = 0;
  private vz = 0;
  private last: CharacterPose | null = null;
  private deadFor = -1;
  private fallYaw = 0;
  /** Small random turn while falling, so no two deaths look alike. */
  private readonly twist = (Math.random() - 0.5) * 1.1;
  private floor = -Infinity;

  constructor(private readonly scene: Scene, readonly team: Team, assets: AssetLoader, seed = 0) {
    this.body = new ProceduralBody(team);
    this.root.name = 'soldier';
    this.root.add(this.tilt);
    this.tilt.add(this.body.mesh);
    scene.add(this.root);
    const model = assets.model(assets.manifest.characters?.[team === Team.T ? 'T' : 'CT']);
    void Promise.all([model, assets.texture(assets.manifest.face?.url, true)]).then(([a, skin]) => {
      if (!a || !this.body) return;
      try {
        if (a.slot.retarget) this.human = new HumanoidBody(a, team, seed, skin);
        else this.rig = new GltfBody(a);
      } catch (e) {
        console.warn('[assets] character rig unusable, using fallback:', e);
        return;
      }
      this.tilt.remove(this.body.mesh);
      this.body = null;
      this.tilt.add((this.human ?? this.rig)?.root ?? new Group());
      this.weapon = WeaponId.None;
    });
  }

  private hold(id: WeaponId): void {
    if (this.weapon === id) return;
    this.weapon = id;
    this.gun?.root.removeFromParent();
    this.gun = createWeaponModel(id, false);
    (this.rig?.hand ?? this.tilt).add(this.gun.root);
  }

  muzzle(out: Vector3): Vector3 {
    return this.gun?.muzzle.getWorldPosition(out) ?? this.root.getWorldPosition(out);
  }

  /** `floor` is the ground height below the body: the server stops moving a player at death, even in mid-air. */
  die(dirYaw: number, floor: number): void {
    if (this.deadFor >= 0) return;
    this.deadFor = 0;
    this.fallYaw = dirYaw;
    this.floor = floor;
  }
  /** They fired: kick the weapon. */
  fire(): void {
    this.motion.fire(WEAPONS[this.weapon].slot === 1 ? 0.8 : 1.1);
  }
  get dead(): boolean {
    return this.deadFor >= 0;
  }

  update(dt: number, p: CharacterPose, distance = 0): void {
    if (this.last && dt > 0) {
      const dx = p.x - this.last.x;
      const dz = p.z - this.last.z;
      const jump = Math.hypot(dx, dz) > 2;
      const k = 1 - Math.exp(-dt * 14);
      this.vx += ((jump ? 0 : dx / dt) - this.vx) * k;
      this.vz += ((jump ? 0 : dz / dt) - this.vz) * k;
    }
    this.last = { ...p };
    this.speed = Math.hypot(this.vx, this.vz);
    const alive = this.deadFor < 0;
    this.motion.update(dt, {
      vx: alive ? this.vx : 0, vz: alive ? this.vz : 0, yaw: p.yaw, duck: p.duck, grounded: p.grounded || !alive, reloading: p.reloading && alive, reloadTime: WEAPONS[p.weapon].reload,
    });
    let limp = 0;
    let onSide = 0;
    this.root.position.set(p.x, p.y, p.z);
    this.hold(p.weapon);

    if (this.deadFor >= 0) {
      this.deadFor += dt;
      const t = clamp(this.deadFor / 0.62, 0, 1);
      // Knees go first, then the body follows, picking up speed as it drops.
      const buckle = ease(clamp(t / 0.55, 0, 1));
      const fall = clamp((t - 0.12) / 0.88, 0, 1) ** 2;
      limp = ease(clamp(t / 0.5, 0, 1));
      this.root.rotation.y = p.yaw + this.twist * fall;
      this.root.position.y = Math.max(Math.min(p.y, this.floor), p.y - 10 * this.deadFor ** 2);
      p = { ...p, grounded: true, reloading: false, duck: Math.max(p.duck * (1 - fall), 0.62 * buckle * (1 - fall * 0.6)), pitch: lerp(p.pitch, -0.95, limp) };
      if (!this.rig) {
        // Topple the way the round was travelling, pivoting at the feet: backwards, forwards or sideways.
        const away = this.fallYaw - this.root.rotation.y;
        const [px, pz] = [-Math.sin(away), -Math.cos(away)];
        onSide = px * fall;
        this.tilt.quaternion.setFromAxisAngle(AXIS.set(pz, 0, -px), fall * 1.5);
        this.tilt.position.y = fall * lerp(0.13, 0.2, Math.abs(px));
      }
    } else {
      this.root.rotation.y = p.yaw;
      this.tilt.quaternion.identity();
      this.tilt.position.y = 0;
    }
    const s = Math.sin(p.yaw);
    const c = Math.cos(p.yaw);
    const inv = this.speed > 0.05 ? 1 / this.speed : 0;
    const going = clamp(this.speed / 0.6, 0, 1);
    const mx = (this.vx * c - this.vz * s) * inv;
    const mz = (this.vx * s + this.vz * c) * inv;
    if (!this.rig) {
      const j = solvePose(p, this.motion, mx * going, mz * going, limp, onSide, this.gun, this.human?.k ?? BLOCKY);
      if (this.human) this.human.apply(j, p, distance);
      else this.body?.apply(j, p);
    }
    this.rig?.update(dt, this.speed, p, this.deadFor >= 0);
  }

  set visible(v: boolean) {
    this.root.visible = v;
  }
  dispose(): void {
    this.scene.remove(this.root);
  }
}

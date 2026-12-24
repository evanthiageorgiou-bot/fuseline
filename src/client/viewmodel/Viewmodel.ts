import { AnimationMixer, Group, LoopOnce, Mesh, Object3D, Vector3, type AnimationAction, type AnimationClip, type PerspectiveCamera } from 'three/webgpu';
import { WeaponId, WEAPONS } from '../../shared/config/weapons';
import { clamp, lerp } from '../../shared/math';
import type { Team } from '../../shared/types';
import type { AssetLoader } from '../assets/AssetLoader';
import { Hands } from './Hands';
import { RiggedHands } from './RiggedHands';
import { createWeaponModel, toViewMaterial, type WeaponModel } from './WeaponModels';

/**
 * Everything is drawn at 30% size right in front of the eye. Perspective makes that look identical to full size,
 * but the weapon can no longer poke through walls, and it still receives world shadows and light.
 */
const VIEW_SCALE = 0.3;

const smooth = (t: number): number => t * t * (3 - 2 * t);
/** 0 before a, 1 after b, eased between. */
const ramp = (t: number, a: number, b: number): number => smooth(clamp((t - a) / (b - a), 0, 1));
/** Rises over a..b, falls over c..d. */
const bump = (t: number, a: number, b: number, c: number, d: number): number => ramp(t, a, b) * (1 - ramp(t, c, d));

/** Critically damped-ish spring used for recoil, sway and landing. */
class Spring {
  value = 0;
  private vel = 0;
  constructor(private readonly k: number, private readonly d: number) {}
  kick(v: number): void {
    this.vel += v;
  }
  update(dt: number, target = 0): number {
    // Substeps keep it stable when frames are long.
    const n = Math.ceil(dt / 0.008);
    const h = dt / n;
    for (let i = 0; i < n; i++) {
      this.vel += ((target - this.value) * this.k - this.vel * this.d) * h;
      this.value += this.vel * h;
    }
    return this.value;
  }
}

/** Distance from the eye to the grip when aiming. Guns without a stock are held at arm's length. */
const AIM_Z: Record<number, number> = { [WeaponId.Rifle]: -0.22, [WeaponId.Smg]: -0.4, [WeaponId.Pistol]: -0.5 };
const HIP: Record<number, [number, number, number]> = {
  [WeaponId.Rifle]: [0.105, -0.175, -0.42],
  [WeaponId.Smg]: [0.1, -0.135, -0.42],
  [WeaponId.Pistol]: [0.108, -0.108, -0.43],
  [WeaponId.Knife]: [0.15, -0.14, -0.36],
  [WeaponId.Bomb]: [0, -0.2, -0.42],
};
/** Resting pitch and yaw. The pistol points slightly up and inward, which shows the slide's side instead of only its back. */
const CANT: Partial<Record<number, [number, number]>> = { [WeaponId.Pistol]: [0.035, 0.075] };
const KICK: Record<number, { z: number; pitch: number; roll: number }> = {
  [WeaponId.Rifle]: { z: 1.15, pitch: 2.1, roll: 1.3 },
  [WeaponId.Smg]: { z: 0.7, pitch: 1.2, roll: 0.9 },
  [WeaponId.Pistol]: { z: 0.95, pitch: 4.6, roll: 0.8 },
};

export interface ViewmodelInput {
  weapon: WeaponId;
  /** Horizontal speed as a fraction of the weapon's max. */
  move: number;
  grounded: boolean;
  duck: number;
  ads: number;
  yaw: number;
  pitch: number;
  /** 0..1, or -1 when not reloading. */
  reload: number;
  primed: boolean;
  visible: boolean;
}

interface Loaded {
  model: WeaponModel;
  external: { mixer: AnimationMixer; actions: Partial<Record<string, AnimationAction>>; includesArms: boolean } | null;
}

/** First-person weapon rig: procedural sway, bob, tilt, recoil, reload and inspect, or authored clips when a GLB provides them. */
export class Viewmodel {
  private readonly rig = new Group();
  private readonly pivot = new Group();
  private readonly models = new Map<WeaponId, Loaded>();
  private hands: Hands | RiggedHands;
  private team: Team;
  private current = WeaponId.None;
  private drawT = 1;
  private inspectT = -1;
  private swingT = 1;
  private swingSide = 1;
  private bobPhase = 0;
  private lastYaw = 0;
  private lastPitch = 0;
  private boltT = 1;
  private readonly swayX = new Spring(90, 14);
  private readonly swayY = new Spring(90, 14);
  private readonly kickZ = new Spring(420, 26);
  private readonly kickPitch = new Spring(300, 20);
  private readonly kickRoll = new Spring(260, 16);
  private readonly dip = new Spring(120, 13);
  private readonly tilt = new Spring(60, 13);

  constructor(camera: PerspectiveCamera, private readonly assets: AssetLoader, team: Team) {
    this.team = team;
    this.rig.scale.setScalar(VIEW_SCALE);
    this.rig.add(this.pivot);
    camera.add(this.rig);
    this.hands = new Hands(this.rig, team);
    void this.loadHands(team);
    for (const id of [WeaponId.Knife, WeaponId.Pistol, WeaponId.Smg, WeaponId.Rifle, WeaponId.HE, WeaponId.Flash, WeaponId.Smoke, WeaponId.Bomb]) {
      this.models.set(id, { model: createWeaponModel(id, true), external: null });
      void this.loadExternal(id);
    }
  }

  private async loadHands(team: Team): Promise<void> {
    this.team = team;
    const rigged = await RiggedHands.load(this.assets, this.rig, team);
    if (!rigged) return;
    // The side may have swapped while loading.
    if (this.team !== team) return rigged.dispose();
    this.hands.dispose();
    this.hands = rigged;
    if (this.current !== WeaponId.None) this.equip(this.current, true);
  }

  private async loadExternal(id: WeaponId): Promise<void> {
    const asset = await this.assets.model(this.assets.manifest.weapons?.[WEAPONS[id].key]?.view);
    if (!asset) return;
    const fallback = this.models.get(id)?.model;
    if (!fallback) return;
    const root = asset.instantiate();
    const names = asset.slot.nodes ?? {};
    const find = (n: string | undefined): Object3D | null => (n ? (root.getObjectByName(n) ?? null) : null);
    root.traverse((o) => {
      o.castShadow = false;
      o.frustumCulled = false;
      if (o instanceof Mesh) o.material = toViewMaterial(o.material, id !== WeaponId.Pistol ? 'plain' : o.name === names.bolt || o.parent?.name === names.bolt ? 'slide' : 'grip');
    });
    // Moving parts get a clean parent: exporters bake offsets and scales into the node itself.
    const movable = (n: string | undefined): Object3D | null => {
      const o = find(n);
      if (!o?.parent) return null;
      const g = new Group();
      o.parent.add(g);
      g.add(o);
      return g;
    };
    const mixer = new AnimationMixer(root);
    const actions: Partial<Record<string, AnimationAction>> = {};
    for (const [key, clipName] of Object.entries(asset.slot.clips ?? {})) {
      const clip: AnimationClip | undefined = asset.clips.find((c) => c.name === clipName);
      if (clip) actions[key] = mixer.clipAction(clip);
    }
    const attach = (o: Object3D): Object3D => {
      root.add(o);
      return o;
    };
    this.models.set(id, {
      model: {
        ...fallback, handR: asset.slot.grip?.right ?? fallback.handR, handL: asset.slot.grip?.left ?? fallback.handL, sight: asset.slot.grip?.sight ?? fallback.sight, root, magazine: movable(names.magazine), bolt: movable(names.bolt),
        muzzle: find(names.muzzle) ?? attach(fallback.muzzle), eject: find(names.eject) ?? attach(fallback.eject),
      },
      external: { mixer, actions, includesArms: asset.slot.includesArms ?? false },
    });
    if (this.current === id) this.equip(id, true);
  }

  setTeam(team: Team): void {
    this.hands.dispose();
    this.hands = new Hands(this.rig, team);
    void this.loadHands(team);
    if (this.current !== WeaponId.None) this.equip(this.current, true);
  }

  private equip(id: WeaponId, instant = false): void {
    this.pivot.clear();
    this.current = id;
    const l = this.models.get(id);
    if (!l) return;
    this.pivot.add(l.model.root);
    this.hands.right.position.set(...l.model.handR);
    l.model.root.add(this.hands.right, this.hands.left);
    if (l.model.handL) this.hands.left.position.set(...l.model.handL);
    this.hands.setGrip(id);
    this.drawT = instant ? 1 : 0;
    this.inspectT = -1;
    this.play('draw');
  }

  private play(clip: string): void {
    const e = this.models.get(this.current)?.external;
    const a = e?.actions[clip];
    if (!a) return;
    a.reset();
    a.setLoop(LoopOnce, 1);
    a.play();
  }

  onDraw(id: WeaponId): void {
    this.equip(id);
  }
  onFire(): void {
    const k = KICK[this.current];
    this.inspectT = -1;
    this.boltT = 0;
    this.play('fire');
    if (!k) return;
    this.kickZ.kick(k.z);
    this.kickPitch.kick(k.pitch);
    this.kickRoll.kick((Math.random() - 0.5) * k.roll * 2);
  }
  onSwing(): void {
    this.swingT = 0;
    this.swingSide *= -1;
    this.inspectT = -1;
    this.play('fire');
  }
  onReload(): void {
    this.inspectT = -1;
    this.play('reload');
  }
  onLand(speed: number): void {
    this.dip.kick(-clamp(speed * 0.09, 0.2, 1.3));
  }
  inspect(): void {
    if (this.inspectT >= 0 || this.drawT < 1) return;
    this.inspectT = 0;
    this.play('inspect');
  }

  /** World-space positions of the scaled-down muzzle and ejection port. */
  muzzle(out: Vector3): Vector3 {
    return this.models.get(this.current)?.model.muzzle.getWorldPosition(out) ?? out;
  }
  ejectPort(out: Vector3): Vector3 {
    return this.models.get(this.current)?.model.eject.getWorldPosition(out) ?? out;
  }
  static readonly scale = VIEW_SCALE;

  update(dt: number, s: ViewmodelInput): void {
    this.rig.visible = s.visible;
    if (!s.visible) return;
    if (s.weapon !== this.current) this.equip(s.weapon);
    const loaded = this.models.get(this.current);
    if (!loaded) return;
    const { model, external } = loaded;
    const def = WEAPONS[this.current];

    // --- Sway follows mouse movement with a lag ---
    let dy = s.yaw - this.lastYaw;
    if (Math.abs(dy) > 1) dy = 0;
    const dp = s.pitch - this.lastPitch;
    this.lastYaw = s.yaw;
    this.lastPitch = s.pitch;
    const free = 1 - 0.8 * s.ads;
    const rate = Math.max(dt, 0.001);
    const sx = this.swayX.update(dt, clamp((dy / rate) * 0.011, -0.055, 0.055) * free);
    const sy = this.swayY.update(dt, clamp((-dp / rate) * 0.011, -0.045, 0.045) * free);

    // --- Bob is driven by distance, so cadence matches footsteps ---
    const move = s.grounded ? clamp(s.move, 0, 1) : 0;
    this.bobPhase += dt * (2.2 + 7.4 * move);
    const amp = move * free;
    const bobX = Math.sin(this.bobPhase) * 0.0085 * amp;
    const bobY = -Math.abs(Math.cos(this.bobPhase)) * 0.0105 * amp + Math.sin(this.bobPhase * 0.45) * 0.0014 * free;
    // Full-speed running cants the weapon; there is no separate sprint in this ruleset.
    const run = this.tilt.update(dt, clamp((s.move - 0.72) / 0.28, 0, 1) * free * (s.reload >= 0 ? 0 : 1));
    const dip = this.dip.update(dt);
    const kz = this.kickZ.update(dt) * (1 - 0.35 * s.ads);
    const kp = this.kickPitch.update(dt) * (1 - 0.6 * s.ads);
    const kr = this.kickRoll.update(dt) * (1 - 0.6 * s.ads);

    const hip = HIP[this.current] ?? [0.14, -0.15, -0.38];
    const ads = smooth(s.ads);
    const p = this.pivot.position;
    p.set(
      lerp(hip[0], 0, ads) + bobX - sx + run * 0.012,
      lerp(hip[1] - s.duck * 0.006, -model.sight, ads) + bobY + sy + dip * 0.05 - run * 0.012,
      lerp(hip[2], AIM_Z[this.current] ?? -0.3, ads) + kz * 0.05 + run * 0.02,
    );
    const r = this.pivot.rotation;
    const [cantX, cantY] = CANT[this.current] ?? [0, 0.018];
    r.set(kp * 0.045 + sy * 0.9 + dip * 0.12 - run * 0.06 + lerp(cantX, 0, ads), -sx * 0.9 + run * 0.13 + lerp(cantY, 0, ads), kr * 0.05 - sx * 1.4 - run * 0.1 + bobX * 1.6);

    // --- Draw ---
    this.drawT = Math.min(1, this.drawT + dt / Math.min(def.draw, 0.75));
    const hidden = 1 - ramp(this.drawT, 0, 1);
    p.y -= hidden * 0.24;
    r.x -= hidden * 0.75;
    r.z += hidden * 0.3;

    // --- Procedural clips, skipped when the GLB animates itself ---
    const handL = this.hands.left;
    if (model.handL) handL.position.set(...model.handL);
    handL.rotation.set(0, 0, 0);
    const still = !external || Object.keys(external.actions).length === 0;
    if (model.magazine && still) model.magazine.position.set(0, 0, 0);
    if (model.magazine) model.magazine.visible = true;
    this.boltT = Math.min(1, this.boltT + dt / 0.085);
    let boltBack = Math.sin(this.boltT * Math.PI);

    if (s.reload >= 0 && !external?.actions.reload) {
      const t = s.reload;
      const held = bump(t, 0, 0.13, 0.86, 1);
      p.x -= held * 0.022;
      p.y += held * 0.035;
      r.z += held * (this.current === WeaponId.Pistol ? -0.35 : 0.42);
      r.x += held * 0.2 + bump(t, 0.6, 0.64, 0.64, 0.74) * 0.09;
      r.y += held * 0.16;
      // Old magazine drops away, the hand fetches a new one from below the frame.
      const out = ramp(t, 0.15, 0.32);
      const back = ramp(t, 0.4, 0.62);
      const drop = out - back;
      if (model.magazine) {
        model.magazine.position.set(-0.03 * drop, -0.26 * drop, 0.05 * drop);
        model.magazine.visible = !(t > 0.33 && t < 0.4);
      }
      if (model.handL) {
        const reach = bump(t, 0.04, 0.15, 0.66, 0.74);
        const magAt: [number, number, number] = this.current === WeaponId.Rifle ? [-0.004, -0.09, -0.1] : this.current === WeaponId.Smg ? [-0.004, -0.13, -0.07] : [0, -0.1, 0.05];
        const rack = bump(t, 0.72, 0.79, 0.87, 0.95);
        const [bx, by, bz] = model.handL;
        handL.position.set(
          lerp(lerp(bx, magAt[0], reach), 0.03, rack) - 0.03 * drop,
          lerp(lerp(by, magAt[1], reach), 0.07, rack) - 0.26 * drop,
          lerp(lerp(bz, magAt[2], reach), -0.05, rack) + 0.05 * drop,
        );
        handL.rotation.x = reach * 0.3;
      }
      boltBack = Math.max(boltBack, bump(t, 0.79, 0.85, 0.86, 0.89));
    }
    if (model.bolt && still) model.bolt.position.z = boltBack * (this.current === WeaponId.Pistol ? 0.036 : 0.05);

    if (this.inspectT >= 0) {
      this.inspectT += dt / 3.2;
      const t = this.inspectT;
      if (t >= 1 || s.ads > 0.1 || s.reload >= 0) this.inspectT = -1;
      else if (!external?.actions.inspect) {
        const a = bump(t, 0, 0.18, 0.42, 0.55);
        const b = bump(t, 0.45, 0.6, 0.85, 1);
        p.x -= (a + b) * 0.05;
        p.y += (a + b) * 0.035;
        r.y += a * 0.95 - b * 0.85;
        r.z += a * 0.45 - b * 0.75;
        r.x += a * 0.15 + b * 0.25;
      }
    }

    if (this.current === WeaponId.Knife) {
      this.swingT = Math.min(1, this.swingT + dt / 0.36);
      const a = bump(this.swingT, 0, 0.28, 0.4, 1);
      r.x += 0.5 + a * 0.25;
      r.y += 0.35 + a * 1.35 * this.swingSide;
      p.x += -a * 0.13 * (0.5 + 0.5 * this.swingSide);
      p.z -= a * 0.12;
    }
    if (s.primed) {
      p.y += 0.05;
      p.z += 0.1;
      r.x += 0.4;
    }

    if (external) external.mixer.update(dt);
    this.rig.updateWorldMatrix(true, true);
    const arms = !external?.includesArms;
    this.hands.right.visible = arms;
    this.hands.update(this.rig, arms && model.handL !== null);
  }
}

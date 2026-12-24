import type { PerspectiveCamera } from 'three/webgpu';
import { SURFACES, type SurfaceId } from '../../shared/config/surfaces';
import { WeaponId } from '../../shared/config/weapons';
import { add, mad, scale, v3, type Vec3 } from '../../shared/math';
import type { PhysicsWorld } from '../../shared/sim/physics';
import { Decals } from './Decals';
import { Particles, Sprite } from './Particles';
import { Shells } from './Shells';
import type { Display } from './Display';

const rnd = (s: number): number => (Math.random() - 0.5) * 2 * s;
const jitter = (v: Vec3, s: number): Vec3 => v3(v.x + rnd(s), v.y + rnd(s), v.z + rnd(s));

interface Smoke {
  pos: Vec3;
  left: number;
  age: number;
  next: number;
}

/** Translates gameplay events into particles, decals and light pulses. */
export class Effects {
  readonly particles: Particles;
  readonly decals: Decals;
  readonly shells: Shells;
  private smokes: Smoke[] = [];
  private muzzle = 0;
  private blast = 0;

  constructor(private readonly stage: Display, private phys: PhysicsWorld) {
    this.particles = new Particles(stage.scene);
    this.decals = new Decals(stage.scene, phys);
    this.shells = new Shells(stage.scene, phys);
  }

  muzzleFlash(pos: Vec3, dir: Vec3, size: number, lightAt: Vec3): void {
    const g = this.particles.glow;
    g.emit({ pos, size: size * (0.9 + Math.random() * 0.5), color: [16, 8.5, 3], life: 0.045, sprite: Sprite.Flash });
    g.emit({ pos: mad(pos, dir, size * 0.45), size: size * 0.7, color: [12, 5.5, 1.6], life: 0.04, sprite: Sprite.Flash });
    this.particles.blend.emit({ pos: mad(pos, dir, size * 0.4), vel: scale(dir, 1.2), size: size * 0.5, grow: size * 1.8, color: [0.62, 0.6, 0.57], alpha: 0.13, life: 0.45, sprite: Sprite.Puff });
    // The single pooled light goes to whatever is brightest; explosions win over muzzle flashes.
    if (this.blast > 0.15) return;
    this.stage.flashLight.position.set(lightAt.x, lightAt.y, lightAt.z);
    this.muzzle = 1;
  }

  tracer(from: Vec3, to: Vec3, own: boolean): void {
    this.particles.tracers.add(from, to, own ? [5, 3.4, 1.5] : [7, 4.6, 1.9], own ? 0.018 : 0.028, 230, own ? 5 : 7);
  }

  impact(pos: Vec3, n: Vec3, surface: SurfaceId, melee = false): void {
    const s = SURFACES[surface];
    this.decals.add('bullet', pos, n, melee ? 0.09 : surface === 'wood' ? 0.075 : 0.095);
    const { blend, glow } = this.particles;
    const c = s.color.map((k) => 0.3 + k * 0.75) as [number, number, number];
    if (s.impact === 'spark') {
      for (let i = 0; i < 7; i++) glow.emit({ pos, vel: jitter(scale(n, 3.5), 3), size: 0.022, color: [11, 6, 2], life: 0.18 + Math.random() * 0.2, gravity: 12 });
    } else {
      for (let i = 0; i < 3; i++) glow.emit({ pos, vel: jitter(scale(n, 2.5), 2), size: 0.013, color: [7, 4, 1.6], life: 0.1 + Math.random() * 0.1, gravity: 9 });
    }
    for (let i = 0; i < 3; i++) blend.emit({ pos: mad(pos, n, 0.04), vel: jitter(scale(n, 1.3 + i * 0.5), 0.4), size: 0.1, grow: 0.75, color: c, alpha: 0.4, life: 0.55 + Math.random() * 0.4, drag: 3.2, sprite: Sprite.Puff });
    for (let i = 0; i < 5; i++) blend.emit({ pos, vel: jitter(scale(n, 2.4), 1.5), size: s.impact === 'splinter' ? 0.03 : 0.02, color: s.color, alpha: 1, life: 0.5, gravity: 11 });
  }

  blood(pos: Vec3, dir: Vec3): void {
    const { blend } = this.particles;
    for (let i = 0; i < 4; i++) blend.emit({ pos, vel: jitter(scale(dir, 1.4), 0.8), size: 0.09, grow: 0.6, color: [0.3, 0.025, 0.02], alpha: 0.5, life: 0.38, drag: 3, sprite: Sprite.Puff });
    for (let i = 0; i < 7; i++) blend.emit({ pos, vel: jitter(scale(dir, 2.6), 1.6), size: 0.024, color: [0.24, 0.01, 0.01], alpha: 1, life: 0.5, gravity: 10 });
    const wall = this.phys.raycast(pos, dir, 2.2);
    if (wall) this.decals.add('blood', wall.point, wall.normal, 0.35 + Math.random() * 0.4);
  }

  explosion(pos: Vec3, big: boolean): void {
    const k = big ? 3.4 : 1;
    const { blend, glow } = this.particles;
    const c = add(pos, v3(0, 0.3 * k, 0));
    glow.emit({ pos: c, size: 4 * k, color: [14, 9, 5], life: 0.12 });
    for (let i = 0; i < 16; i++) glow.emit({ pos: jitter(c, 0.4 * k), vel: jitter(v3(0, 2 * k, 0), 5 * k), size: 1.1 * k, grow: 2 * k, color: [8, 3.2, 0.8], alpha: 0.8, life: 0.22 + Math.random() * 0.25, drag: 4, sprite: Sprite.Puff });
    for (let i = 0; i < 26; i++) glow.emit({ pos: c, vel: jitter(v3(0, 5, 0), 13 * Math.sqrt(k)), size: 0.05 * k, color: [12, 5, 1.4], life: 0.4 + Math.random() * 0.5, gravity: 12 });
    for (let i = 0; i < 18; i++) blend.emit({ pos: jitter(c, 0.5 * k), vel: jitter(v3(0, 2.2, 0), 2.6 * k), size: 1.2 * k, grow: 1.7 * k, color: [0.2, 0.18, 0.16], alpha: 0.62, life: 1.3 + Math.random() * 1.6, drag: 2.2, sprite: Sprite.Puff });
    const floor = this.phys.raycast(add(pos, v3(0, 0.3, 0)), v3(0, -1, 0), 3);
    if (floor) this.decals.add('scorch', floor.point, floor.normal, 2.6 * k);
    this.muzzle = 0;
    this.stage.flashLight.position.set(c.x, c.y + 0.4, c.z);
    this.blast = big ? 1.8 : 1;
  }

  flashbang(pos: Vec3): void {
    this.particles.glow.emit({ pos, size: 5, color: [26, 26, 28], life: 0.12 });
    this.muzzle = 0;
    this.stage.flashLight.position.set(pos.x, pos.y + 0.3, pos.z);
    this.blast = 1.2;
  }

  smoke(pos: Vec3, seconds: number): void {
    if (seconds > 0) this.smokes.push({ pos, left: seconds, age: 0, next: 0 });
  }

  /** The map changed: trace marks, shells and blood against the new one. */
  enter(phys: PhysicsWorld): void {
    this.phys = this.decals.phys = this.shells.phys = phys;
    this.clear();
  }
  clear(): void {
    this.smokes = [];
    this.muzzle = this.blast = 0;
    this.decals.clear();
    this.particles.clear();
  }

  update(dt: number, camera: PerspectiveCamera): void {
    const { stage } = this;
    this.muzzle = Math.max(0, this.muzzle - dt * 18);
    this.blast = Math.max(0, this.blast - dt * 4.5);
    stage.flashLight.distance = this.blast > 0 ? 26 : 9;
    stage.flashLight.intensity = this.blast > 0 ? this.blast * this.blast * 260 : this.muzzle * 26;
    this.smokes = this.smokes.filter((s) => (s.left -= dt) > 0);
    for (const s of this.smokes) {
      s.age += dt;
      s.next -= dt;
      // Dense puffs, continuously replaced so the volume churns.
      while (s.next <= 0 && s.left > 1) {
        s.next += s.age < 0.7 ? 0.014 : 0.045;
        const a = Math.random() * Math.PI * 2;
        const r = Math.sqrt(Math.random()) * 2.5 * Math.min(1, 0.3 + s.age);
        const y = 0.35 + Math.random() * 2.3;
        const l = 0.5 + y * 0.11;
        this.particles.blend.emit({
          pos: v3(s.pos.x + Math.cos(a) * r, s.pos.y + y, s.pos.z + Math.sin(a) * r), vel: v3(rnd(0.15), 0.06, rnd(0.15)), size: 2.1, grow: 0.25,
          color: [l, l, l * 1.02], alpha: 0.92, life: 2.6 + Math.random(), sprite: Sprite.Puff,
        });
      }
    }
    this.particles.update(dt, camera);
    this.shells.update(dt);
  }
}

/** Visual size of the flash per weapon. */
export const FLASH_SIZE: Partial<Record<WeaponId, number>> = { [WeaponId.Rifle]: 0.42, [WeaponId.Smg]: 0.3, [WeaponId.Pistol]: 0.26 };

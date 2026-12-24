import { beforeAll, describe, expect, it } from 'vitest';
import { WeaponId, WEAPONS } from '../src/shared/config/weapons';
import { v3 } from '../src/shared/math';
import { applyArmor, traceShot, type Target } from '../src/shared/sim/ballistics';
import { headCenter } from '../src/shared/sim/hitboxes';
import type { PhysicsWorld } from '../src/shared/sim/physics';
import { Btn, createSim } from '../src/shared/types';
import { currentSpread } from '../src/shared/sim/weapon';
import { makeWorld, run, simAt } from './helpers';

let phys: PhysicsWorld;
beforeAll(async () => {
  phys = await makeWorld();
});
const target = (x: number, z: number): Target => ({ id: 7, x, y: 0, z, yaw: 0, duck: 0 });

describe('ballistics', () => {
  it('hits the head for multiplied damage', () => {
    const t = target(0, 22);
    const h = headCenter(t);
    const r = traceShot(phys, v3(0, h.y, 33), v3(0, 0, -1), WeaponId.Rifle, [t]);
    expect(r.hit?.group).toBe('head');
    expect(r.hit?.damage).toBeGreaterThan(130);
  });
  it('loses damage with distance', () => {
    const near = traceShot(phys, v3(-20, 1.38, 24), v3(1, 0, 0), WeaponId.Smg, [target(-17, 24)]);
    const far = traceShot(phys, v3(-20, 1.38, 24), v3(1, 0, 0), WeaponId.Smg, [target(5, 24)]);
    expect(near.hit && far.hit && near.hit.damage > far.hit.damage * 1.2).toBe(true);
  });
  it('wallbangs a wooden door with reduced damage but not a building', () => {
    // The mid door leaf spans x -2..-0.7 at z -10.4.
    const door = traceShot(phys, v3(-1.35, 1.38, -6), v3(0, 0, -1), WeaponId.Rifle, [target(-1.35, -13)]);
    expect(door.hit?.wallbang).toBe(true);
    expect(door.hit?.damage).toBeLessThan(WEAPONS[WeaponId.Rifle].damage);
    expect(door.impacts.length).toBe(2);
    const wall = traceShot(phys, v3(0, 1.38, 33), v3(0, 0, 1), WeaponId.Rifle, [target(0, 50)]);
    expect(wall.hit).toBeNull();
    expect(wall.impacts.length).toBe(1);
  });
  it('applies armour', () => {
    expect(applyArmor(100, 100, 0.5, true)).toEqual({ hp: 50, armor: 75 });
    expect(applyArmor(100, 100, 0.5, false).hp).toBe(100);
  });
  it('spread grows with movement, air and sustained fire', () => {
    const s = createSim();
    s.active = WeaponId.Rifle;
    s.grounded = true;
    const still = currentSpread(s);
    s.vx = 5.5;
    const moving = currentSpread(s);
    s.grounded = false;
    expect(moving).toBeGreaterThan(still * 5);
    expect(currentSpread(s)).toBeGreaterThan(moving);
  });
  it('fires at the configured rate, consumes ammo, then reloads', () => {
    const s = simAt(0, 0.03, 30);
    s.owned |= 1 << WeaponId.Rifle;
    s.active = WeaponId.Rifle;
    s.mag[2] = 30;
    s.reserve[2] = 90;
    const shots = run(s, phys, 64, Btn.Fire).filter((e) => e.k === 'shot').length;
    expect(shots).toBeGreaterThanOrEqual(10);
    expect(shots).toBeLessThanOrEqual(11);
    expect(s.mag[2]).toBe(30 - shots);
    run(s, phys, 1, Btn.Reload);
    run(s, phys, 170, 0);
    expect(s.mag[2]).toBe(30);
    expect(s.reserve[2]).toBe(90 - shots);
  });
});

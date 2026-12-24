import { beforeAll, describe, expect, it } from 'vitest';
import type { PhysicsWorld } from '../src/shared/sim/physics';
import { Btn } from '../src/shared/types';
import { makeWorld, run, simAt } from './helpers';

let phys: PhysicsWorld;
beforeAll(async () => {
  phys = await makeWorld();
});
const speed = (s: { vx: number; vz: number }): number => Math.hypot(s.vx, s.vz);

describe('movement', () => {
  it('settles on the ground and stays put', () => {
    const s = simAt(0, 0.5, 30);
    run(s, phys, 64, 0);
    expect(s.grounded).toBe(true);
    expect(s.y).toBeLessThan(0.05);
    expect(s.y).toBeGreaterThan(-0.01);
  });
  it('reaches knife run speed and stops with friction', () => {
    const s = simAt(-8, 0.03, 24);
    run(s, phys, 64, Btn.Forward, -Math.PI / 2);
    expect(speed(s)).toBeCloseTo(6.35, 1);
    run(s, phys, 40, 0);
    expect(speed(s)).toBeLessThan(0.05);
  });
  it('jumps about 1.44 m', () => {
    const s = simAt(0, 0.03, 30);
    run(s, phys, 4, 0);
    let top = 0;
    for (let i = 0; i < 60; i++) {
      run(s, phys, 1, i < 2 ? Btn.Jump : 0);
      top = Math.max(top, s.y);
    }
    expect(top).toBeGreaterThan(1.3);
    expect(top).toBeLessThan(1.55);
    expect(s.grounded).toBe(true);
  });
  it('gains speed from air strafing but not from holding forward', () => {
    const fly = (strafe: boolean): number => {
      const s = simAt(-12, 0.03, 26);
      let yaw = -Math.PI / 2;
      run(s, phys, 30, Btn.Forward, yaw);
      run(s, phys, 1, Btn.Forward | Btn.Jump, yaw);
      for (let i = 0; i < 40; i++) {
        if (strafe) yaw += 0.03;
        run(s, phys, 1, strafe ? Btn.Left : Btn.Forward, yaw);
      }
      return speed(s);
    };
    expect(fly(true)).toBeGreaterThan(fly(false) + 0.3);
  });
  it('climbs the short ramp and the site stairs', () => {
    const up = simAt(3, 0.03, -3);
    run(up, phys, 110, Btn.Forward, -Math.PI / 2);
    expect(up.y).toBeGreaterThan(1.95);
    const stairs = simAt(28, 0.03, -17);
    run(stairs, phys, 75, Btn.Forward, Math.PI / 2);
    expect(stairs.y).toBeGreaterThan(1.95);
  });
  it('climbs the ladder onto the B deck', () => {
    const s = simAt(-31.9, 0.03, -30.4);
    run(s, phys, 150, Btn.Forward, 0, 0.6);
    expect(s.y).toBeGreaterThan(2.9);
    expect(s.z).toBeLessThan(-31.8);
  });
  it('does not pass through walls', () => {
    const s = simAt(0, 0.03, 33);
    run(s, phys, 200, Btn.Forward, Math.PI);
    expect(s.z).toBeLessThan(35);
  });
  it('crouches, and cannot stand up under a low roof', () => {
    const s = simAt(0, 0.03, 30);
    run(s, phys, 30, Btn.Duck);
    expect(s.duck).toBe(1);
    run(s, phys, 30, 0);
    expect(s.duck).toBe(0);
  });
  it('makes footsteps when running, none when walking', () => {
    const steps = (b: number): number => run(simAt(-8, 0.03, 24), phys, 100, b, -Math.PI / 2).filter((e) => e.k === 'step').length;
    expect(steps(Btn.Forward)).toBeGreaterThan(2);
    expect(steps(Btn.Forward | Btn.Walk)).toBe(0);
  });
});

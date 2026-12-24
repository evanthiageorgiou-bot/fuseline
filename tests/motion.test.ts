import { describe, expect, it } from 'vitest';
import { Motion, type MotionInput } from '../src/client/characters/Motion';

const DT = 1 / 60;
const still: MotionInput = { vx: 0, vz: 0, yaw: 0, duck: 0, grounded: true, reloading: false, reloadTime: 2 };
const run = (m: Motion, seconds: number, i: Partial<MotionInput>, each: () => void = () => {}): void => {
  for (let t = 0; t < seconds; t += DT) {
    m.update(DT, { ...still, ...i });
    each();
  }
};

describe('character motion', () => {
  it.each([1.3, 2.6, 5])('planted feet do not slide at %f m/s', (speed) => {
    const m = new Motion();
    let x = 0;
    let last = NaN;
    let worst = 0;
    run(m, 3, { vx: speed }, () => {
      x += speed * DT;
      const s = m.steps[0];
      // World position of the foot while it is flat on the ground.
      const at = s.lift === 0 ? x + s.along : NaN;
      if (!Number.isNaN(at) && !Number.isNaN(last)) worst = Math.max(worst, Math.abs(at - last));
      last = at;
    });
    expect(worst).toBeLessThan(0.002);
  });
  it('someone standing still turns with their body first, and steps round when it has gone too far', () => {
    const m = new Motion();
    run(m, 0.2, {});
    run(m, 0.5, { yaw: 0.6 });
    expect(m.steps[0].yaw).toBeCloseTo(-0.6);
    let lifted = 0;
    run(m, 0.5, { yaw: 1.2 }, () => (lifted = Math.max(lifted, m.steps[0].lift, m.steps[1].lift)));
    expect(lifted).toBeGreaterThan(0.03);
    expect(Math.abs(m.steps[0].yaw) + Math.abs(m.steps[1].yaw)).toBeLessThan(0.02);
  });
  it('knees give on landing and recover; a shot kicks and settles, even at a low frame rate', () => {
    for (const dt of [1 / 144, 1 / 60, 0.1]) {
      const m = new Motion();
      const go = (s: number, i: Partial<MotionInput>): number => {
        let top = 0;
        for (let t = 0; t < s; t += dt) {
          m.update(dt, { ...still, ...i });
          top = Math.max(top, m.crouch, m.kick);
        }
        return top;
      };
      go(0.7, { grounded: false });
      expect(go(0.3, {})).toBeGreaterThan(0.02);
      go(1, {});
      expect(m.crouch).toBeLessThan(0.002);
      m.fire(1);
      const kick = go(0.3, {});
      expect(kick).toBeGreaterThan(0.1);
      expect(kick).toBeLessThan(1);
      go(1, {});
      expect(Math.abs(m.kick)).toBeLessThan(0.002);
    }
  });
});

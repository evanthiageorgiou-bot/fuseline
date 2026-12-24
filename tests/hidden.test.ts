import { PerspectiveCamera, Matrix4 } from 'three';
import { describe, expect, it } from 'vitest';
import { Hidden } from '../src/client/flint/card/Hidden';
import { MAPS } from '../src/shared/map/maps';
import { v3, type Vec3 } from '../src/shared/math';

const look = (at: Vec3, yaw: number, pitch = 0): Matrix4 => {
  const c = new PerspectiveCamera(74, 16 / 9, 0.03, 260);
  c.rotation.set(pitch, yaw, 0, 'YXZ');
  c.position.set(at.x, at.y, at.z);
  c.updateMatrixWorld();
  return new Matrix4().multiplyMatrices(c.projectionMatrix, c.matrixWorldInverse);
};
const cube = (h: Hidden, p: Vec3, r: number): boolean => h.box(p.x - r, p.y - r, p.z - r, p.x + r, p.y + r, p.z + r);

describe('a single wall ten metres ahead', () => {
  const h = new Hidden([{ pos: v3(0, 2, -10), size: v3(8, 6, 2), yaw: 0 }]);
  h.look(look(v3(0, 1.7, 0), 0).elements);
  it('hides what stands behind it', () => expect(cube(h, v3(0, 1, -16), 0.8)).toBe(true));
  it('leaves what stands in front, beside, above, or peeks out', () => {
    for (const p of [v3(0, 1, -6), v3(9, 1, -16), v3(0, 14, -16), v3(6.2, 1, -16)]) expect(cube(h, p, 0.8)).toBe(false);
  });
  it('leaves its own face, and windows sunk into it', () => {
    expect(h.box(-4, -1, -9.02, 4, 5, -9)).toBe(false);
    expect(h.box(-0.5, 1, -9.2, 0.5, 2, -9.15)).toBe(false);
  });
});

/** Whether the straight line from the eye to a point is free of buildings. */
const clear = (from: Vec3, to: Vec3, blocks: Array<{ pos: Vec3; size: Vec3; yaw: number }>): boolean => blocks.every((b) => {
  const [c, s] = [Math.cos(b.yaw), Math.sin(b.yaw)];
  const local = (p: Vec3): number[] => [(p.x - b.pos.x) * c - (p.z - b.pos.z) * s, p.y - b.pos.y, (p.x - b.pos.x) * s + (p.z - b.pos.z) * c];
  const [a, e] = [local(from), local(to)];
  let [t0, t1] = [0, 1];
  [b.size.x, b.size.y, b.size.z].forEach((size, k) => {
    const d = e[k] - a[k];
    const [p, q] = [(-size / 2 - a[k]) / d, (size / 2 - a[k]) / d];
    t0 = Math.max(t0, Math.min(p, q));
    t1 = Math.min(t1, Math.max(p, q));
  });
  return t0 >= t1;
});

it.each(Object.entries(MAPS))('never leaves out anything in view on %s, and finds plenty to leave out', (_, map) => {
  const blocks = map.blocks.filter((b) => b.building);
  const h = new Hidden(blocks);
  let seed = 7;
  const rnd = (): number => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const [w, d] = [map.cols * map.cell, map.rows * map.cell];
  const spot = (y: number): Vec3 => v3(map.origin.x + rnd() * w, y, map.origin.z + rnd() * d);
  let hidden = 0;
  let wrong = 0;
  let views = 0;
  while (views < 250) {
    const eye = spot(0.9 + rnd() * 1.2);
    if (blocks.some((b) => Math.abs(eye.x - b.pos.x) < b.size.x / 2 + 0.3 && Math.abs(eye.z - b.pos.z) < b.size.z / 2 + 0.3)) continue;
    views++;
    const m = look(eye, rnd() * 6.28, (rnd() - 0.5) * 1.4);
    h.look(m.elements);
    for (let i = 0; i < 40; i++) {
      const p = spot(rnd() * 3);
      const r = 0.3 + rnd();
      if (!cube(h, p, r)) continue;
      hidden++;
      for (let k = 0; k < 27; k++) {
        const q = v3(p.x + r * ((k % 3) - 1), p.y + r * ((Math.floor(k / 3) % 3) - 1), p.z + r * (Math.floor(k / 9) - 1));
        const e = m.elements;
        const at = (row: number): number => e[row] * q.x + e[4 + row] * q.y + e[8 + row] * q.z + e[12 + row];
        const inView = at(3) > 0 && Math.abs(at(0)) < at(3) && Math.abs(at(1)) < at(3);
        if (inView && clear(eye, q, blocks)) wrong++;
      }
    }
  }
  expect(wrong).toBe(0);
  expect(hidden).toBeGreaterThan(800);
});

import { BufferAttribute, BufferGeometry, DataTexture, FloatType, Mesh, MeshBasicMaterial, RGBAFormat } from 'three';
import { expect, it } from 'vitest';
import { CORNER, packLevel } from '../src/client/flint/card/level';
import { gatherSky } from '../src/client/flint/card/skylight';

/** Upright triangles, one every three metres. */
const row = (n: number, tint: number): Mesh => {
  const g = new BufferGeometry();
  const pos = Array.from({ length: n }, (_, i) => [i * 3, 0, 0, i * 3 + 1, 0, 0, i * 3, 1, 0]).flat();
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute('normal', new BufferAttribute(new Float32Array(pos.map((_, i) => (i % 3 === 2 ? 1 : 0))), 3));
  g.setAttribute('color', new BufferAttribute(new Float32Array(pos.map(() => tint)), 3));
  return new Mesh(g, new MeshBasicMaterial());
};

it('packs a level without losing a triangle, and boxes every piece correctly', () => {
  const p = packLevel([row(20, 1), row(7, 1.5)] as never);
  expect(p.corners.byteLength).toBe(27 * 3 * CORNER);
  expect(p.pieces.reduce((n, q) => n + q.count, 0)).toBe(27 * 3);
  expect(p.pieces.length).toBeGreaterThan(4);
  // Every corner is used exactly once, as it was.
  expect([...p.index].sort((a, b) => a - b)).toEqual(Array.from({ length: 81 }, (_, i) => i));
  let next = 0;
  for (const q of p.pieces) {
    expect(q.first).toBe(next);
    next += q.count;
    for (const i of p.index.subarray(q.first, q.first + q.count)) for (let k = 0; k < 3; k++) {
      expect(p.places[i * 3 + k]).toBeGreaterThanOrEqual(q.min[k]);
      expect(p.places[i * 3 + k]).toBeLessThanOrEqual(q.max[k]);
    }
  }
  // Tints a little above one survive being stored in bytes.
  expect((new Uint8Array(p.corners)[60 * CORNER + 24] / 255) * 2).toBeCloseTo(1.5, 1);
});

const sky = (colour: (up: number) => number, flipY = false): DataTexture => {
  const [w, h] = [64, 32];
  const d = new Float32Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d.fill(colour(Math.sin(((y + 0.5) / h - 0.5) * Math.PI)), (y * w + x) * 4, (y * w + x) * 4 + 3);
  const t = new DataTexture(d, w, h, RGBAFormat, FloatType);
  t.flipY = flipY;
  return t;
};
/** The same sum as `skylight` in the shader, for a surface facing straight up or down. */
const facing = (sh: Float32Array, y: number): number => sh[0] + sh[4] * y - sh[24] - sh[32];

it('lights every side alike under an even sky', () => {
  const sh = gatherSky(sky(() => 2) as never, 0.5);
  expect(facing(sh, 1)).toBeCloseTo(1, 2);
  expect(facing(sh, -1)).toBeCloseTo(1, 2);
});
it('lights tops more than undersides when only the upper half shines, whichever way the picture is stored', () => {
  const up = gatherSky(sky((y) => (y > 0 ? 1 : 0)) as never, 1);
  expect(facing(up, 1)).toBeGreaterThan(0.9);
  expect(facing(up, -1)).toBeLessThan(0.1);
  const turned = gatherSky(sky((y) => (y < 0 ? 1 : 0), true) as never, 1);
  expect(facing(turned, 1)).toBeCloseTo(facing(up, 1), 5);
});

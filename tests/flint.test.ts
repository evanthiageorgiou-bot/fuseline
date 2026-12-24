import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FACE, flintStamp, readMap, readThin, unpack } from '../src/client/flint/FlintMap';
import { simplify } from '../src/client/flint/simplify';
import { MAPS } from '../src/shared/map/maps';

const file = async (name: string): Promise<ArrayBuffer> => {
  const f = readFileSync(new URL(`../public/assets/flint/${name}`, import.meta.url));
  return unpack(f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength) as ArrayBuffer);
};

it.each(Object.entries(MAPS))('the Flint file for %s matches the map (if not, make it again: see the README)', async (id, map) => {
  const data = await file(`${id}.bin`);
  const m = readMap(data, flintStamp(map));
  expect(readMap(data, flintStamp(map) + 1)).toBeNull();
  if (!m) throw new Error('out of date');
  const rows = m.light.length / 3 / m.lightWidth;
  expect(Number.isInteger(rows)).toBe(true);
  // The renderer trusts these numbers, so nothing may point outside the light picture or the list of surfaces.
  for (let i = 0; i < m.faces.length; i += FACE) {
    for (let c = 0; c < 4; c++) {
      if (!(m.faces[i + 20 + c * 2] >= 0 && m.faces[i + 20 + c * 2] < m.lightWidth && m.faces[i + 21 + c * 2] >= 0 && m.faces[i + 21 + c * 2] < rows)) throw new Error(`face ${i / FACE} has no light`);
    }
    if (!m.surfaces[m.faces[i + 28]]) throw new Error(`face ${i / FACE} has no surface`);
  }
  for (const p of m.props) expect(Math.max(...p.index)).toBeLessThan(p.verts.length / 8);
});
it('has thinned models that are whole triangles', async () => {
  const thin = readThin(await file('models.bin'));
  expect(thin.size).toBeGreaterThan(20);
  for (const index of thin.values()) expect(index.length % 3).toBe(0);
});

it('thins a dense flat grid to almost nothing, without moving its outline', () => {
  const N = 12;
  const pos: number[] = [];
  const index: number[] = [];
  for (let y = 0; y <= N; y++) for (let x = 0; x <= N; x++) pos.push(x, y, 0);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const a = y * (N + 1) + x;
    index.push(a, a + 1, a + N + 2, a, a + N + 2, a + N + 1);
  }
  const out = simplify(pos, null, 0, index, 2, 0.01);
  expect(out.length / 3).toBeLessThan(30);
  let area = 0;
  for (let i = 0; i < out.length; i += 3) {
    const [a, b, c] = [out[i], out[i + 1], out[i + 2]].map((v) => [pos[v * 3], pos[v * 3 + 1]]);
    area += ((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])) / 2;
  }
  expect(area).toBeCloseTo(N * N, 5);
});

// The Node types here do not describe WebAssembly.
const wasm = (globalThis as unknown as { WebAssembly: { instantiate(code: Uint8Array, imports: object): Promise<{ instance: { exports: unknown } }> } }).WebAssembly;

describe('the renderer', () => {
  // The compiled file itself, looking along -Z from the origin at 64 by 64 pixels.
  const start = async () => {
    const { instance } = await wasm.instantiate(readFileSync(new URL('../src/client/flint/flint.wasm', import.meta.url)), {});
    const c = instance.exports as any;
    const f32 = (at: number, v: number[]): void => new Float32Array(c.memory.buffer, at, v.length).set(v);
    const picture = c.init() as number;
    c.resize(64, 64);
    const paint = (colour: number): number => {
      const id = c.texture(3, 3);
      new Uint32Array(c.memory.buffer, c.texture_data(id), 64).fill(colour);
      c.shrink(id);
      return id;
    };
    const look = (): void => f32(c.camera(), [1, 0, 0, 0, 1, 0, 0, 0, -1, 0, 0, 0, 32, 32, 32, 32]);
    /** Walls facing the camera, each `half` wide and high to either side of `x`. */
    const walls = (list: Array<{ x: number; z: number; half: number; texture: number }>, light: number): void => {
      const at = c.level(list.length, 4, 4);
      new Uint32Array(c.memory.buffer, c.light_data(), 16).fill(light);
      list.forEach((w, i) => {
        f32(at + i * 160, [[-1, -1], [1, -1], [1, 1], [-1, 1]].flatMap(([a, b]) => [w.x + a * w.half, b * w.half, w.z, a * 4 + 4, b * 4 + 4, a + 1, b + 1]));
        f32(at + i * 160 + 112, [0, 0, 1, w.z, w.x, 0, w.z, w.half * 1.5]);
        new Uint32Array(c.memory.buffer, at + i * 160 + 144, 1)[0] = w.texture;
      });
      c.seal_level();
    };
    const pixel = (x: number, y: number): number => new Uint32Array(c.memory.buffer, picture, 64 * 64)[y * 64 + x];
    return { c, paint, look, walls, pixel, f32 };
  };
  const RED = 0xff0000c8;
  const BLUE = 0xffc80000;
  /** Fixed-point blending may lose a step or two. */
  const near = (p: number, q: number): void => [0, 8, 16].forEach((s) => expect(Math.abs(((p >>> s) & 255) - ((q >>> s) & 255))).toBeLessThan(4));

  it('shows the nearer of two walls, whichever comes first in the list', async () => {
    const { c, paint, look, walls, pixel } = await start();
    const [red, blue] = [paint(RED), paint(BLUE)];
    for (const order of [0, 1]) {
      const list = [{ x: 0, z: -4, half: 2, texture: red }, { x: 0, z: -8, half: 8, texture: blue }];
      walls(order ? list.reverse() : list, 0xff808080);
      look();
      c.begin();
      c.draw_level();
      near(pixel(32, 32), RED);
      near(pixel(4, 32), BLUE);
    }
    // Something behind both walls is hidden, something in front is not.
    expect(c.shows(0, 0, -20, 0.5)).toBe(0);
    expect(c.shows(0, 0, -2, 0.5)).toBe(1);
    expect(c.shows(0, 0, 5, 0.5)).toBe(0);
  });
  it('darkens a wall by its light, and leaves out walls seen from behind', async () => {
    const { c, paint, look, walls, pixel, f32 } = await start();
    walls([{ x: 0, z: -4, half: 6, texture: paint(RED) }], 0xff404040);
    look();
    c.begin();
    c.draw_level();
    near(pixel(20, 40), 0xff000064);
    // From the other side, looking back.
    f32(c.camera(), [-1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, -8, 32, 32, 32, 32]);
    c.begin();
    c.draw_level();
    expect(new Uint32Array(c.memory.buffer, c.counters(), 1)[0]).toBe(0);
  });
  it('survives walls that pass through the eye or lie edge-on', async () => {
    const { c, paint, walls, f32 } = await start();
    walls([{ x: 0, z: 0, half: 50, texture: paint(RED) }, { x: 0, z: -0.02, half: 900, texture: paint(BLUE) }], 0xff808080);
    for (let i = 0; i < 400; i++) {
      const [s, k] = [Math.sin(i * 0.05), Math.cos(i * 0.05)];
      f32(c.camera(), [k, 0, s, 0, 1, 0, s, 0, -k, Math.sin(i) * 3, i % 7, 0.05 + (i % 5) * 0.02, 32, 32, 32, 32]);
      c.begin();
      c.draw_level();
      c.draw_sky();
    }
  });
});

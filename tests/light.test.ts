import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { BakedLight, lightStamp } from '../src/client/render/BakedLight';
import { BAKE_VERSION, SUN } from '../src/client/render/LightBaker';
import { MAPS } from '../src/shared/map/maps';

it.each(Object.entries(MAPS))('the light file for %s matches the map (if not, save it again: see the README)', (id, map) => {
  const f = readFileSync(new URL(`../public/assets/light/${id}.bin`, import.meta.url));
  const data = f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength) as ArrayBuffer;
  const stamp = lightStamp(map, SUN, BAKE_VERSION);
  expect(BakedLight.read(data, stamp)).not.toBeNull();
  expect(BakedLight.read(data, stamp + 1)).toBeNull();
  expect(BakedLight.read(data.slice(0, 5000), stamp)).toBeNull();
});
it('keeps light accurate enough that nobody could see the difference', () => {
  const b = new BakedLight(1);
  const v = Float32Array.from({ length: 400 }, (_, i) => (i % 4 === 3 ? (i % 100) / 100 : (i / 400) ** 2 * 5));
  b.set(9, v);
  const back = BakedLight.read(b.write().buffer, 1)?.get(9);
  v.forEach((x, i) => expect(Math.abs((back?.[i] ?? 99) - x)).toBeLessThan(0.004 + x * 0.02));
});

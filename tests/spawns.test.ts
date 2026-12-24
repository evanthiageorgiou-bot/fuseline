import { expect, it } from 'vitest';
import { MAPS, MAP_IDS } from '../src/shared/map/maps';
import { v3 } from '../src/shared/math';
import { makeWorld } from './helpers';

it.each(MAP_IDS)('%s: nobody can be shot at their spawn from the enemy spawn', async (id) => {
  const phys = await makeWorld(id);
  const { spawnsT, spawnsCT } = MAPS[id];
  const around = [-1, 0, 1];
  const open: string[] = [];
  for (const t of spawnsT) for (const ct of spawnsCT) for (const a of around) for (const b of around) {
    if (phys.lineOfSight(v3(t.pos.x + a, 1.6, t.pos.z), v3(ct.pos.x + b, 1.6, ct.pos.z))) open.push(`${t.pos.x + a},${t.pos.z} to ${ct.pos.x + b},${ct.pos.z}`);
  }
  expect(open).toEqual([]);
});

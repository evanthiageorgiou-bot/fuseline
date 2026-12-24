import { expect, it } from 'vitest';
import { NavGrid } from '../src/game/bots/NavGrid';
import { v3 } from '../src/shared/math';
import { makeWorld } from './helpers';

it('nav graph connects both spawns, both sites, the catwalk and the tunnels', async () => {
  const phys = await makeWorld();
  const nav = new NavGrid(phys);
  const from = phys.map.spawnsT[0].pos;
  for (const to of [phys.map.spawnsCT[0].pos, v3(28, 0, -28), v3(-25, 0, -20), v3(18, 2, -10), v3(-25, 0, 5)]) {
    const p = nav.path(from, to);
    expect(p.length, JSON.stringify(to)).toBeGreaterThan(5);
    const end = p[p.length - 1];
    expect(Math.hypot(end.x - to.x, end.y - to.y, end.z - to.z)).toBeLessThan(1.5);
  }
});

import { describe, expect, it } from 'vitest';
import { NavGrid } from '../src/game/bots/NavGrid';
import { MAPS } from '../src/shared/map/maps';
import { MOVE } from '../src/shared/config/movement';
import { playMatch } from './botmatch';
import { makeWorld } from './helpers';

describe('every map', () => {
  it.each(Object.entries(MAPS))('%s is well formed and walkable', async (id, map) => {
    expect(map.layout).toHaveLength(map.rows);
    for (const row of map.layout) expect(row).toHaveLength(map.cols);
    for (const name of ['A Site', 'B Site', 'CT Mid', ...Object.values(map.tactics.routes).flat(2)]) expect(map.callouts.some((z) => z.id === name), name).toBe(true);
    const phys = await makeWorld(id as keyof typeof MAPS);
    const nav = new NavGrid(phys);
    for (const s of [...map.spawnsT, ...map.spawnsCT]) expect(phys.playerFits(s.pos, MOVE.standHeight)).toBe(true);
    for (const z of [...map.callouts, ...Object.values(map.sites)]) {
      const n = nav.randomIn(z, () => 0.5);
      expect(n, z.id).not.toBeNull();
      if (n) expect(nav.path(map.spawnsT[0].pos, n).length, z.id).toBeGreaterThan(0);
    }
    // Attackers must not be able to stroll in long before anyone can defend.
    const walk = (from: { x: number; y: number; z: number }, site: 'A' | 'B'): number => {
      const end = nav.randomIn(map.sites[site], () => 0.5) ?? from;
      const p = nav.path(from, end);
      return p.reduce((s, q, i) => (i ? s + Math.hypot(q.x - p[i - 1].x, q.z - p[i - 1].z) : 0), 0);
    };
    for (const site of ['A', 'B'] as const) {
      const [t, ct] = [walk(map.spawnsT[2].pos, site), walk(map.spawnsCT[2].pos, site)];
      console.log(id, site, 'attackers', t.toFixed(0), 'defenders', ct.toFixed(0));
      expect(t).toBeGreaterThan(ct * 1.3);
    }
  });
});

it('bots play a full match on Drydock', async () => {
  const s = playMatch(await makeWorld('drydock'), 3);
  console.log(s);
  expect(s.restarted).toBe(true);
  expect(s.plants).toBeGreaterThan(0);
  expect(s.kills).toBeGreaterThan(s.rounds * 3);
  expect(s.lowest).toBeGreaterThan(-0.5);
}, 120_000);

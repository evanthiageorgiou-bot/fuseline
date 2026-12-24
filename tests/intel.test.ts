import { describe, expect, it } from 'vitest';
import { Intel } from '../src/game/bots/Intel';
import { secs } from '../src/shared/constants';
import { MAPS, MAP_IDS } from '../src/shared/map/maps';
import { v3 } from '../src/shared/math';

describe.each(MAP_IDS)('what defending bots tell each other on %s', (id) => {
  const { sites } = MAPS[id];
  const at = (s: 'A' | 'B') => v3((sites[s].min.x + sites[s].max.x) / 2, 0, (sites[s].min.z + sites[s].max.z) / 2);
  it('counts each attacker once, at the site they were last noticed near, and forgets', () => {
    const intel = new Intel(MAPS[id]);
    intel.report(1, at('A'), 0);
    intel.report(1, at('A'), 10);
    intel.report(2, at('A'), 10);
    expect([intel.count('A', 20), intel.count('B', 20)]).toEqual([2, 0]);
    intel.report(2, at('B'), 30);
    expect([intel.count('A', 40), intel.count('B', 40)]).toEqual([1, 1]);
    expect(intel.count('A', secs(30))).toBe(0);
  });
  it('draws no conclusion from someone halfway between the sites', () => {
    const intel = new Intel(MAPS[id]);
    const [a, b] = [at('A'), at('B')];
    intel.report(1, v3((a.x + b.x) / 2, 0, (a.z + b.z) / 2), 0);
    expect(intel.count('A', 1) + intel.count('B', 1)).toBe(0);
  });
});

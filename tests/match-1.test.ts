import { expect, it } from 'vitest';
import { playMatch } from './botmatch';
import { makeWorld } from './helpers';

it('bots play a full match through every phase and it restarts (seed 1)', async () => {
  const s = playMatch(await makeWorld(), 1);
  console.log(s);
  expect(s.phases.size).toBe(6);
  expect(s.restarted).toBe(true);
  expect(s.plants).toBeGreaterThan(0);
  expect(s.kills).toBeGreaterThan(s.rounds * 3);
  expect(s.lowest).toBeGreaterThan(-0.5);
  expect(s.avgMs).toBeLessThan(5);
}, 120_000);

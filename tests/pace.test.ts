import { beforeEach, expect, it, vi } from 'vitest';
import { Pace } from '../src/client/flint/card/Pace';

const played: Array<[string, number]> = [];
let gaveUp = 0;
let pace: Pace;
/** Seconds of play at a steady speed, which may depend on what is being drawn. */
const play = (seconds: number, ms: () => number): void => {
  for (let t = 0; t < seconds * 1000; ) {
    const f = ms();
    pace.add(f);
    t += f;
  }
};
beforeEach(() => {
  vi.stubGlobal('document', { hidden: false });
  played.length = gaveUp = 0;
  pace = new Pace((level) => void played.push([level, pace?.scale ?? 1]), () => void gaveUp++);
});
const now = (): string => played.at(-1)?.[0] ?? '';

it('leaves a chosen level alone at a steady 60 frames a second', () => {
  pace.set('ultra');
  play(120, () => 16.7);
  expect(played).toHaveLength(1);
  expect(pace.scale).toBe(1);
});
it('never changes a chosen level, only the sharpness, and stops as soon as that is enough', () => {
  pace.set('ultra');
  // Drawing takes as long as there are dots to draw.
  play(30, () => Math.max(16.7, 21 * pace.scale ** 2));
  expect(new Set(played.map((p) => p[0]))).toEqual(new Set(['ultra']));
  expect(pace.scale).toBeLessThan(1);
  expect(pace.scale).toBeGreaterThanOrEqual(0.84);
});
it('is not fooled by a lone hitch, a hidden tab, or a wait that is not the card', () => {
  pace.set('ultra');
  let n = 0;
  play(60, () => (++n % 40 === 0 ? 120 : 16.7));
  play(30, () => 1000);
  // The card says it needed 6 of these 25 ms, so fewer dots would not help.
  pace.card(6);
  play(30, () => 25);
  expect(played).toHaveLength(1);
});
it('goes back up once the heavy moment has passed', () => {
  pace.set('high');
  play(6, () => 24);
  expect(pace.scale).toBeLessThan(1);
  play(200, () => 16.7);
  expect(pace.scale).toBe(1);
});
it('tries less and less often when going up keeps failing', () => {
  pace.set('high');
  const weak = (): number => (pace.scale > 0.97 ? 24 : 16.7);
  play(120, weak);
  const early = played.length;
  play(120, weak);
  expect(played.length - early).toBeLessThan(early);
});
it('lowers the level on automatic, and says so when even the lowest is too slow', () => {
  pace.set('auto');
  play(60, () => 45);
  expect(now()).toBe('minimum');
  expect(gaveUp).toBeGreaterThan(0);
});
it('reaches the top on automatic when there is room', () => {
  pace.set('auto');
  play(240, () => 8);
  expect(now()).toBe('ultra');
  expect(pace.scale).toBe(1);
});

/// <reference lib="dom" />
import { afterEach, expect, it, vi } from 'vitest';
import { pickEngine } from '../src/client/app/engine';

/** A pretend browser. `card` is what its driver calls itself, or null when it offers no WebGL at all. */
const browser = (o: { card?: string | null; memory?: number; brave?: boolean; slow?: boolean }): void => {
  const { card = 'AMD Radeon 610M' } = o;
  const gl = { RENDERER: 1, getExtension: (name: string) => (name === 'EXT_color_buffer_float' ? {} : null), getParameter: () => card };
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => (card === null ? null : gl) }) });
  vi.stubGlobal('navigator', { ...(o.memory ? { deviceMemory: o.memory } : {}), ...(o.brave ? { brave: {} } : {}) });
  vi.stubGlobal('localStorage', { getItem: () => (o.slow ? 'flint' : null) });
};
const auto = (query = ''): string => pickEngine('auto', new URLSearchParams(query));
afterEach(() => void vi.unstubAllGlobals());

it('gives a computer with a graphics card the graphics-card half of our engine', () => {
  browser({ memory: 16 });
  expect(auto()).toBe('card');
  // Firefox and Safari do not say how much memory there is.
  browser({});
  expect(auto()).toBe('card');
  // Brave says something random.
  browser({ memory: 4, brave: true });
  expect(auto()).toBe('card');
});
it.each([
  ['no WebGL', { card: null }], ['a pretend card on Linux', { card: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device), SwiftShader driver)' }], ['a pretend card on Windows', { card: 'ANGLE (Microsoft, Microsoft Basic Render Driver)' }],
  ['little memory', { memory: 4 }], ['a card that was too slow last time', { slow: true }],
])('gives a computer with %s the half that needs none', (_, o) => {
  browser(o);
  expect(auto()).toBe('flint');
});
it('lets the player and the address overrule it', () => {
  browser({});
  for (const q of ['low', 'medium', 'high', 'ultra'] as const) expect(pickEngine(q, new URLSearchParams())).toBe('card');
  // Nothing to draw on, whatever was chosen.
  browser({ card: null });
  expect(pickEngine('high', new URLSearchParams())).toBe('flint');
  expect(auto('engine=full')).toBe('full');
  browser({ memory: 16 });
  expect(pickEngine('fastest', new URLSearchParams())).toBe('flint');
  expect(auto('engine=flint')).toBe('flint');
});

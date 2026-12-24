import type { QualitySetting } from '../render/Display';

/**
 * Our own engine, Flint, comes in two halves: `card` draws on the graphics card and `flint` does without one.
 * `full` is Three.js's renderer, kept for baking light and for comparing pictures, and only chosen by address.
 */
export type Engine = 'card' | 'flint' | 'full';

const KEY = 'fuseline.engine';
/** Drivers that only pretend to be a graphics card, and do its work on the processor. */
const PRETEND = /swiftshader|llvmpipe|softpipe|basic render|\bwarp\b|software/i;

/** Whether this computer has a graphics card the browser can use. */
const hasCard = (): boolean => {
  const gl = document.createElement('canvas').getContext('webgl2', { failIfMajorPerformanceCaveat: true });
  // Without the extension it cannot store light brighter than white.
  if (!gl?.getExtension('EXT_color_buffer_float')) return false;
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  const name = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
  gl.getExtension('WEBGL_lose_context')?.loseContext();
  return !PRETEND.test(name);
};

/** Notes that this computer struggled with the full graphics, for the next visit on automatic. */
export const rememberSlow = (): void => {
  try {
    localStorage.setItem(KEY, 'flint');
  } catch {
    // Private browsing: it will be found out again next time.
  }
};
const wasSlow = (): boolean => {
  try {
    return localStorage.getItem(KEY) === 'flint';
  } catch {
    return false;
  }
};

export const pickEngine = (quality: QualitySetting, params: URLSearchParams): Engine => {
  const asked = params.get('engine');
  if (asked === 'full' || asked === 'flint' || asked === 'card') return asked;
  if (quality === 'fastest') return 'flint';
  if (quality !== 'auto') return hasCard() ? 'card' : 'flint';
  // Browsers report memory in rough steps. With 4 GB or less there is little room for the full textures. Brave makes the
  // number up to protect its users, so it says nothing there.
  const { deviceMemory, brave } = navigator as { deviceMemory?: number; brave?: unknown };
  const small = !brave && deviceMemory !== undefined && deviceMemory <= 4;
  return small || wasSlow() || !hasCard() ? 'flint' : 'card';
};

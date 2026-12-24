import type { QualitySetting } from '../render/Display';

/** `full` draws on the graphics card. `flint` is our own renderer, which needs none. */
export type Engine = 'full' | 'flint';

const KEY = 'fuseline.engine';
/** Drivers that only pretend to be a graphics card, and do its work on the processor. */
const PRETEND = /swiftshader|llvmpipe|softpipe|basic render|\bwarp\b|software/i;

/** Whether this computer has a graphics card the browser can use. */
const hasCard = (): boolean => {
  const gl = document.createElement('canvas').getContext('webgl2', { failIfMajorPerformanceCaveat: true });
  if (!gl) return false;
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
  if (asked === 'full' || asked === 'flint') return asked;
  if (quality === 'fastest') return 'flint';
  if (quality !== 'auto') return 'full';
  // Browsers report memory in rough steps. With 4 GB or less there is little room for the full textures. Brave makes the
  // number up to protect its users, so it says nothing there.
  const { deviceMemory, brave } = navigator as { deviceMemory?: number; brave?: unknown };
  const small = !brave && deviceMemory !== undefined && deviceMemory <= 4;
  return small || wasSlow() || !hasCard() ? 'flint' : 'full';
};

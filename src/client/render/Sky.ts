import { DataTexture, DataUtils, EquirectangularReflectionMapping, HalfFloatType, LinearFilter, LinearSRGBColorSpace, RGBAFormat } from 'three/webgpu';
import { clamp, dot, lerp, v3, type Vec3 } from '../../shared/math';
import { fbm, smooth } from './noise';

/** HDR equirectangular sky: gradient, haze, sun glow and cirrus. Used as background and as the PMREM source. */
export const createSky = (sun: Vec3): DataTexture => {
  const W = 1024;
  const H = 512;
  const data = new Uint16Array(W * H * 4);
  const one = DataUtils.toHalfFloat(1);
  for (let y = 0; y < H; y++) {
    const phi = ((y + 0.5) / H - 0.5) * Math.PI;
    const cy = Math.cos(phi);
    const sy = Math.sin(phi);
    for (let x = 0; x < W; x++) {
      const a = ((x + 0.5) / W - 0.5) * Math.PI * 2;
      const d = v3(Math.cos(a) * cy, sy, Math.sin(a) * cy);
      let r: number;
      let g: number;
      let b: number;
      if (sy >= 0) {
        const t = Math.pow(1 - sy, 3.2);
        r = lerp(0.13, 0.72, t);
        g = lerp(0.29, 0.76, t);
        b = lerp(0.62, 0.82, t);
        const s = clamp(dot(d, sun), 0, 1);
        const glow = Math.pow(s, 6) * 0.35 + Math.pow(s, 60) * 1.2 + Math.pow(s, 2200) * 30;
        r += glow;
        g += glow * 0.86;
        b += glow * 0.62;
        // Clouds are projected onto a plane so they stretch toward the horizon.
        const k = 0.18 / (sy + 0.12);
        const c = smooth(0.52, 0.78, fbm(d.x * k + 0.5, d.z * k * 1.8 + 0.5, 4, 6, 40)) * smooth(0.02, 0.2, sy) * 0.75;
        const lit = 1.15 + 0.5 * Math.pow(s, 3);
        r = lerp(r, lit, c);
        g = lerp(g, lit * 0.97, c);
        b = lerp(b, lit * 0.93, c);
      } else {
        // Below the horizon only matters for bounce light in the environment map.
        const t = smooth(0, -0.25, sy);
        r = lerp(0.72, 0.4, t);
        g = lerp(0.76, 0.34, t);
        b = lerp(0.82, 0.25, t);
      }
      const i = (y * W + x) * 4;
      data[i] = DataUtils.toHalfFloat(r);
      data[i + 1] = DataUtils.toHalfFloat(g);
      data[i + 2] = DataUtils.toHalfFloat(b);
      data[i + 3] = one;
    }
  }
  const t = new DataTexture(data, W, H, RGBAFormat, HalfFloatType);
  t.mapping = EquirectangularReflectionMapping;
  t.colorSpace = LinearSRGBColorSpace;
  t.minFilter = t.magFilter = LinearFilter;
  t.needsUpdate = true;
  return t;
};

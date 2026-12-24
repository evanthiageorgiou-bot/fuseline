import { DataUtils, type DataTexture } from 'three/webgpu';

/**
 * Light from the whole sky, boiled down to nine colours from which the light on a surface facing any way can be summed.
 * The order and the constants match `skylight` in shaders.ts.
 */
export const gatherSky = (sky: DataTexture, strength: number): Float32Array => {
  const { data, width: W, height: H } = sky.image as unknown as { data: Uint16Array | Float32Array; width: number; height: number };
  const half = data instanceof Uint16Array;
  const out = new Float32Array(36);
  // Every other dot is plenty for something this smooth.
  const S = W > 512 ? 2 : 1;
  for (let y = 0; y < H; y += S) {
    const v = (y + S / 2) / H;
    const tall = ((sky.flipY ? 1 - v : v) - 0.5) * Math.PI;
    const [cy, sy] = [Math.cos(tall), Math.sin(tall)];
    const area = ((2 * Math.PI * S) / W) * ((Math.PI * S) / H) * cy;
    for (let x = 0; x < W; x += S) {
      const a = ((x + S / 2) / W - 0.5) * 2 * Math.PI;
      const [dx, dy, dz] = [Math.cos(a) * cy, sy, Math.sin(a) * cy];
      const basis = [
        0.0795775, 0.1591549 * dy, 0.1591549 * dz, 0.1591549 * dx, 0.2984155 * dx * dy, 0.2984155 * dy * dz, 0.024868 * (3 * dz * dz - 1), 0.2984155 * dx * dz,
        0.0746039 * (dx * dx - dy * dy),
      ];
      const i = (y * W + x) * 4;
      for (let c = 0; c < 3; c++) {
        const l = (half ? DataUtils.fromHalfFloat(data[i + c]) : data[i + c]) * area * strength;
        for (let k = 0; k < 9; k++) out[k * 4 + c] += basis[k] * l;
      }
    }
  }
  return out;
};

import { hash2 } from '../../shared/math';

/** Tileable value noise. `period` is in lattice cells. */
export const tileNoise = (x: number, y: number, period: number, seed = 0): number => {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const fx = x - xi;
  const fy = y - yi;
  const u = fx * fx * (3 - 2 * fx);
  const v = fy * fy * (3 - 2 * fy);
  const m = (n: number): number => ((n % period) + period) % period;
  const x0 = m(xi);
  const x1 = m(xi + 1);
  const y0 = m(yi) + seed * 131;
  const y1 = m(yi + 1) + seed * 131;
  const a = hash2(x0, y0);
  const b = hash2(x1, y0);
  const c = hash2(x0, y1);
  const d = hash2(x1, y1);
  return (a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v) / 4294967295;
};

/** Fractal sum of tileNoise in 0..1. u and v are in 0..1 texture space. */
export const fbm = (u: number, v: number, cells: number, octaves: number, seed = 0): number => {
  let sum = 0;
  let amp = 0.5;
  let total = 0;
  for (let i = 0; i < octaves; i++) {
    sum += amp * tileNoise(u * cells, v * cells, cells, seed + i);
    total += amp;
    amp *= 0.5;
    cells *= 2;
  }
  return sum / total;
};
export const smooth = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

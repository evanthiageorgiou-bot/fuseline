import type { Vec3 } from '../../../shared/math';

const W = 128;
const H = 72;
const NEAR = 0.05;
/** How far behind a building's face something must be to count as hidden. More than the depth of a window recess. */
const MARGIN = 0.45;

interface Solid {
  corners: Float32Array;
}
/** Corners of each face, outward side counter-clockwise, as numbers whose bits say which end of x, y and z. */
const FACES = [[1, 3, 7, 5], [0, 4, 6, 2], [2, 6, 7, 3], [0, 1, 5, 4], [4, 5, 7, 6], [0, 2, 3, 1]];

/**
 * Works out what buildings hide. They are drawn on the processor into a tiny picture of distances, and anything whose
 * whole outline lies behind them is left out. When in doubt, a thing is kept.
 */
export class Hidden {
  /** One over the distance to the nearest building in each dot, rounded toward farther away. Zero where there is none. */
  private readonly near = new Float32Array(W * H);
  private readonly solids: Solid[];
  private readonly m = new Float64Array(16);
  private readonly px: number[] = [];
  private readonly py: number[] = [];
  private readonly view = new Float32Array(24);

  constructor(blocks: Array<{ pos: Vec3; size: Vec3; yaw: number }>) {
    this.solids = blocks.map((b) => {
      const corners = new Float32Array(24);
      const [c, s] = [Math.cos(b.yaw), Math.sin(b.yaw)];
      for (let i = 0; i < 8; i++) {
        const [x, y, z] = [(i & 1 ? 0.5 : -0.5) * b.size.x, (i & 2 ? 0.5 : -0.5) * b.size.y, (i & 4 ? 0.5 : -0.5) * b.size.z];
        corners.set([b.pos.x + x * c + z * s, b.pos.y + y, b.pos.z - x * s + z * c], i * 3);
      }
      return { corners };
    });
  }

  /** Prepares for looking through `m`, the camera's projection times its view, column by column. */
  look(m: ArrayLike<number>): void {
    // Copied: the caller reuses its own.
    this.m.set(m);
    this.near.fill(0);
    for (const s of this.solids) this.draw(s);
  }

  /** Where a point lands: dots across, dots up, and distance ahead, written at `o`. */
  private place(x: number, y: number, z: number, out: Float32Array, o: number): void {
    const { m } = this;
    // Left undivided, since points behind the eye have to be cut off first.
    out[o] = m[0] * x + m[4] * y + m[8] * z + m[12];
    out[o + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
    out[o + 2] = m[3] * x + m[7] * y + m[11] * z + m[15];
  }

  private draw({ corners }: Solid): void {
    const { view, px, py } = this;
    let ahead = 0;
    for (let i = 0; i < 8; i++) {
      this.place(corners[i * 3], corners[i * 3 + 1], corners[i * 3 + 2], view, i * 3);
      if (view[i * 3 + 2] > NEAR) ahead++;
    }
    if (!ahead) return;
    // Entirely past one edge of the view.
    for (const [k, side] of [[0, 1], [0, -1], [1, 1], [1, -1]]) {
      let out = 0;
      for (let i = 0; i < 24; i += 3) if (view[i + k] * side > view[i + 2]) out++;
      if (out === 8) return;
    }
    px.length = py.length = 0;
    // For a solid without dents, the face nearest the eye in any dot is the farthest of the planes that look at the eye.
    const planes: Array<[number, number, number]> = [];
    for (const f of FACES) {
      const [a, b, c] = [f[0] * 3, f[1] * 3, f[2] * 3];
      // In view space scaled to dots: a plane there is A·x + B·y + C·w = D, so 1/w is linear across the picture.
      const [ux, uy, uw] = [view[b] - view[a], view[b + 1] - view[a + 1], view[b + 2] - view[a + 2]];
      const [vx, vy, vw] = [view[c] - view[a], view[c + 1] - view[a + 1], view[c + 2] - view[a + 2]];
      const [nx, ny, nw] = [uy * vw - uw * vy, uw * vx - ux * vw, ux * vy - uy * vx];
      const d = nx * view[a] + ny * view[a + 1] + nw * view[a + 2];
      // The eye is at the origin here. This space is mirrored, so the faces looking at the eye are the positive ones.
      if (d > 1e-9) planes.push([nx / d, ny / d, nw / d]);
      for (let i = 0; i < 4; i++) {
        const [p, q] = [f[i] * 3, f[(i + 1) % 4] * 3];
        const [w0, w1] = [view[p + 2], view[q + 2]];
        if (w0 > NEAR) this.point(view[p], view[p + 1], w0);
        if (w0 > NEAR !== w1 > NEAR) {
          const t = (NEAR - w0) / (w1 - w0);
          this.point(view[p] + (view[q] - view[p]) * t, view[p + 1] + (view[q + 1] - view[p + 1]) * t, NEAR);
        }
      }
    }
    // The eye is inside, which only happens to a free camera: hides nothing.
    if (!planes.length) return;
    this.fill(planes);
  }
  private point(x: number, y: number, w: number): void {
    this.px.push((x / w * 0.5 + 0.5) * W);
    this.py.push((y / w * 0.5 + 0.5) * H);
  }

  /**
   * Fills the outline around the collected points, in dots whose middle it covers. Touching buildings then leave no gap
   * between them; `box` looks one dot further on every side to make up for the edges.
   */
  private fill(planes: Array<[number, number, number]>): void {
    const { px, py, near } = this;
    const order = px.map((_, i) => i).sort((a, b) => py[a] - py[b] || px[a] - px[b]);
    // Two chains from bottom to top: the left side and the right side.
    const chain = (side: number): number[] => {
      const out: number[] = [];
      for (const i of order) {
        while (out.length > 1) {
          const [a, b] = [out[out.length - 2], out[out.length - 1]];
          if (side * ((px[b] - px[a]) * (py[i] - py[a]) - (py[b] - py[a]) * (px[i] - px[a])) > 0) break;
          out.pop();
        }
        out.push(i);
      }
      return out;
    };
    const right = chain(1);
    const left = chain(-1);
    const [low, high] = [py[order[0]], py[order[order.length - 1]]];
    const at = (c: number[], y: number, wide: number): number => {
      let x = wide > 0 ? -Infinity : Infinity;
      for (let i = 0; i + 1 < c.length; i++) {
        const [y0, y1] = [py[c[i]], py[c[i + 1]]];
        if (y < y0 || y > y1) continue;
        const v = y1 > y0 ? px[c[i]] + ((px[c[i + 1]] - px[c[i]]) * (y - y0)) / (y1 - y0) : wide > 0 ? Math.max(px[c[i]], px[c[i + 1]]) : Math.min(px[c[i]], px[c[i + 1]]);
        x = wide > 0 ? Math.max(x, v) : Math.min(x, v);
      }
      return x;
    };
    // The same planes, with positions in dots.
    const flat = planes.map(([a, b, c]) => [(a * 2) / W, (b * 2) / H, c - a - b, Math.abs(a) / W + Math.abs(b) / H]);
    for (let y = Math.max(0, Math.ceil(low - 0.5)); y < Math.min(H, Math.floor(high + 0.5)); y++) {
      const x0 = Math.max(0, Math.ceil(at(left, y + 0.5, -1) - 0.5));
      const x1 = Math.min(W, Math.floor(at(right, y + 0.5, 1) + 0.5));
      for (let x = x0; x < x1; x++) {
        let v = Infinity;
        for (const [a, b, c, slack] of flat) v = Math.min(v, a * (x + 0.5) + b * (y + 0.5) + c - slack);
        const i = y * W + x;
        if (v > near[i]) near[i] = v;
      }
    }
  }

  private readonly spot = new Float32Array(3);
  /** Whether a box is completely behind buildings. */
  box(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): boolean {
    const { spot, near } = this;
    let [l, r, b, t, w] = [Infinity, -Infinity, Infinity, -Infinity, Infinity];
    for (let i = 0; i < 8; i++) {
      this.place(i & 1 ? x1 : x0, i & 2 ? y1 : y0, i & 4 ? z1 : z0, spot, 0);
      if (spot[2] < NEAR) return false;
      const [x, y] = [(spot[0] / spot[2] * 0.5 + 0.5) * W, (spot[1] / spot[2] * 0.5 + 0.5) * H];
      l = Math.min(l, x);
      r = Math.max(r, x);
      b = Math.min(b, y);
      t = Math.max(t, y);
      w = Math.min(w, spot[2]);
    }
    if (w <= MARGIN) return false;
    const [cx0, cx1, cy0, cy1] = [Math.max(0, Math.floor(l) - 1), Math.min(W, Math.ceil(r) + 1), Math.max(0, Math.floor(b) - 1), Math.min(H, Math.ceil(t) + 1)];
    if (cx0 >= cx1 || cy0 >= cy1) return false;
    const limit = 1 / (w - MARGIN);
    for (let y = cy0; y < cy1; y++) for (let x = cx0; x < cx1; x++) if (near[y * W + x] < limit) return false;
    return true;
  }
}

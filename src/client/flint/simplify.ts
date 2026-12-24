/**
 * Thins a mesh by merging corners into neighbours, cheapest change of shape first (quadric error metrics). Corners never
 * move, so skinning, texture places and normals all stay valid: the result is only a shorter index. Used while baking.
 * `look` holds what must stay continuous, a texture place or a colour, as `parts` numbers per corner.
 */
export const simplify = (pos: ArrayLike<number>, look: ArrayLike<number> | null, parts: number, index: ArrayLike<number>, target: number, maxError: number): number[] => {
  // Corners at one place count as one point, however many normals or texture places it has.
  const byPlace = new Map<string, number>();
  const point: number[] = [];
  const at: number[][] = [];
  for (let i = 0; i < pos.length / 3; i++) {
    const p = [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]];
    const key = p.map((x) => Math.round(x * 2e4)).join();
    let k = byPlace.get(key);
    if (k === undefined) {
      byPlace.set(key, (k = at.length));
      at.push(p);
    }
    point.push(k);
  }
  let tris: Array<[number, number, number]> = [];
  for (let i = 0; i < index.length; i += 3) {
    const t: [number, number, number] = [index[i], index[i + 1], index[i + 2]];
    const [a, b, c] = t.map((v) => point[v]);
    if (a !== b && b !== c && a !== c) tris.push(t);
  }
  const Q = at.map(() => new Float64Array(10));
  const plane = (q: Float64Array, n: number[], d: number, w: number): void => {
    const v = [...n, d];
    let k = 0;
    for (let i = 0; i < 4; i++) for (let j = i; j < 4; j++) q[k++] += v[i] * v[j] * w;
  };
  const sub = (a: number[], b: number[]): number[] => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a: number[], b: number[]): number[] => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a: number[], b: number[]): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const unit = (a: number[]): [number[], number] => {
    const l = Math.hypot(...a) || 1e-12;
    return [a.map((x) => x / l), l];
  };
  const normal = (a: number, b: number, c: number): [number[], number] => unit(cross(sub(at[b], at[a]), sub(at[c], at[a])));
  const edges = new Map<string, { n: number[]; a: number; b: number; uses: number; seam: string }>();
  for (const t of tris) {
    const p = t.map((v) => point[v]);
    const [n, l] = normal(p[0], p[1], p[2]);
    for (const k of p) plane(Q[k], n, -dot(n, at[k]), l);
    for (let i = 0; i < 3; i++) {
      const [a, b] = [p[i], p[(i + 1) % 3]];
      const key = a < b ? `${a},${b}` : `${b},${a}`;
      const seam = a < b ? `${t[i]},${t[(i + 1) % 3]}` : `${t[(i + 1) % 3]},${t[i]}`;
      const e = edges.get(key);
      if (e) {
        e.uses++;
        if (e.seam === seam) e.seam = '';
      } else edges.set(key, { n, a, b, uses: 1, seam });
    }
  }
  // Open rims keep their outline, and texture seams mostly do.
  for (const e of edges.values()) {
    if (e.uses > 1 && !e.seam) continue;
    const [d, l] = unit(sub(at[e.b], at[e.a]));
    const [n] = unit(cross(d, e.n));
    const w = l * l * (e.uses === 1 ? 8 : 0.4);
    for (const k of [e.a, e.b]) plane(Q[k], n, -dot(n, at[k]), w);
  }
  const cost = (q: Float64Array, r: Float64Array, p: number[]): number => {
    const v = [p[0], p[1], p[2], 1];
    let k = 0;
    let s = 0;
    for (let i = 0; i < 4; i++) for (let j = i; j < 4; j++) s += (q[k] + r[k++]) * v[i] * v[j] * (i === j ? 1 : 2);
    return Math.max(0, s);
  };
  const same = (v: number, w: number): boolean => {
    for (let k = 0; look && k < parts; k++) if (Math.abs(look[v * parts + k] - look[w * parts + k]) > 1e-4) return false;
    return true;
  };
  while (tris.length > target) {
    const touching = at.map(() => [] as number[]);
    tris.forEach((t, i) => t.forEach((v) => touching[point[v]].push(i)));
    const seen = new Set<string>();
    const list: Array<[number, number, number]> = [];
    for (const t of tris) for (let i = 0; i < 3; i++) for (const [a, b] of [[point[t[i]], point[t[(i + 1) % 3]]], [point[t[(i + 1) % 3]], point[t[i]]]]) {
      const key = `${a},${b}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const area = touching[a].reduce((s, k) => s + normal(point[tris[k][0]], point[tris[k][1]], point[tris[k][2]])[1], 1e-12);
      const c = cost(Q[a], Q[b], at[b]);
      if (Math.sqrt(c / area) < maxError) list.push([c + Math.hypot(...sub(at[a], at[b])) * 1e-9, a, b]);
    }
    list.sort((x, y) => x[0] - y[0]);
    const busy = new Set<number>();
    let left = Math.max(1, Math.min(Math.ceil((tris.length - target) / 2), Math.ceil(list.length / 12)));
    let done = 0;
    for (const [, a, b] of list) {
      if (!left) break;
      if (touching[a].some((k) => tris[k].some((v) => busy.has(point[v])))) continue;
      // A triangle must not turn over.
      const flips = touching[a].some((k) => {
        const p = tris[k].map((v) => point[v]);
        if (p.includes(b)) return false;
        const [n0] = normal(p[0], p[1], p[2]);
        const [q0, q1, q2] = p.map((x) => (x === a ? b : x));
        const [n1, l1] = normal(q0, q1, q2);
        return l1 < 1e-11 || dot(n0, n1) < 0.25;
      });
      if (flips) continue;
      // Each corner continues as the one across the edge on its own side of any seam. Without one, the picture would smear.
      const swap = new Map<number, number>();
      const smears = touching[a].some((k) => tris[k].some((v) => {
        if (point[v] !== a || swap.has(v)) return false;
        for (const j of touching[a]) {
          const [here, there] = [a, b].map((x) => tris[j].find((w) => point[w] === x));
          if (here === undefined || there === undefined || !same(here, v)) continue;
          swap.set(v, there);
          return false;
        }
        return true;
      }));
      if (smears) continue;
      for (const k of touching[a]) {
        const t = tris[k];
        t.forEach((v) => busy.add(point[v]));
        for (let i = 0; i < 3; i++) {
          t[i] = swap.get(t[i]) ?? t[i];
        }
      }
      for (let i = 0; i < 10; i++) Q[b][i] += Q[a][i];
      left--;
      done++;
    }
    tris = tris.filter((t) => {
      const [a, b, c] = t.map((v) => point[v]);
      return a !== b && b !== c && a !== c;
    });
    if (!done) break;
  }
  return tris.flat();
};

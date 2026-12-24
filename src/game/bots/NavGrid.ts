import { dist, dist2d, lerp, type Vec3 } from '../../shared/math';
import { cellAt, type Zone, type MapDef } from '../../shared/map/schema';
import { MOVE } from '../../shared/config/movement';
import type { PhysicsWorld } from '../../shared/sim/physics';

const CELL = 0.5;
const DIRS: ReadonlyArray<readonly [number, number]> = [
  [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1],
];

export interface NavNode extends Vec3 {
  gx: number;
  gz: number;
  links: Array<{ to: number; cost: number }>;
  /** Reachable from the spawns. */
  main: boolean;
  /** Extra cost for hugging walls. */
  tight: number;
}

/** Walkability graph generated from collision geometry, so map edits never need hand-placed waypoints. */
export class NavGrid {
  readonly nodes: NavNode[] = [];
  private readonly cols: number;
  private readonly rows: number;
  private readonly cells: number[][];
  private readonly g: Float32Array;
  private readonly from: Int32Array;
  private readonly stamp: Uint32Array;
  private readonly closed: Uint32Array;
  private run = 0;

  private static readonly cache = new WeakMap<MapDef, NavGrid>();
  /** Building the graph takes long enough to stall other matches, and it never changes, so matches on one map share it. */
  static for(phys: PhysicsWorld): NavGrid {
    let g = NavGrid.cache.get(phys.map);
    if (!g) NavGrid.cache.set(phys.map, (g = new NavGrid(phys)));
    return g;
  }

  private readonly map: MapDef;

  constructor(phys: PhysicsWorld) {
    const { map } = phys;
    this.map = map;
    this.cols = Math.round((map.cols * map.cell) / CELL);
    this.rows = Math.round((map.rows * map.cell) / CELL);
    this.cells = Array.from({ length: this.cols * this.rows }, () => []);
    const down = { x: 0, y: -1, z: 0 };

    for (let gz = 0; gz < this.rows; gz++) {
      for (let gx = 0; gx < this.cols; gx++) {
        const x = map.origin.x + (gx + 0.5) * CELL;
        const z = map.origin.z + (gz + 0.5) * CELL;
        if (cellAt(map, x, z) === '#') continue;
        // Walk down through every surface so floors under roofs are found too.
        let y = 5.5;
        for (let layer = 0; layer < 6 && y > -0.2; layer++) {
          const hit = phys.raycast({ x, y, z }, down, y + 1);
          if (!hit) break;
          if (hit.t > 0.01 && hit.normal.y > 0.69 && phys.playerFits({ x, y: hit.point.y + 0.1, z }, MOVE.standHeight, 0.4)) {
            this.cells[gz * this.cols + gx].push(this.nodes.length);
            this.nodes.push({ x, y: hit.point.y, z, gx, gz, links: [], main: false, tight: 0 });
          }
          y = hit.point.y - 0.05;
          // Skip out of the solid we just entered.
          for (let i = 0; i < 80 && y > -0.2 && phys.blocked({ x, y, z }, down, 0.001); i++) y -= 0.1;
        }
      }
    }
    this.link(phys);
    this.markMain(this.nearest(map.spawnsT[2].pos));
    this.g = new Float32Array(this.nodes.length);
    this.from = new Int32Array(this.nodes.length);
    this.stamp = new Uint32Array(this.nodes.length);
    this.closed = new Uint32Array(this.nodes.length);
  }

  private at(gx: number, gz: number): number[] {
    return gx < 0 || gz < 0 || gx >= this.cols || gz >= this.rows ? [] : this.cells[gz * this.cols + gx];
  }

  private link(phys: PhysicsWorld): void {
    this.nodes.forEach((n) => {
      for (const [dx, dz] of DIRS) {
        const step = Math.hypot(dx, dz) * CELL;
        let linked = false;
        for (const j of this.at(n.gx + dx, n.gz + dz)) {
          if (Math.abs(this.nodes[j].y - n.y) <= MOVE.stepHeight) {
            n.links.push({ to: j, cost: step });
            linked = true;
          }
        }
        if (linked) continue;
        n.tight++;
        // Edge of a ledge: look a little further for somewhere to drop to.
        if (dx !== 0 && dz !== 0) continue;
        for (let k = 1; k <= 3; k++) {
          const x = n.x + dx * CELL * k;
          const z = n.z + dz * CELL * k;
          if (!phys.playerFits({ x, y: n.y + 0.1, z }, MOVE.standHeight, 0.3)) break;
          const below = this.at(n.gx + dx * k, n.gz + dz * k).find((j) => {
            const h = n.y - this.nodes[j].y;
            return h > MOVE.stepHeight && h < 3.4;
          });
          if (below !== undefined) {
            n.links.push({ to: below, cost: step * k + 2.5 });
            break;
          }
        }
      }
    });
  }

  private markMain(start: number): void {
    const stack = [start];
    while (stack.length) {
      const n = this.nodes[stack.pop() as number];
      if (n.main) continue;
      n.main = true;
      for (const l of n.links) if (!this.nodes[l.to].main) stack.push(l.to);
    }
  }

  /** Index of the closest node, searching outward from the position. */
  nearest(p: Vec3): number {
    const { map } = this;
    const gx = Math.floor((p.x - map.origin.x) / CELL);
    const gz = Math.floor((p.z - map.origin.z) / CELL);
    let best = -1;
    let bd = Infinity;
    for (let r = 0; r <= 8; r++) {
      for (let dz = -r; dz <= r; dz++) {
        for (let dx = -r; dx <= r; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
          for (const j of this.at(gx + dx, gz + dz)) {
            const n = this.nodes[j];
            const d = dist2d(n, p) + Math.abs(n.y - p.y) * 2;
            if (d < bd) {
              bd = d;
              best = j;
            }
          }
        }
      }
      if (best >= 0 && bd < r * CELL) break;
    }
    return best;
  }

  /** Can a player walk in a straight line between two points without leaving the graph? */
  walkable(a: Vec3, b: Vec3): boolean {
    const d = dist2d(a, b);
    const steps = Math.ceil(d / 0.25);
    const { map } = this;
    let y = a.y;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const x = lerp(a.x, b.x, t);
      const z = lerp(a.z, b.z, t);
      const j = this.at(Math.floor((x - map.origin.x) / CELL), Math.floor((z - map.origin.z) / CELL)).find(
        (k) => Math.abs(this.nodes[k].y - y) <= MOVE.stepHeight,
      );
      if (j === undefined) return false;
      y = this.nodes[j].y;
    }
    return Math.abs(y - b.y) < 0.6;
  }

  /** A* over the grid. `jitter` varies routes between bots. */
  path(from: Vec3, to: Vec3, jitter = 0): Vec3[] {
    const s = this.nearest(from);
    const e = this.nearest(to);
    if (s < 0 || e < 0) return [];
    const run = ++this.run;
    const goal = this.nodes[e];
    const heap: Array<[number, number]> = [];
    const push = (f: number, n: number): void => {
      let i = heap.push([f, n]) - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (heap[p][0] <= heap[i][0]) break;
        [heap[p], heap[i]] = [heap[i], heap[p]];
        i = p;
      }
    };
    const pop = (): number => {
      const top = heap[0][1];
      const last = heap.pop() as [number, number];
      if (heap.length) {
        heap[0] = last;
        for (let i = 0; ; ) {
          const l = i * 2 + 1;
          const r = l + 1;
          let m = i;
          if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
          if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
          if (m === i) break;
          [heap[m], heap[i]] = [heap[i], heap[m]];
          i = m;
        }
      }
      return top;
    };
    this.g[s] = 0;
    this.from[s] = -1;
    this.stamp[s] = run;
    push(dist(this.nodes[s], goal), s);
    while (heap.length) {
      const c = pop();
      if (c === e) {
        const out: Vec3[] = [];
        for (let n = e; n >= 0; n = this.from[n]) out.push(this.nodes[n]);
        return out.reverse();
      }
      if (this.closed[c] === run) continue;
      this.closed[c] = run;
      for (const l of this.nodes[c].links) {
        const n = this.nodes[l.to];
        const wobble = jitter ? 1 + jitter * (0.5 + 0.5 * Math.sin(n.x * 0.35 + jitter * 40) * Math.cos(n.z * 0.35 - jitter * 25)) : 1;
        const g = this.g[c] + l.cost * wobble + n.tight * 0.12;
        if (this.stamp[l.to] === run && g >= this.g[l.to]) continue;
        this.stamp[l.to] = run;
        this.g[l.to] = g;
        this.from[l.to] = c;
        push(g + dist(n, goal), l.to);
      }
    }
    return [];
  }

  /** Breadth-first search outward from a point; returns the first node that satisfies the test. */
  search(from: Vec3, maxNodes: number, test: (n: NavNode) => boolean): NavNode | null {
    const s = this.nearest(from);
    if (s < 0) return null;
    const seen = new Set([s]);
    const queue = [s];
    for (let i = 0; i < queue.length && i < maxNodes; i++) {
      const n = this.nodes[queue[i]];
      if (i > 0 && test(n)) return n;
      for (const l of n.links) {
        if (!seen.has(l.to)) {
          seen.add(l.to);
          queue.push(l.to);
        }
      }
    }
    return null;
  }

  randomIn(z: Zone, rnd: () => number, accept: (n: NavNode) => boolean = () => true): NavNode | null {
    let fallback: NavNode | null = null;
    const inside = this.inZone(z);
    for (let i = 0; i < 40 && inside.length; i++) {
      const n = inside[Math.floor(rnd() * inside.length)];
      fallback = n;
      if (accept(n)) return n;
    }
    return fallback;
  }
  private readonly zoneCache = new Map<string, NavNode[]>();
  private inZone(z: Zone): NavNode[] {
    let list = this.zoneCache.get(z.id);
    if (!list) {
      list = this.nodes.filter((n) => n.main && n.x > z.min.x && n.x < z.max.x && n.z > z.min.z && n.z < z.max.z && n.y >= z.min.y && n.y <= z.max.y);
      this.zoneCache.set(z.id, list);
    }
    return list;
  }
}

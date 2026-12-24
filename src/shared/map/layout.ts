import type { SurfaceId } from '../config/surfaces';
import { hash2, v3 } from '../math';
import { FLOOR_SURFACE, type Block } from './schema';

interface Rect {
  c: number;
  r: number;
  w: number;
  h: number;
}

/** Greedy rectangle merge over cells matching a predicate. */
const mergeCells = (rows: string[], match: (ch: string) => boolean, maxLen: number): Rect[] => {
  const used = rows.map((r) => Array.from(r, () => false));
  const out: Rect[] = [];
  for (let r = 0; r < rows.length; r++) {
    for (let c = 0; c < rows[r].length; c++) {
      if (used[r][c] || !match(rows[r][c])) continue;
      let w = 1;
      while (w < maxLen && c + w < rows[r].length && !used[r][c + w] && match(rows[r][c + w])) w++;
      let h = 1;
      grow: while (h < maxLen && r + h < rows.length) {
        for (let i = 0; i < w; i++) if (used[r + h][c + i] || !match(rows[r + h][c + i])) break grow;
        h++;
      }
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) used[r + y][c + x] = true;
      out.push({ c, r, w, h });
    }
  }
  return out;
};

/** Turns the ASCII layout into building masses, a ground slab and per-surface floor patches. */
export const compileLayout = (layout: string[], cell: number, ox: number, oz: number): Block[] => {
  const blocks: Block[] = [];
  const width = layout[0].length * cell;
  const depth = layout.length * cell;

  blocks.push({
    id: 'ground', shape: 'box', pos: v3(ox + width / 2, -0.5, oz + depth / 2), size: v3(width, 1, depth), yaw: 0,
    surface: 'paving', visible: false, solid: true, building: false,
  });

  const walls: SurfaceId[] = ['plaster', 'plaster', 'plaster', 'brick', 'plaster', 'concrete'];
  for (const { c, r, w, h } of mergeCells(layout, (ch) => ch === '#', 7)) {
    const seed = hash2(c * 31 + 7, r * 17 + 3);
    const height = 6 + (seed % 5) * 0.75;
    blocks.push({
      id: `bld_${c}_${r}`, shape: 'box', pos: v3(ox + (c + w / 2) * cell, height / 2, oz + (r + h / 2) * cell),
      size: v3(w * cell, height, h * cell), yaw: 0, surface: walls[(seed >>> 8) % walls.length], visible: true, solid: true, building: true,
    });
  }
  for (const ch of Object.keys(FLOOR_SURFACE)) {
    for (const { c, r, w, h } of mergeCells(layout, (x) => x === ch, 8)) {
      blocks.push({
        id: `floor_${c}_${r}`, shape: 'box', pos: v3(ox + (c + w / 2) * cell, -0.25, oz + (r + h / 2) * cell),
        size: v3(w * cell, 0.5, h * cell), yaw: 0, surface: FLOOR_SURFACE[ch], visible: true, solid: false, building: false,
      });
    }
  }
  return blocks;
};

import { DataUtils, type BufferAttribute, type Material, type Mesh } from 'three/webgpu';

/** Bytes per corner: place (12), direction (4), picture position (8), colour (4), baked light (8). */
export const CORNER = 36;
/** The level is cut into squares this wide, so what is behind the player is not drawn. */
const CELL = 7;
/** Colours are stored in bytes and may go a little above one. */
export const COLOR_RANGE = 2;

export interface Piece {
  material: Material;
  /** Which of the pieces share a material: they follow each other in the list. */
  mesh: number;
  first: number;
  count: number;
  min: [number, number, number];
  max: [number, number, number];
}
export interface PackedLevel {
  corners: ArrayBuffer;
  /** Places alone, for the passes that only need distance. */
  places: Float32Array<ArrayBuffer>;
  index: Uint32Array<ArrayBuffer>;
  pieces: Piece[];
}

const pack10 = (x: number, y: number, z: number): number => {
  const f = (v: number): number => Math.round(Math.max(-1, Math.min(1, v)) * 511) & 1023;
  return (f(x) | (f(y) << 10) | (f(z) << 20)) >>> 0;
};

/** Packs everything that never moves into one block of corners, and sorts its triangles by surface and by place. */
export const packLevel = (meshes: Mesh[]): PackedLevel => {
  const total = meshes.reduce((n, m) => n + m.geometry.getAttribute('position').count, 0);
  const corners = new ArrayBuffer(total * CORNER);
  const f32 = new Float32Array(corners);
  const u32 = new Uint32Array(corners);
  const u16 = new Uint16Array(corners);
  const u8 = new Uint8Array(corners);
  const places = new Float32Array(total * 3);
  const pieces: Piece[] = [];
  const lists: number[][] = [];
  let base = 0;
  let first = 0;
  meshes.forEach((mesh, id) => {
    const g = mesh.geometry;
    const at = (name: string): BufferAttribute | undefined => g.getAttribute(name) as BufferAttribute | undefined;
    const pos = g.getAttribute('position') as BufferAttribute;
    const [nrm, uv, col, lit] = [at('normal'), at('uv'), at('color'), at('bakedLight') ?? at('stain')];
    for (let i = 0; i < pos.count; i++) {
      const b = (base + i) * CORNER;
      const w = b / 4;
      for (let k = 0; k < 3; k++) f32[w + k] = places[(base + i) * 3 + k] = pos.getComponent(i, k);
      u32[w + 3] = nrm ? pack10(nrm.getX(i), nrm.getY(i), nrm.getZ(i)) : pack10(0, 1, 0);
      f32[w + 4] = uv?.getX(i) ?? 0;
      f32[w + 5] = uv?.getY(i) ?? 0;
      for (let k = 0; k < 4; k++) {
        u8[b + 24 + k] = k === 3 ? 255 : Math.min(255, Math.round(((col?.getComponent(i, k) ?? 1) / COLOR_RANGE) * 255));
        u16[b / 2 + 14 + k] = DataUtils.toHalfFloat(lit?.getComponent(i, k) ?? (k === 3 ? 1 : 0));
      }
    }
    const src = g.index?.array ?? Uint32Array.from({ length: pos.count }, (_, i) => i);
    const cells = new Map<string, number[]>();
    for (let t = 0; t < src.length; t += 3) {
      const mid = (k: number): number => (pos.getComponent(src[t], k) + pos.getComponent(src[t + 1], k) + pos.getComponent(src[t + 2], k)) / 3;
      const key = `${Math.floor(mid(0) / CELL)},${Math.floor(mid(2) / CELL)}`;
      let list = cells.get(key);
      if (!list) cells.set(key, (list = []));
      list.push(src[t] + base, src[t + 1] + base, src[t + 2] + base);
    }
    for (const list of cells.values()) {
      const min: Piece['min'] = [Infinity, Infinity, Infinity];
      const max: Piece['max'] = [-Infinity, -Infinity, -Infinity];
      for (const i of list) for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k], places[i * 3 + k]);
        max[k] = Math.max(max[k], places[i * 3 + k]);
      }
      pieces.push({ material: mesh.material as Material, mesh: id, first, count: list.length, min, max });
      lists.push(list);
      first += list.length;
    }
    base += pos.count;
  });
  const index = new Uint32Array(first);
  pieces.forEach((p, i) => index.set(lists[i], p.first));
  return { corners, places, index, pieces };
};

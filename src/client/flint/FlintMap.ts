import type { BufferGeometry } from 'three/webgpu';
import type { MapDef } from '../../shared/map/schema';
import { lightStamp } from '../render/BakedLight';
import { BAKE_VERSION, SUN } from '../render/LightBaker';

/** One map as Flint draws it. Made ahead of time by `bake.ts`, and stored in public/assets/flint/. */
export interface FlintMap {
  /** Names of the surfaces the faces use, then of the pictures the props use. */
  surfaces: string[];
  /** 29 numbers a face: four corners of x, y, z, then u, v (in repeats) and light x, y (in dots) for each, then the surface. */
  faces: Float32Array;
  lightWidth: number;
  /** Red, green, blue per dot. 128 leaves the texture as it is. */
  light: Uint8Array;
  /** Models standing in the level: position, uv and light (screen brightness times 128) per corner. */
  props: Array<{ picture: number; verts: Float32Array; index: Uint16Array }>;
}
export const FACE = 29;
export const PROP = 8;
/** Raise this when the file's layout or how it is made changes. */
const FLINT_VERSION = 1;
/** Changes whenever the map or its light does, so an outdated file is never used. */
export const flintStamp = (map: MapDef): number => lightStamp(map, SUN, BAKE_VERSION * 1000 + FLINT_VERSION);

export const writeMap = (m: FlintMap, stamp: number): Uint8Array<ArrayBuffer> => {
  const head = new TextEncoder().encode(JSON.stringify({ surfaces: m.surfaces, faces: m.faces.length / FACE, lightWidth: m.lightWidth, light: m.light.length, props: m.props.map((p) => [p.picture, p.verts.length, p.index.length]) }));
  const pad = (n: number): number => (n + 3) & ~3;
  const parts: ArrayBufferView[] = [m.faces, ...m.props.flatMap((p) => [p.verts, p.index]), m.light];
  const out = new Uint8Array(8 + pad(head.length) + parts.reduce((s, p) => s + pad(p.byteLength), 0));
  new DataView(out.buffer).setUint32(0, stamp, true);
  new DataView(out.buffer).setUint32(4, head.length, true);
  out.set(head, 8);
  let at = 8 + pad(head.length);
  for (const p of parts) {
    out.set(new Uint8Array(p.buffer, p.byteOffset, p.byteLength), at);
    at += pad(p.byteLength);
  }
  return out;
};
const pipe = async (data: Uint8Array<ArrayBuffer>, through: CompressionStream | DecompressionStream): Promise<ArrayBuffer> => new Response(new Blob([data]).stream().pipeThrough(through)).arrayBuffer();
export const pack = async (data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> => new Uint8Array(await pipe(data, new CompressionStream('gzip')));
export const unpack = (data: ArrayBuffer): Promise<ArrayBuffer> => pipe(new Uint8Array(data), new DecompressionStream('gzip'));

/** Null when the file belongs to another version of the map. */
export const readMap = (data: ArrayBuffer, stamp: number): FlintMap | null => {
  if (data.byteLength < 8) return null;
  const v = new DataView(data);
  if (v.getUint32(0, true) !== stamp) return null;
  const size = v.getUint32(4, true);
  const head = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 8, size))) as { surfaces: string[]; faces: number; lightWidth: number; light: number; props: Array<[number, number, number]> };
  let at = 8 + ((size + 3) & ~3);
  const take = (bytes: number): number => {
    const from = at;
    at += (bytes + 3) & ~3;
    return from;
  };
  const faces = new Float32Array(data, take(head.faces * FACE * 4), head.faces * FACE);
  const props = head.props.map(([picture, verts, index]) => ({ picture, verts: new Float32Array(data, take(verts * 4), verts), index: new Uint16Array(data, take(index * 2), index) }));
  return { surfaces: head.surfaces, faces, lightWidth: head.lightWidth, light: new Uint8Array(data, take(head.light), head.light), props };
};

/** Thinned-out versions of the game's models: for each geometry, which of its own corners the remaining triangles use. */
export const writeThin = (list: Map<number, Uint32Array>): Uint8Array<ArrayBuffer> => {
  const all = [...list].flatMap(([key, index]) => [key, index.length, ...index]);
  return new Uint8Array(new Uint32Array(all).buffer);
};
export const readThin = (data: ArrayBuffer): Map<number, Uint32Array> => {
  const all = new Uint32Array(data);
  const out = new Map<number, Uint32Array>();
  for (let at = 0; at + 2 <= all.length; at += 2 + all[at + 1]) out.set(all[at], all.subarray(at + 2, at + 2 + all[at + 1]));
  return out;
};

export const FLINT_FILES = 'assets/flint/';
/** One of our engine's own files, unpacked. Null when it is not there. */
export const fetched = async (name: string): Promise<ArrayBuffer | null> => {
  const res = await fetch(FLINT_FILES + name).catch(() => null);
  return res?.ok ? unpack(await res.arrayBuffer()) : null;
};

/** Names a geometry by its size and a sample of its corners, so the thinned version made for it can be found again. */
export const shapeKey = (g: BufferGeometry): number => {
  const pos = g.getAttribute('position');
  let h = 0x811c9dc5;
  const add = (v: number): void => void (h = Math.imul(h ^ (v & 0xffff), 0x01000193) >>> 0);
  add(pos.count);
  add(g.index?.count ?? 0);
  const step = Math.max(1, Math.floor(pos.count / 40));
  for (let i = 0; i < pos.count; i += step) for (let k = 0; k < 3; k++) add(Math.round(pos.getComponent(i, k) * 1000));
  return h;
};

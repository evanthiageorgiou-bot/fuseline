import { SURFACES } from '../../shared/config/surfaces';
import type { MapDef } from '../../shared/map/schema';

/** Brightest bounce light the file can hold. Anything above is clipped, and nothing in the maps comes close. */
const RANGE = 6;

/** FNV-1a over 32-bit integers. */
const mix = (h: number, v: number): number => {
  for (let i = 0; i < 4; i++) h = Math.imul(h ^ ((v >>> (i * 8)) & 255), 0x01000193) >>> 0;
  return h;
};
const START = 0x811c9dc5;

/** Changes whenever anything that affects a map's light does, so an outdated file is never used. */
export const lightStamp = (map: MapDef, sun: { intensity: number; color: number[] }, version: number): number => {
  let h = mix(START, version);
  const add = (...v: number[]): void => v.forEach((x) => (h = mix(h, Math.round(x * 1000))));
  add(sun.intensity, ...sun.color, map.sunDir.x, map.sunDir.y, map.sunDir.z);
  for (const b of map.blocks) if (b.solid) add(b.pos.x, b.pos.y, b.pos.z, b.size.x, b.size.y, b.size.z, b.yaw, b.shape.length, ...SURFACES[b.surface].color);
  for (const l of map.lamps) add(l.pos.x, l.pos.y, l.pos.z, l.intensity, ...l.color);
  return h;
};
/** Identifies one mesh by where its vertices are. */
export const meshKey = (positions: Float32Array, normals: Float32Array): number => {
  let h = mix(START, positions.length);
  for (let i = 0; i < positions.length; i++) h = mix(h, Math.round(positions[i] * 50) * 16 + Math.round(normals[i] * 4));
  return h;
};

/** Light worked out ahead of time: per mesh, four bytes per vertex. Square roots keep precision where it is dark. */
export class BakedLight {
  private readonly meshes = new Map<number, Uint8Array>();

  constructor(readonly stamp: number) {}

  /** Null when the file belongs to another version of the map. */
  static read(data: ArrayBuffer, stamp: number): BakedLight | null {
    const v = new DataView(data);
    if (data.byteLength < 4 || v.getUint32(0, true) !== stamp) return null;
    const out = new BakedLight(stamp);
    for (let at = 4; at + 8 <= data.byteLength; ) {
      const size = v.getUint32(at + 4, true) * 4;
      if (at + 8 + size > data.byteLength) return null;
      out.meshes.set(v.getUint32(at, true), new Uint8Array(data, at + 8, size));
      at += 8 + size;
    }
    return out;
  }
  write(): Uint8Array<ArrayBuffer> {
    const out = new Uint8Array(4 + [...this.meshes.values()].reduce((s, m) => s + 8 + m.length, 0));
    const v = new DataView(out.buffer);
    v.setUint32(0, this.stamp, true);
    let at = 4;
    for (const [key, m] of this.meshes) {
      v.setUint32(at, key, true);
      v.setUint32(at + 4, m.length / 4, true);
      out.set(m, at + 8);
      at += 8 + m.length;
    }
    return out;
  }

  get(key: number): Float32Array | null {
    const m = this.meshes.get(key);
    return m ? Float32Array.from(m, (b, i) => (i % 4 === 3 ? 1 : RANGE) * (b / 255) ** 2) : null;
  }
  set(key: number, light: Float32Array): void {
    this.meshes.set(key, Uint8Array.from(light, (x, i) => Math.round(Math.sqrt(Math.min(1, Math.max(0, x / (i % 4 === 3 ? 1 : RANGE)))) * 255)));
  }
}

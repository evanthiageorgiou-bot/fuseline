import { clamp, wrapAngle } from '../math';
import { createSim, type InputCmd, type PlayerSim } from '../types';
import type { NetPlayer, NetProjectile, SelfState, Snapshot } from './protocol';

const MSG_INPUT = 1;
const MSG_SNAPSHOT = 2;

/** Growable little-endian writer. */
class Writer {
  private buf = new ArrayBuffer(1024);
  private view = new DataView(this.buf);
  private at = 0;
  private need(n: number): void {
    if (this.at + n <= this.buf.byteLength) return;
    const next = new ArrayBuffer(this.buf.byteLength * 2);
    new Uint8Array(next).set(new Uint8Array(this.buf));
    this.buf = next;
    this.view = new DataView(next);
  }
  reset(): this {
    this.at = 0;
    return this;
  }
  u8(v: number): void {
    this.need(1);
    this.view.setUint8(this.at, v);
    this.at += 1;
  }
  u16(v: number): void {
    this.need(2);
    this.view.setUint16(this.at, v, true);
    this.at += 2;
  }
  u32(v: number): void {
    this.need(4);
    this.view.setUint32(this.at, v, true);
    this.at += 4;
  }
  f32(v: number): void {
    this.need(4);
    this.view.setFloat32(this.at, v, true);
    this.at += 4;
  }
  f64(v: number): void {
    this.need(8);
    this.view.setFloat64(this.at, v, true);
    this.at += 8;
  }
  finish(): Uint8Array<ArrayBuffer> {
    return new Uint8Array(this.buf.slice(0, this.at));
  }
}

/** Bounds-checked reader: DataView throws RangeError on truncated input, which callers treat as a bad packet. */
class Reader {
  private readonly view: DataView;
  private at = 0;
  constructor(data: Uint8Array) {
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }
  u8(): number {
    return this.view.getUint8(this.at++);
  }
  u16(): number {
    this.at += 2;
    return this.view.getUint16(this.at - 2, true);
  }
  u32(): number {
    this.at += 4;
    return this.view.getUint32(this.at - 4, true);
  }
  f32(): number {
    this.at += 4;
    return this.view.getFloat32(this.at - 4, true);
  }
  f64(): number {
    this.at += 8;
    return this.view.getFloat64(this.at - 8, true);
  }
}

const w = new Writer();
const TAU = Math.PI * 2;
const packAngle = (a: number): number => Math.round(((wrapAngle(a) + Math.PI) / TAU) * 65535);
const unpackAngle = (v: number): number => (v / 65535) * TAU - Math.PI;

export const encodeInput = (cmds: readonly InputCmd[]): Uint8Array<ArrayBuffer> => {
  w.reset().u8(MSG_INPUT);
  w.u8(cmds.length);
  for (const c of cmds) {
    w.u32(c.seq);
    w.u16(c.buttons);
    w.f32(c.yaw);
    w.f32(c.pitch);
    w.u8(c.select);
    w.f64(c.viewTick);
  }
  return w.finish();
};

/** Returns null for anything malformed; never throws on hostile input. */
export const decodeInput = (data: Uint8Array): InputCmd[] | null => {
  try {
    const r = new Reader(data);
    if (r.u8() !== MSG_INPUT) return null;
    const n = r.u8();
    if (n > 32) return null;
    const out: InputCmd[] = [];
    for (let i = 0; i < n; i++) {
      const c = { seq: r.u32(), buttons: r.u16(), yaw: r.f32(), pitch: r.f32(), select: r.u8(), viewTick: r.f64() };
      if (!Number.isFinite(c.yaw) || !Number.isFinite(c.pitch) || !Number.isFinite(c.viewTick) || c.select > 8 || Math.abs(c.yaw) > 1e5) return null;
      c.pitch = Math.fround(clamp(c.pitch, -1.55, 1.55));
      out.push(c);
    }
    return out;
  } catch {
    return null;
  }
};

const writeSim = (s: PlayerSim): void => {
  for (const v of [s.x, s.y, s.z, s.vx, s.vy, s.vz, s.duck, s.landSlow, s.stride, s.recoil, s.bloom, s.ads]) w.f32(v);
  w.u8(
    (s.grounded ? 1 : 0) | (s.onLadder ? 2 : 0) | (s.jumpHeld ? 4 : 0) | (s.fireHeld ? 8 : 0) | (s.frozen ? 16 : 0) | (s.primed ? 32 : 0),
  );
  for (const v of [s.clock, s.ladderLock, s.nextFire, s.reloadEnd, s.drawEnd, s.lastShot]) w.u32(v);
  w.u8(s.active);
  w.u16(s.owned);
  for (const v of [...s.mag, ...s.reserve, ...s.nades]) w.u8(v);
};

const readSim = (r: Reader): PlayerSim => {
  const s = createSim();
  s.x = r.f32();
  s.y = r.f32();
  s.z = r.f32();
  s.vx = r.f32();
  s.vy = r.f32();
  s.vz = r.f32();
  s.duck = r.f32();
  s.landSlow = r.f32();
  s.stride = r.f32();
  s.recoil = r.f32();
  s.bloom = r.f32();
  s.ads = r.f32();
  const f = r.u8();
  s.grounded = (f & 1) !== 0;
  s.onLadder = (f & 2) !== 0;
  s.jumpHeld = (f & 4) !== 0;
  s.fireHeld = (f & 8) !== 0;
  s.frozen = (f & 16) !== 0;
  s.primed = (f & 32) !== 0;
  s.clock = r.u32();
  s.ladderLock = r.u32();
  s.nextFire = r.u32();
  s.reloadEnd = r.u32();
  s.drawEnd = r.u32();
  s.lastShot = r.u32();
  s.active = r.u8();
  s.owned = r.u16();
  s.mag = [r.u8(), r.u8(), r.u8()];
  s.reserve = [r.u8(), r.u8(), r.u8()];
  s.nades = [r.u8(), r.u8(), r.u8()];
  return s;
};

export const encodeSnapshot = (s: Snapshot): Uint8Array<ArrayBuffer> => {
  w.reset().u8(MSG_SNAPSHOT);
  w.u32(s.tick);
  w.u32(s.ack);
  w.u8(s.phase);
  w.u32(s.phaseEnd);
  w.u8(s.round);
  w.u8(s.scoreT);
  w.u8(s.scoreCT);
  w.u8(s.bomb.state);
  w.f32(s.bomb.x);
  w.f32(s.bomb.y);
  w.f32(s.bomb.z);
  w.u8(Math.round(clamp(s.bomb.progress, 0, 1) * 255));
  w.u16(s.alive);
  w.u8(s.self ? 1 : 0);
  if (s.self) {
    writeSim(s.self.sim);
    w.u8(s.self.hp);
    w.u8(s.self.armor);
    w.u8((s.self.helmet ? 1 : 0) | (s.self.kit ? 2 : 0) | (s.self.canBuy ? 4 : 0));
    w.u16(s.self.money);
  }
  w.u8(s.players.length);
  for (const p of s.players) {
    w.u8(p.id);
    w.u8(p.flags);
    w.f32(p.x);
    w.f32(p.y);
    w.f32(p.z);
    w.u16(packAngle(p.yaw));
    w.u16(packAngle(p.pitch));
    w.u8(Math.round(p.duck * 255));
    w.u8(p.weapon);
    w.u8(p.hp);
  }
  w.u8(s.projectiles.length);
  for (const p of s.projectiles) {
    w.u16(p.id);
    w.u8(p.weapon);
    w.f32(p.x);
    w.f32(p.y);
    w.f32(p.z);
  }
  return w.finish();
};

export const decodeSnapshot = (data: Uint8Array): Snapshot | null => {
  const r = new Reader(data);
  if (r.u8() !== MSG_SNAPSHOT) return null;
  const head = { tick: r.u32(), ack: r.u32(), phase: r.u8(), phaseEnd: r.u32(), round: r.u8(), scoreT: r.u8(), scoreCT: r.u8() };
  const bomb = { state: r.u8(), x: r.f32(), y: r.f32(), z: r.f32(), progress: r.u8() / 255 };
  const alive = r.u16();
  let self: SelfState | null = null;
  if (r.u8()) {
    const sim = readSim(r);
    const hp = r.u8();
    const armor = r.u8();
    const f = r.u8();
    self = { sim, hp, armor, helmet: (f & 1) !== 0, kit: (f & 2) !== 0, canBuy: (f & 4) !== 0, money: r.u16() };
  }
  const players: NetPlayer[] = [];
  for (let n = r.u8(); n > 0; n--) {
    players.push({
      id: r.u8(), flags: r.u8(), x: r.f32(), y: r.f32(), z: r.f32(), yaw: unpackAngle(r.u16()), pitch: unpackAngle(r.u16()),
      duck: r.u8() / 255, weapon: r.u8(), hp: r.u8(),
    });
  }
  const projectiles: NetProjectile[] = [];
  for (let n = r.u8(); n > 0; n--) projectiles.push({ id: r.u16(), weapon: r.u8(), x: r.f32(), y: r.f32(), z: r.f32() });
  return { ...head, bomb, alive, self, players, projectiles };
};

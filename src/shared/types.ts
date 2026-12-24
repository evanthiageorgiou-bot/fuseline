import type { Vec3 } from './math';
import { MOVE } from './config/movement';
import { WeaponId } from './config/weapons';

export enum Team {
  None = 0,
  /** Attackers: plant the charge. */
  T = 1,
  /** Defenders: hold the sites. */
  CT = 2,
}
export const enemyOf = (t: Team): Team => (t === Team.T ? Team.CT : Team.T);

export enum Phase {
  Warmup = 0,
  Buy = 1,
  Live = 2,
  Planted = 3,
  RoundEnd = 4,
  MatchEnd = 5,
}

export enum BombState {
  None = 0,
  Carried = 1,
  Dropped = 2,
  Planted = 3,
  Defused = 4,
  Exploded = 5,
}

export enum Btn {
  Forward = 1 << 0,
  Back = 1 << 1,
  Left = 1 << 2,
  Right = 1 << 3,
  Jump = 1 << 4,
  Duck = 1 << 5,
  Walk = 1 << 6,
  Fire = 1 << 7,
  Ads = 1 << 8,
  Reload = 1 << 9,
  Use = 1 << 10,
}

/** One tick of player intent. Humans and bots both produce these; nothing else moves a player. */
export interface InputCmd {
  seq: number;
  buttons: number;
  yaw: number;
  pitch: number;
  /** Weapon to switch to, or None to keep the current one. */
  select: WeaponId;
  /** Server tick (fractional) at which the client was drawing remote players. Drives lag compensation. */
  viewTick: number;
}

/**
 * Complete predicted state of one player. Everything the shared step function reads or
 * writes is here, so a snapshot of it is enough to replay unacknowledged commands exactly.
 */
export interface PlayerSim {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  /** 0 standing, 1 fully crouched. */
  duck: number;
  grounded: boolean;
  onLadder: boolean;
  jumpHeld: boolean;
  fireHeld: boolean;
  /** Movement and firing locked (buy freeze, planting, defusing). */
  frozen: boolean;
  /** 0..1 landing slowdown. */
  landSlow: number;
  stride: number;
  /** Counts this player's commands. All timers below are in this clock, not server ticks. */
  clock: number;
  ladderLock: number;

  active: WeaponId;
  /** Bitmask of owned weapon ids. */
  owned: number;
  mag: [number, number, number];
  reserve: [number, number, number];
  nades: [number, number, number];
  nextFire: number;
  /** 0 when not reloading. */
  reloadEnd: number;
  drawEnd: number;
  /** Fractional index into the recoil pattern. */
  recoil: number;
  bloom: number;
  lastShot: number;
  ads: number;
  primed: boolean;
}

export const createSim = (): PlayerSim => ({
  x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, duck: 0, grounded: false, onLadder: false, jumpHeld: false, fireHeld: false, frozen: false,
  landSlow: 0, stride: 0, clock: 0, ladderLock: 0, active: WeaponId.Knife, owned: 1 << WeaponId.Knife, mag: [0, 0, 0], reserve: [0, 0, 0],
  nades: [0, 0, 0], nextFire: 0, reloadEnd: 0, drawEnd: 0, recoil: 0, bloom: 0, lastShot: 0, ads: 0, primed: false,
});

export const cloneSim = (s: PlayerSim): PlayerSim => ({
  ...s, mag: [...s.mag], reserve: [...s.reserve], nades: [...s.nades],
});

export const owns = (s: PlayerSim, id: WeaponId): boolean => (s.owned & (1 << id)) !== 0;
export const eyeHeight = (duck: number): number => MOVE.standEye + (MOVE.duckEye - MOVE.standEye) * duck;
export const bodyHeight = (duck: number): number => MOVE.standHeight + (MOVE.duckHeight - MOVE.standHeight) * duck;
export const eyePos = (s: Pick<PlayerSim, 'x' | 'y' | 'z' | 'duck'>): Vec3 => ({ x: s.x, y: s.y + eyeHeight(s.duck), z: s.z });

/** Side effects of a simulation step. The server acts on them; the client plays them as predicted feedback. */
export type SimEvent =
  | { k: 'shot'; weapon: WeaponId; dir: Vec3; origin: Vec3 }
  | { k: 'melee'; dir: Vec3; origin: Vec3 }
  | { k: 'throw'; weapon: WeaponId; dir: Vec3; origin: Vec3 }
  | { k: 'dry' }
  | { k: 'reload'; weapon: WeaponId }
  | { k: 'draw'; weapon: WeaponId }
  | { k: 'step' }
  | { k: 'jump' }
  | { k: 'land'; speed: number };

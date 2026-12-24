import { DEG } from '../math';

export enum WeaponId {
  None = 0,
  Knife = 1,
  Pistol = 2,
  Smg = 3,
  Rifle = 4,
  HE = 5,
  Flash = 6,
  Smoke = 7,
  Bomb = 8,
}

export type WeaponClass = 'melee' | 'gun' | 'grenade' | 'bomb';

export interface WeaponDef {
  id: WeaponId;
  /** Key into the asset manifest. */
  key: string;
  name: string;
  cls: WeaponClass;
  slot: 1 | 2 | 3 | 4 | 5;
  price: number;
  killReward: number;
  damage: number;
  /** Damage multiplier per 12.7 m travelled. */
  falloff: number;
  /** Fraction of damage that goes through armour. */
  armorPen: number;
  /** Metres of resistance-1 material the round can cross. */
  penetration: number;
  headMul: number;
  interval: number;
  auto: boolean;
  mag: number;
  reserve: number;
  reload: number;
  draw: number;
  speed: number;
  range: number;
  spread: { base: number; duck: number; move: number; air: number; perShot: number; max: number; recover: number };
  /** ADS field-of-view multiplier; 1 disables ADS. */
  adsFov: number;
  /** Aim offset per consecutive shot, [up, right] radians. */
  pattern: ReadonlyArray<readonly [number, number]>;
}

const deg = (list: Array<[number, number]>): Array<[number, number]> => list.map(([u, r]) => [u * DEG, r * DEG]);

const RIFLE_PATTERN = deg([
  [0, 0], [0.5, 0.05], [1.3, -0.1], [2.4, 0.1], [3.6, 0.25], [4.8, 0.1], [5.8, -0.35], [6.6, -0.9], [7.1, -0.5], [7.4, 0.5],
  [7.6, 1.5], [7.7, 2.3], [7.6, 2.7], [7.8, 2.2], [7.9, 2.5], [7.9, 1.6], [8.0, 0.4], [8.1, -0.8], [8.1, -1.7], [8.0, -2.4],
  [8.1, -2.8], [8.2, -2.5], [8.2, -2.7], [8.1, -1.9], [8.2, -0.8], [8.3, 0.3], [8.3, 1.1], [8.2, 1.6], [8.3, 1.2], [8.3, 0.6],
]);
const SMG_PATTERN = deg([
  [0, 0], [0.3, 0], [0.8, 0.1], [1.4, 0.2], [2.0, 0.1], [2.6, -0.2], [3.1, -0.5], [3.5, -0.8], [3.8, -0.6], [4.0, -0.1],
  [4.2, 0.4], [4.3, 0.9], [4.3, 1.2], [4.4, 1.0], [4.5, 0.6], [4.5, 0.1], [4.6, -0.4], [4.6, -0.9], [4.6, -1.2], [4.7, -0.9],
  [4.7, -0.4], [4.8, 0.1], [4.8, 0.6], [4.8, 1.0], [4.8, 1.1], [4.9, 0.8], [4.9, 0.3], [4.9, -0.2], [4.9, -0.5], [4.9, -0.3],
]);
const PISTOL_PATTERN = deg([[0, 0], [0.9, 0.1], [1.7, -0.15], [2.4, 0.2], [2.9, -0.2], [3.2, 0.2]]);
const NO_SPREAD = { base: 0, duck: 0, move: 0, air: 0, perShot: 0, max: 0, recover: 0.1 };

const base = {
  price: 0, killReward: 300, damage: 0, falloff: 1, armorPen: 1, penetration: 0, headMul: 4, interval: 0.5, auto: false,
  mag: 0, reserve: 0, reload: 0, draw: 0.6, speed: 6.22, range: 0, spread: NO_SPREAD, adsFov: 1, pattern: [[0, 0]] as Array<[number, number]>,
};

export const WEAPONS: Record<WeaponId, WeaponDef> = {
  [WeaponId.None]: { ...base, id: WeaponId.None, key: 'none', name: 'Empty', cls: 'melee', slot: 3 },
  [WeaponId.Knife]: {
    ...base, id: WeaponId.Knife, key: 'knife', name: 'Knife', cls: 'melee', slot: 3, killReward: 1500, damage: 40, armorPen: 0.85,
    headMul: 1, interval: 0.5, auto: true, speed: 6.35, range: 1.7, draw: 0.5,
  },
  [WeaponId.Pistol]: {
    ...base, id: WeaponId.Pistol, key: 'pistol', name: 'Corda 9', cls: 'gun', slot: 2, damage: 31, falloff: 0.9, armorPen: 0.52,
    penetration: 0.35, interval: 0.15, mag: 15, reserve: 60, reload: 2.1, draw: 0.6, speed: 6.1, range: 120,
    spread: { base: 0.0055, duck: 0.75, move: 0.018, air: 0.09, perShot: 0.011, max: 0.05, recover: 0.2 },
    pattern: PISTOL_PATTERN,
  },
  [WeaponId.Smg]: {
    ...base, id: WeaponId.Smg, key: 'smg', name: 'Vesk SMG', cls: 'gun', slot: 1, price: 1250, killReward: 600, damage: 27, falloff: 0.86,
    armorPen: 0.6, penetration: 0.4, interval: 0.07, auto: true, mag: 30, reserve: 120, reload: 2.1, draw: 0.8, speed: 6.1, range: 120,
    spread: { base: 0.009, duck: 0.8, move: 0.02, air: 0.07, perShot: 0.0022, max: 0.026, recover: 0.2 },
    adsFov: 0.82, pattern: SMG_PATTERN,
  },
  [WeaponId.Rifle]: {
    ...base, id: WeaponId.Rifle, key: 'rifle', name: 'KR-7 Rifle', cls: 'gun', slot: 1, price: 2700, damage: 36, falloff: 0.98,
    armorPen: 0.775, penetration: 0.9, interval: 0.1, auto: true, mag: 30, reserve: 90, reload: 2.45, draw: 1, speed: 5.5, range: 200,
    spread: { base: 0.0042, duck: 0.72, move: 0.075, air: 0.15, perShot: 0.0032, max: 0.026, recover: 0.27 },
    adsFov: 0.68, pattern: RIFLE_PATTERN,
  },
  [WeaponId.HE]: { ...base, id: WeaponId.HE, key: 'he', name: 'HE Grenade', cls: 'grenade', slot: 4, price: 300, damage: 98, armorPen: 0.6 },
  [WeaponId.Flash]: { ...base, id: WeaponId.Flash, key: 'flash', name: 'Flashbang', cls: 'grenade', slot: 4, price: 200 },
  [WeaponId.Smoke]: { ...base, id: WeaponId.Smoke, key: 'smoke', name: 'Smoke Grenade', cls: 'grenade', slot: 4, price: 300 },
  [WeaponId.Bomb]: { ...base, id: WeaponId.Bomb, key: 'bomb', name: 'Charge', cls: 'bomb', slot: 5, speed: 6.35 },
};

export const GUNS = [WeaponId.Pistol, WeaponId.Smg, WeaponId.Rifle] as const;
export const GRENADES = [WeaponId.HE, WeaponId.Flash, WeaponId.Smoke] as const;
/** Index into ammo arrays, or -1. */
export const gunIndex = (id: WeaponId): number => GUNS.indexOf(id as (typeof GUNS)[number]);
export const nadeIndex = (id: WeaponId): number => GRENADES.indexOf(id as (typeof GRENADES)[number]);

/** Aim offset for a fractional recoil index. */
export const recoilOffset = (def: WeaponDef, index: number): [number, number] => {
  const p = def.pattern;
  const i = Math.min(Math.max(index, 0), p.length - 1);
  const a = Math.floor(i);
  const b = Math.min(a + 1, p.length - 1);
  const t = i - a;
  return [p[a][0] + (p[b][0] - p[a][0]) * t, p[a][1] + (p[b][1] - p[a][1]) * t];
};

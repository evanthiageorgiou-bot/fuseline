import type { SurfaceId } from '../config/surfaces';
import type { WeaponId } from '../config/weapons';
import type { Vec3 } from '../math';
import type { HitGroup } from '../sim/hitboxes';
import type { BombState, Phase, PlayerSim, Team } from '../types';

/*
 * Wire format: hot-path data (commands, snapshots) is binary, see codec.ts.
 * Rare or irregular data (joins, purchases, events) is JSON text on the same ordered socket.
 */

export type BuyItem = 'pistol' | 'smg' | 'rifle' | 'he' | 'flash' | 'smoke' | 'armor' | 'helmet' | 'kit';

export type ClientMsg =
  | { t: 'join'; v: number; name: string; team: Team }
  | { t: 'buy'; item: BuyItem }
  | { t: 'ping'; at: number; rtt: number };

export interface RosterEntry {
  id: number;
  name: string;
  team: Team;
  bot: boolean;
  kills: number;
  deaths: number;
  money: number;
  ping: number;
}

export type NetSound = 'step' | 'jump' | 'land' | 'reload' | 'draw' | 'dry' | 'bounce' | 'plant' | 'defuse' | 'swing';

export type GameEvent =
  | { k: 'shot'; id: number; w: WeaponId; o: Vec3; end: Vec3; imp: Array<[Vec3, Vec3, SurfaceId]> }
  | { k: 'blood'; pos: Vec3; dir: Vec3 }
  | { k: 'sound'; id: number; s: NetSound; pos: Vec3; w?: WeaponId }
  | { k: 'boom'; pos: Vec3; big: boolean }
  | { k: 'pop'; pos: Vec3 }
  | { k: 'smoke'; pos: Vec3; until: number }
  | { k: 'kill'; killer: number; victim: number; w: WeaponId; head: boolean; wall: boolean; dir: Vec3 }
  | { k: 'phase'; phase: Phase; winner: Team; reason: string }
  | { k: 'bomb'; state: BombState; by: number; site: string }
  /** Private: sent only to the player concerned. */
  | { k: 'hit'; group: HitGroup; dmg: number; kill: boolean }
  | { k: 'hurt'; from: Vec3; dmg: number }
  | { k: 'blind'; until: number; from: number }
  | { k: 'buy'; ok: boolean };

export type ServerMsg =
  | { t: 'welcome'; id: number; tick: number; v: number; bots: number }
  | { t: 'roster'; list: RosterEntry[] }
  | { t: 'events'; tick: number; list: GameEvent[] }
  | { t: 'pong'; at: number; tickMs: number }
  | { t: 'error'; msg: string };

export enum PFlag {
  Alive = 1,
  Grounded = 2,
  Reloading = 4,
  Ladder = 8,
  Busy = 16,
  Bomb = 32,
}

export interface NetPlayer {
  id: number;
  flags: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  duck: number;
  weapon: WeaponId;
  hp: number;
}
export interface NetProjectile {
  id: number;
  weapon: WeaponId;
  x: number;
  y: number;
  z: number;
}
export interface SelfState {
  sim: PlayerSim;
  hp: number;
  armor: number;
  helmet: boolean;
  kit: boolean;
  money: number;
  canBuy: boolean;
}
export interface Snapshot {
  tick: number;
  /** Last command from this client the server has applied. */
  ack: number;
  phase: Phase;
  phaseEnd: number;
  round: number;
  scoreT: number;
  scoreCT: number;
  bomb: { state: BombState; x: number; y: number; z: number; progress: number };
  self: SelfState | null;
  players: NetPlayer[];
  projectiles: NetProjectile[];
}

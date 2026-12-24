import type { SurfaceId } from '../config/surfaces';
import type { WeaponId } from '../config/weapons';
import type { MapId } from '../map/maps';
import type { Vec3 } from '../math';
import type { Profile } from '../progress';
import type { HitGroup } from '../sim/hitboxes';
import type { BombState, Phase, PlayerSim, Team } from '../types';

/*
 * Wire format: hot-path data (commands, snapshots) is binary, see codec.ts.
 * Rare or irregular data (joins, purchases, events) is JSON text on the same ordered socket.
 */

export type BuyItem = 'pistol' | 'smg' | 'rifle' | 'he' | 'flash' | 'smoke' | 'armor' | 'helmet' | 'kit';

/** Names travel to other people's screens, so only letters, digits and a little punctuation survive. */
export const cleanName = (raw: unknown): string => [...(typeof raw === 'string' ? raw : '').slice(0, 64).replace(/[^\p{L}\p{N} _.-]/gu, '').trim()].slice(0, 16).join('').trim() || 'Player';

export type ClientMsg =
  | { t: 'join'; v: number; name: string; team: Team; /** Secret account code: 32 hex digits. */ code?: string; /** Private lobby to enter, or '' to open a new one. */ lobby?: string; /** Return to the match just lost, and to nothing else. */ back?: boolean }
  /** In a private lobby: change your side or, for its leader, the map; or start. */
  | { t: 'lobby'; team?: Team; map?: MapId; start?: boolean }
  /** Leaving on purpose, so the place need not be kept. */
  | { t: 'leave' }
  /** The map named by the server's 'match' message is loaded. */
  | { t: 'ready' }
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
  /** Lost their connection; a bot plays for them until they return. */
  away: boolean;
  /** 0 for bots. */
  level: number;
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
  /** `from` is only rough when the attacker is out of sight. */
  | { k: 'hurt'; from: Vec3; dmg: number }
  /** Damage dealt to and taken from each enemy, on your death or at the end of the round. */
  | { k: 'report'; rows: Array<{ id: number; dealt: number; hits: number; taken: number; hitsTaken: number }> }
  | { k: 'blind'; until: number; from: number }
  | { k: 'buy'; ok: boolean };

export type ServerMsg =
  /** Still looking for people. `left` counts down to starting with bots. */
  | { t: 'queue'; waiting: number; need: number; left: number; full: boolean }
  /** The private lobby you are in, sent whenever it changes. `you` is your index in `members`. */
  | { t: 'lobby'; code: string; map: MapId; size: number; /** Whether bots fill the empty places. */ bots: boolean; you: number; members: Array<{ name: string; team: Team; leader: boolean }>; note?: string }
  /** A match was found: load this map, then answer 'ready'. */
  | { t: 'match'; map: MapId }
  /** Your own record, on joining and after every round. */
  | { t: 'profile'; profile: Profile }
  | { t: 'welcome'; id: number; tick: number; v: number; bots: number; /** 1 when the server keeps bullet spread to itself, so own impacts come from its events. */ hidden: number }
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
  /** Bit per living player id. Enemies out of view are missing from `players` but still counted here. */
  alive: number;
  self: SelfState | null;
  players: NetPlayer[];
  projectiles: NetProjectile[];
}

import { WeaponId, WEAPONS } from '../shared/config/weapons';
import { ECONOMY } from '../shared/config/rules';
import { createSim, type InputCmd, type PlayerSim, Team } from '../shared/types';
import type { BotBrain } from './bots/BotBrain';

export interface ServerPlayer {
  id: number;
  name: string;
  team: Team;
  brain: BotBrain | null;
  /** A person who lost their connection and may be back. `brain` stands in for them meanwhile. */
  away: boolean;
  sim: PlayerSim;
  yaw: number;
  pitch: number;
  alive: boolean;
  hp: number;
  armor: number;
  helmet: boolean;
  kit: boolean;
  money: number;
  kills: number;
  deaths: number;
  ping: number;
  level: number;
  queue: InputCmd[];
  /** Highest sequence received and highest applied. */
  received: number;
  ack: number;
  /** Commands this player may still run; refills at one per tick so sending faster gains nothing. */
  budget: number;
  starved: number;
  buttons: number;
  /** Ticks of planting or defusing. */
  busy: number;
  blindUntil: number;
  respawnAt: number;
  /** Seeds bullet spread together with the command number. Redrawn after every shot when spread is hidden. */
  spreadKey: number;
  /** Usual distance between the server and this player's view of it, in ticks. */
  viewLag: number;
}

export const createPlayer = (id: number, name: string, team: Team): ServerPlayer => ({
  id, name, team, brain: null, away: false, sim: createSim(), yaw: 0, pitch: 0, alive: false, hp: 0, armor: 0, helmet: false, kit: false,
  money: ECONOMY.start, kills: 0, deaths: 0, ping: 0, level: 0, queue: [], received: 0, ack: 0, budget: 4, starved: 0, buttons: 0, busy: 0,
  blindUntil: 0, respawnAt: 0, spreadKey: id, viewLag: -1,
});

export const giveWeapon = (s: PlayerSim, id: WeaponId, gunIdx: number): void => {
  const def = WEAPONS[id];
  if (def.slot === 1) s.owned &= ~((1 << WeaponId.Rifle) | (1 << WeaponId.Smg));
  s.owned |= 1 << id;
  s.mag[gunIdx] = def.mag;
  s.reserve[gunIdx] = def.reserve;
};

export const refillAmmo = (s: PlayerSim): void => {
  [WeaponId.Pistol, WeaponId.Smg, WeaponId.Rifle].forEach((id, i) => {
    s.mag[i] = WEAPONS[id].mag;
    s.reserve[i] = WEAPONS[id].reserve;
  });
};

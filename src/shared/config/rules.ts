import { secs } from '../constants';

/** Match rules and economy. Times are in ticks. */
export const RULES = {
  warmup: secs(10),
  freeze: secs(8),
  /** Buying stays open this long after the freeze ends. */
  buyGrace: secs(15),
  round: secs(100),
  roundEnd: secs(5),
  matchEnd: secs(14),
  bombFuse: secs(38),
  plantTime: secs(3),
  defuseTime: secs(8),
  defuseKitTime: secs(4),
  respawnWarmup: secs(2),
  winScore: 7,
  halfRounds: 6,
  bombDamage: 500,
  bombRadius: 22,
  smokeDuration: secs(16),
  smokeRadius: 3.4,
} as const;

export const ECONOMY = {
  start: 800,
  max: 16000,
  win: 3250,
  winByBomb: 3500,
  lossBase: 1400,
  lossStep: 500,
  lossMaxSteps: 4,
  plantBonus: 300,
  plantTeamLoss: 600,
  armor: 650,
  helmet: 350,
  kit: 400,
} as const;

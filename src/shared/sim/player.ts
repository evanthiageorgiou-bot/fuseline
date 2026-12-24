import type { InputCmd, PlayerSim, SimEvent } from '../types';
import { stepMovement } from './movement';
import type { PhysicsWorld } from './physics';
import { stepWeapon } from './weapon';

const F = Math.fround;

/**
 * Advances one player by one command. The server, the predicting client and bots all call exactly this.
 * Continuous state is rounded to f32 because that is what goes over the wire: without it, a replay from a
 * snapshot would start from slightly different numbers than the original prediction.
 */
export const stepPlayer = (s: PlayerSim, cmd: InputCmd, playerId: number, phys: PhysicsWorld, out: SimEvent[]): void => {
  s.clock++;
  stepMovement(s, cmd, phys, out);
  stepWeapon(s, cmd, playerId, out);
  s.x = F(s.x);
  s.y = F(s.y);
  s.z = F(s.z);
  s.vx = F(s.vx);
  s.vy = F(s.vy);
  s.vz = F(s.vz);
  s.duck = F(s.duck);
  s.landSlow = F(s.landSlow);
  s.stride = F(s.stride);
  s.recoil = F(s.recoil);
  s.bloom = F(s.bloom);
  s.ads = F(s.ads);
};

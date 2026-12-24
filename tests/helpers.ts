import { SALTWORKS } from '../src/shared/map/saltworks';
import { initPhysics, PhysicsWorld } from '../src/shared/sim/physics';
import { WeaponId } from '../src/shared/config/weapons';
import { createSim, type InputCmd, type PlayerSim, type SimEvent } from '../src/shared/types';
import { stepPlayer } from '../src/shared/sim/player';

export const makeWorld = async (): Promise<PhysicsWorld> => {
  await initPhysics();
  return new PhysicsWorld(SALTWORKS);
};
export const cmd = (seq: number, buttons = 0, yaw = 0, pitch = 0, select = WeaponId.None): InputCmd => ({
  seq, buttons, yaw: Math.fround(yaw), pitch: Math.fround(pitch), select, viewTick: 0,
});
export const simAt = (x: number, y: number, z: number): PlayerSim => ({ ...createSim(), x: Math.fround(x), y: Math.fround(y), z: Math.fround(z) });
export const run = (s: PlayerSim, phys: PhysicsWorld, ticks: number, buttons: number, yaw = 0, pitch = 0): SimEvent[] => {
  const ev: SimEvent[] = [];
  for (let i = 0; i < ticks; i++) stepPlayer(s, cmd(s.clock + 1, buttons, yaw, pitch), 1, phys, ev);
  return ev;
};

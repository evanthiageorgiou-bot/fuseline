import { Match } from '../src/game/Match';
import type { PhysicsWorld } from '../src/shared/sim/physics';
import { BombState, Phase } from '../src/shared/types';

export interface MatchStats {
  ticks: number;
  avgMs: number;
  worstMs: number;
  kills: number;
  plants: number;
  rounds: number;
  restarted: boolean;
  lowest: number;
  phases: Set<Phase>;
  reasons: Record<string, number>;
}

/** Plays one full bot match (until the warmup after the scoreboard) as fast as the CPU allows. */
export const playMatch = (phys: PhysicsWorld, seed: number): MatchStats => {
  const m = new Match(phys, { teamSize: 5, bots: true, seed, difficulty: 0.6 });
  const s: MatchStats = { ticks: 0, avgMs: 0, worstMs: 0, kills: 0, plants: 0, rounds: 0, restarted: false, lowest: 0, phases: new Set(), reasons: {} };
  let ended = false;
  const t0 = performance.now();
  while (m.tick < 64 * 60 * 30 && !s.restarted) {
    const a = performance.now();
    m.step();
    s.worstMs = Math.max(s.worstMs, performance.now() - a);
    s.phases.add(m.phase);
    for (const e of m.drainEvents().all) {
      if (e.k === 'kill') s.kills++;
      if (e.k === 'bomb' && e.state === BombState.Planted) s.plants++;
      if (e.k !== 'phase') continue;
      if (e.phase === Phase.RoundEnd) {
        s.rounds++;
        s.reasons[e.reason] = (s.reasons[e.reason] ?? 0) + 1;
      }
      if (e.phase === Phase.MatchEnd) ended = true;
      if (e.phase === Phase.Warmup && ended) s.restarted = true;
    }
    for (const p of m.players.values()) s.lowest = Math.min(s.lowest, p.sim.y);
  }
  s.ticks = m.tick;
  s.avgMs = (performance.now() - t0) / m.tick;
  return s;
};

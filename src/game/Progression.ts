import type { GameEvent } from '../shared/net/protocol';
import { type Profile, XP } from '../shared/progress';
import { BombState, Phase, Team } from '../shared/types';
import type { Match } from './Match';

/** An identity that outlives one match. Whoever hosts the match decides where it is kept. */
export interface Account {
  profile: Profile;
  save(): void;
}

/** How far one match can move a rating. */
const K = 32;

/** Turns what happens in a match into experience and records for the people playing it. */
export class Progression {
  /** Accounts whose profile changed since the last call to `take`. */
  private readonly changed = new Set<number>();

  constructor(private readonly match: Match, private readonly accountOf: (id: number) => Account | undefined) {}

  observe(events: GameEvent[]): void {
    for (const e of events) this.on(e);
  }
  /** Players to tell about their new totals. */
  take(): number[] {
    const out = [...this.changed];
    this.changed.clear();
    return out;
  }

  private on(e: GameEvent): void {
    const { match } = this;
    // Warmup is practice.
    if (match.round === 0) return;
    if (e.k === 'kill') {
      const killer = match.players.get(e.killer);
      const victim = match.players.get(e.victim);
      const dead = this.accountOf(e.victim);
      if (dead) dead.profile.deaths++;
      const by = this.accountOf(e.killer);
      if (!by || !killer || !victim || killer.team === victim.team) return;
      by.profile.kills++;
      by.profile.xp += victim.brain ? XP.killBot : XP.kill;
    } else if (e.k === 'bomb' && (e.state === BombState.Planted || e.state === BombState.Defused)) {
      const by = this.accountOf(e.by);
      if (by) by.profile.xp += XP.objective;
    } else if (e.k === 'phase' && e.phase === Phase.RoundEnd) this.each((a, team) => (a.profile.xp += team === e.winner ? XP.round : 0));
    else if (e.k === 'phase' && e.phase === Phase.MatchEnd) this.matchOver(e.winner);
  }

  private matchOver(winner: Team): void {
    const mean = (t: Team): number | null => {
      const all = this.match.team(t).flatMap((p) => this.accountOf(p.id)?.profile.rating ?? []);
      return all.length ? all.reduce((s, r) => s + r, 0) / all.length : null;
    };
    const [t, ct] = [mean(Team.T), mean(Team.CT)];
    this.each((a, team) => {
      const p = a.profile;
      const won = team === winner;
      p.matches++;
      if (won) p.wins++;
      p.xp += XP.match + (won ? XP.win : 0);
      if (t === null || ct === null) return;
      const gap = team === Team.T ? ct - t : t - ct;
      const score = winner === Team.None ? 0.5 : won ? 1 : 0;
      p.rating = Math.max(100, Math.round(p.rating + K * (score - 1 / (1 + 10 ** (gap / 400)))));
    });
  }

  private each(run: (a: Account, team: Team) => void): void {
    for (const p of this.match.players.values()) {
      const a = this.accountOf(p.id);
      if (!a) continue;
      run(a, p.team);
      a.save();
      this.changed.add(p.id);
    }
  }
}

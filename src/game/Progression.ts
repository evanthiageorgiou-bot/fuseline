import type { GameEvent } from '../shared/net/protocol';
import { type Profile, XP } from '../shared/progress';
import { BombState, Phase, Team } from '../shared/types';
import type { Match } from './Match';
import type { ServerPlayer } from './ServerPlayer';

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

  constructor(private readonly match: Match, private readonly accountOf: (id: number) => Account | undefined, private readonly counted = true) {}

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
    // Warmup is practice, and private matches would make it easy to trade kills with a friend.
    if (match.round === 0 || !this.counted) return;
    if (e.k === 'kill') {
      const killer = match.players.get(e.killer);
      const victim = match.players.get(e.victim);
      // Nothing a stand-in bot does goes on the record of the person it plays for.
      const dead = victim?.away ? undefined : this.accountOf(e.victim);
      if (dead) dead.profile.deaths++;
      const by = killer?.away ? undefined : this.accountOf(e.killer);
      if (!by || !killer || !victim || killer.team === victim.team) return;
      by.profile.kills++;
      by.profile.xp += victim.brain ? XP.killBot : XP.kill;
    } else if (e.k === 'bomb' && (e.state === BombState.Planted || e.state === BombState.Defused)) {
      const by = match.players.get(e.by)?.away ? undefined : this.accountOf(e.by);
      if (by) by.profile.xp += XP.objective;
    } else if (e.k === 'phase' && e.phase === Phase.RoundEnd) this.each((a, p) => (a.profile.xp += p.team === e.winner && !p.away ? XP.round : 0));
    else if (e.k === 'phase' && e.phase === Phase.MatchEnd) this.matchOver(e.winner);
  }

  private matchOver(winner: Team): void {
    const change = this.ratings();
    this.each((a, { team, away }) => {
      const won = team === winner;
      a.profile.matches++;
      if (won) a.profile.wins++;
      if (!away) a.profile.xp += XP.match + (won ? XP.win : 0);
      change(a.profile, team, winner === Team.None ? 0.5 : won ? 1 : 0);
    });
  }

  /** Walking out on other people counts as losing, or quitting would be the way to protect a rating. */
  abandon(id: number): void {
    const p = this.match.players.get(id);
    const a = this.accountOf(id);
    if (!p || !a || !this.counted || this.match.round === 0 || this.match.phase === Phase.MatchEnd) return;
    const people = (t: Team): boolean => this.match.team(t).some((x) => this.accountOf(x.id));
    if (!people(Team.T) || !people(Team.CT)) return;
    a.profile.matches++;
    this.ratings()(a.profile, p.team, 0);
    a.save();
  }

  /** Works out rating changes from the averages of the two sides as they stand now. Does nothing against bots alone. */
  private ratings(): (p: Profile, team: Team, score: number) => void {
    const mean = (t: Team): number | null => {
      const all = this.match.team(t).flatMap((p) => this.accountOf(p.id)?.profile.rating ?? []);
      return all.length ? all.reduce((s, r) => s + r, 0) / all.length : null;
    };
    const [t, ct] = [mean(Team.T), mean(Team.CT)];
    return (p, team, score) => {
      if (t === null || ct === null) return;
      const gap = team === Team.T ? ct - t : t - ct;
      p.rating = Math.max(100, Math.round(p.rating + K * (score - 1 / (1 + 10 ** (gap / 400)))));
    };
  }

  private each(run: (a: Account, p: ServerPlayer) => void): void {
    for (const p of this.match.players.values()) {
      const a = this.accountOf(p.id);
      if (!a) continue;
      run(a, p);
      a.save();
      this.changed.add(p.id);
    }
  }
}

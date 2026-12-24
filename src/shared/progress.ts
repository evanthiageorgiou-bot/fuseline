/** What the game remembers about a player. Kept by the server for online play and by the browser for bot matches. */
export interface Profile {
  name: string;
  xp: number;
  matches: number;
  wins: number;
  kills: number;
  deaths: number;
  /** Matchmaking skill. Only matches with people on both sides move it. */
  rating: number;
}
export const newProfile = (name: string): Profile => ({ name, xp: 0, matches: 0, wins: 0, kills: 0, deaths: 0, rating: 1000 });

/** Bots are worth less, so nobody levels up fastest by avoiding people. */
export const XP = { kill: 10, killBot: 5, objective: 15, round: 10, match: 25, win: 75 } as const;

/** Total experience needed to reach a level: 0, 200, 600, 1200, 2000 and so on. */
export const xpFor = (level: number): number => 100 * level * (level - 1);
export const levelOf = (xp: number): number => Math.floor((1 + Math.sqrt(1 + Math.max(0, xp) / 25)) / 2);

/** Accepts only a well-formed profile, so a damaged save cannot break the game. */
export const readProfile = (raw: unknown): Profile | null => {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.name !== 'string') return null;
  const out = newProfile(r.name.slice(0, 16));
  for (const k of ['xp', 'matches', 'wins', 'kills', 'deaths', 'rating'] as const) {
    const v = r[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null;
    out[k] = v;
  }
  return out;
};

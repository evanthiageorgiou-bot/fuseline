import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Match } from '../src/game/Match';
import { Progression } from '../src/game/Progression';
import { Accounts } from '../src/server/Accounts';
import { Lobby, type LobbyOptions } from '../src/server/Lobby';
import { PROTOCOL_VERSION } from '../src/shared/constants';
import type { ServerMsg } from '../src/shared/net/protocol';
import { levelOf, newProfile, XP, xpFor } from '../src/shared/progress';
import { initPhysics } from '../src/shared/sim/physics';
import { Phase, Team } from '../src/shared/types';
import { makeWorld } from './helpers';

// These tests run on a made-up clock, so nothing in them may wait for the physics engine to load.
beforeAll(initPhysics);

let dir = '';
let file = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fuseline-'));
  file = join(dir, 'accounts.json');
});
afterEach(() => rmSync(dir, { recursive: true }));

const code = (n: number): string => n.toString(16).padStart(32, '0');

/** Players who load instantly and answer the server the way the real client does. */
const world = (opts: Partial<LobbyOptions> = {}, accounts = new Accounts(file)) => {
  const lobby = new Lobby({ teamSize: 5, bots: true, difficulty: 0.5, wait: 10, maxMatches: 3, ...opts }, accounts);
  let now = 1000;
  const enter = (n: number, loads = true) => {
    const got: ServerMsg[] = [];
    const me = {
      got, closed: false,
      sendBinary: (): void => {},
      sendText: (t: string): void => {
        const m = JSON.parse(t) as ServerMsg;
        got.push(m);
        if (m.t === 'match' && loads) queueMicrotask(() => lobby.onText(me, '{"t":"ready"}'));
      },
      close: (): void => void (me.closed = true),
      has: (t: ServerMsg['t']): boolean => got.some((m) => m.t === t),
    };
    lobby.connect(me);
    lobby.onText(me, JSON.stringify({ t: 'join', v: PROTOCOL_VERSION, name: `p${n}`, team: 0, code: code(n) }));
    return me;
  };
  const wait = async (seconds: number): Promise<void> => {
    for (let i = 0; i < seconds * 4; i++) {
      lobby.pump((now += 250));
      await new Promise((r) => setTimeout(r));
    }
  };
  return { lobby, enter, wait };
};

describe('matchmaking', () => {
  it('starts a full five against five as soon as ten people are waiting', async () => {
    const { lobby, enter, wait } = world();
    const all = Array.from({ length: 10 }, (_, i) => enter(i));
    await wait(3);
    expect(all.every((c) => c.has('welcome'))).toBe(true);
    expect(lobby.rooms.size).toBe(1);
    const players = [...[...lobby.rooms][0].host.match.players.values()];
    expect(players).toHaveLength(10);
    expect(players.some((p) => p.brain)).toBe(false);
    expect(players.filter((p) => p.team === Team.T)).toHaveLength(5);
  });
  it('puts people of similar skill together and splits them fairly', async () => {
    const saved = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [Accounts.idOf(code(i)), { ...newProfile(`p${i}`), xp: 1, rating: i % 2 ? 1600 + i : 800 + i }]));
    writeFileSync(file, JSON.stringify(saved));
    const { lobby, enter, wait } = world();
    for (let i = 0; i < 20; i++) enter(i);
    await wait(4);
    expect(lobby.rooms.size).toBe(2);
    for (const r of lobby.rooms) {
      const skill = (t?: Team): number[] => [...r.guests].filter((g) => t === undefined || g.team === t).map((g) => g.account?.profile.rating ?? 0);
      expect(Math.max(...skill()) - Math.min(...skill())).toBeLessThan(50);
      const sum = (t: Team): number => skill(t).reduce((a, b) => a + b, 0);
      expect(Math.abs(sum(Team.T) - sum(Team.CT))).toBeLessThan(15);
    }
  });
  it('fills up with bots after a while, then gives their places to whoever comes next', async () => {
    const { lobby, enter, wait } = world();
    const a = enter(1);
    await wait(5);
    expect(a.has('match')).toBe(false);
    expect(a.got.find((m) => m.t === 'queue')).toMatchObject({ waiting: 1, need: 10 });
    await wait(8);
    expect(a.has('welcome')).toBe(true);
    const b = enter(2);
    await wait(12);
    expect(b.has('welcome')).toBe(true);
    expect(lobby.rooms.size).toBe(1);
    const humans = [...[...lobby.rooms][0].host.match.players.values()].filter((p) => !p.brain);
    expect(humans.map((p) => p.team).sort()).toEqual([Team.T, Team.CT]);
    lobby.disconnect(a, true);
    lobby.disconnect(b, true);
    expect(lobby.rooms.size).toBe(0);
  });
  it('waits a little for slow loaders, then starts without them', async () => {
    const { lobby, enter, wait } = world({ wait: 0 });
    const fast = enter(1);
    enter(2, false);
    await wait(5);
    expect(fast.has('welcome')).toBe(true);
    const { match } = [...lobby.rooms][0].host;
    expect(match.tick).toBe(0);
    await wait(15);
    expect(match.tick).toBeGreaterThan(0);
  });
  it('lets one account play in one place at a time', async () => {
    const { enter, wait } = world({ wait: 0 });
    const first = enter(7);
    await wait(2);
    const second = enter(7);
    await wait(2);
    expect(first.closed).toBe(true);
    expect(second.has('welcome')).toBe(true);
  });
});

describe('accounts', () => {
  it('come back after a restart, and the file holds no usable code', () => {
    const before = new Accounts(file);
    const a = before.open(Accounts.idOf(code(5)), 'Ana');
    a.profile.xp = 250;
    a.save();
    before.flush();
    expect(readFileSync(file, 'utf8')).not.toContain(code(5));
    const again = new Accounts(file).open(Accounts.idOf(code(5)), 'Ana B');
    expect(again.profile).toMatchObject({ name: 'Ana B', xp: 250 });
    expect(levelOf(again.profile.xp)).toBe(2);
  });
  it('sets a damaged file aside instead of overwriting it', () => {
    writeFileSync(file, '{ not json');
    expect(new Accounts(file).open('x', 'a').profile.xp).toBe(0);
  });
  it('levels need more experience each time', () => {
    for (let l = 1; l < 60; l++) {
      expect(levelOf(xpFor(l))).toBe(l);
      expect(levelOf(xpFor(l + 1) - 1)).toBe(l);
    }
  });
  it('rewards kills, rounds and wins, and moves ratings only between people', async () => {
    const m = new Match(await makeWorld(), { teamSize: 5, bots: true, seed: 1, difficulty: 0.5 });
    const a = m.addHuman('a', Team.T);
    const b = m.addHuman('b', Team.CT);
    if (!a || !b) throw new Error('no slot');
    const accounts = new Map([a, b].map((p) => [p.id, { profile: newProfile(p.name), save: (): void => {} }]));
    const pr = new Progression(m, (id) => accounts.get(id));
    const bot = m.team(Team.CT).find((p) => p.brain);
    const kill = (killer: number, victim: number) => ({ k: 'kill' as const, killer, victim, w: 4, head: false, wall: false, dir: { x: 0, y: 0, z: 0 } });
    pr.observe([kill(a.id, b.id)]);
    expect(accounts.get(a.id)?.profile.xp).toBe(0); // Warmup.
    m.round = 1;
    pr.observe([kill(a.id, b.id), kill(a.id, bot?.id ?? 0)]);
    pr.observe([{ k: 'phase', phase: Phase.RoundEnd, winner: Team.T, reason: '' }, { k: 'phase', phase: Phase.MatchEnd, winner: Team.T, reason: '' }]);
    const [pa, pb] = [accounts.get(a.id)?.profile, accounts.get(b.id)?.profile];
    expect(pa).toMatchObject({ kills: 2, wins: 1, matches: 1, xp: XP.kill + XP.killBot + XP.round + XP.match + XP.win, rating: 1016 });
    expect(pb).toMatchObject({ deaths: 1, wins: 0, matches: 1, xp: XP.match, rating: 984 });
  });
});

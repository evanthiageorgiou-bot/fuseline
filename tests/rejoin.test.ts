import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Accounts } from '../src/server/Accounts';
import { Lobby, type LobbyOptions } from '../src/server/Lobby';
import { PROTOCOL_VERSION } from '../src/shared/constants';
import type { ClientMsg, ServerMsg } from '../src/shared/net/protocol';
import { initPhysics } from '../src/shared/sim/physics';
import { Phase, Team } from '../src/shared/types';

beforeAll(initPhysics);
let dir = '';
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'fuseline-'))));
afterEach(() => rmSync(dir, { recursive: true }));

const code = (n: number): string => n.toString(16).padStart(32, '0');
type Got<T extends ServerMsg['t']> = Extract<ServerMsg, { t: T }>;

const world = (opts: Partial<LobbyOptions> = {}) => {
  const accounts = new Accounts(join(dir, 'a.json'));
  const lobby = new Lobby({ teamSize: 5, bots: true, difficulty: 0.5, wait: 0, maxMatches: 3, ...opts }, accounts);
  let now = 1000;
  const enter = (n: number, room?: string) => {
    const got: ServerMsg[] = [];
    const me = {
      got, closed: false,
      sendBinary: (): void => {},
      sendText: (t: string): void => {
        const m = JSON.parse(t) as ServerMsg;
        got.push(m);
        if (m.t === 'match') queueMicrotask(() => lobby.onText(me, '{"t":"ready"}'));
      },
      close: (): void => void (me.closed = true),
      say: (m: ClientMsg): void => lobby.onText(me, JSON.stringify(m)),
      last: <T extends ServerMsg['t']>(t: T): Got<T> | undefined => got.filter((m): m is Got<T> => m.t === t).at(-1),
    };
    lobby.connect(me);
    me.say({ t: 'join', v: PROTOCOL_VERSION, name: `p${n}`, team: 0, code: code(n), ...(room === undefined ? {} : { lobby: room }) });
    return me;
  };
  const wait = async (seconds: number): Promise<void> => {
    for (let i = 0; i < seconds * 4; i++) {
      lobby.pump((now += 250));
      await new Promise((r) => setTimeout(r));
    }
  };
  const room = () => [...lobby.rooms][0];
  const rating = (n: number): number => accounts.open(Accounts.idOf(code(n)), `p${n}`).profile.rating;
  return { lobby, enter, wait, room, rating };
};

describe('coming back after a dropped connection', () => {
  it('returns the same place, score, money and side, and accepts commands counted from the start again', async () => {
    const { lobby, enter, wait, room } = world();
    const a = enter(1);
    const b = enter(2);
    await wait(3);
    const id = a.last('welcome')?.id ?? 0;
    const p = room().host.match.players.get(id);
    if (!p) throw new Error('not in the match');
    Object.assign(p, { kills: 7, money: 4321, received: 900 });
    const { team } = p;
    lobby.disconnect(a);
    await wait(1);
    expect(room().host.match.roster().find((r) => r.id === id)).toMatchObject({ away: true, bot: false, name: 'p1', kills: 7 });
    expect(p.brain).not.toBeNull();

    const again = enter(1);
    await wait(1);
    expect(again.last('welcome')?.id).toBe(id);
    expect(room().host.match.players.get(id)).toBe(p);
    expect(p).toMatchObject({ kills: 7, team, brain: null, away: false });
    expect(p.received).toBe(0);
    expect(lobby.rooms.size).toBe(1);
    expect(b.closed).toBe(false);
  });
  it('does not give a kept place to anyone else', async () => {
    const { lobby, enter, wait, room } = world({ teamSize: 1 });
    const a = enter(1);
    enter(2);
    await wait(2);
    lobby.disconnect(a);
    const c = enter(3);
    await wait(3);
    expect(lobby.rooms.size).toBe(2);
    expect(c.last('welcome')).toBeDefined();
    expect([...room().host.match.players.values()].map((p) => p.name).sort()).toEqual(['p1', 'p2']);
  });
  it('gives the place up after a while, and closes a match nobody returns to', async () => {
    const { lobby, enter, wait, room } = world();
    const a = enter(1);
    await wait(2);
    const { match } = room().host;
    lobby.disconnect(a);
    const { tick } = match;
    await wait(20);
    expect(match.tick).toBeLessThan(tick + 3); // Waits for the only person in it.
    expect(lobby.rooms.size).toBe(1);
    await wait(80);
    expect(lobby.rooms.size).toBe(0);
  });
  it('quitting on people costs the same rating whether by leaving or by pulling the plug, and coming back costs nothing', { timeout: 30_000 }, async () => {
    const { lobby, enter, wait, room, rating } = world({ teamSize: 1 });
    const start = async (x: number, y: number) => {
      const pair = [enter(x), enter(y)] as const;
      await wait(3);
      const r = [...lobby.rooms].at(-1);
      if (!r) throw new Error('no match');
      r.host.match.round = 3;
      r.host.match.phase = Phase.Live;
      r.host.match.phaseEnd = r.host.match.tick + 1e6;
      return pair;
    };
    const [a] = await start(1, 2);
    a.say({ t: 'leave' });
    expect(a.closed).toBe(true);
    expect(rating(1)).toBe(984);
    expect(rating(2)).toBe(1000);

    const [c] = await start(3, 4);
    lobby.disconnect(c);
    await wait(5);
    enter(3);
    await wait(2);
    expect(rating(3)).toBe(1000);
    expect(room()).toBeDefined();

    const [e] = await start(5, 6);
    lobby.disconnect(e);
    await wait(95);
    expect(rating(5)).toBe(984);
  });
});

describe('private lobbies', () => {
  it('friends gather with a code, pick sides and a map, and play without strangers', async () => {
    const { lobby, enter, wait, room } = world();
    const a = enter(1, '');
    expect(a.last('lobby')?.bots).toBe(true);
    const key = a.last('lobby')?.code ?? '';
    expect(key).toMatch(/^[A-Z2-9]{5}$/);
    const b = enter(2, key.toLowerCase());
    expect(b.last('lobby')?.members.map((m) => [m.name, m.leader])).toEqual([['p1', true], ['p2', false]]);
    // Only the leader decides about the match.
    b.say({ t: 'lobby', map: 'drydock' });
    b.say({ t: 'lobby', start: true });
    await wait(2);
    expect(a.last('lobby')?.map).toBe('saltworks');
    expect(lobby.rooms.size).toBe(0);
    a.say({ t: 'lobby', map: 'drydock', team: Team.CT });
    b.say({ t: 'lobby', team: Team.CT });
    a.say({ t: 'lobby', start: true });
    await wait(3);
    expect(room().map).toBe('drydock');
    const people = [...room().host.match.players.values()].filter((p) => !p.brain);
    expect(people.map((p) => [p.name, p.team])).toEqual([['p1', Team.CT], ['p2', Team.CT]]);
    const stranger = enter(3);
    await wait(3);
    expect(stranger.last('welcome')).toBeDefined();
    expect(lobby.rooms.size).toBe(2);
    const late = enter(4, key);
    await wait(2);
    expect(late.last('welcome')).toBeDefined();
    expect([...room().host.match.players.values()].some((p) => p.name === 'p4')).toBe(true);
  });
  it('earn no experience, so friends cannot farm each other', async () => {
    const { enter, wait, room } = world();
    const a = enter(1, '');
    a.say({ t: 'lobby', start: true });
    await wait(3);
    const { match } = room().host;
    const id = a.last('welcome')?.id ?? 0;
    match.round = 2;
    match.emit({ k: 'kill', killer: id, victim: match.team(Team.CT)[0].id, w: 4, head: false, wall: false, dir: { x: 0, y: 0, z: 0 } });
    match.emit({ k: 'phase', phase: Phase.RoundEnd, winner: Team.T, reason: '' });
    await wait(1);
    expect(a.last('profile')?.profile).toMatchObject({ xp: 0, kills: 0 });
  });
  it('turn away a wrong code, pass the lead on, and close when empty', async () => {
    const { enter, wait } = world();
    const lost = enter(9, 'ZZZZZ');
    expect(lost.last('error')?.msg).toMatch(/No lobby/);
    expect(lost.closed).toBe(true);
    const a = enter(1, '');
    const key = a.last('lobby')?.code ?? '';
    const b = enter(2, key);
    a.say({ t: 'leave' });
    expect(b.last('lobby')?.members).toEqual([{ name: 'p2', team: Team.CT, leader: true }]);
    b.say({ t: 'leave' });
    await wait(1);
    expect(enter(3, key).last('error')).toBeDefined();
  });
  it('survive nonsense', () => {
    const { lobby, enter } = world();
    const a = enter(1, '');
    for (const bad of ['{"t":"lobby","map":"nowhere","team":7}', '{"t":"lobby","map":{"a":1}}', '{"t":"lobby","team":"x","start":"yes"}', 'null', '[]']) lobby.onText(a, bad);
    expect(a.last('lobby')).toMatchObject({ map: 'saltworks', members: [{ team: Team.T }] });
    for (let i = 0; i < 40; i++) lobby.onText(a, '{"t":"lobby"}');
    expect(a.closed).toBe(true);
  });
});

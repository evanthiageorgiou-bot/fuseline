import { beforeAll, describe, expect, it } from 'vitest';
import { Lobby, lobbyCode } from '../src/game/Lobby';
import { PROTOCOL_VERSION } from '../src/shared/constants';
import type { ServerMsg } from '../src/shared/net/protocol';
import { newProfile } from '../src/shared/progress';
import { initPhysics } from '../src/shared/sim/physics';

beforeAll(initPhysics);

const CODE = 'ABCDE';
const key = (n: number): string => n.toString(16).padStart(32, '0');

/** The lobby as a player's browser runs it for friends. */
const party = () => {
  const lobby = new Lobby({ teamSize: 5, bots: false, difficulty: 0.5, wait: 0, maxMatches: 1, only: CODE }, { idOf: (c) => c, open: (_, name) => ({ profile: newProfile(name), save: () => {} }) });
  let now = 1000;
  const enter = (n: number, hello: object = { lobby: CODE }) => {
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
    };
    lobby.connect(me);
    lobby.onText(me, JSON.stringify({ t: 'join', v: PROTOCOL_VERSION, name: `p${n}`, team: 0, code: key(n), ...hello }));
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
const lobbyOf = (got: ServerMsg[]) => got.filter((m) => m.t === 'lobby').at(-1);
const idOf = (got: ServerMsg[]) => got.filter((m) => m.t === 'welcome').at(-1)?.id;

describe('a lobby in a player\'s own browser', () => {
  it('makes codes that can be read out', () => {
    for (let i = 0; i < 200; i++) expect(lobbyCode()).toMatch(/^[A-HJKMNP-Z2-9]{5}$/);
  });
  it('is led by whoever opened it, whatever a guest asks for', async () => {
    const { lobby, enter, wait } = party();
    const host = enter(1, { lobby: '' });
    // A changed client could try to queue for a public match or open a lobby of its own in someone else's browser.
    const guests = [enter(2), enter(3, {}), enter(4, { lobby: '' }), enter(5, { lobby: 'ZZZZZ' })];
    await wait(3);
    expect(lobby.status).toMatchObject({ matches: 0, lobbies: 1, waiting: 0 });
    for (const g of [host, ...guests]) expect(lobbyOf(g.got)).toMatchObject({ code: CODE, members: [{ name: 'p1', leader: true }, {}, {}, {}, {}] });
    lobby.onText(guests[0], '{"t":"lobby","start":true}');
    await wait(1);
    expect(lobby.rooms.size).toBe(0);
  });
  it('gives a friend who drops out the same place back, and nobody else', async () => {
    const { lobby, enter, wait } = party();
    const host = enter(1, { lobby: '' });
    const friend = enter(2);
    lobby.onText(host, '{"t":"lobby","start":true}');
    await wait(3);
    const id = idOf(friend.got);
    expect(id).toBeGreaterThan(0);
    lobby.disconnect(friend);
    const stranger = enter(3);
    const back = enter(2, { lobby: CODE, back: true });
    await wait(2);
    expect(idOf(stranger.got)).not.toBe(id);
    expect(idOf(back.got)).toBe(id);
  });
  it('turns the eleventh player away', () => {
    const { enter } = party();
    enter(1, { lobby: '' });
    const all = Array.from({ length: 10 }, (_, i) => enter(i + 2));
    expect(all.map((g) => g.closed)).toEqual([...Array<boolean>(9).fill(false), true]);
  });
});

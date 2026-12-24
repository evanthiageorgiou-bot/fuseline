import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BotBrain } from '../src/game/bots/BotBrain';
import { GameHost } from '../src/game/GameHost';
import { Match } from '../src/game/Match';
import { Accounts } from '../src/server/Accounts';
import { Lobby } from '../src/server/Lobby';
import { WeaponId, WEAPONS } from '../src/shared/config/weapons';
import { MAX_CMD_BURST, PROTOCOL_VERSION, TICK_MS } from '../src/shared/constants';
import { dist, v3, type Vec3 } from '../src/shared/math';
import { decodeInput, decodeSnapshot, encodeInput } from '../src/shared/net/codec';
import type { BuyItem, GameEvent, ServerMsg } from '../src/shared/net/protocol';
import type { PhysicsWorld } from '../src/shared/sim/physics';
import { BombState, Btn, eyePos, Phase, Team } from '../src/shared/types';
import { cmd, makeWorld } from './helpers';

let phys: PhysicsWorld;
beforeAll(async () => void (phys = await makeWorld()));

/** One attacker and one defender in a live round, at their own spawns: walls between them. */
const duel = () => {
  const m = new Match(phys, { teamSize: 5, bots: false, seed: 1, difficulty: 0.5, hiddenSpread: true });
  const a = m.addHuman('a', Team.T);
  const b = m.addHuman('b', Team.CT);
  if (!a || !b) throw new Error('no slot');
  m.phase = Phase.Live;
  m.phaseEnd = 1e9;
  m.step();
  m.drainEvents();
  return { m, a, b };
};
/** Every position anywhere inside a message. */
const points = (x: unknown, out: Vec3[] = []): Vec3[] => {
  if (typeof x !== 'object' || x === null) return out;
  const o = x as Record<string, unknown>;
  if (typeof o.x === 'number' && typeof o.y === 'number' && typeof o.z === 'number') out.push(o as unknown as Vec3);
  for (const v of Object.values(o)) points(v, out);
  return out;
};

describe('everything the server sends', () => {
  it.each(['saltworks', 'drydock'] as const)('never holds the exact place of an unseen enemy, over a real networked match on %s', { timeout: 90_000 }, async (map) => {
    const host = await GameHost.create({ teamSize: 5, bots: false, seed: 5, difficulty: 0.6, hiddenSpread: true, map });
    const { match } = host;
    const leaks: string[] = [];
    let hidden = 0;
    const kinds = new Set<string>();
    // Ten clients on the network, each driven by a bot's decisions, reading only what the wire brings them.
    const clients = Array.from({ length: 10 }, (_, i) => {
      const c = { id: 0, inbox: [] as unknown[], sendBinary: (d: Uint8Array): void => void c.inbox.push(decodeSnapshot(d)), sendText: (t: string): void => void c.inbox.push(JSON.parse(t)) };
      host.connect(c);
      host.onText(c, JSON.stringify({ t: 'join', v: PROTOCOL_VERSION, name: `p${i}`, team: i % 2 ? Team.T : Team.CT }));
      c.id = (c.inbox.find((m) => (m as ServerMsg).t === 'welcome') as { id: number }).id;
      return c;
    });
    const minds = new Map(clients.map((c) => [c, new BotBrain(match, match.players.get(c.id)!)]));
    let round = -1;
    for (let t = 0; t < 64 * 75; t++) {
      if (match.round !== round) {
        round = match.round;
        for (const b of minds.values()) b.onSpawn();
      }
      for (const [c, b] of minds) if (match.players.get(c.id)?.alive) host.onBinary(c, encodeInput([b.think()]));
      // Hidden both before and after this tick: whoever was in view a moment ago, even by someone who then fell, is no secret.
      const secrets = (id: number) => [...match.players.values()].filter((e) => {
        const me = match.players.get(id)!;
        return e.team !== me.team && e.alive && !match.visibility.knows(me, e);
      });
      const before = new Map(clients.map((c) => [c, secrets(c.id)]));
      host.pump(1000 + t * TICK_MS);
      if (match.phase === Phase.Warmup || match.phase === Phase.MatchEnd) {
        for (const c of clients) c.inbox.length = 0;
        continue;
      }
      for (const c of clients) {
        const unseen = secrets(c.id).filter((e) => before.get(c)?.includes(e));
        hidden += unseen.length;
        for (const m of c.inbox.splice(0)) {
          const list = (m as { list?: GameEvent[] }).list ?? [m];
          for (const part of list) {
            kinds.add((part as GameEvent).k ?? 'snapshot');
            // Everyone is told where a planted charge lies, and whoever planted it still stands there.
            const charge = match.bomb.state === BombState.Planted ? match.bomb.pos : null;
            for (const at of points(part)) for (const e of unseen) {
              if (charge && Math.hypot(at.x - charge.x, at.z - charge.z) < 0.001) continue;
              // So is where the fallen lie, and anyone may walk over them.
              const body = match.players.get((at as { id?: number }).id ?? 0);
              if (body && body !== e && !body.alive) continue;
              // Rounded to whole metres is allowed; the real place is not.
              const rounded = Number.isInteger(at.x) && Number.isInteger(at.z);
              if (!rounded && Math.hypot(at.x - e.sim.x, at.z - e.sim.z) < 0.05) leaks.push(`${(part as GameEvent).k ?? 'snapshot'} at tick ${match.tick}`);
            }
          }
        }
      }
    }
    expect(hidden).toBeGreaterThan(10_000);
    for (const k of ['snapshot', 'shot', 'hurt', 'kill', 'sound']) expect(kinds).toContain(k);
    expect(leaks).toEqual([]);
    host.dispose();
  });
  it('tells a victim roughly, not exactly, where an unseen attacker is', () => {
    const { m, a, b } = duel();
    m.damage(b, a, 10, 'chest', WeaponId.Rifle, v3(0, 0, -1), true);
    const hurt = m.drainEvents().direct.get(b.id)?.find((e) => e.k === 'hurt');
    if (hurt?.k !== 'hurt') throw new Error('no event');
    expect([hurt.from.x, hurt.from.z].every(Number.isInteger)).toBe(true);
    // Still good enough for the arrow on the screen.
    expect(dist(hurt.from, eyePos(a.sim))).toBeLessThan(4);
  });
  it('does not name an unseen shooter, or give away the line of fire', () => {
    const { m, a, b } = duel();
    const eye = eyePos(a.sim);
    const far = v3(eye.x + 0.31, eye.y, eye.z - 6.17);
    const shot: GameEvent = { k: 'shot', id: a.id, w: WeaponId.Rifle, o: eye, end: far, imp: [[far, v3(0, 0, 1), 'plaster' as never]] };
    const e = m.visibility.filter(b, shot);
    if (e?.k !== 'shot') throw new Error('no event');
    expect(e.id).toBe(0);
    expect(e.imp).toEqual([]);
    expect([e.o.x, e.o.z, e.end.x, e.end.z].every(Number.isInteger)).toBe(true);
    expect(m.visibility.filter(a, shot)).toEqual(shot);
  });
  it('does not show where a team-mate’s bullet stopped inside an enemy the player cannot see', () => {
    const { m, a, b } = duel();
    const mate = m.addHuman('c', Team.CT);
    if (!mate) throw new Error('no slot');
    m.visibility.knows = (me, target) => me !== b || target !== a;
    const end = v3(a.sim.x + 0.21, a.sim.y + 1.2, a.sim.z - 0.17);
    const shot: GameEvent = { k: 'shot', id: mate.id, w: WeaponId.Rifle, o: eyePos(mate.sim), end, imp: [] };
    const e = m.visibility.filter(b, shot);
    if (e?.k !== 'shot') throw new Error('no event');
    expect([e.end.x, e.end.z].every(Number.isInteger)).toBe(true);
    // Whoever can see that enemy gets the real thing.
    expect(m.visibility.filter(mate, shot)).toEqual(shot);
  });
  it('does not give the exact bearing of an unseen killer', () => {
    const { m, a, b } = duel();
    const mate = m.addHuman('c', Team.CT);
    if (!mate) throw new Error('no slot');
    const kill: GameEvent = { k: 'kill', killer: a.id, victim: mate.id, w: WeaponId.Rifle, head: false, wall: false, dir: v3(0.31, 0.1, -0.95) };
    expect(m.visibility.filter(b, kill)).toMatchObject({ dir: { x: 0, y: 0, z: -1 } });
    expect(m.visibility.filter(a, kill)).toEqual(kill);
  });
  it('never tells defenders where the charge was dropped, not even after someone picks it up again', () => {
    const { m, a, b } = duel();
    Object.assign(m.bomb, { state: BombState.Dropped, pos: v3(3.3, 0, 9.9), carrier: 0 });
    expect(m.snapshotFor(b.id).bomb).toMatchObject({ x: 0, y: 0, z: 0 });
    Object.assign(m.bomb, { state: BombState.Carried, carrier: a.id });
    expect(m.snapshotFor(b.id).bomb).toMatchObject({ x: 0, y: 0, z: 0 });
    Object.assign(m.bomb, { state: BombState.Planted, carrier: 0 });
    expect(m.snapshotFor(b.id).bomb).toMatchObject({ x: 3.3, z: 9.9 });
  });
  it('shows no more to a client that lies about its ping than to one with a truly slow line', () => {
    const { m, a, b } = duel();
    const reach = (ping: number): number => {
      let n = 0;
      for (let z = 30; z > -30; z -= 1.5) {
        Object.assign(a.sim, { x: -7, z, vz: -6 });
        a.ping = ping;
        m.visibility.forget(a.id);
        if (m.visibility.knows(a, b)) n++;
      }
      return n;
    };
    expect(reach(999)).toBe(reach(200));
  });
});

describe('what a modified client can ask for', () => {
  const act = (m: Match, id: number, list: Array<[number, WeaponId?]>, from = 1): void => {
    list.forEach(([buttons, select], i) => {
      m.pushInput(id, [cmd(from + i, buttons, 0, 0, select ?? WeaponId.None)]);
      m.step();
    });
  };
  it('cannot hold a weapon it does not own', () => {
    const { m, a } = duel();
    a.sim.owned &= ~(1 << WeaponId.Bomb);
    for (const w of [WeaponId.Rifle, WeaponId.Smg, WeaponId.HE, WeaponId.Bomb]) {
      act(m, a.id, [[Btn.Fire, w], [Btn.Fire, w]], a.received + 1);
      expect(a.sim.active).toBe(WeaponId.Pistol);
    }
    expect(m.grenades.net()).toHaveLength(0);
  });
  it('cannot shoot faster than the weapon, or without rounds', () => {
    const { m, a } = duel();
    a.sim.owned |= 1 << WeaponId.Rifle;
    a.sim.mag[2] = 5;
    a.sim.reserve[2] = 0;
    a.sim.active = WeaponId.Rifle;
    let shots = 0;
    const count = (): void => void (shots += m.drainEvents().all.filter((e) => e.k === 'shot').length);
    for (let i = 0; i < 64; i++) {
      // Several commands a tick, all holding the trigger.
      m.pushInput(a.id, Array.from({ length: 4 }, (_, k) => cmd(i * 4 + k + 1, Btn.Fire)));
      m.step();
      count();
      if (i === 15) expect(shots).toBeLessThanOrEqual(Math.ceil((16 + 12) / 64 / WEAPONS[WeaponId.Rifle].interval) + 1);
    }
    expect(shots).toBe(5);
  });
  it('cannot plant away from a site or without the charge, nor defuse from afar or as an attacker', () => {
    const { m, a, b } = duel();
    const hold = (id: number, from: number): void => act(m, id, Array.from({ length: 64 * 9 }, () => [Btn.Use] as [number]), from);
    Object.assign(m.bomb, { state: BombState.Carried, carrier: a.id });
    hold(a.id, 1);
    expect(m.bomb.state).toBe(BombState.Carried);
    const site = phys.map.sites.A;
    Object.assign(b.sim, { x: (site.min.x + site.max.x) / 2, z: site.min.z + 2, y: 0.02 });
    hold(b.id, 1);
    expect(m.bomb.state).toBe(BombState.Carried);
    Object.assign(m.bomb, { state: BombState.Planted, carrier: 0, pos: v3(a.sim.x, a.sim.y, a.sim.z), end: 1e9 });
    m.phase = Phase.Planted;
    hold(b.id, 2000);
    hold(a.id, 2000);
    expect(m.bomb.state).toBe(BombState.Planted);
  });
  it('cannot buy without money, away from its spawn, too late, while dead, or something that does not exist', () => {
    const { m, a } = duel();
    a.money = 100;
    expect(m.buy(a.id, 'rifle')).toBe(false);
    a.money = 9000;
    for (const bad of ['constructor', '__proto__', 'bomb', 'nuke']) expect(m.buy(a.id, bad as BuyItem)).toBe(false);
    const home = { ...a.sim };
    a.sim.z -= 40;
    expect(m.buy(a.id, 'rifle')).toBe(false);
    Object.assign(a.sim, home);
    expect(m.buy(a.id, 'rifle')).toBe(true);
    expect(a.money).toBe(9000 - WEAPONS[WeaponId.Rifle].price);
    a.alive = false;
    expect(m.buy(a.id, 'he')).toBe(false);
    a.alive = true;
    for (let i = 0; i < 64 * 20; i++) m.step();
    expect(m.buy(a.id, 'he')).toBe(false);
  });
  it('cannot run faster by sending more commands, nor leave the ground it stands on with impossible ones', () => {
    // Four commands for every tick. A small reserve lets a stuttering connection catch up, but it must not grow with time.
    for (const ticks of [64, 1024]) {
      const { m, a } = duel();
      const from = a.sim.clock;
      for (let i = 0; i < ticks; i++) {
        m.pushInput(a.id, Array.from({ length: 4 }, (_, k) => cmd(i * 4 + k + 1, Btn.Forward, i / 20)));
        m.step();
      }
      expect(a.sim.clock - from).toBeGreaterThanOrEqual(ticks);
      expect(a.sim.clock - from).toBeLessThanOrEqual(ticks + MAX_CMD_BURST);
    }
    const { m, a } = duel();
    const start = { ...a.sim };
    [NaN, Infinity, -Infinity, 1e30].forEach((v, i) => {
      m.pushInput(a.id, [cmd(i + 1, 0xffff & ~(Btn.Jump | Btn.Fire), v, v)]);
      m.step();
    });
    expect(Math.hypot(a.sim.x - start.x, a.sim.y - start.y, a.sim.z - start.z)).toBeLessThan(1);
  });
  it('cannot move or shoot during the buy phase', () => {
    const { m, a } = duel();
    m.phase = Phase.Buy;
    const { x, z } = a.sim;
    const mag = a.sim.mag[0];
    act(m, a.id, Array.from({ length: 64 }, () => [Btn.Forward | Btn.Fire] as [number]));
    expect(Math.hypot(a.sim.x - x, a.sim.z - z)).toBeLessThan(0.001);
    expect(a.sim.mag[0]).toBe(mag);
  });
  it('cannot act for another player, whatever ids its messages carry', async () => {
    const host = await GameHost.create({ teamSize: 5, bots: false, seed: 1, difficulty: 0.5, hiddenSpread: true });
    const join = (name: string, team: Team) => {
      const c = { got: [] as ServerMsg[], sendBinary: (): void => {}, sendText: (t: string): void => void c.got.push(JSON.parse(t)) };
      host.connect(c);
      host.onText(c, JSON.stringify({ t: 'join', v: PROTOCOL_VERSION, name, team }));
      const w = c.got.find((m) => m.t === 'welcome');
      return { c, id: w?.t === 'welcome' ? w.id : 0 };
    };
    const [a, b] = [join('a', Team.T), join('b', Team.CT)];
    const victim = host.match.players.get(b.id)!;
    const before = { money: victim.money, received: victim.received };
    host.onText(a.c, JSON.stringify({ t: 'buy', item: 'rifle', id: b.id, player: b.id, playerId: b.id }));
    host.onText(a.c, JSON.stringify({ t: 'join', v: PROTOCOL_VERSION, name: 'b', team: Team.CT, id: b.id }));
    host.onText(a.c, JSON.stringify({ t: 'welcome', id: b.id }));
    host.onBinary(a.c, encodeInput([cmd(50, Btn.Forward)]));
    expect({ money: victim.money, received: victim.received }).toEqual(before);
    expect(host.match.players.get(a.id)?.received).toBe(50);
    expect(host.match.players.size).toBe(2);
  });
  it('cannot take the name of someone already in the match', () => {
    const { m } = duel();
    const c = m.addHuman('A', Team.CT);
    const d = m.addHuman('a', Team.CT);
    expect(new Set([...m.players.values()].map((p) => p.name.toLowerCase())).size).toBe(4);
    expect([c?.name, d?.name]).toEqual(['A 2', 'a 3']);
  });
});

describe('hostile messages', () => {
  let dir = '';
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'fuseline-'))));
  afterEach(() => rmSync(dir, { recursive: true }));
  const code = (n: number): string => n.toString(16).padStart(32, '0');
  const start = (maxMatches = 2) => {
    const lobby = new Lobby({ teamSize: 1, bots: false, difficulty: 0.5, wait: 0, maxMatches }, new Accounts(join(dir, 'a.json')));
    let now = 1000;
    const enter = (hello: Record<string, unknown> | null) => {
      const c = {
        got: [] as ServerMsg[], closed: false, sendBinary: (): void => {}, close: (): void => void (c.closed = true),
        sendText: (t: string): void => {
          const m = JSON.parse(t) as ServerMsg;
          c.got.push(m);
          if (m.t === 'match') queueMicrotask(() => lobby.onText(c, '{"t":"ready"}'));
        },
      };
      lobby.connect(c);
      if (hello) lobby.onText(c, JSON.stringify({ t: 'join', v: PROTOCOL_VERSION, name: 'x', team: 0, ...hello }));
      return c;
    };
    const wait = async (s: number): Promise<void> => {
      for (let i = 0; i < s * 4; i++) {
        lobby.pump((now += 250));
        await new Promise((r) => setTimeout(r));
      }
    };
    return { lobby, enter, wait };
  };

  it('of every wrong shape are survived, before and during a match', { timeout: 30_000 }, async () => {
    const { lobby, enter, wait } = start(20);
    // Turning this into text or a number throws.
    const trap = { toString: 1, valueOf: 1 };
    const odd = [null, 1, -1, 1e999, '', 'x'.repeat(1500), [], [[]], {}, trap, true];
    for (const v of odd) enter({ name: v, code: v, lobby: v, team: v });
    for (const v of odd) enter({ v });
    const [a, b] = [enter({ code: code(1) }), enter({ code: code(2) })];
    await wait(4);
    expect(a.got.some((m) => m.t === 'welcome')).toBe(true);
    for (const v of odd) {
      for (const m of [{ t: 'buy', item: v }, { t: 'ping', at: v, rtt: v }, { t: v }, { t: 'lobby', team: v, map: v, start: v }, { t: 'join', name: v }, v]) lobby.onText(a, JSON.stringify(m));
      await wait(1);
    }
    let seed = 7;
    const byte = (): number => (seed = (seed * 48271) % 2147483647) & 255;
    for (let i = 0; i < 400; i++) {
      const junk = Uint8Array.from({ length: byte() }, byte);
      if (i % 2) junk[0] = 1;
      expect(() => decodeInput(junk)).not.toThrow();
      lobby.onBinary(b, junk);
      if (i % 20 === 0) await wait(1);
    }
    await wait(2);
    const room = [...lobby.rooms][0];
    for (const p of room.host.match.players.values()) expect([p.sim.x, p.sim.y, p.sim.z, p.yaw, p.pitch, p.ping].every(Number.isFinite)).toBe(true);
  });
  it('one broken match does not take the others down', async () => {
    const { lobby, enter, wait } = start();
    const first = enter({ code: code(1), lobby: '' });
    const second = enter({ code: code(2), lobby: '' });
    for (const c of [first, second]) lobby.onText(c, '{"t":"lobby","start":true}');
    await wait(3);
    const [r1, r2] = [...lobby.rooms];
    r1.host.match.step = () => {
      throw new Error('test fault');
    };
    await wait(2);
    expect([...lobby.rooms]).toEqual([r2]);
    expect(first.closed).toBe(true);
    expect(second.closed).toBe(false);
  });
  it('a wrong or missing account code never opens a kept place', async () => {
    const { lobby, enter, wait } = start();
    const [a] = [enter({ code: code(1), name: 'ann' }), enter({ code: code(2) })];
    await wait(3);
    lobby.disconnect(a);
    await wait(1);
    const [room] = [...lobby.rooms];
    for (const guess of [{ code: code(3), name: 'ann' }, { name: 'ann' }, { code: code(1).slice(1), name: 'ann' }, { code: `${code(1)} `, name: 'ann' }, { code: Accounts.idOf(code(1)), name: 'ann' }]) {
      const g = enter({ ...guess, back: true });
      await wait(2);
      expect([...room.host.match.players.values()].find((p) => p.name === 'ann')?.away).toBe(true);
      lobby.disconnect(g, true);
    }
    const back = enter({ code: code(1), name: 'ann', back: true });
    await wait(1);
    expect(back.got.some((m) => m.t === 'welcome')).toBe(true);
  });
  it('coming back to a match that is over says so, instead of joining strangers', async () => {
    const { enter } = start();
    const c = enter({ code: code(1), back: true });
    expect(c.got.at(-1)).toMatchObject({ t: 'error' });
    expect(c.closed).toBe(true);
  });
  it('account codes are never sent to anyone', async () => {
    const { enter, wait } = start();
    const [a, b] = [enter({ code: code(0xabc) }), enter({ code: code(0xdef) })];
    await wait(3);
    const all = JSON.stringify([a.got, b.got]);
    for (const n of [0xabc, 0xdef]) for (const s of [code(n), Accounts.idOf(code(n))]) expect(all).not.toContain(s);
  });
});

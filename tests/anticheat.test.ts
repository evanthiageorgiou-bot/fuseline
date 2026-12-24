import { beforeAll, describe, expect, it } from 'vitest';
import { GameHost } from '../src/game/GameHost';
import { Match } from '../src/game/Match';
import { PROTOCOL_VERSION, TICK_MS } from '../src/shared/constants';
import { WeaponId } from '../src/shared/config/weapons';
import { pitchTo, v3, yawTo } from '../src/shared/math';
import { decodeSnapshot } from '../src/shared/net/codec';
import type { GameEvent, RosterEntry, ServerMsg } from '../src/shared/net/protocol';
import { chestCenter } from '../src/shared/sim/hitboxes';
import type { PhysicsWorld } from '../src/shared/sim/physics';
import { Btn, eyePos, Phase, Team } from '../src/shared/types';
import { cmd, makeWorld } from './helpers';

let phys: PhysicsWorld;
beforeAll(async () => {
  phys = await makeWorld();
});

/** One attacker and one defender in a live round, each at their own spawn: the whole map between them. */
const duel = (hiddenSpread = false) => {
  const m = new Match(phys, { teamSize: 5, bots: false, seed: 1, difficulty: 0.5, hiddenSpread });
  const a = m.addHuman('a', Team.T);
  const b = m.addHuman('b', Team.CT);
  if (!a || !b) throw new Error('no slot');
  m.phase = Phase.Live;
  m.phaseEnd = 1e9;
  m.step();
  return { m, a, b };
};

describe('what a client is told', () => {
  /** Two enemies facing each other in the open, 8 m apart. */
  const face = () => {
    const d = duel();
    Object.assign(d.a.sim, { x: -4, y: 0.02, z: 28, vx: 0, vz: 0 });
    Object.assign(d.b.sim, { x: 4, y: 0.02, z: 28, vx: 0, vz: 0 });
    return d;
  };
  it('leaves out an enemy behind a full smoke cloud', () => {
    const run = (smoke: boolean): boolean => {
      const { m, a, b } = face();
      if (smoke) m.grenades.smokes.push({ pos: v3(0, 0.5, 28), start: m.tick - 200, until: m.tick + 600 } as never);
      m.step();
      return m.snapshotFor(a.id).players.some((p) => p.id === b.id);
    };
    expect(run(false)).toBe(true);
    expect(run(true)).toBe(false);
  });
  it('shows a grenade in the air to the side that threw it, and to enemies only in plain sight', () => {
    const { m, a, b } = duel();
    m.grenades.throw(a, WeaponId.HE, eyePos(a.sim), v3(0, 1, 0));
    m.step();
    expect(m.snapshotFor(a.id).projectiles).toHaveLength(1);
    expect(m.snapshotFor(b.id).projectiles).toHaveLength(0);
  });
  it('reports damage only to those concerned, and only after death or the round', () => {
    const { m, a, b } = face();
    const dir = v3(1, 0, 0);
    m.drainEvents();
    m.damage(b, a, 30, 'legs', WeaponId.Rifle, dir, false);
    m.damage(a, b, 20, 'legs', WeaponId.Rifle, v3(-1, 0, 0), false);
    const early = m.drainEvents();
    expect([...early.direct.values()].flat().some((e) => e.k === 'report')).toBe(false);
    m.damage(b, a, 500, 'legs', WeaponId.Rifle, dir, false);
    const late = m.drainEvents();
    expect(late.all.some((e) => e.k === 'report')).toBe(false);
    expect(late.direct.get(b.id)?.find((e) => e.k === 'report')).toEqual({ k: 'report', rows: [{ id: a.id, dealt: 20, hits: 1, taken: 100, hitsTaken: 2 }] });
    expect(late.direct.get(a.id)?.some((e) => e.k === 'report')).toBe(false);
  });
  it('leaves out enemies behind walls, but still says they are alive', () => {
    const { m, a, b } = duel();
    const s = m.snapshotFor(a.id);
    expect(s.players.find((p) => p.id === b.id)).toBeUndefined();
    expect(s.alive & (1 << b.id)).not.toBe(0);
  });
  it('includes an enemy in plain sight, and forgets them soon after they are gone', () => {
    const { m, a, b } = duel();
    const home = { x: b.sim.x, y: b.sim.y, z: b.sim.z };
    Object.assign(a.sim, { x: 0, y: 0.02, z: 24 });
    Object.assign(b.sim, { x: -8, y: 0.02, z: 32 });
    expect(m.snapshotFor(a.id).players.some((p) => p.id === b.id)).toBe(true);
    Object.assign(b.sim, home);
    for (let i = 0; i < 40; i++) m.step();
    expect(m.snapshotFor(a.id).players.some((p) => p.id === b.id)).toBe(false);
  });
  it('drops far footsteps, blurs near hidden ones and hides who made them', () => {
    const { m, a, b } = duel();
    const step = (x: number, z: number): GameEvent => ({ k: 'sound', id: b.id, s: 'step', pos: v3(x, 0, z) });
    expect(m.visibility.filter(a, step(b.sim.x, b.sim.z))).toBeNull();
    const near = m.visibility.filter(a, step(a.sim.x + 9.3, a.sim.z));
    expect(near).toMatchObject({ id: 0, pos: { x: Math.round(a.sim.x + 9.3) } });
    // Teammates and your own sounds are untouched.
    expect(m.visibility.filter(b, step(1.3, 1.3))).toEqual(step(1.3, 1.3));
  });
  it('does not tell defenders about a dropped charge or enemy money', () => {
    const { m, a, b } = duel();
    const dropped: GameEvent = { k: 'bomb', state: 2, by: a.id, site: '' };
    expect(m.visibility.filter(b, dropped)).toBeNull();
    expect(m.visibility.filter(a, dropped)).toBe(dropped);
    const money = (list: RosterEntry[], id: number) => list.find((r) => r.id === id)?.money;
    expect(money(m.roster(Team.CT), a.id)).toBe(0);
    expect(money(m.roster(Team.CT), b.id)).toBe(800);
  });
  it('sends every enemy well before they come into view in a real match', { timeout: 40_000 }, () => {
    const m = new Match(phys, { teamSize: 5, bots: true, seed: 11, difficulty: 0.5 });
    let sightings = 0;
    let late = 0;
    let hidden = 0;
    let total = 0;
    const known = new Map<string, number>();
    const seen = new Set<string>();
    // Someone who has just spawned cannot be announced in advance.
    const born = new Map<number, number>();
    for (let t = 0; t < 64 * 45; t++) {
      m.step();
      if (m.tick % 2) continue;
      const all = [...m.players.values()];
      for (const p of all) if (!p.alive || m.phase === Phase.Buy) born.set(p.id, m.tick);
      for (const v of all) for (const e of all) {
        const k = `${v.id}-${e.id}`;
        if (!v.alive || !e.alive || v.team === e.team) {
          known.delete(k);
          seen.delete(k);
          continue;
        }
        total++;
        if (m.visibility.knows(v, e)) known.set(k, known.get(k) ?? m.tick);
        else {
          hidden++;
          known.delete(k);
        }
        const clear = phys.lineOfSight(eyePos(v.sim), eyePos(e.sim)) || phys.lineOfSight(eyePos(v.sim), chestCenter({ ...e.sim, yaw: 0 }));
        const settled = m.tick - Math.max(born.get(v.id) ?? 0, born.get(e.id) ?? 0) > 16;
        if (clear && !seen.has(k) && settled) {
          sightings++;
          if (m.tick - (known.get(k) ?? m.tick) < 6) late++;
        }
        if (clear) seen.add(k);
        else seen.delete(k);
      }
    }
    expect(sightings).toBeGreaterThan(20);
    expect(late).toBe(0);
    expect(hidden / total).toBeGreaterThan(0.4);
  });
});

describe('what a client may do', () => {
  it('cannot work out its own spread on a server', () => {
    const shoot = (hidden: boolean): number[] => {
      const { m, a } = duel(hidden);
      a.sim.clock = 500;
      m.pushInput(a.id, [cmd(1, Btn.Fire, 0.3, 0.05)]);
      m.step();
      const e = m.drainEvents().all.find((x) => x.k === 'shot');
      if (e?.k !== 'shot') throw new Error('no shot');
      return [e.end.x, e.end.y, e.end.z];
    };
    expect(shoot(false)).toEqual(shoot(false));
    expect(shoot(true)).not.toEqual(shoot(true));
  });
  it('cannot suddenly rewind further than it usually looks back', () => {
    const fire = (usual: number): number => {
      const { m, a, b } = duel();
      Object.assign(a.sim, { x: 0, y: 0.02, z: 24, clock: 500 });
      Object.assign(b.sim, { x: -8, y: 0.02, z: 32 });
      const seen: Array<{ x: number; y: number; z: number }> = [];
      for (let i = 1; i <= 60; i++) {
        m.pushInput(b.id, [cmd(i, Btn.Forward, -Math.PI / 2)]);
        m.pushInput(a.id, [{ ...cmd(i, 0, Math.PI), viewTick: m.tick + 1 - usual }]);
        m.step();
        seen[m.tick] = { x: b.sim.x, y: b.sim.y, z: b.sim.z };
      }
      const viewTick = m.tick - 14;
      const aim = chestCenter({ ...seen[viewTick], yaw: 0, duck: 0 });
      const eye = eyePos(a.sim);
      m.pushInput(a.id, [{ ...cmd(61, Btn.Fire, yawTo(eye, aim), pitchTo(eye, aim), WeaponId.None), viewTick }]);
      m.step();
      return b.hp;
    };
    expect(fire(12)).toBeLessThan(100);
    expect(fire(2)).toBe(100);
  });
  it('is dropped for flooding, while normal traffic is not', async () => {
    const play = async (perTick: number): Promise<{ closed: boolean; players: number; snapshots: number }> => {
      const host = await GameHost.create({ teamSize: 5, bots: false, seed: 1, difficulty: 0.5, hiddenSpread: true });
      const out = { closed: false, players: 0, snapshots: 0 };
      const seen: ServerMsg[] = [];
      const conn = {
        sendBinary: (d: Uint8Array): void => void (decodeSnapshot(d) && out.snapshots++),
        sendText: (t: string): void => void seen.push(JSON.parse(t) as ServerMsg),
        close: (): void => void (out.closed = true),
      };
      host.connect(conn);
      host.onText(conn, JSON.stringify({ t: 'join', v: PROTOCOL_VERSION, name: 'a', team: Team.CT }));
      expect(seen[0]).toMatchObject({ t: 'welcome', hidden: 1 });
      for (let i = 0; i < 640; i++) {
        for (let k = 0; k < perTick; k++) host.onBinary(conn, new Uint8Array([1, 0]));
        if (i % 64 === 0) host.onText(conn, JSON.stringify({ t: 'ping', at: 1, rtt: 20 }));
        host.pump(1000 + i * TICK_MS);
      }
      out.players = host.match.players.size;
      return out;
    };
    expect(await play(1)).toMatchObject({ closed: false, players: 1 });
    expect(await play(8)).toMatchObject({ closed: true, players: 0 });
  });
});

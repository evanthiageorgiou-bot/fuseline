import { beforeAll, describe, expect, it } from 'vitest';
import { WeaponId } from '../src/shared/config/weapons';
import { GameHost } from '../src/game/GameHost';
import { LagCompensation } from '../src/game/LagCompensation';
import { Match } from '../src/game/Match';
import { PROTOCOL_VERSION, TICK_MS } from '../src/shared/constants';
import { mulberry32, pitchTo, yawTo } from '../src/shared/math';
import { decodeInput, decodeSnapshot, encodeInput, encodeSnapshot } from '../src/shared/net/codec';
import { chestCenter } from '../src/shared/sim/hitboxes';
import type { PhysicsWorld } from '../src/shared/sim/physics';
import { stepPlayer } from '../src/shared/sim/player';
import { Btn, eyePos, Team, type InputCmd } from '../src/shared/types';
import { cmd, makeWorld } from './helpers';

let phys: PhysicsWorld;
beforeAll(async () => {
  phys = await makeWorld();
});
const newMatch = (): Match => new Match(phys, { teamSize: 5, bots: false, seed: 1, difficulty: 0.5 });

describe('codec', () => {
  it('round-trips commands and rejects junk', () => {
    const c: InputCmd = { seq: 99, buttons: 513, yaw: Math.fround(1.23), pitch: Math.fround(-0.4), select: WeaponId.Smg, viewTick: 12345.678 };
    expect(decodeInput(encodeInput([c, { ...c, seq: 100 }]))).toEqual([c, { ...c, seq: 100 }]);
    expect(decodeInput(new Uint8Array([1, 9, 0]))).toBeNull();
    expect(decodeInput(new Uint8Array([]))).toBeNull();
    expect(decodeInput(encodeInput([{ ...c, yaw: NaN }]))).toBeNull();
  });
});

describe('prediction', () => {
  it('replaying from a decoded snapshot reproduces the prediction bit for bit', () => {
    const m = newMatch();
    const p = m.addHuman('a', Team.T);
    if (!p) throw new Error('no slot');
    m.addHuman('b', Team.CT);
    m.phase = 2; // Live, so movement is not frozen.
    m.phaseEnd = 1e9;
    m.buy(p.id, 'smg');
    const rnd = mulberry32(5);
    const snap0 = decodeSnapshot(encodeSnapshot(m.snapshotFor(p.id)));
    if (!snap0?.self) throw new Error('no self state');
    const client = snap0.self.sim;
    const pending: InputCmd[] = [];
    let yaw = 0;
    let worst = 0;
    for (let i = 1; i <= 1200; i++) {
      yaw += (rnd() - 0.5) * 0.3;
      const b = (rnd() < 0.8 ? Btn.Forward : 0) | (rnd() < 0.3 ? Btn.Left : 0) | (rnd() < 0.05 ? Btn.Jump : 0) | (rnd() < 0.2 ? Btn.Duck : 0) | (rnd() < 0.3 ? Btn.Fire : 0);
      const c = cmd(i, b, yaw, 0.1);
      stepPlayer(client, c, p.id, phys, []);
      pending.push(c);
      // Six ticks of latency: the server sees the command late.
      if (i > 6) m.pushInput(p.id, [pending[pending.length - 7]]);
      m.step();
      const snap = decodeSnapshot(encodeSnapshot(m.snapshotFor(p.id)));
      if (!snap?.self) throw new Error('died');
      const replay = snap.self.sim;
      for (const q of pending) if (q.seq > snap.ack) stepPlayer(replay, q, p.id, phys, []);
      worst = Math.max(worst, Math.hypot(replay.x - client.x, replay.y - client.y, replay.z - client.z));
      expect(replay.mag).toEqual(client.mag);
    }
    expect(worst).toBe(0);
  });
  it('sending commands too fast does not make a player faster', () => {
    const m = newMatch();
    const p = m.addHuman('a', Team.T);
    if (!p) throw new Error('no slot');
    m.addHuman('b', Team.CT);
    m.phase = 2;
    m.phaseEnd = 1e9;
    let seq = 0;
    for (let t = 0; t < 128; t++) {
      m.pushInput(p.id, Array.from({ length: 4 }, () => cmd(++seq, 0)));
      m.step();
    }
    expect(p.sim.clock).toBeLessThanOrEqual(128 + 12);
  });
});

describe('lag compensation', () => {
  it('interpolates history and clamps to what it has', () => {
    const l = new LagCompensation();
    for (let t = 1; t <= 40; t++) l.record(t, 1, { x: t, y: 0, z: 0, yaw: 0, duck: 0 });
    expect(l.poseAt(1, 31)?.x).toBeCloseTo(31);
    expect(l.poseAt(1, 30.5)?.x).toBeCloseTo(30.5);
    expect(l.poseAt(1, 999)?.x).toBe(40);
  });
  it('a shot aimed at where the target was drawn hits only with the matching viewTick', () => {
    const fire = (honest: boolean): number => {
      const m = newMatch();
      const a = m.addHuman('a', Team.T);
      const b = m.addHuman('b', Team.CT);
      if (!a || !b) throw new Error('no slot');
      m.phase = 2;
      m.phaseEnd = 1e9;
      Object.assign(a.sim, { x: 0, y: 0.02, z: 24 });
      Object.assign(b.sim, { x: -8, y: 0.02, z: 32 });
      a.sim.mag[0] = 15;
      a.sim.clock = 500;
      // The victim runs sideways at full speed.
      const seen: Array<{ x: number; y: number; z: number }> = [];
      for (let i = 1; i <= 60; i++) {
        m.pushInput(b.id, [cmd(i, Btn.Forward, -Math.PI / 2)]);
        m.pushInput(a.id, [cmd(i, 0, Math.PI)]);
        m.step();
        seen[m.tick] = { x: b.sim.x, y: b.sim.y, z: b.sim.z };
      }
      const viewTick = m.tick - 12;
      const aim = chestCenter({ ...seen[viewTick], yaw: 0, duck: 0 });
      const eye = eyePos(a.sim);
      m.pushInput(a.id, [{ ...cmd(61, Btn.Fire, yawTo(eye, aim), pitchTo(eye, aim)), viewTick: honest ? viewTick : m.tick }]);
      m.step();
      return b.hp;
    };
    expect(fire(true)).toBeLessThan(100);
    expect(fire(false)).toBe(100);
  });
});

describe('joining', () => {
  it('never spawns a late joiner on top of a teammate', () => {
    const m = new Match(phys, { teamSize: 5, bots: true, seed: 3, difficulty: 0.5 });
    m.step();
    for (const name of ['a', 'b', 'c']) {
      m.addHuman(name, Team.CT);
      const team = [...m.players.values()].filter((p) => p.team === Team.CT);
      expect(team).toHaveLength(5);
      for (const p of team) for (const q of team) if (p !== q) expect(Math.hypot(p.sim.x - q.sim.x, p.sim.z - q.sim.z)).toBeGreaterThan(1);
    }
  });
});

describe('buying', () => {
  it('tells the client whether each purchase went through', async () => {
    const host = await GameHost.create({ teamSize: 5, bots: false, seed: 1, difficulty: 0.5 });
    const answers: boolean[] = [];
    const conn = {
      sendBinary: (): void => {},
      sendText: (t: string): void => {
        const m = JSON.parse(t) as { t: string; list?: Array<{ k: string; ok: boolean }> };
        if (m.t === 'events') for (const e of m.list ?? []) if (e.k === 'buy') answers.push(e.ok);
      },
    };
    host.connect(conn);
    host.onText(conn, JSON.stringify({ t: 'join', v: PROTOCOL_VERSION, name: 'a', team: Team.CT }));
    host.pump(1000);
    host.pump(1000 + TICK_MS * 2);
    // The second vest is refused because the first one is still full.
    for (let i = 0; i < 2; i++) host.onText(conn, JSON.stringify({ t: 'buy', item: 'armor' }));
    host.pump(1000 + TICK_MS * 4);
    expect(answers).toEqual([true, false]);
  });
});

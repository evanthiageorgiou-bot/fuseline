import { MAX_CMD_BURST, MAX_REWIND_TICKS, REWIND_SLACK, secs, TICK_RATE } from '../shared/constants';
import { MOVE } from '../shared/config/movement';
import { ECONOMY, RULES } from '../shared/config/rules';
import { gunIndex, nadeIndex, WeaponId, WEAPONS } from '../shared/config/weapons';
import { clamp, dist, dist2d, mulberry32, norm, sub, v3, viewDir, type Vec3 } from '../shared/math';
import { inZone } from '../shared/map/schema';
import { PFlag, type BuyItem, type GameEvent, type NetPlayer, type RosterEntry, type Snapshot } from '../shared/net/protocol';
import { applyArmor, traceShot, type Target } from '../shared/sim/ballistics';
import { chestCenter, rayPlayer, type HitGroup } from '../shared/sim/hitboxes';
import type { PhysicsWorld } from '../shared/sim/physics';
import { stepPlayer } from '../shared/sim/player';
import { bestWeapon, switchTo } from '../shared/sim/weapon';
import { BombState, Btn, createSim, enemyOf, eyePos, owns, Phase, Team, type InputCmd, type SimEvent } from '../shared/types';
import { BotBrain } from './bots/BotBrain';
import { NavGrid } from './bots/NavGrid';
import { Grenades } from './Grenades';
import { LagCompensation } from './LagCompensation';
import { createPlayer, giveWeapon, refillAmmo, type ServerPlayer } from './ServerPlayer';
import { Visibility } from './Visibility';

export interface MatchOptions {
  /** Players per side. Bots fill empty places when `bots` is true. */
  teamSize: number;
  bots: boolean;
  seed: number;
  /** 0 easy .. 1 hard. */
  difficulty: number;
  /** Keep bullet spread unpredictable to clients. On for servers; offline there is nobody to cheat. */
  hiddenSpread?: boolean;
}

const secret = (): number => crypto.getRandomValues(new Uint32Array(1))[0];

const BOT_NAMES = ['Brine', 'Halite', 'Gull', 'Tarn', 'Sluice', 'Kiln', 'Marsh', 'Cobble', 'Winch', 'Ledger', 'Osprey', 'Dredge'];

/** The authoritative game. Knows nothing about sockets, browsers or rendering. */
export class Match {
  tick = 0;
  phase = Phase.Warmup;
  phaseEnd = RULES.warmup;
  round = 0;
  score: Record<Team, number> = { [Team.None]: 0, [Team.T]: 0, [Team.CT]: 0 };
  lossStreak: Record<Team, number> = { [Team.None]: 0, [Team.T]: 0, [Team.CT]: 0 };
  bomb = { state: BombState.None, pos: v3(), carrier: 0, end: 0, site: '', progress: 0 };
  /** Site the attacking bots favour this round. */
  attackSite: 'A' | 'B' = 'A';
  readonly players = new Map<number, ServerPlayer>();
  readonly grenades: Grenades;
  readonly nav: NavGrid;
  readonly visibility = new Visibility(this);
  readonly rnd: () => number;
  rosterDirty = true;

  private readonly lag = new LagCompensation();
  private broadcast: GameEvent[] = [];
  private readonly direct = new Map<number, GameEvent[]>();
  private liveStart = 0;

  constructor(readonly phys: PhysicsWorld, readonly opts: MatchOptions) {
    this.rnd = mulberry32(opts.seed);
    this.nav = NavGrid.for(phys);
    this.grenades = new Grenades(this);
    this.fillBots();
  }

  // --- Events -------------------------------------------------------------------------------------------------
  emit(e: GameEvent): void {
    this.broadcast.push(e);
  }
  emitTo(id: number, e: GameEvent): void {
    if (this.players.get(id)?.brain) return;
    const list = this.direct.get(id);
    if (list) list.push(e);
    else this.direct.set(id, [e]);
  }
  /** Hands over everything that happened since the last call. */
  drainEvents(): { all: GameEvent[]; direct: Map<number, GameEvent[]> } {
    const out = { all: this.broadcast, direct: new Map(this.direct) };
    this.broadcast = [];
    this.direct.clear();
    return out;
  }
  /** Lets enemy bots react to noise. */
  hear(pos: Vec3, radius: number, team: Team): void {
    for (const p of this.players.values()) {
      if (p.brain && p.alive && p.team !== team && dist(pos, p.sim) < radius) p.brain.onSound(pos);
    }
  }

  // --- Roster ---------------------------------------------------------------------------------------------------
  team(t: Team): ServerPlayer[] {
    return [...this.players.values()].filter((p) => p.team === t);
  }
  aliveOn(t: Team): number {
    return this.team(t).filter((p) => p.alive).length;
  }
  private freeId(): number {
    let id = 1;
    while (this.players.has(id)) id++;
    return id;
  }
  private fillBots(): void {
    if (!this.opts.bots) return;
    for (const t of [Team.T, Team.CT]) {
      while (this.team(t).length < this.opts.teamSize) {
        const used = new Set([...this.players.values()].map((p) => p.name));
        const p = createPlayer(this.freeId(), BOT_NAMES.find((n) => !used.has(n)) ?? 'Bot', t);
        p.brain = new BotBrain(this, p);
        this.players.set(p.id, p);
        if (this.phase === Phase.Warmup || this.phase === Phase.Buy) this.spawn(p);
      }
    }
    this.rosterDirty = true;
  }
  addHuman(name: string, team: Team): ServerPlayer | null {
    const count = (t: Team): number => this.team(t).filter((p) => !p.brain).length;
    const pick = team !== Team.None ? team : count(Team.T) < count(Team.CT) ? Team.T : Team.CT;
    const side = count(pick) < this.opts.teamSize ? pick : enemyOf(pick);
    if (count(side) >= this.opts.teamSize) return null;
    const mates = this.team(side);
    if (mates.length >= this.opts.teamSize) {
      const bot = mates.find((p) => p.brain);
      if (bot) this.remove(bot.id);
    }
    const p = createPlayer(this.freeId(), name, side);
    if (this.opts.hiddenSpread) p.spreadKey = secret();
    this.players.set(p.id, p);
    if (this.phase === Phase.Warmup || this.phase === Phase.Buy) this.spawn(p);
    this.rosterDirty = true;
    return p;
  }
  remove(id: number): void {
    const p = this.players.get(id);
    if (!p) return;
    if (this.bomb.carrier === id) this.dropBomb(p);
    this.players.delete(id);
    this.lag.forget(id);
    this.visibility.forget(id);
    this.rosterDirty = true;
  }
  removeHuman(id: number): void {
    this.remove(id);
    this.fillBots();
  }
  /** One round from the end, at the latest: not worth joining any more. */
  get nearlyOver(): boolean {
    return Math.max(this.score[Team.T], this.score[Team.CT]) >= RULES.winScore - 1;
  }
  /** Enemy money stays hidden, as it gives away what they can buy. */
  roster(viewer: Team = Team.None): RosterEntry[] {
    return [...this.players.values()].map((p) => ({
      id: p.id, name: p.name, team: p.team, bot: p.brain !== null, kills: p.kills, deaths: p.deaths, money: viewer === Team.None || p.team === viewer ? p.money : 0, ping: p.ping, level: p.level,
    }));
  }

  // --- Input --------------------------------------------------------------------------------------------------------
  pushInput(id: number, cmds: InputCmd[]): void {
    const p = this.players.get(id);
    if (!p) return;
    for (const c of cmds) {
      if (c.seq <= p.received || p.queue.length >= 64) continue;
      p.received = c.seq;
      p.queue.push(c);
    }
  }

  canBuy(p: ServerPlayer): boolean {
    if (!p.alive) return false;
    if (this.phase === Phase.Warmup || this.phase === Phase.Buy) return true;
    if (this.phase !== Phase.Live || this.tick - this.liveStart > RULES.buyGrace) return false;
    const spawn = (p.team === Team.T ? this.phys.map.spawnsT : this.phys.map.spawnsCT)[2].pos;
    return dist2d(spawn, p.sim) < 14;
  }

  buy(id: number, item: BuyItem): boolean {
    const p = this.players.get(id);
    if (!p || !this.canBuy(p)) return false;
    const pay = (cost: number): boolean => {
      if (this.phase === Phase.Warmup) return true;
      if (p.money < cost) return false;
      p.money -= cost;
      return true;
    };
    switch (item) {
      case 'pistol':
      case 'smg':
      case 'rifle': {
        const w = { pistol: WeaponId.Pistol, smg: WeaponId.Smg, rifle: WeaponId.Rifle }[item];
        if (owns(p.sim, w) || !pay(WEAPONS[w].price)) return false;
        giveWeapon(p.sim, w, gunIndex(w));
        switchTo(p.sim, w);
        return true;
      }
      case 'he':
      case 'flash':
      case 'smoke': {
        const w = { he: WeaponId.HE, flash: WeaponId.Flash, smoke: WeaponId.Smoke }[item];
        const i = nadeIndex(w);
        const cap = item === 'flash' ? 2 : 1;
        if (p.sim.nades[i] >= cap || !pay(WEAPONS[w].price)) return false;
        p.sim.nades[i]++;
        p.sim.owned |= 1 << w;
        return true;
      }
      case 'armor':
        if (p.armor >= 100 || !pay(ECONOMY.armor)) return false;
        p.armor = 100;
        return true;
      case 'helmet': {
        if (p.helmet || !pay(ECONOMY.helmet + (p.armor < 100 ? ECONOMY.armor : 0))) return false;
        p.armor = 100;
        p.helmet = true;
        return true;
      }
      case 'kit':
        if (p.team !== Team.CT || p.kit || !pay(ECONOMY.kit)) return false;
        p.kit = true;
        return true;
      default:
        return false;
    }
  }

  // --- Spawning ----------------------------------------------------------------------------------------------------
  private spawn(p: ServerPlayer): void {
    const list = p.team === Team.T ? this.phys.map.spawnsT : this.phys.map.spawnsCT;
    // Start from this player's usual place, but skip any a teammate stands on: indices shift when someone joins or leaves.
    const mates = this.team(p.team);
    const first = mates.indexOf(p);
    const places = list.map((_, i) => list[(first + i) % list.length]);
    const at = places.find((s) => !mates.some((m) => m !== p && m.alive && dist2d(m.sim, s.pos) < 1)) ?? places[0];
    const fresh = !p.alive;
    const old = p.sim;
    p.sim = createSim();
    p.sim.clock = old.clock;
    p.sim.jumpHeld = old.jumpHeld;
    if (fresh) {
      giveWeapon(p.sim, WeaponId.Pistol, 0);
      p.armor = 0;
      p.helmet = false;
      p.kit = false;
    } else {
      p.sim.owned = old.owned & ~(1 << WeaponId.Bomb);
      p.sim.nades = old.nades;
    }
    refillAmmo(p.sim);
    p.sim.x = Math.fround(at.pos.x);
    p.sim.y = Math.fround(at.pos.y);
    p.sim.z = Math.fround(at.pos.z);
    p.sim.active = bestWeapon(p.sim);
    p.sim.grounded = true;
    p.yaw = at.yaw;
    p.pitch = 0;
    p.hp = 100;
    p.alive = true;
    p.busy = 0;
    p.blindUntil = 0;
    this.lag.forget(p.id);
    this.visibility.forget(p.id);
    p.brain?.onSpawn();
  }

  // --- Damage ---------------------------------------------------------------------------------------------------------
  damage(victim: ServerPlayer, attacker: ServerPlayer | null, raw: number, group: HitGroup, weapon: WeaponId, dir: Vec3, wall: boolean): void {
    if (!victim.alive || this.phase === Phase.MatchEnd || this.phase === Phase.Buy) return;
    const covered = group === 'head' ? victim.helmet : group !== 'legs';
    const res = applyArmor(raw, victim.armor, WEAPONS[weapon].armorPen, covered);
    victim.armor = res.armor;
    victim.hp = Math.max(0, victim.hp - res.hp);
    const dead = victim.hp <= 0;
    if (attacker && attacker !== victim) this.emitTo(attacker.id, { k: 'hit', group, dmg: res.hp, kill: dead });
    const from = attacker ? eyePos(attacker.sim) : v3(victim.sim.x - dir.x, victim.sim.y - dir.y, victim.sim.z - dir.z);
    this.emitTo(victim.id, { k: 'hurt', from, dmg: res.hp });
    victim.brain?.onHurt(from);
    if (!dead) return;

    victim.alive = false;
    victim.deaths++;
    victim.respawnAt = this.tick + RULES.respawnWarmup;
    if (attacker && attacker !== victim) {
      attacker.kills++;
      if (this.phase !== Phase.Warmup) attacker.money = Math.min(ECONOMY.max, attacker.money + WEAPONS[weapon].killReward);
    }
    if (this.bomb.carrier === victim.id) this.dropBomb(victim);
    this.emit({ k: 'kill', killer: attacker?.id ?? 0, victim: victim.id, w: weapon, head: group === 'head', wall, dir });
    this.rosterDirty = true;
  }

  private *rewound(shooter: ServerPlayer, viewTick: number): Generator<Target> {
    const usual = shooter.brain || shooter.viewLag < 0 ? MAX_REWIND_TICKS : shooter.viewLag + REWIND_SLACK;
    const t = clamp(viewTick, this.tick - Math.min(MAX_REWIND_TICKS, usual), this.tick);
    for (const p of this.players.values()) {
      if (!p.alive || p.team === shooter.team) continue;
      const pose = this.lag.poseAt(p.id, t);
      if (pose) yield { id: p.id, ...pose };
    }
  }

  private handleSimEvent(p: ServerPlayer, e: SimEvent, cmd: InputCmd): void {
    const at = v3(p.sim.x, p.sim.y, p.sim.z);
    switch (e.k) {
      case 'shot': {
        const res = traceShot(this.phys, e.origin, e.dir, e.weapon, this.rewound(p, cmd.viewTick));
        if (this.opts.hiddenSpread && !p.brain) p.spreadKey = secret();
        this.emit({ k: 'shot', id: p.id, w: e.weapon, o: e.origin, end: res.end, imp: res.impacts.map((i) => [i.pos, i.normal, i.surface]) });
        this.hear(e.origin, 45, p.team);
        const victim = res.hit && this.players.get(res.hit.id);
        if (res.hit && victim) {
          this.emit({ k: 'blood', pos: res.hit.pos, dir: e.dir });
          this.damage(victim, p, res.hit.damage, res.hit.group, e.weapon, e.dir, res.hit.wallbang);
        }
        return;
      }
      case 'melee': {
        this.emit({ k: 'sound', id: p.id, s: 'swing', pos: at });
        const range = WEAPONS[WeaponId.Knife].range;
        const wall = this.phys.raycast(e.origin, e.dir, range)?.t ?? range;
        // A fan of rays gives the blade some width.
        for (const off of [0, -0.12, 0.12, -0.24, 0.24]) {
          const d = viewDir(p.yaw + off, p.pitch);
          for (const t of this.rewound(p, cmd.viewTick)) {
            const h = rayPlayer(e.origin, d, t, wall);
            const victim = h && this.players.get(t.id);
            if (!h || !victim) continue;
            const back = Math.cos(t.yaw - p.yaw) > 0.6;
            this.emit({ k: 'blood', pos: chestCenter(t), dir: d });
            this.damage(victim, p, back ? 180 : WEAPONS[WeaponId.Knife].damage, 'chest', WeaponId.Knife, d, false);
            return;
          }
        }
        return;
      }
      case 'throw':
        this.grenades.throw(p, e.weapon, e.origin, e.dir);
        return;
      case 'land': {
        this.emit({ k: 'sound', id: p.id, s: 'land', pos: at });
        this.hear(at, 14, p.team);
        if (e.speed > MOVE.safeFall) this.damage(p, null, (e.speed - MOVE.safeFall) * MOVE.fallDamage, 'legs', WeaponId.None, v3(0, 1, 0), false);
        return;
      }
      case 'step':
        this.hear(at, 16, p.team);
        this.emit({ k: 'sound', id: p.id, s: 'step', pos: at });
        return;
      case 'reload':
      case 'draw':
        this.emit({ k: 'sound', id: p.id, s: e.k, pos: at, w: e.weapon });
        return;
      case 'jump':
      case 'dry':
        this.emit({ k: 'sound', id: p.id, s: e.k, pos: at });
    }
  }

  // --- Bomb ---------------------------------------------------------------------------------------------------------------
  private dropBomb(p: ServerPlayer): void {
    p.sim.owned &= ~(1 << WeaponId.Bomb);
    if (p.sim.active === WeaponId.Bomb) switchTo(p.sim, bestWeapon(p.sim));
    const ground = this.phys.raycast(v3(p.sim.x, p.sim.y + 0.5, p.sim.z), v3(0, -1, 0), 10);
    this.bomb.state = BombState.Dropped;
    this.bomb.carrier = 0;
    this.bomb.pos = ground ? ground.point : v3(p.sim.x, p.sim.y, p.sim.z);
    this.emit({ k: 'bomb', state: BombState.Dropped, by: p.id, site: '' });
  }
  siteAt(pos: Vec3): 'A' | 'B' | '' {
    const { A, B } = this.phys.map.sites;
    return inZone(A, pos) ? 'A' : inZone(B, pos) ? 'B' : '';
  }
  canDefuse(p: ServerPlayer): boolean {
    return p.team === Team.CT && this.phase === Phase.Planted && dist2d(p.sim, this.bomb.pos) < 1.7 && Math.abs(p.sim.y - this.bomb.pos.y) < 1.2;
  }

  /** Hold-to-use actions. Returns true while the player is occupied. */
  private updateBusy(p: ServerPlayer): boolean {
    const use = (p.buttons & Btn.Use) !== 0 || (p.sim.active === WeaponId.Bomb && (p.buttons & Btn.Fire) !== 0);
    const plant = this.phase === Phase.Live && this.bomb.carrier === p.id && p.sim.grounded && this.siteAt(p.sim) !== '';
    const defuse = (p.buttons & Btn.Use) !== 0 && p.sim.grounded && this.canDefuse(p);
    if (!p.alive || !(use && (plant || defuse))) {
      p.busy = 0;
      return false;
    }
    if (p.busy++ === 0) this.emit({ k: 'sound', id: p.id, s: plant ? 'plant' : 'defuse', pos: v3(p.sim.x, p.sim.y, p.sim.z) });
    const need = plant ? RULES.plantTime : p.kit ? RULES.defuseKitTime : RULES.defuseTime;
    this.bomb.progress = p.busy / need;
    if (p.busy < need) return true;
    p.busy = 0;
    if (plant) {
      p.sim.owned &= ~(1 << WeaponId.Bomb);
      if (p.sim.active === WeaponId.Bomb) switchTo(p.sim, bestWeapon(p.sim));
      const fwd = viewDir(p.yaw, 0);
      const at = v3(p.sim.x + fwd.x * 0.45, p.sim.y, p.sim.z + fwd.z * 0.45);
      this.bomb = { state: BombState.Planted, pos: at, carrier: 0, end: this.tick + RULES.bombFuse, site: this.siteAt(p.sim), progress: 0 };
      p.money = Math.min(ECONOMY.max, p.money + ECONOMY.plantBonus);
      this.emit({ k: 'bomb', state: BombState.Planted, by: p.id, site: this.bomb.site });
      this.setPhase(Phase.Planted, RULES.bombFuse, Team.None, '');
    } else {
      this.bomb.state = BombState.Defused;
      this.emit({ k: 'bomb', state: BombState.Defused, by: p.id, site: this.bomb.site });
      this.endRound(Team.CT, 'Charge defused');
    }
    return false;
  }

  private updateBomb(): void {
    if (this.bomb.state !== BombState.Dropped || this.phase === Phase.RoundEnd) return;
    for (const p of this.team(Team.T)) {
      if (p.alive && dist2d(p.sim, this.bomb.pos) < 1 && Math.abs(p.sim.y - this.bomb.pos.y) < 1.5) {
        this.bomb.state = BombState.Carried;
        this.bomb.carrier = p.id;
        p.sim.owned |= 1 << WeaponId.Bomb;
        this.emit({ k: 'bomb', state: BombState.Carried, by: p.id, site: '' });
        return;
      }
    }
  }

  // --- Phases ------------------------------------------------------------------------------------------------------------------
  private setPhase(phase: Phase, duration: number, winner: Team, reason: string): void {
    this.phase = phase;
    this.phaseEnd = this.tick + duration;
    this.emit({ k: 'phase', phase, winner, reason });
  }

  private startRound(): void {
    this.round++;
    if (this.round === RULES.halfRounds + 1) this.swapSides();
    this.grenades.clear();
    this.attackSite = this.rnd() < 0.5 ? 'A' : 'B';
    for (const p of this.players.values()) this.spawn(p);
    const ts = this.team(Team.T);
    const carrier = ts[Math.floor(this.rnd() * ts.length)];
    this.bomb = { state: carrier ? BombState.Carried : BombState.None, pos: v3(), carrier: carrier?.id ?? 0, end: 0, site: '', progress: 0 };
    if (carrier) carrier.sim.owned |= 1 << WeaponId.Bomb;
    this.setPhase(Phase.Buy, RULES.freeze, Team.None, '');
    this.rosterDirty = true;
  }

  private swapSides(): void {
    for (const p of this.players.values()) {
      p.team = enemyOf(p.team);
      p.money = ECONOMY.start;
      p.alive = false;
    }
    [this.score[Team.T], this.score[Team.CT]] = [this.score[Team.CT], this.score[Team.T]];
    this.lossStreak[Team.T] = this.lossStreak[Team.CT] = 0;
  }

  private endRound(winner: Team, reason: string): void {
    const loser = enemyOf(winner);
    this.score[winner]++;
    this.lossStreak[winner] = 0;
    this.lossStreak[loser] = Math.min(this.lossStreak[loser] + 1, ECONOMY.lossMaxSteps + 1);
    const planted = this.bomb.state === BombState.Planted || this.bomb.state === BombState.Defused || this.bomb.state === BombState.Exploded;
    const winPay = planted && reason !== 'Elimination' ? ECONOMY.winByBomb : ECONOMY.win;
    const lossPay = ECONOMY.lossBase + ECONOMY.lossStep * (this.lossStreak[loser] - 1) + (planted && loser === Team.T ? ECONOMY.plantTeamLoss : 0);
    for (const p of this.players.values()) p.money = Math.min(ECONOMY.max, p.money + (p.team === winner ? winPay : lossPay));
    this.setPhase(Phase.RoundEnd, RULES.roundEnd, winner, reason);
    this.rosterDirty = true;
  }

  private resetMatch(): void {
    this.round = 0;
    this.score[Team.T] = this.score[Team.CT] = 0;
    this.lossStreak[Team.T] = this.lossStreak[Team.CT] = 0;
    for (const p of this.players.values()) {
      p.kills = p.deaths = 0;
      p.money = ECONOMY.start;
      p.alive = false;
    }
  }

  private updatePhase(): void {
    const tAlive = this.aliveOn(Team.T);
    const ctAlive = this.aliveOn(Team.CT);
    const timeUp = this.tick >= this.phaseEnd;
    switch (this.phase) {
      case Phase.Warmup:
        for (const p of this.players.values()) if (!p.alive && this.tick >= p.respawnAt) this.spawn(p);
        if (!timeUp) return;
        if (this.team(Team.T).length && this.team(Team.CT).length) {
          this.resetMatch();
          this.startRound();
        } else this.phaseEnd = this.tick + RULES.warmup;
        return;
      case Phase.Buy:
        if (!timeUp) return;
        this.liveStart = this.tick;
        this.setPhase(Phase.Live, RULES.round, Team.None, '');
        return;
      case Phase.Live:
        if (tAlive === 0) this.endRound(Team.CT, 'Elimination');
        else if (ctAlive === 0) this.endRound(Team.T, 'Elimination');
        else if (timeUp) this.endRound(Team.CT, 'Time expired');
        return;
      case Phase.Planted:
        if (ctAlive === 0) this.endRound(Team.T, 'Elimination');
        else if (this.tick >= this.bomb.end) this.explodeBomb();
        return;
      case Phase.RoundEnd: {
        // A charge that is still armed when the round ends goes off anyway.
        if (this.bomb.state === BombState.Planted && this.tick >= this.bomb.end) this.explodeBomb();
        if (!timeUp) return;
        const best = Math.max(this.score[Team.T], this.score[Team.CT]);
        if (best >= RULES.winScore || this.round >= (RULES.winScore - 1) * 2) {
          const { [Team.T]: t, [Team.CT]: ct } = this.score;
          this.setPhase(Phase.MatchEnd, RULES.matchEnd, t === ct ? Team.None : t > ct ? Team.T : Team.CT, t === ct ? 'Draw' : 'Match won');
        } else this.startRound();
        return;
      }
      case Phase.MatchEnd:
        if (!timeUp) return;
        this.resetMatch();
        this.grenades.clear();
        for (const p of this.players.values()) this.spawn(p);
        this.bomb = { state: BombState.None, pos: v3(), carrier: 0, end: 0, site: '', progress: 0 };
        this.setPhase(Phase.Warmup, RULES.warmup, Team.None, '');
    }
  }

  private explodeBomb(): void {
    this.bomb.state = BombState.Exploded;
    this.emit({ k: 'boom', pos: this.bomb.pos, big: true });
    this.emit({ k: 'bomb', state: BombState.Exploded, by: 0, site: this.bomb.site });
    if (this.phase === Phase.Planted) this.endRound(Team.T, 'Target destroyed');
    for (const p of this.players.values()) {
      const c = chestCenter({ ...p.sim, yaw: 0 });
      const d = dist(c, this.bomb.pos);
      const raw = RULES.bombDamage * Math.exp(-(d * d) / (RULES.bombRadius * RULES.bombRadius * 0.2));
      if (p.alive && raw >= 1) this.damage(p, null, raw, 'chest', WeaponId.Bomb, norm(sub(c, this.bomb.pos)), false);
    }
  }

  // --- Tick -----------------------------------------------------------------------------------------------------------------------
  private runCommand(p: ServerPlayer, cmd: InputCmd): void {
    p.ack = cmd.seq;
    if (!p.alive) return;
    p.yaw = cmd.yaw;
    p.pitch = cmd.pitch;
    p.buttons = cmd.buttons;
    p.sim.frozen = this.phase === Phase.Buy || this.phase === Phase.MatchEnd || p.busy > 0;
    const events: SimEvent[] = [];
    stepPlayer(p.sim, cmd, p.spreadKey, this.phys, events);
    for (const e of events) this.handleSimEvent(p, e, cmd);
    this.updateBusy(p);
  }

  step(): void {
    this.tick++;
    this.bomb.progress = 0;
    for (const p of [...this.players.values()]) {
      if (p.brain) {
        if (p.alive) this.runCommand(p, p.brain.think());
        continue;
      }
      p.budget = Math.min(p.budget + 1, MAX_CMD_BURST);
      if (p.queue.length === 0) {
        // Client has gone quiet: let physics finish rather than leaving it hanging in the air.
        if (++p.starved > TICK_RATE / 2 && p.alive) {
          this.runCommand(p, { seq: p.ack, buttons: 0, yaw: p.yaw, pitch: p.pitch, select: WeaponId.None, viewTick: this.tick });
        }
        continue;
      }
      p.starved = 0;
      while (p.queue.length && p.budget > 0) {
        p.budget--;
        const cmd = p.queue.shift() as InputCmd;
        const lag = clamp(this.tick - cmd.viewTick, 0, MAX_REWIND_TICKS);
        p.viewLag = p.viewLag < 0 ? lag : p.viewLag + (lag - p.viewLag) * 0.03;
        this.runCommand(p, cmd);
      }
    }
    this.grenades.update();
    this.updateBomb();
    this.updatePhase();
    for (const p of this.players.values()) if (p.alive) this.lag.record(this.tick, p.id, { ...p.sim, yaw: p.yaw });
  }

  snapshotFor(id: number): Snapshot {
    const me = this.players.get(id);
    const players: NetPlayer[] = [];
    for (const p of this.players.values()) {
      if (p.id === id && p.alive) continue;
      const friendly = !me || p.team === me.team;
      if (me && !this.visibility.knows(me, p)) continue;
      players.push({
        id: p.id, x: p.sim.x, y: p.sim.y, z: p.sim.z, yaw: p.yaw, pitch: p.pitch, duck: p.sim.duck, weapon: p.sim.active,
        // Enemy health and bomb possession are not the client's business.
        hp: friendly ? p.hp : p.alive ? 100 : 0,
        flags: (p.alive ? PFlag.Alive : 0) | (p.sim.grounded ? PFlag.Grounded : 0) | (p.sim.reloadEnd ? PFlag.Reloading : 0) |
          (p.sim.onLadder ? PFlag.Ladder : 0) | (p.busy > 0 ? PFlag.Busy : 0) | (friendly && this.bomb.carrier === p.id ? PFlag.Bomb : 0),
      });
    }
    let alive = 0;
    for (const p of this.players.values()) if (p.alive) alive |= 1 << p.id;
    const showBomb = this.bomb.state !== BombState.Dropped || !me || me.team === Team.T;
    return {
      tick: this.tick, ack: me?.ack ?? 0, phase: this.phase, phaseEnd: this.phaseEnd, round: this.round,
      scoreT: this.score[Team.T], scoreCT: this.score[Team.CT], alive,
      bomb: {
        state: showBomb ? this.bomb.state : BombState.Carried,
        ...(showBomb ? this.bomb.pos : v3()),
        progress: me && me.busy > 0 ? this.bomb.progress : 0,
      },
      self: me && me.alive
        ? { sim: me.sim, hp: me.hp, armor: me.armor, helmet: me.helmet, kit: me.kit, money: me.money, canBuy: this.canBuy(me) }
        : null,
      players, projectiles: this.grenades.net(),
    };
  }

  /** Seconds left before the charge detonates, for bots. */
  bombTimeLeft(): number {
    return Math.max(0, this.bomb.end - this.tick) / secs(1);
  }
}

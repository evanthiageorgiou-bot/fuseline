import { AdditiveBlending, Group, InstancedMesh, Matrix4, MeshBasicNodeMaterial, SphereGeometry, Vector3 } from 'three/webgpu';
import { INTERP_TICKS, TICK_DT, TICK_MS, TICK_RATE } from '../../shared/constants';
import { MOVE } from '../../shared/config/movement';
import { SURFACES } from '../../shared/config/surfaces';
import { nadeIndex, recoilOffset, WeaponId, WEAPONS } from '../../shared/config/weapons';
import { clamp, dist, dist2d, lerp, mad, sub, v3, viewDir, wrapAngle, yawTo, type Vec3 } from '../../shared/math';
import { inZone, type MapDef } from '../../shared/map/schema';
import { levelOf, type Profile } from '../../shared/progress';
import { PFlag, type GameEvent, type NetPlayer } from '../../shared/net/protocol';
import { traceShot, type Target } from '../../shared/sim/ballistics';
import type { PhysicsWorld } from '../../shared/sim/physics';
import { currentSpread } from '../../shared/sim/weapon';
import { BombState, Btn, enemyOf, eyeHeight, owns, Phase, Team, type InputCmd, type PlayerSim, type SimEvent } from '../../shared/types';
import type { AssetLoader } from '../assets/AssetLoader';
import type { AudioEngine } from '../audio/AudioEngine';
import { CharacterView } from '../characters/CharacterView';
import type { Action, InputController } from '../input/InputController';
import type { Session } from '../net/Session';
import { FLASH_SIZE, type Effects } from '../render/Effects';
import type { Display } from '../render/Display';
import type { Blip } from '../ui/Radar';
import type { DebugNet } from '../ui/DebugOverlay';
import { Hud, TEAM_COLOR, TEAM_NAME } from '../ui/Hud';
import { Viewmodel } from '../viewmodel/Viewmodel';
import { createWeaponModel, viewAmbient, type WeaponModel } from '../viewmodel/WeaponModels';
import type { Settings } from './Settings';

/** Glues one session to rendering, audio and HUD. Owns no rules: it only predicts and presents. */
export class GameClient {
  private readonly hud: Hud;
  private readonly view: Viewmodel;
  private readonly players = new Map<number, CharacterView>();
  private readonly projectiles = new Map<number, WeaponModel>();
  private readonly deathDirs = new Map<number, number>();
  private readonly spotted = new Map<number, { pos: Vec3; until: number }>();
  private readonly bombModel: WeaponModel;
  private readonly bombLight: InstancedMesh;
  private readonly props = new Group();
  private remote: NetPlayer[] = [];
  private seq = 0;
  private acc = 0;
  private last = 0;
  private lastWeapon = WeaponId.Knife;
  private prevActive = WeaponId.None;
  private pendingSelect = WeaponId.None;
  private punch = { up: 0, right: 0 };
  private blindUntil = 0;
  private blindStrength = 0;
  private spectateId = 0;
  private deathAt = 0;
  private deathEye: Vec3 | null = null;
  private team: Team;
  private beepAt = 0;
  private shotCount = 0;
  private ambient = 1;
  private frameNo = 0;
  private rate = { at: 0, bytes: 0, value: 0 };
  paused = false;

  constructor(
    private readonly stage: Display, private readonly map: MapDef, private readonly phys: PhysicsWorld, private readonly assets: AssetLoader,
    private readonly audio: AudioEngine, private readonly input: InputController, private readonly session: Session, private readonly settings: Settings,
    private readonly fx: Effects, hudRoot: HTMLElement,
  ) {
    // Feet and impacts sit on surfaces, so aim a little above and stop short of them.
    audio.blocked = (p) => !phys.lineOfSight(stage.camera.position, v3(p.x, p.y + 0.4, p.z));
    this.fx.shells.onBounce = (p) => audio.shell(p);
    this.hud = new Hud(hudRoot, map);
    this.hud.visible = true;
    this.team = session.me?.team ?? Team.CT;
    this.view = new Viewmodel(stage.camera, assets, this.team);
    this.bombModel = createWeaponModel(WeaponId.Bomb, false);
    this.bombLight = new InstancedMesh(new SphereGeometry(0.035, 8, 6), new MeshBasicNodeMaterial({ color: 0xff2010, blending: AdditiveBlending, transparent: true }), 1);
    this.bombLight.setMatrixAt(0, new Matrix4().makeTranslation(0.06, 0.1, -0.012));
    this.bombModel.root.add(this.bombLight);
    this.bombModel.root.visible = false;
    this.props.add(this.bombModel.root);
    stage.scene.add(this.props);
    session.onEvent = (e) => this.onEvent(e);
    session.onRoster = () => this.onRoster();
    input.onAction = (a) => this.onAction(a);
    this.faceSpawn();
  }

  dispose(): void {
    this.hud.visible = false;
    for (const p of this.players.values()) p.dispose();
    this.stage.scene.remove(this.props);
    this.stage.camera.clear();
    this.fx.clear();
    this.fx.update(0, this.stage.camera);
    this.session.close();
  }

  // --- Input --------------------------------------------------------------------------------------------------------
  private faceSpawn(): void {
    this.input.yaw = (this.team === Team.T ? this.map.spawnsT : this.map.spawnsCT)[0].yaw;
    this.input.pitch = 0;
  }

  private onAction(a: Action): void {
    const sim = this.session.prediction.sim;
    if (a === 'buy') {
      this.hud.buyOpen = !this.hud.buyOpen && (this.session.latest?.self?.canBuy ?? false);
      return;
    }
    const digit = /^(?:slot|digit)(\d)$/.exec(a)?.[1] ?? (a === 'grenade' ? '4' : null);
    if (this.hud.buyOpen && digit) {
      const entry = this.hud.buyList(this.team)[Number(digit) - 1];
      // The sound waits for the server's answer, see the 'buy' event.
      if (entry) this.session.buy(entry.item);
      return;
    }
    if (!sim) {
      if (a === 'next' || a === 'prev') this.cycleSpectate();
      return;
    }
    const order = [WeaponId.Rifle, WeaponId.Smg, WeaponId.Pistol, WeaponId.Knife, WeaponId.HE, WeaponId.Flash, WeaponId.Smoke, WeaponId.Bomb].filter((w) => owns(sim, w));
    const pick = (id: WeaponId | undefined): void => {
      if (id && owns(sim, id)) this.pendingSelect = id;
    };
    switch (a) {
      case 'inspect':
        this.view.inspect();
        break;
      case 'last':
        pick(this.prevActive);
        break;
      case 'slot1':
        pick(owns(sim, WeaponId.Rifle) ? WeaponId.Rifle : WeaponId.Smg);
        break;
      case 'slot2':
        pick(WeaponId.Pistol);
        break;
      case 'slot3':
        pick(WeaponId.Knife);
        break;
      case 'slot5':
        pick(WeaponId.Bomb);
        break;
      case 'grenade': {
        // Repeated presses cycle through what you carry.
        const nades = order.filter((w) => nadeIndex(w) >= 0);
        pick(nades[(nades.indexOf(sim.active) + 1) % Math.max(1, nades.length)]);
        break;
      }
      case 'next':
      case 'prev':
        pick(order[(order.indexOf(sim.active) + (a === 'next' ? 1 : order.length - 1)) % order.length]);
        break;
      default:
        break;
    }
  }

  private runTicks(dt: number, renderTick: number): void {
    this.acc = Math.min(this.acc + dt, 0.15);
    const out: InputCmd[] = [];
    while (this.acc >= TICK_DT) {
      this.acc -= TICK_DT;
      const cmd: InputCmd = {
        seq: ++this.seq, buttons: this.input.sample(), yaw: Math.fround(this.input.yaw), pitch: Math.fround(this.input.pitch), select: this.pendingSelect, viewTick: renderTick,
      };
      this.pendingSelect = WeaponId.None;
      for (const e of this.session.prediction.predict(cmd)) this.onPredicted(e);
      out.push(cmd);
    }
    this.session.sendCommands(out);
  }

  // --- Predicted feedback for the local player: plays immediately, never on replay ------------------------------------
  private onPredicted(e: SimEvent): void {
    const { audio, view } = this;
    const sim = this.session.prediction.sim;
    if (!sim) return;
    switch (e.k) {
      case 'shot': {
        view.onFire();
        audio.gunshot(e.weapon, null);
        const muzzle = view.muzzle(new Vector3());
        const size = (FLASH_SIZE[e.weapon] ?? 0.3) * Viewmodel.scale * 1.15;
        const d = viewDir(this.input.yaw, this.input.pitch);
        this.fx.muzzleFlash(muzzle, d, sim.ads > 0.6 ? size * 0.55 : size, mad(e.origin, d, 0.9));
        if (!this.session.hiddenSpread) {
          const res = traceShot(this.phys, e.origin, e.dir, e.weapon, this.enemyTargets());
          this.ownShot(res.end, res.impacts.map((i) => [i.pos, i.normal, i.surface]));
        }
        const right = v3(Math.cos(this.input.yaw), 0, -Math.sin(this.input.yaw));
        const port = view.ejectPort(new Vector3());
        const v = 1.5 + Math.random() * 0.6;
        this.fx.shells.eject(port, v3(right.x * v + sim.vx, 1.4 + Math.random() * 0.5, right.z * v + sim.vz), Viewmodel.scale);
        break;
      }
      case 'melee': {
        view.onSwing();
        audio.swing(null);
        const wall = this.phys.raycast(e.origin, e.dir, WEAPONS[WeaponId.Knife].range);
        if (wall) this.fx.impact(wall.point, wall.normal, wall.surface, true);
        break;
      }
      case 'draw':
        this.prevActive = this.lastWeapon;
        this.lastWeapon = e.weapon;
        view.onDraw(e.weapon);
        audio.draw(null);
        break;
      case 'reload':
        view.onReload();
        audio.reload(e.weapon, null);
        break;
      case 'dry':
        audio.dry();
        break;
      case 'step':
        audio.footstep(this.footAt(sim), null);
        break;
      case 'jump':
        audio.jump(null);
        break;
      case 'land':
        view.onLand(e.speed);
        audio.land(null, this.footAt(sim));
        break;
      case 'throw':
        audio.swing(null);
    }
  }
  /** Tracer and marks of the local player's round, once it is known where it went. */
  private ownShot(end: Vec3, impacts: Array<[Vec3, Vec3, keyof typeof SURFACES]>): void {
    if (this.shotCount++ % 2 === 0) this.fx.tracer(mad(this.view.muzzle(new Vector3()), viewDir(this.input.yaw, this.input.pitch), 0.6), end, true);
    for (const [pos, normal, surface] of impacts) this.impact(pos, normal, surface);
  }
  private footAt(p: Vec3): 'hard' | 'soft' | 'wood' | 'metal' {
    const hit = this.phys.raycast(v3(p.x, p.y + 0.3, p.z), v3(0, -1, 0), 1);
    return hit ? SURFACES[hit.surface].footstep : 'hard';
  }
  private impact(pos: Vec3, n: Vec3, s: keyof typeof SURFACES): void {
    this.fx.impact(pos, n, s);
    this.audio.impact(pos, SURFACES[s].impact);
  }
  private enemyTargets(): Target[] {
    return this.remote.filter((p) => p.flags & PFlag.Alive && this.session.roster.get(p.id)?.team === enemyOf(this.team));
  }

  // --- Server events ---------------------------------------------------------------------------------------------------------
  private onRoster(): void {
    const t = this.session.me?.team;
    if (t === undefined || t === this.team) return;
    this.team = t;
    this.view.setTeam(t);
  }

  private onEvent(e: GameEvent): void {
    const { audio, fx, hud, session } = this;
    const eye = this.stage.camera.position;
    switch (e.k) {
      case 'shot': {
        if (e.id === session.id) {
          if (session.hiddenSpread) this.ownShot(e.end, e.imp);
          return;
        }
        const c = this.players.get(e.id);
        const muzzle: Vec3 = c && this.remote.some((p) => p.id === e.id) ? c.muzzle(new Vector3()) : e.o;
        c?.fire();
        const d = sub(e.end, e.o);
        const l = Math.hypot(d.x, d.y, d.z) || 1;
        const dir = v3(d.x / l, d.y / l, d.z / l);
        fx.muzzleFlash(muzzle, dir, FLASH_SIZE[e.w] ?? 0.3, mad(muzzle, dir, 0.2));
        fx.tracer(muzzle, e.end, false);
        audio.gunshot(e.w, muzzle);
        for (const [p, n, s] of e.imp) this.impact(p, n, s);
        // Near miss: closest approach of the round to our head.
        const t = clamp((eye.x - e.o.x) * dir.x + (eye.y - e.o.y) * dir.y + (eye.z - e.o.z) * dir.z, 0, l);
        const near = mad(e.o, dir, t);
        if (t > 3 && dist(near, eye) < 1.6) audio.whizz(near);
        if (session.roster.get(e.id)?.team !== this.team && dist(e.o, eye) < 30) this.spotted.set(e.id, { pos: e.o, until: performance.now() + 1500 });
        return;
      }
      case 'blood':
        fx.blood(e.pos, e.dir);
        return;
      case 'sound': {
        if (e.id === session.id) return;
        if (e.s === 'step') audio.footstep(this.footAt(e.pos), e.pos);
        else if (e.s === 'jump') audio.jump(e.pos);
        else if (e.s === 'land') audio.land(e.pos, this.footAt(e.pos));
        else if (e.s === 'bounce') audio.bounce(e.pos);
        else if (e.s === 'swing') audio.swing(e.pos);
        else if (e.s === 'reload' && e.w !== undefined) audio.reload(e.w, e.pos);
        else if (e.s === 'draw' || e.s === 'plant' || e.s === 'defuse') audio.draw(e.pos);
        return;
      }
      case 'boom':
        fx.explosion(e.pos, e.big);
        audio.explosion(e.pos, e.big);
        return;
      case 'pop':
        fx.flashbang(e.pos);
        audio.flashbang(e.pos);
        return;
      case 'smoke':
        fx.smoke(e.pos, (e.until - session.interp.serverTick(performance.now())) / TICK_RATE);
        audio.smokePop(e.pos);
        return;
      case 'kill':
        this.deathDirs.set(e.victim, Math.atan2(-e.dir.x, -e.dir.z));
        hud.kill(session.roster.get(e.killer), session.roster.get(e.victim), e.w, e.head, e.wall, session.id);
        return;
      case 'hit':
        hud.hit(e.group === 'head', e.kill);
        audio.hit(e.group === 'head', e.kill);
        return;
      case 'hurt':
        hud.hurt(-wrapAngle(yawTo(eye, e.from) - this.input.yaw), e.dmg);
        audio.hurt();
        return;
      case 'report':
        hud.report(e.rows.map((r) => ({ ...r, name: session.roster.get(r.id)?.name ?? '' })));
        return;
      case 'blind': {
        this.blindUntil = e.until;
        const s = (e.until - session.interp.serverTick(performance.now())) / TICK_RATE;
        this.blindStrength = clamp(s / 1.6, 0.35, 1);
        audio.ring(s);
        return;
      }
      case 'buy':
        audio.cue(e.ok ? 'buy' : 'refused');
        return;
      case 'bomb': {
        const who = session.roster.get(e.by)?.name ?? 'Someone';
        if (e.state === BombState.Planted) {
          hud.announce(`Charge planted at ${e.site}`, this.team === Team.CT ? 'Defuse it before it goes off' : 'Keep the Wardens away from it', Team.T);
          audio.cue('planted');
        } else if (e.state === BombState.Dropped && this.team === Team.T) hud.announce('Charge dropped', `${who} no longer has it`, Team.T, 2);
        else if (e.state === BombState.Carried && this.team === Team.T) hud.announce('Charge recovered', `${who} has it`, Team.T, 1.6);
        return;
      }
      case 'phase':
        this.onPhase(e.phase, e.winner, e.reason);
    }
  }

  private onPhase(phase: Phase, winner: Team, reason: string): void {
    const { hud, audio } = this;
    if (phase === Phase.Buy) {
      // Roster arrives just before this on the same socket, so a side swap is already known here.
      this.onRoster();
      this.faceSpawn();
      this.fx.clear();
      this.deathDirs.clear();
      this.blindUntil = 0;
      hud.buyOpen = true;
      hud.report([]);
      hud.announce(`Round ${this.session.latest ? this.session.latest.round + (this.session.latest.phase === Phase.Buy ? 0 : 1) : 1}`, this.team === Team.T ? 'Plant the charge at A or B' : 'Defend both sites', this.team, 3);
      audio.cue('start');
    } else if (phase === Phase.RoundEnd || phase === Phase.MatchEnd) {
      hud.announce(winner === Team.None ? 'Draw' : `${TEAM_NAME[winner]} win${phase === Phase.MatchEnd ? ' the match' : ''}`, reason, winner, phase === Phase.MatchEnd ? 6 : 4);
      audio.cue(winner === this.team ? 'win' : 'lose');
    } else if (phase === Phase.Warmup) this.faceSpawn();
    // The round has started: give the view back. B reopens the menu while buying is still allowed.
    else if (phase === Phase.Live) hud.buyOpen = false;
  }

  /** New totals arrived: say what was gained, and shout about a new level. */
  earned(before: Profile, now: Profile): void {
    const gain = now.xp - before.xp;
    if (gain > 0) this.hud.earned(gain, levelOf(now.xp) > levelOf(before.xp) ? levelOf(now.xp) : 0);
  }

  // --- Entities ----------------------------------------------------------------------------------------------------------------------
  private updatePlayers(dt: number, hideId: number): void {
    const seen = new Set<number>();
    for (const p of this.remote) {
      seen.add(p.id);
      const alive = (p.flags & PFlag.Alive) !== 0;
      const team = this.session.roster.get(p.id)?.team ?? Team.CT;
      let c = this.players.get(p.id);
      if (c && ((c.dead && alive) || c.team !== team)) {
        c.dispose();
        this.players.delete(p.id);
        c = undefined;
      }
      if (!c) {
        c = new CharacterView(this.stage.scene, team, this.assets, p.id);
        this.players.set(p.id, c);
      }
      if (!alive && !c.dead) c.die(this.deathDirs.get(p.id) ?? p.yaw, this.phys.raycast(v3(p.x, p.y + 0.3, p.z), v3(0, -1, 0), 20)?.point.y ?? p.y);
      // Players can pass through each other; do not show the inside of someone's head.
      const cam = this.stage.camera.position;
      c.visible = p.id !== hideId && !(Math.hypot(p.x - cam.x, p.z - cam.z) < 0.45 && Math.abs(p.y + 1.4 - cam.y) < 0.9);
      c.update(dt, {
        x: p.x, y: p.y, z: p.z, yaw: p.yaw, pitch: p.pitch, duck: p.duck, grounded: (p.flags & (PFlag.Grounded | PFlag.Ladder)) !== 0, weapon: p.weapon, reloading: (p.flags & PFlag.Reloading) !== 0,
      }, dist(p, this.stage.camera.position));
    }
    for (const [id, c] of this.players) {
      if (seen.has(id)) continue;
      // Out of view: the server stopped sending them. Keep the model ready for when they come back.
      c.visible = false;
      if (this.session.roster.has(id)) continue;
      c.dispose();
      this.players.delete(id);
    }
  }

  private updateBomb(now: number, serverTick: number): void {
    const snap = this.session.latest;
    if (!snap) return;
    const { bomb } = snap;
    const root = this.bombModel.root;
    root.visible = bomb.state === BombState.Planted || bomb.state === BombState.Dropped || bomb.state === BombState.Defused;
    root.position.set(bomb.x, bomb.y + 0.04, bomb.z);
    if (bomb.state !== BombState.Planted || snap.phase !== Phase.Planted) {
      this.bombLight.visible = false;
      return;
    }
    const left = (snap.phaseEnd - serverTick) / TICK_RATE;
    if (now >= this.beepAt && left > 0) {
      this.beepAt = now + 1000 * clamp(left / 34, 0.11, 1);
      this.audio.beep(v3(bomb.x, bomb.y, bomb.z), left < 8);
    }
    this.bombLight.visible = this.beepAt - now > 1000 * clamp(left / 34, 0.11, 1) - 90;
  }

  private updateProjectiles(list: Array<{ id: number; weapon: WeaponId; x: number; y: number; z: number }>, dt: number): void {
    const seen = new Set(list.map((p) => p.id));
    for (const p of list) {
      let m = this.projectiles.get(p.id);
      if (!m) {
        m = createWeaponModel(p.weapon, false);
        this.projectiles.set(p.id, m);
        this.props.add(m.root);
      }
      m.root.position.set(p.x, p.y, p.z);
      m.root.rotation.x += dt * 9;
      m.root.rotation.z += dt * 5;
    }
    for (const [id, m] of this.projectiles) {
      if (seen.has(id)) continue;
      m.root.removeFromParent();
      this.projectiles.delete(id);
    }
  }

  // --- Camera ---------------------------------------------------------------------------------------------------------------------------
  private cycleSpectate(): void {
    const mates = this.aliveMates();
    if (!mates.length) return;
    this.spectateId = mates[(mates.findIndex((p) => p.id === this.spectateId) + 1) % mates.length].id;
  }
  private aliveMates(): NetPlayer[] {
    return this.remote.filter((p) => p.flags & PFlag.Alive && this.session.roster.get(p.id)?.team === this.team);
  }

  /** Returns the id of the player being spectated, or 0. */
  private updateCamera(dt: number, now: number): number {
    const cam = this.stage.camera;
    const { prediction } = this.session;
    const eye = prediction.eye(clamp(this.acc / TICK_DT, 0, 1), dt);
    const { sim } = prediction;
    let fov = this.settings.fov;
    let spectating = 0;
    if (eye && sim) {
      this.deathAt = 0;
      this.deathEye = eye;
      const def = WEAPONS[sim.active];
      // Show just under half of the real recoil offset, so the view climbs but the spray outruns the crosshair.
      const [up, right] = recoilOffset(def, sim.recoil);
      const k = 1 - Math.exp(-dt * 22);
      this.punch.up += (up * 0.45 - this.punch.up) * k;
      this.punch.right += (right * 0.45 - this.punch.right) * k;
      cam.position.set(eye.x, eye.y, eye.z);
      cam.rotation.set(this.input.pitch + this.punch.up, this.input.yaw - this.punch.right, 0);
      const zoom = lerp(1, def.adsFov, sim.ads * sim.ads * (3 - 2 * sim.ads));
      fov *= zoom;
      this.input.zoom = zoom;
    } else {
      if (!this.deathAt) this.deathAt = now;
      const mates = this.aliveMates();
      const t = (now - this.deathAt) / 1000;
      const target = mates.find((p) => p.id === this.spectateId) ?? mates[0];
      if (t < 2 || !target) {
        // Death cam: sink to the ground and look around freely.
        if (this.deathEye) {
          cam.position.set(this.deathEye.x, this.deathEye.y - Math.min(1, t * 2.2) * 1.05, this.deathEye.z);
          cam.rotation.set(this.input.pitch, this.input.yaw, Math.min(1, t * 2.2) * 0.32);
        }
      } else {
        spectating = this.spectateId = target.id;
        cam.position.set(target.x, target.y + eyeHeight(target.duck), target.z);
        cam.rotation.set(target.pitch, target.yaw, 0);
      }
    }
    if (Math.abs(cam.fov - fov) > 0.01) {
      cam.fov = fov;
      cam.updateProjectionMatrix();
    }
    cam.updateMatrixWorld();
    return spectating;
  }

  private updateView(dt: number, sim: PlayerSim | null): void {
    const def = WEAPONS[sim?.active ?? WeaponId.None];
    this.view.update(dt, {
      weapon: sim?.active ?? this.lastWeapon, move: sim ? Math.hypot(sim.vx, sim.vz) / def.speed : 0, grounded: sim?.grounded ?? true, duck: sim?.duck ?? 0, ads: sim?.ads ?? 0,
      yaw: this.input.yaw, pitch: this.input.pitch, reload: sim?.reloadEnd ? clamp(1 - (sim.reloadEnd - sim.clock) / (def.reload * TICK_RATE), 0, 1) : -1,
      primed: sim?.primed ?? false, visible: sim !== null,
    });
    // Sky visibility at the camera darkens the weapon in tunnels, where the global environment map would not.
    if (this.frameNo % 8 === 0) {
      const p = this.stage.camera.position;
      let open = 0;
      for (let i = 0; i < 9; i++) {
        const a = (i / 8) * Math.PI * 2;
        const d = i === 8 ? v3(0, 1, 0) : v3(Math.cos(a) * 0.64, 0.77, Math.sin(a) * 0.64);
        if (!this.phys.blocked(p, d, 20)) open++;
      }
      this.ambient = lerp(0.14, 1, open / 9);
      this.audio.surroundings(clamp((open / 9) * 1.6, 0, 1));
    }
    viewAmbient.value += (this.ambient - viewAmbient.value) * (1 - Math.exp(-dt * 7));
  }

  // --- Frame ------------------------------------------------------------------------------------------------------------------------------
  frame(now: number): void {
    const dt = this.last ? Math.min(0.1, (now - this.last) / 1000) : 0;
    this.last = now;
    this.frameNo++;
    if (this.paused) return;
    const { session } = this;
    const renderTick = session.interp.renderTick(now);
    const serverTick = session.interp.serverTick(now);
    if (!session.prediction.sim && this.input.sample() & Btn.Fire && now - this.deathAt > 600) {
      this.input.releaseButton(Btn.Fire);
      this.cycleSpectate();
    }
    this.runTicks(dt, renderTick);
    session.flushEvents(renderTick);

    const world = session.interp.sample(renderTick);
    this.remote = world.players;
    const spectating = this.updateCamera(dt, now);
    this.updatePlayers(dt, spectating);
    this.updateProjectiles(world.projectiles, dt);
    this.updateBomb(now, serverTick);
    this.updateView(dt, session.prediction.sim);
    this.fx.update(dt, this.stage.camera);
    const cam = this.stage.camera;
    this.audio.listener(cam.position, viewDir(cam.rotation.y, cam.rotation.x));
    this.updateHud(now, serverTick, spectating);
  }

  private updateHud(now: number, serverTick: number, spectating: number): void {
    const { session, hud } = this;
    const latest = session.latest;
    if (!latest) return;
    const { sim } = session.prediction;
    // Show predicted ammo and weapon, so the counter drops on the click rather than a round trip later.
    const snap = latest.self && sim ? { ...latest, self: { ...latest.self, sim } } : latest;
    const cam = this.stage.camera;
    const here = sim ?? cam.position;
    const roster = [...session.roster.values()];
    const alive = new Set(roster.filter((r) => latest.alive & (1 << r.id)).map((r) => r.id));
    if (latest.self) alive.add(session.id);

    let prompt: string | null = null;
    if (sim && latest.phase === Phase.Live && owns(sim, WeaponId.Bomb) && Object.values(this.map.sites).some((z) => inZone(z, sim))) prompt = 'Hold E to plant';
    if (sim && this.team === Team.CT && latest.phase === Phase.Planted && dist2d(sim, latest.bomb) < 1.7) prompt = latest.self?.kit ? 'Hold E to defuse (kit)' : 'Hold E to defuse';
    if (latest.bomb.progress > 0) prompt = this.team === Team.T ? 'Planting' : 'Defusing';

    const spreadPx = sim ? (Math.tan(currentSpread(sim)) / Math.tan((cam.fov * Math.PI) / 360)) * (window.innerHeight / 2) * 0.7 : 0;
    const left = (this.blindUntil - serverTick) / TICK_RATE;
    hud.update({
      snap, serverTick, me: session.me, roster, aliveIds: alive, spread: WEAPONS[sim?.active ?? 0].cls === 'gun' ? spreadPx : 2, ads: sim?.ads ?? 0,
      showBoard: this.input.scoreboard, prompt, place: this.map.callouts.find((z) => inZone(z, here))?.id ?? '', blind: clamp(left / 1.3, 0, 1) * this.blindStrength,
      spectating: sim ? null : spectating ? `Watching ${session.roster.get(spectating)?.name ?? ''}. Click for the next teammate.` : 'You are out until the next round.',
    });

    const mates = this.aliveMates();
    const blips: Blip[] = mates.map((p) => ({ x: p.x, z: p.z, yaw: p.yaw, color: TEAM_COLOR[this.team], kind: 'mate' }));
    for (const [id, s] of this.spotted) {
      if (now > s.until || !alive.has(id)) this.spotted.delete(id);
      else blips.push({ x: s.pos.x, z: s.pos.z, yaw: 0, color: '#ff5a3c', kind: 'enemy' });
    }
    if (latest.bomb.state === BombState.Dropped || latest.bomb.state === BombState.Planted) blips.push({ x: latest.bomb.x, z: latest.bomb.z, yaw: 0, color: '#e8b04a', kind: 'bomb' });
    hud.radar.draw(here, cam.rotation.y, blips, '#f3efe6');

    const v = new Vector3();
    hud.setTags(
      mates.filter((p) => p.id !== spectating).flatMap((p) => {
        v.set(p.x, p.y + MOVE.standHeight + 0.18, p.z).project(cam);
        if (v.z > 1 || v.z < 0 || Math.abs(v.x) > 1 || Math.abs(v.y) > 1 || dist(p, here) > 45) return [];
        return [{ x: ((v.x + 1) / 2) * window.innerWidth, y: ((1 - v.y) / 2) * window.innerHeight, name: session.roster.get(p.id)?.name ?? '', bomb: (p.flags & PFlag.Bomb) !== 0 }];
      }),
    );
  }

  get offline(): boolean {
    return this.session.transport.kind === 'offline';
  }
  setHostPaused(on: boolean): void {
    this.session.transport.setPaused(on);
  }

  debug(): DebugNet {
    const { session } = this;
    const now = performance.now();
    if (now - this.rate.at > 1000) {
      this.rate = { at: now, bytes: session.bytesIn, value: ((session.bytesIn - this.rate.bytes) * 1000) / Math.max(1, now - this.rate.at) };
    }
    const { sim } = session.prediction;
    const r = this.assets.report;
    return {
      rtt: session.rtt, jitterMs: session.interp.jitter * TICK_MS, serverMs: session.serverTickMs, pending: session.prediction.pendingCount, error: session.prediction.lastError,
      corrections: session.prediction.corrections, inRate: this.rate.value, speed: sim ? Math.hypot(sim.vx, sim.vz) : 0,
      pos: sim ? `${sim.x.toFixed(1)}, ${sim.y.toFixed(1)}, ${sim.z.toFixed(1)}` : 'spectating',
      assets: `${r.loaded.length} external, ${r.failed.length} failed, rest procedural`, authority: `${session.transport.kind} authority, ${INTERP_TICKS} tick interp`,
    };
  }
}

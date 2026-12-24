import '@fontsource/barlow-condensed/latin-400.css';
import '@fontsource/barlow-condensed/latin-500.css';
import '@fontsource/barlow-condensed/latin-600.css';
import '@fontsource/barlow-condensed/latin-800.css';
import './ui/styles.css';
import { Group } from 'three/webgpu';
import { MAPS, type MapId } from '../shared/map/maps';
import type { Profile } from '../shared/progress';
import { initPhysics, type PhysicsWorld } from '../shared/sim/physics';
import { Team } from '../shared/types';
import { WeaponId } from '../shared/config/weapons';
import { v3 } from '../shared/math';
import { accountCode, loadCareer, saveCareer, type CareerKind } from './app/Career';
import { GameClient } from './app/GameClient';
import { Level } from './app/Level';
import { pickEngine, rememberSlow, type Engine } from './app/engine';
import { loadSettings } from './app/Settings';
import { AssetLoader } from './assets/AssetLoader';
import { AudioEngine } from './audio/AudioEngine';
import { CharacterView } from './characters/CharacterView';
import { Lineup } from './characters/Lineup';
import { InputController } from './input/InputController';
import { GuestTransport, guestKey, HostTransport } from './net/Peer';
import { ONLINE } from './net/server';
import { Session } from './net/Session';
import { SocketTransport, WorkerTransport, type Transport } from './net/Transport';
import { Effects } from './render/Effects';
import type { Display, QualitySetting, World } from './render/Display';
import { DebugOverlay } from './ui/DebugOverlay';
import { Menu } from './ui/Menu';
import { prepareIcons } from './ui/icons';
import { Viewmodel } from './viewmodel/Viewmodel';
import { createWeaponModel, loadWorldWeapons } from './viewmodel/WeaponModels';

const need = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing #${id}`);
  return el as T;
};

/** Fetches every model up front, so nothing pops in during play. */
const fetchModels = (assets: AssetLoader): Promise<unknown> => {
  const { weapons, characters, hands } = assets.manifest;
  return Promise.all([loadWorldWeapons(assets), ...[...Object.values(weapons ?? {}).map((w) => w?.view), ...Object.values(characters ?? {}), hands?.left, hands?.right].map((m) => assets.model(m))]);
};

/** Draws one of everything behind the loading screen, so the first shot or explosion does not stall on shader compilation. */
const warmUp = async (stage: Display, assets: AssetLoader, fx: Effects): Promise<void> => {
  const { camera } = stage;
  camera.updateMatrixWorld();
  const at = v3(camera.position.x, camera.position.y, camera.position.z - 6);
  const props = new Group();
  for (const id of [WeaponId.Rifle, WeaponId.Smg, WeaponId.Pistol, WeaponId.HE, WeaponId.Bomb]) props.add(createWeaponModel(id, false).root);
  props.position.set(at.x, at.y, at.z);
  stage.scene.add(props);
  const people = [Team.T, Team.CT].map((t, i) => {
    const c = new CharacterView(stage.scene, t, assets);
    c.update(0.016, { x: at.x + i, y: at.y - 1, z: at.z, yaw: 0, pitch: 0, duck: 0, grounded: true, weapon: WeaponId.Rifle, reloading: false });
    return c;
  });
  const view = new Viewmodel(camera, assets, Team.CT);
  await new Promise((r) => setTimeout(r));
  fx.explosion(at, false);
  fx.muzzleFlash(at, v3(0, 0, -1), 0.3, at);
  fx.tracer(at, v3(at.x, at.y, at.z - 9), false);
  // Marks need a surface: in the air they would be trimmed away to nothing, and the first bullet hole would then freeze the game.
  const floor = fx.decals.phys.raycast(at, v3(0, -1, 0), 40)?.point;
  if (floor) for (const k of ['bullet', 'scorch', 'blood'] as const) fx.decals.add(k, floor, v3(0, 1, 0), 0.1);
  fx.shells.eject(at, v3(), 1);
  fx.update(0.016, camera);
  for (const weapon of [WeaponId.Rifle, WeaponId.Smg, WeaponId.Pistol, WeaponId.Knife, WeaponId.HE, WeaponId.Flash, WeaponId.Smoke, WeaponId.Bomb]) {
    // Long enough for the old weapon to go down and the new one to come up.
    for (let k = 0; k < 40; k++) view.update(0.05, { weapon, move: 0, grounded: true, duck: 0, ads: 0, yaw: 0, pitch: 0, reload: -1, primed: false, visible: true });
    stage.render();
    await new Promise((r) => setTimeout(r));
  }
  props.removeFromParent();
  for (const p of people) p.dispose();
  camera.clear();
  fx.clear();
  fx.update(10, camera);
};

/** Sets up one of the two renderers. Each is a separate download, so nobody fetches the one they do not use. */
const createWorld = async (engine: Engine, canvas: HTMLCanvasElement, quality: QualitySetting, webgl: boolean, assets: AssetLoader, map: MapId, onProgress: (f: number) => void): Promise<World> => {
  if (engine === 'flint') return (await import('./flint/FlintWorld')).FlintWorld.create(canvas, assets);
  if (engine === 'full') return (await import('./render/FullWorld')).FullWorld.create(canvas, quality, webgl, assets, MAPS[map].sunDir, onProgress);
  const world = await (await import('./flint/card/CardWorld')).CardWorld.create(canvas, quality, assets, MAPS[map].sunDir, onProgress);
  world.display.tooSlow = rememberSlow;
  return world;
};

const boot = async (): Promise<void> => {
  const canvas = need<HTMLCanvasElement>('view');
  const settings = loadSettings();
  const params = new URLSearchParams(location.search);
  let game: GameClient | null = null;
  let { quality } = settings;
  let lineup: Lineup | null = null;
  let side = Team.None;
  const engine = pickEngine(quality, params);
  let restart = false;

  const input = new InputController(canvas);
  input.sensitivity = settings.sensitivity;

  /** Swaps the loaded map. The old one stays until the new one is ready, so the menu always has a scene behind it. */
  const goTo = async (id: MapId): Promise<PhysicsWorld> => {
    if (level.id === id) return level.phys;
    const old = level;
    const name = MAPS[id].name;
    menu.loading(`Loading ${name}`, 0);
    try {
      level = await Level.load(id, world, (f) => menu.loading(`Loading ${name}`, f));
    } finally {
      menu.loaded();
    }
    fx.enter(level.phys);
    old.dispose();
    if (lineup) lineup.map = id;
    return level.phys;
  };

  const enter = async (transport: Transport, kind: CareerKind, team: Team, signal?: AbortSignal, online: { server?: string; code?: string; lobby?: string; back?: boolean } = {}, back?: (signal: AbortSignal) => Promise<void>): Promise<void> => {
    const { server, ...hello } = online;
    let session: Session;
    let last: Profile = loadCareer(kind, settings.name);
    const profile = (p: Profile): void => {
      // Between friends' browsers nothing counts, so nothing is kept.
      if (!online.code) saveCareer(kind, p);
      if (game) game.earned(last, p);
      last = p;
    };
    try {
      session = await Session.join(transport, { name: settings.name, team, ...(kind === 'online' ? { code: accountCode(server) } : {}), ...hello }, {
        current: () => level.phys, level: goTo, profile, queue: (q) => menu.searching(q), lobby: (l, send) => menu.lobby(l, send), signal,
      });
    } catch (e) {
      transport.close();
      throw e;
    }
    lineup?.hide();
    game = new GameClient(stage, level.map, level.phys, assets, audio, input, session, settings, fx, need('hud'));
    transport.onClose = (why, final) => {
      leave();
      if (back && !final && !session.farewell) menu.rejoin(back);
      else menu.fail(session.farewell || why);
    };
    // After a dropped connection there was no click, and browsers only hand over the mouse after one.
    if (navigator.userActivation && !navigator.userActivation.isActive) {
      menu.show(true);
      menu.say('You are back in the match. Press Resume to play.');
      return;
    }
    menu.hide();
    await input.lock();
  };
  const leave = (): void => {
    if (restart) location.reload();
    game?.dispose();
    game = null;
    input.unlock();
    lineup?.show(side);
    menu.show(false);
  };
  /** Tries for about a minute, which is within the time the server keeps the place. */
  const reconnect = (dial: (signal: AbortSignal) => Promise<Transport>, hello: { server?: string; code?: string; lobby?: string }) => async (signal: AbortSignal): Promise<void> => {
    const until = performance.now() + 75_000;
    for (let pause = 500; ; pause = Math.min(pause * 1.7, 6000)) {
      await new Promise((r) => setTimeout(r, pause));
      if (signal.aborted) throw new Error('');
      let transport: Transport;
      try {
        transport = await dial(signal);
      } catch {
        if (performance.now() > until) throw new Error('Could not get back in touch. Your place in the match is gone.');
        continue;
      }
      return enter(transport, 'online', Team.None, signal, { ...hello, back: true }, reconnect(dial, hello));
    }
  };
  /** Friends without a game server: a new lobby runs in this browser, and a code leads to a friend's. */
  const meet = async (signal: AbortSignal, lobby: string): Promise<void> => {
    const hello = { code: guestKey(), lobby };
    if (!lobby) {
      // Automated checks need a match without bots.
      const host = await HostTransport.open(settings.difficulty, !(import.meta.env.DEV && params.get('bots') === '0'));
      if (!signal.aborted) return enter(host, 'online', Team.None, signal, hello);
      host.close();
      throw new Error('');
    }
    const dial = (s: AbortSignal): Promise<Transport> => GuestTransport.connect(lobby, s);
    return enter(await dial(signal), 'online', Team.None, signal, hello, reconnect(dial, hello));
  };
  const menu = new Menu(need('menu'), settings, {
    offline: async (team) => {
      audio.resume();
      await goTo(settings.map);
      await enter(await WorkerTransport.start(settings.difficulty, 5, settings.map, loadCareer('bots', settings.name)), 'bots', team);
    },
    online: async (url, signal, lobby) => {
      audio.resume();
      if (!ONLINE) return meet(signal, lobby ?? '');
      await enter(await SocketTransport.connect(url), 'online', Team.None, signal, { server: url, ...(lobby === undefined ? {} : { lobby }) }, reconnect(() => SocketTransport.connect(url), { server: url }));
    },
    resume: () => void input.lock(),
    leave,
    side: (team) => lineup?.show((side = team)),
    settings: (s) => {
      input.sensitivity = s.sensitivity;
      audio.setVolume(s.volume);
      if (s.quality === quality) return;
      quality = s.quality;
      // The two renderers cannot share a page, so changing between them starts it afresh.
      if (pickEngine(quality, params) === engine) stage.setQuality(quality);
      else if (!game) location.reload();
      else {
        restart = true;
        menu.say('The new graphics start when you leave this match.');
      }
    },
  });

  menu.loading('Starting renderer', 0.02);
  const assets = new AssetLoader();
  await assets.loadManifest();
  // Ask for the models now: they take the longest to arrive and are needed last.
  const models = fetchModels(assets);
  const [world] = await Promise.all([createWorld(engine, canvas, quality, params.has('webgl'), assets, settings.map, (f) => menu.loading('Loading surfaces', 0.08 + f * 0.37)), initPhysics()]);
  const stage = world.display;
  const audio = new AudioEngine(assets);
  audio.setVolume(settings.volume);

  let level = await Level.load(settings.map, world, (f) => menu.loading(`Loading ${MAPS[settings.map].name}`, 0.45 + f * 0.5));

  const debug = new DebugOverlay(stage);
  if (params.has('debug')) debug.toggle();
  document.addEventListener('keydown', (e) => {
    if (e.code === 'F3' && !e.repeat) debug.toggle();
  });
  input.onLockChange = (on) => {
    if (!game) return;
    if (on) menu.hide();
    else menu.show(true);
    // Offline, Escape really pauses. Online the world carries on without you.
    game.paused = !on && offline();
    pauseHost(!on);
  };
  const offline = (): boolean => game?.offline ?? false;
  const pauseHost = (on: boolean): void => game?.setHostPaused(on);

  menu.loading('Warming up shaders', 0.97);
  stage.camera.position.set(-3, 6.5, 26);
  const fx = new Effects(stage, level.phys);
  await models;
  await warmUp(stage, assets, fx);
  await prepareIcons(() => new Promise((r) => setTimeout(r)));
  lineup = new Lineup(stage.scene, assets, stage.camera);
  lineup.map = level.id;
  lineup.show(side);
  menu.show(false);
  world.settled();

  let last = performance.now();
  let skip = 5;
  stage.loop(() => {
    const now = performance.now();
    if (game) game.frame(now);
    else lineup?.update(Math.min((now - last) / 1000, 0.1));
    stage.render();
    // The first frames still carry loading work and would skew the numbers.
    if (skip > 0) skip--;
    else stage.adapt(now - last);
    if (!skip) debug.frame(now - last, () => game?.debug() ?? null);
    last = now;
  });

  /** Hands the browser some files to save. */
  const save = (files: Record<string, Uint8Array<ArrayBuffer>>): void => {
    for (const [name, data] of Object.entries(files)) {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([data]));
      a.download = name;
      a.click();
      URL.revokeObjectURL(a.href);
    }
  };
  /** Works out each map's light, for public/assets/light/. */
  const makeLight = async (): Promise<Record<string, Uint8Array<ArrayBuffer>>> => {
    const out: Record<string, Uint8Array<ArrayBuffer>> = {};
    for (const id of Object.keys(MAPS) as MapId[]) {
      await goTo(id);
      const f = level.scenery.lightFile?.();
      if (f) out[`${id}.bin`] = f;
    }
    return out;
  };
  /** Makes what the renderer for weak computers needs, for public/assets/flint/. Works with the full graphics only. */
  const makeFlint = async (modelsOnly = false): Promise<Record<string, Uint8Array<ArrayBuffer>>> => {
    const [{ bakeMap, bakeModels }, { FullWorld }] = await Promise.all([import('./flint/bake'), import('./render/FullWorld')]);
    if (!(world instanceof FullWorld)) throw new Error('Open the game with ?engine=full first');
    const out: Record<string, Uint8Array<ArrayBuffer>> = { 'models.bin': await bakeModels(world) };
    for (const id of modelsOnly ? [] : (Object.keys(MAPS) as MapId[])) {
      await goTo(id);
      Object.assign(out, await bakeMap(id, level.map, level.phys, world));
    }
    return out;
  };

  // Hook for automated checks and console poking; stripped from production builds.
  if (import.meta.env.DEV) Object.assign(window, { __fuseline: { stage, input, debug, phys: () => level.phys, level: () => level, menu, goTo, makeLight, makeFlint, saveLight: async () => save(await makeLight()), saveFlint: async () => save(await makeFlint()), assets: () => assets, lineup: () => lineup, game: () => game } });
};

boot().catch((e: unknown) => {
  console.error(e);
  const m = need('menu');
  m.hidden = false;
  m.textContent = `Fuseline could not start: ${e instanceof Error ? e.message : String(e)}. Reload the page, or try the newest version of your browser.`;
});

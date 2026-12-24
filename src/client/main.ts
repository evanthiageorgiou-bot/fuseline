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
import { loadSettings } from './app/Settings';
import { AssetLoader } from './assets/AssetLoader';
import { AudioEngine } from './audio/AudioEngine';
import { CharacterView } from './characters/CharacterView';
import { Lineup } from './characters/Lineup';
import { InputController } from './input/InputController';
import { Session } from './net/Session';
import { SocketTransport, WorkerTransport, type Transport } from './net/Transport';
import { Effects } from './render/Effects';
import { MaterialLibrary } from './render/MaterialLibrary';
import { createSky } from './render/Sky';
import { Stage } from './render/Stage';
import { DebugOverlay } from './ui/DebugOverlay';
import { Menu } from './ui/Menu';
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
const warmUp = async (stage: Stage, assets: AssetLoader, fx: Effects): Promise<void> => {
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
  view.update(0.016, { weapon: WeaponId.Rifle, move: 0, grounded: true, duck: 0, ads: 0, yaw: 0, pitch: 0, reload: -1, primed: false, visible: true });
  fx.explosion(at, false);
  fx.muzzleFlash(at, v3(0, 0, -1), 0.3, at);
  fx.tracer(at, v3(at.x, at.y, at.z - 9), false);
  for (const k of ['bullet', 'scorch', 'blood'] as const) fx.decals.add(k, at, v3(0, 0, 1), 0.1);
  fx.shells.eject(at, v3(), 1);
  fx.update(0.016, camera);
  for (let i = 0; i < 3; i++) {
    stage.render();
    await new Promise((r) => setTimeout(r));
  }
  props.removeFromParent();
  for (const p of people) p.dispose();
  camera.clear();
  fx.clear();
  fx.update(10, camera);
};

const boot = async (): Promise<void> => {
  const canvas = need<HTMLCanvasElement>('view');
  const settings = loadSettings();
  const params = new URLSearchParams(location.search);
  let game: GameClient | null = null;
  let { quality } = settings;
  let lineup: Lineup | null = null;
  let side = Team.None;

  const input = new InputController(canvas);
  input.sensitivity = settings.sensitivity;

  /** Swaps the loaded map. The old one stays until the new one is ready, so the menu always has a scene behind it. */
  const goTo = async (id: MapId): Promise<PhysicsWorld> => {
    if (level.id === id) return level.phys;
    const old = level;
    const name = MAPS[id].name;
    menu.loading(`Loading ${name}`, 0);
    try {
      level = await Level.load(id, stage, sky, view, mats, assets, (f) => menu.loading(`Loading ${name}`, f));
    } finally {
      menu.loaded();
    }
    fx.enter(level.phys);
    old.dispose();
    if (lineup) lineup.map = id;
    return level.phys;
  };

  const enter = async (transport: Transport, kind: CareerKind, team: Team, signal?: AbortSignal): Promise<void> => {
    let session: Session;
    let last: Profile = loadCareer(kind, settings.name);
    const profile = (p: Profile): void => {
      saveCareer(kind, p);
      if (game) game.earned(last, p);
      last = p;
    };
    try {
      session = await Session.join(transport, { name: settings.name, team, ...(kind === 'online' ? { code: accountCode() } : {}) }, {
        current: () => level.phys, level: goTo, profile, queue: (q) => menu.searching(q), signal,
      });
    } catch (e) {
      transport.close();
      throw e;
    }
    lineup?.hide();
    game = new GameClient(stage, level.map, level.phys, assets, audio, input, session, settings, fx, need('hud'));
    transport.onClose = (why) => {
      leave();
      menu.fail(why);
    };
    menu.hide();
    await input.lock();
  };
  const leave = (): void => {
    game?.dispose();
    game = null;
    input.unlock();
    lineup?.show(side);
    menu.show(false);
  };
  const menu = new Menu(need('menu'), settings, {
    offline: async (team) => {
      audio.resume();
      await goTo(settings.map);
      await enter(await WorkerTransport.start(settings.difficulty, 5, settings.map, loadCareer('bots', settings.name)), 'bots', team);
    },
    online: async (url, signal) => {
      audio.resume();
      await enter(await SocketTransport.connect(url), 'online', Team.None, signal);
    },
    resume: () => void input.lock(),
    leave,
    side: (team) => lineup?.show((side = team)),
    settings: (s) => {
      input.sensitivity = s.sensitivity;
      audio.setVolume(s.volume);
      if (s.quality !== quality) stage.setQuality((quality = s.quality));
    },
  });

  menu.loading('Starting renderer', 0.02);
  const assets = new AssetLoader();
  const [stage] = await Promise.all([Stage.create(canvas, settings.quality, params.has('webgl')), initPhysics(), assets.loadManifest()]);
  const audio = new AudioEngine(assets);
  audio.setVolume(settings.volume);

  menu.loading('Painting sky', 0.06);
  // Ask for the models now: they take the longest to arrive and are needed last.
  const models = fetchModels(assets);
  const mats = new MaterialLibrary();
  const [hdr, view] = await Promise.all([assets.environment(), assets.skyView(), mats.load(assets, (f) => menu.loading('Loading surfaces', 0.08 + f * 0.37))]);
  const sky = hdr ?? createSky(MAPS[settings.map].sunDir);
  let level = await Level.load(settings.map, stage, sky, view, mats, assets, (f) => menu.loading(`Loading ${MAPS[settings.map].name}`, 0.45 + f * 0.5));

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
  lineup = new Lineup(stage.scene, assets, stage.camera);
  lineup.map = level.id;
  lineup.show(side);
  menu.show(false);
  if (settings.quality !== 'low') void mats.stream(assets);

  let last = performance.now();
  let skip = 5;
  stage.renderer.setAnimationLoop(() => {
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

  /** Downloads each map's light file, for public/assets/light/. */
  const saveLight = async (): Promise<void> => {
    for (const id of Object.keys(MAPS) as MapId[]) {
      await goTo(id);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([level.lightFile()]));
      a.download = `${id}.bin`;
      a.click();
      URL.revokeObjectURL(a.href);
    }
  };

  // Hook for automated checks and console poking; stripped from production builds.
  if (import.meta.env.DEV) Object.assign(window, { __fuseline: { stage, input, debug, phys: () => level.phys, level: () => level, menu, goTo, saveLight, assets: () => assets, lineup: () => lineup, game: () => game } });
};

boot().catch((e: unknown) => {
  console.error(e);
  const m = need('menu');
  m.hidden = false;
  m.textContent = `Fuseline could not start: ${e instanceof Error ? e.message : String(e)}. A browser with WebGPU or WebGL2 is required.`;
});

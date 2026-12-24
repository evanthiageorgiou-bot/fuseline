import '@fontsource/barlow-condensed/latin-400.css';
import '@fontsource/barlow-condensed/latin-500.css';
import '@fontsource/barlow-condensed/latin-600.css';
import '@fontsource/barlow-condensed/latin-800.css';
import './ui/styles.css';
import { Group, InstancedMesh, Matrix4, MeshBasicNodeMaterial, SphereGeometry } from 'three/webgpu';
import { SALTWORKS as MAP } from '../shared/map/saltworks';
import { initPhysics, PhysicsWorld } from '../shared/sim/physics';
import { Team } from '../shared/types';
import { WeaponId } from '../shared/config/weapons';
import { v3 } from '../shared/math';
import { GameClient } from './app/GameClient';
import { loadSettings } from './app/Settings';
import { AssetLoader } from './assets/AssetLoader';
import { AudioEngine } from './audio/AudioEngine';
import { CharacterView } from './characters/CharacterView';
import { Lineup } from './characters/Lineup';
import { InputController } from './input/InputController';
import { Session } from './net/Session';
import { SocketTransport, WorkerTransport, type Transport } from './net/Transport';
import { Effects } from './render/Effects';
import { LightBaker } from './render/LightBaker';
import { buildMapMesh } from './render/MapMesh';
import { MaterialLibrary } from './render/MaterialLibrary';
import { createSky } from './render/Sky';
import { Stage, SUN } from './render/Stage';
import { DebugOverlay } from './ui/DebugOverlay';
import { Menu } from './ui/Menu';
import { Viewmodel } from './viewmodel/Viewmodel';
import { createWeaponModel, loadWorldWeapons } from './viewmodel/WeaponModels';

const need = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing #${id}`);
  return el as T;
};

/** Draws one of everything behind the loading screen, so the first shot or explosion does not stall on shader compilation. */
const warmUp = async (stage: Stage, assets: AssetLoader, fx: Effects): Promise<void> => {
  const { camera } = stage;
  const { weapons, characters, hands } = assets.manifest;
  // Fetch every model now, so nothing pops in during play.
  await Promise.all([loadWorldWeapons(assets), ...[...Object.values(weapons ?? {}).map((w) => w?.view), ...Object.values(characters ?? {}), hands?.left, hands?.right].map((m) => assets.model(m))]);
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

  const enter = async (transport: Transport, team: Team): Promise<void> => {
    let session: Session;
    try {
      session = await Session.join(transport, phys, settings.name, team);
    } catch (e) {
      transport.close();
      throw e;
    }
    lineup?.hide();
    game = new GameClient(stage, MAP, phys, assets, audio, input, session, settings, fx, need('hud'));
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
      await enter(await WorkerTransport.start(settings.difficulty, 5), team);
    },
    online: async (url, team) => {
      audio.resume();
      await enter(await SocketTransport.connect(url), team);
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
  const phys = new PhysicsWorld(MAP);

  menu.loading('Painting sky', 0.06);
  stage.setupLighting(MAP, (await assets.environment()) ?? createSky(MAP.sunDir));
  const mats = new MaterialLibrary();
  await mats.load(assets, (f) => menu.loading('Generating surface textures', 0.08 + f * 0.37));
  const baker = new LightBaker(phys, MAP, SUN);
  stage.scene.add(await buildMapMesh(MAP, mats, assets, baker, (f) => menu.loading('Baking bounce light', 0.45 + f * 0.5)));

  // Glowing tunnel bulbs. Their light is baked; these are just the visible source.
  const bulbMat = new MeshBasicNodeMaterial({ fog: false });
  bulbMat.color.setRGB(9, 5.6, 2.4);
  const bulbs = new InstancedMesh(new SphereGeometry(0.075, 12, 8), bulbMat, MAP.lamps.length);
  MAP.lamps.forEach((l, i) => bulbs.setMatrixAt(i, new Matrix4().makeTranslation(l.pos.x, l.pos.y + 0.06, l.pos.z)));
  stage.scene.add(bulbs);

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
  const fx = new Effects(stage, phys);
  await warmUp(stage, assets, fx);
  lineup = new Lineup(stage.scene, assets, stage.camera);
  lineup.show(side);
  menu.show(false);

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

  // Hook for automated checks and console poking; stripped from production builds.
  if (import.meta.env.DEV) Object.assign(window, { __fuseline: { stage, input, debug, phys, menu, game: () => game } });
};

boot().catch((e: unknown) => {
  console.error(e);
  const m = need('menu');
  m.hidden = false;
  m.textContent = `Fuseline could not start: ${e instanceof Error ? e.message : String(e)}. A browser with WebGPU or WebGL2 is required.`;
});

import type { PerspectiveCamera, Scene } from 'three/webgpu';
import { WeaponId } from '../../shared/config/weapons';
import type { MapId } from '../../shared/map/maps';
import { Team } from '../../shared/types';
import type { AssetLoader } from '../assets/AssetLoader';
import { CharacterView } from './CharacterView';

/** Where one soldier stands relative to the squad's centre: metres right, metres toward the camera, turn, crouch. */
interface Mark {
  team: Team;
  x: number;
  z: number;
  yaw: number;
  duck?: number;
  weapon: WeaponId;
}
interface Shot {
  distance: number;
  marks: Mark[];
}
const squad = (team: Team): Mark[] => [
  { team, x: -0.95, z: -0.35, yaw: 0.3, weapon: WeaponId.Smg },
  { team, x: 0.05, z: 0.35, yaw: -0.12, weapon: WeaponId.Rifle },
  { team, x: 1.05, z: -0.5, yaw: -0.38, weapon: WeaponId.Rifle },
];
const SHOTS: Record<Team, Shot> = {
  [Team.None]: {
    distance: 5,
    marks: [
      { team: Team.T, x: -0.62, z: 0, yaw: 0.35, weapon: WeaponId.Rifle },
      { team: Team.CT, x: 0.62, z: 0, yaw: -0.35, weapon: WeaponId.Rifle },
    ],
  },
  [Team.T]: { distance: 5.2, marks: squad(Team.T) },
  [Team.CT]: { distance: 5.2, marks: squad(Team.CT) },
};

/** Squad centre on each map. Every squad faces +Z, into the sun and the camera. */
const PLACES: Record<MapId, Record<Team, [number, number]>> = {
  saltworks: { [Team.None]: [0.4, 20.6], [Team.T]: [0.4, 20.6], [Team.CT]: [29.2, -21.6] },
  drydock: { [Team.None]: [-1.2, 23], [Team.T]: [-1.2, 23], [Team.CT]: [-21.6, -22.4] },
};

/** The soldiers standing behind the main menu, and the camera that frames them beside the menu's text. */
export class Lineup {
  private readonly people = new Map<Team, Array<{ mark: Mark; view: CharacterView }>>();
  private shot: Team = Team.None;
  map: MapId = 'saltworks';
  private readonly calm = matchMedia('(prefers-reduced-motion: reduce)');
  private px = 0;
  private py = 0;
  private mx = 0;
  private my = 0;
  private time = 0;

  constructor(scene: Scene, assets: AssetLoader, private readonly camera: PerspectiveCamera) {
    for (const team of [Team.None, Team.T, Team.CT]) this.people.set(team, SHOTS[team].marks.map((mark, i) => ({ mark, view: new CharacterView(scene, mark.team, assets, i) })));
    this.hide();
    window.addEventListener('pointermove', (e) => {
      this.px = (e.clientX / window.innerWidth) * 2 - 1;
      this.py = (e.clientY / window.innerHeight) * 2 - 1;
    });
  }

  show(team: Team): void {
    this.shot = team;
    for (const [t, list] of this.people) for (const p of list) p.view.visible = t === team;
  }
  /** Hands the camera back to the match. */
  hide(): void {
    for (const list of this.people.values()) for (const p of list) p.view.visible = false;
    this.camera.clearViewOffset();
  }

  update(dt: number): void {
    const { camera } = this;
    const { distance } = SHOTS[this.shot];
    const at = PLACES[this.map][this.shot];
    const still = this.calm.matches;
    if (!still) this.time += dt;
    const k = 1 - Math.exp(-dt * 4);
    this.mx += ((still ? 0 : this.px) - this.mx) * k;
    this.my += ((still ? 0 : this.py) - this.my) * k;

    (this.people.get(this.shot) ?? []).forEach(({ mark, view }, i) => {
      // Weapons held low, with a slow breath and the odd glance to the side.
      const t = this.time + i * 2.1;
      view.update(dt, {
        x: at[0] + mark.x, y: 0, z: at[1] + mark.z, yaw: Math.PI + mark.yaw + Math.sin(t * 0.4) * 0.05, pitch: -0.62 + Math.sin(t * 1.3) * 0.018,
        look: -0.04 + Math.sin(t * 0.5) * 0.05, duck: mark.duck ?? 0, grounded: true, weapon: mark.weapon, reloading: false,
      });
    });

    const w = window.innerWidth;
    const h = window.innerHeight;
    const wide = w >= 900 && w > h;
    camera.fov = 36;
    camera.position.set(at[0] + this.mx * 0.35, 1.5 - this.my * 0.12, at[1] + distance * (wide ? 1 : 1.25));
    camera.lookAt(at[0], 1.12, at[1]);
    // Slide the picture rather than turning the camera, so the squad stands upright in the free part of the screen.
    camera.setViewOffset(w, h, wide ? -w * 0.17 : 0, h * (wide ? 0.105 : 0.2), w, h);
    camera.updateMatrixWorld();
  }
}

import type { PerspectiveCamera, PointLight, Scene } from 'three/webgpu';
import type { MapDef } from '../../shared/map/schema';
import type { PhysicsWorld } from '../../shared/sim/physics';

/** Quality levels of the main renderer, and `fastest`: our own renderer, which runs without a graphics card. */
export type QualitySetting = 'auto' | 'fastest' | 'low' | 'medium' | 'high' | 'ultra';

export interface DisplayStats {
  draws: number;
  tris: number;
  /** One line about memory or detail for the F3 overlay. */
  note: string;
}

/** A renderer as the game sees it. The scene holds everything that moves; the level is drawn by the renderer's own means. */
export interface Display {
  readonly scene: Scene;
  readonly camera: PerspectiveCamera;
  /** One pooled light for muzzle flashes and explosions. */
  readonly flashLight: PointLight;
  readonly backend: string;
  setQuality(q: QualitySetting): void;
  /** Told how long each frame took, to trade detail for speed. */
  adapt(frameMs: number): void;
  render(): void;
  stats(): DisplayStats;
  loop(frame: () => void): void;
}

/** Everything drawn for one loaded map. */
export interface Scenery {
  dispose(): void;
  /** The light worked out for this map, for saving. Development only. */
  lightFile?(): Uint8Array<ArrayBuffer>;
}
/** A renderer together with its way of building maps. */
export interface World {
  readonly display: Display;
  build(id: string, map: MapDef, phys: PhysicsWorld, onProgress: (f: number) => void): Promise<Scenery>;
  /** Called once the menu is up: a chance to fetch finer detail. */
  settled(): void;
}

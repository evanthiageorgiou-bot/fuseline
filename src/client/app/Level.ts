import { type EventDispatcher, Group, InstancedMesh, Matrix4, Mesh, MeshBasicNodeMaterial, SphereGeometry, type DataTexture, type Texture } from 'three/webgpu';
import { MAPS, type MapId } from '../../shared/map/maps';
import type { MapDef } from '../../shared/map/schema';
import { PhysicsWorld } from '../../shared/sim/physics';
import type { AssetLoader } from '../assets/AssetLoader';
import { LightBaker } from '../render/LightBaker';
import { buildMapMesh } from '../render/MapMesh';
import type { MaterialLibrary } from '../render/MaterialLibrary';
import type { Stage } from '../render/Stage';

/** One loaded map: its collision world and everything drawn for it. */
export class Level {
  private constructor(readonly id: MapId, readonly map: MapDef, readonly phys: PhysicsWorld, private readonly root: Group, private readonly baker: LightBaker, private readonly own: () => void) {}

  /** Contents of this map's light file. Development only. */
  lightFile(): Uint8Array<ArrayBuffer> {
    return this.baker.light.write();
  }

  static async load(id: MapId, stage: Stage, sky: DataTexture, view: Texture | null, mats: MaterialLibrary, assets: AssetLoader, onProgress: (f: number) => void): Promise<Level> {
    const map = MAPS[id];
    const phys = new PhysicsWorld(map);
    const baker = new LightBaker(phys, map, await assets.light(id));
    const root = await buildMapMesh(map, mats, assets, baker, onProgress);
    // Glowing lamps. Their light is baked; these are just the visible source.
    const glow = new MeshBasicNodeMaterial({ fog: false });
    glow.color.setRGB(9, 5.6, 2.4);
    const bulbs = new InstancedMesh(new SphereGeometry(0.075, 12, 8), glow, map.lamps.length);
    map.lamps.forEach((l, i) => bulbs.setMatrixAt(i, new Matrix4().makeTranslation(l.pos.x, l.pos.y + 0.06, l.pos.z)));
    root.add(bulbs);
    const own = (): void => {
      bulbs.geometry.dispose();
      glow.dispose();
    };
    stage.scene.add(root);
    stage.setupLighting(map, sky, view);
    return new Level(id, map, phys, root, baker, own);
  }

  /** Frees what belongs to this map alone. Materials and prop models are shared with the next one. */
  dispose(): void {
    this.root.removeFromParent();
    this.root.traverse((o) => {
      if (o instanceof InstancedMesh) o.dispose();
      else if (o instanceof Mesh) {
        o.geometry.dispose();
        // The renderer keeps a record per mesh for as long as its material lives, and these materials outlive the map.
        (o as unknown as EventDispatcher<{ dispose: object }>).dispatchEvent({ type: 'dispose' });
      }
    });
    this.own();
    this.phys.dispose();
  }
}

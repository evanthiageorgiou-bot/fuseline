import { type EventDispatcher, InstancedMesh, Matrix4, Mesh, MeshBasicNodeMaterial, SphereGeometry, type DataTexture, type Texture } from 'three/webgpu';
import type { MapDef } from '../../shared/map/schema';
import type { PhysicsWorld } from '../../shared/sim/physics';
import type { AssetLoader } from '../assets/AssetLoader';
import type { QualitySetting, Scenery, World } from './Display';
import { LightBaker } from './LightBaker';
import { buildMapMesh } from './MapMesh';
import { MaterialLibrary } from './MaterialLibrary';
import { createSky } from './Sky';
import { Stage } from './Stage';

/** The main renderer: physically based materials on the graphics card. */
export class FullWorld implements World {
  private constructor(readonly display: Stage, readonly assets: AssetLoader, readonly mats: MaterialLibrary, readonly sky: DataTexture, private readonly view: Texture | null, private readonly quality: QualitySetting) {}

  static async create(canvas: HTMLCanvasElement, quality: QualitySetting, forceWebGL: boolean, assets: AssetLoader, sun: MapDef['sunDir'], onProgress: (f: number) => void): Promise<FullWorld> {
    const mats = new MaterialLibrary();
    const stage = await Stage.create(canvas, quality, forceWebGL);
    const [hdr, view] = await Promise.all([assets.environment(), assets.skyView(), mats.load(assets, onProgress)]);
    return new FullWorld(stage, assets, mats, hdr ?? createSky(sun), view, quality);
  }

  async build(id: string, map: MapDef, phys: PhysicsWorld, onProgress: (f: number) => void): Promise<Scenery> {
    const stage = this.display;
    const baker = new LightBaker(phys, map, await this.assets.light(id));
    const root = await buildMapMesh(map, this.mats, this.assets, baker, onProgress);
    // Glowing lamps. Their light is baked; these are just the visible source.
    const glow = new MeshBasicNodeMaterial({ fog: false });
    glow.color.setRGB(9, 5.6, 2.4);
    const bulbs = new InstancedMesh(new SphereGeometry(0.075, 12, 8), glow, map.lamps.length);
    map.lamps.forEach((l, i) => bulbs.setMatrixAt(i, new Matrix4().makeTranslation(l.pos.x, l.pos.y + 0.06, l.pos.z)));
    root.add(bulbs);
    stage.scene.add(root);
    stage.setupLighting(map, this.sky, this.view);
    return {
      lightFile: () => baker.light.write(),
      // Frees what belongs to this map alone. Materials and prop models are shared with the next one.
      dispose: () => {
        root.removeFromParent();
        root.traverse((o) => {
          if (o instanceof InstancedMesh) o.dispose();
          else if (o instanceof Mesh) {
            o.geometry.dispose();
            // The renderer keeps a record per mesh for as long as its material lives, and these materials outlive the map.
            (o as unknown as EventDispatcher<{ dispose: object }>).dispatchEvent({ type: 'dispose' });
          }
        });
        bulbs.geometry.dispose();
        glow.dispose();
      },
    };
  }

  settled(): void {
    if (this.quality !== 'low') void this.mats.stream(this.assets);
  }
}

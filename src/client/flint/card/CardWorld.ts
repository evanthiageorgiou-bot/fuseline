import { InstancedMesh, Matrix4, Mesh, MeshBasicNodeMaterial, SphereGeometry, type DataTexture, type Texture } from 'three/webgpu';
import type { MapDef } from '../../../shared/map/schema';
import type { PhysicsWorld } from '../../../shared/sim/physics';
import type { AssetLoader } from '../../assets/AssetLoader';
import type { QualitySetting, Scenery, World } from '../../render/Display';
import { LightBaker } from '../../render/LightBaker';
import { buildMapMesh } from '../../render/MapMesh';
import { MaterialLibrary } from '../../render/MaterialLibrary';
import { createSky } from '../../render/Sky';
import { fetched, readThin } from '../FlintMap';
import { CardDisplay } from './CardDisplay';
import { packLevel } from './level';

/** Our own renderer on a graphics card, with everything it needs to build a map. */
export class CardWorld implements World {
  private constructor(readonly display: CardDisplay, private readonly assets: AssetLoader, private readonly mats: MaterialLibrary, private readonly quality: QualitySetting) {}

  static async create(canvas: HTMLCanvasElement, quality: QualitySetting, assets: AssetLoader, sun: MapDef['sunDir'], onProgress: (f: number) => void): Promise<CardWorld> {
    const thin = await fetched('models.bin');
    const display = new CardDisplay(canvas, quality, thin ? readThin(thin) : new Map());
    const mats = new MaterialLibrary();
    const [hdr, view]: [DataTexture | null, Texture | null, void] = await Promise.all([assets.environment(), assets.skyView(), mats.load(assets, onProgress)]);
    display.setSky(hdr ?? createSky(sun), view);
    return new CardWorld(display, assets, mats, quality);
  }

  async build(id: string, map: MapDef, phys: PhysicsWorld, onProgress: (f: number) => void): Promise<Scenery> {
    const baker = new LightBaker(phys, map, await this.assets.light(id));
    const root = await buildMapMesh(map, this.mats, this.assets, baker, onProgress);
    const meshes = root.children.filter((o): o is Mesh => o instanceof Mesh && o.name !== 'occluder');
    const drop = this.display.enter(map, packLevel(meshes), new Set(meshes.flatMap((m, i) => (m.castShadow ? [i] : []))));
    root.traverse((o) => o instanceof Mesh && o.geometry.dispose());
    // Glowing lamps. Their light is baked; these are just the visible source.
    const glow = new MeshBasicNodeMaterial({ fog: false });
    glow.color.setRGB(9, 5.6, 2.4);
    const bulbs = new InstancedMesh(new SphereGeometry(0.075, 12, 8), glow, map.lamps.length);
    map.lamps.forEach((l, i) => bulbs.setMatrixAt(i, new Matrix4().makeTranslation(l.pos.x, l.pos.y + 0.06, l.pos.z)));
    this.display.scene.add(bulbs);
    return {
      dispose: () => {
        drop();
        bulbs.removeFromParent();
        bulbs.geometry.dispose();
        glow.dispose();
      },
    };
  }

  settled(): void {
    if (this.quality !== 'low') void this.mats.stream(this.assets);
  }
}

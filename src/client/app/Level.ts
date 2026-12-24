import { MAPS, type MapId } from '../../shared/map/maps';
import type { MapDef } from '../../shared/map/schema';
import { PhysicsWorld } from '../../shared/sim/physics';
import type { Scenery, World } from '../render/Display';

/** One loaded map: its collision world and everything drawn for it. */
export class Level {
  private constructor(readonly id: MapId, readonly map: MapDef, readonly phys: PhysicsWorld, readonly scenery: Scenery) {}

  static async load(id: MapId, world: World, onProgress: (f: number) => void): Promise<Level> {
    const map = MAPS[id];
    const phys = new PhysicsWorld(map);
    return new Level(id, map, phys, await world.build(id, map, phys, onProgress));
  }

  dispose(): void {
    this.scenery.dispose();
    this.phys.dispose();
  }
}

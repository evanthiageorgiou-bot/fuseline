import { secs } from '../../shared/constants';
import { dist2d, type Vec3 } from '../../shared/math';
import type { MapDef } from '../../shared/map/schema';

/** How long a sighting counts toward a site being under attack. */
const FRESH = secs(9);

/** What the defending bots have told each other about where the attack is going. Holds only what one of them saw or felt. */
export class Intel {
  private readonly seen = new Map<number, { site: 'A' | 'B'; tick: number }>();
  private readonly centre: Record<'A' | 'B', Vec3>;

  constructor(map: MapDef) {
    const mid = ({ min, max }: { min: Vec3; max: Vec3 }): Vec3 => ({ x: (min.x + max.x) / 2, y: 0, z: (min.z + max.z) / 2 });
    this.centre = { A: mid(map.sites.A), B: mid(map.sites.B) };
  }
  clear(): void {
    this.seen.clear();
  }
  /** An attacker was seen at `pos`. In the middle of the map it could be going either way, so that says nothing. */
  report(enemy: number, pos: Vec3, tick: number): void {
    const [a, b] = [dist2d(pos, this.centre.A), dist2d(pos, this.centre.B)];
    if (a < b * 0.7) this.seen.set(enemy, { site: 'A', tick });
    else if (b < a * 0.7) this.seen.set(enemy, { site: 'B', tick });
  }
  /** Attackers recently seen near a site. */
  count(site: 'A' | 'B', tick: number): number {
    let n = 0;
    for (const s of this.seen.values()) if (s.site === site && tick - s.tick < FRESH) n++;
    return n;
  }
}

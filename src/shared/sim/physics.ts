import RAPIER from '@dimforge/rapier3d-compat';
import { MOVE } from '../config/movement';
import { SURFACES, type SurfaceId } from '../config/surfaces';
import { DEG, type Vec3 } from '../math';
import { floorSurfaceAt, type Block, type MapDef } from '../map/schema';

const GROUP_STATIC = 0x0001;
const GROUP_PROJECTILE = 0x0002;
const GROUP_MOVER = 0x0004;
const groups = (member: number, filter: number): number => ((member << 16) | filter) >>> 0;
const QUERY = groups(0xffff, GROUP_STATIC);
const IDENTITY = { x: 0, y: 0, z: 0, w: 1 };
/** Skin the character controller keeps between the capsule and geometry. */
const SKIN = 0.015;

export interface RayHit {
  t: number;
  point: Vec3;
  normal: Vec3;
  surface: SurfaceId;
  /** Collider handle, needed to measure thickness. */
  handle: number;
}
export interface MoveResult {
  dx: number;
  dy: number;
  dz: number;
  grounded: boolean;
  /** Normals of everything touched, used to clip velocity. */
  normals: Vec3[];
}

let ready: Promise<void> | null = null;
/** Loads the WASM module once. */
export const initPhysics = (): Promise<void> => (ready ??= RAPIER.init().then(() => undefined));

const yawQuat = (yaw: number) => ({ x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) });

const colliderFor = (b: Block): RAPIER.ColliderDesc => {
  const hx = b.size.x / 2;
  const hy = b.size.y / 2;
  const hz = b.size.z / 2;
  switch (b.shape) {
    case 'box':
      return RAPIER.ColliderDesc.cuboid(hx, hy, hz);
    case 'cylinder':
      return RAPIER.ColliderDesc.cylinder(hy, hx);
    case 'cone':
      return RAPIER.ColliderDesc.cone(hy, hx);
    case 'ramp': {
      const pts = new Float32Array([-hx, -hy, -hz, hx, -hy, -hz, -hx, -hy, hz, hx, -hy, hz, -hx, hy, hz, hx, hy, hz]);
      const hull = RAPIER.ColliderDesc.convexHull(pts);
      if (!hull) throw new Error(`Degenerate ramp ${b.id}`);
      return hull;
    }
  }
};

/** Static level collision plus the queries gameplay needs. Identical on client, server and worker. */
export class PhysicsWorld {
  readonly world: RAPIER.World;
  private readonly surfaceOf = new Map<number, SurfaceId>();
  private readonly mover: RAPIER.Collider;
  private readonly kcc: RAPIER.KinematicCharacterController;
  private readonly groundHandle: number;
  private readonly ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });

  constructor(readonly map: MapDef) {
    this.world = new RAPIER.World({ x: 0, y: -MOVE.gravity * 0.6, z: 0 });
    this.world.timestep = 1 / 64;
    let ground = -1;
    for (const b of map.blocks) {
      if (!b.solid) continue;
      const desc = colliderFor(b)
        .setTranslation(b.pos.x, b.pos.y, b.pos.z)
        .setRotation(yawQuat(b.yaw))
        .setCollisionGroups(groups(GROUP_STATIC, 0xffff))
        .setFriction(0.6)
        .setRestitution(0.3);
      const c = this.world.createCollider(desc);
      this.surfaceOf.set(c.handle, b.surface);
      if (b.id === 'ground') ground = c.handle;
    }
    this.groundHandle = ground;
    this.mover = this.world.createCollider(
      RAPIER.ColliderDesc.capsule(MOVE.standHeight / 2 - MOVE.radius, MOVE.radius).setCollisionGroups(groups(GROUP_MOVER, GROUP_STATIC)),
    );
    this.mover.setTranslation({ x: 0, y: -100, z: 0 });
    this.kcc = this.world.createCharacterController(SKIN);
    this.kcc.setMaxSlopeClimbAngle(MOVE.maxSlopeDeg * DEG);
    this.kcc.setMinSlopeSlideAngle(MOVE.maxSlopeDeg * DEG);
    this.kcc.setSlideEnabled(true);
    // One step builds the broad-phase tree the scene queries use.
    this.world.step();
  }

  /** Sweeps a player capsule. `feet` is the bottom of the player. */
  movePlayer(feet: Vec3, height: number, delta: Vec3, snap: boolean): MoveResult {
    this.mover.setHalfHeight(height / 2 - MOVE.radius);
    this.mover.setTranslation({ x: feet.x, y: feet.y + height / 2, z: feet.z });
    if (snap) this.kcc.enableSnapToGround(MOVE.snapDistance);
    else this.kcc.disableSnapToGround();
    this.kcc.computeColliderMovement(this.mover, delta, undefined, groups(GROUP_MOVER, GROUP_STATIC));
    const m = this.kcc.computedMovement();
    const normals: Vec3[] = [];
    for (let i = 0; i < this.kcc.numComputedCollisions(); i++) {
      const c = this.kcc.computedCollision(i);
      if (c) normals.push({ x: c.normal1.x, y: c.normal1.y, z: c.normal1.z });
    }
    return { dx: m.x, dy: m.y, dz: m.z, grounded: this.kcc.computedGrounded(), normals };
  }

  /** True when a player of this height fits at this position. */
  playerFits(feet: Vec3, height: number, radius: number = MOVE.radius): boolean {
    const shape = new RAPIER.Capsule(Math.max(0.01, height / 2 - radius), radius);
    const at = { x: feet.x, y: feet.y + height / 2 + 0.02, z: feet.z };
    return this.world.intersectionWithShape(at, IDENTITY, shape, undefined, QUERY) === null;
  }

  raycast(o: Vec3, d: Vec3, maxT: number): RayHit | null {
    this.ray.origin = o;
    this.ray.dir = d;
    const hit = this.world.castRayAndGetNormal(this.ray, maxT, true, undefined, QUERY);
    if (!hit) return null;
    const t = hit.timeOfImpact;
    const point = { x: o.x + d.x * t, y: o.y + d.y * t, z: o.z + d.z * t };
    const handle = hit.collider.handle;
    const surface = handle === this.groundHandle ? floorSurfaceAt(this.map, point.x, point.z) : (this.surfaceOf.get(handle) ?? 'concrete');
    return { t, point, normal: { x: hit.normal.x, y: hit.normal.y, z: hit.normal.z }, surface, handle };
  }

  /** Cheap occlusion test. */
  blocked(o: Vec3, d: Vec3, maxT: number): boolean {
    this.ray.origin = o;
    this.ray.dir = d;
    return this.world.castRay(this.ray, maxT, true, undefined, QUERY) !== null;
  }

  lineOfSight(a: Vec3, b: Vec3): boolean {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dz = b.z - a.z;
    const l = Math.hypot(dx, dy, dz);
    if (l < 1e-4) return true;
    return !this.blocked(a, { x: dx / l, y: dy / l, z: dz / l }, l - 0.01);
  }

  /** Metres of material between an entry point and the far side of that same collider; Infinity if unbounded within maxDepth. */
  thickness(hit: RayHit, d: Vec3, maxDepth: number): number {
    if (!Number.isFinite(SURFACES[hit.surface].resistance)) return Infinity;
    const c = this.world.getCollider(hit.handle);
    const o = { x: hit.point.x + d.x * maxDepth, y: hit.point.y + d.y * maxDepth, z: hit.point.z + d.z * maxDepth };
    if (c.containsPoint(o)) return Infinity;
    this.ray.origin = o;
    this.ray.dir = { x: -d.x, y: -d.y, z: -d.z };
    const back = c.castRay(this.ray, maxDepth, true);
    return back < 0 ? 0 : Math.max(0, maxDepth - back);
  }

  /** Spawns a bouncing projectile as a real rigid body. Server side only; clients interpolate. */
  spawnProjectile(pos: Vec3, vel: Vec3): RAPIER.RigidBody {
    const body = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setTranslation(pos.x, pos.y, pos.z).setLinvel(vel.x, vel.y, vel.z)
        .setCcdEnabled(true).setLinearDamping(0.12).setAngularDamping(1.5),
    );
    this.world.createCollider(
      RAPIER.ColliderDesc.ball(0.06).setRestitution(0.45).setFriction(0.7).setDensity(800)
        .setCollisionGroups(groups(GROUP_PROJECTILE, GROUP_STATIC)),
      body,
    );
    return body;
  }
  removeBody(b: RAPIER.RigidBody): void {
    this.world.removeRigidBody(b);
  }
  /** Frees the WebAssembly memory, which the garbage collector cannot see. */
  dispose(): void {
    this.world.free();
  }
  /** Advances rigid bodies. The level itself never moves. */
  step(): void {
    this.world.step();
  }
}

import { CylinderGeometry, Euler, InstancedMesh, Matrix4, MeshStandardNodeMaterial, Quaternion, Vector3, type Scene } from 'three/webgpu';
import type { Vec3 } from '../../shared/math';
import type { PhysicsWorld } from '../../shared/sim/physics';

interface Shell {
  pos: Vec3;
  vel: Vec3;
  rot: Euler;
  spin: Vec3;
  life: number;
  floor: number;
  scale: number;
}
const CAP = 64;

/** Ejected brass. Purely cosmetic, so each casing raycasts for its floor once instead of using a rigid body. */
export class Shells {
  private readonly mesh: InstancedMesh;
  private list: Shell[] = [];
  private readonly m = new Matrix4();
  onBounce: (pos: Vec3) => void = () => {};

  constructor(scene: Scene, private readonly phys: PhysicsWorld) {
    this.mesh = new InstancedMesh(new CylinderGeometry(0.0055, 0.006, 0.04, 8), new MeshStandardNodeMaterial({ color: 0xc89a45, metalness: 1, roughness: 0.32 }), CAP);
    this.mesh.frustumCulled = false;
    this.mesh.count = 0;
    this.mesh.visible = false;
    scene.add(this.mesh);
  }

  eject(pos: Vec3, vel: Vec3, scale: number): void {
    if (this.list.length >= CAP) this.list.shift();
    const hit = this.phys.raycast(pos, { x: 0, y: -1, z: 0 }, 6);
    const r = (): number => (Math.random() - 0.5) * 30;
    this.list.push({ pos: { ...pos }, vel: { ...vel }, rot: new Euler(Math.PI / 2, 0, Math.random()), spin: { x: r(), y: r(), z: r() }, life: 0, floor: hit ? hit.point.y + 0.006 : -10, scale });
  }

  update(dt: number): void {
    this.list = this.list.filter((s) => (s.life += dt) < 6);
    this.list.forEach((s, i) => {
      s.vel.y -= 9.8 * dt;
      s.pos.x += s.vel.x * dt;
      s.pos.y += s.vel.y * dt;
      s.pos.z += s.vel.z * dt;
      if (s.pos.y < s.floor) {
        s.pos.y = s.floor;
        if (s.vel.y < -1) this.onBounce(s.pos);
        s.vel.y = s.vel.y < -0.8 ? -s.vel.y * 0.35 : 0;
        s.vel.x *= 0.5;
        s.vel.z *= 0.5;
        s.spin = { x: 0, y: s.spin.y * 0.4, z: 0 };
        s.rot.x = Math.PI / 2;
      }
      s.rot.x += s.spin.x * dt;
      s.rot.y += s.spin.y * dt;
      s.rot.z += s.spin.z * dt;
      // Casings leave the scaled-down viewmodel small and reach full size as they fall.
      const k = Math.min(1, s.scale + s.life * 3);
      this.m.compose(new Vector3(s.pos.x, s.pos.y, s.pos.z), new Quaternion().setFromEuler(s.rot), new Vector3(k, k, k));
      this.mesh.setMatrixAt(i, this.m);
    });
    this.mesh.count = this.list.length;
    this.mesh.visible = this.list.length > 0;
    this.mesh.instanceMatrix.needsUpdate = true;
  }
}

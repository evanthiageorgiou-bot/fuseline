import { Box3, BufferAttribute, BufferGeometry, Color, Matrix4, Mesh, MeshStandardNodeMaterial, Quaternion, Vector3, type Group, type Material } from 'three/webgpu';
import { attribute, diffuseColor } from 'three/tsl';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { v3, type Vec3 } from '../../shared/math';
import type { ModelAsset } from '../assets/AssetLoader';
import type { LightBaker } from './LightBaker';

const AXES: Vec3[] = [v3(1, 0, 0), v3(-1, 0, 0), v3(0, 1, 0), v3(0, -1, 0), v3(0, 0, 1), v3(0, 0, -1)];

/**
 * Static model instances merged into one mesh per material. Each instance gets baked light from six samples around it,
 * blended by normal: enough to sit in shade like the walls do, without baking every vertex.
 */
export class PropBatch {
  private readonly parts = new Map<Material, BufferGeometry[]>();
  constructor(private readonly baker: LightBaker) {}

  /** Stretches the model to `size`. Turns it a quarter if its long side disagrees; `repeat` tiles it along the long side instead of stretching. */
  fit(asset: ModelAsset, pos: Vec3, size: Vec3, yaw: number, repeat = false): void {
    const box = new Box3().setFromObject(asset.instantiate());
    box.max.y = box.min.y + (box.max.y - box.min.y) * (asset.slot.solidHeight ?? 1);
    const s = box.getSize(new Vector3());
    const turned = Math.abs(size.x - size.z) > 0.1 && Math.abs(s.x - s.z) > 0.1 && size.x > size.z !== s.x > s.z;
    const long = turned ? 'z' : 'x';
    const n = repeat ? Math.max(1, Math.round(size[long] / s.x)) : 1;
    const cell = { ...size, [long]: size[long] / n };
    const scale = turned ? new Vector3(cell.z / s.x, cell.y / s.y, cell.x / s.z) : new Vector3(cell.x / s.x, cell.y / s.y, cell.z / s.z);
    const world = new Matrix4().makeRotationY(yaw).setPosition(pos.x, pos.y, pos.z);
    for (let i = 0; i < n; i++) {
      const shift = (i - (n - 1) / 2) * cell[long];
      const m = world.clone()
        .multiply(new Matrix4().makeTranslation(long === 'x' ? shift : 0, 0, long === 'z' ? shift : 0))
        // Alternate copies face the other way, so repeats are harder to spot.
        .multiply(new Matrix4().makeRotationY((turned ? Math.PI / 2 : 0) + (repeat && i % 2 ? Math.PI : 0)))
        .multiply(new Matrix4().makeScale(scale.x, scale.y, scale.z))
        .multiply(new Matrix4().makeTranslation(box.getCenter(new Vector3()).negate()));
      this.add(asset, m, size);
    }
  }

  /** `extent` is the instance's full size, used to place the light samples just outside it. */
  add(asset: ModelAsset, matrix: Matrix4, extent: Vec3): void {
    const root = asset.instantiate();
    root.updateMatrixWorld(true);
    const centre = new Box3().setFromObject(root).getCenter(new Vector3()).applyMatrix4(matrix);
    const cube = new Float32Array(24);
    const have = AXES.map((a, i) => {
      const reach = Math.abs(a.x) * extent.x + Math.abs(a.y) * extent.y + Math.abs(a.z) * extent.z;
      return this.baker.sample(v3(centre.x + a.x * (reach / 2 + 0.06), centre.y + a.y * (reach / 2 + 0.06), centre.z + a.z * (reach / 2 + 0.06)), a, cube, i * 4);
    });
    // Sides pressed against something borrow the average of the open ones.
    const open = have.flatMap((ok, i) => (ok ? [i] : []));
    have.forEach((ok, i) => {
      if (!ok) for (let k = 0; k < 4; k++) cube[i * 4 + k] = open.length ? (open.reduce((t, j) => t + cube[j * 4 + k], 0) / open.length) * 0.5 : 0.2;
    });

    root.traverse((o) => {
      if (!(o instanceof Mesh)) return;
      const src = o.geometry as BufferGeometry;
      const g = new BufferGeometry();
      // Compressed files store integers; expand them so instances can be merged after transforming.
      for (const name of ['position', 'normal', 'uv'] as const) {
        const a = src.getAttribute(name);
        const out = new Float32Array(a.count * a.itemSize);
        for (let i = 0; i < a.count; i++) for (let k = 0; k < a.itemSize; k++) out[i * a.itemSize + k] = a.getComponent(i, k);
        g.setAttribute(name, new BufferAttribute(out, a.itemSize));
      }
      g.setIndex(src.index ? Array.from(src.index.array) : Array.from({ length: src.getAttribute('position').count }, (_, i) => i));
      g.applyMatrix4(matrix.clone().multiply(o.matrixWorld));
      const nrm = g.getAttribute('normal');
      const baked = new Float32Array(nrm.count * 4);
      for (let i = 0; i < nrm.count; i++) {
        const n = [nrm.getX(i), nrm.getY(i), nrm.getZ(i)];
        n.forEach((c, axis) => {
          const at = (axis * 2 + (c < 0 ? 1 : 0)) * 4;
          for (let k = 0; k < 4; k++) baked[i * 4 + k] += c * c * cube[at + k];
        });
      }
      g.setAttribute('bakedLight', new BufferAttribute(baked, 4));
      const mat = o.material as Material;
      this.parts.set(mat, [...(this.parts.get(mat) ?? []), g]);
    });
  }

  build(into: Group): void {
    for (const [mat, list] of this.parts) {
      const g = mergeGeometries(list);
      if (!g) continue;
      const mesh = new Mesh(g, bakedMaterial(mat as MeshStandardNodeMaterial));
      mesh.name = `props_${mat.name}`;
      mesh.castShadow = !/lamp/.test(mat.name);
      mesh.receiveShadow = true;
      into.add(mesh);
    }
  }
}

const bakedMaterial = (s: MeshStandardNodeMaterial): MeshStandardNodeMaterial => {
  const m = new MeshStandardNodeMaterial({
    color: s.color, map: s.map, normalMap: s.normalMap, roughnessMap: s.roughnessMap, metalnessMap: s.metalnessMap, roughness: s.roughness, metalness: s.metalness,
    side: s.side, transparent: s.transparent, opacity: s.opacity,
  });
  m.normalScale.copy(s.normalScale);
  const baked = attribute('bakedLight', 'vec4');
  m.aoNode = baked.w;
  m.emissiveNode = diffuseColor.rgb.mul(baked.xyz);
  // Lamp glass: opaque and faintly lit is cheaper than blending, and right for daytime.
  if (s.transparent) {
    m.transparent = false;
    m.opacity = 1;
    m.emissiveNode = null;
    m.emissive = new Color(0.5, 0.4, 0.26);
  }
  return m;
};

/** Places a wall-mounted model whose back is at z = 0 facing +Z. */
export const wallMatrix = (at: Vec3, facing: number): Matrix4 => new Matrix4().compose(new Vector3(at.x, at.y, at.z), new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), facing), new Vector3(1, 1, 1));

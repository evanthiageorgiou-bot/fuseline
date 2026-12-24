import { type Material, DataTexture, Group, LinearFilter, LinearMipmapLinearFilter, Mesh, MeshStandardNodeMaterial, Object3D, RepeatWrapping } from 'three/webgpu';
import { attribute, float, normalView, positionGeometry, positionViewDirection, texture, uniform, vec3 } from 'three/tsl';
import { WeaponId, WEAPONS } from '../../shared/config/weapons';
import type { AssetLoader, ModelAsset } from '../assets/AssetLoader';
import { fbm } from '../render/noise';
import { setPaint } from '../render/Paint';
import { FINISH as F, PartBuilder } from './PartBuilder';

/** Shared ambient-occlusion factor for everything attached to the camera. */
export const viewAmbient = uniform(1);

const grainTexture = (): DataTexture => {
  const N = 128;
  const d = new Uint8Array(N * N * 4);
  for (let i = 0; i < N * N; i++) d.fill(255 * (0.6 * fbm((i % N) / N, Math.floor(i / N) / N, 8, 4, 90) + 0.4 * Math.random()), i * 4, i * 4 + 4);
  const t = new DataTexture(d, N, N);
  t.wrapS = t.wrapT = RepeatWrapping;
  t.magFilter = LinearFilter;
  t.minFilter = LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.needsUpdate = true;
  return t;
};

const makeMaterial = (view: boolean): MeshStandardNodeMaterial => {
  const m = new MeshStandardNodeMaterial({ vertexColors: true });
  const pbr = attribute('pbr', 'vec2');
  const grain = view ? grainTexture() : null;
  // Fine surface breakup so flat-coloured parts do not look like plastic toys.
  m.roughnessNode = grain ? pbr.x.add(texture(grain, positionGeometry.zy.mul(9).add(positionGeometry.x.mul(5))).r.sub(0.5).mul(0.3)).clamp(0.08, 1) : pbr.x;
  m.metalnessNode = pbr.y;
  setPaint(m, view ? { noise: grain, needs: ['GRAIN', 'HELD'] } : { open: 0.85 });
  m.aoNode = view ? viewAmbient : float(0.85);
  return m;
};
export const viewMaterial = makeMaterial(true);
export const worldMaterial = makeMaterial(false);

/** Rebuilds imported materials so they also darken in tunnels with the rest of the viewmodel. */
const viewCopies = new Map<string, MeshStandardNodeMaterial>();
/** 'grip' dulls worn metal that would mirror the sky in blotches; 'slide' keeps its sheen and gains a thin edge light. */
export type ViewFinish = 'plain' | 'grip' | 'slide';
export const toViewMaterial = (src: Material, finish: ViewFinish = 'plain'): MeshStandardNodeMaterial => {
  const key = `${src.uuid}:${finish}`;
  let m = viewCopies.get(key);
  if (!m) {
    const s = src as MeshStandardNodeMaterial;
    m = new MeshStandardNodeMaterial({ color: s.color, map: s.map, normalMap: s.normalMap, roughnessMap: s.roughnessMap, metalnessMap: s.metalnessMap, roughness: s.roughness, metalness: s.metalness, side: s.side });
    m.normalScale.copy(s.normalScale);
    m.aoNode = viewAmbient;
    if (finish !== 'plain') {
      m.userData.tint = finish === 'grip' ? [0.62, 0.62, 0.62] : [0.8, 0.8, 0.8];
      const grip = finish === 'grip';
      if (s.map) m.colorNode = texture(s.map).rgb.mul(grip ? 0.62 : 0.8);
      if (s.roughnessMap) m.roughnessNode = texture(s.roughnessMap).g.mul(grip ? 0.35 : 0.5).add(grip ? 0.6 : 0.3).min(1);
      if (s.metalnessMap) m.metalnessNode = texture(s.metalnessMap).b.mul(grip ? 0.35 : 0.9);
      if (!grip) m.emissiveNode = vec3(0.5, 0.58, 0.68).mul(normalView.dot(positionViewDirection).clamp(0, 1).oneMinus().pow(3.5)).mul(0.42).mul(viewAmbient);
    }
    setPaint(m, { needs: finish === 'plain' ? ['HELD'] : ['HELD', finish.toUpperCase()] });
    viewCopies.set(key, m);
  }
  return m;
};

/** Moving pieces and attachment points. External GLBs provide the same names through the manifest. */
export interface WeaponModel {
  root: Group;
  magazine: Object3D | null;
  bolt: Object3D | null;
  muzzle: Object3D;
  eject: Object3D;
  /** Where each hand rests, in weapon space. */
  handR: [number, number, number];
  handL: [number, number, number] | null;
  /** Height of the sight line above the origin. */
  sight: number;
}

interface Blueprint {
  body: PartBuilder;
  mag?: PartBuilder;
  bolt?: PartBuilder;
  muzzle: [number, number, number];
  eject: [number, number, number];
  handR: [number, number, number];
  handL: [number, number, number] | null;
  sight: number;
}

/** Detail level for the blueprint currently being built. */
let detail: 'high' | 'low' = 'high';
const P = (): PartBuilder => new PartBuilder(detail);

const rail = (p: PartBuilder, y: number, from: number, to: number): void => {
  const n = Math.floor((from - to) / 0.0105);
  p.box(0.019, 0.005, from - to, [0, y, (from + to) / 2], F.dark, undefined, 0.001);
  for (let i = 0; i < n; i++) p.box(0.021, 0.0045, 0.0055, [0, y + 0.0045, from - 0.005 - i * 0.0105], F.dark, undefined, 0.0008);
};
/** Compact open reflex sight. */
const optic = (p: PartBuilder, y: number, z: number): void => {
  p.box(0.026, 0.012, 0.05, [0, y + 0.008, z], F.dark);
  p.box(0.004, 0.034, 0.012, [-0.0155, y + 0.03, z - 0.012], F.dark);
  p.box(0.004, 0.034, 0.012, [0.0155, y + 0.03, z - 0.012], F.dark);
  p.box(0.035, 0.004, 0.012, [0, y + 0.048, z - 0.012], F.dark);
  p.cyl(0.006, 0.006, [0.016, y + 0.01, z + 0.008], F.steel, [0, 0, Math.PI / 2]);
};

/** Original designs; origin at the top of the pistol grip, muzzle toward -Z. */
const BLUEPRINTS: Partial<Record<WeaponId, () => Blueprint>> = {
  [WeaponId.Rifle]: () => {
    const b = P();
    b.profile([[0.1, 0.012], [0.1, 0.055], [-0.02, 0.058], [-0.155, 0.055], [-0.155, 0.006], [-0.05, 0.002], [0.03, 0]], 0.036, [0, 0, 0], F.dark);
    b.profile([[0.095, 0.054], [0.085, 0.076], [-0.11, 0.078], [-0.115, 0.054]], 0.033, [0, 0, 0], F.steel, 0.004);
    for (let i = 0; i < 6; i++) b.box(0.0345, 0.013, 0.004, [0, 0.066, 0.05 - i * 0.024], F.dark, undefined, 0.001);
    rail(b, 0.079, 0.06, -0.1);
    optic(b, 0.083, -0.03);
    b.box(0.003, 0.02, 0.062, [0.0185, 0.044, -0.03], F.polymer);
    b.box(0.004, 0.008, 0.05, [0.0195, 0.022, 0.04], F.steel, [0.25, 0, 0]);
    b.cyl(0.004, 0.04, [0, 0.018, -0.02], F.steel, [0, 0, Math.PI / 2]);
    // Grip, trigger and guard.
    b.profile([[0.02, 0.006], [0.062, 0.004], [0.088, -0.095], [0.05, -0.102], [0.026, -0.04]], 0.029, [0, 0, 0], F.polymer, 0.006);
    for (let i = 0; i < 5; i++) b.box(0.0305, 0.003, 0.03, [0, -0.028 - i * 0.013, 0.05 + i * 0.0035], F.dark, [0.25, 0, 0], 0.001);
    b.box(0.007, 0.024, 0.006, [0, -0.012, 0.0], F.steel, [-0.25, 0, 0]);
    b.box(0.01, 0.003, 0.058, [0, -0.034, 0.0], F.dark, undefined, 0.001);
    b.box(0.01, 0.034, 0.004, [0, -0.017, -0.03], F.dark, [0.15, 0, 0], 0.001);
    // Handguard.
    b.profile([[-0.155, 0.056], [-0.16, 0.008], [-0.345, 0.012], [-0.35, 0.05]], 0.043, [0, 0, 0], F.wood, 0.008);
    b.profile([[-0.16, 0.078], [-0.16, 0.056], [-0.345, 0.054], [-0.34, 0.076]], 0.036, [0, 0, 0], F.wood, 0.008);
    for (const s of [-1, 1]) for (let i = 0; i < 4; i++) b.box(0.003, 0.008, 0.026, [s * 0.0215, 0.032, -0.19 - i * 0.04], F.polymer, undefined, 0.001);
    b.box(0.046, 0.072, 0.009, [0, 0.043, -0.352], F.dark);
    // Barrel, gas block, front sight, brake.
    b.tube(0.0088, 0.3, [0, 0.036, -0.48], F.steel);
    b.tube(0.0075, 0.09, [0, 0.063, -0.39], F.dark);
    b.box(0.02, 0.04, 0.026, [0, 0.05, -0.435], F.dark);
    b.box(0.018, 0.022, 0.022, [0, 0.042, -0.575], F.dark);
    b.profile([[-0.565, 0.05], [-0.585, 0.05], [-0.579, 0.09], [-0.571, 0.09]], 0.004, [0, 0, 0], F.steel, 0.0005);
    b.ring(0.0105, 0.0018, [0, 0.0935, -0.575], F.dark);
    b.tube(0.0125, 0.055, [0, 0.036, -0.645], F.dark);
    for (let i = 0; i < 3; i++) b.box(0.028, 0.006, 0.006, [0, 0.036, -0.632 - i * 0.013], F.polymer, undefined, 0.001);
    b.tube(0.0025, 0.2, [0, 0.014, -0.47], F.steel);
    // Stock.
    b.profile([[0.1, 0.05], [0.1, 0.014], [0.19, -0.004], [0.325, -0.052], [0.335, 0.05], [0.2, 0.05]], 0.032, [0, 0, 0], F.wood, 0.008);
    b.box(0.036, 0.105, 0.012, [0, -0.001, 0.338], F.polymer, undefined, 0.004);
    b.ring(0.012, 0.002, [0, -0.028, 0.23], F.steel, [0, Math.PI / 2, 0]);

    const m = P();
    // Curved 30-round magazine built from short overlapping segments.
    for (let i = 0; i < 8; i++) {
      const t = i / 7;
      m.box(0.0245, 0.028, 0.062 - t * 0.004, [0, -0.012 - t * 0.148, -0.082 - t * t * 0.05], F.dark, [t * 0.55, 0, 0], 0.004);
      if (i > 0 && i < 7) m.box(0.0262, 0.004, 0.05, [0, -0.012 - t * 0.148, -0.082 - t * t * 0.05], F.steel, [t * 0.55, 0, 0], 0.001);
    }
    m.box(0.027, 0.008, 0.062, [0, -0.17, -0.135], F.polymer, [0.55, 0, 0]);
    const bolt = P().box(0.012, 0.014, 0.07, [0.013, 0.058, -0.045], F.steel).cyl(0.0045, 0.034, [0.032, 0.056, -0.075], F.steel, [0, 0, Math.PI / 2 - 0.2]);
    return { body: b, mag: m, bolt, muzzle: [0, 0.036, -0.68], eject: [0.024, 0.06, -0.04], handR: [0, -0.04, 0.045], handL: [0, 0.006, -0.25], sight: 0.113 };
  },

  [WeaponId.Smg]: () => {
    const b = P();
    b.profile([[0.105, 0.01], [0.105, 0.062], [-0.2, 0.062], [-0.2, 0.016], [-0.1, 0.008], [-0.03, 0.002]], 0.04, [0, 0, 0], F.polymer, 0.005);
    b.box(0.034, 0.012, 0.29, [0, 0.066, -0.045], F.dark);
    rail(b, 0.073, 0.08, -0.17);
    optic(b, 0.077, -0.02);
    b.box(0.003, 0.018, 0.05, [0.0205, 0.047, -0.015], F.steel);
    for (let i = 0; i < 7; i++) b.box(0.0425, 0.012, 0.006, [0, 0.045, -0.105 - i * 0.013], F.dark, undefined, 0.001);
    b.profile([[0.012, 0.006], [0.056, 0.004], [0.074, -0.09], [0.036, -0.094], [0.018, -0.035]], 0.03, [0, 0, 0], F.polymer, 0.007);
    b.box(0.007, 0.022, 0.006, [0, -0.012, -0.006], F.steel, [-0.25, 0, 0]);
    b.box(0.01, 0.003, 0.05, [0, -0.032, -0.008], F.polymer, undefined, 0.001);
    b.box(0.032, 0.05, 0.044, [0, -0.012, -0.066], F.polymer, undefined, 0.005);
    // Angled foregrip.
    b.profile([[-0.13, 0.012], [-0.19, 0.012], [-0.182, -0.036], [-0.158, -0.038]], 0.026, [0, 0, 0], F.polymer, 0.006);
    b.tube(0.0165, 0.13, [0, 0.036, -0.265], F.dark);
    for (let i = 0; i < 5; i++) b.ring(0.0165, 0.0016, [0, 0.036, -0.225 - i * 0.02], F.steel);
    b.tube(0.0085, 0.02, [0, 0.036, -0.34], F.steel);
    // Folding wire stock.
    for (const s of [-1, 1]) b.tube(0.0042, 0.18, [s * 0.014, 0.048, 0.195], F.steel);
    b.box(0.034, 0.095, 0.012, [0, 0.016, 0.288], F.polymer, undefined, 0.005);
    const m = P();
    for (let i = 0; i < 6; i++) m.box(0.022, 0.034, 0.034, [0, -0.028 - i * 0.026, -0.067 - i * 0.0015], F.dark, [0.05, 0, 0], 0.004);
    m.box(0.026, 0.008, 0.04, [0, -0.176, -0.076], F.polymer);
    const bolt = P().box(0.011, 0.012, 0.045, [0.016, 0.05, -0.02], F.steel).cyl(0.0045, 0.026, [-0.03, 0.055, -0.13], F.steel, [0, 0, Math.PI / 2]);
    return { body: b, mag: m, bolt, muzzle: [0, 0.036, -0.355], eject: [0.024, 0.05, -0.015], handR: [0, -0.036, 0.036], handL: [0, -0.012, -0.17], sight: 0.107 };
  },

  [WeaponId.Pistol]: () => {
    const b = P();
    b.profile([[0.055, 0.004], [0.05, 0.02], [-0.125, 0.02], [-0.125, 0.002], [-0.04, -0.002]], 0.027, [0, 0, 0], F.polymer, 0.003);
    b.profile([[0.006, 0.004], [0.052, 0.006], [0.076, -0.094], [0.032, -0.1], [0.016, -0.03]], 0.029, [0, 0, 0], F.polymer, 0.006);
    for (let i = 0; i < 6; i++) b.box(0.0305, 0.0025, 0.028, [0, -0.026 - i * 0.011, 0.042 + i * 0.003], F.dark, [0.22, 0, 0], 0.0008);
    b.box(0.006, 0.021, 0.006, [0, -0.012, -0.008], F.steel, [-0.25, 0, 0]);
    b.box(0.01, 0.003, 0.048, [0, -0.029, -0.012], F.polymer, undefined, 0.001);
    b.box(0.01, 0.028, 0.004, [0, -0.014, -0.036], F.polymer, undefined, 0.001);
    b.tube(0.0068, 0.02, [0, 0.035, -0.137], F.steel);
    b.box(0.018, 0.008, 0.03, [0, -0.002, -0.095], F.dark);
    const m = P().box(0.022, 0.1, 0.03, [0, -0.048, 0.042], F.dark, [0.22, 0, 0]).box(0.029, 0.008, 0.046, [0, -0.1, 0.055], F.polymer, [0.22, 0, 0], 0.003);
    // The whole slide reciprocates.
    const s = P().box(0.0265, 0.028, 0.188, [0, 0.036, -0.038], F.steel, undefined, 0.004).box(0.003, 0.014, 0.034, [0.0125, 0.041, -0.03], F.dark);
    for (let i = 0; i < 6; i++) s.box(0.0275, 0.02, 0.0025, [0, 0.036, 0.046 - i * 0.0055], F.dark, undefined, 0.0005);
    s.box(0.004, 0.006, 0.006, [0, 0.053, -0.124], F.grey).box(0.006, 0.007, 0.006, [-0.007, 0.0535, 0.046], F.dark).box(0.006, 0.007, 0.006, [0.007, 0.0535, 0.046], F.dark);
    return { body: b, mag: m, bolt: s, muzzle: [0, 0.035, -0.15], eject: [0.018, 0.045, -0.03], handR: [0, -0.034, 0.034], handL: [-0.003, -0.046, 0.026], sight: 0.057 };
  },

  [WeaponId.Knife]: () => {
    const b = P();
    b.capsule(0.0135, 0.085, [0, 0, 0.02], F.polymer, [Math.PI / 2, 0, 0], [0.85, 1, 1.15]);
    for (let i = 0; i < 5; i++) b.ring(0.0132, 0.0016, [0, 0, -0.012 + i * 0.017], F.dark);
    b.box(0.012, 0.046, 0.008, [0, 0, -0.037], F.steel, undefined, 0.003);
    b.profile([[-0.04, -0.013], [-0.17, -0.013], [-0.205, 0.003], [-0.185, 0.015], [-0.04, 0.015]], 0.0045, [0, 0, 0], F.blade, 0.0014);
    b.box(0.0052, 0.004, 0.09, [0, 0.006, -0.095], F.steel, undefined, 0.001);
    return { body: b, muzzle: [0, 0, -0.2], eject: [0, 0, 0], handR: [0, 0, 0.02], handL: null, sight: 0 };
  },
};

const canister = (body: typeof F.olive, band: typeof F.olive, round: boolean): Blueprint => {
  const b = P();
  if (round) b.ball(0.034, [0, 0, 0], body, [1, 1.12, 1]);
  else b.cyl(0.028, 0.095, [0, 0, 0], body);
  b.cyl(round ? 0.0346 : 0.0288, 0.012, [0, round ? 0 : 0.02, 0], band);
  b.cyl(0.013, 0.024, [0, round ? 0.046 : 0.058, 0], F.steel);
  b.box(0.012, 0.06, 0.004, [0.024, round ? 0.03 : 0.04, 0], F.steel, [0, 0, 0.35]);
  b.ring(0.012, 0.0015, [-0.02, round ? 0.05 : 0.062, 0], F.steel);
  return { body: b, muzzle: [0, 0, 0], eject: [0, 0, 0], handR: [0, -0.01, 0.01], handL: null, sight: 0 };
};
BLUEPRINTS[WeaponId.HE] = () => canister(F.olive, F.brass, true);
BLUEPRINTS[WeaponId.Flash] = () => canister(F.grey, F.dark, false);
BLUEPRINTS[WeaponId.Smoke] = () => canister(F.dark, F.olive, false);
BLUEPRINTS[WeaponId.Bomb] = () => {
  const b = P();
  b.box(0.24, 0.07, 0.15, [0, 0, 0], F.olive, undefined, 0.008);
  for (const x of [-0.07, 0, 0.07]) b.cyl(0.026, 0.2, [x, 0.045, 0], F.tan, [Math.PI / 2, 0, 0]);
  b.box(0.11, 0.022, 0.08, [0.03, 0.078, 0.01], F.polymer, undefined, 0.004);
  b.box(0.06, 0.004, 0.024, [0.03, 0.09, -0.012], F.red);
  for (let i = 0; i < 6; i++) b.box(0.012, 0.005, 0.01, [0.01 + (i % 3) * 0.02, 0.09, 0.012 + Math.floor(i / 3) * 0.015], F.grey, undefined, 0.001);
  return { body: b, muzzle: [0, 0, 0], eject: [0, 0, 0], handR: [0.13, 0, 0.04], handL: [-0.13, 0, 0.04], sight: 0 };
};

const cache = new Map<string, Blueprint & { geo: { body: ReturnType<PartBuilder['build']>; mag?: ReturnType<PartBuilder['build']>; bolt?: ReturnType<PartBuilder['build']> } }>();

const external = new Map<WeaponId, ModelAsset>();
/** Fetches the third-person weapon models once, before the first match. */
export const loadWorldWeapons = async (assets: AssetLoader): Promise<void> => {
  await Promise.all(
    [WeaponId.Knife, WeaponId.Pistol, WeaponId.Smg, WeaponId.Rifle, WeaponId.HE, WeaponId.Flash, WeaponId.Smoke, WeaponId.Bomb].map(async (id) => {
      const a = await assets.model(assets.manifest.weapons?.[WEAPONS[id].key]?.world);
      if (a) external.set(id, a);
    }),
  );
};
const externalWorldModel = (asset: ModelAsset, base: WeaponModel): WeaponModel => {
  const root = asset.instantiate();
  const { nodes, grip } = asset.slot;
  let muzzle = nodes?.muzzle ? root.getObjectByName(nodes.muzzle) : undefined;
  if (!muzzle) root.add((muzzle = base.muzzle));
  root.add(base.eject);
  return { root, magazine: null, bolt: null, muzzle, eject: base.eject, handR: grip?.right ?? base.handR, handL: grip?.left ?? base.handL, sight: base.sight };
};

/** Weapon mesh from the manifest when there is one, else the built-in fallback. */
export const createWeaponModel = (id: WeaponId, view: boolean): WeaponModel => {
  const base = builtInModel(id, view);
  const asset = view ? undefined : external.get(id);
  return asset ? externalWorldModel(asset, base) : base;
};

/** Fallback weapon mesh: up to three draw calls in the hand, one body geometry shared by every instance. */
const builtInModel = (id: WeaponId, view: boolean): WeaponModel => {
  const key = `${id}${view ? 'v' : 'w'}`;
  let bp = cache.get(key);
  if (!bp) {
    detail = view ? 'high' : 'low';
    const made = (BLUEPRINTS[id] ?? BLUEPRINTS[WeaponId.Knife] ?? ((): Blueprint => canister(F.grey, F.dark, false)))();
    bp = { ...made, geo: { body: made.body.build(), mag: made.mag?.build(), bolt: made.bolt?.build() } };
    cache.set(key, bp);
  }
  const root = new Group();
  const mat = view ? viewMaterial : worldMaterial;
  const mesh = (g: ReturnType<PartBuilder['build']>): Mesh => {
    const m = new Mesh(g, mat);
    m.castShadow = !view;
    m.receiveShadow = true;
    m.frustumCulled = !view;
    root.add(m);
    return m;
  };
  mesh(bp.geo.body);
  const magazine = bp.geo.mag ? mesh(bp.geo.mag) : null;
  const bolt = bp.geo.bolt ? mesh(bp.geo.bolt) : null;
  const point = (p: [number, number, number]): Object3D => {
    const o = new Object3D();
    o.position.set(...p);
    root.add(o);
    return o;
  };
  return { root, magazine, bolt, muzzle: point(bp.muzzle), eject: point(bp.eject), handR: bp.handR, handL: bp.handL, sight: bp.sight };
};

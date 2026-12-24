import { AdditiveBlending, DoubleSide, type Color, type Material, type Texture, type Vector2 } from 'three/webgpu';

/** What a surface looks like, in the terms our own engine draws with. */
export interface Paint {
  map: Texture | null;
  normalMap: Texture | null;
  roughMap: Texture | null;
  metalMap: Texture | null;
  noise: Texture | null;
  tint: readonly [number, number, number];
  opacity: number;
  rough: number;
  metal: number;
  /** How much of the sky reaches it. */
  open: number;
  /** Metres covered by one repeat of the pictures. */
  tile: number;
  /** Whether its bumps, gloss and creases fit in one picture: it holds no metal. */
  packs: boolean;
  /** Which hand a glove is for. */
  side: number;
  glow: readonly [number, number, number];
  /** Parts of the shader this surface needs beyond what its pictures and corners ask for. */
  needs: string[];
  blend: 'none' | 'mix' | 'add';
  twoSided: boolean;
  /** Pulls flat things toward the eye so they do not flicker against the surface they lie on. */
  lift: number;
}

/** Materials whose look is more than pictures and numbers say so here, next to where that look is defined. */
export const setPaint = (m: Material, paint: Partial<Paint>): void => void (m.userData.paint = paint);

type Standard = Material & { color?: Color; map?: Texture | null; normalMap?: Texture | null; roughnessMap?: Texture | null; metalnessMap?: Texture | null; roughness?: number; metalness?: number; emissive?: Color; isMeshBasicMaterial?: boolean; isMeshBasicNodeMaterial?: boolean };

export const paintOf = (material: Material): Paint => {
  const m = material as Standard;
  const c = m.color;
  const e = m.emissive;
  return {
    map: m.map ?? null, normalMap: m.normalMap ?? null, roughMap: m.roughnessMap ?? null, metalMap: m.metalnessMap ?? null, noise: null,
    tint: c ? [c.r, c.g, c.b] : [1, 1, 1], opacity: m.transparent ? m.opacity : 1, rough: m.roughness ?? 1, metal: m.metalness ?? 0, open: 1, tile: 1, packs: false, side: 1,
    glow: e ? [e.r, e.g, e.b] : [0, 0, 0], needs: m.isMeshBasicMaterial || m.isMeshBasicNodeMaterial ? ['PLAIN'] : [],
    blend: !m.transparent ? 'none' : m.blending === AdditiveBlending ? 'add' : 'mix', twoSided: m.side === DoubleSide, lift: m.polygonOffset ? -m.polygonOffsetUnits : 0,
    ...(m.userData.paint as Partial<Paint> | undefined),
  };
};
export const bumpOf = (m: Material): readonly [number, number] => {
  const s = (m as Material & { normalScale?: Vector2 }).normalScale;
  return s ? [s.x, s.y] : [1, 1];
};

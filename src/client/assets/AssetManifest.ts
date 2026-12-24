/** Typed view of public/assets/manifest.json. Every field is optional: a missing slot means "use the fallback". */
export interface ModelSlot {
  url?: string | null;
  scale?: number;
  /** Degrees. */
  rotation?: [number, number, number];
  offset?: [number, number, number];
  nodes?: Partial<Record<'muzzle' | 'eject' | 'magazine' | 'bolt' | 'hand', string>>;
  clips?: Partial<Record<string, string>>;
  includesArms?: boolean;
  /** Use only this node of the file. Lets several slots share one GLB and its textures. */
  node?: string;
  /** Characters: drive a Mixamo-style skeleton with the game's own poses instead of playing clips. */
  retarget?: boolean;
  /** Weapons: hand positions and sight-line height, in weapon space. Defaults suit the built-in models. */
  grip?: { right?: [number, number, number]; left?: [number, number, number]; sight?: number };
  /** Props: tile the model along the block's long side instead of stretching it. */
  repeat?: boolean;
  /** Props: share of the model's height that is solid. Anything above it, such as hooks, sticks out of the collision box. */
  solidHeight?: number;
  license?: string | null;
  source?: string | null;
}
export interface TextureSlot {
  albedo?: string | null;
  normal?: string | null;
  orm?: string | null;
  tile?: number;
}
export interface AssetManifest {
  /** Maps with a light file in light/. */
  light?: string[];
  /** `url` lights the scene; `view` is the picture seen behind it, squeezed into 8 bits by scripts/shrink-assets.py. */
  environment?: { hdr?: { url?: string | null; view?: string | null } };
  weapons?: Record<string, { view?: ModelSlot; world?: ModelSlot } | undefined>;
  /** WebXR-style hands: one bone per finger joint, 25 per hand. */
  hands?: { left?: ModelSlot; right?: ModelSlot };
  characters?: Record<string, ModelSlot | undefined>;
  /** Skin for the sculpted soldier faces: colour on the left half, beard area on the right. */
  face?: { url?: string | null };
  props?: Record<string, ModelSlot | undefined>;
  textures?: Record<string, TextureSlot | undefined>;
  sounds?: Record<string, string | null | undefined>;
}

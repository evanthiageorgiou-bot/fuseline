import { DataTexture, DoubleSide, LinearFilter, LinearMipmapLinearFilter, MeshStandardNodeMaterial, RepeatWrapping, type Node, type Texture } from 'three/webgpu';
import { attribute, diffuseColor, mix, normalGeometry, smoothstep, texture, uv, vec2, vec3 } from 'three/tsl';
import type { AssetLoader } from '../assets/AssetLoader';
import { fbm } from './noise';
import { setPaint, type Paint } from './Paint';
import { generatePbr, type MaterialId, type PbrSet } from './ProceduralTextures';

export const MATERIAL_IDS: MaterialId[] = ['plaster', 'brick', 'concrete', 'paving', 'tile', 'wood', 'crate', 'paint', 'corrugated', 'salt', 'glass'];
/** Metres covered by one repeat of each procedural texture. Crates use per-face UVs instead. */
const TILE: Partial<Record<MaterialId, number>> = { plaster: 3, brick: 2, concrete: 3, paving: 3, tile: 2.4, wood: 1.6, paint: 2, corrugated: 2, salt: 2, glass: 2 };

/** Three independent tileable noise fields: broad in R and G, finer in B. Contrast-stretched to use the whole range. */
const makeNoise = (): DataTexture => {
  const N = 128;
  const d = new Uint8Array(N * N * 4).fill(255);
  for (let i = 0; i < N * N; i++) {
    const u = (i % N) / N;
    const v = Math.floor(i / N) / N;
    [fbm(u, v, 4, 4, 201), fbm(u, v, 5, 4, 231), fbm(u, v, 12, 3, 261)].forEach((x, k) => (d[i * 4 + k] = Math.max(0, Math.min(255, ((x - 0.5) * 2 + 0.5) * 255))));
  }
  const t = new DataTexture(d, N, N);
  t.wrapS = t.wrapT = RepeatWrapping;
  t.magFilter = LinearFilter;
  t.minFilter = LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.needsUpdate = true;
  return t;
};

/** Which of our engine's surface kinds each material is. The sums are the same as in `vary` below. */
const SURFACE: Partial<Record<MaterialId, string[]>> = {
  plaster: ['SURFACE 1', 'WALL 1.0'], concrete: ['SURFACE 1', 'WALL 1.0'], brick: ['SURFACE 1', 'WALL 1.25'], paving: ['SURFACE 2'], tile: ['SURFACE 2'], glass: ['SURFACE 3'],
};

/** Whether any noticeable part of a surface is metal, going by the average of its third channel. */
const hasMetal = (orm: Texture): boolean => {
  const g = Object.assign(document.createElement('canvas'), { width: 8, height: 8 }).getContext('2d', { willReadFrequently: true });
  // Made-up pictures are bare numbers, which a canvas cannot draw. Those are kept as they are.
  if (!g || (orm.image as { data?: unknown }).data) return true;
  g.drawImage(orm.image as CanvasImageSource, 0, 0, 8, 8);
  return g.getImageData(0, 0, 8, 8).data.some((v, i) => i % 4 === 2 && v > 6);
};

interface Surface {
  color: Node<'vec3'>;
  rough: Node<'float'>;
}

/** World materials: PBR textures, vertex tint, and the baked light written by LightBaker. */
export class MaterialLibrary {
  private readonly materials = new Map<MaterialId, MeshStandardNodeMaterial>();
  private readonly tiles = new Map<MaterialId, number>();
  /** Shared by anything that needs cheap large-scale variation. */
  readonly noise = makeNoise();

  /** Swaps in the full-size version of one material's textures. */
  private readonly upgrades: Array<{ id: MaterialId; apply: (t: Partial<PbrSet>) => void }> = [];

  /** Loads the 512 px version of every surface, which is enough to start with. Call `stream` afterwards for the rest. */
  async load(assets: AssetLoader, onProgress: (done: number) => void): Promise<void> {
    let done = 0;
    await Promise.all(MATERIAL_IDS.map(async (id) => {
      const slot = assets.manifest.textures?.[id];
      const small = (url: string | null | undefined): string | null | undefined => url?.replace(/^textures\//, 'textures/small/');
      const [map, normalMap, orm] = await Promise.all([assets.texture(small(slot?.albedo), true), assets.texture(small(slot?.normal), false), assets.texture(small(slot?.orm), false)]);
      // External sets replace the procedural one wholesale so mismatched channels never mix.
      const external = map !== null;
      const pbr: PbrSet = external ? { map, normalMap: normalMap ?? generatePbr('salt').normalMap, orm: orm ?? generatePbr(id).orm } : generatePbr(id);
      this.tiles.set(id, (external ? slot?.tile : undefined) ?? TILE[id] ?? 1);
      this.materials.set(id, this.build(id, pbr));
      onProgress(++done / MATERIAL_IDS.length);
    }));
  }

  /** Fetches the full-size textures one at a time and swaps each in between frames, so neither the network nor the GPU is swamped. */
  async stream(assets: AssetLoader): Promise<void> {
    for (const { id, apply } of this.upgrades.splice(0)) {
      const slot = assets.manifest.textures?.[id];
      if (!slot?.albedo) continue;
      for (const [key, url, srgb] of [['map', slot.albedo, true], ['normalMap', slot.normal, false], ['orm', slot.orm, false]] as const) {
        const t = await assets.texture(url, srgb);
        // Unpacking and turning it here keeps that work off the frame that first draws with it.
        if (t?.image instanceof HTMLImageElement) {
          const ready = await createImageBitmap(t.image, { imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: 'none' }).catch(() => null);
          if (ready) {
            t.image = ready;
            t.flipY = false;
          }
        }
        await new Promise((r) => requestAnimationFrame(r));
        if (t) apply({ [key]: t });
      }
    }
  }

  private build(id: MaterialId, pbr: PbrSet): MeshStandardNodeMaterial {
    const m = new MeshStandardNodeMaterial({ normalMap: pbr.normalMap, vertexColors: true, shadowSide: DoubleSide });
    m.name = id;
    const baked = attribute('bakedLight', 'vec4');
    // One fetch of the packed texture feeds three inputs.
    const orm = texture(pbr.orm, uv());
    const albedo = texture(pbr.map, uv());
    const paint: Partial<Paint> = { map: pbr.map, normalMap: pbr.normalMap, roughMap: pbr.orm, metalMap: pbr.orm, noise: this.noise, rough: 1, metal: 1, tile: this.tileSize(id), packs: !hasMetal(pbr.orm), needs: SURFACE[id] ?? ['SURFACE 0'] };
    setPaint(m, paint);
    this.upgrades.push({
      id,
      apply: (t) => {
        const old = t.map ? albedo.value : t.orm ? orm.value : m.normalMap;
        if (t.map) albedo.value = t.map;
        if (t.orm) orm.value = t.orm;
        if (t.normalMap) m.normalMap = t.normalMap;
        Object.assign(paint, t.map && { map: t.map }, t.orm && { roughMap: t.orm, metalMap: t.orm }, t.normalMap && { normalMap: t.normalMap });
        old?.dispose();
      },
    });
    const { color, rough } = this.vary(id, { color: albedo.rgb, rough: orm.g });
    m.colorNode = color;
    m.roughnessNode = rough;
    m.metalnessNode = orm.b;
    m.aoNode = orm.r.mul(baked.w);
    // rgb holds bounced sun and lamp light as (irradiance / PI).
    m.emissiveNode = diffuseColor.rgb.mul(baked.xyz);
    return m;
  }

  /**
   * Variation much larger than one texture repeat, so the eye cannot lock on to the tiling. UVs are world-anchored,
   * so scaling them back to metres gives world-space noise that runs unbroken across neighbouring buildings.
   * Two fetches of a 128 px texture at most.
   */
  private vary(id: MaterialId, { color, rough }: Surface): Surface {
    const metres = uv().mul(this.tileSize(id));
    switch (id) {
      case 'plaster':
      case 'brick':
      case 'concrete': {
        const broad = texture(this.noise, metres.div(19));
        // Stretched vertically: rain streaks running down from the roofline.
        const streak = texture(this.noise, vec2(metres.x.div(3.1), metres.y.div(38))).b;
        const k = id === 'brick' ? 1.25 : 1;
        const shade = mix(1 - 0.2 * k, 1 + 0.13 * k, broad.r).mul(smoothstep(0.45, 1, streak).mul(broad.g.mul(0.24)).mul(normalGeometry.y.abs().oneMinus()).oneMinus());
        const hue = mix(vec3(1.05, 0.99, 0.91), vec3(0.96, 1, 1.04), broad.g);
        return { color: color.mul(hue).mul(shade), rough: rough.add(broad.r.sub(0.5).mul(-0.22)).clamp(0.05, 1) };
      }
      case 'paving':
      case 'tile': {
        const broad = texture(this.noise, metres.div(27));
        const mid = texture(this.noise, metres.yx.div(7.3));
        const lum = color.dot(vec3(0.33));
        const shade = mix(0.74, 1.16, broad.r).mul(mix(0.86, 1.12, mid.g));
        const hue = mix(vec3(1.08, 0.99, 0.87), vec3(0.95, 1, 1.05), mid.r);
        // Packed dirt fills some areas; dried salt sits in the joints of others.
        const dirt = smoothstep(0.55, 0.9, broad.g).mul(0.55);
        const salt = smoothstep(0.6, 0.95, mid.b.mul(0.35).add(broad.b.mul(0.2)).add(mid.r.mul(0.55))).mul(smoothstep(0.24, 0.07, lum));
        const base = mix(color.mul(hue).mul(shade), vec3(0.2, 0.158, 0.112).mul(lum.add(0.72)), dirt);
        return { color: mix(base, vec3(0.62, 0.6, 0.55), salt.mul(0.75)), rough: rough.add(dirt.mul(0.2)).add(mid.g.sub(0.5).mul(-0.24)).clamp(0.05, 1) };
      }
      case 'glass': {
        // Dust film: lighter, warmer and duller in patches, clear enough elsewhere to mirror the sky.
        const n = texture(this.noise, metres.mul(0.43));
        const film = n.r.mul(0.5).add(0.15);
        return { color: mix(color, vec3(0.3, 0.27, 0.22), film.mul(0.55)), rough: mix(rough.mul(0.6), rough.add(0.45), film) };
      }
      default:
        return { color, rough };
    }
  }

  get(id: MaterialId): MeshStandardNodeMaterial {
    const m = this.materials.get(id);
    if (!m) throw new Error(`Material ${id} not loaded`);
    return m;
  }
  tileSize(id: MaterialId): number {
    return this.tiles.get(id) ?? 1;
  }
}

import {
  ClampToEdgeWrapping, DataTexture, EquirectangularReflectionMapping, Group, LinearFilter, MathUtils, NoColorSpace, RepeatWrapping, SRGBColorSpace, TextureLoader,
  type AnimationClip, type Object3D, type Texture,
} from 'three/webgpu';
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';
import type { AssetManifest, ModelSlot } from './AssetManifest';

export interface ModelAsset {
  slot: ModelSlot;
  clips: AnimationClip[];
  /** Fresh instance with the slot's transform applied. Safe for skinned meshes. */
  instantiate(): Group;
}

const BASE = 'assets/';

/**
 * Resolves manifest slots. The contract with the rest of the client is that nothing here ever rejects:
 * a failed or absent asset is `null`, and the caller keeps its procedural fallback.
 */
export class AssetLoader {
  manifest: AssetManifest = {};
  readonly report = { loaded: [] as string[], failed: [] as string[] };
  private readonly gltf = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  private readonly textures = new TextureLoader();
  private readonly files = new Map<string, Promise<GLTF | null>>();

  /** `?manifest=other.json` swaps the manifest, which is handy for trying an asset pack. */
  async loadManifest(): Promise<void> {
    const name = new URLSearchParams(location.search).get('manifest') ?? 'manifest.json';
    try {
      if (!/^[\w.-]+\.json$/.test(name)) throw new Error('manifest must be a file name inside assets/');
      const res = await fetch(BASE + name);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this.manifest = (await res.json()) as AssetManifest;
    } catch (e) {
      console.warn('[assets] manifest unavailable, using procedural fallbacks only:', e);
    }
  }

  private async attempt<T>(url: string, load: (full: string) => Promise<T>): Promise<T | null> {
    try {
      const out = await load(BASE + url);
      this.report.loaded.push(url);
      return out;
    } catch (e) {
      this.report.failed.push(url);
      console.warn(`[assets] ${url} failed, using fallback:`, e instanceof Error ? e.message : e);
      return null;
    }
  }

  model(slot: ModelSlot | undefined): Promise<ModelAsset | null> {
    const url = slot?.url;
    if (!slot || !url) return Promise.resolve(null);
    let p = this.files.get(url);
    if (!p) {
      p = this.attempt(url, async (full) => {
        const g = await this.gltf.loadAsync(full);
        g.scene.traverse((o) => {
          o.castShadow = true;
          o.receiveShadow = true;
        });
        return g;
      });
      this.files.set(url, p);
    }
    return p.then((g) => {
      if (!g) return null;
      if (slot.node && !g.scene.getObjectByName(slot.node)) {
        console.warn(`[assets] ${url} has no node called ${slot.node}, using fallback`);
        return null;
      }
      return {
        slot, clips: g.animations,
        instantiate: () => {
          const all = cloneSkinned(g.scene);
          return place((slot.node && all.getObjectByName(slot.node)) || all, slot);
        },
      };
    });
  }

  texture(url: string | null | undefined, srgb: boolean): Promise<Texture | null> {
    if (!url) return Promise.resolve(null);
    return this.attempt(url, async (full) => {
      const t = await this.textures.loadAsync(full);
      t.wrapS = t.wrapT = RepeatWrapping;
      t.colorSpace = srgb ? SRGBColorSpace : NoColorSpace;
      t.anisotropy = 8;
      return t;
    });
  }

  environment(): Promise<DataTexture | null> {
    const url = this.manifest.environment?.hdr?.url;
    if (!url) return Promise.resolve(null);
    return this.attempt(url, async (full) => {
      const t = await new HDRLoader().loadAsync(full);
      t.mapping = EquirectangularReflectionMapping;
      return t;
    });
  }

  /** Light worked out ahead of time for a map. Null means the game does it while loading, which takes a few seconds. */
  light(map: string): Promise<ArrayBuffer | null> {
    if (!this.manifest.light?.includes(map)) return Promise.resolve(null);
    return this.attempt(`light/${map}.bin`, async (full) => {
      const res = await fetch(full);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.arrayBuffer();
    });
  }

  /** The sky as a picture, brightness squeezed into 0 to 1. Null means the lighting environment is drawn instead. */
  async skyView(): Promise<Texture | null> {
    const t = await this.texture(this.manifest.environment?.hdr?.view, false);
    if (!t) return null;
    // Mipmaps would leave a seam where the panorama meets itself.
    t.generateMipmaps = false;
    t.minFilter = LinearFilter;
    t.wrapT = ClampToEdgeWrapping;
    return t;
  }

  async sounds(ctx: BaseAudioContext): Promise<Map<string, AudioBuffer>> {
    const out = new Map<string, AudioBuffer>();
    await Promise.all(
      Object.entries(this.manifest.sounds ?? {}).map(async ([key, url]) => {
        if (!url) return;
        const buf = await this.attempt(url, async (full) => {
          const res = await fetch(full);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return ctx.decodeAudioData(await res.arrayBuffer());
        });
        if (buf) out.set(key, buf);
      }),
    );
    return out;
  }
}

const place = (scene: Object3D, slot: ModelSlot): Group => {
  const inner = new Group();
  inner.add(scene);
  inner.scale.setScalar(slot.scale ?? 1);
  const [x, y, z] = slot.rotation ?? [0, 0, 0];
  inner.rotation.set(MathUtils.degToRad(x), MathUtils.degToRad(y), MathUtils.degToRad(z));
  inner.position.set(...(slot.offset ?? [0, 0, 0]));
  const root = new Group();
  root.add(inner);
  return root;
};

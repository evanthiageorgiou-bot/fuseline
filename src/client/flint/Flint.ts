import wasmUrl from './flint.wasm?url';

/** What flint.c exports. Addresses are byte offsets into its memory. */
interface Core {
  memory: WebAssembly.Memory;
  alloc(bytes: number): number;
  mark(): number;
  rewind_to(at: number): void;
  init(): number;
  resize(w: number, h: number): void;
  counters(): number;
  camera(): number;
  begin(): void;
  sees(x: number, y: number, z: number, r: number): number;
  shows(x: number, y: number, z: number, r: number): number;
  texture(lw: number, lh: number): number;
  texture_data(id: number): number;
  textures(keep: number): number;
  shrink(id: number): void;
  level(count: number, w: number, h: number): number;
  light_data(): number;
  seal_level(): void;
  draw_level(): void;
  tone(): number;
  lighting(): number;
  bone_data(): number;
  draw_mesh(v: number, count: number, index: number, indices: number, skin: number, m: number, texture: number, flags: number, textured: number, lit: number): void;
  draw_mark(corners: number, texture: number, light: number): void;
  sky_data(size: number): number;
  draw_sky(): void;
  shape_data(): number;
  draw_sprites(pos: number, col: number, misc: number, count: number, add: number): void;
  draw_streak(ax: number, ay: number, az: number, bx: number, by: number, bz: number, width: number, r: number, g: number, b: number): void;
}

/** Colour on screen (0 to 1) for an amount of light: exposure, film curve and sRGB, matching what `Stage` does on the graphics card. */
export const shown = (x: number): number => {
  const v = (x * 0.82) / 0.6;
  const y = Math.min(1, Math.max(0, (v * (v + 0.0245786) - 0.000090537) / (v * (0.983729 * v + 0.432951) + 0.238081)));
  return y <= 0.0031308 ? y * 12.92 : 1.055 * y ** (1 / 2.4) - 0.055;
};

/** Thin wrapper around the compiled renderer: copies data in, and hands out views of its memory. */
export class Flint {
  private constructor(readonly core: Core, private readonly picture: number, private readonly blank: number) {}

  static async create(): Promise<Flint> {
    const res = await fetch(wasmUrl);
    if (!res.ok) throw new Error('The renderer could not be downloaded.');
    const { instance } = await WebAssembly.instantiate(await res.arrayBuffer(), {});
    const core = instance.exports as unknown as Core;
    const picture = core.init();
    const tone = new Uint8Array(core.memory.buffer, core.tone(), 1024);
    for (let i = 0; i < 1024; i++) tone[i] = Math.round(shown(8 * ((i + 0.5) / 1023) ** 2) * 128);
    const blank = core.texture(3, 3);
    const f = new Flint(core, picture, blank);
    f.u32(core.texture_data(blank), 64).fill(0xffffffff);
    core.shrink(blank);
    return f;
  }

  /** Views go stale whenever the memory grows, so take a new one each time. */
  f32(at: number, n: number): Float32Array<ArrayBuffer> {
    return new Float32Array(this.core.memory.buffer as ArrayBuffer, at, n);
  }
  u32(at: number, n: number): Uint32Array<ArrayBuffer> {
    return new Uint32Array(this.core.memory.buffer as ArrayBuffer, at, n);
  }
  u8(at: number, n: number): Uint8Array<ArrayBuffer> {
    return new Uint8Array(this.core.memory.buffer as ArrayBuffer, at, n);
  }
  u16(at: number, n: number): Uint16Array<ArrayBuffer> {
    return new Uint16Array(this.core.memory.buffer as ArrayBuffer, at, n);
  }

  /** Plain white, for anything that only has a colour. */
  get white(): number {
    return this.blank;
  }
  /** `size` is a power of two. Returns the texture's number. */
  texture(data: ImageData): number {
    const id = this.core.texture(Math.log2(data.width), Math.log2(data.height));
    this.u8(this.core.texture_data(id), data.data.length).set(data.data);
    this.core.shrink(id);
    return id;
  }

  /** The finished picture, ready for a canvas. */
  image(w: number, h: number): ImageData {
    return new ImageData(new Uint8ClampedArray(this.core.memory.buffer as ArrayBuffer, this.picture, w * h * 4), w, h);
  }
}

/** Any picture as pixels of the wanted size. Alpha comes out opaque unless kept. */
export const pixels = (source: CanvasImageSource, w: number, h: number, flip = false): ImageData => {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
  g.imageSmoothingQuality = 'high';
  if (flip) g.setTransform(1, 0, 0, -1, 0, h);
  g.drawImage(source, 0, 0, w, h);
  return g.getImageData(0, 0, w, h);
};

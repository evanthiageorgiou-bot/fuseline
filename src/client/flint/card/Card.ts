import { ClampToEdgeWrapping, FloatType, HalfFloatType, SRGBColorSpace, type BufferAttribute, type BufferGeometry, type InterleavedBufferAttribute, type Texture } from 'three/webgpu';
import { PACK_FRAGMENT, SCREEN_VERTEX, SLOT, UNIT } from './shaders';

export interface Program {
  id: WebGLProgram;
  at: Record<string, WebGLUniformLocation | null>;
}
export interface Shape {
  vao: WebGLVertexArrayObject;
  count: number;
  /** Zero when there is no index. */
  type: number;
  /** Buffers refilled every frame, for things drawn many times. */
  live: Array<{ buffer: WebGLBuffer; attribute: BufferAttribute }>;
}
export interface Target {
  frame: WebGLFramebuffer;
  texture: WebGLTexture;
  width: number;
  height: number;
}

const SAMPLERS: Record<string, number> = {
  map: UNIT.map, normalMap: UNIT.normalMap, roughMap: UNIT.rough, metalMap: UNIT.metal, noise: UNIT.noise, still: UNIT.still, moving: UNIT.moving, sky: UNIT.sky,
  creases: UNIT.normalMap, bloom: UNIT.rough,
};
const UNIFORMS = ['world', 'tint', 'finish', 'bump', 'glow', 'side', 'lens', 'hazy'];

/** The graphics card, seen through WebGL 2: makes programs, pictures and shapes, and remembers what is already in place. */
export class Card {
  readonly name: string;
  readonly timer: { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null;
  private readonly aniso: { TEXTURE_MAX_ANISOTROPY_EXT: number } | null;
  private readonly maxAniso: number;
  /** How sharp slanted pictures stay. Only colours need it: bumps and gloss look the same without. */
  sharpness = 4;
  private readonly pictures = new WeakMap<Texture, { id: WebGLTexture; version: number }>();
  private readonly shapes = new WeakMap<BufferGeometry, Shape>();
  private readonly thinShapes = new WeakMap<BufferGeometry, Shape>();
  /** By fragment program, which always goes with the same vertex program, and then by what it needs. */
  private readonly programs = new Map<string, Map<string, Program>>();
  private readonly bound: Array<WebGLTexture | null> = [];
  private readonly white: WebGLTexture;
  private readonly packed = new Map<string, WebGLTexture>();
  /** For programs that make up their own corners. */
  readonly empty: WebGLVertexArrayObject;
  private program: Program | null = null;
  private vao: WebGLVertexArrayObject | null = null;

  constructor(readonly gl: WebGL2RenderingContext) {
    if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('This graphics card cannot draw bright light.');
    gl.getExtension('OES_texture_float_linear');
    this.aniso = gl.getExtension('EXT_texture_filter_anisotropic');
    this.maxAniso = this.aniso ? (gl.getParameter(0x84ff) as number) : 1;
    this.timer = gl.getExtension('EXT_disjoint_timer_query_webgl2') as Card['timer'];
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    this.name = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
    this.empty = gl.createVertexArray();
    this.white = gl.createTexture();
    this.bind(0, this.white);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
  }

  // --- Programs -------------------------------------------------------------------------------------------------------------------------
  use(vertex: string, fragment: string, needs: string): Program {
    let family = this.programs.get(fragment);
    if (!family) this.programs.set(fragment, (family = new Map()));
    let p = family.get(needs);
    if (!p) {
      const { gl } = this;
      const id = gl.createProgram();
      const lines = needs ? `${needs.split(';').filter(Boolean).map((n) => `#define ${n}`).join('\n')}\n` : '';
      const add = (type: number, text: string): WebGLShader => {
        const s = gl.createShader(type) as WebGLShader;
        // Definitions follow the first line, which has to state the version.
        gl.shaderSource(s, text.replace('\n', `\n${lines}`));
        gl.compileShader(s);
        gl.attachShader(id, s);
        return s;
      };
      const [v, f] = [add(gl.VERTEX_SHADER, vertex), add(gl.FRAGMENT_SHADER, fragment)];
      gl.linkProgram(id);
      if (!gl.getProgramParameter(id, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(`Shader (${needs}): ${gl.getProgramInfoLog(id)} ${gl.getShaderInfoLog(v)} ${gl.getShaderInfoLog(f)}`);
      gl.deleteShader(v);
      gl.deleteShader(f);
      for (const [name, slot] of [['Frame', 0], ['Bones', 1]] as const) {
        const block = gl.getUniformBlockIndex(id, name);
        if (block !== gl.INVALID_INDEX) gl.uniformBlockBinding(id, block, slot);
      }
      p = { id, at: Object.fromEntries(UNIFORMS.map((n) => [n, gl.getUniformLocation(id, n)])) };
      family.set(needs, p);
      gl.useProgram(id);
      this.program = p;
      for (const [n, unit] of Object.entries(SAMPLERS)) {
        const l = gl.getUniformLocation(id, n);
        if (l) gl.uniform1i(l, unit);
      }
    }
    if (this.program !== p) {
      this.gl.useProgram(p.id);
      this.program = p;
    }
    return p;
  }

  // --- Pictures -------------------------------------------------------------------------------------------------------------------------
  bind(unit: number, id: WebGLTexture | null, kind: number = this.gl.TEXTURE_2D): void {
    if (this.bound[unit] === id) return;
    this.bound[unit] = id;
    this.gl.activeTexture(this.gl.TEXTURE0 + unit);
    this.gl.bindTexture(kind, id);
  }
  forget(id: WebGLTexture): void {
    this.bound.forEach((b, i) => b === id && (this.bound[i] = null));
    this.gl.deleteTexture(id);
  }
  picture(unit: number, t: Texture | null): void {
    if (!t) return this.bind(unit, this.white);
    const have = this.pictures.get(t);
    if (have && have.version === t.version) return this.bind(unit, have.id);
    const image = t.image as (TexImageSource & { data?: undefined }) | { data: ArrayBufferView; width: number; height: number } | null;
    // Not here yet: white stands in for it.
    if (!image) return this.bind(unit, this.white);
    const { gl } = this;
    const id = have?.id ?? gl.createTexture();
    if (!have) t.addEventListener('dispose', () => {
      this.pictures.delete(t);
      this.forget(id);
    });
    this.pictures.set(t, { id, version: t.version });
    this.bind(unit, id);
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, t.flipY);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    const srgb = t.colorSpace === SRGBColorSpace;
    const { width, height } = image as { width: number; height: number };
    if ('data' in image && image.data) {
      const [store, kind] = t.type === HalfFloatType ? [gl.RGBA16F, gl.HALF_FLOAT] : t.type === FloatType ? [gl.RGBA16F, gl.FLOAT] : [srgb ? gl.SRGB8_ALPHA8 : gl.RGBA8, gl.UNSIGNED_BYTE];
      gl.texImage2D(gl.TEXTURE_2D, 0, store, width, height, 0, gl.RGBA, kind, image.data);
    } else gl.texImage2D(gl.TEXTURE_2D, 0, srgb ? gl.SRGB8_ALPHA8 : gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, image as TexImageSource);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    const wrap = (w: number): number => (w === ClampToEdgeWrapping ? gl.CLAMP_TO_EDGE : gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap(t.wrapS));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap(t.wrapT));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, t.generateMipmaps ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    if (t.generateMipmaps) {
      gl.generateMipmap(gl.TEXTURE_2D);
      if (this.aniso) gl.texParameterf(gl.TEXTURE_2D, this.aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(this.maxAniso, t.colorSpace === SRGBColorSpace ? this.sharpness : 2, Math.max(1, t.anisotropy)));
    }
  }
  /** Bumps, gloss and creases of one surface as a single picture, made on the card. */
  relief(normal: Texture, orm: Texture): WebGLTexture {
    const key = `${normal.uuid}:${normal.version}:${orm.uuid}:${orm.version}`;
    const have = this.packed.get(key);
    if (have) return have;
    const { gl } = this;
    const size = (t: Texture): { width: number; height: number } => t.image as { width: number; height: number };
    const width = Math.max(size(normal).width, size(orm).width);
    const height = Math.max(size(normal).height, size(orm).height);
    const was = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const view = gl.getParameter(gl.VIEWPORT) as Int32Array;
    const [blend, depth, cull, offset] = [gl.BLEND, gl.DEPTH_TEST, gl.CULL_FACE, gl.POLYGON_OFFSET_FILL].map((k) => [k, gl.isEnabled(k)] as const);
    for (const [k] of [blend, depth, cull, offset]) gl.disable(k);
    const frame = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
    const id = this.blank(width, height, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, true);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, id, 0);
    gl.viewport(0, 0, width, height);
    this.use(SCREEN_VERTEX, PACK_FRAGMENT, '');
    this.picture(UNIT.map, normal);
    this.picture(UNIT.normalMap, orm);
    const vao = this.vao;
    this.array(this.empty);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.array(vao);
    this.bind(UNIT.normalMap, id);
    gl.activeTexture(gl.TEXTURE0 + UNIT.normalMap);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    if (this.aniso) gl.texParameterf(gl.TEXTURE_2D, this.aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(this.maxAniso, 2));
    gl.deleteFramebuffer(frame);
    gl.bindFramebuffer(gl.FRAMEBUFFER, was);
    gl.viewport(view[0], view[1], view[2], view[3]);
    for (const [k, on] of [blend, depth, cull, offset]) if (on) gl.enable(k);
    this.packed.set(key, id);
    // Gone with either of the two it was made from.
    const drop = (): void => {
      normal.removeEventListener('dispose', drop);
      orm.removeEventListener('dispose', drop);
      this.packed.delete(key);
      this.forget(id);
    };
    normal.addEventListener('dispose', drop);
    orm.addEventListener('dispose', drop);
    return id;
  }
  /** An empty picture to draw into. */
  blank(width: number, height: number, store: number, format: number, kind: number, smooth: boolean, compare = false): WebGLTexture {
    const { gl } = this;
    const id = gl.createTexture();
    this.bind(0, id);
    gl.activeTexture(gl.TEXTURE0);
    gl.texImage2D(gl.TEXTURE_2D, 0, store, width, height, 0, format, kind, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, smooth ? gl.LINEAR : gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, smooth ? gl.LINEAR : gl.NEAREST);
    if (compare) gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
    return id;
  }
  target(width: number, height: number, store: number, format: number, kind: number, smooth = true): Target {
    const { gl } = this;
    const texture = this.blank(width, height, store, format, kind, smooth);
    const frame = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    return { frame, texture, width, height };
  }
  drop(t: Target | null): void {
    if (!t) return;
    this.forget(t.texture);
    this.gl.deleteFramebuffer(t.frame);
  }

  // --- Shapes ---------------------------------------------------------------------------------------------------------------------------
  array(vao: WebGLVertexArrayObject | null): void {
    if (this.vao === vao) return;
    this.vao = vao;
    this.gl.bindVertexArray(vao);
  }
  buffer(data: ArrayBufferView | ArrayBuffer, target: number = this.gl.ARRAY_BUFFER, usage: number = this.gl.STATIC_DRAW): WebGLBuffer {
    const id = this.gl.createBuffer();
    this.gl.bindBuffer(target, id);
    this.gl.bufferData(target, data as ArrayBuffer, usage);
    return id;
  }

  /**
   * `extra` names parts of the shape beyond the usual ones, and where they go. `live` ones are refilled as they change.
   * `thin` is a shorter list of triangles over the same corners, for when nobody will notice.
   */
  shape(g: BufferGeometry, extra: Record<string, number> = {}, live: Array<[BufferAttribute, number]> = [], thin: Uint16Array | Uint32Array | null = null): Shape {
    const store = thin ? this.thinShapes : this.shapes;
    const have = store.get(g);
    if (have) return have;
    const { gl } = this;
    const vao = gl.createVertexArray();
    this.array(vao);
    const own: WebGLBuffer[] = [];
    const shared = new Map<object, WebGLBuffer>();
    const s: Shape = { vao, count: thin?.length ?? g.index?.count ?? g.getAttribute('position').count, type: 0, live: [] };
    const wire = (slot: number, a: BufferAttribute | InterleavedBufferAttribute): void => {
      const woven = (a as InterleavedBufferAttribute).isInterleavedBufferAttribute ? (a as InterleavedBufferAttribute).data : null;
      const data = woven ? woven.array : (a as BufferAttribute).array;
      const each = (a as { isInstancedBufferAttribute?: boolean }).isInstancedBufferAttribute === true;
      let id = shared.get(data);
      if (id) gl.bindBuffer(gl.ARRAY_BUFFER, id);
      else {
        own.push((id = this.buffer(data as Float32Array, gl.ARRAY_BUFFER, each ? gl.STREAM_DRAW : gl.STATIC_DRAW)));
        shared.set(data, id);
      }
      const type = data instanceof Float32Array ? gl.FLOAT : data instanceof Uint16Array ? gl.UNSIGNED_SHORT : data instanceof Int16Array ? gl.SHORT : data instanceof Int8Array ? gl.BYTE : gl.UNSIGNED_BYTE;
      const stride = woven ? woven.stride * data.BYTES_PER_ELEMENT : 0;
      const start = woven ? (a as InterleavedBufferAttribute).offset * data.BYTES_PER_ELEMENT : 0;
      if (a.itemSize === 16) {
        for (let c = 0; c < 4; c++) {
          gl.enableVertexAttribArray(slot + c);
          gl.vertexAttribPointer(slot + c, 4, gl.FLOAT, false, 64, c * 16);
          gl.vertexAttribDivisor(slot + c, 1);
        }
      } else {
        gl.enableVertexAttribArray(slot);
        if (a === g.getAttribute('skinIndex')) gl.vertexAttribIPointer(slot, a.itemSize, type, stride, start);
        else gl.vertexAttribPointer(slot, a.itemSize, type, a.normalized, stride, start);
        if (each) gl.vertexAttribDivisor(slot, 1);
      }
      if (each) s.live.push({ buffer: id, attribute: a as BufferAttribute });
    };
    for (const [name, slot] of Object.entries({ ...SLOT, ...extra })) {
      const a = g.getAttribute(name) as BufferAttribute | undefined;
      if (a) wire(slot, a);
    }
    for (const [a, slot] of live) wire(slot, a);
    const array = thin ?? g.index?.array;
    if (array) {
      own.push(this.buffer(array as Uint16Array, gl.ELEMENT_ARRAY_BUFFER));
      s.type = array instanceof Uint32Array ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT;
    }
    store.set(g, s);
    const drop = (): void => {
      g.removeEventListener('dispose', drop);
      store.delete(g);
      for (const b of own) gl.deleteBuffer(b);
      if (this.vao === vao) this.array(null);
      gl.deleteVertexArray(vao);
    };
    g.addEventListener('dispose', drop);
    return s;
  }
  /** Sends what changed for things drawn many times: only the part in use. */
  refill(s: Shape, count: number): void {
    const { gl } = this;
    for (const { buffer, attribute } of s.live) {
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, attribute.array.byteLength, gl.STREAM_DRAW);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, attribute.array as Float32Array, 0, count * attribute.itemSize);
    }
  }
}

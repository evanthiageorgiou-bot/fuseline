import {
  ACESFilmicToneMapping, Color, DirectionalLight, FogExp2, PCFShadowMap, PerspectiveCamera, PointLight, RenderPipeline, Scene, WebGPURenderer, type DataTexture, type Texture,
} from 'three/webgpu';
import { dot, equirectUV, float, mix, mrt, normalView, pass, screenSize, screenUV, smoothstep, texture, vec2, vec3, vec4 } from 'three/tsl';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import type { MapDef } from '../../shared/map/schema';
import type { Display, DisplayStats, QualitySetting } from './Display';
import { SUN } from './LightBaker';

export type Quality = 'minimum' | 'low' | 'medium' | 'high' | 'ultra';

interface Preset {
  shadow: number;
  /** The shadow map is redrawn every N frames. Level geometry is static, so only moving characters lag slightly. */
  shadowEvery: number;
  samples: number;
  /** Render scale relative to CSS pixels, before the device pixel ratio cap. */
  scale: number;
  maxDpr: number;
  bloom: boolean;
  /** Screen-space contact shadows. Needs an extra pass over the scene. */
  ao: boolean;
}
const PRESETS: Record<Quality, Preset> = {
  minimum: { shadow: 1024, shadowEvery: 4, samples: 0, scale: 0.55, maxDpr: 1, bloom: false, ao: false },
  low: { shadow: 1536, shadowEvery: 3, samples: 0, scale: 0.8, maxDpr: 1, bloom: false, ao: false },
  medium: { shadow: 2048, shadowEvery: 2, samples: 4, scale: 1, maxDpr: 1, bloom: true, ao: false },
  high: { shadow: 4096, shadowEvery: 1, samples: 4, scale: 1, maxDpr: 2, bloom: true, ao: false },
  ultra: { shadow: 4096, shadowEvery: 1, samples: 4, scale: 1, maxDpr: 2, bloom: true, ao: true },
};
const ORDER: Quality[] = ['minimum', 'low', 'medium', 'high', 'ultra'];

/** Renderer, scene, sun, fog, post-processing and quality scaling. */
export class Stage implements Display {
  readonly scene = new Scene();
  readonly camera = new PerspectiveCamera(74, 1, 0.03, 260);
  readonly sun = new DirectionalLight();
  /** One pooled dynamic light for muzzle flashes and explosions. It always exists, so firing never rebuilds a shader. */
  readonly flashLight = new PointLight(0xffb871, 0, 9, 1.7);
  quality: Quality = 'medium';
  auto = false;
  private pipeline: RenderPipeline | null = null;
  private scenePass: ReturnType<typeof pass> | null = null;
  private prePass: ReturnType<typeof pass> | null = null;
  private frame = 0;
  private readonly times: number[] = [];
  /** Highest level auto mode may return to, lowered whenever a level proves too slow. */
  private ceiling = ORDER.length - 1;
  private calm = 0;
  /** Called when automatic quality has nowhere left to go. */
  tooSlow: () => void = () => {};

  private constructor(readonly renderer: WebGPURenderer) {}

  static async create(canvas: HTMLCanvasElement, quality: QualitySetting, forceWebGL: boolean): Promise<Stage> {
    // WebGPURenderer switches to its WebGL2 backend by itself when no GPU adapter is available.
    // Anti-aliasing happens in the scene pass, so the canvas itself needs none.
    const renderer = new WebGPURenderer({ canvas, antialias: false, forceWebGL, powerPreference: 'high-performance' });
    await renderer.init();
    const stage = new Stage(renderer);
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.82;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = PCFShadowMap;
    renderer.info.autoReset = false;
    stage.camera.rotation.order = 'YXZ';
    stage.scene.add(stage.camera, stage.flashLight);
    stage.sun.shadow.autoUpdate = false;
    stage.setQuality(quality);
    window.addEventListener('resize', () => stage.resize());
    return stage;
  }

  get backend(): string {
    return (this.renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend ? 'WebGPU' : 'WebGL2';
  }

  setQuality(q: QualitySetting): void {
    this.auto = q === 'auto';
    this.ceiling = ORDER.length - 1;
    this.apply(q === 'auto' ? 'medium' : q === 'fastest' ? 'minimum' : q);
  }

  private apply(q: Quality): void {
    this.quality = q;
    this.times.length = 0;
    this.calm = 0;
    const p = PRESETS[q];
    const s = this.sun.shadow;
    if (s.mapSize.x !== p.shadow) {
      s.mapSize.set(p.shadow, p.shadow);
      s.map?.setSize(p.shadow, p.shadow);
    }
    s.needsUpdate = true;
    // Wider texels need more bias to stay free of acne.
    s.normalBias = 0.02 + 55 / p.shadow / 2;
    const scenePass = pass(this.scene, this.camera, { samples: p.samples });
    this.prePass?.dispose();
    this.prePass = null;
    // Applied to the finished image rather than to ambient light alone: baked light already covers the large-scale part,
    // so only tight creases are left and they should show in sun as well.
    const shade: Array<(c: ReturnType<typeof vec3>) => ReturnType<typeof vec3>> = [];
    if (p.ao) {
      const pre = pass(this.scene, this.camera);
      pre.transparent = false;
      pre.setMRT(mrt({ output: normalView }));
      const occlusion = ao(pre.getTextureNode('depth'), pre.getTextureNode(), this.camera);
      occlusion.resolutionScale = 0.5;
      occlusion.radius.value = 0.5;
      occlusion.scale.value = 1.3;
      occlusion.samples.value = 12;
      const tex = occlusion.getTextureNode();
      // Average over the sampling pattern: a cheap blur, wide enough to hide the noise.
      const px = vec2(2).div(screenSize);
      const taps = [-1.5, -0.5, 0.5, 1.5].flatMap((x) => [-1.5, -0.5, 0.5, 1.5].map((y) => tex.sample(screenUV.add(px.mul(vec2(x, y)))).r));
      const sum = taps.slice(1).reduce((t, v) => t.add(v) as unknown as typeof t, float(0).add(taps[0]));
      shade.push((c) => c.mul(mix(float(1), sum.div(taps.length), 0.8)) as unknown as typeof c);
      this.prePass = pre;
    }
    const color = scenePass.getTextureNode('output');
    this.pipeline?.dispose();
    this.scenePass?.dispose();
    this.scenePass = scenePass;
    this.pipeline = new RenderPipeline(this.renderer);
    // The threshold sits above sunlit plaster, so only flashes, tracers, fire and the sun disc glow.
    const shaded = shade.length ? vec4(shade[0](color.rgb as unknown as ReturnType<typeof vec3>), 1) : color;
    const lit = p.bloom ? shaded.add(bloom(color, 0.32, 0.45, 3.2)) : shaded;
    // Grade: a little saturation, warm highlights against cool shadows, and a soft vignette.
    const luma = dot(lit.rgb, vec3(0.2126, 0.7152, 0.0722));
    const tone = mix(vec3(0.95, 0.99, 1.07), vec3(1.035, 1.005, 0.95), smoothstep(0.04, 0.9, luma));
    const d = screenUV.sub(0.5);
    const vignette = smoothstep(0.85, 0.3, d.length()).mul(0.22).add(0.78);
    this.pipeline.outputNode = vec4(mix(vec3(luma), lit.rgb, 1.1).max(0).mul(tone).mul(vignette), 1);
    this.resize();
  }

  /**
   * Auto quality: steps down when the median frame misses 50 fps, and back up only after a long comfortable
   * stretch. A level that failed once is not tried again, so it cannot oscillate.
   */
  adapt(frameMs: number): void {
    if (!this.auto) return;
    // Browsers throttle background tabs and covered windows to about 1 fps. That says nothing about the GPU.
    if (document.hidden || frameMs > 400) {
      this.times.length = 0;
      return;
    }
    this.times.push(frameMs);
    if (this.times.length < 50) return;
    const median = this.times.sort((a, b) => a - b)[25];
    this.times.length = 0;
    const i = ORDER.indexOf(this.quality);
    // Even the lowest level is too slow here: use the other renderer from the next visit on.
    if (median > 36 && i === 0) this.tooSlow();
    if (median > 20 && i > 0) {
      this.ceiling = i - 1;
      this.apply(ORDER[i - 1]);
    } else if (median < 9 && i < this.ceiling && ++this.calm > 8) this.apply(ORDER[i + 1]);
    else if (median >= 9) this.calm = 0;
  }

  setupLighting(map: MapDef, sky: DataTexture, view: Texture | null): void {
    const { scene, sun } = this;
    if (view) {
      const v = texture(view, equirectUV()).rgb;
      // Undo the squeeze: stored = sqrt(c / (1 + c)).
      scene.backgroundNode ??= v.mul(v).div(v.mul(v).oneMinus().max(0.008));
    } else scene.background = sky;
    // The renderer runs PMREM on equirectangular environments, giving roughness-aware ambient light.
    scene.environment = sky;
    scene.environmentIntensity = 0.85;
    scene.fog = new FogExp2(new Color(0.7, 0.7, 0.69), 0.0055);

    sun.color.setRGB(...SUN.color);
    sun.intensity = SUN.intensity;
    sun.position.set(map.sunDir.x * 80, map.sunDir.y * 80, map.sunDir.z * 80);
    sun.castShadow = true;
    // The map is ~72 m across: one tight orthographic map gives ~2 cm texels at 4K, with none of the seams or
    // extra passes a cascade would add. Larger maps should swap in CSMShadowNode.
    const s = sun.shadow;
    const half = Math.hypot(map.cols, map.rows) * map.cell * 0.5 * 0.92;
    Object.assign(s.camera, { left: -half, right: half, top: half, bottom: -half, near: 10, far: 150 });
    s.camera.updateProjectionMatrix();
    s.bias = -0.0004;
    s.radius = 1.6;
    scene.add(sun, sun.target);
  }

  resize(): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    const p = PRESETS[this.quality];
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, p.maxDpr) * p.scale);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  loop(frame: () => void): void {
    void this.renderer.setAnimationLoop(frame);
  }
  stats(): DisplayStats {
    const { render, memory } = this.renderer.info;
    return { draws: render.drawCalls, tris: render.triangles, note: `${memory.geometries} geometries   ${memory.textures} textures   ${this.quality} quality` };
  }

  render(): void {
    if (this.frame++ % PRESETS[this.quality].shadowEvery === 0) this.sun.shadow.needsUpdate = true;
    this.renderer.info.reset();
    this.pipeline?.render();
  }
}

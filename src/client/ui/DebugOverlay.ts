import type { Stage } from '../render/Stage';
import { h, setText } from './dom';

export interface DebugNet {
  rtt: number;
  jitterMs: number;
  serverMs: number;
  pending: number;
  error: number;
  corrections: number;
  inRate: number;
  speed: number;
  pos: string;
  assets: string;
  authority: string;
}

/** F3 overlay: frame pacing, renderer counters and netcode health. */
export class DebugOverlay {
  private readonly text = h('pre');
  private readonly graph = document.createElement('canvas');
  private readonly el = h('div.debug', {}, this.text, this.graph);
  private readonly frames: number[] = [];
  private next = 0;
  visible = false;
  /** Latest figures, also read by automated checks. */
  stats = { fps: 0, frameMs: 0, p99: 0, draws: 0, tris: 0 };

  constructor(private readonly stage: Stage) {
    this.graph.width = 240;
    this.graph.height = 44;
    document.body.append(this.el);
    this.el.hidden = true;
  }
  toggle(): void {
    this.visible = !this.visible;
    this.el.hidden = !this.visible;
  }

  frame(ms: number, net: () => DebugNet | null): void {
    this.frames.push(ms);
    if (this.frames.length > 240) this.frames.shift();
    const now = performance.now();
    if (now < this.next) return;
    this.next = now + 250;
    const sorted = [...this.frames].sort((a, b) => a - b);
    const avg = this.frames.reduce((a, b) => a + b, 0) / this.frames.length;
    const { render, memory } = this.stage.renderer.info;
    this.stats = { fps: 1000 / avg, frameMs: avg, p99: sorted[Math.floor(sorted.length * 0.99)] ?? 0, draws: render.drawCalls, tris: render.triangles };
    if (!this.visible) return;
    const s = this.stats;
    const n = net();
    const lines = [
      `${s.fps.toFixed(0)} fps   ${s.frameMs.toFixed(1)} ms avg   ${s.p99.toFixed(1)} ms p99`,
      `${this.stage.backend}   ${s.draws} draw calls   ${(s.tris / 1000).toFixed(0)}k tris`,
      `${memory.geometries} geometries   ${memory.textures} textures   ${this.stage.quality} quality`,
    ];
    if (n) {
      lines.push(
        '', `${n.authority}   rtt ${n.rtt.toFixed(0)} ms   jitter ${n.jitterMs.toFixed(1)} ms   tick ${n.serverMs.toFixed(2)} ms`,
        `in ${(n.inRate / 1024).toFixed(1)} KB/s   unacked ${n.pending}`,
        `prediction error ${(n.error * 100).toFixed(2)} cm   corrections ${n.corrections}`,
        `speed ${n.speed.toFixed(2)} m/s   ${n.pos}`, `assets: ${n.assets}`,
      );
    }
    setText(this.text, lines.join('\n'));
    const g = this.graph.getContext('2d') as CanvasRenderingContext2D;
    g.clearRect(0, 0, 240, 44);
    this.frames.forEach((f, i) => {
      g.fillStyle = f > 33 ? '#e2533b' : f > 17.5 ? '#e8b04a' : '#7fc8a9';
      const v = Math.min(44, f * 1.3);
      g.fillRect(i, 44 - v, 1, v);
    });
  }
}

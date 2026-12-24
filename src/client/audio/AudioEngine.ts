import { WeaponId, WEAPONS } from '../../shared/config/weapons';
import type { Vec3 } from '../../shared/math';
import type { AssetLoader } from '../assets/AssetLoader';

type Foot = 'hard' | 'soft' | 'wood' | 'metal';
interface GunVoice {
  crack: number;
  body: number;
  thump: number;
  tail: number;
  gain: number;
}
const GUN: Partial<Record<WeaponId, GunVoice>> = {
  [WeaponId.Rifle]: { crack: 3400, body: 950, thump: 105, tail: 0.34, gain: 1 },
  [WeaponId.Smg]: { crack: 4300, body: 1500, thump: 150, tail: 0.18, gain: 0.72 },
  [WeaponId.Pistol]: { crack: 3900, body: 1250, thump: 170, tail: 0.24, gain: 0.8 },
};

/**
 * Web Audio engine. Every cue is synthesised, and any cue with a file in the manifest plays that instead.
 * World sounds go through HRTF panning, distance roll-off, air absorption and a shared outdoor reverb.
 */
export class AudioEngine {
  private ctx: AudioContext | null = null;
  private master!: GainNode;
  private wet!: GainNode;
  private noise!: AudioBuffer;
  private samples = new Map<string, AudioBuffer>();
  private volume = 0.7;
  private ringUntil = 0;
  private voices = 0;

  constructor(private readonly assets: AssetLoader) {}

  /** Must be called from a user gesture. */
  resume(): void {
    if (this.ctx) {
      void this.ctx.resume();
      return;
    }
    const ctx = new AudioContext({ latencyHint: 'interactive' });
    this.ctx = ctx;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14;
    comp.ratio.value = 5;
    comp.attack.value = 0.002;
    comp.release.value = 0.14;
    this.master = ctx.createGain();
    this.master.gain.value = this.volume;
    this.master.connect(comp).connect(ctx.destination);

    this.noise = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
    const d = this.noise.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;

    // Impulse response of a walled yard: a few discrete slaps, then a short diffuse tail.
    const rate = ctx.sampleRate;
    const ir = ctx.createBuffer(2, rate * 1.4, rate);
    for (let c = 0; c < 2; c++) {
      const x = ir.getChannelData(c);
      for (let i = 0; i < x.length; i++) x[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / x.length, 4.5) * 0.35;
      for (const [t, g] of [[0.021, 0.8], [0.043, 0.6], [0.071, 0.5], [0.118, 0.32]]) x[Math.floor((t + c * 0.004) * rate)] += g;
    }
    const conv = ctx.createConvolver();
    conv.buffer = ir;
    this.wet = ctx.createGain();
    this.wet.gain.value = 0.4;
    this.wet.connect(conv).connect(this.master);
    void this.assets.sounds(ctx).then((s) => (this.samples = s));
  }

  setVolume(v: number): void {
    this.volume = v;
    if (this.ctx) this.master.gain.value = v;
  }

  listener(p: Vec3, f: Vec3): void {
    if (!this.ctx) return;
    const l = this.ctx.listener;
    if (l.positionX) {
      l.positionX.value = p.x;
      l.positionY.value = p.y;
      l.positionZ.value = p.z;
      l.forwardX.value = f.x;
      l.forwardY.value = f.y;
      l.forwardZ.value = f.z;
      l.upX.value = 0;
      l.upY.value = 1;
      l.upZ.value = 0;
    } else {
      // Firefox still uses the older setters.
      l.setPosition(p.x, p.y, p.z);
      l.setOrientation(f.x, f.y, f.z, 0, 1, 0);
    }
  }

  /** Output bus for one cue; `pos` null means "at the listener's own head". */
  private bus(pos: Vec3 | null, gain: number, reach: number, wet: number, life: number): GainNode | null {
    const { ctx } = this;
    if (!ctx || ctx.state !== 'running' || this.voices > 56) return null;
    const g = ctx.createGain();
    g.gain.value = gain;
    this.voices++;
    setTimeout(() => {
      this.voices--;
      g.disconnect();
    }, life * 1000 + 200);
    let tail: AudioNode = g;
    if (pos) {
      const pan = ctx.createPanner();
      pan.panningModel = 'HRTF';
      pan.distanceModel = 'inverse';
      pan.refDistance = reach;
      pan.rolloffFactor = 1.4;
      pan.positionX.value = pos.x;
      pan.positionY.value = pos.y;
      pan.positionZ.value = pos.z;
      const air = ctx.createBiquadFilter();
      air.type = 'lowpass';
      const l = ctx.listener;
      const d = l.positionX ? Math.hypot(pos.x - l.positionX.value, pos.y - l.positionY.value, pos.z - l.positionZ.value) : 10;
      air.frequency.value = Math.max(900, 19000 * Math.exp(-d / 26));
      g.connect(air).connect(pan);
      tail = pan;
    }
    tail.connect(this.master);
    if (wet > 0) {
      const send = ctx.createGain();
      send.gain.value = wet;
      tail.connect(send).connect(this.wet);
    }
    return g;
  }
  private sample(key: string, out: AudioNode): boolean {
    const buf = this.samples.get(key);
    if (!buf || !this.ctx) return false;
    const s = this.ctx.createBufferSource();
    s.buffer = buf;
    s.connect(out);
    s.start();
    return true;
  }
  private burst(out: AudioNode, at: number, dur: number, gain: number, type: BiquadFilterType, freq: number, q = 0.8, to = freq): void {
    const ctx = this.ctx as AudioContext;
    const s = ctx.createBufferSource();
    s.buffer = this.noise;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.Q.value = q;
    const t = ctx.currentTime + at;
    f.frequency.setValueAtTime(freq, t);
    if (to !== freq) f.frequency.exponentialRampToValueAtTime(to, t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(gain, t);
    g.gain.exponentialRampToValueAtTime(0.0008, t + dur);
    s.connect(f).connect(g).connect(out);
    s.start(t, Math.random() * 1.5, dur + 0.02);
  }
  private tone(out: AudioNode, at: number, dur: number, gain: number, from: number, to: number, type: OscillatorType = 'sine'): void {
    const ctx = this.ctx as AudioContext;
    const o = ctx.createOscillator();
    o.type = type;
    const t = ctx.currentTime + at;
    o.frequency.setValueAtTime(from, t);
    o.frequency.exponentialRampToValueAtTime(Math.max(20, to), t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.003);
    g.gain.exponentialRampToValueAtTime(0.0008, t + dur);
    o.connect(g).connect(out);
    o.start(t);
    o.stop(t + dur + 0.02);
  }

  gunshot(w: WeaponId, pos: Vec3 | null): void {
    const v = GUN[w];
    if (!v) return;
    const out = this.bus(pos, v.gain * (pos ? 1.5 : 0.62), 9, 0.65, 1);
    if (!out || this.sample(`${WEAPONS[w].key}.fire`, out)) return;
    const r = 0.95 + Math.random() * 0.1;
    this.burst(out, 0, 0.028, 1.5, 'highpass', v.crack * r);
    this.burst(out, 0, 0.11, 1.5, 'bandpass', v.body * r, 0.6, v.body * 0.4);
    this.burst(out, 0.012, v.tail, 0.5, 'lowpass', 1900 * r, 0.5, 260);
    this.tone(out, 0, 0.12, 1.3, v.thump * r, 42);
    // Action cycling, only audible up close.
    if (!pos) {
      this.burst(out, 0.035, 0.02, 0.22, 'bandpass', 5200, 3);
      this.burst(out, 0.062, 0.016, 0.16, 'bandpass', 3600, 4);
    }
  }
  private click(out: AudioNode, at: number, f: number, g: number): void {
    this.burst(out, at, 0.022, g, 'bandpass', f, 5);
    this.burst(out, at + 0.003, 0.045, g * 0.6, 'bandpass', f * 0.42, 4);
  }
  reload(w: WeaponId, pos: Vec3 | null): void {
    const T = WEAPONS[w].reload;
    const out = this.bus(pos, pos ? 0.55 : 0.5, 2.2, 0.1, T + 0.2);
    if (!out || this.sample('reload', out)) return;
    this.click(out, T * 0.17, 2600, 0.7);
    this.burst(out, T * 0.2, 0.14, 0.14, 'bandpass', 1400, 1.5, 700);
    this.click(out, T * 0.6, 1700, 0.95);
    this.click(out, T * 0.63, 3100, 0.6);
    this.click(out, T * 0.81, 3500, 0.7);
    this.click(out, T * 0.88, 2300, 0.95);
  }
  draw(pos: Vec3 | null): void {
    const out = this.bus(pos, 0.3, 2, 0.05, 0.4);
    if (!out || this.sample('draw', out)) return;
    this.burst(out, 0, 0.13, 0.25, 'bandpass', 900, 1, 2400);
    this.click(out, 0.16, 3000, 0.5);
  }
  dry(): void {
    const out = this.bus(null, 0.4, 1, 0, 0.1);
    if (out) this.click(out, 0, 3800, 0.5);
  }
  swing(pos: Vec3 | null): void {
    const out = this.bus(pos, 0.4, 2, 0.05, 0.3);
    if (out) this.burst(out, 0, 0.17, 0.6, 'bandpass', 700, 1.6, 2600);
  }
  footstep(kind: Foot, pos: Vec3 | null, gain = 1): void {
    const out = this.bus(pos, (pos ? 0.95 : 0.22) * gain, 3.4, 0.12, 0.3);
    if (!out || this.sample(`step.${kind}`, out)) return;
    const r = 0.88 + Math.random() * 0.24;
    if (kind === 'metal') {
      this.tone(out, 0, 0.16, 0.22, 430 * r, 380 * r, 'triangle');
      this.tone(out, 0, 0.11, 0.12, 1130 * r, 1090 * r);
    }
    if (kind === 'wood') this.tone(out, 0, 0.09, 0.55, 190 * r, 95);
    this.tone(out, 0, 0.055, 0.55, 105 * r, 55);
    this.burst(out, 0, 0.05, kind === 'soft' ? 0.35 : 0.65, 'lowpass', 1500 * r, 0.6, 400);
    this.burst(out, 0.018, kind === 'soft' ? 0.13 : 0.06, 0.26, 'bandpass', 3600 * r, 0.7);
  }
  jump(pos: Vec3 | null): void {
    const out = this.bus(pos, pos ? 0.45 : 0.18, 3, 0.05, 0.3);
    if (out) this.burst(out, 0, 0.12, 0.45, 'bandpass', 800, 0.8, 1700);
  }
  land(pos: Vec3 | null, kind: Foot): void {
    this.footstep(kind, pos, 1.6);
  }
  bounce(pos: Vec3): void {
    const out = this.bus(pos, 0.6, 3, 0.15, 0.2);
    if (!out) return;
    this.tone(out, 0, 0.07, 0.5, 900, 620, 'triangle');
    this.click(out, 0, 2700, 0.5);
  }
  shell(pos: Vec3): void {
    const out = this.bus(pos, 0.1, 1.2, 0.05, 0.2);
    if (out) this.tone(out, 0, 0.09, 0.5, 4300 + Math.random() * 1500, 3900);
  }
  impact(pos: Vec3, kind: 'dust' | 'spark' | 'splinter'): void {
    const out = this.bus(pos, 0.55, 2.4, 0.15, 0.3);
    if (!out) return;
    this.burst(out, 0, 0.05, 0.8, 'bandpass', kind === 'dust' ? 1400 : 2600, 1, 500);
    if (kind === 'spark') this.tone(out, 0, 0.2, 0.3, 2100 + Math.random() * 900, 1500, 'triangle');
    if (kind === 'splinter') this.tone(out, 0, 0.06, 0.5, 320, 150);
  }
  /** A round passing close to the listener's head. */
  whizz(pos: Vec3): void {
    const out = this.bus(pos, 0.7, 2, 0, 0.2);
    if (out) this.burst(out, 0, 0.09, 0.9, 'bandpass', 5200, 3, 1700);
  }
  explosion(pos: Vec3, big: boolean): void {
    const out = this.bus(pos, big ? 3.4 : 2.1, big ? 26 : 13, 0.9, 3);
    if (!out || this.sample('explosion', out)) return;
    const k = big ? 2.1 : 1;
    this.burst(out, 0, 0.05, 1.6, 'highpass', 1800);
    this.burst(out, 0, 0.75 * k, 1.7, 'lowpass', 1500, 0.4, 70);
    this.tone(out, 0, 0.6 * k, 1.8, 95, 26);
    this.burst(out, 0.1, 1.2 * k, 0.4, 'lowpass', 520, 0.4, 90);
  }
  flashbang(pos: Vec3): void {
    const out = this.bus(pos, 1.7, 11, 0.8, 1);
    if (!out || this.sample('flashbang', out)) return;
    this.burst(out, 0, 0.22, 1.8, 'highpass', 1300);
    this.tone(out, 0, 0.16, 1, 240, 60);
  }
  smokePop(pos: Vec3): void {
    const out = this.bus(pos, 0.9, 5, 0.3, 2.4);
    if (!out || this.sample('smoke', out)) return;
    this.burst(out, 0, 0.09, 0.8, 'lowpass', 900);
    this.burst(out, 0.05, 2, 0.4, 'bandpass', 2300, 0.5, 900);
  }
  /** Ear ringing after a flash. */
  ring(seconds: number): void {
    const { ctx } = this;
    if (!ctx || seconds < 0.4 || ctx.currentTime < this.ringUntil) return;
    this.ringUntil = ctx.currentTime + seconds;
    const out = this.bus(null, 0.13, 1, 0, seconds);
    if (out) this.tone(out, 0, seconds, 0.5, 3900, 3850);
  }
  hit(head: boolean, kill: boolean): void {
    const out = this.bus(null, 0.42, 1, 0, 0.4);
    if (!out || this.sample(head ? 'headshot' : 'hit', out)) return;
    if (head) {
      this.tone(out, 0, 0.17, 0.75, 2350, 2150, 'triangle');
      this.tone(out, 0, 0.1, 0.3, 4700, 4300);
    } else this.burst(out, 0, 0.05, 0.75, 'bandpass', 1050, 1.6, 420);
    if (kill) this.tone(out, 0.05, 0.13, 0.45, 640, 960, 'triangle');
  }
  hurt(): void {
    const out = this.bus(null, 0.55, 1, 0, 0.3);
    if (!out) return;
    this.tone(out, 0, 0.12, 0.9, 170, 60);
    this.burst(out, 0, 0.07, 0.5, 'lowpass', 800);
  }
  beep(pos: Vec3, urgent: boolean): void {
    const out = this.bus(pos, 0.75, 7, 0.2, 0.2);
    if (!out || this.sample('bomb.beep', out)) return;
    this.tone(out, 0, 0.085, 0.6, urgent ? 2500 : 2050, urgent ? 2500 : 2050, 'square');
  }
  /** Short interface cue: two notes up for good news, down for bad, one for neutral. */
  cue(kind: 'win' | 'lose' | 'start' | 'buy' | 'refused' | 'planted'): void {
    const out = this.bus(null, 0.2, 1, 0.25, 1.4);
    if (!out) return;
    const notes = { win: [392, 523, 659], lose: [392, 330, 262], start: [330, 440], buy: [880], refused: [150], planted: [520, 520, 390] }[kind];
    notes.forEach((f, i) => this.tone(out, i * 0.13, kind === 'buy' || kind === 'refused' ? 0.07 : 0.42, 0.6, f, f, 'triangle'));
  }
}

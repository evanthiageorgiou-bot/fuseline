import { INTERP_TICKS, TICK_MS } from '../../shared/constants';
import { clamp, lerp, lerpAngle } from '../../shared/math';
import type { NetPlayer, NetProjectile, Snapshot } from '../../shared/net/protocol';

/** Buffers snapshots and blends remote entities a fixed delay behind the estimated server clock. */
export class Interpolation {
  private buffer: Snapshot[] = [];
  /** serverTick - localTick, smoothed. */
  private offset: number | null = null;
  jitter = 0;

  push(s: Snapshot, now: number): void {
    const sample = s.tick - now / TICK_MS;
    if (this.offset === null || Math.abs(sample - this.offset) > 24) {
      this.offset = sample;
      this.buffer = [];
    }
    const diff = sample - this.offset;
    this.jitter += (Math.abs(diff) - this.jitter) * 0.05;
    this.offset += diff * 0.04;
    this.buffer.push(s);
    if (this.buffer.length > 48) this.buffer.shift();
  }

  serverTick(now: number): number {
    return this.offset === null ? 0 : now / TICK_MS + this.offset;
  }
  /** The tick remote players are drawn at. Sent with every command so the server can rewind to it. */
  renderTick(now: number): number {
    return Math.max(0, this.serverTick(now) - INTERP_TICKS);
  }

  sample(tick: number): { players: NetPlayer[]; projectiles: NetProjectile[] } {
    const { buffer } = this;
    if (buffer.length === 0) return { players: [], projectiles: [] };
    let i = buffer.length - 1;
    while (i > 0 && buffer[i].tick > tick) i--;
    const a = buffer[i];
    const b = buffer[Math.min(i + 1, buffer.length - 1)];
    const t = b.tick > a.tick ? clamp((tick - a.tick) / (b.tick - a.tick), 0, 1) : 0;
    const players = a.players.map((p) => {
      const q = b.players.find((k) => k.id === p.id);
      // Respawns and teleports snap instead of sliding across the map.
      if (!q || Math.hypot(q.x - p.x, q.z - p.z) > 3) return p;
      return { ...q, flags: p.flags, x: lerp(p.x, q.x, t), y: lerp(p.y, q.y, t), z: lerp(p.z, q.z, t), yaw: lerpAngle(p.yaw, q.yaw, t), pitch: lerp(p.pitch, q.pitch, t), duck: lerp(p.duck, q.duck, t) };
    });
    const projectiles = a.projectiles.map((p) => {
      const q = b.projectiles.find((k) => k.id === p.id);
      return q ? { ...p, x: lerp(p.x, q.x, t), y: lerp(p.y, q.y, t), z: lerp(p.z, q.z, t) } : p;
    });
    return { players, projectiles };
  }
}

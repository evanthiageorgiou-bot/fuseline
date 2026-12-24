import type { MapDef } from '../../shared/map/schema';
import type { Vec3 } from '../../shared/math';

export interface Blip {
  x: number;
  z: number;
  yaw: number;
  color: string;
  kind: 'mate' | 'bomb' | 'enemy';
}
const SIZE = 184;
const PX = 5;
/** Metres from the centre to the edge of the radar. */
const RANGE = 25;

/** Player-up minimap. The level is drawn once from map data, then rotated each frame. */
export class Radar {
  readonly el = document.createElement('canvas');
  private readonly ctx: CanvasRenderingContext2D;
  private readonly plate: HTMLCanvasElement;

  constructor(private readonly map: MapDef) {
    const dpr = Math.min(2.5, window.devicePixelRatio * 1.3);
    this.el.width = this.el.height = SIZE * dpr;
    this.el.className = 'radar';
    this.ctx = this.el.getContext('2d') as CanvasRenderingContext2D;
    this.ctx.scale(dpr, dpr);
    this.plate = this.paint();
  }

  private paint(): HTMLCanvasElement {
    const { map } = this;
    const c = document.createElement('canvas');
    c.width = map.cols * map.cell * PX;
    c.height = map.rows * map.cell * PX;
    const g = c.getContext('2d') as CanvasRenderingContext2D;
    const X = (x: number): number => (x - map.origin.x) * PX;
    const Z = (z: number): number => (z - map.origin.z) * PX;
    map.layout.forEach((row, r) =>
      Array.from(row).forEach((ch, i) => {
        if (ch === '#') return;
        g.fillStyle = ch === 't' ? '#39464a' : '#56656a';
        g.fillRect(i * map.cell * PX, r * map.cell * PX, map.cell * PX + 0.5, map.cell * PX + 0.5);
      }),
    );
    for (const b of map.blocks) {
      if (b.building || !b.solid || b.id === 'ground' || b.pos.y - b.size.y / 2 > 1.9) continue;
      g.save();
      g.translate(X(b.pos.x), Z(b.pos.z));
      g.rotate(-b.yaw);
      g.fillStyle = b.shape === 'ramp' ? '#6d7e83' : b.size.y >= 1.9 && b.size.x * b.size.z > 10 ? '#7f9196' : '#a5b3b5';
      g.fillRect((-b.size.x / 2) * PX, (-b.size.z / 2) * PX, b.size.x * PX, b.size.z * PX);
      g.restore();
    }
    g.font = `600 ${PX * 5}px "Barlow Condensed", sans-serif`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    for (const [name, s] of Object.entries(map.sites)) {
      g.strokeStyle = g.fillStyle = 'rgba(232,176,74,.85)';
      g.lineWidth = 2;
      g.strokeRect(X(s.min.x), Z(s.min.z), (s.max.x - s.min.x) * PX, (s.max.z - s.min.z) * PX);
      g.fillText(name, X((s.min.x + s.max.x) / 2), Z((s.min.z + s.max.z) / 2));
    }
    return c;
  }

  draw(me: Vec3, yaw: number, blips: Blip[], selfColor: string): void {
    const { ctx: g, map } = this;
    const k = SIZE / 2 / RANGE;
    g.clearRect(0, 0, SIZE, SIZE);
    g.save();
    g.beginPath();
    g.arc(SIZE / 2, SIZE / 2, SIZE / 2 - 3, 0, 7);
    g.fillStyle = 'rgba(16,23,26,.8)';
    g.fill();
    g.clip();
    g.translate(SIZE / 2, SIZE / 2);
    g.rotate(yaw);
    g.save();
    g.scale(k / PX, k / PX);
    g.globalAlpha = 0.9;
    g.drawImage(this.plate, (map.origin.x - me.x) * PX, (map.origin.z - me.z) * PX);
    g.restore();
    // What the player can see.
    g.save();
    g.rotate(-yaw);
    const cone = g.createRadialGradient(0, 0, 4, 0, 0, SIZE * 0.42);
    cone.addColorStop(0, 'rgba(243,239,230,.34)');
    cone.addColorStop(1, 'rgba(243,239,230,0)');
    g.fillStyle = cone;
    g.beginPath();
    g.moveTo(0, 0);
    g.arc(0, 0, SIZE * 0.42, -Math.PI / 2 - 0.65, -Math.PI / 2 + 0.65);
    g.fill();
    g.restore();
    for (const b of blips) {
      let dx = (b.x - me.x) * k;
      let dz = (b.z - me.z) * k;
      const d = Math.hypot(dx, dz);
      const edge = SIZE / 2 - 11;
      if (d > edge) {
        dx *= edge / d;
        dz *= edge / d;
      }
      g.save();
      g.translate(dx, dz);
      g.fillStyle = b.color;
      g.strokeStyle = 'rgba(16,23,26,.9)';
      g.lineWidth = 2.5;
      if (b.kind === 'bomb') {
        g.rotate(Math.PI / 4 - yaw);
        g.strokeRect(-4, -4, 8, 8);
        g.fillRect(-4, -4, 8, 8);
      } else {
        g.rotate(-b.yaw);
        // Teammates point where they face; an enemy's facing is unknown.
        g.beginPath();
        g.arc(0, 0, 4.5, b.kind === 'mate' ? -0.5 : 0, b.kind === 'mate' ? Math.PI + 0.5 : 7);
        if (b.kind === 'mate') g.lineTo(0, -10);
        g.closePath();
        g.stroke();
        g.fill();
      }
      g.restore();
    }
    g.restore();
    g.strokeStyle = 'rgba(243,239,230,.55)';
    g.lineWidth = 2;
    g.beginPath();
    g.arc(SIZE / 2, SIZE / 2, SIZE / 2 - 3, 0, 7);
    g.stroke();
    // North, riding the rim.
    g.fillStyle = '#e8b04a';
    g.beginPath();
    g.arc(SIZE / 2 + Math.sin(yaw) * (SIZE / 2 - 4), SIZE / 2 - Math.cos(yaw) * (SIZE / 2 - 4), 4, 0, 7);
    g.fill();
    g.fillStyle = selfColor;
    g.beginPath();
    g.moveTo(SIZE / 2, SIZE / 2 - 8);
    g.lineTo(SIZE / 2 + 5, SIZE / 2 + 5);
    g.lineTo(SIZE / 2, SIZE / 2 + 2);
    g.lineTo(SIZE / 2 - 5, SIZE / 2 + 5);
    g.fill();
  }
}

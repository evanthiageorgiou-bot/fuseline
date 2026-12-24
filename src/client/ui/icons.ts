import { Mesh, Vector3 } from 'three/webgpu';
import { WeaponId, WEAPONS } from '../../shared/config/weapons';
import { createWeaponModel } from '../viewmodel/WeaponModels';
import { h } from './dom';

/** Hand-drawn 24 px glyphs, filled with the current text colour. */
const GLYPHS = {
  health: 'M9 3h6v6h6v6h-6v6H9v-6H3V9h6z',
  vest: 'M12 2l8 3v6c0 5.2-3.3 9-8 11-4.7-2-8-5.8-8-11V5z',
  helmet: 'M12 3c5.5 0 9 4 9 9.5V16h-7l-1.5-3H4v3H3v-3.5C3 7 6.5 3 12 3zM4.5 18H14l1.5 3H7z',
  head: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 2.5A7.5 7.5 0 1 1 12 19.5 7.5 7.5 0 0 1 12 4.5zM11 1h2v7h-2zM11 16h2v7h-2zM1 11h7v2H1zM16 11h7v2h-7zM12 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4z',
  wall: 'M3 4h8v4H3zM13 4h8v4h-8zM3 10h4v4H3zM9 10h6v4H9zM17 10h4v4h-4zM3 16h8v4H3zM13 16h8v4h-8z',
  kit: 'M7 2l2 7-1.5 2L5 9zM17 2l2 7-2.5 2L15 9zM12 9.5l3 3.5 4 8-3 1-4-7-4 7-3-1 4-8z',
  skull: 'M12 2c5 0 8.5 3.4 8.5 8 0 2.8-1.2 4.8-3 6.2V20h-3v-2h-1v2h-3v-2h-1v2h-3v-3.8c-1.8-1.4-3-3.4-3-6.2C3.5 5.4 7 2 12 2zM8.5 9a2 2 0 1 0 0 4 2 2 0 0 0 0-4zm7 0a2 2 0 1 0 0 4 2 2 0 0 0 0-4z',
} as const;
export type Glyph = keyof typeof GLYPHS;

const NS = 'http://www.w3.org/2000/svg';
export const glyph = (name: Glyph, title = ''): SVGSVGElement => {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', `glyph g-${name}`);
  if (title) svg.setAttribute('aria-label', title);
  else svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(NS, 'path');
  p.setAttribute('d', GLYPHS[name]);
  p.setAttribute('fill-rule', 'evenodd');
  svg.append(p);
  return svg;
};

const HEIGHT = 96;
const urls = new Map<WeaponId, string>();

/** Side view of the real weapon model, flat-shaded in white, so an icon always matches what is in the player's hands. */
const draw = (id: WeaponId): string => {
  const { root } = createWeaponModel(id, false);
  root.updateMatrixWorld(true);
  const tris: Array<{ p: number[]; depth: number; light: number }> = [];
  const [a, b, c, n] = [new Vector3(), new Vector3(), new Vector3(), new Vector3()];
  let [x0, x1, y0, y1] = [Infinity, -Infinity, Infinity, -Infinity];
  root.traverse((o) => {
    if (!(o instanceof Mesh) || !o.visible) return;
    const pos = o.geometry.getAttribute('position');
    const index = o.geometry.index;
    const count = index ? index.count : pos.count;
    for (let i = 0; i < count; i += 3) {
      [a, b, c].forEach((v, k) => v.fromBufferAttribute(pos, index ? index.getX(i + k) : i + k).applyMatrix4(o.matrixWorld));
      n.copy(b).sub(a).cross(new Vector3().copy(c).sub(a)).normalize();
      if (n.x < 0) continue;
      const p = [-a.z, a.y, -b.z, b.y, -c.z, c.y];
      for (let k = 0; k < 6; k += 2) {
        x0 = Math.min(x0, p[k]); x1 = Math.max(x1, p[k]);
        y0 = Math.min(y0, p[k + 1]); y1 = Math.max(y1, p[k + 1]);
      }
      tris.push({ p, depth: a.x + b.x + c.x, light: 0.52 + 0.38 * n.x + 0.24 * Math.max(0, n.y) });
    }
  });
  if (!tris.length) return '';
  tris.sort((p, q) => p.depth - q.depth);
  const k = Math.min((HEIGHT - 4) / (y1 - y0), 380 / (x1 - x0));
  const el = document.createElement('canvas');
  el.width = Math.ceil((x1 - x0) * k) + 4;
  el.height = Math.ceil((y1 - y0) * k) + 4;
  const g = el.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
  g.lineJoin = 'round';
  for (const t of tris) {
    const v = Math.round(Math.min(1, t.light) * 255);
    g.fillStyle = g.strokeStyle = `rgb(${v},${v},${v})`;
    g.beginPath();
    for (let i = 0; i < 6; i += 2) g.lineTo((t.p[i] - x0) * k + 2, (y1 - t.p[i + 1]) * k + 2);
    g.closePath();
    g.fill();
    g.stroke();
  }
  return el.toDataURL();
};
/** Draws the icons ahead of time, one per call to `pause`. Left until first use they would freeze the game when the buy menu opens. */
export const prepareIcons = async (pause: () => Promise<unknown>): Promise<void> => {
  for (const { id } of Object.values(WEAPONS)) {
    if (id === WeaponId.None) continue;
    weaponIcon(id);
    await pause();
  }
};
export const weaponIcon = (id: WeaponId): HTMLImageElement => {
  let url = urls.get(id);
  if (url === undefined) urls.set(id, (url = draw(id)));
  return h('img.gun', { src: url, alt: WEAPONS[id].name, 'data-weapon': WEAPONS[id].key });
};

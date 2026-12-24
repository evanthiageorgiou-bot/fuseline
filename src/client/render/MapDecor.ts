import { hash2, v3, type Vec3 } from '../../shared/math';
import type { MapDef } from '../../shared/map/schema';
import type { MeshBuilder, Tint } from './MapMesh';
import { hasWindow, wallSegments, WINDOW, type WallSegment } from './WallSegments';

const SHUTTERS: Tint[] = [[0.14, 0.42, 0.42], [0.2, 0.34, 0.5], [0.45, 0.24, 0.14], [0.3, 0.42, 0.3]];
const STONE: Tint = [0.95, 0.88, 0.76];
const IRON: Tint = [0.12, 0.13, 0.14];
const WHITE: Tint = [1, 1, 1];

type Local = (u: number, y: number, out: number) => Vec3;
type Put = (mat: Parameters<MeshBuilder['box']>[0], u: number, y: number, out: number, w: number, h: number, d: number, tint: Tint, bottom?: boolean) => void;

/** Reveal, frame and glass inside an opening already cut from the wall. */
const window = (mb: MeshBuilder, s: WallSegment, local: Local, tint: Tint): void => {
  const { y, depth: D } = WINDOW;
  const w = WINDOW.w / 2;
  const h = WINDOW.h / 2;
  const out = v3(-s.dc, 0, -s.dr);
  const along = v3(Math.cos(s.yaw), 0, -Math.sin(s.yaw));
  const minus = v3(-along.x, 0, -along.z);
  /** Panel parallel to the wall. */
  const pane = (mat: 'glass' | 'paint', u0: number, y0: number, u1: number, y1: number, d: number, t: Tint): void =>
    mb.quad(mat, local(u0, y0, -d), local(u1, y0, -d), local(u1, y1, -d), local(u0, y1, -d), out, t, 9, false);
  mb.probe = local(0, y, 0.35);
  const side: Tint = [0.6, 0.55, 0.47];
  mb.quad('plaster', local(-w, y - h, 0), local(-w, y - h, -D), local(-w, y + h, -D), local(-w, y + h, 0), along, side, 9, false);
  mb.quad('plaster', local(w, y - h, -D), local(w, y - h, 0), local(w, y + h, 0), local(w, y + h, -D), minus, side, 9, false);
  mb.quad('plaster', local(-w, y - h, 0), local(w, y - h, 0), local(w, y - h, -D), local(-w, y - h, -D), v3(0, 1, 0), side, 9, false);
  mb.quad('plaster', local(-w, y + h, -D), local(w, y + h, -D), local(w, y + h, 0), local(-w, y + h, 0), v3(0, -1, 0), side, 9, false);
  const wood: Tint = [tint[0] * 0.8, tint[1] * 0.8, tint[2] * 0.8];
  const F = 0.065;
  if ((s.seed >>> 9) % 4 === 0) {
    // Closed louvres: each slat tilts, so it catches light on its face and leaves a dark gap above.
    pane('paint', -w, y - h, w, y + h, D, [0.02, 0.02, 0.02]);
    const n = 11;
    for (let i = 0; i < n; i++) {
      const y0 = y - h + F + (i / n) * (h - F) * 2;
      const y1 = y0 + ((h - F) * 2 / n) * 0.86;
      for (const [a, b] of [[-w + F, -F / 2], [F / 2, w - F]]) {
        mb.quad('paint', local(a, y0, -0.07), local(b, y0, -0.07), local(b, y1, -0.115), local(a, y1, -0.115), v3(out.x * 0.8, 0.6, out.z * 0.8), tint, 9, false);
      }
    }
    for (const [a, b] of [[-w, -w + F], [-F / 2, F / 2], [w - F, w]]) pane('paint', a, y - h, b, y + h, 0.065, wood);
  } else {
    // Some panes are grey with dust or have a blind drawn down behind them.
    const dust = 0.8 + ((s.seed >>> 12) % 10) / 9;
    const blind = (s.seed >>> 15) % 3 === 0 ? 0.25 + ((s.seed >>> 18) % 5) * 0.12 : 0;
    pane('glass', -w, y - h, w, y + h - blind, D, [dust, dust, dust]);
    if (blind) pane('paint', -w, y + h - blind, w, y + h, D - 0.01, [0.34, 0.3, 0.23]);
    pane('paint', -F / 2.6, y - h, F / 2.6, y + h, D - 0.045, wood);
    pane('paint', -w, y + 0.12, w, y + 0.12 + F * 0.7, D - 0.045, wood);
  }
  for (const [a, b, c, d] of [[-w, y - h, -w + F, y + h], [w - F, y - h, w, y + h], [-w, y - h, w, y - h + F], [-w, y + h - F, w, y + h]]) pane('paint', a, b, c, d, D - 0.06, wood);
  mb.probe = null;
};

/** Parapets and rooftop equipment. Only near edges, where it can be seen from the street. */
const addRoofline = (map: MapDef, mb: MeshBuilder, s: WallSegment, local: Local, put: Put): void => {
  const { building: b, h, seed } = s;
  if (!b) return;
  const style = hash2(Math.round(b.pos.x * 3), Math.round(b.pos.z * 5));
  const edge = local(0, h + 1.2, 0.3);
  mb.probe = edge;
  if (style % 3 === 0) put('plaster', 0, h + 0.2, -0.06, map.cell, 0.4, 0.2, STONE);
  if (style % 3 === 1 && s.along % 2 === 0) {
    // Pipe railing.
    for (const u of [-1, 0]) put('paint', u, h + 0.42, -0.08, 0.04, 0.84, 0.04, IRON, false);
    for (const y of [0.45, 0.82]) put('paint', 0, h + y, -0.08, map.cell, 0.035, 0.035, IRON);
  }
  const inside = (out: number, pad: number): Vec3 | null => {
    const p = local(0, h, out);
    return Math.abs(p.x - b.pos.x) < b.size.x / 2 - pad && Math.abs(p.z - b.pos.z) < b.size.z / 2 - pad ? p : null;
  };
  const pick = hash2(s.r * 11 + s.dc, s.c * 17 + s.dr) % 23;
  const tank = pick < 2 ? inside(-1.25, 0.9) : null;
  if (tank) {
    const rust: Tint = seed % 2 ? [0.42, 0.24, 0.14] : [0.46, 0.45, 0.42];
    for (const [i, j] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) mb.box('paint', v3(tank.x + i * 0.55, h + 0.5, tank.z + j * 0.55), v3(0.08, 1, 0.08), 0, IRON, { seg: 9 });
    mb.box('wood', v3(tank.x, h + 1.03, tank.z), v3(1.5, 0.08, 1.5), 0, [0.7, 0.66, 0.6], { seg: 9, bottom: true });
    mb.round('corrugated', v3(tank.x, h + 1.8, tank.z), 0.72, 1.45, rust, false, undefined, 14, 1);
    mb.round('paint', v3(tank.x, h + 2.72, tank.z), 0.8, 0.4, [0.2, 0.2, 0.2], true, undefined, 14, 1);
  } else if (pick < 5) {
    // Aerial with a guy wire's worth of clutter around it.
    const p = inside(-0.7, 0.2);
    if (p) {
      const H = 2.4 + (seed % 4) * 0.45;
      mb.box('paint', v3(p.x, h + H / 2, p.z), v3(0.045, H, 0.045), 0, IRON, { seg: 9 });
      mb.box('paint', v3(p.x, h + H - 0.15, p.z), v3(1.3, 0.025, 0.025), 0.4, IRON, { seg: 9, bottom: true });
      for (let i = 0; i < 5; i++) {
        const u = (i - 2) * 0.26;
        mb.box('paint', v3(p.x + Math.cos(0.4) * u, h + H - 0.15, p.z - Math.sin(0.4) * u), v3(0.018, 0.018, 0.75 - i * 0.09), 0.4, IRON, { seg: 9, bottom: true });
      }
    }
  } else if (pick < 8) {
    const p = inside(-0.8, 0.5);
    if (p) {
      // Vent stack with a rain hood.
      mb.round('corrugated', v3(p.x, h + 0.75, p.z), 0.2, 1.5, [0.5, 0.49, 0.46], false, undefined, 10, 1);
      mb.round('paint', v3(p.x, h + 1.66, p.z), 0.34, 0.2, [0.24, 0.24, 0.23], true, undefined, 10, 1);
    }
  } else if (pick < 10) {
    const p = inside(-0.95, 0.8);
    if (p) {
      // Rooftop condenser on a plinth.
      mb.box('concrete', v3(p.x, h + 0.2, p.z), v3(1.5, 0.4, 1.1), s.yaw, WHITE, { seg: 9 });
      mb.box('paint', v3(p.x, h + 0.88, p.z), v3(1.25, 0.95, 0.85), s.yaw, [0.52, 0.51, 0.47], { seg: 9 });
      for (const k of [-0.3, 0.3]) mb.box('paint', v3(p.x + Math.cos(s.yaw) * k - s.dc * 0.43, h + 0.9, p.z - Math.sin(s.yaw) * k - s.dr * 0.43), v3(0.48, 0.66, 0.02), s.yaw, [0.06, 0.06, 0.065], { seg: 9 });
    }
  }
  mb.probe = null;
};

/**
 * Non-colliding architectural trim generated from the layout: plinths, cornices, recessed windows, doors, pipes,
 * lamps, parapets and rooftop equipment. Visual only, and always flush to a wall so it cannot mislead a player about cover.
 */
export const addDecor = (map: MapDef, mb: MeshBuilder, place: (kind: 'shutter' | 'lamp' | 'cabinet', at: Vec3, facing: number) => boolean = () => false): void => {
  const { cell } = map;
  for (const s of wallSegments(map)) {
    const { dc, dr, x: wx, z: wz, h, yaw, seed, along, kind } = s;
    const ax = Math.cos(yaw);
    const az = -Math.sin(yaw);
    /** Local frame: `u` along the wall, `out` from it. */
    const local = (u: number, y: number, out: number): Vec3 => v3(wx + ax * u - dc * out, y, wz + az * u - dr * out);
    const put = (mat: Parameters<MeshBuilder['box']>[0], u: number, y: number, out: number, w: number, hh: number, d: number, tint: Tint, bottom = true): void =>
      mb.box(mat, local(u, y, out), v3(w, hh, d), yaw, tint, { seg: 2, bottom });
    // Raised walkways hide the plinth there; elsewhere it grounds the wall.
    put('concrete', 0, 0.2, 0.03, cell, 0.4, 0.06, WHITE, false);
    if (s.floor === 't') continue;
    put('plaster', 0, h - 0.14, 0.09, cell + 0.18, 0.28, 0.18, STONE);
    put('plaster', 0, h - 0.36, 0.05, cell, 0.12, 0.1, STONE);

    if (hasWindow(s)) {
      const y = WINDOW.y;
      const tint = SHUTTERS[hash2(Math.round(h * 10), dc * 3 + dr) % SHUTTERS.length];
      window(mb, s, local, tint);
      put('plaster', 0, y - 0.72, 0.08, 1.15, 0.1, 0.18, STONE);
      put('plaster', 0, y + 0.72, 0.05, 1.1, 0.14, 0.12, STONE);
      if (kind < 4) {
        for (const k of [-1, 1]) {
          put('paint', k * 0.69, y, 0.05, 0.46, 1.36, 0.05, tint);
          for (let i = 0; i < 6; i++) put('paint', k * 0.69, y - 0.5 + i * 0.2, 0.085, 0.36, 0.05, 0.03, tint);
        }
      }
      if (kind === 5) {
        put('paint', 0, y - 0.95, 0.32, 1.5, 0.05, 0.6, IRON);
        for (let i = -3; i <= 3; i++) put('paint', i * 0.24, y - 0.5, 0.6, 0.025, 0.9, 0.025, IRON);
        put('paint', 0, y - 0.05, 0.6, 1.5, 0.04, 0.04, IRON);
      }
    } else if (along % 2 === 0 && h > 6 && kind === 6) {
      put('paint', 0.6, h / 2, 0.09, 0.09, h - 0.6, 0.09, [0.4, 0.38, 0.34]);
      for (const py of [1, 2.8, 4.6]) put('paint', 0.6, py, 0.06, 0.16, 0.06, 0.12, IRON);
    } else if (along % 2 === 0 && kind === 7) {
      // Split air conditioner on brackets, well above head height.
      mb.probe = local(0, 4.6, 0.6);
      put('paint', 0, 4.6, 0.22, 0.84, 0.58, 0.32, [0.6, 0.58, 0.52]);
      put('paint', -0.12, 4.6, 0.385, 0.46, 0.46, 0.02, [0.07, 0.07, 0.075]);
      for (let i = -2; i <= 2; i++) put('paint', -0.12, 4.6 + i * 0.085, 0.4, 0.46, 0.014, 0.012, [0.45, 0.44, 0.4]);
      for (const k of [-0.32, 0.32]) put('paint', k, 4.27, 0.2, 0.04, 0.05, 0.4, IRON);
      put('paint', 0.36, 5.3 + (h - 6) / 2, 0.03, 0.035, h - 5.2, 0.035, [0.5, 0.48, 0.44]);
      mb.probe = null;
    }
    // Models are centred on the wall and sunk into it, so nothing sticks out far enough to look like cover.
    if (along % 4 === 1 && kind >= 8) place('lamp', local(0, 3.1, 0.005), yaw);
    if (along % 5 === 2 && kind === 5) place('cabinet', local(0.4, 0.02, -0.02), yaw);
    // Doors sit flat in the wall at ground level.
    if (kind === 7 && along % 3 === 0 && s.floor === '.' && place('shutter', local(0, 0, 0), yaw)) {
      put('concrete', 0, 2.47, 0.06, 1.4, 0.16, 0.2, WHITE);
      for (const k of [-1, 1]) put('concrete', k * 0.62, 1.2, 0.05, 0.16, 2.4, 0.18, WHITE);
    } else if (kind === 7 && along % 3 === 0 && s.floor === '.') {
      put('paint', 0, 1.12, 0.03, 1.1, 2.24, 0.06, SHUTTERS[(seed >>> 6) % SHUTTERS.length]);
      put('plaster', 0, 2.34, 0.06, 1.5, 0.18, 0.12, STONE);
      for (const k of [-1, 1]) put('plaster', k * 0.64, 1.12, 0.05, 0.16, 2.24, 0.1, STONE);
      put('paint', 0.4, 1.08, 0.08, 0.04, 0.14, 0.06, IRON);
    }
    addRoofline(map, mb, s, local, put);
  }

  for (const l of map.lamps) {
    mb.box('paint', v3(l.pos.x, l.pos.y + 0.18, l.pos.z), v3(0.26, 0.16, 0.26), 0, IRON, { bottom: true });
  }
  for (const l of map.ladders) {
    const x = (l.min.x + l.max.x) / 2;
    const z = l.min.z + 0.12;
    const h = l.max.y + 0.05;
    for (const s of [-1, 1]) mb.box('paint', v3(x + s * 0.28, h / 2 + 0.35, z), v3(0.05, h + 0.7, 0.05), 0, [0.62, 0.46, 0.18]);
    for (let y = 0.3; y < h; y += 0.3) mb.box('paint', v3(x, y, z), v3(0.54, 0.035, 0.035), 0, [0.62, 0.46, 0.18], { bottom: true });
  }
  // Truck details, kept within a few centimetres of the collision boxes. The cab faces -X.
  const RUBBER: Tint = [0.05, 0.05, 0.055];
  const CHROME: Tint = [0.42, 0.42, 0.4];
  for (const b of map.blocks) {
    const { x, y, z } = b.pos;
    const s = b.size;
    const part = (mat: Parameters<MeshBuilder['box']>[0], px: number, py: number, pz: number, sx: number, sy: number, sz: number, tint: Tint, turn = false): void =>
      mb.box(mat, v3(x + px, y + py, z + pz), v3(sx, sy, sz), 0, tint, { seg: 2, bottom: true, turn });
    if (b.prop === 'truck_cab') {
      const front = -s.x / 2;
      part('glass', front, s.y * 0.2, 0, 0.03, s.y * 0.34, s.z * 0.84, WHITE);
      part('paint', front - 0.01, s.y * 0.2, 0, 0.03, s.y * 0.36, 0.04, RUBBER);
      part('paint', front, -s.y * 0.17, 0, 0.05, s.y * 0.2, s.z * 0.56, RUBBER);
      for (let i = 0; i < 4; i++) part('paint', front - 0.02, -s.y * 0.24 + i * 0.09, 0, 0.03, 0.03, s.z * 0.54, CHROME);
      part('paint', front - 0.03, -s.y * 0.41, 0, 0.12, 0.2, s.z * 1.02, CHROME);
      for (const k of [-1, 1]) {
        part('salt', front, -s.y * 0.17, k * s.z * 0.38, 0.06, 0.2, 0.24, [1, 0.95, 0.8]);
        part('glass', -0.1, s.y * 0.2, (k * s.z) / 2, s.x * 0.5, s.y * 0.32, 0.03, WHITE);
        part('paint', -0.1, s.y * 0.02, (k * s.z) / 2, s.x * 0.62, 0.03, 0.025, RUBBER);
        part('paint', s.x * 0.12, -s.y * 0.06, (k * s.z) / 2, 0.16, 0.035, 0.05, CHROME);
        mb.wheel(v3(x, 0.36, z + k * (s.z / 2 - 0.08)), 0.36, 0.24, k);
        part('paint', 0, -s.y * 0.38, (k * s.z) / 2, 0.95, 0.24, 0.05, RUBBER);
        part('paint', -s.x * 0.44, s.y * 0.2, k * (s.z / 2 + 0.07), 0.05, 0.3, 0.14, RUBBER);
      }
    }
    if (b.prop === 'truck_bed') {
      // Planked sides between steel posts, with a steel deck edge.
      for (const k of [-1, 1]) {
        part('paint', 0, -s.y * 0.44, (k * s.z) / 2, s.x, s.y * 0.13, 0.05, RUBBER);
        part('paint', 0, s.y * 0.47, (k * s.z) / 2, s.x + 0.04, 0.06, 0.05, CHROME);
        for (let i = 0; i <= 4; i++) part('paint', (i / 4 - 0.5) * (s.x - 0.08), 0, (k * s.z) / 2, 0.08, s.y, 0.06, RUBBER);
        part('paint', (k * s.x) / 2, s.y * 0.47, 0, 0.05, 0.06, s.z, CHROME);
        part('paint', (k * s.x) / 2, -s.y * 0.44, 0, 0.05, s.y * 0.13, s.z, RUBBER);
      }
      part('paint', s.x / 2 + 0.01, -s.y * 0.43, s.z * 0.4, 0.05, 0.1, 0.2, [0.5, 0.04, 0.03]);
      part('paint', s.x / 2 + 0.01, -s.y * 0.43, -s.z * 0.4, 0.05, 0.1, 0.2, [0.5, 0.04, 0.03]);
    }
  }
  // Wheels under the flatbed and carts.
  for (const b of map.blocks) {
    if (b.prop !== 'truck_bed' && b.prop !== 'cart') continue;
    const low = b.pos.y - b.size.y / 2 < 0.2;
    if (low) continue;
    for (const sx of [-0.36, 0.36]) {
      for (const sz of [-1, 1]) mb.wheel(v3(b.pos.x + b.size.x * sx, 0.36, b.pos.z + sz * (b.size.z / 2 - 0.13)), 0.36, 0.24, sz);
    }
  }
};

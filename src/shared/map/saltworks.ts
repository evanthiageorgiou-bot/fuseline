import type { SurfaceId } from '../config/surfaces';
import { norm, v3 } from '../math';
import { compileLayout } from './layout';
import type { Block, BlockShape, Ladder, MapDef, Spawn, Zone } from './schema';

/*
 * "Saltworks": an original three-lane bomb map. North is -Z.
 * '#' building mass, '.' paved yard, 'a' A-site tile, 'b' B-site concrete, 't' covered tunnel.
 * One cell is 2 x 2 m.
 */
const CELL = 2;
const n = (ch: string, count: number): string => ch.repeat(count);
const SPLIT = `${n('#', 4)}ttt${n('#', 8)}`;
const LAYOUT: string[] = [
  n('#', 36),
  ...Array(2).fill(`#${n('b', 9)}###${n('.', 10)}###${n('a', 9)}#`),
  ...Array(2).fill(`#${n('b', 9)}${n('.', 16)}${n('a', 9)}#`),
  ...Array(2).fill(`#${n('b', 9)}###${n('.', 10)}###${n('a', 9)}#`),
  ...Array(2).fill(`#${n('b', 9)}#####${n('.', 6)}#####${n('a', 9)}#`),
  ...Array(2).fill(`#${n('b', 9)}${n('.', 11)}#####${n('a', 9)}#`),
  ...Array(2).fill(`${SPLIT}......#####..###....#`),
  `${SPLIT}##..#######..###....#`,
  ...Array(2).fill(`${SPLIT}......#####..###....#`),
  ...Array(2).fill(`${SPLIT}.............#......#`),
  `${SPLIT}......########......#`,
  ...Array(2).fill(`####${n('t', 11)}......########....###`),
  ...Array(8).fill(`${SPLIT}......########....###`),
  ...Array(3).fill(`###${n('.', 32)}#`),
  ...Array(4).fill(`${n('#', 12)}${n('.', 12)}${n('#', 12)}`),
  n('#', 36),
];
const COLS = 36;
const ROWS = LAYOUT.length;
const OX = (-COLS * CELL) / 2;
const OZ = (-ROWS * CELL) / 2;

const props: Block[] = [];
let serial = 0;
interface Opt {
  y?: number;
  yaw?: number;
  shape?: BlockShape;
  prop?: string;
}
/** x/z are the centre, y is the underside. */
const put = (surface: SurfaceId, x: number, z: number, w: number, h: number, d: number, o: Opt = {}): void => {
  props.push({
    id: `p${serial++}`, shape: o.shape ?? 'box', pos: v3(x, (o.y ?? 0) + h / 2, z), size: v3(w, h, d), yaw: o.yaw ?? 0, surface,
    visible: true, solid: true, building: false, ...(o.prop ? { prop: o.prop } : {}),
  });
};
const crate = (x: number, z: number, s = 1.2, y = 0, yaw = 0): void => put('wood', x, z, s, s, s, { y, yaw, prop: 'crate' });
const barrel = (x: number, z: number, y = 0): void => put('metal', x, z, 0.62, 0.95, 0.62, { y, shape: 'cylinder', prop: 'barrel' });
const saltPile = (x: number, z: number, r: number, h: number): void => put('salt', x, z, r * 2, h, r * 2, { shape: 'cone' });
/** `yaw` 0 climbs toward +Z, PI/2 climbs toward +X. */
const ramp = (s: SurfaceId, x: number, z: number, w: number, h: number, d: number, yaw: number, y = 0): void =>
  put(s, x, z, w, h, d, { y, yaw, shape: 'ramp' });

// --- A: raised catwalk from mid ("short"), platform into the site, stairs down -------------------------------
ramp('concrete', 8, -3, 4, 2, 4, Math.PI / 2);
put('concrete', 15, -3, 10, 2, 4);
put('concrete', 18, -13, 4, 2, 16);
put('concrete', 21, -18, 2, 2, 6);
for (let i = 0; i < 8; i++) put('concrete', 22.25 + i * 0.5, -17, 0.5, 2 - i * 0.25, 3);
put('plaster', 21.9, -20.2, 0.2, 0.9, 1.6, { y: 2 });
crate(17, -16.5, 1.2, 2);
crate(27, -26, 1.6);
crate(28.7, -26.1, 1.6);
crate(27.9, -26, 1.2, 1.6, 0.2);
crate(23.2, -31.5, 1.6, 0, 0.12);
crate(31.8, -20.5, 1.3);
crate(31.8, -21.9, 1.3, 0, 0.1);
put('metal', 30.6, -32.6, 5, 2.4, 2.3, { prop: 'container' });
barrel(24.6, -22.3);
barrel(25.3, -22.7);
put('concrete', 20, -30.5, 0.4, 1.15, 3.2, { prop: 'barrier' });
// --- Long A: thin double doorway, corner cover -----------------------------------------------------------------
put('plaster', 23.2, 6, 2.4, 4, 0.35);
put('plaster', 28.8, 6, 2.4, 4, 0.35);
put('plaster', 26, 6, 3.2, 1.2, 0.35, { y: 2.8 });
put('wood', 24.95, 6.7, 0.1, 2.7, 1.3, { yaw: 0.35 });
put('wood', 27.05, 6.7, 0.1, 2.7, 1.3, { yaw: -0.35 });
crate(28.8, 13, 1.4);
crate(28.9, 14.5, 1.2, 0, 0.15);
barrel(23, 17);
crate(32.8, -3.8, 1.5);
crate(27, -9.5, 1.4, 0, 0.1);
put('metal', 33, -10.5, 1.4, 1.3, 3.2, { prop: 'cart' });
// --- Mid: wallbangable wooden doors, crates ----------------------------------------------------------------------
put('wood', -1.35, -10.4, 1.3, 2.8, 0.12);
put('wood', 1.35, -9.6, 1.3, 2.8, 0.12);
put('plaster', 0, -10, 4, 2.6, 2, { y: 2.8 });
crate(-4.9, -2, 1.5);
crate(-4.9, -3.6, 1.3, 0, 0.08);
crate(-4.9, -2.3, 1.1, 1.5, 0.3);
crate(4.8, 8.6, 1.5);
barrel(3.6, 9.1);
put('concrete', 0, 14, 3.4, 1.05, 0.5, { prop: 'barrier' });
crate(-4.8, 15.8, 1.4, 0, 0.1);
put('concrete', 0, -15.5, 2.6, 1.1, 0.5, { prop: 'barrier' });
crate(4.9, -20, 1.4);
// --- B: tunnels, ladder deck, truck --------------------------------------------------------------------------------
put('concrete', -25, 3, 6.4, 0.4, 36, { y: 3.2 });
put('concrete', -14, 3, 16.4, 0.4, 4, { y: 3.2 });
crate(-23, 10, 1.3);
crate(-27, -6, 1.3, 0, 0.1);
crate(-27.2, -4.6, 1.1);
crate(-12, 4, 1.2);
put('concrete', -31, -33.3, 6, 3, 3.4);
put('plaster', -28.2, -32.1, 0.25, 0.9, 1, { y: 3 });
crate(-25, -25.5, 1.7);
crate(-23.3, -25.4, 1.5, 0, 0.1);
crate(-25, -25.5, 1.3, 1.7, 0.2);
crate(-30.6, -21, 1.5, 0, -0.1);
put('metal', -20, -31.8, 4.6, 1.1, 2.1, { y: 0.35, prop: 'truck_bed' });
put('metal', -23.2, -31.8, 1.7, 1.9, 2, { y: 0.35, prop: 'truck_cab' });
put('metal', -21, -31.8, 5, 0.35, 1.5);
barrel(-17, -20.6);
barrel(-17.6, -21.2);
put('wood', -26.7, -14.4, 2.4, 2, 0.1);
put('concrete', -18.5, -25, 0.45, 1.1, 3, { prop: 'barrier' });
// --- CT spawn and connectors ---------------------------------------------------------------------------------------------
put('plaster', 13, -29, 1.6, 2, 4, { y: 3.8 });
put('plaster', -13, -29, 1.6, 2, 4, { y: 3.8 });
saltPile(7.6, -32.8, 2, 1.7);
crate(-8.6, -24.4, 1.4);
put('plaster', -11, -17, 1.2, 2, 4, { y: 3.4 });
// --- T spawn -------------------------------------------------------------------------------------------------------------------
saltPile(-8.8, 32, 2.6, 2.2);
saltPile(-5.6, 33.3, 1.5, 1.2);
crate(9.5, 33, 1.5);
crate(9.6, 31.4, 1.2, 0, 0.2);
put('metal', 10, 25, 4.8, 1.5, 2.1, { prop: 'car' });
crate(-15, 21.9, 1.4);
crate(20, 26, 1.4);
crate(20, 26, 1.1, 1.4, 0.3);

const zone = (id: string, x0: number, z0: number, x1: number, z1: number, y0 = -1, y1 = 8): Zone => ({ id, min: v3(x0, y0, z0), max: v3(x1, y1, z1) });
const ladders: Ladder[] = [{ min: v3(-32.4, 0, -31.62), max: v3(-31.4, 3.05, -31.15), normal: v3(0, 0, 1) }];

const line = (x0: number, z0: number, dx: number, dz: number, yaw: number): Spawn[] =>
  Array.from({ length: 5 }, (_, i) => ({ pos: v3(x0 + dx * i, 0.03, z0 + dz * i), yaw }));

export const SALTWORKS: MapDef = {
  name: 'Saltworks',
  cols: COLS,
  rows: ROWS,
  cell: CELL,
  origin: { x: OX, z: OZ },
  layout: LAYOUT,
  blocks: [...compileLayout(LAYOUT, CELL, OX, OZ), ...props],
  ladders,
  sites: { A: zone('A', 22, -33, 34, -20.5, -1, 1.2), B: zone('B', -32, -30.5, -19, -18, -1, 1.2) },
  callouts: [
    zone('A Site', 16, -35, 34, -15),
    zone('B Site', -34, -35, -16, -15),
    zone('CT Spawn', -10, -35, 10, -23),
    zone('CT Mid', -6, -23, 6, -11),
    zone('B Doors', -16, -19, -6, -15),
    zone('B Link', -16, -31, -10, -27),
    zone('A Link', 10, -31, 16, -27),
    zone('Mid Doors', -6, -11, 6, -8),
    zone('Mid', -6, -8, 6, 17),
    zone('Short', 6, -21, 20, -1),
    zone('Long', 22, -15, 34, 21),
    zone('Lower Tunnel', -22, 1, -6, 5),
    zone('Tunnels', -28, -15, -22, 21),
    zone('T Spawn', -12, 27, 12, 35),
    zone('T Yard', -30, 17, 34, 27),
  ],
  spawnsT: line(-4, 29.5, 2, 0, 0),
  spawnsCT: line(-4, -30, 2, 0, Math.PI),
  lamps: [
    { pos: v3(-25, 2.9, -9), color: [1, 0.72, 0.4], intensity: 19 },
    { pos: v3(-25, 2.9, 3), color: [1, 0.72, 0.4], intensity: 19 },
    { pos: v3(-25, 2.9, 15), color: [1, 0.72, 0.4], intensity: 19 },
    { pos: v3(-14, 2.9, 3), color: [1, 0.72, 0.4], intensity: 15 },
  ],
  sunDir: norm(v3(-0.52, 0.74, 0.42)),
};

import { norm, v3 } from '../math';
import { line, MapKit, zone } from './kit';
import { compileLayout } from './layout';
import type { MapDef } from './schema';

/*
 * "Drydock": an original bomb map around a workshop block. North is -Z.
 * West: a covered shed leading to A. East: an open container lane leading to B. The middle splits around the workshop,
 * and one cross passage behind it joins all four routes.
 * '#' building mass, '.' paved yard, 'a' A-site tile, 'b' B-site concrete, 't' covered shed. One cell is 2 x 2 m.
 */
const CELL = 2;
const rows = (count: number, row: string): string[] => Array<string>(count).fill(row);
const LAYOUT: string[] = [
  ...rows(1, '####################################'),
  ...rows(2, '#aaaaaaaaaa####........####bbbbbbbb#'),
  ...rows(2, '#aaaaaaaaaa................bbbbbbbb#'),
  ...rows(4, '#aaaaaaaaaa####........####bbbbbbbb#'),
  ...rows(2, '####....#######..####..####...######'),
  ...rows(2, '##......##.......####.....##......##'),
  ...rows(2, '##...............####.............##'),
  ...rows(6, '##tttttt##.......####.....##......##'),
  ...rows(2, '##......##...............###......##'),
  ...rows(2, '##......####...........#####......##'),
  ...rows(4, '##......######.......#######......##'),
  ...rows(3, '##................................##'),
  ...rows(3, '##########................##########'),
  ...rows(1, '####################################'),
];
const COLS = 36;
const ROWS = LAYOUT.length;
const OX = (-COLS * CELL) / 2;
const OZ = (-ROWS * CELL) / 2;
const QUARTER = Math.PI / 2;

const k = new MapKit();
// --- A: timber yard at the end of the shed ------------------------------------------------------------------------
k.crate(-25, -27, 1.7);
k.crate(-23.3, -27.1, 1.5, 0, 0.1);
k.crate(-25, -27, 1.3, 1.7, 0.2);
k.put('metal', -30.6, -32.6, 5, 2.4, 2.3, { prop: 'container' });
k.crate(-32.8, -20, 1.4, 0, -0.1);
k.crate(-32.9, -21.5, 1.2);
k.barrel(-15.2, -20);
k.barrel(-15.8, -20.6);
k.put('concrete', -18.5, -29, 0.45, 1.1, 3, { prop: 'barrier' });
k.crate(-18.6, -19.2, 1.5, 0, 0.1);
k.crate(-16, -32.8, 1.4);
// South door: a double doorway in a thin wall that rounds go through.
k.put('plaster', -26.8, -16, 2.4, 4, 0.35);
k.put('plaster', -21.2, -16, 2.4, 4, 0.35);
k.put('plaster', -24, -16, 3.2, 1.2, 0.35, { y: 2.8 });
k.put('wood', -25.05, -15.3, 0.1, 2.7, 1.3, { yaw: 0.35 });
// --- Shed ------------------------------------------------------------------------------------------------------------
k.put('concrete', -26, 0, 12.4, 0.4, 12, { y: 3.2 });
k.crate(-30.8, 1, 1.5);
k.crate(-29.3, 1.1, 1.2, 0, 0.12);
k.crate(-21.3, -3, 1.4);
k.put('metal', -26, -1, 1.4, 1.3, 3.2, { prop: 'cart' });
k.crate(-31, -9.2, 1.5, 0, 0.1);
k.barrel(-21, -12.8);
k.crate(-21.2, 14, 1.5);
k.crate(-21.3, 15.5, 1.2, 0, -0.15);
k.put('concrete', -28, 11, 3.4, 1.05, 0.5, { prop: 'barrier' });
// --- Middle: workshop alleys -------------------------------------------------------------------------------------------
k.put('plaster', -4, -16, 4, 2.4, 2, { y: 3 });
k.put('plaster', 8, -16, 4, 2.4, 2, { y: 3 });
k.put('wood', -5.35, -15.4, 1.3, 2.8, 0.12);
k.crate(-10.5, -3, 1.5);
k.crate(-10.4, -1.4, 1.2, 0, 0.2);
k.crate(-3, -12.8, 1.3);
k.put('plaster', -18, -8, 4, 2, 1.2, { y: 3.2 });
k.put('wood', 12.6, 0.5, 3, 2.3, 0.12);
k.crate(7, -3.5, 1.4, 0, 0.1);
k.barrel(14.9, -12.6);
k.put('metal', -4, 8.5, 5, 2.4, 2.3, { prop: 'container' });
k.put('metal', 6.4, 12, 5, 2.4, 2.3, { prop: 'container' });
k.crate(-7.2, 20.6, 1.4);
k.put('concrete', 2.5, 19, 3, 1.05, 0.5, { prop: 'barrier' });
// --- East lane: containers, no roof -----------------------------------------------------------------------------------
k.put('metal', 23, -2, 5, 2.4, 2.3, { yaw: QUARTER, prop: 'container' });
k.put('metal', 29.4, 6.4, 5, 2.4, 2.3, { prop: 'container' });
k.crate(26.2, 6.2, 1.3, 0, 0.1);
k.crate(31, -9.4, 1.5);
k.crate(30.9, -11, 1.2, 0, 0.15);
k.put('concrete', 23.5, 14.5, 3.2, 1.05, 0.5, { prop: 'barrier' });
k.crate(31.1, 19, 1.4);
// --- B: slipway with a raised loading deck ----------------------------------------------------------------------------
k.put('concrete', 32, -25, 4, 1.2, 12);
k.ramp('concrete', 28.5, -21, 3, 1.2, 3, QUARTER);
k.crate(32.9, -28.5, 1.3, 1.2);
k.crate(31, -20.3, 1.1, 1.2, 0.1);
k.crate(24.6, -25, 1.7);
k.crate(26.3, -25.1, 1.4, 0, 0.1);
k.crate(24.6, -25, 1.2, 1.7, 0.25);
k.put('metal', 25.4, -31.8, 4.6, 1.1, 2.1, { y: 0.35, prop: 'truck_bed' });
k.put('metal', 22.2, -31.8, 1.7, 1.9, 2, { y: 0.35, prop: 'truck_cab' });
k.put('metal', 24.4, -31.8, 5, 0.35, 1.5);
k.barrel(18.8, -19);
k.barrel(19.4, -18.7);
k.put('concrete', 20.6, -23.5, 0.45, 1.1, 3, { prop: 'barrier' });
k.put('plaster', 21, -16, 6, 2, 1.6, { y: 3.4 });
// --- Defenders' yard and its links --------------------------------------------------------------------------------------
k.put('plaster', -10, -28, 1.6, 2, 4, { y: 3.8 });
k.put('plaster', 14, -28, 1.6, 2, 4, { y: 3.8 });
k.crate(9, -21, 1.4);
k.crate(-5, -22.5, 1.3, 0, 0.1);
k.put('concrete', 2, -20, 2.6, 1.1, 0.5, { prop: 'barrier' });
// --- Attackers' yard ----------------------------------------------------------------------------------------------------------
k.put('metal', 12, 31.6, 4.8, 1.5, 2.1, { prop: 'car' });
k.crate(-13.6, 32.6, 1.5);
k.crate(-13.4, 31, 1.2, 0, 0.2);
k.crate(-18, 23, 1.4);
k.crate(16.5, 23.2, 1.4);
k.crate(16.5, 23.2, 1.1, 1.4, 0.3);

const lamp = (x: number, z: number): MapDef['lamps'][number] => ({ pos: v3(x, 2.9, z), color: [0.86, 0.92, 1], intensity: 17 });

export const DRYDOCK: MapDef = {
  name: 'Drydock',
  cols: COLS,
  rows: ROWS,
  cell: CELL,
  origin: { x: OX, z: OZ },
  layout: LAYOUT,
  blocks: [...compileLayout(LAYOUT, CELL, OX, OZ, ['brick', 'concrete', 'brick', 'plaster', 'brick', 'concrete']), ...k.blocks],
  ladders: [],
  sites: { A: zone('A', -33, -33, -16, -19.5, -1, 1.2), B: zone('B', 19, -33, 34, -19.5, -1, 2) },
  callouts: [
    zone('A Site', -34, -34, -14, -18),
    zone('B Site', 18, -34, 34, -18),
    zone('CT Spawn', -6, -34, 10, -24),
    zone('CT Mid', -6, -24, 10, -14),
    zone('A Link', -14, -30, -6, -26),
    zone('B Link', 10, -30, 18, -26),
    zone('A Doors', -28, -18, -20, -14),
    zone('B Gate', 18, -18, 24, -14),
    zone('Shed', -32, -6, -20, 6),
    zone('West Lane', -32, -14, -20, 22),
    zone('Cross', -20, -10, -16, -6),
    zone('West Alley', -16, -14, -2, 6),
    zone('East Alley', 6, -14, 16, 6),
    zone('Containers', 20, -14, 32, 22),
    zone('Mid', -16, 6, 14, 22),
    zone('T Yard', -32, 22, 32, 28),
    zone('T Spawn', -16, 28, 16, 34),
  ],
  spawnsT: line(-4, 30.5, 2, 0, 0),
  spawnsCT: line(-2, -31, 2, 0, Math.PI),
  lamps: [lamp(-29, -3), lamp(-23, -3), lamp(-29, 3.4), lamp(-23, 3.4)],
  sunDir: norm(v3(-0.52, 0.74, 0.42)),
  tactics: {
    routes: {
      A: [['Shed', 'A Doors'], ['Mid', 'West Alley', 'A Doors'], ['Shed', 'A Doors']],
      B: [['Containers', 'B Gate'], ['Mid', 'East Alley', 'B Gate'], ['Containers', 'B Gate']],
    },
    watch: {
      A: [v3(-24, 1.5, -15), v3(-11, 1.5, -28)],
      B: [v3(21, 1.5, -15), v3(15, 1.5, -28)],
      Mid: [v3(-5, 1.5, -10), v3(8, 1.5, -10)],
    },
  },
  farSideTurned: true,
};

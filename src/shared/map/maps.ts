import { DRYDOCK } from './drydock';
import { SALTWORKS } from './saltworks';
import type { MapDef } from './schema';

/** Every map in the game. The id travels over the wire and picks the map in the menu. */
export const MAPS = { saltworks: SALTWORKS, drydock: DRYDOCK } satisfies Record<string, MapDef>;
export type MapId = keyof typeof MAPS;
export const MAP_IDS = Object.keys(MAPS) as MapId[];
export const isMapId = (v: unknown): v is MapId => typeof v === 'string' && Object.hasOwn(MAPS, v);

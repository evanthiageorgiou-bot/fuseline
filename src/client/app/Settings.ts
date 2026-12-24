import { isMapId, type MapId } from '../../shared/map/maps';
import type { QualitySetting } from '../render/Display';

export interface Settings {
  name: string;
  sensitivity: number;
  fov: number;
  volume: number;
  quality: QualitySetting;
  difficulty: number;
  map: MapId;
}
const KEY = 'fuseline.settings';
/** Where the game kept them under its first name. */
const OLD_KEY = 'saltworks.settings';
const DEFAULTS: Settings = { name: 'Player', sensitivity: 1, fov: 74, volume: 0.7, quality: 'auto', difficulty: 0.45, map: 'saltworks' };

export const loadSettings = (): Settings => {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? localStorage.getItem(OLD_KEY) ?? '{}') as Partial<Settings>;
    const out = { ...DEFAULTS };
    if (typeof raw.name === 'string') out.name = raw.name.slice(0, 16);
    for (const k of ['sensitivity', 'fov', 'volume', 'difficulty'] as const) if (Number.isFinite(raw[k])) out[k] = raw[k] as number;
    if (raw.quality === 'auto' || raw.quality === 'fastest' || raw.quality === 'low' || raw.quality === 'medium' || raw.quality === 'high' || raw.quality === 'ultra') out.quality = raw.quality;
    if (isMapId(raw.map)) out.map = raw.map;
    return out;
  } catch {
    return { ...DEFAULTS };
  }
};
export const saveSettings = (s: Settings): void => {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    // Private browsing: settings simply do not persist.
  }
};

/** Physical surface tags. Rendering, ballistics and audio all key off these. */
export type SurfaceId = 'plaster' | 'brick' | 'concrete' | 'paving' | 'tile' | 'wood' | 'metal' | 'salt';

export interface SurfaceDef {
  /** Damage multiplier lost per metre of material. Infinity = never penetrable. */
  resistance: number;
  /** Flat fraction of damage kept on entry. */
  entryKeep: number;
  footstep: 'hard' | 'soft' | 'wood' | 'metal';
  impact: 'dust' | 'spark' | 'splinter';
  /** Linear-ish average colour, used by the bounce bake, radar and particles. */
  color: [number, number, number];
}

export const SURFACES: Record<SurfaceId, SurfaceDef> = {
  plaster: { resistance: 2.2, entryKeep: 0.75, footstep: 'hard', impact: 'dust', color: [0.72, 0.62, 0.47] },
  brick: { resistance: 2.6, entryKeep: 0.7, footstep: 'hard', impact: 'dust', color: [0.45, 0.24, 0.16] },
  concrete: { resistance: 3, entryKeep: 0.65, footstep: 'hard', impact: 'dust', color: [0.42, 0.41, 0.39] },
  paving: { resistance: Infinity, entryKeep: 0, footstep: 'hard', impact: 'dust', color: [0.5, 0.42, 0.31] },
  tile: { resistance: Infinity, entryKeep: 0, footstep: 'hard', impact: 'dust', color: [0.5, 0.47, 0.42] },
  wood: { resistance: 0.55, entryKeep: 0.9, footstep: 'wood', impact: 'splinter', color: [0.42, 0.27, 0.14] },
  metal: { resistance: 1.4, entryKeep: 0.7, footstep: 'metal', impact: 'spark', color: [0.2, 0.36, 0.36] },
  salt: { resistance: 1.6, entryKeep: 0.8, footstep: 'soft', impact: 'dust', color: [0.85, 0.84, 0.82] },
};

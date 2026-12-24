/** Timing and protocol constants shared by every host. */
export const TICK_RATE = 64;
export const TICK_DT = 1 / TICK_RATE;
export const TICK_MS = 1000 / TICK_RATE;

/** The server sends one snapshot every N ticks (2 => 32 Hz). */
export const SNAPSHOT_EVERY = 2;
/** Remote entities are drawn this many ticks in the past (~78 ms). */
export const INTERP_TICKS = 5;
/** Longest rewind the server will honour, no matter what the client claims. */
export const MAX_REWIND_TICKS = Math.round(0.25 * TICK_RATE);
/** How much further back than usual one command may ask to look: absorbs jitter, stops picking a convenient moment. */
export const REWIND_SLACK = 6;
/** Command budget: how many late commands a client may burst through at once. */
export const MAX_CMD_BURST = 12;

export const PROTOCOL_VERSION = 2;
export const DEFAULT_PORT = 8080;
export const MAX_PLAYERS = 10;

export const secs = (s: number): number => Math.round(s * TICK_RATE);

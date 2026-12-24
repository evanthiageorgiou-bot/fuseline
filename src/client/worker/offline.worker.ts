import { type MapId } from '../../shared/map/maps';
import type { Profile } from '../../shared/progress';
import { GameHost, type Connection } from '../../game/GameHost';

/** Runs the authoritative match off the main thread for single-player. Same host, same wire format. */
export type WorkerControl = { ctl: 'start'; difficulty: number; teamSize: number; map: MapId; profile: Profile } | { ctl: 'pause'; on: boolean };

const post = self.postMessage.bind(self) as (m: unknown, transfer?: Transferable[]) => void;
const conn: Connection = {
  sendBinary: (d) => post(d.buffer, [d.buffer]),
  sendText: (d) => post(d),
};
let host: GameHost | null = null;

self.onmessage = async (e: MessageEvent<WorkerControl | string | ArrayBuffer>): Promise<void> => {
  const { data } = e;
  if (typeof data === 'string') host?.onText(conn, data);
  else if (data instanceof ArrayBuffer) host?.onBinary(conn, new Uint8Array(data));
  else if (data.ctl === 'start') {
    const h = await GameHost.create({
      map: data.map, account: { profile: data.profile, save: () => {} }, teamSize: data.teamSize, bots: true, seed: Date.now() >>> 0, difficulty: data.difficulty,
    });
    h.connect(conn);
    host = h;
    setInterval(() => h.pump(performance.now()), 4);
    post({ ctl: 'ready' });
  } else if (host) host.paused = data.on;
};

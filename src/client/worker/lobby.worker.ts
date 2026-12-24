import type { Connection } from '../../game/GameHost';
import { Lobby } from '../../game/Lobby';
import { newProfile } from '../../shared/progress';
import { initPhysics } from '../../shared/sim/physics';

/** Number 0 is the player whose browser this is. Everyone else reached it over a direct connection. */
export type LobbyWorkerIn = { ctl: 'start'; code: string; difficulty: number; bots: boolean } | { ctl: 'open'; id: number } | { ctl: 'close'; id: number } | { ctl: 'data'; id: number; data: string | ArrayBuffer };
/** Without `data`, the lobby is done with that player. */
export interface LobbyWorkerOut {
  id: number;
  data?: string | ArrayBuffer;
}

/** The game server's lobby and match code, for one lobby among friends. Same rules, same checks, same wire format. */
const post = self.postMessage.bind(self) as (m: LobbyWorkerOut, transfer?: Transferable[]) => void;
const guests = new Map<number, Connection>();
let lobby: Lobby | null = null;
let early: LobbyWorkerIn[] = [];

const handle = (l: Lobby, m: Exclude<LobbyWorkerIn, { ctl: 'start' }>): void => {
  if (m.ctl === 'open') {
    const { id } = m;
    const conn: Connection = {
      sendBinary: (d) => post({ id, data: d.buffer }, [d.buffer]),
      sendText: (data) => post({ id, data }),
      close: () => post({ id }),
    };
    guests.set(id, conn);
    l.connect(conn);
    return;
  }
  const conn = guests.get(m.id);
  if (!conn) return;
  if (m.ctl === 'close') {
    guests.delete(m.id);
    l.disconnect(conn);
  } else if (typeof m.data === 'string') l.onText(conn, m.data);
  else l.onBinary(conn, new Uint8Array(m.data));
};

self.onmessage = async (e: MessageEvent<LobbyWorkerIn>): Promise<void> => {
  const m = e.data;
  if (m.ctl !== 'start') {
    if (lobby) handle(lobby, m);
    else early.push(m);
    return;
  }
  await initPhysics();
  const l = new Lobby({ teamSize: 5, bots: m.bots, difficulty: m.difficulty, wait: 0, maxMatches: 1, only: m.code }, {
    idOf: (code) => code,
    // Matches among friends do not count, so there is nothing to keep.
    open: (_, name) => ({ profile: newProfile(name), save: () => {} }),
  });
  l.pump(performance.now());
  lobby = l;
  for (const x of early) if (x.ctl !== 'start') handle(l, x);
  early = [];
  setInterval(() => l.pump(performance.now()), 4);
};

import { lobbyCode } from '../../game/Lobby';
import type { ClientMsg, ServerMsg } from '../../shared/net/protocol';
import type { LobbyWorkerIn, LobbyWorkerOut } from '../worker/lobby.worker';
import { Intro, NameTaken, STUN, type Letter } from './Intro';
import type { Transport } from './Transport';

/** Nine friends, and room for a few who are on their way back in while their old connection has not died yet. */
const MAX_PEERS = 14;
/** The longest message a guest may send, as on the game server. */
const MAX_LETTER = 4096;
/** Requests to connect that are looked at in a minute. */
const PER_MINUTE = 40;
const CONNECT_MS = 15_000;
const nameOf = (code: string): string => `fuseline-lobby-${code}`;

/** Who a guest is to the lobby, so a dropped or reloaded one gets their place back. Never the account code: another player's browser reads this one. */
export const guestKey = (): string => {
  const KEY = 'fuseline.guest';
  let k = sessionStorage.getItem(KEY);
  if (!k) sessionStorage.setItem(KEY, (k = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')));
  return k;
};

/** A direct connection between two browsers. Snapshots may get lost, since the next one replaces them; the rest may not. */
class Link {
  readonly pc = new RTCPeerConnection({ iceServers: STUN });
  private readonly main = this.pc.createDataChannel('game', { negotiated: true, id: 0 });
  private readonly fast = this.pc.createDataChannel('world', { negotiated: true, id: 1, ordered: false, maxRetransmits: 0 });
  onData: (d: string | ArrayBuffer) => void = () => {};
  onClose: () => void = () => {};
  private done = false;
  /** Both channels work. Rejects when they never do. */
  readonly ready: Promise<void>;

  constructor() {
    const opened = [this.main, this.fast].map((c) => new Promise<void>((r) => (c.onopen = () => r())));
    this.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('late'));
        this.close();
      }, CONNECT_MS);
      void Promise.all(opened).then(() => {
        clearTimeout(timer);
        resolve();
      });
      const over = (): void => {
        clearTimeout(timer);
        reject(new Error('closed'));
        this.close();
      };
      this.main.onclose = over;
      this.pc.onconnectionstatechange = () => this.pc.connectionState === 'failed' && over();
    });
    this.ready.catch(() => {});
    for (const c of [this.main, this.fast]) {
      c.binaryType = 'arraybuffer';
      c.onmessage = (e: MessageEvent<string | ArrayBuffer>) => this.onData(e.data);
    }
  }
  /** Finds out how this browser can be reached and puts it all in one letter, which takes a moment but needs only one. */
  async describe(make: 'offer' | 'answer'): Promise<RTCSessionDescriptionInit> {
    const { pc } = this;
    await pc.setLocalDescription(await (make === 'offer' ? pc.createOffer() : pc.createAnswer()));
    if (pc.iceGatheringState !== 'complete') {
      await new Promise<void>((r) => {
        setTimeout(r, 2500);
        pc.onicegatheringstatechange = () => pc.iceGatheringState === 'complete' && r();
      });
    }
    if (!pc.localDescription) throw new Error('closed');
    return pc.localDescription;
  }
  text(d: string): void {
    // After a dropped connection nothing more may go out, or a late "leave" would give the place in the match away.
    if (this.done || this.main.readyState !== 'open') return;
    // This cannot be skipped, so someone this far behind is beyond catching up.
    if (this.main.bufferedAmount > 2 * 1024 * 1024) this.close();
    else this.main.send(d);
  }
  bytes(d: ArrayBuffer): void {
    if (this.main.readyState === 'open') this.main.send(d);
  }
  snapshot(d: ArrayBuffer): void {
    if (this.fast.readyState === 'open' && this.fast.bufferedAmount < 64 * 1024) this.fast.send(d);
  }
  close(): void {
    if (this.done) return;
    this.done = true;
    // Closing at once would throw away a goodbye that is still on its way out.
    setTimeout(() => this.pc.close(), this.main.readyState === 'open' ? 300 : 0);
    this.onClose();
  }
}

/** A guest's connection to the browser of the player who opened the lobby. */
export class GuestTransport implements Transport {
  readonly kind = 'online';
  onBinary: Transport['onBinary'] = () => {};
  onMsg: Transport['onMsg'] = () => {};
  onClose: Transport['onClose'] = () => {};

  private constructor(private readonly link: Link) {
    link.onData = (d) => (typeof d === 'string' ? this.onMsg(JSON.parse(d) as ServerMsg) : this.onBinary(new Uint8Array(d)));
    link.onClose = () => this.onClose('Lost connection to the player who runs this match.', false);
  }
  static async connect(code: string, signal?: AbortSignal): Promise<GuestTransport> {
    const intro = await Intro.open();
    const link = new Link();
    try {
      const id = `dc_${intro.name.slice(-12)}`;
      await new Promise<void>((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('')));
        if (signal?.aborted) reject(new Error(''));
        intro.onNobody = () => reject(new Error('No lobby has that code. It may have closed.'));
        intro.onLetter = (l) => {
          if (l.type === 'ANSWER' && l.payload.connectionId === id && l.src === nameOf(code)) link.pc.setRemoteDescription(l.payload.sdp).catch(reject);
        };
        link.ready.then(resolve, () => reject(new Error('Your two networks would not connect directly. It may work if one of you uses another network.')));
        void link.describe('offer').then((d) => intro.send('OFFER', nameOf(code), id, d)).catch(reject);
      });
      return new GuestTransport(link);
    } catch (e) {
      link.close();
      throw e;
    } finally {
      intro.close();
    }
  }
  send(d: Uint8Array<ArrayBuffer>): void {
    this.link.bytes(d.slice().buffer);
  }
  sendMsg(m: ClientMsg): void {
    this.link.text(JSON.stringify(m));
  }
  drop(): void {
    this.link.close();
  }
  setPaused(): void {}
  close(): void {
    this.onClose = () => {};
    this.sendMsg({ t: 'leave' });
    this.link.close();
  }
}

/** Runs a private lobby and its match in this browser, for this player and everyone who connects with the code. */
export class HostTransport implements Transport {
  readonly kind = 'online';
  onBinary: Transport['onBinary'] = () => {};
  onMsg: Transport['onMsg'] = () => {};
  onClose: Transport['onClose'] = () => {};
  private readonly links = new Map<number, Link>();
  private next = 1;
  private allowance = PER_MINUTE;
  private readonly refill = window.setInterval(() => (this.allowance = PER_MINUTE), 60_000);
  private closed = false;
  private readonly goodbye = (): void => this.close();

  private constructor(private readonly worker: Worker, private readonly intro: Intro) {
    intro.onLetter = (l) => void this.meet(l).catch((e: unknown) => console.info('A player could not connect:', e));
    worker.onmessage = (e: MessageEvent<LobbyWorkerOut>) => {
      const { id, data } = e.data;
      if (id === 0) {
        if (typeof data === 'string') this.onMsg(JSON.parse(data) as ServerMsg);
        else if (data) this.onBinary(new Uint8Array(data));
        else this.end('Your lobby was closed by a fault.');
        return;
      }
      const link = this.links.get(id);
      if (typeof data === 'string') link?.text(data);
      else if (data) link?.snapshot(data);
      else link?.close();
    };
    worker.onerror = () => this.end('Your lobby was closed by a fault.');
    window.addEventListener('pagehide', this.goodbye);
  }
  static async open(difficulty: number, bots: boolean): Promise<HostTransport> {
    let code = lobbyCode();
    let intro: Intro | null = null;
    for (let tries = 0; !intro; tries++) {
      try {
        intro = await Intro.open(nameOf(code), true);
      } catch (e) {
        if (!(e instanceof NameTaken) || tries > 3) throw e;
        code = lobbyCode();
      }
    }
    const worker = new Worker(new URL('../worker/lobby.worker.ts', import.meta.url), { type: 'module' });
    const t = new HostTransport(worker, intro);
    t.tell({ ctl: 'start', code, difficulty, bots });
    t.tell({ ctl: 'open', id: 0 });
    return t;
  }
  private tell(m: LobbyWorkerIn, move: Transferable[] = []): void {
    if (!this.closed) this.worker.postMessage(m, move);
  }
  private async meet(l: Letter): Promise<void> {
    if (l.type !== 'OFFER' || this.links.size >= MAX_PEERS || this.allowance <= 0) return;
    this.allowance--;
    const id = this.next++;
    const link = new Link();
    let met = false;
    /** The lobby gives a newcomer a few seconds to say who they are, so it only hears of them once they can. */
    const greet = (): void => {
      if (!met) this.tell({ ctl: 'open', id });
      met = true;
    };
    this.links.set(id, link);
    link.onClose = () => {
      this.links.delete(id);
      this.tell({ ctl: 'close', id });
    };
    link.onData = (data) => {
      if ((typeof data === 'string' ? data.length : data.byteLength) > MAX_LETTER) link.close();
      else if (!this.closed) {
        greet();
        this.tell({ ctl: 'data', id, data }, typeof data === 'string' ? [] : [data]);
      }
    };
    try {
      await link.pc.setRemoteDescription(l.payload.sdp);
      this.intro.send('ANSWER', l.src, l.payload.connectionId, await link.describe('answer'));
      await link.ready;
      greet();
    } catch (e) {
      link.close();
      throw e;
    }
  }
  private end(why: string): void {
    if (this.closed) return;
    const tell = this.onClose;
    this.close();
    tell(why, true);
  }
  send(d: Uint8Array<ArrayBuffer>): void {
    this.tell({ ctl: 'data', id: 0, data: d.buffer }, [d.buffer]);
  }
  sendMsg(m: ClientMsg): void {
    this.tell({ ctl: 'data', id: 0, data: JSON.stringify(m) });
  }
  setPaused(): void {}
  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.refill);
    window.removeEventListener('pagehide', this.goodbye);
    this.worker.terminate();
    this.intro.close();
    for (const link of [...this.links.values()]) {
      link.text(JSON.stringify({ t: 'error', msg: 'The player who opened this lobby has left, so the match is over.' } satisfies ServerMsg));
      link.close();
    }
  }
}

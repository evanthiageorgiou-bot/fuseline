declare const __INTRO_SERVER__: string;

/**
 * Browsers cannot find each other by themselves. A small public service passes the first two messages between them, and
 * after that they talk directly. This speaks the protocol of PeerServer (github.com/peers/peerjs-server), whose authors
 * run one that is free to use. It sees how to reach both players, but nothing of the match.
 */
const SERVICE = __INTRO_SERVER__;

/** Public servers that tell a browser its own address on the internet. A test on one computer needs none. */
export const STUN: RTCIceServer[] = SERVICE.startsWith('ws://') ? [] : [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];

export interface Letter {
  type: 'OFFER' | 'ANSWER';
  src: string;
  payload: { connectionId: string; sdp: { type: 'offer' | 'answer'; sdp: string } };
}
const isLetter = (m: unknown): m is Letter => {
  const l = m as Partial<Letter> | null;
  const p = l?.payload;
  return (l?.type === 'OFFER' || l?.type === 'ANSWER') && typeof l.src === 'string' && l.src.length < 80 && typeof p?.connectionId === 'string' && p.connectionId.length < 80
    && p.sdp?.type === (l.type === 'OFFER' ? 'offer' : 'answer') && typeof p.sdp.sdp === 'string' && p.sdp.sdp.length < 20_000;
};
const random = (): string => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

export class NameTaken extends Error {}

/** One name on the introduction service. */
export class Intro {
  onLetter: (l: Letter) => void = () => {};
  /** Nobody goes by the name a letter was sent to. */
  onNobody: () => void = () => {};
  private ws: WebSocket | null = null;
  private beat = 0;
  private again = 0;
  private closed = false;
  /** Proves to the service that a returning connection is the same one. */
  private readonly token = random();

  private constructor(readonly name: string, private readonly stay: boolean) {}

  /** `stay` keeps the name for as long as this is open, also through short breaks. */
  static async open(name = `fuseline-${random()}`, stay = false): Promise<Intro> {
    const i = new Intro(name, stay);
    await i.dial();
    return i;
  }
  private dial(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${SERVICE}?key=peerjs&id=${encodeURIComponent(this.name)}&token=${this.token}`);
      this.ws = ws;
      let ready = false;
      const fail = (e: Error): void => {
        clearTimeout(timer);
        reject(e);
        ws.close();
      };
      const timer = setTimeout(() => fail(new Error('The service that connects players did not answer. Try again in a minute.')), 8000);
      ws.onmessage = (e: MessageEvent<unknown>) => {
        let m: { type?: string };
        try {
          m = JSON.parse(String(e.data)) as { type?: string };
        } catch {
          return;
        }
        if (m?.type === 'OPEN') {
          ready = true;
          clearTimeout(timer);
          this.beat = window.setInterval(() => ws.readyState === WebSocket.OPEN && ws.send('{"type":"HEARTBEAT"}'), 5000);
          resolve();
        } else if (m?.type === 'ID-TAKEN') fail(new NameTaken('That lobby code is in use. Try again.'));
        else if (m?.type === 'EXPIRE') this.onNobody();
        else if (isLetter(m)) this.onLetter(m);
      };
      ws.onclose = () => {
        clearInterval(this.beat);
        fail(new Error('The service that connects players could not be reached. Check your connection, or play with bots.'));
        // Players already in the match do not need it, but someone who drops out has to find the way back.
        if (ready && this.stay && !this.closed) this.redial();
      };
    });
  }
  private redial(): void {
    this.again = window.setTimeout(() => void this.dial().catch(() => !this.closed && this.redial()), 3000);
  }

  send(type: Letter['type'], to: string, connectionId: string, sdp: RTCSessionDescriptionInit): void {
    const payload = { type: 'data', connectionId, sdp: { type: sdp.type, sdp: sdp.sdp }, label: connectionId, reliable: true, serialization: 'raw', metadata: null };
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type, dst: to, payload }));
  }
  close(): void {
    this.closed = true;
    clearTimeout(this.again);
    clearInterval(this.beat);
    this.ws?.close();
  }
}

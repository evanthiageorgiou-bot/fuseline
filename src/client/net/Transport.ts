import type { MapId } from '../../shared/map/maps';
import type { Profile } from '../../shared/progress';
import type { ClientMsg, ServerMsg } from '../../shared/net/protocol';

/** A two-way ordered channel to an authority. The game client cannot tell which kind it is using. */
export interface Transport {
  readonly kind: 'offline' | 'online';
  send(data: Uint8Array<ArrayBuffer>): void;
  sendMsg(m: ClientMsg): void;
  onBinary: (d: Uint8Array) => void;
  onMsg: (m: ServerMsg) => void;
  /** `final` means the server ended it on purpose, so there is nothing to go back to. */
  onClose: (why: string, final: boolean) => void;
  /** The other side has gone silent: give up on this connection, as if it had closed. */
  drop?(): void;
  /** Only the offline host can stop time. */
  setPaused(on: boolean): void;
  close(): void;
}

export class SocketTransport implements Transport {
  readonly kind = 'online';
  onBinary: Transport['onBinary'] = () => {};
  onMsg: Transport['onMsg'] = () => {};
  onClose: Transport['onClose'] = () => {};
  private closed = false;

  private constructor(private readonly ws: WebSocket) {
    ws.onmessage = (e: MessageEvent<string | ArrayBuffer>) => {
      if (typeof e.data === 'string') this.onMsg(JSON.parse(e.data) as ServerMsg);
      else this.onBinary(new Uint8Array(e.data));
    };
    ws.onclose = (e) => this.ended(e.code === 1008);
  }
  private ended(final: boolean): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose(final ? 'The server closed the connection.' : 'Lost connection to the server.', final);
  }
  drop(): void {
    this.ws.close();
    this.ended(false);
  }
  static connect(url: string): Promise<SocketTransport> {
    return new Promise((resolve, reject) => {
      const fail = (): void => reject(new Error(`No server answered at ${url}. Check the address, or play with bots.`));
      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch {
        fail();
        return;
      }
      ws.binaryType = 'arraybuffer';
      const timer = setTimeout(() => {
        ws.close();
        fail();
      }, 6000);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve(new SocketTransport(ws));
      };
      ws.onerror = () => {
        clearTimeout(timer);
        fail();
      };
    });
  }
  send(d: Uint8Array<ArrayBuffer>): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(d);
  }
  sendMsg(m: ClientMsg): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }
  setPaused(): void {}
  close(): void {
    this.closed = true;
    this.sendMsg({ t: 'leave' });
    this.ws.close();
  }
}

export class WorkerTransport implements Transport {
  readonly kind = 'offline';
  onBinary: Transport['onBinary'] = () => {};
  onMsg: Transport['onMsg'] = () => {};
  onClose: Transport['onClose'] = () => {};

  private constructor(private readonly worker: Worker) {}

  static start(difficulty: number, teamSize: number, map: MapId, profile: Profile): Promise<WorkerTransport> {
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL('../worker/offline.worker.ts', import.meta.url), { type: 'module' });
      const t = new WorkerTransport(worker);
      worker.onerror = (e) => reject(new Error(`Offline game failed to start: ${e.message}`));
      worker.onmessage = (e: MessageEvent<string | ArrayBuffer | { ctl: 'ready' }>) => {
        if (typeof e.data === 'string') t.onMsg(JSON.parse(e.data) as ServerMsg);
        else if (e.data instanceof ArrayBuffer) t.onBinary(new Uint8Array(e.data));
        else resolve(t);
      };
      worker.postMessage({ ctl: 'start', difficulty, teamSize, map, profile });
    });
  }
  send(d: Uint8Array<ArrayBuffer>): void {
    this.worker.postMessage(d.buffer, [d.buffer]);
  }
  sendMsg(m: ClientMsg): void {
    this.worker.postMessage(JSON.stringify(m));
  }
  setPaused(on: boolean): void {
    this.worker.postMessage({ ctl: 'pause', on });
  }
  close(): void {
    this.worker.terminate();
  }
}

import { isIPv4, isIPv6 } from 'node:net';

export interface GateOptions {
  /** Connections open at once from one address, and from everyone. */
  perAddress: number;
  total: number;
  /** New connections one address may make. Also what makes guessing a lobby code hopeless, as every guess needs a new one. */
  perMinute: number;
}
interface Visitor {
  open: number;
  allowance: number;
  at: number;
}

/** Decides who may open a connection, before anything they send is read. */
export class Gate {
  private readonly visitors = new Map<string, Visitor>();
  private open = 0;

  constructor(private readonly opts: GateOptions) {}

  /** One household usually owns a whole /64 of IPv6 addresses, so those count as one. */
  static group(address: string): string {
    const v4 = address.replace(/^::ffff:/i, '');
    if (isIPv4(v4) || !isIPv6(address)) return v4;
    const [head, tail] = address.split('%')[0].toLowerCase().split('::');
    const left = head ? head.split(':') : [];
    const right = tail ? tail.split(':') : [];
    const all = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
    return all.slice(0, 4).map((p) => p.replace(/^0+(?=.)/, '')).join(':');
  }

  /** The HTTP status to refuse with, or 0 to let them in. Every attempt counts, refused or not. */
  check(address: string, now: number): number {
    const key = Gate.group(address);
    const { perAddress, perMinute, total } = this.opts;
    const v = this.visitors.get(key) ?? { open: 0, allowance: perMinute, at: now };
    this.visitors.set(key, v);
    v.allowance = Math.min(perMinute, v.allowance + ((now - v.at) / 60_000) * perMinute);
    v.at = now;
    if (v.allowance < 1) return 429;
    v.allowance--;
    if (v.open >= perAddress) return 429;
    return this.open >= total ? 503 : 0;
  }
  enter(address: string): void {
    const v = this.visitors.get(Gate.group(address));
    if (v) v.open++;
    this.open++;
  }
  leave(address: string): void {
    const v = this.visitors.get(Gate.group(address));
    if (v) v.open--;
    this.open--;
  }
  /** Forgets addresses that have been away long enough for their allowance to be full again. */
  sweep(now: number): void {
    for (const [k, v] of this.visitors) if (!v.open && now - v.at > 60_000) this.visitors.delete(k);
  }
  get size(): number {
    return this.open;
  }
}

import { readProfile, type Profile, newProfile } from '../../shared/progress';
import { HOME_SERVER } from '../net/server';

/** Bot matches count toward a record kept in this browser; online ones toward the account on that server. */
export type CareerKind = 'bots' | 'online';
const KEY: Record<CareerKind, string> = { bots: 'fuseline.career', online: 'fuseline.career.online' };
const CODE = 'fuseline.account';

const read = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const write = (key: string, value: string): void => {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Private browsing: progress lasts until the page closes.
  }
};

export const loadCareer = (kind: CareerKind, name: string): Profile => {
  try {
    return readProfile(JSON.parse(read(KEY[kind]) ?? 'null')) ?? newProfile(name);
  } catch {
    return newProfile(name);
  }
};
export const saveCareer = (kind: CareerKind, p: Profile): void => write(KEY[kind], JSON.stringify(p));

const sessions = new Map<string, string>();
/** The secret that proves to a server who this is. Made up here on first use; nobody has to register. */
export const accountCode = (server = HOME_SERVER): string => {
  // Whoever runs a server sees the code sent to it, so any other server gets one of its own.
  const key = server === HOME_SERVER ? CODE : `${CODE}@${server}`;
  const saved = read(key) ?? sessions.get(key) ?? '';
  if (isAccountCode(saved)) return saved;
  const fresh = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  sessions.set(key, fresh);
  write(key, fresh);
  return fresh;
};
export const isAccountCode = (s: string): boolean => /^[0-9a-f]{32}$/.test(s);
export const setAccountCode = (code: string): void => {
  sessions.set(CODE, code);
  write(CODE, code);
  try {
    localStorage.removeItem(KEY.online);
  } catch {
    // Nothing was saved.
  }
};

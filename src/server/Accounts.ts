import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AccountStore } from '../game/Lobby';
import type { Account } from '../game/Progression';
import { newProfile, readProfile, type Profile } from '../shared/progress';

/**
 * Player accounts, without passwords or personal details: each browser makes up a long random code, and whoever
 * presents that code is that player. Only its hash is stored, so the file cannot be used to sign in as anyone.
 */
export class Accounts implements AccountStore {
  private readonly all = new Map<string, Profile>();
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly file: string) {
    if (!existsSync(file)) return;
    try {
      for (const [id, raw] of Object.entries(JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>)) {
        const p = readProfile(raw);
        if (p) this.all.set(id, p);
      }
    } catch (e) {
      // Never overwrite a file that could still be repaired by hand.
      const aside = `${file}.damaged-${Date.now()}`;
      renameSync(file, aside);
      console.error(`Could not read the accounts file, so it was moved to ${aside}:`, e);
    }
  }

  static idOf(code: string): string {
    return createHash('sha256').update(code).digest('hex');
  }

  idOf(code: string): string {
    return Accounts.idOf(code);
  }

  /** A new account is only written once it has something worth keeping. */
  open(id: string, name: string): Account {
    const profile = this.all.get(id) ?? newProfile(name);
    profile.name = name;
    return {
      profile,
      save: () => {
        if (!profile.xp && !profile.deaths && !profile.matches) return;
        this.all.set(id, profile);
        this.timer ??= setTimeout(() => this.flush(), 2000);
      },
    };
  }

  /** Writes beside the file and swaps it in, so a crash half way cannot lose everyone's progress. */
  flush(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(`${this.file}.tmp`, JSON.stringify(Object.fromEntries(this.all)));
      renameSync(`${this.file}.tmp`, this.file);
    } catch (e) {
      console.error('Could not save accounts:', e);
    }
  }
}

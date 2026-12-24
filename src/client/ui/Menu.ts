import { RULES } from '../../shared/config/rules';
import { MAPS, MAP_IDS, type MapId } from '../../shared/map/maps';
import type { ServerMsg } from '../../shared/net/protocol';
import { levelOf, xpFor, type Profile } from '../../shared/progress';
import { Team } from '../../shared/types';
import { accountCode, isAccountCode, loadCareer, setAccountCode } from '../app/Career';
import { saveSettings, type Settings } from '../app/Settings';
import type { QualitySetting } from '../render/Stage';
import { h, setText } from './dom';
import { TEAM_NAME } from './Hud';

export interface MenuActions {
  offline(team: Team): Promise<void>;
  online(url: string, signal: AbortSignal): Promise<void>;
  resume(): void;
  leave(): void;
  settings(s: Settings): void;
  /** The player picked a side on the main menu. */
  side(team: Team): void;
}
const defaultServer = (): string => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;

/** Set at build time in vite.config.ts. */
declare const __STATIC_HOST__: boolean;

type Page = 'bots' | 'online' | 'career' | 'settings' | 'controls' | 'credits';
const PAGES: Record<Page, string> = { bots: 'Play with bots', online: 'Play online', career: 'Career', settings: 'Settings', controls: 'Controls', credits: 'Credits' };
const SIDES: Array<[Team, string, string]> = [
  [Team.T, TEAM_NAME[Team.T], 'Plant the charge at A or B'],
  [Team.CT, TEAM_NAME[Team.CT], 'Hold both sites or defuse it'],
  [Team.None, 'Either side', 'Join the team that needs you'],
];
const SKILLS: Array<[number, string]> = [[0.2, 'Easy'], [0.45, 'Normal'], [0.75, 'Hard']];

/** Loading screen, main menu and pause menu. */
export class Menu {
  private readonly message = h('span', { role: 'status' });
  private readonly stop = h('button', { type: 'button', click: () => this.search?.abort() }, 'Stop searching');
  private readonly status = h('p.status', {}, this.message, this.stop);
  private search: AbortController | null = null;
  private readonly bar = h('i');
  private readonly nav = h('nav', { 'aria-label': 'Menu' });
  private readonly page = h('section.page');
  private readonly dock = h('section.dock', { 'aria-label': 'Match setup' });
  private readonly load = h('div.load', {}, this.bar);
  private team = Team.None;
  private at: Page = 'bots';
  private inGame = false;
  private server = defaultServer();

  constructor(private readonly root: HTMLElement, private readonly s: Settings, private readonly on: MenuActions) {
    root.replaceChildren(h('div.side', {}, h('h1', {}, 'Fuseline'), this.nav), this.page, h('footer', {}, this.status, this.load, this.dock));
    this.nav.addEventListener('keydown', (e) => {
      const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
      if (!step) return;
      e.preventDefault();
      const all = [...this.nav.querySelectorAll('button')];
      all[(all.indexOf(document.activeElement as HTMLButtonElement) + step + all.length) % all.length]?.focus();
    });
    this.root.classList.add('loading');
    this.page.hidden = this.dock.hidden = this.stop.hidden = true;
  }

  loading(text: string, f: number): void {
    this.load.hidden = false;
    this.stop.hidden = true;
    this.bar.style.width = `${Math.round(f * 100)}%`;
    setText(this.message, text);
  }
  loaded(): void {
    this.load.hidden = true;
  }
  /** Progress of the search for a match. */
  searching(q: Extract<ServerMsg, { t: 'queue' }>): void {
    this.stop.hidden = false;
    const people = q.waiting === 1 ? 'Nobody else is waiting yet.' : `${q.waiting} of ${q.need} players found.`;
    setText(this.message, q.left > 0 ? `${people} Starting with bots in ${q.left} s.` : q.full ? `${people} Every match on this server is full. You are in the queue.` : `${people} Starting now.`);
  }
  fail(text: string): void {
    this.root.hidden = false;
    this.stop.hidden = true;
    setText(this.message, text);
    this.status.classList.toggle('bad', text !== '');
  }

  show(inGame: boolean): void {
    this.inGame = inGame;
    this.root.hidden = false;
    this.root.classList.remove('loading');
    this.root.classList.toggle('paused', inGame);
    this.load.hidden = true;
    this.say('');
    this.open(inGame ? 'settings' : this.at === 'online' ? 'online' : 'bots');
  }
  hide(): void {
    this.root.hidden = true;
  }

  private say(text: string): void {
    setText(this.message, text);
    this.stop.hidden = true;
    this.status.classList.remove('bad');
  }

  private open(page: Page): void {
    this.at = page;
    const item = (p: Page): HTMLElement => h('button', { type: 'button', ...(p === page ? { 'aria-current': 'page' } : {}), click: () => { this.say(''); this.open(p); this.nav.querySelector<HTMLElement>('[aria-current]')?.focus(); } }, PAGES[p]);
    this.nav.replaceChildren(...(this.inGame
      ? [h('button.go', { type: 'button', click: () => this.on.resume() }, 'Resume'), item('settings'), item('controls'), item('credits'), h('button', { type: 'button', click: () => this.on.leave() }, 'Leave match')]
      : (Object.keys(PAGES) as Page[]).filter((p) => p !== 'online' || !__STATIC_HOST__).map(item)));
    const playing = page === 'bots' || page === 'online';
    this.dock.hidden = !playing;
    this.page.hidden = playing;
    this.root.classList.toggle('reading', !playing);
    this.root.classList.toggle('wide', page === 'career' && !__STATIC_HOST__);
    if (playing) this.setup(page);
    else this.page.replaceChildren(h('h2', {}, PAGES[page]), page === 'career' ? this.career() : page === 'settings' ? this.options() : page === 'controls' ? this.keys() : this.credits());
  }

  private async go(run: () => Promise<void>, text: string): Promise<void> {
    this.say(text);
    this.nav.inert = this.dock.inert = true;
    try {
      await run();
    } catch (e) {
      this.fail(e instanceof Error ? e.message : String(e));
    } finally {
      this.nav.inert = this.dock.inert = false;
    }
  }

  /** Side, name and the one button that starts a match, along the bottom of the main menu. */
  private setup(page: 'bots' | 'online'): void {
    const { s } = this;
    const sides = SIDES.map(([team, label, job]) => h('button', { type: 'button', 'data-team': String(team), click: () => {
      this.team = team;
      paint();
      this.on.side(team);
    } }, h('b', {}, label), h('span', {}, job)));
    const paint = (): void => {
      this.root.dataset.team = String(this.team);
      for (const b of sides) b.setAttribute('aria-pressed', String(b.dataset.team === String(this.team)));
    };
    paint();
    const name = h('input', { type: 'text', maxlength: '16', autocomplete: 'off', spellcheck: 'false', value: s.name, input: () => { s.name = name.value.trim() || 'Player'; saveSettings(s); } });
    const form = h('form', { submit: (e) => {
      e.preventDefault();
      if (page === 'bots') void this.go(() => this.on.offline(this.team), 'Starting match');
      else {
        const search = (this.search = new AbortController());
        void this.go(() => this.on.online(this.server.trim(), search.signal), 'Connecting to the server');
      }
    } }, h('label.name', {}, 'Your name', name), ...(page === 'bots' ? [this.arena(), this.skill()] : [this.address()]), h('button.start', { type: 'submit' }, page === 'bots' ? 'Start match' : 'Find a match'));
    form.classList.toggle('three', page === 'bots');
    this.dock.replaceChildren(
      page === 'bots' ? h('div.sides', { role: 'group', 'aria-label': 'Side' }, ...sides) : h('p.about', {}, 'The server puts you with players of about your skill and picks the side and the map. Bots fill any empty places.'), form,
      h('p.rules', {}, `Five a side. First to ${RULES.winScore} rounds wins.`));
  }
  private skill(): HTMLElement {
    const { s } = this;
    const near = SKILLS.reduce((a, b) => (Math.abs(b[0] - s.difficulty) < Math.abs(a[0] - s.difficulty) ? b : a));
    const pick = h('select', { change: () => { s.difficulty = Number(pick.value); saveSettings(s); } }, ...SKILLS.map((k) => h('option', { value: String(k[0]), ...(k === near ? { selected: '' } : {}) }, k[1])));
    return h('label', {}, 'Bot skill', pick);
  }
  private arena(): HTMLElement {
    const { s } = this;
    const pick = h('select', { change: () => { s.map = pick.value as MapId; saveSettings(s); } }, ...MAP_IDS.map((id) => h('option', { value: id, ...(id === s.map ? { selected: '' } : {}) }, MAPS[id].name)));
    return h('label', {}, 'Map', pick);
  }

  private career(): HTMLElement {
    const record = (title: string, p: Profile): HTMLElement => {
      const level = levelOf(p.xp);
      const [from, to] = [xpFor(level), xpFor(level + 1)];
      const rows: Array<[string, string]> = [
        ['Matches', String(p.matches)], ['Won', p.matches ? `${p.wins} (${Math.round((p.wins / p.matches) * 100)}%)` : '0'], ['Kills', String(p.kills)], ['Deaths', String(p.deaths)],
        ['Kills per death', (p.kills / Math.max(1, p.deaths)).toFixed(2)],
      ];
      return h('section.record', {}, h('h3', {}, title), h('p.level', {}, h('b', {}, `Level ${level}`), h('span', {}, `${to - p.xp} XP to level ${level + 1}`)),
        h('div.bar', {}, h('i', { style: `width:${(((p.xp - from) / (to - from)) * 100).toFixed(1)}%` })), h('dl', {}, ...rows.flatMap(([d, v]) => [h('dt', {}, d), h('dd', {}, v)])));
    };
    const bots = record('Against bots', loadCareer('bots', this.s.name));
    if (__STATIC_HOST__) return h('div.career', {}, bots, h('p.note', {}, 'This record is kept in this browser.'));
    return h('div.career', {}, h('div.records', {}, record('Online', loadCareer('online', this.s.name)), bots), this.identity());
  }
  /** Moving an account to another browser. There is no password to reset, so say what the code is worth. */
  private identity(): HTMLElement {
    const note = h('p.note', { role: 'status' }, 'This code is your online account. Use it on another computer to keep your level. Anyone who has it can play as you.');
    const code = h('input', { type: 'password', value: accountCode(), autocomplete: 'off', spellcheck: 'false', maxlength: '32' });
    const say = (text: string): void => setText(note, text);
    const copy = h('button', { type: 'button', click: () => void navigator.clipboard.writeText(accountCode()).then(() => say('Copied. Keep it somewhere private.'), () => { code.type = 'text'; code.select(); say('Copy the selected code.'); }) }, 'Copy code');
    const use = h('button', { type: 'button', click: () => {
      const next = code.value.trim().toLowerCase();
      if (!isAccountCode(next)) return say('An account code is 32 characters long, using only 0 to 9 and a to f.');
      setAccountCode(next);
      say('Account changed. Your record appears after you join a match.');
    } }, 'Use this code');
    return h('section.identity', {}, h('label', {}, 'Account code', code), h('div', {}, copy, use), note);
  }
  private address(): HTMLElement {
    const url = h('input', { type: 'text', value: this.server, spellcheck: 'false', autocomplete: 'off', input: () => { this.server = url.value; } });
    return h('label.address', {}, 'Server address', url);
  }

  private options(): HTMLElement {
    const { s } = this;
    const commit = (): void => {
      saveSettings(s);
      this.on.settings(s);
    };
    const slider = (label: string, key: 'sensitivity' | 'fov' | 'volume', min: number, max: number, step: number, fmt: (v: number) => string): HTMLElement => {
      const out = h('output', {}, fmt(s[key]));
      const input = h('input', { type: 'range', min: String(min), max: String(max), step: String(step), value: String(s[key]), input: () => { s[key] = Number(input.value); out.textContent = fmt(s[key]); commit(); } });
      return h('label', {}, h('span', {}, label, out), input);
    };
    const q = h('select', { change: () => { s.quality = q.value as QualitySetting; commit(); } }, ...(['auto', 'low', 'medium', 'high', 'ultra'] as const).map((v) => h('option', { value: v, ...(v === s.quality ? { selected: '' } : {}) }, v[0].toUpperCase() + v.slice(1))));
    return h('div.grid', {},
      slider('Mouse sensitivity', 'sensitivity', 0.1, 4, 0.05, (v) => v.toFixed(2)),
      slider('Field of view (vertical)', 'fov', 60, 90, 1, (v) => `${v}°`),
      slider('Volume', 'volume', 0, 1, 0.05, (v) => `${Math.round(v * 100)}%`),
      h('label', {}, 'Graphics quality', q));
  }
  private keys(): HTMLElement {
    const rows: Array<[string, string]> = [
      ['Move', 'W A S D'], ['Jump', 'Space'], ['Crouch', 'C or Ctrl'], ['Walk silently', 'Shift'], ['Fire', 'Left mouse'], ['Aim', 'Right mouse'], ['Reload', 'R'],
      ['Plant or defuse', 'Hold E'], ['Switch weapon', '1–5, wheel or Q'], ['Buy', 'B'], ['Inspect weapon', 'F'], ['Scoreboard', 'Tab'], ['Performance', 'F3'],
    ];
    return h('dl', {}, ...rows.flatMap(([d, k]) => [h('dt', {}, d), h('dd', {}, k)]));
  }
  /** The submachine gun's licence (CC BY 4.0) requires this credit to be visible in the game. */
  private credits(): HTMLElement {
    const link = (href: string, text: string): HTMLElement => h('a', { href, target: '_blank', rel: 'noopener' }, text);
    return h('dl', {},
      h('dt', {}, 'Submachine gun'), h('dd', {}, link('https://opengameart.org/content/submachine-gun-scorpion-inspired', 'Kutejnikov'), ', ', link('https://creativecommons.org/licenses/by/4.0/', 'CC BY 4.0'), ', modified'),
      h('dt', {}, 'Rifle'), h('dd', {}, 'nisu, 3dmodelscc0.com, CC0'),
      h('dt', {}, 'Pistol, machete'), h('dd', {}, 'Poly Haven, CC0'),
      h('dt', {}, 'Grenade'), h('dd', {}, 'LonesomeDucky, OpenGameArt, CC0'),
      h('dt', {}, 'Surfaces, sky, props'), h('dd', {}, 'Poly Haven, CC0'),
      h('dt', {}, 'Soldiers'), h('dd', {}, 'Grab3D, CC0'),
      h('dt', {}, 'Hands'), h('dd', {}, 'WebXR Input Profiles, MIT'));
  }
}

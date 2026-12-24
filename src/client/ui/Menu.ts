import { RULES } from '../../shared/config/rules';
import { Team } from '../../shared/types';
import { saveSettings, type Settings } from '../app/Settings';
import type { QualitySetting } from '../render/Stage';
import { h, setText } from './dom';
import { TEAM_NAME } from './Hud';

export interface MenuActions {
  offline(team: Team): Promise<void>;
  online(url: string, team: Team): Promise<void>;
  resume(): void;
  leave(): void;
  settings(s: Settings): void;
  /** The player picked a side on the main menu. */
  side(team: Team): void;
}
const defaultServer = (): string => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;

/** Set at build time in vite.config.ts. */
declare const __STATIC_HOST__: boolean;

type Page = 'bots' | 'server' | 'settings' | 'controls' | 'credits';
const PAGES: Record<Page, string> = { bots: 'Play with bots', server: 'Join a server', settings: 'Settings', controls: 'Controls', credits: 'Credits' };
const SIDES: Array<[Team, string, string]> = [
  [Team.T, TEAM_NAME[Team.T], 'Plant the charge at A or B'],
  [Team.CT, TEAM_NAME[Team.CT], 'Hold both sites or defuse it'],
  [Team.None, 'Either side', 'Join the team that needs you'],
];
const SKILLS: Array<[number, string]> = [[0.2, 'Easy'], [0.45, 'Normal'], [0.75, 'Hard']];

/** Loading screen, main menu and pause menu. */
export class Menu {
  private readonly status = h('p.status', { role: 'status' });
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
    this.page.hidden = this.dock.hidden = true;
  }

  loading(text: string, f: number): void {
    this.bar.style.width = `${Math.round(f * 100)}%`;
    setText(this.status, text);
  }
  fail(text: string): void {
    this.root.hidden = false;
    setText(this.status, text);
    this.status.classList.add('bad');
  }

  show(inGame: boolean): void {
    this.inGame = inGame;
    this.root.hidden = false;
    this.root.classList.remove('loading');
    this.root.classList.toggle('paused', inGame);
    this.load.hidden = true;
    this.say('');
    this.open(inGame ? 'settings' : this.at === 'server' ? 'server' : 'bots');
  }
  hide(): void {
    this.root.hidden = true;
  }

  private say(text: string): void {
    setText(this.status, text);
    this.status.classList.remove('bad');
  }

  private open(page: Page): void {
    this.at = page;
    const item = (p: Page): HTMLElement => h('button', { type: 'button', ...(p === page ? { 'aria-current': 'page' } : {}), click: () => { this.say(''); this.open(p); this.nav.querySelector<HTMLElement>('[aria-current]')?.focus(); } }, PAGES[p]);
    this.nav.replaceChildren(...(this.inGame
      ? [h('button.go', { type: 'button', click: () => this.on.resume() }, 'Resume'), item('settings'), item('controls'), item('credits'), h('button', { type: 'button', click: () => this.on.leave() }, 'Leave match')]
      : (Object.keys(PAGES) as Page[]).filter((p) => p !== 'server' || !__STATIC_HOST__).map(item)));
    const playing = page === 'bots' || page === 'server';
    this.dock.hidden = !playing;
    this.page.hidden = playing;
    this.root.classList.toggle('reading', !playing);
    if (playing) this.setup(page);
    else this.page.replaceChildren(h('h2', {}, PAGES[page]), page === 'settings' ? this.options() : page === 'controls' ? this.keys() : this.credits());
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
  private setup(page: 'bots' | 'server'): void {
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
      else void this.go(() => this.on.online(this.server.trim(), this.team), 'Connecting to the server');
    } }, h('label.name', {}, 'Your name', name), page === 'bots' ? this.skill() : this.address(), h('button.start', { type: 'submit' }, page === 'bots' ? 'Start match' : 'Join server'));
    this.dock.replaceChildren(
      h('div.sides', { role: 'group', 'aria-label': 'Side' }, ...sides), form,
      h('p.rules', {}, `Five a side. First to ${RULES.winScore} rounds wins.`));
  }
  private skill(): HTMLElement {
    const { s } = this;
    const near = SKILLS.reduce((a, b) => (Math.abs(b[0] - s.difficulty) < Math.abs(a[0] - s.difficulty) ? b : a));
    const pick = h('select', { change: () => { s.difficulty = Number(pick.value); saveSettings(s); } }, ...SKILLS.map((k) => h('option', { value: String(k[0]), ...(k === near ? { selected: '' } : {}) }, k[1])));
    return h('label', {}, 'Bot skill', pick);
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

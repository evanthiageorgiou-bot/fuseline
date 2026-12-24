import { TICK_RATE } from '../../shared/constants';
import { ECONOMY, RULES } from '../../shared/config/rules';
import { GRENADES, gunIndex, nadeIndex, WeaponId, WEAPONS } from '../../shared/config/weapons';
import type { MapDef } from '../../shared/map/schema';
import type { BuyItem, RosterEntry, Snapshot } from '../../shared/net/protocol';
import { owns, Phase, Team } from '../../shared/types';
import { h, setClass, setStyle, setText } from './dom';
import { glyph, weaponIcon } from './icons';
import { Radar } from './Radar';

export const TEAM_NAME: Record<Team, string> = { [Team.None]: '', [Team.T]: 'Raiders', [Team.CT]: 'Wardens' };
export const TEAM_COLOR: Record<Team, string> = { [Team.None]: '#ccc', [Team.T]: '#f0a04b', [Team.CT]: '#62b6d9' };

const dollars = (v: number): string => `$${v.toLocaleString('en-US')}`;

interface BuyEntry {
  item: BuyItem;
  label: string;
  price: number;
  note: string;
  icon: () => Node;
  team?: Team;
}
const BUY: BuyEntry[] = [
  { item: 'smg', label: WEAPONS[WeaponId.Smg].name, price: WEAPONS[WeaponId.Smg].price, note: 'Accurate on the move', icon: () => weaponIcon(WeaponId.Smg) },
  { item: 'rifle', label: WEAPONS[WeaponId.Rifle].name, price: WEAPONS[WeaponId.Rifle].price, note: 'One-shot headshots', icon: () => weaponIcon(WeaponId.Rifle) },
  { item: 'armor', label: 'Vest', price: ECONOMY.armor, note: 'Protects the body', icon: () => glyph('vest') },
  { item: 'helmet', label: 'Vest + helmet', price: ECONOMY.armor + ECONOMY.helmet, note: 'Body and head', icon: () => glyph('helmet') },
  { item: 'he', label: 'HE grenade', price: WEAPONS[WeaponId.HE].price, note: 'Damage within 8\u00a0m', icon: () => weaponIcon(WeaponId.HE) },
  { item: 'flash', label: 'Flashbang', price: WEAPONS[WeaponId.Flash].price, note: 'Carry up to 2', icon: () => weaponIcon(WeaponId.Flash) },
  { item: 'smoke', label: 'Smoke', price: WEAPONS[WeaponId.Smoke].price, note: 'Blocks sight for 16\u00a0s', icon: () => weaponIcon(WeaponId.Smoke) },
  { item: 'kit', label: 'Defuse kit', price: ECONOMY.kit, note: 'Defuse in half the time', icon: () => glyph('kit'), team: Team.CT },
];

export interface HudFrame {
  snap: Snapshot;
  serverTick: number;
  me: RosterEntry | undefined;
  roster: RosterEntry[];
  aliveIds: Set<number>;
  spread: number;
  ads: number;
  showBoard: boolean;
  spectating: string | null;
  prompt: string | null;
  place: string;
  /** 0..1 */
  blind: number;
}

/** In-game overlay. Plain DOM: crisp text at any resolution and no extra draw calls. */
export class Hud {
  readonly radar: Radar;
  buyOpen = false;
  private readonly hp = h('span.num');
  private readonly armor = h('span.num');
  private readonly hpBar = h('i');
  private readonly armorBar = h('i');
  private readonly gear = h('div.gear', {}, glyph('helmet', 'Helmet'), glyph('kit', 'Defuse kit'));
  private readonly cash = h('span');
  private readonly money = h('div.money', {}, this.cash);
  private readonly mag = h('span.mag');
  private readonly reserve = h('span.reserve');
  private readonly rounds = h('div.rounds');
  private readonly weapon = h('div.weapon');
  private readonly slots = h('div.slots');
  private readonly time = h('strong');
  private readonly stage = h('span');
  private readonly fuse = h('div.fuse', {}, h('i'));
  private readonly clock = h('div.clock', {}, this.time, this.stage);
  private readonly scoreT = h('span.score.t');
  private readonly scoreCT = h('span.score.ct');
  private readonly squadT = h('div.squad.t');
  private readonly squadCT = h('div.squad.ct');
  private readonly feed = h('div.feed');
  private readonly banner = h('div.banner');
  private readonly prompt = h('div.prompt');
  private readonly progress = h('div.progress', {}, h('i'));
  private readonly cross = h('div.cross', {}, h('i'), h('i'), h('i'), h('i'), h('b'));
  private readonly marker = h('div.marker', {}, h('i'), h('i'), h('i'), h('i'));
  private readonly hurtLayer = h('div.hurts');
  private readonly vignette = h('div.vignette');
  private readonly blind = h('div.blind');
  private readonly board = h('div.board');
  private readonly buy = h('div.buy');
  private readonly spectate = h('div.spectate');
  private readonly confirm = h('div.confirm');
  private readonly place = h('div.place');
  private readonly xp = h('div.xp', { role: 'status' });
  private xpTimer = 0;
  private readonly vitals: HTMLElement;
  private readonly ammo: HTMLElement;
  private readonly tags = h('div.tags');
  private boardKey = '';
  private buyKey = '';
  private slotKey = '';
  private bannerTimer = 0;
  private confirmTimer = 0;
  private lastMoney = -1;
  /** Longest time left seen in this phase: the full length of the fuse. */
  private span = { phase: -1, round: -1, left: 1 };
  private killedBy = '';
  private readonly tally = h('div.tally');
  private tallyTimer = 0;

  constructor(private readonly root: HTMLElement, map: MapDef) {
    this.radar = new Radar(map);
    this.vitals = h('div.vitals', {},
      h('div.stat.health', {}, glyph('health', 'Health'), this.hp, h('div.bar', {}, this.hpBar)),
      h('div.stat.armour', {}, glyph('vest', 'Armour'), this.armor, h('div.bar', {}, this.armorBar)),
      this.gear,
    );
    this.ammo = h('div.ammo', {}, this.slots, h('div.held', {}, h('div.info', {}, this.weapon, this.rounds), h('div.count', {}, this.mag, this.reserve)));
    root.replaceChildren(
      this.blind, this.vignette, this.hurtLayer, this.tags, this.cross, this.marker,
      h('div.topleft', {}, this.radar.el, this.place, this.money),
      h('div.top', {}, this.squadT, h('div.plate', {}, this.scoreT, this.clock, this.scoreCT, this.fuse), this.squadCT),
      this.feed, this.vitals, this.ammo, this.prompt, this.progress, this.board, this.confirm, this.spectate, this.banner, this.xp, this.tally, this.buy,
    );
  }

  /** Experience from the round just played, under the round's result. `level` is 0 unless a new one was reached. */
  earned(gain: number, level: number): void {
    this.xp.replaceChildren(h('b', {}, `+${gain} XP`), ...(level ? [h('span', {}, `You reached level ${level}`)] : []));
    setClass(this.xp, 'show', true);
    clearTimeout(this.xpTimer);
    this.xpTimer = window.setTimeout(() => setClass(this.xp, 'show', false), level ? 5500 : 3500);
  }

  set visible(v: boolean) {
    this.root.hidden = !v;
  }

  update(f: HudFrame): void {
    const { snap } = f;
    const s = snap.self;
    const alive = s !== null;
    setClass(this.root, 'dead', !alive);

    if (s) {
      this.killedBy = '';
      setText(this.hp, String(s.hp));
      setClass(this.vitals, 'low', s.hp <= 25);
      setStyle(this.hpBar, 'width', `${s.hp}%`);
      setText(this.armor, String(s.armor));
      setStyle(this.armorBar, 'width', `${s.armor}%`);
      setClass(this.vitals, 'bare', s.armor === 0);
      setClass(this.gear, 'helmeted', s.helmet);
      setClass(this.gear, 'kitted', s.kit);
      const def = WEAPONS[s.sim.active];
      const gi = gunIndex(s.sim.active);
      const ni = nadeIndex(s.sim.active);
      setText(this.mag, gi >= 0 ? String(s.sim.mag[gi]) : ni >= 0 ? String(s.sim.nades[ni]) : '');
      setText(this.reserve, gi >= 0 ? String(s.sim.reserve[gi]) : '');
      this.renderRounds(gi >= 0 ? def.mag : 0, gi >= 0 ? s.sim.mag[gi] : 0);
      setClass(this.ammo, 'low', gi >= 0 && s.sim.mag[gi] <= def.mag * 0.2);
      setText(this.weapon, s.sim.reloadEnd ? 'Reloading' : def.name);
      this.renderSlots(s.sim.owned, s.sim.active, s.sim.nades);
      this.renderMoney(s.money);
    } else if (f.me) this.renderMoney(f.me.money);
    setText(this.place, f.place.replace('CT Spawn', `${TEAM_NAME[Team.CT]} spawn`).replace('CT Mid', `${TEAM_NAME[Team.CT]} mid`).replace('T Yard', `${TEAM_NAME[Team.T]} yard`).replace('T Spawn', `${TEAM_NAME[Team.T]} spawn`));

    // Crosshair gap tracks the real cone of fire.
    const show = alive && f.ads < 0.6 && !f.showBoard;
    setStyle(this.cross, 'opacity', show || (alive && f.ads >= 0.6) ? '1' : '0');
    setClass(this.cross, 'dot', f.ads >= 0.6);
    setStyle(this.cross, '--gap', `${Math.min(60, 3 + f.spread).toFixed(1)}px`);

    // Clock and score.
    const left = Math.max(0, (snap.phaseEnd - f.serverTick) / TICK_RATE);
    const planted = snap.phase === Phase.Planted;
    const t = planted ? '' : left >= 10 ? `${Math.floor(left / 60)}:${String(Math.floor(left % 60)).padStart(2, '0')}` : left.toFixed(1);
    const label = { [Phase.Warmup]: 'Warmup', [Phase.Buy]: 'Buy time', [Phase.Live]: `Round ${snap.round}`, [Phase.Planted]: f.me?.team === Team.T ? 'Protect it' : 'Defuse it', [Phase.RoundEnd]: 'Round over', [Phase.MatchEnd]: 'Match over' }[snap.phase];
    setText(this.time, planted ? 'Charge set' : t);
    setText(this.stage, label);
    if (this.span.phase !== snap.phase || this.span.round !== snap.round) this.span = { phase: snap.phase, round: snap.round, left: Math.max(1, left) };
    this.span.left = Math.max(this.span.left, left);
    // A planted charge keeps its remaining time secret: the fuse glows whole instead of shortening.
    setStyle(this.fuse, '--left', planted ? '1' : (left / this.span.left).toFixed(3));
    setClass(this.fuse, 'lit', planted);
    setClass(this.clock, 'planted', planted);
    setClass(this.clock, 'alert', planted || (snap.phase === Phase.Live && left < 10));
    setClass(this.fuse, 'alert', snap.phase === Phase.Live && left < 10);
    setText(this.scoreT, String(snap.scoreT));
    setText(this.scoreCT, String(snap.scoreCT));
    for (const [team, el] of [[Team.T, this.squadT], [Team.CT, this.squadCT]] as const) {
      const list = f.roster.filter((r) => r.team === team);
      while (el.childElementCount < list.length) el.append(h('div.man', {}, h('b'), glyph('skull'), h('i')));
      while (el.childElementCount > list.length) el.lastChild?.remove();
      list.forEach((r, i) => {
        const tile = el.children[i] as HTMLElement;
        const up = f.aliveIds.has(r.id);
        setText(tile.firstElementChild as HTMLElement, r.name.charAt(0).toUpperCase());
        setClass(tile, 'out', !up);
        setClass(tile, 'you', r.id === f.me?.id);
        // Health is shown for your own side only.
        const hp = r.team !== f.me?.team ? -1 : !up ? 0 : r.id === f.me.id && s ? s.hp : (snap.players.find((p) => p.id === r.id)?.hp ?? 100);
        setClass(tile, 'known', hp >= 0);
        setStyle(tile.lastElementChild as HTMLElement, 'width', `${Math.max(0, hp)}%`);
      });
    }

    setText(this.prompt, f.prompt ?? '');
    setStyle(this.progress, 'opacity', snap.bomb.progress > 0 ? '1' : '0');
    setStyle(this.progress.firstElementChild as HTMLElement, 'width', `${snap.bomb.progress * 100}%`);
    setText(this.spectate, f.spectating ? [this.killedBy, f.spectating].filter(Boolean).join('\n') : '');
    setStyle(this.blind, 'opacity', f.blind.toFixed(2));

    if (this.buyOpen && !s?.canBuy) this.buyOpen = false;
    this.renderBuy(f);
    this.renderBoard(f);
  }

  private renderSlots(owned: number, active: WeaponId, nades: readonly number[]): void {
    const key = `${owned}|${active}|${nades}`;
    if (key === this.slotKey) return;
    this.slotKey = key;
    const has = { owned } as Parameters<typeof owns>[0];
    const rows: HTMLElement[] = [];
    this.slots.dataset.active = String(active);
    for (const id of [WeaponId.Rifle, WeaponId.Smg, WeaponId.Pistol, WeaponId.Knife, ...GRENADES, WeaponId.Bomb]) {
      if (!owns(has, id)) continue;
      const n = nadeIndex(id);
      const count = n >= 0 && nades[n] > 1 ? [h('span', {}, `×${nades[n]}`)] : [];
      rows.push(h(id === active ? 'div.slot.on' : 'div.slot', {}, ...count, weaponIcon(id), h('kbd', {}, String(WEAPONS[id].slot))));
    }
    this.slots.replaceChildren(...rows);
  }

  /** One mark per round in the magazine, so the count reads without looking at the number. */
  private renderRounds(size: number, left: number): void {
    while (this.rounds.childElementCount < size) this.rounds.append(h('i'));
    while (this.rounds.childElementCount > size) this.rounds.lastChild?.remove();
    for (let i = 0; i < size; i++) setClass(this.rounds.children[i], 'spent', i >= left);
  }
  private renderMoney(v: number): void {
    setText(this.cash, dollars(v));
    if (this.lastMoney >= 0 && v !== this.lastMoney) {
      const d = v - this.lastMoney;
      const el = h(d > 0 ? 'em.gain' : 'em.loss', {}, `${d > 0 ? '+' : '−'}${dollars(Math.abs(d))}`);
      this.money.querySelector('em')?.remove();
      this.money.append(el);
      setTimeout(() => el.remove(), 2200);
    }
    this.lastMoney = v;
  }

  /** Purchasable items in key order for the current team. */
  buyList(team: Team): BuyEntry[] {
    return BUY.filter((b) => !b.team || b.team === team);
  }
  private renderBuy(f: HudFrame): void {
    const s = f.snap.self;
    const team = f.me?.team ?? Team.CT;
    const free = f.snap.phase === Phase.Warmup;
    const key = this.buyOpen && s ? `${s.money}|${s.sim.owned}|${s.armor}|${s.helmet}|${s.kit}|${s.sim.nades}|${team}|${free}` : '';
    if (key === this.buyKey) return;
    this.buyKey = key;
    setClass(this.buy, 'open', key !== '');
    if (!s || !key) return;
    const owned: Record<string, boolean> = {
      smg: owns(s.sim, WeaponId.Smg), rifle: owns(s.sim, WeaponId.Rifle), armor: s.armor >= 100, helmet: s.helmet, kit: s.kit,
      he: s.sim.nades[0] > 0, flash: s.sim.nades[1] > 1, smoke: s.sim.nades[2] > 0,
    };
    this.buy.replaceChildren(
      h('header', {}, h('strong', {}, free ? 'Everything is free in warmup' : `${dollars(s.money)} to spend`), h('span', {}, 'Press a number to buy, B to close')),
      h('div.tray', {}, ...this.buyList(team).map((b, i) => {
        const price = b.item === 'helmet' && s.armor >= 100 ? ECONOMY.helmet : b.price;
        const state = owned[b.item] ? '.owned' : !free && s.money < price ? '.poor' : '';
        return h(`div.item${state}` as 'div', {},
          h('kbd', {}, String(i + 1)), h('span.price', {}, owned[b.item] ? 'Owned' : free ? 'Free' : dollars(price)),
          h('div.pic', {}, b.icon()), h('span.label', {}, b.label), h('small', {}, b.note));
      })),
    );
  }

  private renderBoard(f: HudFrame): void {
    const open = f.showBoard || f.snap.phase === Phase.MatchEnd;
    const key = open ? JSON.stringify([f.roster, [...f.aliveIds], f.snap.scoreT, f.snap.scoreCT]) : '';
    if (key === this.boardKey) return;
    this.boardKey = key;
    setClass(this.board, 'open', open);
    if (!open) return;
    const side = (team: Team, score: number): HTMLElement =>
      h(`section.${team === Team.T ? 't' : 'ct'}` as 'section', {},
        h('header', {}, h('b', {}, String(score)), h('strong', {}, TEAM_NAME[team]), h('span', {}, `${f.roster.filter((r) => r.team === team && f.aliveIds.has(r.id)).length} alive`)),
        h('table', {},
          h('thead', {}, h('tr', {}, h('th', {}, 'Player'), h('th', {}, 'Level'), h('th', {}, 'Kills'), h('th', {}, 'Deaths'), h('th', {}, 'Money'), h('th', {}, 'Ping'))),
          h('tbody', {}, ...f.roster.filter((r) => r.team === team).sort((a, b) => b.kills - a.kills || a.deaths - b.deaths).map((r) => {
            const tr = h('tr', {}, h('td', {}, ...(f.aliveIds.has(r.id) ? [] : [glyph('skull', 'Out')]), r.name), h('td', {}, r.bot ? '' : String(r.level)), h('td', {}, String(r.kills)), h('td', {}, String(r.deaths)), h('td', {}, f.me?.team === team ? dollars(r.money) : ''), h('td', {}, r.bot ? 'Bot' : r.away ? 'Away' : `${r.ping} ms`));
            setClass(tr, 'you', r.id === f.me?.id);
            setClass(tr, 'out', !f.aliveIds.has(r.id));
            return tr;
          })),
        ),
      );
    this.board.replaceChildren(h('p', {}, `Round ${Math.max(1, f.snap.round)}, first to ${RULES.winScore} wins`), side(Team.T, f.snap.scoreT), side(Team.CT, f.snap.scoreCT));
  }

  kill(killer: RosterEntry | undefined, victim: RosterEntry | undefined, weapon: WeaponId, head: boolean, wall: boolean, myId: number): void {
    if (!victim) return;
    const name = (r: RosterEntry): HTMLElement => h(`span.${r.team === Team.T ? 't' : 'ct'}` as 'span', {}, r.name);
    const how: Node = weapon === WeaponId.None ? h('em', {}, 'fell') : weaponIcon(weapon);
    const own = killer && killer.id !== victim.id;
    const row = h('div.row', {}, ...(own ? [name(killer)] : []), how, ...(wall ? [glyph('wall', 'Through a wall')] : []), ...(head ? [glyph('head', 'Headshot')] : []), name(victim));
    if (victim.id === myId) this.killedBy = own ? `${killer.name} got you with ${weapon === WeaponId.None ? 'a fall' : `the ${WEAPONS[weapon].name}`}` : '';
    if (own && killer.id === myId) {
      this.confirm.replaceChildren(glyph(head ? 'head' : 'skull'), h('span', {}, victim.name));
      this.confirm.classList.remove('show');
      void this.confirm.offsetWidth;
      this.confirm.classList.add('show');
      clearTimeout(this.confirmTimer);
      this.confirmTimer = window.setTimeout(() => this.confirm.classList.remove('show'), 1700);
    }
    if (killer?.id === myId || victim.id === myId) row.classList.add('mine');
    this.feed.append(row);
    while (this.feed.childElementCount > 5) this.feed.firstChild?.remove();
    setTimeout(() => row.classList.add('gone'), 5500);
    setTimeout(() => row.remove(), 6000);
  }

  hit(head: boolean, kill: boolean): void {
    this.marker.className = `marker${head ? ' head' : ''}${kill ? ' kill' : ''}`;
    void this.marker.offsetWidth;
    this.marker.classList.add('show');
  }
  /** What passed between you and each enemy this round. An empty list hides it. */
  report(rows: Array<{ name: string; dealt: number; hits: number; taken: number; hitsTaken: number }>): void {
    const cell = (dmg: number, n: number): HTMLElement => h('td', {}, n ? `${dmg} in ${n}` : '0');
    setClass(this.tally, 'show', rows.length > 0);
    if (rows.length) {
      this.tally.replaceChildren(h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Damage'), h('th', {}, 'Given'), h('th', {}, 'Taken'))),
        h('tbody', {}, ...rows.sort((a, b) => b.dealt + b.taken - a.dealt - a.taken).map((r) => h('tr', {}, h('td', {}, r.name), cell(r.dealt, r.hits), cell(r.taken, r.hitsTaken))))));
    }
    clearTimeout(this.tallyTimer);
    this.tallyTimer = window.setTimeout(() => setClass(this.tally, 'show', false), 9000);
  }
  /** `angle` is clockwise from straight ahead. */
  hurt(angle: number, dmg: number): void {
    const arc = h('i');
    arc.style.setProperty('--a', `${angle}rad`);
    this.hurtLayer.append(arc);
    setTimeout(() => arc.remove(), 900);
    this.vignette.style.setProperty('--v', String(Math.min(0.85, 0.25 + dmg / 80)));
    this.vignette.classList.remove('show');
    void this.vignette.offsetWidth;
    this.vignette.classList.add('show');
  }
  announce(title: string, sub: string, team: Team, seconds = 3.5): void {
    this.banner.replaceChildren(h('strong', {}, title), h('span', {}, sub));
    this.banner.style.setProperty('--c', team === Team.None ? 'var(--salt)' : TEAM_COLOR[team]);
    this.banner.classList.add('show');
    clearTimeout(this.bannerTimer);
    this.bannerTimer = window.setTimeout(() => this.banner.classList.remove('show'), seconds * 1000);
  }
  /** Teammate names, positioned in CSS pixels. */
  setTags(list: Array<{ x: number; y: number; name: string; bomb: boolean }>): void {
    while (this.tags.childElementCount < list.length) this.tags.append(h('span'));
    Array.from(this.tags.children as HTMLCollectionOf<HTMLElement>).forEach((el, i) => {
      const t = list[i];
      setStyle(el, 'display', t ? 'block' : 'none');
      if (!t) return;
      setText(el, t.name);
      setClass(el, 'bomb', t.bomb);
      setStyle(el, 'transform', `translate(${t.x.toFixed(0)}px, ${t.y.toFixed(0)}px) translate(-50%, -100%)`);
    });
  }
}

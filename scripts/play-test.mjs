// Plays a private match between two real browsers and checks every step. See docs/TESTING.md.
//
//   npm run test:play                      one round on Saltworks, about a minute
//   npm run test:play -- --map=drydock     the other map
//   npm run test:play -- --full            a whole match, about four minutes
//   npm run test:play -- --engine=flint    with the renderer for computers without a graphics card
//   npm run test:play -- --direct          without a game server, as on GitHub Pages: Ann's browser runs the match
//   npm run test:play -- --shots=folder    also saves screenshots
//
// It starts its own game server, page server and browsers on free ports, and leaves nothing behind. Needs Chrome, Chromium,
// Edge or Brave; set BROWSER to its path if it is not found. The page only offers its inner workings to the development
// server, so that is what this uses. Both players press keys and mouse buttons like anyone; only their aim is set directly.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createPages } from 'vite';
import WebSocket, { WebSocketServer } from 'ws';

const arg = (k) => process.argv.find((a) => a === `--${k}` || a.startsWith(`--${k}=`))?.split('=')[1] ?? (process.argv.includes(`--${k}`) ? '1' : '');
const MAP = arg('map') || 'saltworks';
const FULL = arg('full') !== '';
const SHOTS = arg('shots');
const ENGINE = arg('engine');
const DIRECT = arg('direct') !== '';
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const BROWSER = [process.env.BROWSER, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/brave-browser', '/usr/bin/microsoft-edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].find((p) => p && existsSync(p));
if (!BROWSER) {
  console.error('No browser found. Set BROWSER to the path of Chrome, Chromium, Edge or Brave.');
  process.exit(2);
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), 'fuseline-play-'));
const kids = [];
const closers = [];
let failed = 0;
const check = (what, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'pass' : 'FAIL'}  ${what}${detail === '' ? '' : `  (${detail})`}`);
  return ok;
};
const freePort = () => new Promise((done) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => done(port));
  });
});
const finish = async (code) => {
  for (const c of closers) await Promise.race([Promise.resolve(c()).catch(() => {}), wait(3000)]);
  for (const k of kids) k.kill();
  await wait(700);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  process.exit(code);
};
process.on('SIGINT', () => void finish(130));

/** The network between the page and the server, with a plug to pull. */
const relay = { down: false, links: new Set(), newest: null };
const startRelay = (from, to) => new Promise((done) => {
  const s = net.createServer((c) => {
    if (relay.down) return c.destroy();
    const u = net.connect(to, '127.0.0.1');
    relay.newest = c;
    for (const [a, b] of [[c, u], [u, c]]) {
      a.pipe(b);
      a.on('error', () => b.destroy());
      a.on('close', () => b.destroy());
    }
  }).listen(from, '127.0.0.1', done);
  closers.push(() => s.close());
});

/** Stands in for the public service that introduces browsers to each other. */
const startIntro = (port) => {
  const names = new Map();
  const s = new WebSocketServer({ port, host: '127.0.0.1' });
  s.on('connection', (ws, req) => {
    const id = new URL(req.url, 'http://x').searchParams.get('id');
    if (relay.down) return ws.terminate();
    if (names.has(id)) return ws.send('{"type":"ID-TAKEN"}');
    names.set(id, ws);
    ws.on('close', () => names.delete(id));
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.type === 'HEARTBEAT') return;
      const to = names.get(m.dst);
      if (to) to.send(JSON.stringify({ ...m, src: id }));
      else ws.send(JSON.stringify({ type: 'EXPIRE', src: m.dst, dst: id }));
    });
    ws.send('{"type":"OPEN"}');
  });
  closers.push(() => s.close());
};

/** Runs in the page: records what the server says, and plays by pressing keys. */
const PILOT = `(async () => {
  const [{ NavGrid }, M] = await Promise.all([import('/src/game/bots/NavGrid.ts'), import('/src/shared/math.ts')]);
  const T = (window.__t = { log: [], hunt: false, fire: false, shots: 0, budget: Infinity });
  const key = (type, code) => document.dispatchEvent(new KeyboardEvent(type, { code, bubbles: true }));
  const mouse = (type) => document.dispatchEvent(new MouseEvent(type, { button: 0, bubbles: true }));
  let walking = false, path = [], stood = 0, last = 0, planned = 0;
  const walk = (on) => { if (on !== walking) key(on ? 'keydown' : 'keyup', 'KeyW'); walking = on; };
  setInterval(() => {
    const g = __fuseline.game();
    if (!g) return void (walking = false);
    const s = g.session;
    if (!s.__heard) {
      s.__heard = true;
      const on = s.onEvent;
      s.onEvent = (e) => { if (['hit', 'hurt', 'kill', 'report', 'phase', 'bomb'].includes(e.k)) T.log.push({ ...e, at: s.latest?.round }); on(e); };
    }
    const me = s.prediction.sim, now = performance.now(), phys = __fuseline.phys();
    if (!me || !s.latest?.self || s.latest.phase !== 2) return walk(false);
    const eye = { x: me.x, y: me.y + 1.6, z: me.z };
    const foe = g.enemyTargets()[0];
    const at = foe && { x: foe.x, y: foe.y + 1.05, z: foe.z };
    if (at && phys.lineOfSight(eye, at)) {
      walk(false);
      if (!T.fire) return;
      stood ||= now;
      g.input.yaw = M.yawTo(eye, at);
      g.input.pitch = M.pitchTo(eye, at);
      if (now - stood > 350 && now - last > 330 && T.shots < T.budget) { last = now; T.shots++; mouse('mousedown'); setTimeout(() => mouse('mouseup'), 60); }
      return;
    }
    stood = 0;
    if (!T.hunt) return walk(false);
    if (!path.length || now - planned > 4000) {
      const { spawnsT, spawnsCT } = phys.map;
      path = NavGrid.for(phys).path(me, (g.team === 1 ? spawnsCT : spawnsT)[2].pos);
      planned = now;
    }
    while (path.length > 1 && M.dist2d(path[0], me) < 0.6) path.shift();
    if (!path.length) return walk(false);
    g.input.yaw = M.yawTo(eye, path[0]);
    g.input.pitch = 0;
    walk(true);
  }, 15);
})()`;

const openBrowser = async (name) => {
  const home = join(dir, name);
  const kid = spawn(BROWSER, ['--headless=new', '--no-first-run', '--disable-background-networking', '--mute-audio', '--ignore-gpu-blocklist', '--use-angle=' + (process.platform === 'linux' ? 'vulkan' : 'default'),
    '--enable-features=Vulkan', '--disable-features=WebRtcHideLocalIpsWithMdns', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    `--user-data-dir=${home}`, '--remote-debugging-port=0', 'about:blank'], { stdio: 'ignore' });
  kids.push(kid);
  const file = join(home, 'DevToolsActivePort');
  for (let i = 0; i < 100 && !existsSync(file); i++) await wait(100);
  await wait(200);
  const port = readFileSync(file, 'utf8').split('\n')[0];
  let page;
  for (let i = 0; i < 50 && !page; i++) {
    page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page');
    if (!page) await wait(100);
  }
  const ws = new WebSocket(page.webSocketDebuggerUrl, { maxPayload: 1e9 });
  await new Promise((r) => ws.once('open', r));
  const waiting = new Map();
  const problems = new Set();
  let n = 0;
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.id) {
      waiting.get(m.id)?.(m);
      waiting.delete(m.id);
    } else if (m.method === 'Runtime.exceptionThrown') problems.add(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    else if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type)) problems.add(m.params.args.map((a) => a.value ?? a.description).join(' ').slice(0, 300));
    else if (m.method === 'Network.responseReceived' && m.params.response.status >= 400) problems.add(`${m.params.response.status} ${m.params.response.url}`);
  });
  const cmd = (method, params = {}) => new Promise((r) => {
    waiting.set(++n, r);
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  const js = async (code) => {
    const r = await cmd('Runtime.evaluate', { expression: `(async()=>{${code}})()`, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.result?.exceptionDetails) throw new Error(`${name}: ${r.result.exceptionDetails.exception?.description}`);
    return r.result?.result?.value;
  };
  const until = async (test, seconds = 30) => {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(100)) {
      const v = await js(`return (${test}) || null`);
      if (v) return v;
    }
    return null;
  };
  await cmd('Page.enable');
  await cmd('Runtime.enable');
  await cmd('Network.enable');
  await cmd('Emulation.setDeviceMetricsOverride', { width: 960, height: 540, deviceScaleFactor: 1, mobile: false });
  await cmd('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.getItem('fuseline.settings') || localStorage.setItem('fuseline.settings', JSON.stringify({ name: '${name}', quality: 'low', volume: 0 }))` });
  closers.push(() => cmd('Browser.close'));
  const me = {
    name, js, until, problems,
    go: async (url) => {
      await cmd('Page.navigate', { url });
      await wait(500);
      return until("window.__fuseline && document.querySelector('.start') && !document.querySelector('.dock').hidden", 60);
    },
    click: (label) => js(`const b=[...document.querySelectorAll('button')].find((b)=>b.textContent===${JSON.stringify(label)}); if(!b) throw new Error('No button ${label}'); b.click()`),
    shot: async (k) => {
      if (SHOTS) writeFileSync(join(SHOTS, `${k}-${name}.jpg`), Buffer.from((await cmd('Page.captureScreenshot', { format: 'jpeg', quality: 85 })).result.data, 'base64'));
    },
    state: () => js(`const g=__fuseline.game(); if(!g) return null; const s=g.session, l=s.latest; return { id:s.id, team:g.team, map:g.map.name, phase:l?.phase, round:l?.round, score:[l?.scoreT,l?.scoreCT], money:l?.self?.money, armor:l?.self?.armor, hp:l?.self?.hp, x:l?.self?.sim.x, z:l?.self?.sim.z,
      roster:[...s.roster.values()].map(({id,name,team,kills,deaths,away,bot})=>({id,name,team,kills,deaths,away,bot})) }`),
    log: () => js('return __t.log'),
  };
  return me;
};
const teams = (p) => p.js("return Object.fromEntries([...document.querySelectorAll('.team')].map((t)=>[t.querySelector('h3').textContent,[...t.querySelectorAll('li:not(.bots)')].map((l)=>l.firstChild.textContent)]))");

const main = async () => {
  const [serverPort, relayPort, pagePort] = [await freePort(), await freePort(), await freePort()];
  let serverLog = '';
  if (DIRECT) {
    startIntro(relayPort);
    Object.assign(process.env, { STATIC_HOST: '1', GAME_SERVER: '', INTRO_SERVER: `ws://127.0.0.1:${relayPort}` });
  } else {
    const server = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], { env: { ...process.env, PORT: String(serverPort), HOST: '127.0.0.1', DATA_DIR: join(dir, 'data'), BOTS: '0', ALLOWED_ORIGINS: `http://127.0.0.1:${pagePort}` } });
    kids.push(server);
    for (const s of [server.stdout, server.stderr]) s.on('data', (d) => (serverLog += d));
    await startRelay(relayPort, serverPort);
    // The page and the game server are strangers to each other here, as in production.
    process.env.GAME_SERVER = `ws://127.0.0.1:${relayPort}/ws`;
  }
  const pages = await createPages({ cacheDir: join(dir, 'vite'), logLevel: 'error', server: { port: pagePort, host: '127.0.0.1', strictPort: true, watch: null, hmr: false } });
  await pages.listen();
  closers.push(() => pages.close());
  const url = `http://127.0.0.1:${pagePort}/?${ENGINE === 'flint' ? 'engine=flint' : 'webgl'}${DIRECT ? '&bots=0' : ''}`;

  const ann = await openBrowser('Ann');
  const ben = await openBrowser('Ben');
  check('Ann sees the menu', await ann.go(url));
  check('Ben sees the menu', await ben.go(url));

  // --- The same lobby ---
  await ann.click('Play with friends');
  await ann.click('Open a new lobby');
  const code = await ann.until("document.querySelector('.invite b')?.textContent");
  check('Ann opens a lobby', /^[A-Z2-9]{5}$/.test(code), code);
  await ben.click('Play with friends');
  await ben.js("document.querySelector('.code input').value = 'ZZZZZ'; document.querySelector('.dock .start').click()");
  check('a wrong code is refused', await ben.until("document.querySelector('.status').textContent.includes('No lobby')"));
  check('the invitation link opens', await ben.go(`${url}&lobby=${code}`));
  check('and fills in the code', (await ben.js("return document.querySelector('.code input').value")) === code);
  await ben.click('Join lobby');
  check('Ben is in the same lobby', await ann.until("document.querySelectorAll('.team li:not(.bots)').length === 2"));
  const bensLink = relay.newest;

  // --- Sides, map and start ---
  await ann.click('Join Wardens');
  await wait(300);
  await ben.click('Join Raiders');
  await wait(400);
  const [seenA, seenB] = [await teams(ann), await teams(ben)];
  check('both see the sides they picked', JSON.stringify(seenA) === JSON.stringify(seenB) && seenA.Wardens[0] === 'Ann' && seenA.Raiders[0] === 'Ben', JSON.stringify(seenA));
  check('only the leader can start', !(await ben.js("return [...document.querySelectorAll('.launch button')].some((b)=>b.textContent==='Start match')")));
  await ann.js(`const m=document.querySelector('.launch select'); m.value='${MAP}'; m.dispatchEvent(new Event('change'))`);
  await wait(300);
  await ann.shot('1-lobby');
  await ann.click('Start match');
  for (const p of [ann, ben]) {
    check(`${p.name} is in the match`, await p.until("__fuseline.game()?.session.latest", 60));
    await p.js(PILOT);
  }
  let [a, b] = [await ann.state(), await ben.state()];
  check('on the chosen map, on the chosen sides', a.map.toLowerCase() === MAP && b.map === a.map && a.team === 2 && b.team === 1, `${a.map}, Ann ${a.team}, Ben ${b.team}`);

  // --- Buying, then a dropped connection in the middle of a round ---
  check('the first round begins', await ben.until("__fuseline.game()?.session.latest?.phase === 1", 60));
  const items = await ben.js("return __fuseline.game().hud.buyList(1).map((b)=>b.item)");
  await ben.js(`document.dispatchEvent(new KeyboardEvent('keydown',{code:'Digit${items.indexOf('armor') + 1}',bubbles:true}))`);
  check('Ben buys armour with the keyboard', await ben.until("__fuseline.game().session.latest.self?.armor === 100", 5));
  await ann.until("__fuseline.game()?.session.latest?.phase === 2", 30);
  await wait(500);
  const before = await ben.state();
  relay.down = true;
  if (DIRECT) await ben.js('__fuseline.game().session.transport.drop()');
  else bensLink.destroy();
  check('Ben is told the connection was lost', await ben.until("document.querySelector('.status').textContent.includes('Connection lost')", 15));
  check('Ann sees Ben as away', await ann.until("[...__fuseline.game().session.roster.values()].some((r)=>r.name==='Ben'&&r.away)", 15));
  await ben.shot('2-dropped');
  await wait(1500);
  relay.down = false;
  check('Ben gets back in without doing anything', await ben.until("__fuseline.game()?.session.latest?.self", 30));
  await wait(300);
  const after = await ben.state();
  const same = (k) => JSON.stringify(before[k]) === JSON.stringify(after[k]);
  check('to the same place, side, money, armour and round', ['id', 'team', 'money', 'armor', 'hp', 'round'].every(same), `id ${after.id}, $${after.money}, armour ${after.armor}`);
  check('and is no longer away', await ann.until("[...__fuseline.game().session.roster.values()].every((r)=>!r.away)", 5));
  if (await ben.js("return !document.querySelector('#menu').hidden")) await ben.click('Resume');

  // --- A fight. Ben fires once, Ann as often as it takes ---
  await ben.js('Object.assign(__t, { fire: true, budget: 1 })');
  await ann.js('Object.assign(__t, { fire: true, hunt: true })');
  check('Ann finds Ben and hits', await ann.until("__t.log.some((e)=>e.k==='hit')", 60));
  await ann.shot('3-fight');
  check('the round ends when Ben is out', await ann.until("__fuseline.game()?.session.latest?.phase === 4", 60));
  await wait(400);
  await ann.shot('4-round-over');
  await ben.shot('4-round-over');
  const [la, lb] = [await ann.log(), await ben.log()];
  [a, b] = [await ann.state(), await ben.state()];
  const sum = (l, k) => l.filter((e) => e.k === k && e.at === 1).reduce((n, e) => n + e.dmg, 0);
  const rowA = la.find((e) => e.k === 'report')?.rows[0];
  const rowB = lb.find((e) => e.k === 'report')?.rows[0];
  check('Ben felt every hit Ann landed', sum(la, 'hit') > 0 && sum(la, 'hit') === sum(lb, 'hurt'), `${sum(la, 'hit')} and ${sum(lb, 'hurt')}`);
  check('both damage reports agree', rowA && rowB && rowA.dealt === rowB.taken && rowA.hits === rowB.hitsTaken && rowA.taken === rowB.dealt && rowA.hitsTaken === rowB.hits, JSON.stringify({ Ann: rowA, Ben: rowB }));
  check('Ann dealt exactly the 100 health Ben had', rowA?.dealt === 100);
  check('the report is on both screens', /100 in/.test(await ann.js("return document.querySelector('.tally.show')?.textContent ?? ''")) && /100 in/.test(await ben.js("return document.querySelector('.tally.show')?.textContent ?? ''")));
  const line = (s) => s.roster.map((r) => `${r.name} ${r.kills}-${r.deaths}`).sort().join(', ');
  check('both agree on the score', JSON.stringify(a.score) === JSON.stringify(b.score) && a.score[1] === 1 && a.score[0] === 0, a.score.join(' to '));
  check('and on kills and deaths', line(a) === line(b) && line(a) === 'Ann 1-0, Ben 0-1', line(a));

  if (FULL) {
    await ben.js('Object.assign(__t, { fire: false })');
    // Ann wins every round, first for one side and, after the sixth, for the other.
    check('the match is played to its end', await ann.until("__fuseline.game()?.session.latest?.phase === 5", 420));
    await wait(500);
    [a, b] = [await ann.state(), await ben.state()];
    await ann.shot('5-match-over');
    check('sides were swapped at half time', a.team === 1 && b.team === 2);
    check('both see the same final score', JSON.stringify(a.score) === JSON.stringify(b.score) && a.score[0] === 7 && a.score[1] === 0, a.score.join(' to '));
    check('and the same table', line(a) === line(b) && line(a) === 'Ann 7-0, Ben 0-7', line(a));
    check('the winner is named on both screens', (await ann.js("return document.querySelector('.banner').textContent")).includes('Raiders win the match') && (await ben.js("return document.querySelector('.banner').textContent")).includes('Raiders win the match'));
    check('a private match gave no experience', (await ann.js("return JSON.parse(localStorage.getItem('fuseline.career.online')).xp")) === 0);
  }

  await ben.js("__fuseline.input.unlock()");
  await wait(400);
  await ben.click('Leave match');
  check('Ann sees Ben leave', await ann.until("![...__fuseline.game().session.roster.values()].some((r)=>r.name==='Ben')", 10));
  if (DIRECT) {
    check('Ben joins again after leaving', (await ben.go(`${url}&lobby=${code}`)) && (await ben.click('Join lobby'), await ben.until("__fuseline.game()?.session.latest", 30)));
    await ann.js('__fuseline.input.unlock()');
    await wait(400);
    await ann.click('Leave match');
    check('Ben is told when Ann, who runs the match, leaves', await ben.until("document.querySelector('.status').textContent.includes('has left, so the match is over')", 10));
  }
  for (const p of [ann, ben]) check(`no errors or warnings in ${p.name}'s console`, p.problems.size === 0, [...p.problems].join(' | '));
  check('no faults on the server', !/fault|Error|could not/i.test(serverLog), serverLog.split('\n').slice(1).join(' ').slice(0, 300));
};

const limit = setTimeout(() => {
  console.error('FAIL  gave up waiting');
  void finish(1);
}, FULL ? 600_000 : 240_000);
main().catch((e) => {
  failed++;
  console.error('FAIL ', e.message);
}).finally(() => {
  clearTimeout(limit);
  console.log(failed ? `\n${failed} checks failed` : '\nAll checks passed');
  void finish(failed ? 1 : 0);
});

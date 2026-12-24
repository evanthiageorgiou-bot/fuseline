# Fuseline

A tactical 5v5 FPS vertical slice for the browser. TypeScript, a renderer written for this game, Rapier physics, and an authoritative 64 Hz Node server.

**[Play it in your browser](https://evanthiageorgiou-bot.github.io/fuseline/)** against bots. It needs a mouse and keyboard, but no graphics card: weak computers get a simpler picture, drawn by the processor. [Flint](#flint-the-renderer), the renderer, does both.

![Main menu](docs/menu.jpg)

| Buying in warmup | A live round |
|---|---|
| ![Buy menu](docs/buy.jpg) | ![Match view](docs/match.jpg) |

## Installation

Needs Node 20.19 or newer (tested on 22).

```bash
npm install
```

## Development

```bash
npm run dev
```

Then open http://localhost:5173. **Play with bots** needs no server. **Play online** finds a match on the Node server that `dev` also starts, and **Play with friends** opens a private lobby there.

| Task | npm | pnpm |
|---|---|---|
| Install | `npm install` | `pnpm install` |
| Client and server with reload | `npm run dev` | `pnpm dev` |
| Tests | `npm test` | `pnpm test` |
| Two browsers play a match | `npm run test:play` | `pnpm test:play` |
| Typecheck and production build | `npm run build` | `pnpm build` |
| Serve the production build (port 8080) | `npm start` | `pnpm start` |

[docs/TESTING.md](docs/TESTING.md) describes the tests and a plan for trying the game with people.

Server environment variables:

| Name | Default | Meaning |
|---|---|---|
| `PORT`, `HOST` | 8080, 0.0.0.0 | Where to listen |
| `TEAM_SIZE` | 5 | Players a side, 1 to 5 |
| `BOTS`, `BOT_DIFFICULTY` | on | `BOTS=0` turns bots off; difficulty is 0 to 1 |
| `QUEUE_WAIT` | 15 | Seconds to look for people before bots fill the empty places |
| `MAX_MATCHES` | 6 | Matches running at once |
| `MAX_CONNECTIONS` | 200 | Open connections altogether |
| `MAX_PER_ADDRESS` | 10 | Open connections from one IP address (or one IPv6 /64 network) |
| `CONNECTS_PER_MINUTE` | 30 | New connections a minute from one address. Also slows down guessing lobby codes |
| `TRUST_PROXY` | off | Set to 1 behind a reverse proxy, so the limits see real addresses. Leave it off without one, or anyone can pretend to be any address |
| `ALLOWED_ORIGINS` | any | Websites allowed to connect, separated by commas, such as `https://you.github.io`. Include the server's own address if it also serves the page |
| `DATA_DIR` | `data` | Folder for `accounts.json`. Back it up: it holds everyone's progress |
| `STATIC_DIR` | the built client | Files to serve |

URL parameters: `?engine=flint` draws on the processor, `?engine=full` uses the older Three.js renderer (add `?webgl` to keep that one off WebGPU), `?debug` opens the performance overlay, `?manifest=name.json` loads another manifest from `public/assets/`.

Build variables for the client:

| Name | Meaning |
|---|---|
| `GAME_SERVER` | Address of a game server hosted elsewhere, such as `wss://play.example.com/ws` |
| `STATIC_HOST` | Set to 1 for a host that only serves files. Without `GAME_SERVER`, friends then play directly between their browsers and there is no public matchmaking |
| `INTRO_SERVER` | The [PeerServer](https://github.com/peers/peerjs-server) that introduces those browsers to each other. The free public one unless set |

## Multiplayer setup

**Without any server.** On the published page, **Play with friends** needs nothing else. The browser of whoever opens the lobby runs the lobby and the match, with the same code as the game server, and up to nine friends connect straight to it (WebRTC). Bots fill the empty places.

```
 Friend's browser ──┐
 Friend's browser ──┼── direct connections ── browser that opened the lobby: lobby, rules, bots
 Friend's browser ──┘
        └── first hello only ── public introduction service (PeerServer) and address lookup (STUN)
```

What that costs compared with a server is under Known limitations. The introduction service is a free public one without guarantees; if it is down, new players cannot join, but running matches go on.

**On one computer or a home network.** `npm run dev` is enough for two browser windows on one computer. For others on the network, run `npm run build` and `npm start`, and let them open `http://<your address>:8080`.

**With your own server.** This adds public matchmaking, accounts and ratings, and nobody's computer has to run the match. Host the page and the game server separately, or let the server do both. Either way browsers need the server behind HTTPS.

```
 Browser ──https──> static host (GitHub Pages)      page, models, sounds, bot matches
    │
    └─────wss────> TLS proxy ──ws──> Node server    lobbies, matches, accounts
                                        ├── /ws      game connections, limited per address and altogether
                                        ├── /health  for monitoring
                                        └── DATA_DIR/accounts.json
```

One process holds every lobby and match in memory, so run exactly one per address. It kept up easily with 12 bot-filled matches at once on a Ryzen 5 7520U laptop (32 snapshots a second to each, about 350 MB of memory, about 10 KB/s to each player). Those matches had one person each, so raise `MAX_MATCHES` above 6 step by step while watching `/health`.

## Deployment

### Game server

With Docker:

```bash
docker build -t fuseline .
```

```bash
docker run -d --name fuseline --restart unless-stopped -p 127.0.0.1:8080:8080 -v fuseline-data:/data -e TRUST_PROXY=1 -e ALLOWED_ORIGINS=https://evanthiageorgiou-bot.github.io fuseline
```

Without Docker, use `npm ci`, `npm run build` and `npm start` with the same variables, under something that restarts it, such as systemd.

Put a proxy with a certificate in front. With [Caddy](https://caddyserver.com) this is the whole configuration:

```
play.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

The Dockerfile and this proxy setup have not been run yet: neither program was available on the development machine. The server itself was tested as built, with production dependencies only.

**Health.** `GET /health` answers 200 with players, matches, lobbies, memory, `tickMs` (time to simulate one tick, which must stay well under 15) and `lagMs` (the longest recent stall). While stopping it answers 503. It names nobody, but anyone can read it unless the proxy blocks it.

**Restarting.** On `SIGTERM` the server tells everyone, saves accounts and exits. Running matches end. Back up `accounts.json`.

### Page

Every push to `main` runs the tests and, if they pass, publishes the page to GitHub Pages (`.github/workflows/pages.yml`). To switch online play on there, set the repository variable `GAME_SERVER` (Settings, Secrets and variables, Actions, Variables) to `wss://play.example.com/ws` and run the workflow again. Without it the page offers bot matches and direct matches among friends.

Update the server before the page. An old page gets a message asking for a reload if the two no longer understand each other.

## Controls

WASD move, Space jump, C or Ctrl crouch, Shift walk, mouse 1/2 fire/aim, R reload, E plant or defuse, 1 to 5 or wheel or Q switch, B buy, F inspect, Tab scoreboard, F3 performance.

## Architecture

```
src/shared/   Simulation used by every host: movement, weapons, hitboxes, map, wire protocol, config tables
src/game/     Match rules, bots, grenades, lag compensation. No I/O, so it runs in Node, a Web Worker and tests
src/server/   HTTP and WebSocket shell around src/game
src/client/   Rendering, input, audio, prediction and interpolation, HUD
scripts/      Dev runner, two-browser test, model preparation, renderer build
tests/        Rules, movement, netcode, security, lobby, running server, full bot matches
```

The client sends input commands only. The server simulates at 64 Hz, rewinds hitboxes to what the shooter saw, and replies with snapshots. The client predicts its own movement with the same code and replays unacknowledged commands. Bots produce the same input commands as players.

### Flint, the renderer

Flint (`src/client/flint/`) draws every quality level. It has two halves behind one interface, `render/Display.ts`, and a player downloads only the one in use. Three.js no longer draws anything in a normal game; it loads the models, holds the scene and moves the skeletons.

**With a graphics card** (`flint/card/`, WebGL2): Low, Medium, High and Ultra.

- **The level is one block of memory**, cut into 7 metre pieces. Pieces outside the view are skipped, and so are pieces and soldiers that buildings hide completely (`Hidden.ts`).
- **Sun shadows of the level are drawn once.** Only what moves is drawn into a second, small shadow picture each frame, and walls that no moving thing can shade skip the second lookup.
- **Every dot is shaded once.** Distances are drawn first, nearest things leading.
- **Thinned models** stand in for shadows, distances and far soldiers.
- **Steady resolution.** If a computer cannot hold 60 fps, the picture shrinks in small steps, to 60% of its size at most, and grows back when it can (`Pace.ts`). Only Auto also changes the level.

**Without one**: Fastest. `flint.c` draws the picture on the processor, compiled to a 29 KB WebAssembly file with SIMD, and the page shows it on a plain 2D canvas.

What makes that half fast:

- **Light is worked out ahead of time** at four dots a metre: sun, shadows, sky, bounce and lamps. Drawing a wall is one texture times one light value.
- **Nearest first, hidden things skipped.** Walls are drawn front to back. For every 8 by 8 pixels it knows the furthest thing drawn, so whatever lies behind is dropped before any of its pixels are looked at. The same test skips soldiers behind walls.
- **Eight pixels at a time.** Depth is tested before textures are read. Perspective is exact every eighth pixel and blended in between.
- **Thinned models and small textures**, made once from the full ones.
- **The resolution follows the computer**, from 216 to 1080 rows, stretched to fill the window.

It runs on one thread, because sharing memory between threads needs HTTP headers that GitHub Pages cannot send. Bot matches already use a second core.

Auto picks the processor when there is no usable graphics card, when the browser reports 4 GB of memory or less, or after a visit where even the lowest quality was too slow. Settings also has it as Fastest.

`npm run flint` compiles `flint.c`; it needs clang and `wasm-ld`. The compiled file is in the repository, so nobody else needs them. It is C rather than Rust because both become the same kind of WebAssembly through the same compiler back end, so no speed was expected from a rewrite; that was not measured.

The older renderer (`render/Stage.ts`) stays for working out light and for comparing pictures.

**Maps.** Saltworks and Drydock, both with two bomb sites. Each is a file in `src/shared/map/` holding its blocks, lamps, spawns and bot routes.

**Matchmaking.** `src/game/Lobby.ts` groups waiting players by skill rating, balances the two sides, rotates maps and fills empty places with bots.

**Private lobbies.** Friends join with a five-character code or an invitation link, pick sides, and the leader picks the map and starts. Bots fill the rest and nobody else is let in. These matches earn no experience or rating, so friends cannot farm each other. Without a server, `src/client/worker/lobby.worker.ts` runs this same lobby in the leader's browser, and `src/client/net/Peer.ts` holds the direct connections.

**Reconnecting.** If a connection drops, a bot plays on in that place for 90 seconds, keeping its weapons, money and score. The client keeps trying for 75 seconds and returns to the same place; after a page reload, Play online does the same. The place belongs to the account code. Quitting a match with people on both sides, or not coming back, counts as a loss.

**Accounts.** Each browser makes a random account code on its first visit. Whoever has the code has the account, so there is no password or email, and no way to recover a lost code. The server stores only a hash of it. Skill rating changes only in matches with people on both sides. Progress against bots is kept in the browser.

### Security

The server decides everything that counts, and clients only send key presses and requests. Each line here has a test in `tests/`:

- **Seeing through walls.** Enemies are left out of a client's data until they are about to come into view, also behind thick smoke. A scan of all traffic in a ten-client match on each map finds no exact position of an unseen enemy.
- **Sounds, shots and kills.** From unseen players these carry a position rounded to a metre and no name. Distant footsteps are not sent.
- **Grenades, charge and money.** Enemy grenades in the air are sent only to those who could see them. Defenders are never told where a dropped charge is, and enemy money is private.
- **Actions.** Speed, fire rate, ammunition, owned weapons, buying, planting, defusing and the buy phase freeze are enforced. Each shot's spread is picked by the server.
- **Lag compensation.** A shot cannot suddenly look further back in time than that player usually does.
- **Identity.** Messages act only for the connection they came from. Two players in a match cannot share a name. A dropped player's place opens only with their account code, which is never sent to anyone.
- **Hostile traffic.** Malformed messages, floods, oversized messages, too many connections and other websites are turned away. A fault in one match does not end the others.

What it does not stop is listed under Known limitations.

## Assets

`public/assets/manifest.json` lists every slot. A slot with `url: null` uses a built-in procedural asset; a missing or broken file logs a warning and does the same.

| | Source |
|---|---|
| Guns, machete, HE grenade, soldiers, hands, barrels, barriers, car, wall fittings | External GLB files, see [credits](public/assets/models/CREDITS.md) |
| Wall, floor and wood surfaces, sky | Photo-scanned textures and an HDR sky from Poly Haven |
| Map geometry, crates, truck, flash and smoke grenades, charge | Built in code |
| Sounds | Synthesised in code |
| Bounced light in `light/` | Worked out by the game, see below |

The SMG is CC BY 4.0: keep the credit to Kutejnikov in the menu if you ship it. It and the rifle resemble real firearms, so check likeness rights before commercial use. The soldier's base mesh was AI-generated by its publisher.

### Replacing a model

Put the file in `public/assets/models/` and set `url`. No code changes are needed. Other slot fields:

| Field | Meaning |
|---|---|
| `scale`, `rotation` (degrees), `offset` | Fit the model to game space: metres, muzzle toward -Z, origin at the top of the pistol grip |
| `node` | Use one node of a file, so several slots can share it |
| `nodes` | Names of the `muzzle`, `eject`, `magazine`, `bolt` and `hand` nodes |
| `clips` | Animation names. Without clips, magazine and bolt are moved by code |
| `grip` | `right` and `left` hand positions and the `sight` height |
| `repeat` | Props: tile along the block's long side instead of stretching |
| `solidHeight` | Props: share of the model's height that is solid, when thin parts stick out on top |
| `retarget` | Characters: drive a Mixamo-style skeleton with the game's poses instead of its own clips |

Good CC0 sources: polyhaven.com (HDRIs, textures, props), ambientcg.com (textures), opengameart.org (check each licence), freesound.org (filter by CC0). Output from generators such as Meshy, Tripo or Rodin usually needs decimating and its scale and origin fixed; check the licence of your plan.

`scripts/prepare-models.mjs` is the script that built the current files from the original downloads. It needs `@gltf-transform/core`, `@gltf-transform/extensions`, `@gltf-transform/functions`, `meshoptimizer` and `sharp`, which are not project dependencies.

`scripts/prepare-environment.mjs` does the same for the surfaces, sky and props.

After either of them, run `python3 scripts/shrink-assets.py` (needs numpy and Pillow). It recompresses the files, makes the small textures the game starts with, and splits the sky into a lighting file and a picture.

### After changing a map

Bounced light is worked out ahead of time and stored in `public/assets/light/`. If a map changes, the game notices, ignores the old file and works the light out while loading, which adds a few seconds, and `npm test` fails as a reminder. To save new files, run `await __fuseline.saveLight()` in the browser console of the development server and move the downloads into that folder.

Flint cannot do without its files. After changing a map, a surface or a model, open the development server with `?engine=full`, run `await __fuseline.saveFlint()` in the console (about a minute and a half) and move the downloads into `public/assets/flint/`.

## Performance

Measured at 1920x1080 on a Ryzen 5 7520U laptop with its built-in AMD 610M graphics, in a 5v5 match with bots, frame cap off:

| Quality | Saltworks | Drydock |
|---|---|---|
| Ultra | 69 fps | 66 fps |
| High | 83 fps | 88 fps |
| Medium | 79 fps | |
| Low (1536x864) | 143 fps | |

The older renderer managed 23 fps at Ultra, 37 at High and 77 at Low on Saltworks. These are single runs of 9 seconds, and runs differ by a few frames.

With the browser's normal 60 fps cap, Ultra averaged 59.6 fps on Saltworks and 58.4 on Drydock over 20 seconds, with the slowest 1% of frames at 24 and 27 ms. Drydock shrank its picture to 95% for part of that. The first four seconds of a match are rougher, about 55 fps, and single frames of 100 to 150 ms can still happen.

A first visit downloads about 12 MB before the menu appears. Full-size surface textures, about 6 MB more, arrive while the menu is up, except at Low quality.

### Without a graphics card

Measured on the same laptop: graphics card switched off in the browser (no WebGL at all), the browser held to two processor cores, other programs open, 1280x720 window, 14 seconds of a 5v5 bot match, the browser's normal 60 fps cap. The slower processors are imitated by the browser's throttling, which slows the page's main thread only. No real 4 GB laptop has been tried yet.

| Processor | Map | Average | Slowest 1% of frames | Menu ready after |
|---|---|---|---|---|
| Ryzen 5 7520U, two cores | Saltworks | 59 fps | 21 ms | 3.9 s |
| Same | Drydock | 58 fps | 23 ms | 3.1 s |
| Made twice as slow | Saltworks | 59 fps | 25 ms | 5.1 s |
| Made three times as slow | Saltworks | 42 fps | 38 ms | 7.3 s |

The whole browser used 0.9 to 1.2 GB while playing, of which Flint's own memory is about 50 MB. In the slower cases the picture is at or near its smallest size, 384 by 216. Before Flint, the game never got into a match without a graphics card.

## Known limitations

- Without a graphics card the graphics are simpler: a lower resolution on slow computers, no reflections, no surface relief, no moving shadows except a soft patch under soldiers, and the skyline is a flat picture.
- Flint uses WebGL2, not WebGPU. It has been run on one graphics card, an AMD 610M.
- **Aimbots are not detected.** They only use what a player can see anyway.
- **A modified client can see slightly ahead.** By pretending to be slow (up to 200 ms) it is sent enemies a little earlier, no more than someone with a truly slow line. Shots can look up to 250 ms back, fully so in a player's first moments, before their usual delay is known.
- **A modified client can hold back its movement and catch up at once**, like a stuttering connection, by up to a fifth of a second.
- **Shots tell roughly where the shooter is**, to the nearest metre at any distance. Explosions, flashes, smoke clouds and the kill feed go to everyone, and dead players see what living teammates see, so they can pass it on by voice.
- **The account code is the only key to an account.** It cannot be changed or recovered. Over plain `ws://` it can be read on the way, so use `wss://` outside your own network.
- **No kicks, bans or reports.** Look-alike letters in names are not caught. The lobby code is part of the invitation link, so whoever sees the link can join.
- **In matches without a server, the player who opened the lobby has to be trusted.** Their computer knows where everyone is and decides every hit, so a changed game there could cheat in any way. The others are checked as on a server. The leader also has no delay, and the match ends when they leave.
- **In matches without a server, players can find out each other's IP address**, and the introduction service sees it as well. The menu says so.
- Some networks, often mobile or company ones, do not allow direct connections, and there is no relay to fall back on. Direct matches have been tested between browsers on one computer, not yet between two homes.
- Limits per address do not stop an attack from many addresses. That needs protection in front of the server.
- Snapshots are sent whole, over TCP WebSockets. No delta compression.
- Accounts live in one JSON file on one server. There are no friend lists, and a private lobby does not queue together for public matches.
- Map balance was measured with bots only. In the last measurements attackers won 68 of 121 rounds on Saltworks and 106 of 235 on Drydock; people will play differently.
- Matches and lobbies live in one server's memory, so restarting it ends them and they cannot be spread over several servers.
- Players do not collide with each other. Falls are animated, not simulated, and nobody drops their weapon or sprints.
- Soldiers share one body per team, with five faces each. Fingers on third-person hands are fixed.
- No cascaded shadows; bounced light is stored per vertex, not in lightmaps (the processor half does use lightmaps).
- The concrete barriers taper, but their collision is a plain box. Decals are flat quads trimmed at surface edges by collision, so they ignore visual-only trim such as shutters. Windows are recessed visually but solid and flat for bullets.
- The client bundle is about 2 MB gzipped, partly because Rapier's WebAssembly is inlined. Textures are WebP, not KTX2.

## Licence

The code is released under the [MIT licence](LICENSE).

The models, textures and sky in `public/assets/` are third-party work and keep their own licences: mostly CC0, with the hands under MIT and the submachine gun under CC BY 4.0, which requires credit to Kutejnikov. The [credits](public/assets/models/CREDITS.md) list every file, its author and what was changed.

# Fuseline

A tactical 5v5 FPS vertical slice for the browser. TypeScript, Three.js (WebGPU with a WebGL2 fallback), Rapier, and an authoritative 64 Hz Node server.

**[Play it in your browser](https://evanthiageorgiou-bot.github.io/fuseline/)** against bots. It needs a mouse and keyboard.

![Main menu](docs/menu.jpg)

| Buying in warmup | A live round |
|---|---|
| ![Buy menu](docs/buy.jpg) | ![Match view](docs/match.jpg) |

## Run it

Needs Node 20.19 or newer (tested on 22).

```bash
npm install
```

```bash
npm run dev
```

Then open http://localhost:5173. **Play with bots** needs no server. **Play online** finds a match on the Node server that `dev` also starts.

| Task | npm | pnpm |
|---|---|---|
| Install | `npm install` | `pnpm install` |
| Client and server with reload | `npm run dev` | `pnpm dev` |
| Tests | `npm test` | `pnpm test` |
| Typecheck and production build | `npm run build` | `pnpm build` |
| Serve the production build (port 8080) | `npm start` | `pnpm start` |

Server environment variables:

| Name | Default | Meaning |
|---|---|---|
| `PORT`, `HOST` | 8080, 0.0.0.0 | Where to listen |
| `TEAM_SIZE` | 5 | Players a side, 1 to 5 |
| `BOTS`, `BOT_DIFFICULTY` | on | `BOTS=0` turns bots off; difficulty is 0 to 1 |
| `QUEUE_WAIT` | 15 | Seconds to look for people before bots fill the empty places |
| `MAX_MATCHES` | 6 | Matches running at once |
| `MAX_PER_ADDRESS` | 10 | Connections from one IP address |
| `TRUST_PROXY` | off | Set to 1 behind a reverse proxy, so that limit sees real addresses |
| `ALLOWED_ORIGINS` | any | Websites allowed to connect, separated by commas |
| `DATA_DIR` | `data` | Folder for `accounts.json`. Back it up: it holds everyone's progress |
| `STATIC_DIR` | the built client | Files to serve |

URL parameters: `?webgl` forces WebGL2, `?debug` opens the performance overlay, `?manifest=name.json` loads another manifest from `public/assets/`.

### Hosting

Every push to `main` runs the tests and publishes the client to GitHub Pages (`.github/workflows/pages.yml`). Pages only serves files, so that build (`STATIC_HOST=1 npm run build`) leaves out **Play online**. For online matches, host the Node server (`npm run build`, then `npm start`) somewhere that supports WebSockets.

## Controls

WASD move, Space jump, C or Ctrl crouch, Shift walk, mouse 1/2 fire/aim, R reload, E plant or defuse, 1 to 5 or wheel or Q switch, B buy, F inspect, Tab scoreboard, F3 performance.

## Architecture

```
src/shared/   Simulation used by every host: movement, weapons, hitboxes, map, wire protocol, config tables
src/game/     Match rules, bots, grenades, lag compensation. No I/O, so it runs in Node, a Web Worker and tests
src/server/   HTTP and WebSocket shell around src/game
src/client/   Rendering, input, audio, prediction and interpolation, HUD
scripts/      dev runner, model preparation
tests/        Movement, ballistics, nav, netcode, full bot matches
```

The client sends input commands only. The server simulates at 64 Hz, rewinds hitboxes to what the shooter saw, and replies with snapshots. The client predicts its own movement with the same code and replays unacknowledged commands. Bots produce the same input commands as players.

**Maps.** Saltworks and Drydock, both with two bomb sites. Each is a file in `src/shared/map/` holding its blocks, lamps, spawns and bot routes.

**Matchmaking.** `src/server/Lobby.ts` groups waiting players by skill rating, balances the two sides, rotates maps and fills empty places with bots.

**Accounts.** Each browser makes a random account code on its first visit. Whoever has the code has the account, so there is no password or email, and no way to recover a lost code. The server stores only a hash of it. Skill rating changes only in matches with people on both sides. Progress against bots is kept in the browser.

**Anti-cheat.** The server decides movement, hits, money and ammunition. It leaves enemies out of a client's data until they are about to come into view, sends only a rough position for sounds from unseen players, keeps enemy money private, picks each shot's spread itself, and limits how far back a shot can be rewound and how many messages a client may send.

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

## Performance

Measured at 1280x720 on an AMD 610M integrated GPU, WebGL2, in a 5v5 match with bots: Medium about 67 fps, High about 56 to 60 depending on the map, Ultra about 39. High was measured again after the second map and new animations; Medium and Ultra were not. The default, Auto, moves between levels to stay smooth.

The skyline, rooftop detail and ground pass were timed against the previous build by alternating the two with the frame cap off: 14.5 ms against 14.8 ms per frame at High, averaged over five fixed views, so the figures above should still hold. A depth-only pass of building cores (`buildOccluder` in `MapMesh.ts`) pays for the additions.

A first visit downloads about 12 MB before the menu appears. Full-size surface textures, about 6 MB more, arrive while the menu is up, except at Low quality.

## Known limitations

- WebGPU has not been run: the development machine only offered WebGL2.
- Nothing here stops an aimbot, which only uses what a player can see anyway. Smoke hides enemies on screen but not in the data.
- Snapshots are sent whole, over TCP WebSockets. No delta compression.
- Accounts live in one JSON file on one server. There are no parties, friends or bans.
- Drydock has been played by bots but not balanced with people.
- Players do not collide with each other. Falls are animated, not simulated, and nobody drops their weapon or sprints.
- Soldiers share one body per team, with five faces each. Fingers on third-person hands are fixed.
- Ambient occlusion only runs at Ultra quality. No cascaded shadows; bounced light is stored per vertex, not in lightmaps.
- The concrete barriers taper, but their collision is a plain box. Decals are flat quads trimmed at surface edges by collision, so they ignore visual-only trim such as shutters. Windows are recessed visually but solid and flat for bullets.
- The client bundle is about 2 MB gzipped, partly because Rapier's WebAssembly is inlined. Textures are WebP, not KTX2.

## Licence

The code is released under the [MIT licence](LICENSE).

The models, textures and sky in `public/assets/` are third-party work and keep their own licences: mostly CC0, with the hands under MIT and the submachine gun under CC BY 4.0, which requires credit to Kutejnikov. The [credits](public/assets/models/CREDITS.md) list every file, its author and what was changed.

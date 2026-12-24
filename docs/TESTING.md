# Testing

| Command | What it covers | Time |
|---|---|---|
| `npm test` | Rules, movement, netcode, security, lobby, reconnecting, the running server | about 1 minute |
| `npm run test:play` | Two real browsers play a private match | about 1 minute |
| `npm run test:play -- --map=drydock` | The same on the other map | about 1 minute |
| `npm run test:play -- --full` | The same, to the end of the match | about 4 minutes |
| `npm run test:play -- --direct` | The same without a game server: one browser runs the match for the other | about 1 minute |
| `npm run test:play -- --engine=flint` | The same with the picture drawn by the processor, as on computers without a graphics card | about 1 minute |
| `npm run build` | Type errors and the production build | seconds |

Run all of them before a release. `npm test` also runs on GitHub before anything is published. `npm run test:play` does not, because it needs a graphics card.

## The two-browser test

`npm run test:play` starts a game server, a page server and two browsers with separate profiles, then:

1. Ann opens a private lobby. Ben tries a wrong code, then uses the invitation link.
2. They swap sides. Ann picks the map and starts.
3. Ben buys armour. In the middle of the round his connection is cut, then restored.
4. Ben must return to the same place with the same money, armour and side.
5. They shoot at each other until Ben is out.
6. Damage reports, score, kills and deaths must agree on both screens.
7. With `--full`: seven rounds, the swap of sides at half time, the final score and the winner.
8. Neither browser console may hold an error or warning, and the server log no fault.

Add `--shots=folder` to save screenshots. If no browser is found, set `BROWSER` to the path of Chrome, Chromium, Edge or Brave.

The players press real keys and mouse buttons, but the test sets their aim directly and finds the way for them. It says nothing about how the game feels.

## By hand, with people

Automated players cannot judge feel, sound or fairness. Before a public release, play at least one full match on each map with people on separate computers and separate internet connections.

1. **Lobby.** One person opens it and sends the link. Everyone sees the same names and sides. Fill one side to five and try to join it as a sixth.
2. **Movement.** Walk, jump and climb the ladder on Saltworks. Nobody should snap back or slide at a normal ping (Tab shows it).
3. **Shooting.** Fire at someone who is standing, then running. Hits should match what you saw. Compare both damage reports.
4. **Smoke and flash.** Stand behind a smoke cloud. Nobody should be able to see or name you.
5. **Sound.** Have someone run, walk and reload out of sight, and point at where you hear them.
6. **Charge.** Plant at both sites, defuse with and without a kit, and let one go off.
7. **Reconnect.** Turn Wi-Fi off for 10 seconds in the middle of a round. Then reload the page and press Play online.
8. **Give up.** Stay away for more than 90 seconds. Your place should go to a bot, and coming back should say so.
9. **Quit.** In a public match with people on both sides, leave after round one. The Career page should show one more match and no new win.
10. **Restart.** Restart the server during a match. Everyone should be told, and progress from finished rounds should still be there.

Note the browser, graphics card, ping and frame rate (F3) of anyone who reports a problem.

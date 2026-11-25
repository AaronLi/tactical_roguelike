# The combat lab

The combat lab is for watching the AI fight and judging how well it does. Each scenario puts one or more sides into one room: a liner's promenade court to start with, with its display cases, pillars and kiosks. A side fights another side, or fights you with the loadout you choose.

Everything each of them does is recorded, so a fight can be retraced person by person afterwards. You can read the recording on a replay page or as numbers.

| Part | File | What it does |
|---|---|---|
| The scenarios, the recorder, the numbers | `js/combatlab.ts` | Runs on the server. `js/server.ts` calls it: `handle` and `tick`, plus hooks in `fire` and `applyHit`. |
| In the game | `js/labui.ts`, `?lab` in `js/debugstart.ts` | Sets up the scenario, shows a panel with the score, and opens or saves the recording. |
| Many fights, no browser | `tools/combat_lab.mjs` | Runs a scenario N times in node, in about a second per fight. |
| The replay | `lab.html` | A top-down plan of the room with a timeline and each person's event log. |

## In the game

```
/?mute&lab=skirmish                      the pirates push, her security hold; a free camera at one end of the court
/?mute&lab=squad&kit=rifle               you against a pirate fireteam on patrol (their contact drill)
/?mute&lab=hold&kit=shotgun              you against four guards holding the far end
/?mute&lab=swarm&a=12&tb=heavy&loop      12 pirates against her heavies, again and again
```

The `?lab` link brings everything else in by itself, unless you give it yourself: `board=large&seed=9&hull=3&dock` (a liner, docked), and `spectate` when you're on no side.

**Keys**

| Key | What it does |
|---|---|
| F6 | Runs the scenario again. |
| F7 | Opens this session's fights in the replay page, in its own tab. |
| Shift+F7 | Saves this session's fights to a `.json` file. |

`window.__lab` gives scripts `start(sc, o)`, `dump(all)` (a promise of the recording), `last` and `on`.

**Parameters**

Sides `a`, `b` and `c` are the scenario's sides in order.

| Parameter | What it changes |
|---|---|
| `lab=` | The scenario: see the list below, or run `node tools/combat_lab.mjs --list`. |
| `kit=` | Your loadout: `rifle` (M4, helmet, ceramic plates), `smg`, `shotgun`, `marksman`, `heavy`, `pistol`. A `gun=` or `gear=` you give as well overrides it. |
| `a=6` `b=2` | How many are on each side (16 at most). |
| `ta=grunt,rusher` | A side's types, dealt in turn: `suspect`, `grunt`, `rusher`, `marksman`, `heavy`, `leader`, `rating`. |
| `ra=push` | A side's role. `hold`: posted where they start. `push`: a raid's walk on the other side's end, on whatever they hear. `patrol`: idle and ambling. |
| `wa=navy` | Whose people a side is (`pirate`, `civil`, `navy`): their uniform and what they're called. Sides fight by side, not by uniform. |
| `pv=0` / `pv=-1` | Which side you're on; `-1` is none, so nobody targets you. |
| `alert` | Everyone starts alert. |
| `civ=1` | Keeps her passengers in the room. |
| `T=180` | The time limit in seconds (120 by default). |
| `loop` | Starts the next fight 3 s after each one ends. |
| `level=` | The gear tier, as everywhere else. |

## Scenarios

| Name | Who | What it tests |
|---|---|---|
| `skirmish` | 4 pirates push, 4 security hold | The basic attack on a defended position. |
| `meet` | Both sides push | A meeting engagement in the open middle. |
| `duel` | 1 gunman against 1, 15 m apart, walking on each other | Raw gunfight odds. |
| `far` | 4 and 4 holding the two ends | Whether they find each other at all. |
| `standoff` | 3 and 3, alert and holding | Use of cover across the cases. |
| `swarm` | 8 pirates against 4 security | Numbers against position. |
| `shotguns` | 4 shotgunners rush 4 gunmen | Close-range rushers in a big room. |
| `crowd` | `skirmish` with her passengers in the court | Fire discipline and the civilians' flight. |
| `squad` (you) | A pirate fireteam on patrol | Their contact drill against you. |
| `hold` (you) | 4 guards holding the far end | Assaulting a held position. |
| `rush` (you) | 4 pirates push on you | Being pushed. |
| `lone` (you) | 1 alert gunman holding | A clean one-on-one. |
| `assist` (you) | You and 3 security against a pirate push | Fighting alongside allies. |

A scenario is data (`SCENARIOS` in `js/combatlab.ts`). A side is `{ name, wear, types, n, at: [from, to], role, alert }`. `at` is a stretch of the room's long axis, from 0 at one end to 1 at the other.

## In node

```
npx tsc -p .
node tools/combat_lab.mjs skirmish --runs 20
node tools/combat_lab.mjs shotguns --runs 20 --set a=6,ra=patrol --level 5 --out lab-out
```

Each fight is a fresh simulation: whole glass, its own random seed. The output is a line per fight, then a table of each side's wins and means. `--out` also writes each fight's recording, which `lab.html?f=lab-out/lab-<sc>-<n>.json` opens, and `summary.json`. `lab-out/` is ignored by git. Fights against you need a browser, because your screen flies their rounds at you.

## The recording

```
{ v, made, weapons, runs: [ { i, sc, o, sides, pv, room, ents, cols, pcols, flags, pflags, sample, frames, events, sum } ] }
```

| Field | What it holds |
|---|---|
| `room` | The floor plan: the cells (`#` wall, `.` floor), the furniture's boxes (`[cx, cz, hx, hz, y0, h, glass]`), the room's bounds, `TS`, `fy`. |
| `ents` | Each person: their side, type, uniform, name, weapon (and its range), starting health, role, where they started. |
| `frames` | `[t, rows, players]` every `sample` (0.1 s). A row follows `cols`: `id x z y yaw hp flags state tgt cover morale sup mag role order team tgtD`. |
| `events` | `[t, kind, data]`, listed below. |
| `sum` | The fight's numbers, below. |

Notes on a frame's row:
- `flags` is a bitmask, defined in `flags`: alert, see, cover, crouch, peek, aim, reload, down, broken, drawn, supp(ressed), surprised, lean, shock, flash.
- `role` is the person's part in their fireteam's contact drill: S suppresses, H holds, M moves.
- `tgt` is an officer's id or `npc:<id>`; `tgtD` is the distance to them while they can see them.

Event kinds:

| Group | Kinds |
|---|---|
| Fire | `fire` (from, to, the hit chance, the spread factor, blind fire, the magazine); `roll` (a round between two sides settled on the server: how many landed, and whether the way was clear, glass included). |
| Hits and outcomes | `hit`, `bleed`, `phit` (you hit), `down`, `out` (down, dead, surrendered, cuffed or fled, credited to whoever hit them last), `dead`. |
| Awareness | `see`, `lost`, `alert`, `tgt`. |
| Movement and state | `cover`, `uncover`, `state`, `reload`, `broken`, `contact`, `order`. |
| The fight | `start`, `end`. |

The numbers in `sum`, per side and per person:

| Number | Meaning |
|---|---|
| shots, rounds | Trigger pulls, and pellets counted one by one. |
| hits, acc | Hits are rounds known to land: settled on the server between sides, or reported by your client. `acc` is hits per round. |
| dmg, kills | Kills are takedowns: everyone put out of the fight, credited to their last hitter. |
| react | From first seeing a foe within their weapon's range while alert, to their first round. They hold their fire beyond that range. |
| spot | From first sight of anyone to being alert. |
| coverK, crouchK | The share of their time while able. |
| moved | Metres covered. |
| fate | `up`, `down`, `dead`, `surrendered`, `cuffed` or `fled`. |
| endAt, by | When they went out, and who put them out. |

## What it showed first (20 fights each, seed 9, level 3)

- **Two holding sides never close.** `far`, `standoff`, and a `duel` of holders end in draws almost every time. Guards on posts don't hunt, and alert patrollers with nobody seen don't either.
- **Shotgunners rushing across the court lose every time.** `shotguns`: about one round fired per fight in total. They only fire within 9 m and get cut down on the way in.
- **Pushing sides barely use cover.** `meet`: 2–4% of their time, against 17–36% for those holding.
- **Security holding beats an equal push about 4 to 1.** In `skirmish` the defenders also take cover twice as often.

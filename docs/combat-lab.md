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
| `wa=navy` | Whose people a side is (`pirate`, `civil`, `navy`): their uniform, what they're called, and which doctrine they fight by. Sides fight by side, not by uniform. |
| `ka=3` / `k=2` | A side's skill tier, 0–3 (see Doctrine below); `k` sets every side. 1 unless the scenario says otherwise; `-1` is no doctrine, the AI as it was. |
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
| `elite` | 4 elite pirates push on 4 operators | The two factions at their best. |
| `mismatch` | 4 elite pirates push on 4 guards | The top tier against the bottom. |
| `heroes` (you) | 4 elite pirates push on you | Being rushed by the best of them. |
| `operators` (you) | 4 operators hold the far end | Assaulting the best security. |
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

The table from `tools/combat_lab.mjs` adds four columns:

| Column | Meaning |
|---|---|
| pinned | The share of their time a pirate spent gone to ground. |
| mvfire | The share of their rounds fired on the move. |
| closed | How far the gap to the nearest of the other side shrank. |
| nearest | The closest anyone of the side got to the other side. |

A frame's row also carries `heat`, and its flags include `moving` and `pinned`.

## Doctrine

`js/doctrine.ts` gives a ship's people (uniform `civil` or `navy`) the security doctrine and pirates the pirate doctrine, each at a skill tier from 0 to 3. In missions the tier follows the run's level: 0 up to level 3, 1 from level 4, 2 from 7, 3 from 10. It is applied the first time they think (`js/server.ts`). In the lab it comes from the side's skill.

The tiers differ a little in numbers and mostly in what they know to do. The numbers go onto their own def: aim, the trigger's tempo (hesitation, pauses, aim time), pace, reload time, how fast they spot someone, nerve and burst length. They differ by under 10% from one end of the tiers to the other. The skills (`sk` on the doctrine) are read in `think`, and each use is an event in the recording (`skill`, counted per side in the summary and in `tools/combat_lab.mjs`'s table).

**Security: calm, cover first.**
- They go for cover at once when they see a foe, and choose the nearest cover that will do rather than run for a better spot.
- Out of sight, they take cover against where the foe was last seen and wait there. They no longer walk back to a post across open floor.
- With no cover, they kneel where they are instead of strafing.

| Tier | Name | Aim | Tempo | Pace | Reload | Nerve (morale loss) | Skills |
|---|---|---|---|---|---|---|---|
| 0 | Guard | 0.92 | 1.1 | 1.0 | 1.08 | 1.0 | none; 0.8 s before they look for cover |
| 1 | Officer | 0.97 | 1.03 | 1.0 | 1.02 | 0.9 | callout |
| 2 | Tactical | 1.03 | 0.97 | 1.02 | 0.95 | 0.8 | callout, preaim, displace, tacReload, fallback; a burst before moving for cover |
| 3 | Operator | 1.08 | 0.92 | 1.05 | 0.9 | 0.7 | all of tier 2, plus bound and focus; they advance after 6 s of quiet |

**Pirates: aggressive pushers.**
- While they can see their target, they push at him (by a flow field, weaving), firing as they go, until they're within `close`.
- When they lose sight, they keep coming toward where he was. From tier 1 they put blind fire there as they advance (`supMove` seconds).
- **Heat** builds from rounds going past them, hits, and friends going down within 15 m, and cools over a few seconds. At `heatPin` they go to ground: into cover (searched for every second, held out of sight too), or down on a knee. They push again below `heatGo`, or after `pinMax` seconds whatever it's like.
- If they have had nobody in sight for 10 s, they head for where they'd guess by ear the nearest foe is: within 40 m, about 4 m off, renewed every 6 s.
- A pirate with a shotgun bounds at any tier and closes to within 3.5 m.

| Tier | Name | Aim | Tempo | Pace | Aim on the move | Close to | Go to ground at | Longest pin | Blind fire | Skills |
|---|---|---|---|---|---|---|---|---|---|---|
| 0 | Thug | 0.92 | 1.08 | 1.0 | 0.55 | 8 m | 1.0 | 7 s | none | none |
| 1 | Raider | 0.97 | 1.03 | 1.02 | 0.58 | 7 m | 1.15 | 6 s | 1.5 s | callout, base |
| 2 | Veteran | 1.03 | 0.97 | 1.04 | 0.62 | 6 m | 1.3 | 5 s | 2 s | callout, base, bound, exploit, tacReload |
| 3 | Elite | 1.08 | 0.92 | 1.08 | 0.66 | 5 m | 1.45 | 4 s | 2.5 s | all of tier 2, plus flank, flush, focus |

**The skills**

| Skill | Who | What they do |
|---|---|---|
| callout | officers+, raiders+ | Seeing the enemy, they tell their side within 25 m where he is, at most every 1.2 s. Those not yet alert come awake; those alert but blind turn to it. |
| preaim | tacticals+ | Seen again after half a second out of sight, where their gun was already pointing (within 25°): they fire at once, skipping even the hesitation of coming alert. Everyone else with a doctrine takes 0.2–0.4 s to find him over the sights, 0.25 s more if he comes from somewhere they weren't looking. |
| displace | tacticals+ | After 3–4 bursts from one spot, or a hit there, they move to another (not within 2.5 m of it for 10 s); at most every 5 s. |
| tacReload | tacticals+, veterans+ | After 1.5 s with nobody in sight, they top up below 70% of a magazine (the rest wait for half empty), but not while someone of theirs within 10 m is reloading. |
| fallback | tacticals+ | With no cover within 16 m, they look out to 28 m rather than kneel in the open. |
| bound | operators, veterans+, any pirate with a shotgun | Cover to cover: the next spot 1.5–9 m off and at least 2.5 m nearer the enemy, at a run, then 0.6–1.3 s there (down, up for a burst), then on. Operators bound one at a time while the rest watch from cover. |
| focus | operators, elites | They prefer a target who is reloading (5 m "nearer" in their choice), hurt (3 m), or one their side's already shooting (3 m). |
| base | raiders+ (not shotguns) | One of a side's pushers at a time stops for 3–5 s and puts long bursts on the enemy, with shorter pauses, while the rest move; then another takes a turn. |
| exploit | veterans+ | The enemy is reloading (you, or one of theirs), pinned or flinching, within 16 m: they rush him to 2.5 m at full pace, heat or not. |
| flank | elites | Every other one picks bound cover that's off to one side of the line the rest come in on, so the enemy is shot at from two directions. |
| flush | elites | They carry grenades (rifles and SMGs). With the enemy 6–18 m off and out of sight for 1.5–8 s, they throw one where he was. |

The first try at flank swung every other elite wide across open floor, weaving. It cost them: 14–14 against officers, against 18–7 with no flank at all. Choosing cover off the line instead gives 17–9. Fire discipline (letting the gun settle between shots, not firing on the move past 10 m) was tried on tacticals and operators and taken out: they fired half as many rounds and won less.

These apply to everyone:
- A round fired at someone of the other side now suppresses the other side's people near its line, as an officer's round does (`suppressBy`). Before, NPC-on-NPC fire was never felt.
- Anyone with a doctrine shoots worse on the move (`moveFire`).
- A team's first to see someone suppresses while the rest wait for his opening burst (the contact drill). If he's out of his gun's range he can't, so he's no longer held: shotgunners used to stand at 10 m for seconds, waiting.
- In the lab, being downed in a fight against you doesn't end the run: F6 stands you up again, whole, for the next fight.

## Results (30 fights each, seed 9, level 3, tier 1 unless named)

| Scenario | Pirate wins | Security wins | Draws |
|---|---|---|---|
| `skirmish` (raiders v officers) | 13 | 13 | 4 |
| `meet` | 10 | 18 | 2 |
| `swarm` (8 v 4) | 19 | 6 | 5 |
| `crowd` | 10 | 16 | 4 |
| `elite` (elites v operators) | 12 | 16 | 2 |
| `mismatch` (elites v guards) | 16 | 11 | 3 |
| `shotguns` | 1 | 28 | 1 |

By tier in `skirmish`, each against the other side's tier 1:

| Tier | Security v raiders (sec wins–losses) | Pirates v officers (pirate wins–losses) |
|---|---|---|
| 0 | 10–18 | 6–20 |
| 1 | 13–13 | 13–13 |
| 2 | 18–9 | 13–9 (8 draws) |
| 3 | 22–6 | 16–12 |

Like against like: thugs v guards 11–16, veterans v tacticals 10–16, elites v operators 13–15.

With the tiers this close in numbers, results move by a few fights from one batch of 30 to the next: treat a difference of 3 or 4 as noise.

**Still open**
- **Shotgunners can't cross the court.** In `shotguns`, rushers lose 1–28 even bounding and closing in. They cross 25 m of floor with too little cover to bound between, against riflemen holding cover. Mixed in with riflemen (`skirmish`), they get in.
- **Pirates ignore a `hold` role.** The pirate doctrine pushes them regardless, so `standoff` is now a pirate push.

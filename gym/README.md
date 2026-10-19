# Body gym

A training gym for the suspects' **body control**: balance, staggering, aiming and bringing the gun back down after
each shot, at every strength (from full health to collapsed), with every weapon weight and recoil and every armour
weight. It learns only the motor layer. Tactics (cover, surrender, when to shoot) stay with the host's script
(`js/server.js`), as do the poses that script asks for: crouching, leaning out from cover, aiming. The body has to
hold those poses and balance in them, so the gym commands them at random during training.

Training runs the game's own code: the same physics (`js/body.js`), the same rig and animation (`js/rig.js`) and
the same observation and action code (`js/bodypolicy.js`), in Node, headless. A body trained here moves exactly
as it will in the game.

## How it fits together

```
 Python (bodygym/)                         Node workers (js/worker.js), one per core
 ┌──────────────────────────┐   pipes     ┌───────────────────────────────────────────┐
 │ ppo.py      PPO + MLP    │  (binary,   │ env.js     an episode: body, gun, target, │
 │ vec.py      VectorEnv ───┼── float32) ─┤            room, hits, the host's firing  │
 │ evaluate.py per-tier     │             │ load.js    the game's scripts, in Node    │
 │ check_export.py          │             │   js/body.js  js/rig.js  js/bodypolicy.js │
 └──────────────────────────┘             └───────────────────────────────────────────┘
          │ export (runs/<name>/bodypolicy.json)
          ▼
 the game: assets/bodypolicy.json, ?bodypolicy → G.BodyPolicy.control on each suspect's body
```

**Why a bridge, not a Python port.** A port would be a second copy of about 1,500 lines of physics and animation
that would have to stay in step with the game forever, and every difference would be a gap between what was trained
and what plays. The bridge costs a pipe round trip per worker per step, which is small next to the simulation:
each Node worker steps 32 bodies per message.

**Speed.** About 140 µs per body per step (two 1/60 s frames), so roughly 7k steps per second per Node process.
On a 12-core / 24-thread machine, 22 workers × 32 bodies give about 35–38k steps per second (about 130M an hour),
which is more than real time by a factor of more than 1,000. The rig allocates a lot of small vectors per frame;
removing those allocations is the obvious next speed-up.

## Setup

```bash
cd gym
npm install
python -m venv .venv
.venv/Scripts/python -m pip install torch --index-url https://download.pytorch.org/whl/cu128
.venv/Scripts/python -m pip install -r requirements.txt
```

(On Linux or macOS use `.venv/bin/python`. Use a CPU build of torch if there's no GPU: the networks are small, and
the simulation, not the network, is the bottleneck.)

## The pieces

### The physics, shared (`js/body.js`)

The Verlet body: 16 particles (0 pelvis 1 hipL 2 hipR 3 chest 4 shL 5 shR 6 neck 7 head 8 elL 9 elR 10 haL 11 haR
12 knL 13 knR 14 ftL 15 ftR), rigid bones, minimum distances, knee and elbow hinges, hip and shoulder cones, spine
bend and twist limits, self-collision capsules, floor and box contacts, joint friction, and the muscle drive. No DOM
and no renderer; collision boxes come from `G.Body.world` (the game's level by default, the gym's room in training).

In the game, nothing changed when this moved out of `rig.js`. `node gym/test/parity.js` runs the original
`rig.js` (commit 15b922d) and the working tree side by side, with the same seeded random numbers. Every particle and
the gun's matrix agree to the bit, every frame, across nine scenarios: strong, weak, one-handed and collapsed;
walking, crouching and leaning; recoil, a hit, a death mid-burst, a fall onto a table; 60 and 30 fps.

Additions, all of which change nothing unless used:

- **A fixed 1/60 s step.** The muscle drive pulls a fixed fraction per step, so before this change a body was
  stiffer at higher frame rates. Now it steps at 1/60 s whatever the frame rate. Between steps (above 60 fps) the
  bones are drawn where the joints are heading; below 20 fps it takes three longer steps so it keeps up with time.
  At 60 and 30 fps this is identical to before.
- **Carried weight** (`rig.load = { vest, helmet, gun }`, kg; `G.Body.GEAR_KG`). Weight goes onto the joints that
  carry it: a vest on the chest, shoulders and neck, a helmet on the head, the gun split between the hands (more on
  the off hand two-handed). A loaded joint takes a smaller share of each bone correction (its mass). The muscles
  holding it are slowed by the load on the whole chain they hold up: the arm for the gun, the trunk for the vest and
  helmet, the legs for everything.
- **Physical aim** (`rig.physAim`). The gun lies where the hands hold it: along the line from the gun hand to the
  off hand on the forend, or along the forearm one-handed. It droops with its weight when they're weak, and only a
  strength-limited wrist (9° at full strength) turns it the rest of the way onto the target. With the formula
  instead, the gun is turned onto the target with a residual error of `(1 - str/0.6) × 45°`. Under physical aim most
  of a shot's muzzle rise throws the hands up, and the arms have to bring them back down.
- **A controller hook** (`rig.ctl(rig, rd, drive)`), called on every physics step's muscles.

### The controller (`js/bodypolicy.js`)

**Observation** (242 floats, in the body's yaw frame, lengths in body heights), read at the end of each frame:

- the joints relative to the pelvis, the pelvis height, every joint's velocity, and how far each joint is from
  its animated target
- the gun: bore, muzzle, direction and distance to the target, aim error (yaw and pitch), current kick, time since
  the last shot
- strength, current effort, how far the off hand is bracing, aim weight
- weapon recoil, gun weight, pistol or not; vest and helmet weight; body scale
- contacts: which joints are touching the floor or a box
- what the animation is doing: crouch, lean, aim, speed
- the trunk's up vector
- the last action

**Action** (52 floats, each −1..1) is residual, on top of the hand-tuned controller:

- **48:** each joint's target moves up to `0.06 + 0.06 × str` m (times scale) off the animated pose, in the body's
  frame.
- **4:** easing off each muscle group (legs, trunk, left arm, right arm) down to 0.4 of the hand-tuned pull. A
  positive value is the hand-tuned pull itself; nothing can pull harder.

All zeros is exactly the hand-tuned controller. That makes residual learning easy, and the caps tie what the policy
can do to the body's strength: a weak body's muscles are weak (`kp ∝ m^1.6`) and its targets can't move far, so it
can't aim like a strong one.

A new action comes every other physics step (30 Hz), from the previous frame's state, the same way in the game and
the gym.

### Episodes (`js/env.js`)

Each episode draws:

- **Strength:** a tier by the curriculum's weights (strong 0.7–1, weak 0.4–0.7, one-handed 0.3–0.4, collapsed
  0–0.3), then a value within it. Some episodes bleed out, crossing tiers and collapsing partway through.
- **Weapon:** any gun a suspect carries (`G.ENEMY_GEAR`), with its recoil, rpm and compiled weight.
- **Armour:** vest and helmet by tier.
- **Body:** scale 0.95–1.08.
- **Room:** sometimes a wall and a table or counter in reach (to brace on, or fall against).
- **Target:** 3–18 m off, still or moving, sometimes crouched.
- **Commands:** crouch and lean toggled at random; walking (slowed when weak) in some episodes.
- **Disturbances:** hits (`rig.hit`) and near misses (a startle and a shove to the head).

Firing is the host's rule (`js/server.js`): facing, the last kick settled below 2.5°, and the bore within 6° plus
the sag allowance, or a snap shot after 0.8 s. Each shot kicks by `kickOf`, and the host's kick decays by
`kickBack`. Automatics fire bursts at their rpm; everything else fires single aimed shots.

**Reward**, per 1/30 s step:

- **aim** (while engaged): `exp(-(err/3°)²) + 0.5 exp(-(err/15°)²) − 0.3 min(err, 60°)/60°`. Sharp near zero, with
  a slope from far off. It isn't scaled by strength: each tier is pushed to the best aim it can manage.
- **pose:** `0.3 exp(-mean |P − T|² / (0.1 m)²)`, following the animation (crouch, lean, stance), which keeps it
  looking like the game's animation rather than an exploit.
- **upright:** `0.2 × max(0, trunk up)` while they have the strength to stand.
- **falls:** going down (head under 0.75 m or pelvis under 0.3 m) with strength above collapse costs −10 and ends
  the episode.
- **collapse:** collapsed bodies have to go down, but a hard landing (head or chest over 1.5 m/s) costs
  `0.5 (v − 1.5)²`.
- **effort and smoothness:** `−0.05 mean a² − 0.1 mean Δa²`.

**Metrics** per finished episode: tier, starting strength, return, mean aim error while engaged, time on target
(under 4°), recoil recovery (time after a shot until back under 4°, capped at 1 s), shots, falls, hardest landing,
effort, and kg carried.

### Training (`bodygym/ppo.py`)

PPO (CleanRL style) with separate 256×256 tanh actor and critic, a state-independent log-std starting at −1.2, the
actor's last layer initialised near zero (so training starts at the hand-tuned controller), running observation
normalisation (exported with the weights), and return-based reward scaling.

Defaults: 22 workers × 32 bodies × 64 steps = 45k samples an update; 5 epochs of 8 minibatches; lr 3e-4 annealed;
γ 0.99, λ 0.95, clip 0.2, target KL 0.03.

**Curriculum:**

| stage | tiers (strong, weak, one-handed, collapsed) | weights | disturbances | moves on |
|---|---|---|---|---|
| 0 | 1, 0.4, 0, 0 | light (20%) | few | 62% time on target (min 40 updates) |
| 1 | 1, 1, 0.6, 0.3 | half | more; some bleeding out | 45% (min 80) |
| 2 | 1, 1, 1.3, 1.3 | all | full | (final) |

```bash
.venv/Scripts/python -m bodygym.ppo --name base --minutes 90      # train (runs/base/)
.venv/Scripts/python -m bodygym.ppo --name base --resume --minutes 60
.venv/Scripts/python -m bodygym.evaluate runs/base --md runs/base/eval.md
.venv/Scripts/python -m bodygym.check_export runs/base             # JS network == torch
```

`runs/<name>/metrics.csv` has a row per update and tier: return, aim error, on target, recovery, falls, landing,
shots, effort, policy std, value loss, KL.

### Into the game

1. Copy `runs/<name>/bodypolicy.json` to `assets/bodypolicy.json`.
2. Open the game with `?bodypolicy` (or call `G.BodyPolicy.enable()` in the console).

Armed suspects who are fighting then use the learned controller, held physically and carrying their gear's weight.
Civilians, surrendered, cuffed and cowering suspects, and anyone when the weights aren't loaded, keep the
hand-tuned muscles and the formula aim, as before. Inference is a 242→256→256→52 MLP, about 140k
multiply-adds per suspect 30 times a second, and only for bodies within 40 m.

`bodygym/check_export.py` runs the same observations through the exported JSON in the game's JS (Node) and through
torch, and checks they agree.

## The killhouse (a video of a policy in the game)

`gym/demo/` takes a suspect through a plywood shoot house with pop-up steel targets, in the game's own engine: the
level builder (`js/level.js`, on a custom plan), the renderer (`js/render.js`), the rig, body and controller, and
the gun models. The suspect walks the route, targets flip up, and they shoot with the host's firing rule from the
simulated muzzle along the simulated bore (shown as a red laser), so the hits are what the body's aim earned.
Eleven segments:

1. full strength with an AK and plates
2. a PKM with assault armour
3–4. weakened at 55%, today's controller and then the learned one
5–6. one-handed at 35% with a pistol, today's and learned
7. firing from cover: crouched behind a barricade, standing to fire over it and dropping back between targets
8. peeking round a corner: leaning out past a door frame to fire and back in. Sight is from the simulated head, so
   they only see once it's actually out.
9–10. under fire: rounds hitting them (the game's `rig.hit`) and two hard shoves while they shoot, today's and
   learned
11. bleeding out into a collapse

The barricade is a real prop (`map.props`), so bodies collide with it and rounds and sight stop at it. On top of the
host's rule, a shot also needs the muzzle to have a clear line, so nobody fires into their own cover coming up.

```bash
node gym/demo/record.js --render                       # gym/runs/video/killhouse.mp4 (headless Edge or Chrome)
node gym/demo/record.js --render --query "seg=1,4&name=short&w=/gym/runs/base/u800.json"
node gym/demo/record.js                                # or watch it live: http://localhost:8090/gym/demo/killhouse.html
```

It steps the game at a fixed 1/60 s and sends every other frame to the recorder, which pipes them into ffmpeg (it
needs to be on the PATH), so the video is frame-exact at 30 fps however long each frame takes to draw. Rendering
headless avoids the background-tab throttling that slows a hidden browser window to about one frame a second.
`?w=` picks the weights (default `/gym/runs/base/bodypolicy.json`).

## Tests

- `node gym/test/parity.js`: the game's physics against the original, to the bit.
- `node gym/test/policy.js`: the game's attach/control path with an all-zero network gives exactly the hand-tuned body.
- `node gym/test/skyhook.js`: whether the body stands on its legs. Today it doesn't: the muscles pull each joint
  toward a world-space target, so a pose lifted 0.5 m into the air hovers there. The test exits 1 until that changes.
- `node gym/test/kick.js`: one shot's muzzle rise and recovery, formula against physical aim, by strength.
- `python -m bodygym.check_export runs/<name>`: the exported weights in JS against torch.

## Results

See [RESULTS.md](RESULTS.md) for the first baseline run (and why the next body is MuJoCo).

## Where to go next

- **Speed:** cut the rig's per-frame allocations (`sample`, the drive's target arrays, matrix clones). It's
  probably 2–3× faster, and the physics is the bottleneck.
- **More of the body's repertoire:** walking and turning under the policy at full speed, the scripted poses (hands
  up, cuffed, cowering, takedowns) as balance-only tasks, door opening and grenade throws.
- **Recoil realism:** the hands' throw is tuned by hand (`KICK_HANDS`, and the two-hand factor in `rig.recoil`).
  Fitting it to real muzzle-rise data per weapon class would be better.
- **The host's gate:** under the learned controller, `onTarget`'s sag allowance (6° + 1.1 × the formula's sag)
  could tighten, since a better-aimed weak suspect no longer needs it.
- **Distillation:** a 128×128 student would halve the in-game cost.

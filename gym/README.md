# Body gym

A training gym for the suspects' **body control**: balance, staggering, aiming and bringing the gun back down after
each shot, at every strength (from full health to collapsed), with every weapon weight and recoil and every armour
weight. It learns only the motor layer. Tactics (cover, surrender, when to shoot) stay with the host's script
(`js/server.js`), as do the poses that script asks for: crouching, leaning out from cover, aiming. The body has to
hold those poses and balance in them, so the gym commands them at random during training.

Training runs the game's own code: the same physics (`js/body.ts`), the same rig and animation (`js/rig.ts`) and
the same observation and action code (`js/bodypolicy.ts`), in Node, headless: the compiled modules (`dist/js`, so
build the game first: `npx tsc -p .` at the root). A body trained here moves exactly as it will in the game.

## How it fits together

```
 Python (bodygym/)                         Node workers (js/worker.js), one per core
 ┌──────────────────────────┐   pipes     ┌───────────────────────────────────────────┐
 │ ppo.py      PPO + MLP    │  (binary,   │ env.js     an episode: body, gun, target, │
 │ vec.py      VectorEnv ───┼── float32) ─┤            room, hits, the host's firing  │
 │ evaluate.py per-tier     │             │ load.js    the game's modules, in Node    │
 │ check_export.py          │             │   dist/js: body rig bodypolicy mj*        │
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
npx tsc -p .            # (at the root: the game's modules, dist/js, which the gym loads)
cd gym
npm install
python -m venv .venv
.venv/Scripts/python -m pip install torch --index-url https://download.pytorch.org/whl/cu128
.venv/Scripts/python -m pip install -r requirements.txt
```

(On Linux or macOS use `.venv/bin/python`. Use a CPU build of torch if there's no GPU: the networks are small, and
the simulation, not the network, is the bottleneck.)

**How Node loads the game** (`js/load.js`). The game is TypeScript ES modules; `load()` requires the compiled ones
(node's `require` of an ES module, so it stays synchronous) into one `G` on the global scope, as the page's console
has it, with a few browser stand-ins the rig's imports touch at load. The rig's skeleton is `js/humandata.ts`'s, as in
the game; the baked meshes it would skin on it aren't loaded (nothing is drawn). `guns()` reads every platform's gun
index (`assets/models/parts/<id>/index.json`, so the game's `assets/models` must be there): from then on a gun's grip,
forend and muzzle are the game's. The workers, the clip recorder and the tests wait for it; before it, a gun is a
stand-in. The level a body meets is `ReplayEnv.Game.map`, as in the game: `room(boxes)` puts the episode's room there
as `js/world.ts` solids (a floor and the boxes on it).

## The pieces

### The physics, shared (`js/body.ts`)

The Verlet body: 16 particles (0 pelvis 1 hipL 2 hipR 3 chest 4 shL 5 shR 6 neck 7 head 8 elL 9 elR 10 haL 11 haR
12 knL 13 knR 14 ftL 15 ftR), rigid bones, minimum distances, knee and elbow hinges, hip and shoulder cones, spine
bend and twist limits, self-collision capsules, floor and box contacts, joint friction, and the muscle drive. No DOM
and no renderer; what it collides with is `Body.world.map()` (the game's level by default, its `js/world.ts` solids; the
gym's room in training) and its random numbers are `Body.world.rand`.

In the game, nothing changed when this moved out of `rig.ts`: `tools/rig_parity_steps.mjs` draws 35 scenarios (the
animated poses, and the powered body strong, walking, aiming, weak, bracing, collapsing, firing, shot, hands up,
dying, at 30 fps) before and after, and every bone's matrix agrees to the bit
(`RIG_PARITY=record|compare node tools/space_shot.mjs "mute&play&nofoes" tools/rig_parity_steps.mjs`).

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

`gym/demo/` takes a suspect through a plywood shoot house with pop-up steel targets, in the game's own engine. The
page boots the module game as `index.html` does (`dist/js/main.js`, so build it first with `npx tsc -p .` at the root;
`index.html`'s markup is pulled in and hidden, because the game's init expects it), stops the game's own loop, and
steps and draws the killhouse itself. The level is `Level.generate` on the warehouse theme, its layout the killhouse's
plan (in place of `Level.layWarehouse`) with no furniture. It's drawn by the renderer (`js/render.ts`), with the rig,
body, controller and gun models. The suspect walks the route, targets flip up, and they shoot with the host's firing
rule from the simulated muzzle along the simulated bore (shown as a red laser), so the hits are what the body's aim
earned.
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

The barricade is a solid in the level's world (`js/world.ts`), so bodies collide with it and rounds and sight stop at it. On top of the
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

## The MuJoCo body

The particle body hangs from its muscles (`node gym/test/skyhook.js`), so the next body is MuJoCo: rigid bodies, joints
and joint motors, with nothing holding it up but its feet. The same body runs everywhere:

- **in the game and in Node:** MuJoCo's WebAssembly build (`@mujoco/mujoco`)
- **in training on the GPU:** MuJoCo Warp

All three are pinned to 3.15.0.

### The body (`js/mjbody.ts`, `js/mjsuspect.ts`)

- **It mirrors the rig's bones one to one,** in the game's own frame (y up). So retargeting is direct. Ball joints (spine,
  chest, neck, shoulders, hips) take the bones' local quaternions as they are. Hinges (elbows, knees) take the bones'
  angle. The bones are posed back from the bodies' world orientations.
- **What the rig's arms do that its joints can't** (the rig turns its forearms about their length, turns its hands at the
  wrist to what they hold, and rolls the shoulder forward to reach a long gun's forend): the forearm's turn is split off
  at the elbow (the part that sets the bend's plane goes to the upper arm, the hinge takes the bend, the roll is given
  back when the bones are posed); the wrist hinges take the hand's turn across and sideways; and the shoulder's place,
  the gun's place in the hand and the off hand's hold on it are written into the model each step as the animation has
  them (`follow`). The GPU gym's model (`bodygym/mjgpu.py`) still has them fixed as they were when the clip was made.
- **It adds wrists** (the gun hand turns the last few degrees onto the target) **and feet with a heel and a toe.**
- **Every joint's motor** pulls toward its target and holds the body against gravity (MuJoCo's bias forces), within a
  torque limit set by strength and limb damage. A broken leg's knee gives way under load; a broken arm hangs.
- **Damping** is MuJoCo's own, so the integrator handles it implicitly. Computed by hand, between the light pelvis and
  the stiff hips, it shakes itself apart at this step size.
- **The gun** is a body fixed in the right hand where the animation holds it. The off hand holds the forend through a
  connect constraint while the suspect has the strength to two-hand it; without, it braces on the floor or the knee.
- **Weight:** the gun's is in the model; armour's is a force on the chest and head.
- **Recoil and hits** are impulses on the gun and the chest.
- **Two helpers act on the hips,** and only while the suspect is standing: a foot planted, the hips above half a
  metre, the trunk upright. A body that's down gets no help: no dragging, no turning, no lifting. *Follow* moves the body sideways
  and turns it to keep it with the host's position and facing, within what friction allows (the host decides where
  suspects are). *Assist* holds it up and upright; it's a training wheel, eased to nothing during training and penalised.
- **Steps** are a fixed 1/240 s: four a frame at 60 fps, eight per controller decision at 30 Hz.
- **Cost:** about 0.2 ms per suspect per frame in WebAssembly.

### The controller (`js/mjpolicy.js`)

The observation has 209 numbers, in the body's yaw frame or a body's own frame:

- the pelvis's height, which way is up for it, its velocity and spin
- every joint's angle and speed, and how far each is from its target
- the animated hips' pose relative to the pelvis
- the hands, feet and head; which feet are down
- the gun: bore, the way to the target, distance, aim error, time since the last shot
- strength, the ten limbs' health, gun and armour, the helper, two-handedness, aim and brace weights
- the animation's crouch, lean and speed
- its own last action

The action has 37 numbers: 33 joint-target offsets (a ball joint's as a turn of up to 0.35 rad, a hinge's up to 0.35
rad) and 4 muscle-group stiffnesses (0.5× to 2× the spring, never past the torque limit). It's the spec the GPU gym
mirrors; `python test/mjparity.py` checks they agree (to about 1e-6). The game moves the gun, the shoulders and the off
hand's palm in its model every step (`js/mjsuspect.ts` follow()); the test sets each state's copy of those per world.

### Training on the GPU (`bodygym/mjgpu.py`, `bodygym/ppo_mj.py`)

- **Pose clips** (`gym/js/clips.js`, `python -m bodygym.clips`). The animation is Three.js, so the GPU can't run it. The
  real rig is played through randomised episodes (strength tiers, bleeding out, walking, crouching, leaning, moving
  targets, five weapon classes) and recorded as joint targets at 30 Hz. The animation doesn't depend on the body's state,
  so playing the clips back is exact. 10,000 episodes take seconds.
  - A sixth class, `unarmed`, covers civilians, suspects who have given up (they drop the gun) and suspects whose gun
    is put away. Its poses: standing, kneeling, hands up standing (`surrender`) and kneeling (`handsup`), hands behind
    the back (`behind`), and cowering. The model has no gun body; in the GPU gym the right hand stands in where the gun
    would be read, so nothing fires and nothing extra is carried.
  - Unarmed episodes are reported as their own row, `unarmed`, whatever their strength. The stand stages pass only if
    that row also mostly stays up. Aim figures come only from episodes that aimed.
  - Each frame records the pose, so a held pose means the arms didn't change either.
- **The GPU gym** is a torch mirror of `js/mjsuspect.js` on MuJoCo Warp: motors, helpers, gear, the host's firing rule,
  recoil, hits and shoves, limb damage, rewards and per-tier metrics. Each controller step's eight physics steps (torch
  and Warp together) are recorded as one CUDA graph per weapon class. About 120k controller steps a second with 20,000
  bodies on an RTX 5080.
- **PPO** runs entirely on the GPU, with a 512×256 network and about 655k samples per update. The curriculum is the
  helper: full assist, then 0.7, 0.45, 0.25, 0.1 and 0, advancing when strong and weak bodies mostly stay up.
  - `--phase walk` eases off the follow helper (a sideways push and a turn holding the hips on the animation's).
  - `--phase balance` builds up to walking from poses held in place:
    1. Held poses only (standing, kneeling, peeking either way, peeking low), firing with recoil capped at 2, and
       follow eased 0.6 → 0.
    2. Recoil raised to 4, then to the full range (the Barrett's 7).
    3. Harder and more frequent shoves and hits.
    4. Changing between poses in place.
    5. Walking, with follow eased off again.
    - `--phase basic`: standing and kneeling only, armed and unarmed, no helper (clips filtered to those two poses):
      each held, then shoved harder, then changing between them, then that shoved harder. Some pose clips are drills
      for it, standing and kneeling in turn.
    - Range: the controller moves each joint's target off the animation's by up to 0.35 rad, enough to hold a pose but
      not to step, bend or reach (a step swings the thigh 0.6 rad or more, a hand to the floor needs about 90° at the
      shoulder). `--range` picks how far for each kind of joint (`bodygym/mjgpu.py` RANGES): `narrow` (0.35 all round),
      `legs` (thighs and knees 0.8) or `wide` (spine and chest 0.7, neck 0.6, shoulders and elbows 1.3, wrists and
      ankles 0.7, thighs 1.0, knees 1.2; a joint's own limits still hold). The game reads it from the weights'
      `meta.off` (`meta.legOff` for the legs alone from the first of them; 0.35 where absent); the GPU gym's cfg `off`.
      A checkpoint trained with another range is rescaled so it commands the same movements to start (all but the 1%
      of actions that were saturated, which now go further), and the joints that gained range explore `--range-std`
      (1.5) times as far.
    - Exploration: the policy's action noise tends to shrink as training goes on, and after a range grows it starts
      small in radians (the arms explored 4-5° a step), too little to find a swing or a lunge. `--noise-floor 1` keeps
      it from going below `NOISE_FLOOR` radians per kind of joint (arms 0.25, trunk 0.15, legs 0.1; the number scales
      them), and `--noise-ceil` (4x) from going above that. Not `--ent` with it, or only gently: actions are clipped
      to ±1, so past a point nothing pushes back, and with a bonus of 0.005 the noise ran away to 30x the range in
      three hours, the sampled actions became random extremes and the controller's own commands chattered by
      50-100° a step (the body jittered). Before that, 0.3-0.7° a step.
    - Smoothness: the intended command's change from step to step, in radians, is penalised (`--smooth-l1` 1.0 times the
      mean absolute change, `--smooth-l2` 3.0 times its square), the mean not the noise. The log's `jit` is that
      change in degrees a step (about 6° during shoves, under 1° holding still).
    - Shoves grow gradually: 33 N s held, 41, then 47, 55, 66, 82 and 100 N s from any side (stages 1 to 6), each with
      its own share to survive (80% down to 60%).
    - `--hist N`: how many decisions the controller remembers (3 by default; the weights say, `meta.hist`, so the game
      follows). A checkpoint grows to a longer history without changing how it behaves (the older decisions start
      unused). The A/B in `runs/mjhist10` and `runs/mjhist3` continues one checkpoint with 10 and with 3.
    - `--classes unarmed`: train bodies without a gun only (civilians, suspects who've given up). Tiers are then by
      strength, as for the armed, and the progress reel and the standing tests skip the armed.
    - What rewards recovering: for a second after a hard shove following the animation counts a quarter (to recover,
      the body has to leave it), and a capture-point term (0.5) wants a foot or a knee under where the body's weight
      is going (its position plus its velocity over the fall time of a pendulum that height). Stepping the foot to it,
      or turning the leg under it, earns it. `stepped` in the log is the share of survived shoves in which a foot moved
      more than 10 cm, and its mean move.
    - The shoves: a hit is 1 unit and a shove up to `shove_k` units (5.5 N s a unit), between `shove_lo` and 1 of that,
      from any side with `shove_all`. The basic stages grow `shove_k` from 6 (33 N s, which a body can stand through)
      to 12 and 18 (up to 100 N s, which it can't: it has to step), with the weak end raised to 0.3 and a stage-set
      share of them to survive (`gate_push`: 0.7, then 0.6).
    - Progress videos: every `--videos` minutes (10 by default) the trainer renders the weights at that checkpoint
      (`gym/demo/progress.js --once`, in the background) into `gym/progress/<name>/`: the video, the weights beside
      it, each segment's numbers (whether it stayed up, and when it fell), and the standing tests' table. A last one
      when it finishes. The reel is the stage it's on (killhouse `?reel=stage`): the poses that stage trains, each held
      and shoved as hard as it shoves, armed and unarmed; changing between them, and walking, only once the
      curriculum has reached them; no targets yet. `--video-segs` names killhouse segments instead.
    - `--last-stage 9` stops before walking (standing only); `--no-timeout` keeps it on a stage until it passes,
      instead of moving on after 240 updates.
  - Half the pose clips are pose episodes: one pose held, or a new one every 1–2.5 s. The gym sorts every clip into
    held, changing in place, or walking.
  - Recoil is drawn per episode on a log scale over the range each class stands in for, from the game's guns: SMGs and
    LMGs 0.3–1.5, pistols 0.9–6, rifles 0.7–7, shotguns 2.5–5.
  - Anything the captured physics needs from the settings is kept in a GPU buffer. A plain number read there is
    frozen into the CUDA graph, and `cfg` raises if one is read during capture. The `mjfull` run was lost to this:
    follow stayed at 0.6 while the log showed 0.
- **The reward:**
  - aim (as the particle body's, the slope reaching 180°)
  - following the animation (joints, and the hips' height and orientation)
  - standing, blended across the collapse point with no cliff
  - falls with the strength to stand: −10
  - hard landings when collapsing
  - helper use
  - effort and smoothness
  - each shot placed: `exp(-(e / 2°)²)`, from the error as the round leaves (the body doesn't choose when the host
    fires, only how steady it holds the gun for it)
- **Per-shot metrics**, in both gyms and `evaluate.py`:
  - `shot_err`: the error as each round leaves
  - `hit`: the share of shots on a 0.5 m-wide torso at the target's range
  - `throw`: how far a shot throws the aim, the peak past where it was over the next 0.3 s (while still aiming)

```bash
python -m bodygym.clips --episodes 2000                      # pose clips (runs/clips/)
python -m bodygym.ppo_mj --name mj --minutes 120             # GPU training (runs/mj/)
python -m bodygym.ppo_mj --name mjpose --phase balance --init runs/mjfull/latest.pt --hidden 1024,512 --lr 1e-4
python test/mjparity.py                                      # GPU observation == JS
python mujoco/warp_terrain.py 16384 --bp nxn                 # the walker's throughput, flat and on the terrain tiles
python test/mjreplay.py runs/mjpose/mjpolicy.json 5           # a real-build episode replayed on the GPU
```

### Fine-tuning on the real build (`gym/js/mjenv.js`)

The GPU gym approximates a little: it judges contact by height and has a flat floor. So the GPU-trained network is
fine-tuned on the exact game: the real rig and animation, the WebAssembly build, real contacts with a room's boxes,
and no helper. It runs through the same Node workers as the particle gym.

```bash
python -m bodygym.ppo --body mj --init runs/mj/latest.pt --name mjft --minutes 30
python -m bodygym.evaluate runs/mjft --body mj --md runs/mjft/eval.md
```

### In the game

Copy `runs/<name>/mjpolicy.json` to `assets/mjpolicy.json`, then open the game with `?bodypolicy=mj`. MuJoCo loads from
jsDelivr, pinned. Everyone upright then gets the MuJoCo body with the learned controller: suspects fighting, those who
have given up (hands up, behind the back, kneeling, cowering), and civilians. Bodies lying on the floor (cuffed, being
taken down) keep the animation. Without the flag, everything is as before. `node gym/demo/record.js --render --query "reel=mjl"` renders the
killhouse with it (`&mjw=` picks the weights).

## The walker (`bodygym/walkgpu.py`, `bodygym/walkppo.py`)

A walking controller trained with no reference motion (the design: [WALK_DESIGN.md](WALK_DESIGN.md)). The body is
`mujoco/walker_hip.xml` (`MjBody.WALKER_HIP`: human-scale torques, a heel and a toe hinge). The action is an absolute PD target
for each joint around the neutral standing pose (a hinge's -1..1 to the ends of its range, a ball's to a turn up to its
cone), plus a stiffness of 0.2 to 1 for each of five groups (each leg, the trunk, each arm), low-pass filtered (30 ms).
The torques are clamped to each joint's limit. There's no gravity compensation, so the motors hold the body up
themselves. The walker sees its height, gravity in its pelvis frame, its velocity and spin in the heading frame, every
joint (balls as 6 rotation features), its last action and filtered command, the command (forward, side, turn), a
fixed gait clock and a stand-still flag. The reward is speed and turn tracking, staying up, the chest upright, the
clock (feet down in stance, still on the ground, up in swing), no slipping, forefoot clearance in swing, smoothness,
and joint limits; a steady head (its acceleration, its pitching and rolling); the body's spin about the vertical
(from all its links' motion) kept to the commanded turn; and the energy: the cost of transport plus 0.3 x the mean of
each joint's (torque / limit)², weighted 0.6 and ramped in over the first 300M steps alone (`--energy-ramp`). A fall
(the head under 0.75 m or the chest past 72°) ends the episode at -10.

`walkppo.py` is PPO with the mirror-symmetry loss (weight 4) and the critic also trained on the mirrored data. It runs
the curriculum's stages 0-2: standing with the assist, walking with the assist and a forward pull eased off, then
walking alone over the full command range with randomization: the motors' gains (±20%) and limits (±15%), each
link's mass and inertia (±10%), the floor and feet's friction (0.5-1.2) and, for half the walkers, every decision one
step (17 ms) late. The critic is told the randomization. `--init` starts a run from another's checkpoint (the critic's
new inputs added at zero weight, with their own normalizer counts).

Stage 3 is terrain (`bodygym/terrain.py`): tiles of boxes, as the game's levels are built (flat, curbs, stairs, low
clutter, gaps), 10 levels of difficulty each, in one shared world. The walker also sees a height scan (91 points ahead
of and around it, and 3 under each foot) computed from the same boxes, so the game can compute it the same way without
ray casts. Heights and falls are measured from the ground under the body. Each walker's level rises when it crosses
its tile and drops when it falls; a steering command keeps it heading across. Snapshots: `runs/walk2_m2a/`
(`walker-m2a`) `runs/walk3_m3a/` (`walker-m3a`, flat, randomized, energy) `runs/walk4_m4a/` (`walker-m4a`, terrain: stairs up
to 20 cm risers) `runs/walk5_m5a/` (`walker-m5a`, crouching) `runs/walk6_m6a/` (`walker-m6a`, pushed) and `runs/walk7_m7a/` (`walker-m7a`, any direction) and `runs/walk8_m8a/` (`walker-m8a`, legs that collide, armed, aiming) and `runs/walk12_m9a/` (`walker-m9a`, the rifle at the shoulder, the pistol in both hands, shooting when asked) and `runs/walk15_m10a/` (`walker-m10a`, the eye on the sights, a real kick, the aim seen through the sights). Stage 4 adds a crouch
depth, 0 (walking height) to 1 (pelvis 0.52 m), to the commands: a slider the policy follows at any value. Stage 5
pushes walkers every 2-6 s (pelvis or chest, any side, over 0.05-0.2 s), each walker's push strength rising as it copes. Stage 7 arms half
the walkers with a rifle (both hands) or a pistol (right hand) and an aim direction to point it along, gives the legs
contacts with each other, keeps idle arms down and the trunk upright, and ends an episode stalled at the foot of a flight.

A measurement is a file: a suite in `walktests/` says the weapon, what is told and when, pushes, wounds, cover and terrain, and one runner
(`walktest.py`, the format at its head) refuses what it does not know, measures at the checkpoint's own stage, checks each step that the walkers
were told what the suite says, and saves the whole setup with the results in `runs/<name>/tests/`. Tools and trainers make their environments and
change a stage's settings through `walksetup.py`, and a checkpoint keeps the settings it was trained with (`setup`). (The ball-hip body of
`walk1` to `walk24`, and the tools before these, are in git up to bade0990.)

```bash
python -m bodygym.walkppo --name walk --minutes 120         # runs/walk/: latest.pt, stage<k>.pt, metrics.csv
python test/walkmirror.py                                    # the env's mirror maps against its physics
python -m bodygym.walkvideo runs/walk/latest.pt --assist 0 --stage 2 --speeds 0.4,0.8,1.2,1.8   # side views, side by side (an mp4)
python -m bodygym.walkppo --name walk3 --init runs/walk2_m2a/model.pt --stage 2 --minutes 180  # on from a snapshot
python -m bodygym.walkload runs/walk/latest.pt --speeds 0.8,1.2   # each joint's torque against its limit, time at it, work share
python -m bodygym.walkppo --name walk4 --init runs/walk3_m3a/model.pt --stage 3 --minutes 180  # terrain
python test/walkmirror.py --terrain                         # the mirror maps on stairs tiles
python -m bodygym.walkvideo runs/walk4/latest.pt --tiles stairs:0,stairs:9,gaps:9 --speeds 1.0   # terrain panels
python -m bodygym.walkppo --name walk5 --init runs/walk4_m4a/model.pt --init-std 0.15 --stage 4 --minutes 180  # crouching
python -m bodygym.walkvideo runs/walk5/latest.pt --stage 2 --speeds 0.6,0.6,0.6,0 --depths 0,0.5,1,1   # crouch panels
python -m bodygym.walkvideo runs/walk6/latest.pt --stage 2 --speeds 0.8 --pushes chest:left:1,pelvis:back:1.5   # push panels
python -m bodygym.walkvideo runs/walk7/latest.pt --stage 2 --cmds 0.8:0:0,-0.6:0:0,0:0.5:0,0:0:1.2   # fwd:side:turn panels
python -m bodygym.walkppo --name walk8a --init runs/walk7_m7a/model.pt --stage 7 --init-std 0.25 --leg-contacts 0 --minutes 150  # armed, legs by cost
python -m bodygym.walkppo --name walk8b --init runs/walk8a/latest.pt --stage 7 --leg-contacts 1 --minutes 90   # then leg contacts on
python -m bodygym.walkvideo runs/walk8b/latest.pt --stage 2 --arms none,rifle:30:10,pistol:-40:0 --cmds 0.8:0:0   # weapon:yaw:pitch panels
python -m bodygym.walkppo --name walk9 --envs 12288 --init runs/walk8_m8a/model.pt --stage 8 --minutes 30    # the rifle at the shoulder
python -m bodygym.walkppo --name walk10 --envs 12288 --init runs/walk9/latest.pt --stage 9 --minutes 180     # shooting when asked (then walk11 90 min, walk12 60 min, each --init the last)
python -m bodygym.walkppo --name walk13 --envs 12288 --init runs/walk12_m9a/model.pt --stage 10 --leg-contacts 1 --minutes 150   # on the sights, a real kick (--kick 2.2 over --kick-ramp steps), the aim blurred off the sights (then walk14, walk15 --kick-ramp 1)
python -m bodygym.walkppo --name walk16 --envs 12288 --init runs/walk15_m10a/model.pt --init-std 0.15 --stage 11 --leg-contacts 1 --kick-ramp 1 --minutes 180   # leaning, the crouch, fire only when asked (then walk17-walk22, each --init the last)
python -m bodygym.walkppo --name walk23 --envs 12288 --init runs/walk22_m11a/model.pt --init-std 0.15 --stage 12 --leg-contacts 1 --kick-ramp 1 --minutes 120   # stage 12: the ready input
python -m bodygym.walkgetup runs/getup9/latest.pt [0.7 [legs]]   # getting up: standing share and time by lay, torque use while rising (strength, part)
python -m bodygym.getupvideo runs/getup9/latest.pt --drops back:1,front:1,side:1,back:0.7   # drops in turn, the centre of mass and every motor's torque graphed
python -m bodygym.walkhandover runs/getup10/latest.pt runs/walk25_m14a/model.pt   # the get-up model stands it up, the walker takes over: falls, the speed walked off at
python -m bodygym.getupwork runs/getup12/latest.pt --tired 0,1   # a rise costed: the motors' work by muscle group and by the group's size, the time, how far the back and arms go
python -m bodygym.walkpick runs/walk26/latest.pt   # picking up (stage 19): how many items picked up and how fast by height, falls, standing again
python -m bodygym.demovideo runs/getup13/latest.pt runs/walk26f/latest.pt   # one clip of the lot: gets up, is handed to the walker, walks to a table, picks a pistol up off it, shoots; how many of 32 get through
python -m bodygym.walkvideo runs/walk26/latest.pt --speeds 0,0,0 --picks L:-0.2:0.06:0.4,R:0.3:0.06:0.3,R:0.2:0.9:0.45 --seconds 15   # a clip: the item a yellow ball
python -m bodygym.walkvideo runs/walk22/latest.pt --cmds 0.8:0:0,0:0.5:0 --yaws 0,90 --arms rifle:0:0:11.6,rifle:0:0:5.8 --retarget 5:40:10 --keep-facing 1 --follow-line 1   # live labels; a line followed, a facing kept, random targets (--carry 5:6: shoot, move, shoot; --leans 1,-1 --corner 1: a corner)
python -m bodygym.walktest runs/student2/latest.pt                       # measured: every suite of walktests/*.json its stage has the inputs for (gait, turn, any_way, shoot, cover, reach, stairs, hurt, push)
python -m bodygym.walktest runs/armed9/latest.pt --against runs/armed8b/latest.pt   # a new expert beside the old one: what got worse (exit 1)
python -m bodygym.walkgolden check                           # what the stages in use do, against runs/golden.pt (record): after a change that should change nothing
# (--envs 12288: stage 9 at 16,384 needs more than a 16 GB card, spills into shared memory and runs at a third of the speed)
```

### The walker on another machine

An NVIDIA GPU with 16 GB (the trainers simulate on it; 12,288 walkers fill most of it), Python 3.10, Node, Git LFS, and ffmpeg for the videos.
From a clone, at the root:

```bash
git lfs install && git lfs pull --include "gym/models/run9.pt,gym/models/armed8.pt,gym/models/reach19.pt,gym/models/reach8.pt,gym/models/student2.pt,gym/models/getup14.pt"   # the six in use, 69 MB (without LFS they are pointer files of 130 bytes)
npm install && npx tsc -p .                        # the game's modules, dist/js: the body's joints are read from them
cd gym
python -m venv .venv
.venv/Scripts/python -m pip install torch==2.11.0 --index-url https://download.pytorch.org/whl/cu128
.venv/Scripts/python -m pip install -r requirements.txt
.venv/Scripts/python -m bodygym.walkmodels --check  # models/ to runs/<name>/latest.pt, each one loaded
.venv/Scripts/python -m bodygym.walktest runs/student2/latest.pt --suites turn --again   # simulates: about a minute after the kernels' first build
```

Then the round under way (WALK_DESIGN.md, "The cleanup, and stages 47-50"), one at a time, each from the expert before it and measured against it:

```bash
python -m bodygym.walkppo --name armed9 --envs 12288 --init runs/armed8b/latest.pt --anchor runs/armed8b/latest.pt --beta 0.1 --stage 47 --picks 0 --kick-ramp 1 --minutes 150
python -m bodygym.walktest runs/armed9/latest.pt --against runs/armed8b/latest.pt
python -m bodygym.walkppo --name run10 --envs 12288 --init runs/run9/latest.pt --anchor runs/run9/latest.pt --beta 0.1 --stage 48 --picks 0 --kick-ramp 1 --minutes 120
python -m bodygym.walktest runs/run10/latest.pt --against runs/run9/latest.pt
```

(`--minutes` is the clock's: a slower card gets less practice in it. `walkgolden check` compares with a record made on the same machine: `record` first.)

## Tests

- `tools/rig_parity_steps.mjs` (at the root, through the game in a headless browser): the game's rig and physics
  against a recorded baseline, to the bit.
- `node gym/test/policy.js`: the game's attach/control path with an all-zero network gives exactly the hand-tuned body.
- `node gym/test/skyhook.js`: whether the body stands on its legs. Today it doesn't: the muscles pull each joint
  toward a world-space target, so a pose lifted 0.5 m into the air hovers there. The test exits 1 until that changes.
- `node gym/test/kick.js`: one shot's muzzle rise and recovery, formula against physical aim, by strength.
- `python -m bodygym.check_export runs/<name>`: the exported weights in JS against torch.
- `node gym/test/mjsuspect.js`: the MuJoCo body on the real rig: how closely it holds the animated pose, its aim, and
  what it does lifted, shoved, weak, crouched and with a broken leg (hand-tuned motors, with and without the helper).
- `node gym/test/standsuite.js <mjpolicy.json>`: the standing tests on the real build, no aiming or shooting, the
  same every time: standing and kneeling held for 20 s, kneeling and standing in turn, and a push ladder (5.5 to
  44 N s from four sides, standing and kneeling), armed and unarmed, at full strength and 60%. A table of what
  passed and the hardest push survived. Each progress video gets one beside it (`<name>_tests.md`).
- `python test/mirror.py`: the walker's mirror maps (`bodygym/mirror.py`) on its MuJoCo model: each undone by itself, a
  mirrored pose the mirror image body for body, and mirrored dynamics (a mirrored state under mirrored joint forces)
  the mirror image a second later.
- `python test/walkmirror.py`: the walking gym's mirror maps against its own physics: mirrored states observed as the
  mirrored observation (and the critic's extras), and a step with mirrored actions giving the same rewards and
  mirror-image worlds.
- `python test/mjparity.py [unarmed]`: the GPU gym's observation against the game's, on the same states (armed, or
  unarmed going from hands up to hands behind the back).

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

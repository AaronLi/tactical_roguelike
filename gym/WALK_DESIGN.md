# Walking gym without motion priors (design)

A GPU gym that trains a humanlike walking controller for the suspect's MuJoCo body **without any reference motion**:
no mocap, no animation clips, no adversarial style reward. Natural motion is expected to come from four things:
the body (its mass, joint limits and actuator limits), a cost of moving (energy), symmetry, and a rhythm. Biomechanics
numbers from the literature are used **only to evaluate** the result, never as rewards.

Two hard requirements shape the design:

- **Terrain awareness.** The walker sees the ground ahead (a height scan) and has to handle what the game's levels
  contain: steps, stairs, curbs, furniture edges, uneven clutter (§4.4, §6.1).
- **The web game is the final target.** The trained controller runs in the browser, in JS, on MuJoCo's WebAssembly
  build, for several suspects at once at 60 Hz. Anything the policy sees must be cheap to compute there, and
  computed the same way in training and in the game (§10).

Status: milestones 1 and 2 done; milestone 6 (terrain) in progress (`bodygym/walkgpu.py`, `bodygym/walkppo.py`: see §11).

## What counts as a prior

| Allowed (physics and simple structure) | Not allowed (motion priors) |
|---|---|
| The body: masses, joint ranges, torque limits, muscle-like torque curves | Mocap, the rig's animation (`gym/js/clips.js`), poses from any clip |
| Energy and effort costs, angular momentum | AMP or other discriminator style rewards |
| Left/right mirror symmetry | Joint-angle or foot-trajectory targets |
| A gait clock (a phase, not a trajectory) | A hand-written "nominal gait" to track |
| Contact rules: no slipping, feet clear the ground in swing | |

The one hand-set number that comes close is the **duty factor** in the clock reward (§4.3). It is a single scalar,
and the ablation in §8 trains without it.

## 1. Where it fits

It reuses the existing stack: MuJoCo Warp for physics, torch on the GPU for everything else, CUDA graph capture,
`ppo_mj.py`, and the export, distillation (`tfm.py`) and parity path to the game's JS. It differs from `mjgpu.py` in
one basic way. `mjgpu.py` has the controller move joint targets **off the animation's**. Here the targets are
**absolute**: the action is a joint-space PD target around one fixed neutral standing pose, and nothing else.

```
bodygym/walkgpu.py     the env: MjGpuEnv's physics and graph capture, a new action, observation, reward and curriculum
bodygym/mtg.py         muscle-like joint torque generators (§3), in torch
bodygym/mirror.py      the mirror maps for observations and actions (§5), plus their unit tests
bodygym/gaitstats.py   the naturalness metrics (§7), from rollouts, on the GPU
bodygym/terrain.py     terrain tiles made of boxes (§6.1) and the height scan (§4.4), in torch
js/heightscan.js       the same height scan in the game's JS, over the level's boxes (§10)
mujoco/walker.xml      suspect.xml with a heel and a forefoot (§2)
ppo_mj.py              new flags: --env walk, --sym <weight>, --energy-ramp, --clock {fixed,learned,none}
```

## 2. The body (`walker.xml`)

Start from `suspect.xml` (about 70 kg, ball hips, shoulders and spine, hinge knees and ankles). Two changes:

- **A two-part foot.** A heel box and a forefoot box joined by a toe hinge (range about -10° to 50°, a weak spring,
  no motor). A one-box foot can't roll from heel to toe, and that roll is a large part of what reads as a human step.
  Without it, policies tend to walk on their toes or slap the whole foot down flat. Give the heel a rounded bottom
  (a capsule) so contact moves forward smoothly.
- **Human-scale torque limits** for a 70 kg adult, roughly: hip 150, knee 150, ankle 120, spine and chest 100,
  shoulder 60, elbow 40, neck 20 N·m. Weak arms and a weak neck matter: with a strong neck the head stays locked
  stiff, and strong arms let the policy use them for balance tricks.

Keep the timestep at 4 ms (240 Hz) and the policy at 60 Hz, as in the latest commit: 4 physics steps per decision.

## 3. Actuation

The policy outputs, for each joint, a PD target **and a stiffness scale**:

- Targets: hinges as angles, ball joints as rotation vectors in the parent frame, scaled from -1..1 to each joint's range.
- Stiffness: s ∈ [0.2, 1] per joint group (legs L/R, trunk, arms L/R), multiplying kp; kd is tied to kp at critical damping.
  This is what lets a swing leg go loose and a stance leg go firm. Constant high gains are the main reason learned
  gaits look robotic.
- The existing low-pass filter on the commands is kept.

The torque is then limited by a **muscle-like torque generator** (`mtg.py`, after Jiang, Van Wouwe, De Groote & Liu,
SIGGRAPH 2019, "Synthesis of biologically realistic human motion using joint torque actuation"):

```
τ_cmd  = kp·s·(q* − q) − kd·√s·q̇
a      ← a + (|τ_cmd|/τ_iso − a)·dt/T     T = 15 ms rising, 50 ms falling (activation dynamics)
τ_max  = τ_iso · f_angle(q) · f_vel(q̇·sign(τ_cmd))
τ      = clamp(τ_cmd, ±a·τ_max)
```

`f_angle` is a smooth bell over the joint's range, peaking near mid-range, so a joint is weak at the ends of its range.
`f_vel` is a Hill curve: force drops toward 0 at the maximum shortening speed and rises to about 1.4× when the joint is
being stretched. Both are generic per-joint curves, not gait data. Phase 1 can ship without the MTG (plain clamp)
and turn it on as phase 2.

Because the motors are already computed in torch (`_sub` writes `qfrc`), all of this is a few batched tensor ops
inside the captured graph.

## 4. Observation and reward

### 4.1 Observation (actor)

- Root height; gravity in the pelvis frame; root linear and angular velocity in the heading frame.
- Joint positions (ball joints as 6-D rotation features) and velocities; the toe hinge.
- The previous action and filter state; the current activations `a`.
- The command: forward speed, side speed and turn rate in the heading frame. Forward speed is sampled from 0–1.8 m/s,
  side speed from ±0.3 m/s, turn rate from ±1 rad/s, with 10% "stand still" commands.
- The clock: sin and cos of φ for each leg (φ_R = φ_L + 0.5).
- The height scan (§4.4).
- History: the last H steps, using the existing `--hist` and Transformer path.

The **critic** additionally gets privileged state: friction, mass and strength scales, contact forces, push timers and
the true center-of-mass velocity.

### 4.2 Reward terms

All terms are per policy step. Starting weights are in brackets.

| Term | Formula (sketch) | Why |
|---|---|---|
| Velocity tracking [1.0] | exp(−‖v_xz − v_cmd‖² / 0.25²) | the task |
| Turn tracking [0.5] | exp(−(ω_y − ω_cmd)² / 0.5²) | the task |
| Alive [0.2] | constant | survival early on |
| **Energy** [0.0 → 0.6, ramped] | Σ_j max(τ_j·q̇_j, 0) + 0.3·Σ_j a_j² , divided by (m·g·max(v_cmd, 0.5)) | the main "naturalness" term: positive mechanical work plus an activation cost, normalized to a cost of transport |
| **Vertical angular momentum** [0.1] | (L_y of the whole body about its CoM)² | arm swing that counters the legs appears to cut this (Collins et al. 2009) |
| Head stability [0.1] | ‖head linear acceleration‖² + head pitch/roll rate² | a steady gaze, as human walking keeps |
| Torso upright [0.2] | 1 − angle(chest up, world up)/π | no forward hunch |
| Foot slip [0.3] | Σ_feet contact·‖v_foot,xz‖² | no skating |
| Swing clearance [0.2] | in swing, penalty if the forefoot is below 4 cm | no shuffling |
| Impact [0.05] | max(F_contact − 1.5·m·g, 0)² | soft heel strikes, not slaps |
| Smoothness [0.05] | ‖Δaction‖² + ‖q̈‖²·1e-4 | no jitter |
| Joint limits [0.1] | soft penalty in the last 10% of a joint's range | keeps joints off their stops |
| Foot support [0.2] | the fraction of a stance sole that is over nothing (hanging off an edge) | feet land fully on a step, not half on |
| Stumble [0.3] | horizontal contact force on a foot or shin against a riser or box side | lifts the foot over edges instead of kicking them |
| Fall [−10, terminal] | head under 0.75 m (measured from the ground under the pelvis), or the chest down | as now, but relative to the terrain |

What is deliberately **missing**: no target pelvis height, no knee angle, no stride length, no step frequency, no arm
pose. Crouching or stiff-kneed gaits should be ruled out by the energy term, because a bent stance knee costs torque.
Stride length and frequency should settle at the energy minimum for each speed. If they don't, that is a sign the
body or the energy model is wrong, and that is what gets fixed, not a reward for the right answer.

### 4.3 The clock

Three settings (`--clock`), in the order to try:

1. **fixed**: φ advances at a frequency that rises with the commanded speed (the only coupling is f = f0 + k·v). A
   periodic reward in the style of Siekmann et al. (2021): with a smooth indicator I_stance(φ) (von Mises edges,
   duty factor 0.6 for walking), penalize foot force in swing and foot speed in stance. This is the most reliable
   start and gives a clean left/right alternation.
2. **learned**: the policy also outputs Δφ, the clock rate, bounded to 1.2–2.6 Hz. Frequency is then chosen by the
   energy term rather than set by hand.
3. **none**: no clock input and no periodic reward. Alternation has to come from symmetry and energy alone, as in
   Yu, Turk & Liu (2018). This is the purest version and the ablation.

### 4.4 Terrain perception (the height scan)

The game's collision world is a list of axis-aligned boxes (`{cx, cz, hx, hz, y0, h}`, as `js/mjbody.js` takes them).
So the walker's terrain sense is a **height scan computed analytically from boxes**, not from ray casts or depth
images. This is cheap in both torch and JS, and it gives exactly the same answer in both:

```
height(x, z) = max(floor, max over boxes b containing (x, z) with b.h ≤ pelvis_y + 0.3 of b.h)
```

(A box higher than that is a wall or overhead, and is reported as a wall at that cell.)

- **Pattern**: a grid in the heading frame, from 0.3 m behind the pelvis to 1.2 m ahead and 0.4 m to each side, with
  10 cm spacing near the feet and 20 cm further out. About 90 points, plus 5 points under each foot (heel, forefoot,
  inner and outer edges, centre) for placement. Heights are relative to the pelvis, clipped to ±1 m.
- **Noise in training**: per-point noise of ±2 cm, a whole-scan offset of ±3 cm, the scan shifted by up to 3 cm, and
  1% of points dropped. This stops the policy depending on perfect edges, and covers the small differences between
  the game's boxes and its rendered geometry.
- **Encoder**: a small CNN or MLP (90 → 64 → 32) inside the actor, trained end to end. Its output joins the
  proprioceptive features.
- **Teacher and student**: the teacher (in training only) also gets the exact scan and the true contact state. The
  deployed student gets only the noisy scan and history, and is distilled from the teacher (DAgger), as the current
  MLP-to-Transformer distillation works.

**As built** (`terrain.py`, `walkgpu.py`): a 7 × 13 grid (across −0.4 to 0.4 m; along −0.3 to 1.2 m, 10 cm apart to
0.6 m, then 20 cm), turned with the heading, plus the heel, sole and forefoot of each foot: 97 heights relative to
the pelvis, clipped to −1.5..0.5 m, with ±2 cm a point and ±3 cm a scan of noise. Still to do: the shift, the dropped
points and the wall cells (no tile has a box above the pelvis yet). There is no encoder yet: the scan is appended to
the observation (185 → 282 inputs) and the actor's first layer takes it directly. `--init` gives the new inputs zero
weight and their own normalizer counts (the old inputs' scaling barely moves; with one shared count it moved 17% an
update toward the falling walkers' data and the policy collapsed in 40 updates). No teacher and student yet: the
policy sees the noisy scan, the critic the same plus the randomization.

The ground under the feet changes the meaning of "upright" and "fallen", so the fall check and the torso and head
terms measure height above the ground under the body, not above y = 0.

## 5. Symmetry (`mirror.py`)

Mirror across the sagittal plane. The body is Y-up, with left and right on X:

- Positions and linear velocities: (x, y, z) → (−x, y, z).
- Angular quantities (angular velocities, rotation vectors, ball-joint targets): (x, y, z) → (x, −y, −z).
- Hinges about X (knees, `foot_x`, `farm_x`, `hand_x`, toes): keep the value, swap the sides.
- Hinges about Z (`foot_z`, `hand_z`): negate and swap the sides.
- The command: side speed and turn rate negate. The clock: swap φ_L and φ_R.
- The height scan: flip its columns left to right, and swap the two feet's points.

These are used two ways:

- **Mirror-symmetry loss** (Yu et al. 2018), added to the PPO loss: w_sym·‖π(s) − M_a(π(M_s(s)))‖², with w_sym ≈ 4.
- **Mirrored data augmentation**: each minibatch is doubled with mirrored transitions, for the critic as well.

Unit-test the maps: mirroring twice must give back the input, and a mirrored physics rollout of a mirrored action
sequence must match the original to within float error.

## 6. Curriculum and randomization

Stages advance on gates (as `--gate`/`--gate-lag` do now), measured over the last 20M steps:

| Stage | What changes | Gate to advance |
|---|---|---|
| 0 Stand | v_cmd = 0; assist force (upward and upright, as `_helpers`) at full | 95% survive 10 s |
| 1 Walk, helped | v_cmd 0.4–1.2 m/s; assist plus a forward "pull" spring on the pelvis, both decaying with success (Yu 2018) | tracking error < 0.15 m/s at assist < 0.3 |
| 2 Walk, alone | assist 0; full command range; turning | 90% survive 20 s; tracking < 0.15 m/s |
| 3 Efficient | energy weight ramps 0 → 0.6 over 300M steps; the MTG turns on | the gait metrics (§7) stop improving |
| 4 Terrain | terrain tiles (§6.1), difficulty rising per env as it succeeds | 90% cross their tile at difficulty ≥ 0.8 |
| 5 Robust | pushes, gear loads (vest, helmet, gun), strength tiers as in `mjgpu.py`, all on terrain | push survival > 90% |

Stage 4 comes after stage 3 on purpose: learning an efficient flat gait first, then terrain, keeps the flat walk
natural. Training on terrain from the start tends to give a high-stepping, cautious gait everywhere.

The energy weight starts low on purpose. If energy is costly from the start, the cheapest solution is to fall over
immediately or to stand still.

**Domain randomization** from stage 2: friction 0.5–1.2, link masses ±10%, torque limits ±15%, kp ±20%,
action latency of 0–1 policy step, observation noise. This also stops the policy from exploiting the contact solver,
which is a common source of strange-looking gaits.

### 6.1 Terrain (`terrain.py`)

All terrain is **axis-aligned boxes**, because that is all the game's levels contain. Anything trained on can then be
built in a level, and anything in a level was in training. The layout follows the legged_gym pattern (Rudin et al.
2022): one shared world, a grid of 8 m × 8 m tiles, kinds in columns and difficulty d ∈ [0, 1] in rows. Each env
spawns on a tile and walks across it. An env that crosses its tile moves up a row; one that fails moves down.

| Tile kind | At difficulty d |
|---|---|
| Flat (kept at 20% of envs) | a plain floor, so the flat gait isn't forgotten |
| Single steps and curbs | up or down, height 5 + 25·d cm |
| Stairs, up and down | risers 8 + 12·d cm, treads 35 − 10·d cm, straight runs and landings |
| Clutter | random low boxes 2–(4 + 16·d) cm high, like debris and floor clutter |
| Stepping gaps | gaps of 10 + 30·d cm between platforms |
| Furniture edges | boxes at table and crate heights placed as obstacles to walk around, never to climb |

**Limits** the game's navigation must respect: up to 20 cm per step at walking speed, 30 cm as the hardest curb.
Anything taller is an obstacle. Ramps and slopes are not in the game's levels (boxes only); if they are added, add a
sloped tile kind and extend the height scan to sloped surfaces.

**GPU notes**: the feet can't have a contact margin. MuJoCo Warp has no box-on-box contact with one (with
multi-point contact on, the default, or off), so `walker.xml`'s heel, sole and forefoot have none.
Every world shares one model, so the tiles are geoms in that one model and each env is moved to its
tile. Contacts then come only from the boxes near each body (MuJoCo Warp's broadphase handles this). `nconmax` needs
raising from the flat setting. Check throughput again with `warp_spike.py` and the full tile set. If the box count
makes broadphase the bottleneck, give each env a few nearby boxes from a small, fixed pool instead (the game already
passes only the boxes near a suspect).

**As built**: tiles 10 m apart across (a column a kind) and 14 m along (a row a level, 10 levels), so no tile's boxes
reach its neighbour's: coincident boxes from two tiles made the GPU sim blow up to NaN, and `Terrain` now asserts it.
Five kinds (flat, curb, stairs, clutter, gaps; no furniture yet), 460 boxes. Each walker keeps its kind (20% flat);
it starts at local z = +4.5 facing across, and crossing past −4.5 ends the episode and moves it up a level (at the
top, to a random level); a fall, or covering less than half the commanded distance, moves it down. A steering turn
command keeps it heading across its tile; leaving the tile sideways ends the episode. A **support** term (weight 0.2)
costs a foot that is down with some of its points more than 3 cm below the highest ground under it (a foot hanging
off an edge). The mirror test on stairs passes for 60–63 of 64 pairs: box-on-box contact at a step edge isn't exactly
mirror-symmetric, so the check there needs 80%.

## 7. Measuring "natural" without mocap

`gaitstats.py` computes summary statistics from rollouts over a sweep of commanded speeds and compares them with the
range reported for healthy adult walking. These numbers are for validation only.

| Metric | Human reference (roughly) |
|---|---|
| Cadence at 1.3 m/s | about 1.8–2.0 steps/s |
| Stride length vs speed | rises roughly linearly; about 1.3–1.5 m at 1.3 m/s |
| Duty factor (stance / stride) | about 0.6 walking; under 0.5 running |
| Double support | about 20% of the stride |
| Walk-to-run transition | Froude number v²/(g·leg) about 0.5 (≈ 2 m/s) |
| Cost of transport vs speed | U-shaped; minimum near 1.2–1.4 m/s |
| CoM vertical excursion | about 3–5 cm per step |
| Stance knee | nearly straight in mid-stance (about 10–20° flexion at loading) |
| Swing knee peak flexion | about 60° |
| Arm swing | out of phase with the leg on the same side |
| Left/right symmetry | phase difference 0.5 ± 0.02; step lengths equal within 3% |
| Heel-to-toe | first contact at the heel, last at the forefoot |

On terrain, the scorecard also records: success rate per tile kind and difficulty; the share of stance steps with
the whole sole supported; toe clearance over risers; and whether the gait goes back to the flat-ground numbers within
two strides after leaving rough ground.

`gaitstats.py` writes one scorecard per checkpoint (numbers plus a cadence-vs-speed and CoT-vs-speed plot) and a
side-view contact sheet: frames of one stride at 0.8, 1.3 and 1.8 m/s rendered headless. Comparing scorecards is the
main way to compare runs.

## 8. Training setup

- **PPO** (`ppo_mj.py`): 16,384 envs × 32 steps per rollout, 4 minibatches, 5 epochs, γ = 0.995 at 60 Hz (a horizon
  of about 3 s, a few strides), λ = 0.95, an adaptive learning rate on the KL divergence, clip 0.2, entropy 0.
  The existing per-joint noise floor applies.
- **Networks**: an MLP actor (512-256-128, ELU) and a larger asymmetric critic. Once training ends, distill to the
  Transformer actor (`tfm.py`) for the game, as now.
- **Throughput**: measure with `mujoco/warp_terrain.py` on `walker.xml`. At 4 physics steps per decision, every
  1M physics steps per second gives 250k policy steps per second, so 1B policy steps takes a little over an hour.
  Expect stages 0–2 to need a few hundred million steps, and stage 3 more.
  Measured (RTX 5080, MuJoCo 3.15, warp 1.18; the unpowered walker sent at 1.3 m/s into the full tile set, 6 kinds × 10
  difficulties, 460 boxes; NXN broadphase):

  | Worlds | Flat | Terrain |
  |---|---|---|
  | 4,096 | 1.8M physics steps/s | 1.7M |
  | 16,384 | 2.8M (700k policy steps/s) | 2.1M (525k policy steps/s) |
  | 32,768 | 2.8M | 2.1M |

  So 16,384 worlds saturates the GPU, terrain costs about a quarter, and 1B policy steps on terrain takes about 32
  minutes, before the policy's own cost. NXN beats both SAP broadphases at this size (SAP tile: 1.1M on terrain). A
  world has 9–15 contacts, so `nconmax` 24 and `njmax` 128 are enough; the nearby-box pool isn't needed.
- **Ablations** (each one is a training run plus a scorecard): clock fixed / learned / none; MTG on / off;
  stiffness action on / off; angular-momentum term on / off; symmetry loss on / off.

## 9. Common failures and what to change

| Looks like | Usual cause | Change |
|---|---|---|
| Crouched, bent-knee gait | torques too cheap; strong knee | raise the energy weight; check the knee τ_iso and f_angle |
| Walking on the toes | strong ankle, no heel | the two-part foot; a lower ankle plantarflexion limit |
| Shuffling, tiny fast steps | energy too low; clearance too weak | energy ramp; swing clearance; learned clock |
| Hopping or a flight phase while walking | the clock is off, or no stance reward | fixed clock with duty factor 0.6 until stable |
| Rigid arms | arms too strong; no momentum cost | weaker shoulders; the angular-momentum term; low arm stiffness |
| Leaning forward | using gravity to move forward | torso upright term; check pelvis mass and CoM |
| Jitter | gains too high; no smoothing | stiffness action; low-pass filter; Δaction cost |
| Limping | asymmetry | the symmetry loss; check the mirror tests |

## 10. Deployment: the web game

The final controller runs in the browser. The physics there is MuJoCo's WebAssembly build (`js/mjbody.js`,
`js/mjsuspect.js`), stepped per suspect, and the policy runs in plain JS. The design follows from that.

### 10.1 Everything the policy sees must exist in the game

- **Proprioception** comes from the wasm `MjData`, exactly as `js/mjpolicy.js` reads it now.
- **The height scan** is computed by `js/heightscan.js` from the level's boxes near the suspect: the same list
  `mjbody.js` already receives. It is the same formula as `terrain.py`, so it needs no ray casts and no renderer.
  A suspect's nearby boxes are refreshed when it moves more than 1 m.
- **The command** (speed, side speed, turn rate) comes from the host's script, which already decides where suspects
  go. Its path-follower turns the next waypoint into a command, and its navigation mesh must keep within the step
  limits in §6.1.
- No privileged state, no contact forces and no ground-truth velocity: the student policy is the one that ships.

### 10.2 Budget per suspect

| Piece | Cost (rough) |
|---|---|
| Physics | 4 wasm steps per 60 Hz decision, as now |
| Height scan | about 100 points × the nearby boxes (tens): a few thousand comparisons per decision |
| Policy | actor at or under about 200k multiply-adds: the scan encoder (90→64→32) plus an MLP (≈ 256-256) or the current Transformer size |
| MTG, clock, filter | a few hundred flops |

At 60 Hz and 10 suspects, a 200k-MAC policy is about 120M multiply-adds a second: well within single-threaded JS
using `Float32Array` loops. A wasm-SIMD matmul is an option if more suspects are needed. A suspect far from the
player, or out of view, can drop to 30 Hz decisions with the filter holding the command between them.

### 10.3 Keeping the trained and shipped controllers the same

- **One source of truth** for the observation layout, the scan pattern, the mirror maps, the MTG curves and the action
  scaling: a JSON spec written by the trainer and read by both `walkgpu.py` and the JS, as `bodypolicy.json` is now.
- **A fixed step**: decisions at exactly 60 Hz with physics at 240 Hz, from a time accumulator, whatever the game's
  frame rate (as `js/body.js` already does).
- **A parity test** (`test/walkparity.py`, like `test/mjparity.py`): the same seeded episode on a terrain tile in torch
  and in the wasm build in Node. Observations, including the scan, must match within float32 tolerance; actions must
  match; the trajectories must stay close for several seconds.
- **Fine-tuning on wasm**: a short PPO run on the Node/wasm env (`gym/js/mjenv.js`) closes any gap from MuJoCo Warp's
  contact approximations, as the current controller does.
- **In-game checks**: the walker on a test level with each tile kind built from boxes (stairs, curbs, clutter), opened
  through the debug-start URL, with a frame-time readout of its per-suspect cost.

### 10.4 With the existing controller

The animation-tracking controller (`mjgpu.py`) can then use this walker as its lower body. Walking, stepping and
balance on terrain come from physics, and the upper body follows the game's poses (aiming, hands up). The two are
trained together in a last stage, so the walker learns to carry a gun and an aiming upper body.

## 11. Milestones

1. `walker.xml`, its warp throughput, and `mirror.py` with its tests. (Done: `walker.xml`, `mirror.py`, `test/mirror.py`,
   and `mujoco/warp_terrain.py`: about 2.1M physics steps/s on the full tile set, §8.)
2. `walkgpu.py` stages 0–2 with the fixed clock and plain torque clamps: a policy that walks at all commanded speeds.
   (In progress. `walkgpu.py`, `walkppo.py`, `walkvideo.py` and `test/walkmirror.py` are built. Run `walk2`, 1.4B steps,
   about 1.5 h at 230k policy steps/s: stage 0 passed in 2 minutes, stage 1 at 0.73B steps, and on stage 2 the walkers
   go alone at every speed, 98–99% of 20 s episodes without a fall, the speed error 0.24 m/s against the gate's 0.15 and
   still falling. Not like the design yet: the speed and turn rewards are exp(−err²/0.25) and exp(−err²/0.5), legged_gym's
   widths, because at the design's 0.25 m/s a standing walker told 0.8 m/s gets nothing to climb (run `walk1` stood
   still for 25 minutes). The pull is 8·m per m/s capped at 0.6·m·g, and stage 1 eases the assist while the speed
   error is under 0.35. The arms now hang a little forward and the head is bowed. That policy is kept as
   `runs/walk2_m2a/` and the git tag `walker-m2a`. Its load (`bodygym/walkload.py`) showed it walking on its toes: at
   1.2 m/s the heel is never down, the forefoot 58% of the time, and the ankle hits its 120 N·m limit at every landing;
   the shoulders sit at their limit 90–96% of the time. Added since, and trained on from that snapshot (run `walk3`):
   the randomization of §6 (each link's mass ±10%, friction 0.5–1.2, a decision's delay for half the walkers, all told
   to the critic), the head and angular-momentum terms of §4.2 (weights 0.1), and the energy term brought forward from
   stage 3: the cost of transport plus 0.3 × the mean (τ/τmax)² over the joints (an activation-like effort, which costs
   the saturated ankle and shoulders most), weight 0.6, ramped over 300M steps. The log adds the heel-down share of
   stance, the ankle's mean |τ|/limit, effort, head and spin. **Done**: `walk3`, 2.29B steps in 3 h, 100% of 20 s
   episodes without a fall, speed error 0.16 m/s, cost of transport 0.65. At 1.2 m/s the shoulders are at their limit
   0% of the time (m2a: 87%) and the ankles 0% (m2a: 5–8%); the hips and ankles do 75% of the positive work. Kept as
   `runs/walk3_m3a/` and the git tag `walker-m3a`.)
3. `gaitstats.py` with scorecards and contact sheets.
4. The energy ramp and the MTG (stage 3): the first scorecard compared with the human ranges.
5. The ablations, especially the learned clock and no clock.
6. `terrain.py`, the height scan, and stage 4: stairs and curbs, with per-kind success in the scorecard. (In progress:
   built, and `walkgpu.py`'s stage 3 is the design's stage 4. walk3's policy on it untrained falls 1.4 times per 10 s
   on a 5 cm curb and 2.0 on the easiest stairs. Run `walk4` trains from `walker-m3a`. If real stairs can't be
   learned, the fallback is sloped stairs: the game's stairs are stair-shaped to look at but a slope to its physics.
   **Done for these five kinds**: `walk4`, 1.36B steps in 3 h, 2% of episodes end in a fall. Held on one level
   (`bodygym/walkcross.py`), the first episode crosses 86–98% of curbs, clutter and gaps at every level and the stairs
   92% at level 0 and 68% at level 9 (20 cm rise, 25 cm tread; 12% fall), so real stairs work and no slope is needed.
   Kept as `runs/walk4_m4a/` and the tag `walker-m4a`. A world on stairs can need 133 constraint rows; `njmax` is 192
   on terrain since (rows past it are dropped). Still to do: furniture edges, the wall cells, the scan's shift and
   dropped points.)
6b. Crouching (`walkgpu.py` stage 4, on the terrain): a crouch depth 0–1 appended to the observation (a slider: the
   pelvis told 0.90 − 0.38·depth m above the ground under it, ±3 cm counting as on it; reward weight 1, half of it a
   slope out to 0.4 m off). Half the commands carry a depth (uniform), redrawn with each command, so the transitions
   are practised; the top speed halves at full depth; the energy term is weighed 1 − 0.6·depth (at full weight a deep
   crouch's knee torque wasn't worth the reward and the walkers barely bent). Started from `walker-m4a` with the action
   noise reset to 0.15 (`--init-std`; at the checkpoint's 0.06 nothing new was tried). Run `walk5`, 1.05B steps in
   3 h: in deep crouches (depth > 0.5) the pelvis ends 5 cm outside its band (from 19), 2–4% of episodes fall. Held
   depths, flat, 0.6 m/s: pelvis 0.89 / 0.71 / 0.58 m for depth 0 / 0.5 / 1 (told 0.90 / 0.71 / 0.52). **Standing
   still** it bends too little (0.84 / 0.64 m at depth 0.5 / 1): a crouch while still was only ~5% of the commands.
   Terrain kept (stairs level 9: 54% cross, 8% fall). Kept as `runs/walk5_m5a/` and the tag `walker-m5a`. Kneeling
   (one knee down) is not on this slider: it needs its own command.
6c. **Pushes** (`walkgpu.py` stage 5, the first part of the design's stage 5): every 2-6 s a shove, a change of the
   whole body's velocity up to 1.5 m/s, on the pelvis or the chest, from any side, over 0.05-0.2 s
   (`WalkGpuEnv.shove`); the critic is told the push (5 more extras). At full strength from the start 59% of episodes
   fell and the terrain levels collapsed, so each walker has its own push strength (up 0.1 an episode it stands
   through, down 0.1 a fall) and a fall within 1 s of a push doesn't lower its terrain level. Run `walk6`, 1.22B
   steps in 3 h from `walker-m5a` (noise reset to 0.15): the mean strength settles at 1.43 of 1.5 m/s with 28% of
   episodes ending in a fall. `walkpush.py` (one push 2 s in, over 0.1 s, fallen within 3 s), the 90%-survival push
   before -> after: walking 1 m/s, pelvis 1-2.5 -> 1.5-2.5 m/s, chest 0.5-0.75 -> 1-1.5; standing, pelvis 0.5-1 ->
   1.25-1.5, chest 0-0.5 -> 0.75-1.25. **Lost**: the hardest stairs. The walkers now stop at the foot of a level-9
   flight (4% cross, from 56%; level 6 57%, from 78%); the stairs level sank to about 3 in training, pushes making
   walkers fall short, so the high levels went unpractised. Kept as `runs/walk6_m6a/` and the tag `walker-m6a`.
6d. **Moving any way, the head, the stairs** (`walkgpu.py` stage 6, run `walk7`, 2.2B steps in 4 h from
   `walker-m6a`): commands a velocity in any direction of the heading frame (an ellipse 1.2 m/s ahead, 0.8 back, 0.6 to
   the side; half near straight ahead) and a turn rate of their own, a tenth turns on the spot; on the terrain tiles the
   steering holds the facing that sends that velocity across the tile (backing down steps, strafing over curbs), on the
   flat tiles the turn is the command's. The clock and the cost of transport go by the speed in any direction. Posture:
   the ball joints pay the hinges' near-limit cost (the head had lain on the neck's stop: 87% of the time at 1.2 m/s)
   and the head pays 0.5 a radian past 20 degrees from level. Stairs: only a push over 0.3 m/s marks an episode pushed,
   and a pushed episode that falls short doesn't lower its level; at the timeout, covering 70% of the commanded way
   raises it (slow commands can't cross in 20 s). Speed tracking: a second, narrow term exp(-err^2/0.02) (weight 1):
   with the wide one alone the walkers settled 40% under the commanded speed. `walkomni.py` (held commands, every
   direction; speed, falls, head tilt, arms, the neck on its stop): every direction now within 0.05 m/s but backward
   0.8 (0.67) with no falls (walker-m6a: back and sideways at 60-80% of the speed, 1-3 falls in 8 s at 0.6-0.8 m/s,
   the head 50-80 degrees off level); the head within 5-30 degrees, the neck never on its stop. Pushes as walker-m6a or
   better (walking: chest 1-1.75 m/s, pelvis 1.75-3). **Not fixed**: the arms reach forward at speed (61 degrees at
   0.8 m/s, 82 at 1.2) and the trunk stays bent (50-75% of its range); and the walkers still stop at the foot of the
   harder stairs: crossed / fell L3 71/1, L6 0/0, L9 0/17 (the stairs level settled at 4-5 in training).
   Kept as `runs/walk7_m7a/` and the tag `walker-m7a`.
6e. **Legs that collide, armed, aiming** (`walkgpu.py` stage 7 "armed", runs `walk8a` + `walk8b`, 4 h from
   `walker-m7a`). Legs: walker-m7a's legs passed 4-14 cm into each other when turning or walking (they had no contact
   with each other), so the walker gets explicit left-right `<pair>`s between thighs, shins and feet (`mjbody.ts`
   `legs: true`, 19 pairs; thigh against thigh and shin only) and a cost for any segment pair closer than 1 cm
   (`legs` 0.3). Put straight onto the contacts walker-m7a fell 0.6-3 times in 8 s, so walk8a (150 min) trains with the
   cost alone and walk8b (90 min) turns the contacts on. Armed: half the walkers carry a rifle (2.5-5 kg, the left hand
   held to its fore-grip by a connect equality) or, 40% of the armed, a pistol (0.7-1.5 kg, right hand), with the
   placements from `runs/clips/rifle.json` and `pistol.json`; the gun bodies compile at 1e-4 kg (`mj_setConst`) and
   each world sets its own mass, as the compiled constants aren't per world and a heavy right-hand gun broke the mirror
   maps. Aim: a direction fixed in the world, drawn within 70 degrees either side of the heading and 35 up or down (a
   quarter near straight ahead), held 0.5-3 s or until it lies more than 80 degrees off the heading; seen in the heading frame (zero when
   unarmed) with a pistol flag and an armed flag (288 inputs); rewarded by the bore's angle from it at three widths
   (exp(-e^2/1), /0.1, /0.01; weights 0.5, 0.5, 1: the narrow ones alone left the error at 75 degrees). The mirror loss
   and the critic's mirror copies skip armed walkers (the guns are right-handed). Posture: the upper arms pay past 0.5
   rad from hanging (an arm holding nothing) and the trunk past 0.25 rad (0.7 armed), squared (`pose` 0.5). Stairs:
   a walker that covers under 10% of a commanded metre or more in 6 s on a non-flat tile, not pushed in the last 2 s,
   ends its episode at -10 and its level drops (`stuck`): walker-m7a stalled at the foot of the flight, which the
   timeout alone never punished. Results (`runs/walk8_m8a/README.md`): no left-right leg overlap; aim error walking
   5-9 degrees with the rifle, 9-15 with the pistol, 16-25 turning on the spot; stairs crossed / fell L6 88/5, L9 62/13
   (walker-m7a 0/0, 0/17); unarmed arms forward 43 degrees at 0.8 m/s, 60 at 1.2 (from 61, 82), the trunk bent 16-52%
   of its range (from 51-73%). **Not fixed / new**: the rifle rides at the hip (only its direction is rewarded, not its
   place at the shoulder); the arms still reach forward when walking; pushes the walker survives are 0.25-0.5 m/s lower
   (a leg can no longer cross through the other to catch a sideways shove); 21% of training episodes fall (from 17%).
   Kept as `runs/walk8_m8a/` and the tag `walker-m8a`.
6f. **The rifle at the shoulder** (stage 8 "shouldered", run `walk9`). A reward for the stock's and the fore-end's place
   in the chest frame (the game's clip pose: `STOCK`, `FOREND`) did not move the rifle from the hip, at three widths or
   with 70% of the carriers started in the hold: arms pinned up cost more walking reward than the hold paid. What worked:
   **the hold as the arm actions' zero**. For a rifle carrier arm action 0 is the clip's hold pose (`SHOULDERED`: ball
   joints target hold x action, hinges 0 at the hold value and +-1 still the range ends), so holding costs nothing and
   the policy learns only the corrections; with it and the start in the hold the stock came from 55 cm to 3.5 cm of the
   shoulder in 250 updates. **The game must apply the same offsets** for an armed suspect.
6g. **Shooting when asked** (stage 9 "shooting", runs `walk10` 180 min, `walk11` 90, `walk12` 60, from walk9; 12,288
   envs: 16,384 no longer fits a 16 GB card). The pistol in both hands (a second connect, `twohandp`; its own hold
   offsets `PISTOL_HOLD` and grip / muzzle places). Seven inputs (295): the aim in the gun's frame, a shot asked for, how
   close it must be (0.02-0.2 rad, log-uniform: a 25 cm target from 12 m to 1.2 m), the gun's cycle left, the last
   trigger. One output, the trigger (39 actions; over 0 fires when the gun has cycled: rifle 6 decisions, pistol 8). A
   shot hits when the bore, before its own kick, is within the tolerance; the kick is an impulse on the gun over one
   decision, back along the bore and muzzle up, sized as the game's (`RECOIL`). The target stays a direction: the game
   turns a point into one. Rewards: a hit 3, a miss -1.5, a shot nobody asked for -1.5, the bore inside the tolerance
   while asked 0.5. What it took:
   - *A tolerance curriculum.* At the real tolerances from the start the trigger died (shots 5.4 to 1.0 a second, 2%
     hitting). Each walker's tolerances start five times wider (at most 0.6 rad) and narrow as it hits (`tlevel`,
     +0.05 an aim hit, -0.02 one missed); at the real ones after about an hour.
   - *The trigger's mean kept near its threshold* (walk11; `walkppo --trig`: a cost past +-0.5, its noise at least
     0.25). walk10 held the trigger down standing still whether asked or not: its mean had gone far past the threshold
     and the noise never tried the other side. With the bound, shooting while walking went from seldom to 4-8 shots a
     second, 100% of 3-degree targets hit.
   - *The request coming and going with the aim held* (walk11): every 1-4 s, asked 7 times in 10; before, only with a new aim.
   - *A reward on the trigger itself, every decision* (walk12; `trig` 0.3: for it with a shot asked for and the bore
     inside the tolerance, against it otherwise). The per-shot rewards alone left 4-7 unasked shots a second standing
     still after walk11: one decision's pause only puts a shot off by 1/60 s, so holding fire was never found. With it:
     0.01-0.1 a second.
   Results (`runs/walk12_m9a/README.md`, `walkshoot`): aim error 3.3-4.3 degrees (5-15 at the hip); the rifle hits
   93-95% of its shots at 3 degrees and wider standing, 87-95% walking, every target hit, the first in 0.3-0.6 s; at
   1.1 degrees 38-64% of shots. The pistol walking the same within a few points. **Not fixed**: the pistol standing still
   seldom fires under 6 degrees (37% of 3-degree targets hit); stairs L9 46% crossed (from 62%); recoil at the game's
   strengths (at most 0.47 N s a shot) makes no measurable difference, so nothing here shows the walker handling a real
   kick. Kept as `runs/walk12_m9a/` and the tag `walker-m9a`.
6h. **On the sights, a real kick, an aim seen through them** (stage 10 "sights", runs `walk13a` 45 min, `walk13` 150,
   `walk14` 120, `walk15` 90, from walker-m9a; `walkgpu.py` EYE, SIGHT, RAISE, INWARD, KICK, BLUR, RECOVER).
   - *The sights*: while a shot is asked for, the eye (a point in the neck's frame) is paid for lying on the gun's sight
     line (a slope from 30 cm off plus widths 15 and 4 cm; the two widths alone moved the rifle 4 cm of 22 in 45 min) and
     the head for facing along the bore. The hold reward forgives the gun raised (rifle 16 cm, pistol 28) and 6 cm
     inward; the head may tilt 1.1 rad while a shot is asked for.
   - *The kick*: a shot's impulse is recoil x `env.kick` N s: KICK0 (3/40, the game's old scale) ramped to KICK 2.2 over
     `--kick-ramp` steps (rifle 1.8 -> 4 N s a shot), with a muzzle-rise torque 0.06 of it.
   - *The aim seen*: the aim direction in the inputs carries an error that wanders (unit-variance OU, 1.5 s) with
     sigma 0.005 rad on the sights rising to 0.10 with the eye 10 cm and more off them; sigma x 10 is one more input
     (OBS 296); the critic gets the true aim (PRIV 21). Hits and rewards go by the true direction.
   - *Firing under the kick*: with the kick real the walker stopped pulling the trigger (walk13, walk14: mean trigger
     at its floor, the only shots noise): the pose rewards (about 11 a decision) lost to a kick outweighed a hit.
     Fixed in walk15: for RECOVER 12 decisions after a shot the gun's pose rewards are paid no lower than before the
     shot (through a string of shots: before the string, fading 3% a shot); `trig` 0.6, `hit` 4.
   Results (`runs/walk15_m10a/README.md`): the eye 1-2 cm off the sight line (29 cm at walker-m9a), the bore 1.6-2.7
   degrees off a held aim; at 4 N s a shot no falls; about 1.6 aimed shots a second (walker-m9a 4-8 with no kick to
   speak of), 82-91% hitting at 5.7 degrees and wider. **Not fixed**: shots with none asked for 0.7-0.8 a second
   standing still (0.2-0.3 walking); the firing rate does not follow the target's size; 3-degree targets 28-65% of
   shots; stairs L9 17% crossed (46%). **The game must** blur the aim it feeds by the eye-to-sights distance and feed
   the sigma, and scale its recoil impulse by 2.2 N s a unit. Kept as `runs/walk15_m10a/` and the tag `walker-m10a`.
6i. **Leaning, a real crouch, elbows that bend forward, fire only when asked** (stage 11 "leaning", runs `walk16a/b`,
   `walk16` 180 min and `walk17`-`walk22`, 60-90 min each, from `walker-m10a`). What went in, each from something
   measured or seen in a recording:
   - **A lean command** (-1 left to 1 right, 0.40 rad of the chest; 30% of walkers) and the **impulse a shot will have**
     (N s / 10, armed walkers) as inputs: OBS 298.
   - **The crouch**: lost since stage 7 (the deep crouch stood 17-20 cm high through stages 7-10; the earlier one had
     relied on the legs passing through each other). With a 25 degree ankle a flat-footed squat at 0.52 m has no
     balanced pose; **the ankle now bends 45 degrees up** (`js/mjbody.ts`, shared with the game), and the height
     reward is weighted `1 + 3 x depth`.
   - **The forearm set half a turn round the upper arm** (`armRoll`, the walker only): the rig bends its elbow back
     and reaches forward by rolling the shoulder half a turn, which had the walker's upper arms turned 140-165 degrees
     to hold a gun and its free forearms bent behind it. The holds are told in the rig's frame as before (an arm in a
     hold: its shoulder's observation and action turned back), so the trained model carried over unchanged; a cost on
     either upper arm turned more than 90 degrees about its length.
   - **The arched back**: a cost on the chest's joint bent back past 10 degrees and the pelvis tipped forward past 5.
   - **No shot without one asked for**: a pull fires only then (the request is the game's leave to fire; a pull without
     it still costs). A reward that held the gun's pose rewards through a kick had made firing without leave pay
     (5-7 unasked shots a second in `walk16`); it follows asked shots only now. A miss costs 3 (1.5).
   - **The gun's rewards scale with the speed held** (30% at a standstill when told to move): armed walkers had gone
     70-80% of the speed told forward, 60% sideways, under 40% backward.
   - **Dry shots** (one in twenty, and spells of 1-2 s) and **speeds down to 0.03 m/s**: the walker had leant on the
     kick it was told to expect (told 7.62 with the kick taken away, a rifle walked 2.6 m forward in 8 s; told
     15 N s, 62% fell), and could not hold a spot.
   **Result** (`walk22`): pelvis 0.56-0.66 m at a full crouch told 0.52 (0.68-0.70 before), 0.72-0.78 at half; the
   lean 18-24 degrees of 23; upper arms turned at most 45 degrees; unarmed the chest's joint 9-17 degrees back (33-36)
   and the pelvis 1-7 forward (12-14), armed 20-30 (36-39) and 10. Armed, the speed told is held to 0.76 of 0.8,
   1.13 of 1.2, 0.46 of 0.5 sideways, 0.50 of 0.6 backward. No shots unasked. Standing, 6-7 shots a second at 3-degree
   and wider targets, 74-95% hitting; walking 0.8 m/s 2.9-4.4 a second, 60-95%. With the kick taken away: 0.6 m forward
   in 8 s told 7.62, no falls to 15 N s. Stairs L6 91% crossed, L9 54% (73%, 17%). A scripted run over stairs with six
   flip-up targets at 7.62 (`walkhouse`): 32 s and 16 shots, first try (`walk20`: 55 s, 170 shots). **Not fixed**: the
   rifle is rolled 23 degrees to its side on average while aiming (nothing rewards it upright); walking backward it
   fires 5-6 a second at 42-44%; 1-degree targets 13-27%; the gun stays up with no shot asked for (no carry pose: the
   "ready" input, next). **The game must** feed the lean and the shot's impulse, hold the trigger unless it asks for
   a shot, take the walker's shoulder as the rig's turned back half a turn about the arm, and steer with its own
   loops: a turn command to keep or change the facing (the aim fed within 70 degrees of it), and a PID on the forward
   and sideways commands to hold a line or a spot (`walkvideo --keep-facing --follow-line`). Kept as
   `runs/walk22_m11a/`, `gym/models/walk22_m11a.pt` and the tag `walker-m11a`.
6j. **A ready input** (stage 12 "ready", runs `walk23`, `walk24`; snapshot `walker-m12a`). One more input (OBS 299): not
    ready (35% of the time, flipping every 2-6 s), the aim, its uncertainty and the expected impulse read zero, no shot
    is asked for, and the gun's aim reward follows a low-ready line 45 degrees down ahead; the forend's place is then
    free. A miss costs up to three times as much the wider it is. Result: the rifle lowers 25 degrees and the pistol 40,
    up on a target in 0.65 s; first shots over 8 degrees off fell from 10% to 5%; old skills kept. New tools:
    `walkready` (the input measured), `walkipsc` (an IPSC-style stage with solid walls, scored: walk24 34.0 s, hit
    factor 1.85), `walkvideo --weak` (a part's strength over time: walk22 falls at 48-24% of its strength; a leg or the
    trunk at 25% drops it in 1-2.5 s; the model has no input for strength). Open: the rifle's full low ready, the gun's
    roll (35 degrees), an aim at the edge of its range while turning (it turns right round).
6k. **A get-up model and a body with a person's hips and ankles** (stages 13 "get up" and 14 "new body"; runs
    `getup1`-`getup10`, `walk25`; snapshot `walker-m14a`). Getting up is a model of its own (OBS 293, no gun): dropped
    limp from 1.05-1.25 m in any orientation (a third part-fallen on the feet, one in ten standing), no fall ends the
    episode, rewarded for the head's and pelvis's height, an upright chest and standing still once up; a helping lift
    at the chest (0.7 of its weight) fades as it succeeds, and exploration noise has a floor (without both it stayed
    down 90% of the time). On the ball hip it stood through the splits with the hips at their torque cap, so the body
    changed: `MjBody.WALKER_HIP` has each hip as three hinges (forward 120, back 30, out 45, in 20, twist 35 degrees)
    and the ankle 20 degrees toes-up (walk24 stayed inside those hip ranges 99.9% of the time, but walked with the
    ankle past 20 degrees 70-82% of the time). Costs keep the hands in front once up, the hips off their stops and the
    chest's turn rate down. getup9: up from any lay in 1.9-2.2 s at full strength, 100%; 90% at 70% strength; 7% at
    50%, the lower back at its cap. From getup10 each part (trunk, each leg, each arm) has a strength of its own,
    50-100%, one drop in four a damaged limb at 25-50%, and five inputs the walker has and this model has no use for
    tell it each part's strength
    (getup10: 100% at full and at 70% strength, in 1.6-2.2 s and 2.5-3.4 s; 56% at 50%, in 5-6 s; a leg at 30%
    96%, an arm at 30% 100%, both legs at 50% 99%; the trunk at 30%, weaker than it was trained with, 70%). Stage 14 puts the walker on the same body through an adapter (each hip seen as the
    ball's rotation, the ball target turned into hinge angles), so walk24's weights load: walk25 keeps the crouch
    (0.55-0.62 m told 0.52), the speeds and the shooting, lowers the rifle the full 45 degrees, and comes up slower
    (1.0 s against 0.65). Tools: `walkgetup` (standing share and time by lay, torque use), `getupvideo` (drops in
    turn, the centre of mass and every motor's torque graphed), `walkhip` (the ball hip's range by motion);
    `WALK_BODY=compat` for tools built on other stages. Open: the rise is strained (trunk, hips and knees at their
    caps over half of it); the arms pass through the body. The handover (`walkhandover`: the walker takes the
    state once the get-up model has stood it up, stands 2 s, walks off at 0.8 m/s): handed over the moment it stands 5%
    fall, after 0.3 s standing 2%, after 1 s 0.2%; all that stay up walk off at 0.79-0.80 m/s.
6l. **A person's back, neck and shoulders; arms that touch; tiredness** (stages 15-17; runs `getup11`, `getup12`). The
    ball joints turned as far any way: the lower back and chest could arch 95 degrees back between them (a person's
    about 30-45) and the upper arm went anywhere, and getup10 rose from its back as a crab does, the arms 75 degrees
    behind the chest and the back arched 42. `STOPS` in walkgpu.py: a damped spring past a person's limits, in the
    motor code (the lower back 25 back, 45 forward, 25 to a side, 10 of twist; the chest 20, 40, 25, 35; the neck 60,
    50, 45; the upper arm 50 behind the chest, and from stage 17 45 across the middle and 80 of twist), so the balls,
    the inputs and the outputs stay and both models can be tuned on from where they are. The damping acts about the
    stop's own axis only and each stop's torque is capped: damped on every axis, the arm's twist (too light for it)
    threw the body. Stage 17 also has the forearms and hands touch the trunk, head, legs and each other, and a
    tiredness told (the expected-recoil input) under which the motors' work and held torque cost. getup12 (150 min
    from getup11): 100% at full strength in 1.6-2.0 s, 92% at 60%, 41% at 50% (getup10 on the old body: 56%); the back
    now 26 degrees back and the arm 53 behind in the rise from the back. `getupwork` costs a rise: about 1,200 J of
    motor work (910 J pushing; lifting the body needs about 590), each muscle group near 1 J per N m of its strength
    but the neck. Tiredness changed nothing (1,185 J and 1.6 s fresh, 1,177 J and 1.7 s tired): the rise has little
    energy left to save, so tired has to mean something else (less force, as a weak body's slower rise shows).
    Open: the walker on these stops (stage 16); tiredness; the route up is still the crab's, inside the limits.
6m. **A rise by the front** (stage 18; run `getup13`, 150 min from getup12). The pelvis off the floor while the chest's
    front points up or the hands are behind the hips costs (`FRONT`); tired, a hand at its own knee while part way up
    pays (`KNEE`). getup13: 100% at full strength in 1.6-2.0 s, the back 11 degrees back in the rise from the back (26
    before), the arm still 53 behind at some moment; 95% with the left leg at 30%. Worse when weak all over: 81% at 60%
    strength (92%), 7% at 50% (41%): the crab was the weak body's way up. Tiredness still changes little (1,126 J
    fresh, 1,033 J tired from the back, 1.6 s both).
    Stage 20 (`getup14`, 150 min from getup13): four drops in ten with a hurt limb, half of those limbs dead (no
    strength). An arm dead: 97% standing in 2.2-2.3 s (getup13: 78%); a leg dead: still none (up is on both feet at
    full height; on one leg it was not found); 100% whole, 72% at 60% strength (getup13: 81%), the left leg at 30%: 93%.
6n. **Picking up** (stage 19; run `walk26`, from walk25). A command of the walker's, on the body with the stops (the
    back's, the neck's, the shoulders', the arm's): an unarmed walker is told to stand and given a point and a hand
    (four inputs at the end of the observation: the point from the pelvis in the heading frame, the hand -1 left, 1
    right; 303 in all). The point: an item on the ground 6 times in 10, else up to 1.1 m above it, 0.25-0.6 m off,
    from 17 degrees across the body to 80 out to the hand's side. The palm within 6 cm for 0.2 s picks it up (the game
    takes the item into the hand); 4-6 s to do it. While asked, the stance's height, the upright chest, the level head
    and the trunk's and that arm's posture costs are off, the palm's distance costs, and picking up pays; the fall
    rule gives way (the head down to 0.4 m, the chest past level) while asked and 1.5 s after. `env.ask_pick` for
    tools. Not yet: the armed (the left hand is held to the gun), the arms touching the body.
    What it took (runs walk26 to walk26f, about 6 hours from walk25, each from the last): the palm's distance at 6 a
    metre and 20 for the item (at 2 and 6 it closed 14 cm and stopped); a cost on the pelvis leaving where it was asked
    by more than 15 cm (told only to stand, it walked to the item and bent until the hand hanging at its side was near,
    the arm never lifted); a crouch told with the item, from its height (none from 0.75 m up, the deepest on the
    ground), the stance's height kept but lower allowed, down to 0.25 m; the trunk free only as far as the item is low
    (free for all, it reached an item at 1 m by tilting the body at it, the upper arm 21 degrees from hanging); the
    other arm past 0.6 rad a cost (it swung as far as the one asked). walk26f, 1,024 unarmed walkers, `walkpick`:
    picked up 53% at 15-50 cm, 79% at 50-80, 58% at 80-110, in 1.5-2.0 s, the misses 7-8 cm off (6 needed); none on
    the ground (the palm 14 cm off: the pelvis no lower than 0.47 m, the chest tilted 46 degrees); 1 fall in 3,072;
    stood again after. The arm asked turns 34-47 degrees, the other 25-36, the chest still tilts 28 for a high item.
    Speeds as walk25 (0.75 of 0.8, 1.12 of 1.2 m/s with the pistol). Open: the ground; above 1.1 m (untrained: it
    does not raise the arm overhead); the last centimetres; the armed.
    walk27 (from walk26f): the low items come down from 22 cm as they are picked up (2 cm each time 4 in 10 of the
    last 2,000 are got); the places wider (46 degrees across the body to 80 out, to 0.65 m off with three in ten in
    the far 15 cm, up to 1.35 m, by the chest as near as 0.2 m): walk26f picked up 6 of 9 in a tour of ordinary
    places and 1 of 9 at the ends of its reach and by the chest.
    walk27, stopped at 370 of 540 min: picked up 0% under 15 cm, 55% at 15-50, 88% at 50-80, 96% at 80-110 cm (walk26f:
    0, 53, 79, 58), no falls in 3,072; the low items never came down from 20 cm (12-24% of them got, 40% wanted). By
    height and distance out: 82-87% at 30-40 cm, 20-26% at 20-30 cm, none under 20 cm, the same at 15-30, 30-45 and
    45-65 cm out; the palm is 16 cm above the item, the pelvis at 0.47 m (the deepest crouch told) and the head at
    0.95 m: it stops at the crouch it knows with the trunk upright. The whole sequence (demovideo, getup13 + walk27):
    the pistol picked up off the table by 63 of 64. But the tool had been putting the arms in the two-hand hold the
    instant it armed the walker (a snap in the clip); with the arms left where they were the walker held its left arm
    out, never brought the gun up and fired nothing: an armed walker had always begun in the hold.
    walk28 (from walk27): the shoulder kept within the arm's reach (0.6 m) of the item, 10 a metre past it while
    asked; and half of what the right hand picks up is a pistol in that hand from then on, the left hand fixed to it
    only once the walker has brought the palm within 5 cm of the pistol's support point (4 a metre of that gap, 5 when
    they meet).
    walk28, stopped at 50 min: the low items at 4 cm, 77% of them picked up; 77% of the pistols picked up brought to
    both hands (training's own counts).
    walk29 (from walk28, 13 min): the head turned to what the walker is about (LOOK): the item, else the aim's target,
    else the way it is told to move; 46 degrees off at the start.
    Shooting, walkshoot (armed from the start): walk27 against walk26f fired 1.53 against 4.29 shots a second standing
    with the rifle at 11.5 degrees (97% hits; 68% of the targets hit against 100%), 1.45 against 2.15 walking with the
    pistol, 3.99 against 2.80 standing with it; training's own totals the same (2.6 a second, 44%). The trigger was a
    mean held within 0.5 of its threshold with noise of 0.25: in training the noise fires (0.36 unasked shots a second;
    none in the tools, which have none). Others' agents make such a button a choice with its own probability (Unity's
    DodgeBall, OpenAI's hide and seek, hybrid PPO).
    walk30 (stage 21, from walk29): the trigger a choice: its output the logit of pulling, drawn in training, over 0 in
    the tools; the old output times 6.8 to start, as likely to pull as it was.
    The trigger in the tools (and in the game): drawn as training draws it (`env.trig_draw`), not pulled only when over
    a half. Decisions come at 60 Hz and the gun cycles every 6-8 of them, so a pull 30% likely each step fires nearly
    every cycle; the 50% rule had hidden a third of walk27's shots (rifle standing 1.53 shots/s by the rule, 3.70 drawn).
    walk31 (74 min, stopped): fewer requests to pick up (40% of the unarmed never asked, the next 5-12 s after one ends).
    It did not bring unarmed walking back: told 0.8 m/s, walk27 0.65, walk28 0.46, walk30 0.16, walk31 0.18. The armed,
    never asked, walked at 98% of the speed told. The cause found: the cost of leaving the place asked from (PICK_STAY)
    was measured from where the pelvis was the instant of asking, so a walker asked mid-stride paid for its stopping
    distance; the unarmed learned not to move.
    walk32 (stage 22, 90 min from walk31): the place to stay is where the walker comes to rest (`pick_wait`), and the
    jog stage (to 2.5 m/s, the cap raised as 80% of the speed told is held). Measured at the end: unarmed told 0.8 m/s
    0.46 (told 1.2: 0.50), so half back; armed 0.80 of 0.8 and 1.12-1.15 of 1.2. The jog cap never left 1.33 m/s (0.52
    of the speed told at the end): told 2.0 the armed make 1.0-1.25 and fall 4-5 times in 12 s, the unarmed 0.44.
    Pick-ups by height 74/95/91/93% (walk28 51/65/84/90), no falls. Shooting (drawn trigger) rifle standing within 5.7
    degrees 5.37 shots/s 82% hit, pistol 3.54 and 70%. The sequence (get up, walk, pick up from a table, shoot) 60 of
    64; hands together in 0.4 s; 23 shots in 5 s, 6 within 3 degrees. Not jogging, and the unarmed still slow: open.
    walk33 (90 min from walk32): the unarmed paid 7 a decision, what the armed get for holding a gun, on the guess that
    a pick-up's pistol was a prize they walked crouched and ready for; the head's bonus 0.4 to 1.5. Wrong: the unarmed
    told 0.8 m/s 0.50, and with nothing to gain the low pick-ups went (the ground 74% to 5%, 15-50 cm 95% to 49%). The
    head 37 degrees off (40). Taken out; not kept.
    The unarmed alone (probeA, 20 min from walk32: `--st armed=0 --picks 0`): told 0.8 m/s 0.74, told 1.2 0.83 (two
    falls in 12 s); sideways and backwards no better (0.35 of 0.5, 0.18 of 0.6). So forward walking is held back by
    what is trained beside it, not by its own reward. (They were slow before picking up too: walk25 0.66.)
    walk34 (stage 23, reaching nearby, 90 min from walk32; the low pick-ups left for a model of their own): the unarmed
    told 0.8 m/s 0.55, told 1.2 0.59. Points on the body: 7% reached over the run; at the end the unarmed 10-20% at the
    front and side of the pelvis (the palm to 8-15 cm), 1% behind it, the chest 9-16%; a pistol's holder none (the left
    hand leaves the gun, 22 cm, and gets no nearer the point than 25-70 cm). World points 50-80 cm 85%, 80-110 cm 93%.
    The sequence 64 of 64 (hands together in 0.8 s, 14 shots in 5 s, 3 within 3 degrees). The rifle as before (standing,
    within 5.7 degrees: 4.70 shots/s, 83%); the pistol worse, 2.28 and 55% (walk32 3.54 and 70%): its holders are now
    asked to let go of it. The jog cap still 1.33 m/s. Not kept in models/.
    walk35 (stage 23, 90 min from walk34): the palm's way to the point paid as covered (60 a metre) in place of its
    distance's cost each decision; the gun's terms held for a pistol's holder asked to reach; the body point's radius
    from 15 cm. The unarmed told 0.8 m/s 0.58, told 1.2 0.76 (walk34 0.55, 0.59); backwards 0.07 of 0.6. Points on the
    body, the unarmed: the palm within 15 cm of 60-88% round the pelvis and 40-53% at the chest's front and side, within
    6 cm of 1-14%. A pistol's holder: still none but 18% at the pelvis's front, the palm 23-71 cm off. The radius came
    down one step only, to 14 cm: the armed's misses keep the whole under a half. Worse with the pistol: the hands
    brought back together 50% (87%), the sequence 43 of 64 (20 did not bring the hands together), standing within 5.7
    degrees 53% hit (walk32 70%). The rifle fires more and hits less (5.97 shots/s, 66%). The jog cap 1.33 m/s, 0.62
    of the speed told. Not kept in models/.
    Experts and a student (2026-12-10; in place of one model taught everything: each run that added or rescored a
    skill cost another). Experts: armed moving and shooting (walk32); unarmed walking and jogging (stage 22 with
    `--st armed=0 --picks 0`); a general reach of the unarmed, standing (stage 24); cover, armed and standing (stage
    26); getting up stays a model of its own. A gun holder's reaches and reloads are to be tuned from the general
    reach later. The student (`walkdistill.py`, stage 25) copies the expert whose situation it is in, once every
    expert has met its bar, then is trained on scenarios run as a game would run an enemy. An expert that misses its
    bar is trained again after the others have had their round. From the papers read (soccer, SimDuoReal, Parkour in
    the Wild): copying alone loses about a tenth; reward training on the student with the copy kept, its weight by
    how the student does, gets it back and past the experts; the critic is to be trained first with the policy held;
    each expert is to be trained on from the states the others leave it in.
    unarmed1 (90 min from the 20 minute trial): told 0.8 m/s 0.76, told 1.2 1.03 with a fall every 23 s, told 1.5
    1.06; backwards 0.14 of 0.6; the jog cap still 1.33 m/s (0.70 of the speed told). Bar: 0.7 of 0.8, and no falls
    at 1.2: missed.
    reach1 (stage 24, 120 min from walk35, the way covered paid): points on the body within 6 cm 41-55% at the
    pelvis's front and side, 12% behind, 13-16% at the chest; in the world 50-80 cm 62%, 80-110 cm 80%, under 50 cm
    none. Missed. Stage 24 is scored as stages 19-22 were from here.
    cover1 (stage 26, 120 min from walk32): nothing learned (seen hidden 14%, out to shoot 27%, clear to shoot 51%,
    as at the start): never out at a corner, never down behind the low wall. The stage reworked (see COVER).
    unarmed2 (90 min more): as unarmed1 (told 0.8 m/s 0.75; told 1.2 1.04, a fall every 20 s; backwards 0.32 of 0.6).
    About 1.05 m/s is as fast as any walker here has gone without falling, armed or not, since walk26f: a limit of the
    body or of how the gait is set, not looked into yet.
    reach2 (stage 24, 120 min from walk32, the palm's distance a cost again): points on the body within 6 cm 68%
    (the pelvis 73-85% front and side, 37% behind; the chest 50-75%), within 10 cm 91-98%; in the world 50-110 cm
    90%, 15-50 cm 66%, the ground 21% (the low items came down to 4 cm in the run). Close; the ground short.
    cover2 (the reworked stage, 120 min from walk32): seen hidden 25% to 21%, out to shoot 40%, clear to shoot 65% to
    68% over the run: the nearer edge changed where it started, and training moved it little. At a corner, a shot
    asked and the lean told 0.77: the head 8 cm toward the open side and the pelvis 7 cm away from it, the edge at
    7 cm: the head past the edge half the time, clear to shoot 38% (open right 47%, open left 30%). The visibility
    test checked against known points: right. Why it does not come further out is not found; no third round before
    it is.
    cover2, looked into: the scoring was not why (a clear line paid 2.7 a decision more than a blocked one); the cover
    could not be used (see COVER): the corner's edge inside the body's width, the low wall under the crouched head.
    unarmed2's legs at 1.5 m/s: the hip's motor at its limit 19% of the time, the knee and ankle at a quarter of theirs.
    Stage 27 (running) written, its own expert.
    reach3 (120 min more from reach2): points on the body within 6 cm 93-100% round the pelvis (front, the hand's side,
    behind) and at the chest's front and side (not asked: the far side, behind the chest); in the world 50-110 cm
    95-98%, 15-50 cm 50%, the ground 4% (reach2 here 11-21%). The low items in training stayed at 20-30% from the
    30th minute of reach2 to the end of reach3. A miss on the ground: down in 1.3 s, the pelvis at 0.45 m, the palm
    held 7 cm off (5 cm above, 5-6 to the side) to the end. walk32, measured again beside it: the ground 75%, 15-50 cm
    95%, 50-110 cm 92-93%. The expert that only grabs learned the body's points and lost the ground walk32 had; why is
    not found (what differs: half its requests are points on the body, and it is asked again 2-5 s after each).
    reach3's ground, found (a second planner's reading, then measured): down by a ground item and not picking it up paid
    8.25 a decision, standing 6.1: the crouch's height is paid four times over and is told only while asked. Scoring
    for reach4 in walkgpu.py (the height once while asked; the palm's distance a cost at three widths; more requests
    at 15-40 cm).
    run1 (stage 27, 120 min from unarmed2), unarmed on the flat, 20 s each: told 0.8 m/s 0.79, 1.2 1.18, 1.5 1.44,
    2.0 1.80, 2.5 1.92, 3.0 1.92; no falls to 2.5, 6 in 96 walkers told 3.0. The running expert, about 1.9 m/s.
    cover3 (120 min from walk32, the cover made usable): the low wall learned (seen hidden 14%, a shot asked: clear to
    shoot 82%); a corner not (seen hidden 3%; a shot asked: clear 10%, 8 cm from where it stood). 2 falls in 2,048
    walkers x 20 s. For cover4 the way out is paid a centimetre at a time (COVER far).
    reach4 (120 min from reach3, the new scoring): the ground 100%, 15-50 cm 100%, 50-110 cm 99%, in 0.8 s (median),
    no falls in 3,072 requests; points on the body 96-100% (the pelvis's front, side and behind, the chest's front and
    side), the palm 3-4.6 cm off when it counts; no knee or other hand put down. The reach expert.
    cover4 (120 min from cover3, the way out paid by the centimetre): a shot asked, clear to shoot: a corner open
    right 19% to 50%, open left 1% to 32%, the low wall 82% to 84%; seen hidden 4-5% and 14%. But the muzzle is
    through the wall's plane a third of the time (32-40%, every kind, cover3 too), and what is past the plane counts
    as seen: clear with the muzzle on its own side 28% (open right), 11% (open left), 39% (the low wall; cover3 44%).
    It still moves 8-11 cm. A second planner's reading (the stage to be made again): no step is asked and standing
    still is told; the first centimetres out cost; out and back must be learned together; the gun's terms are paid
    blocked; the plane is see-through from its far side; the cover is put where the walker stands at every new aim.
    reach4 again: its arms go through the body (they collide with nothing): 8 cm summed with nothing asked (the
    elbows 3-4 cm into the trunk), 8 cm reaching the chest. A cost from reach5 (INSIDE).
    reach5 (60 min from reach4, the arms inside the body a cost): inside the body, summed: nothing asked 7.9 cm to
    0.1, reaching the chest 7.8 to 0.8, the pelvis 4.6 to 0.6, the world 2.2 to 0.6; picked up 100% at every height
    in 0.6-0.8 s, no falls; the body's points 1142 of 1173. The reach expert.
    Stage 28 (cover made again), before any training, walk32 on it: a shot asked, clear to shoot 89% (a corner open
    right), 84% (open left), 79% (the low wall); seen hidden 4-9%; but out at a corner two thirds of it is seen.
    reach5's posture: the chest 41 degrees forward with nothing asked (walk32 -4), 39 reaching at 0.9-1.1 m, 76 at the
    ground; a crouch told with every item under 0.75 m. For reach6: the trunk's term, no crouch from 0.6 m up.
    run1's gait (walkgait.py): no moment with both feet off the ground at any speed, 2.2 steps a second throughout,
    the chest 35-48 degrees forward. Stage 29 and stronger legs (hip 200, knee 220, ankle 200 N m, every stage).
    An audit of the six experts: three and getting up (the unarmed's gait 29; the armed 30: moving, shooting, cover;
    reaching 31, the armed among them, a rifle's hand off the forend too, the gun's magazine well and a door's
    handle asked). The fixes one stage had are every stage's. The student's stage 32 and trainer made again.
    cover5 (stage 28, 120 min from walk32, old legs; measured on the new, walkcover.py, 1 s after each change): a shot
    asked, clear to shoot 94% (a corner open right), 92% (open left), 96% (the low wall); seen hidden 5%, 5%, 14%;
    through the wall 0.3 cm; no falls in 768 x 20 s. Out at a corner 66-70% of it but the head is seen still: it
    steps to the place told and no less. The armed expert starts from it.
    A peek at a corner made a lean from behind the edge (the place out 10 cm short of it, the full lean, a third of
    the crouch): cover5 on it, untrained: 17-23% seen out (66-70%), clear 36-41%; the pelvis level (-1 degree), the
    chest rolled 21, the feet 35 cm apart (27 hidden); the crouch not followed (0.92 m told 0.78: the height's free
    band behind cover was 12 cm, now 4).
    reach6 (90 min from reach5, the new legs, the trunk's term, no crouch from 0.6 m up): the chest's pitch standing
    -9 degrees (41), 14 a few seconds after a reach; reaching at 0.9-1.1 m 16 (39), 0.6-0.75 m 37 standing at 0.89 m,
    the ground 63 (76); picked up 100% at every height in 0.5-0.8 s, no falls in 3,072; the arms inside the body 0.0 cm.
    run2 (stage 29, 120 min from unarmed2, the new legs): a run. Told 2.5 m/s it goes 2.51 with both feet off 10% of
    the time and never both down, 2.85 steps/s (the clock's 2.85), the chest 7 degrees forward (unarmed2 on the same
    legs: 1.92 m/s, no flight, the chest 21); told 3.0, 2.91 with 15% flight; told 2.0, 2.02, a walk still (2% both
    down); told 0.8, 0.71-0.78, both down 47% and leaning back 5-8 degrees; no falls. Not as good: backwards 0.16 of
    0.6 m/s (unarmed2 0.32), sideways 0.30 of 0.5 (0.36): 9 commands in 10 were runs.
    run3 (stage 29, 90 min from run2, 6 commands in 10 runs): the walk better, the run kept. Told 0.8 it goes 0.77-0.79,
    both down 29%, the pelvis 3 degrees back; 1.5, 1.53; 2.0, 2.04; 2.5, 2.53 with 13% flight; 3.0, 2.96 with 19%
    (4.6 steps/s of 0.65 m, the clock's 2.9: short quick steps); no falls. Sideways 0.40 of 0.5 (run2 0.30);
    backwards 0.19 of 0.6, still not learned (runs/run3_measure.txt).
    The new legs under the old checkpoints (runs/baseline_newlegs.txt): walk32 armed walks and shoots as before
    (rifle standing 94% within 11.5 degrees), cover5 on the lean peek clear 42/37% at corners, 96% at the low wall.
    armed1 (stage 30, 120 min from cover5): the lean peek learned: clear to shoot 90/93% at corners (right/left), 93%
    at the low wall; seen while hidden 3/3/7%; through the wall 0.1-0.2 cm; seen but the head when out 29-37% (stepping
    out was 66-70%); no falls. Shooting above walk32: rifle standing 97% within 11.5 degrees, first hit 0.27 s (0.43),
    walking at 0.8 93% (89). Failing: armed walking 0.50 of 0.8 m/s and 0.58-0.68 of 1.2 (walk32 0.80, 1.13): cover5,
    its start, had lost walking on the cover-only stage (0.13 of 0.8), and 120 min brought back part of it. armed2
    carries on from armed1 on the same stage.
    reach7 (stage 31, 120 min from reach6, which never held a gun): the unarmed's pick-ups kept (100% at every height,
    0.6-0.8 s, no falls). The armed's reaches not learned: 0% of chest pouch, belt pouch and door's handle with either
    gun, the pistol's magazine well 36% (it starts 6 cm off); the palm ends 35 cm from a chest pouch (40 when asked),
    20 from the rifle's magazine well (32), 24 from a door's handle (60; 1 in 10 within 9 cm); the aim 25 degrees off;
    no falls holding a gun (reach5 fell 1 in 10 with the rifle). It stands with the gun and has begun to move the hand:
    reach8 carries on from it after armed2.
    armed2 (120 min more): clear to shoot 94/88% at corners (right/left), 94% at the low wall; seen hidden 3/2/4%;
    rifle standing 96% within 11.5 degrees, first hit 0.26 s. The armed's slow walk was the tool's: walkspeed set the
    checkpoint's stage and so put 4 walkers in 10 at cover, their commands overwritten (now covshare 0 there). Without:
    rifle 0.80 of 0.8 m/s and 1.16 of 1.2, pistol 0.79 and 1.13, as walk32; falls at 1.2 m/s about twice walk32's
    (1.2-2.4 in the tool's count against 0.2-1.1). The unarmed in this armed-only stage: 0.65 of 0.8 (not its job).
    walkvideo --picks takes G (the gun's frame) beside P and C.
    armed2 by the round fired (walkshoot --recoil; 1.8 is 4 N s, a 5.56): 3.4 (7.5 N s, a 7.62x39) standing 5.7
    shots/s, 95% within 11.5 degrees (7.5/s, 96%); 5.2 (11.5 N s, a 7.62x51) 4.2/s, 94%; walking 3.4/s, 88%; no falls.
    reach8 (120 min more from reach7): the armed's reaches still not learned: chest and belt pouch 0%, a door's handle
    5-6%, the pistol's magazine well 55%; unarmed pick-ups 99-100%. Not the hand held: the constraint is off and the
    palm goes 15-19 cm from its place on the gun, then stays 42 cm from a chest pouch at -5.5 a decision; the point
    asked for is in its inputs; no other term grows as it nears. Its noise was 0.09 (no --init-std) and it holds the
    gun badly (the aim 25 degrees off, turning on the spot). reach9: stage 33 (31 with cover's inputs, none given) from
    armed2, --init-std 0.2.
    reach9 (stage 33, 120 min from armed2): the armed's reaches not learned from the armed expert either: chest and
    belt pouch 0%, the rifle's magazine well 0%, a door's handle 0-5%, the pistol's magazine well 93% in 0.2 s; the
    hand back on the gun 0-4%. Unarmed pick-ups relearned (the ground 98%, 15-50 cm 100%, 50-80 cm 90%, 80-110 cm
    94%), but the unarmed no longer walk (0.13 of 0.8 m/s) and the armed's shooting went (rifle standing 6%, the aim
    18 degrees off in training). Looked into: nothing is in the hand's way (the arm's range from the hold is 175
    degrees, no arm inside the body, an unarmed walker gets the same chest point half the time); the palm ends 17 cm
    from a chest pouch and 37 from a belt pouch (reach8: 42). An armed arm's action is a turn from the hold, an
    unarmed arm's from hanging, so nothing of the unarmed's reaching carries over. And the hand never comes back:
    off the gun after a request a walker is paid 11.1 a decision against 12.1 on it, and with the hand off it is
    asked nothing more, so an armed walker had one request an episode and held the gun one-handed for the rest of it
    (pistols brought back to both hands: 1 of 250). Stage 33 from here (regrab): asked again with the hand still
    off, the gun's terms at 0.4 and the gap's 15 cm width a cost until the hand is back. reach10: 120 min from reach9.
    reach10 (regrab): the hand back on the gun 3 s after 78-98% (reach9: 0-4%; in training 86% of 778,000), a door's
    handle 20-24%, the pistol's magazine well 76%; chest and belt pouch still 0-2%, the rifle's magazine well 0%, the
    palm no nearer (the nearest it gets, median: 21-30 cm). Unarmed pick-ups 98-100% (runs/reach10_measure.txt). So
    the hand's return was that, and the pouches are something else. Stage 33 from here (freearm): the left arm of a
    walker whose hand is off the gun takes its action as an unarmed arm does (0 hanging, not the hold), so the
    unarmed's reaching is the armed's too; the game is to do the same. reach11: 120 min from reach10. (No clip of
    reach10: the tools now build stage 33 with freearm, which it never trained with.)
    reach7-10 (and reach11's first 40 min, stopped) were asked for shots while reaching: no shot is asked for now
    with a reach, or until the hand is back on the gun (the env and walkvideo; walkreach never asked). The clips of
    reach8 and reach9 had their chest points behind the chest (walkvideo's --picks takes ahead as +).
    reach11 (freearm, no shot with a reach; 120 min from reach10): the rifle's magazine well 39% (0), a door's handle
    21-38%, the pistol's magazine well 70%, belt pouch 2-6%, chest pouch 0-1%; the hand back on the gun 96-99%;
    unarmed pick-ups 98-100%; in training the armed's aim 22 degrees off. reach12: 120 min from reach11.
    reach12: stopped at 108 of 120 min for the GPU (the checkpoint kept, not measured); in training the points on
    the body reached rose from 38% to about 52%, the armed and the unarmed together.
    A second reader (code and logs alone) found no term that makes a pouch a losing reach, and five things against
    the armed's pouches: 2 in 100 of their requests were on a chest pouch and under 1 on a belt pouch (the magazine
    well, one point, a fifth); 2-4 s for a point on the body against a door's handle's 4-6 and walkreach's 4
    (reach11's chest reaches took 3.2 s); freearm changed how the left arm is told but not how its shoulder is
    seen; the 6 cm radius from the first step (reach_r comes down on the unarmed's results); and half the chest
    pouch asked for is across the middle from the left hand, which the body may not reach (unarmed: half the
    time). Stage 33 from here (pouch): the pouches asked for themselves, 4-6 s, the shoulder seen as told, the
    armed's own radius from 15 cm (reach_ra), the armed's reaches counted apart in the log. Stage 32 has regrab
    and freearm too (without them the reach expert's left arm would be read wrongly by the student). Not smoke
    tested (no GPU). Next: walkreach --unarmed on reach8 (the chest pouch by side: what the body can do), then
    reach13: runs/chain21.sh, from reach12, the armed alone (--st armed=1.0), --init-std 0.2, 120 min; the unarmed's
    reaches then stay reach8's, a fourth expert for the student (walkdistill's NAMES and own, not yet done).
    Also for the student: a reach at cover stands the walker up (the reach expert has seen no cover); its trigger
    (0.4 unasked shots a second) would be copied.
    Tested (a minute of 256 walkers runs; nothing trained): unarmed, reach8 gets the chest pouch 96-98% on either
    side of the middle in 0.6 s and the belt pouch 100% in 0.5 s (runs/reach8_unarmed_pouch.txt): the body can, no
    ceiling. reach12 under the new code (its shoulder now seen unrolled, which it never trained with, so the hand's
    return reads low): rifle chest pouch 33%, a door's handle 39-51%, pistol belt pouch 28%, magazine well 3/36%.
    run3's run, seen by the user: a lean caught by quick steps, not a run with air time. Told 3.0 it takes 4.6
    steps/s of 0.65 m against the clock's 2.9, 19% flight; stage 29 only costs both feet down, and nothing pays
    for time in the air, the clock's rate or the step's length. For the next gait round.
    Stage 29 from here: a runner's foot down sooner than 0.85 of the clock's stride since it last came down costs
    (STEP_FAST, at the touch); the share of the last second in the air pays (FLY) up to the clock's, which is now
    24% at 2.2 m/s and 30% at 3.0 (16% and 21%). A minute of 256 walkers runs. run4: runs/chain22.sh, 90 min from
    run3, not started. The armed run nowhere on this clock: stage 30's jog to 2.5 m/s (the gun lowered, the walk's
    clock) is theirs, not measured since armed2; the gait expert has no armed walkers.
    armed2's jog, the gun carried lowered (walkgait --arm, runs/armed2_jog.txt): told 2.5 m/s the rifle goes 2.49 and
    the pistol 2.44, in the air 1-2% (a fast walk), the chest 12-15 degrees forward, no falls. The gait expert takes
    the armed's run: run4 has 3 walkers in 10 armed (--st armed=0.3,carry=1: the gun lowered, never a shot asked
    for), on the gait's clock; the student is to give an armed walker told over a jog to the gait expert.
    run4 (90 min, runs/run4_measure.txt): the steps are the clock's now and long: told 3.0 m/s it goes 2.95 at 3.35
    steps/s (the clock 2.92; run3 4.6) of 0.88 m (0.65); 2.5 goes 2.54 at the clock's 2.85. In the air 10% at 2.5 and
    16% at 3.0, against the 24-30% asked: no more than run3's 13% and 19%, so the run is long fast strides with little
    flight still, and not passed. Walking as before (0.8 goes 0.78, 1.5 goes 1.55), no falls. The gun carried: the
    rifle 2.5 goes 2.52 (11% in the air), 3.0 goes 2.91 (17%); the pistol 2.50 (6%) and 2.91 (14%); one fall of 48 at
    3.0 each; the chest 12-22 degrees forward. In the clip (walkvideo --carried 1) the armed runners turn from their
    line, 79 and 99 degrees in 10 s (the unarmed 15-21): nothing holds their heading, to be looked at.
    Holster (a key, --st holster=1, with stage 33; reach14 queued behind reach13, runs/chain24.sh): see HOL_ANG in
    walkgpu.py. A minute and a half of 256 walkers runs (holstered 0 of 23, untrained). walkreach has a holster row.
    reach13 (120 min from reach12, the pouches asked for themselves, runs/reach13_measure.txt), within 6 cm in 4 s,
    standing: the rifle's chest pouch 94%, belt pouch 100%, magazine well 80%, a door's handle 98%; the pistol's 82%,
    100%, 84%, 92%; in 0.5-1.1 s; the hand back on the gun 98-100%; the aim 3-7 degrees off meanwhile; no falls. The
    chest pouch 93% on the hand's side, 81% across the middle. (reach12: 33, 2, 3, 39 and 0, 28, 36, 51.) Short of
    the 97% asked at the chest pouch across the middle and the magazine wells. In the clip a pouch and then the well
    every 5 s: all reached. The holster, untrained: 0%, the muzzle 47 degrees off down. reach14 runs from it.
    reach14 (120 min from reach13, --st holster=1, runs/reach14_measure.txt): the rifle's chest pouch 100%, belt
    pouch 100%, magazine well 100%, a door's handle 94%; the pistol's 96%, 97%, 100%, 97%; in 0.6-0.9 s; the hand
    back 98-100%; the aim 2-3 degrees off; the chest pouch across the middle 96%; no falls. The reload's reaches
    pass (the rifle's handle 3 short). The holster: 55% in 5 s (1.5 s the median), the muzzle 29 degrees off down at
    the end on average, both hands back on the gun after 98%. In the clip (R:P:0.24:-0.05:0 and R:P:0.25:-0.16:0,
    every 5 s) all four asked are holstered in each panel. Not passed: another round.
    Weak parts: only the get-up model trains with them and is told them (its five inputs); the gait, armed and reach
    experts have the whole body's gain +-20% and torque +-15%, are told nothing, and never met one weak limb.
    getup14 told a strength behind the one it has (runs/getup14_lag.txt, 1024 drops a row, no lift; told whole for
    the first seconds it moves, or throughout): a left leg at 30%: told so 99% stand; told whole for 2 s 88%, for 5 s
    82%, throughout 43%. Both legs at 50% (96-98%), the right arm at 30% (98-100%), the trunk at 40% (71-76%): the
    same told or not. Every joint at 50%: told so 29% stand, told whole throughout 59%: told how weak it is it does
    worse. Whole, told a leg at 30% or all at 50%: 98-100% stand, 0.3 s later. So what it is told matters for one
    badly hurt leg, where a 2 s lag costs 11 in 100, and misleads it when all of it is weak.
    run5 (90 min from run4, FLY 3, runs/run5_measure.txt): in the air 12% at 2.0, 21% at 2.5, 27% at 3.0 (run4 2, 10,
    16; asked 26% and 30%); 2.5 goes 2.57 at the clock's steps, 3.0 goes 3.04 at 3.42 a second (the clock 2.92) of
    0.89 m; walking as before, no falls. The gun carried: 13-15% at 2.5, 22% at 3.0, 2.50-2.54 and 2.89-2.93 m/s,
    one fall of 48 (the rifle at 3.0); the pistol's steps quick (3.66 a second). In the clip the armed turn 51-52
    degrees from their line in 10 s (run4 79-99), the unarmed 25-41. A run now, a little under the air time asked.
    Snapshots (gym/models, tags expert-gait-run5, expert-armed-armed2, expert-reach-reach14): run5, armed2, reach14,
    reach8. Hurt (stages 34-36, HURT_V in walkgpu.py): the three experts hit once an episode in 3 of 10 walkers, one
    part to 30-80%, told of it 0-0.5 s late in five inputs after cover's (313 inputs). A minute of 256 walkers runs
    in each. runs/chain27.sh: run6 (90 min from run5), armed3 (120 from armed2), reach16 (120 from reach15).
    reach15 (120 min from reach14 in three sittings, the same settings, runs/reach15_measure.txt): the holster 98%
    in 0.7 s (reach14 55% in 1.5 s), the muzzle 29 degrees off down still; the rifle's chest and belt 100%, well 95%
    (100), handle 98% (94); the pistol's chest 100%, belt 95%, well 92% (100), handle 99%; the hand back 98-100%, no
    falls. Holstered start, draw, reload from the belt, back to the holster (walkvideo --holstered 1, reach8 moving
    the unarmed): 8 of 8, belt and thigh holsters. Snapshot: models/reach15.pt, tag expert-reach-reach15.
    run6 (stage 34, 90 min from run5, runs/run6_measure.txt, run6_hurt.txt): whole, as run5: 0.8 goes 0.79, 1.5
    1.52, 2.0 2.00 (12% in the air), 2.5 2.47 (21%), 3.0 2.92 (27%; run5 3.04), no falls; the rifle carried 2.50
    (14%) and 2.89 (22%), the pistol 2.52 (17%) and 2.92 (24%), no falls (run5 one). A part weakened at 5 s of a
    walk and told at once, 48 walkers a row, 10 s after: a leg at 40% told 1.2 m/s: none fall (run5 13); a leg at
    30%: none (run5 47); a leg at 70% or the trunk at 50% at 2.5: none in either, run6 a little slower (2.39 and
    2.36; run5 2.51, 2.44). Snapshot: models/run6.pt, tag expert-gait-run6.
    armed3 (stage 35, 120 min from armed2, runs/armed3_measure.txt, armed3_hurt.txt; the tools' normaliser fills
    a model's inputs its stage lacks with zeros): whole: clear to shoot 93/93% at corners, 93% at the low wall, seen
    hidden 2/3/4% (armed2 94/88/94, 3/2/4); standing shots hit more (the rifle within 2.9 degrees 69%, armed2 45%).
    walkspeed: told 0.8 it goes 0.79-0.84 (armed2 0.38-0.54), back 0.48 of 0.6 (0.24), but told 1.2 it goes 0.95-1.05
    and falls 2.0-4.0 times a walker in 12 s (armed2 0.44-0.55 m/s, 0.4-1.1 falls): the top of its range, not passed.
    A part weak and told, a shot asked, 12 s: a leg at 30%, falls a walker 0-0.08 (armed2 0.5-1.3); the trunk at 50%
    the rifle hits 33-37% (armed2 8-13%). Snapshot: models/armed3.pt, tag expert-armed-armed3; armed2 kept.
    reach16 (stage 36, 120 min from reach15, runs/reach16_measure.txt, reach16_hurt.txt; walkreach --weak part:K):
    whole, the magazine well is lost: the rifle's 56% (reach15 95%), the pistol's 69% (92%), the aim 9-11 degrees
    off meanwhile; the rest 90-100%, the holster 96%. Not passed, not snapshotted: reach15 stays the reach expert.
    A part weak: with the off arm at 30% reach16 has the hand back on the gun 94-100% (reach15, never told, 35-76%)
    and reaches the chest pouch 91-92% (64-74%), the well about half; the gun arm at 30% the rifle's hand is back
    21-50% (reach15 0-2%), the pistol's 82-99%; a leg at 40%: no falls (reach15 1-16 of 96 a row); the trunk at 50%:
    hand back 91-99% (58-88%). To be retrained after the others' round: the well's share of requests, or a tighter
    radius on it, is what to look at.
    Any rifle (stages 37-39, GUNS and KV47 in walkgpu.py): the rear hand was never learned or told: the gun is a part
    of the right hand. The support hand is joined to a site of the gun; the stock's place on the chest and the eye on
    the sights were learned for one rifle (the butt 15 cm behind the origin, the support 39 cm ahead). Now each
    walker's rifle is its own, drawn each episode (butt 13-30 cm, support 25-42 cm, the magazine well 5-25 cm ahead
    and 8-20 below), the butt and the support told in two inputs (315), the support site each world's own
    (site_pos): a walker given the game's KV-47 (butt 25, support 31) has its palm joined 30.9 cm ahead, the old
    rifle's 38.9. A minute of 256 walkers runs in each stage. runs/chain29.sh: armed4 (stage 38, 120 min from
    armed3), reach17 (stage 39, 120 from reach15, --st well=0.35: the well's share of the armed's requests, 0.22
    before), run7 (stage 37, 60 from run6). walkvideo --reload (the reload as points asked in turn, the magazines
    drawn) and the rifle drawn whole.
    The general gun (the same stages, GUNS in walkgpu.py; seven inputs, 320): the firing hand's place on the gun (the
    gun's body moved in the hand, each world's own body_pos), the support point's height, a pistol's support point,
    the sight's height and the mass told too, for rifles and pistols alike. Set on 16 walkers of each (the hand 6 cm
    further forward and 2 lower, the KV-47's butt and support, a pistol's support 8 cm ahead): the firing palm
    moves by that in the gun's frame, the support palms join at the points given, the inputs read as set; a minute
    of 256 walkers runs in each stage (reach15 falls more at first on stage 39). chain29's reach17 and run7 were
    taken off before they began; armed4 (the rifle's butt and support alone) runs on. runs/chain30.sh after it:
    armed5 (stage 38, 150 min from armed4), reach17 (stage 39, 150 from reach15, well=0.35), run7 (stage 37, 60
    from run6).
7. `js/heightscan.js` and the shared JSON spec; a parity test on terrain tiles; a box-built test level in the game.
8. The rest of stage 5 (gear loads, strength tiers); teacher→student distillation; wasm fine-tuning; shipped in the browser and timed per suspect.

## References

- Yu, Turk & Liu (2018), *Learning Symmetric and Low-Energy Locomotion*. Mirror loss, energy, assist curriculum; no mocap.
- Siekmann, Godse, Fern & Hurst (2021), *Sim-to-Real Learning of All Common Bipedal Gaits via Periodic Reward Composition*.
- Jiang, Van Wouwe, De Groote & Liu (2019), *Synthesis of Biologically Realistic Human Motion Using Joint Torque Actuation*.
- Geijtenbeek, van de Panne & van der Stappen (2013), *Flexible Muscle-Based Locomotion for Bipedal Creatures*.
- Collins, Adamczyk & Kuo (2009), *Dynamic arm swinging in human walking*.
- Rudin et al. (2022), *Learning to Walk in Minutes Using Massively Parallel Deep RL*. GPU-scale PPO settings and the
  terrain-tile curriculum.
- Miki et al. (2022), *Learning robust perceptive locomotion for quadrupedal robots in the wild*. A height-scan
  encoder with a teacher-student setup and scan noise.

armed5 (stage 38, the general gun, 150 min from armed4), measured 2026-12-13 (runs/armed5_measure.txt): not passed, by the left corner alone.
Cover, clear to shoot, KV-47 / each walker its own gun: corner open right 93 / 94%, open left 88 / 87% (the mark 90), low wall 95 / 92%; seen hidden 3-4%; no falls.
Told 0.8: rifle 0.78-0.79, pistol 0.80, falls 0-0.12 a walker in 12 s. Told 1.2: 1.13-1.16, falls 0.44-0.81 (armed3 2.0-4.0). Standing, shot asked, hits: KV-47 86%, own guns 75%, pistol 54%.
Not snapshotted; to be trained again after reach17 and run7 (the tools: GUN=kv47 / GUN=vary, bodygym/gunset.py).

reach17 (stage 39, the general gun, well=0.35, 150 min from reach15), measured 2026-12-13 (runs/reach17_measure.txt): not passed, by the door's handle.
KV-47 / each walker its own gun, reached within 6 cm: rifle chest 100 / 99%, belt 98 / 93%, magazine well 100 / 94% (reach16 56%), door's handle 83 / 85% (reach15 98%);
pistol chest 100 / 99%, belt 94 / 97%, well 100 / 96%, handle 92 / 90%, holster 97%. Hand back on the gun 99-100%; no falls.
Not snapshotted; reach15 stays the reach expert for the old gun. Next round: the handle asked more often again.

run7 (stage 37, the general gun, 60 min from run6), measured 2026-12-13 (runs/run7_measure.txt): passes; snapshot runs/run7_guns, models/run7.pt, tag expert-gait-run7.
Unarmed: 0.8 -> 0.79, 1.5 -> 1.55, 2.0 -> 2.01 (18% in the air), 2.5 -> 2.55 (27%), 3.0 -> 3.02 (31%), no falls.
KV-47 carried: 2.56 (21%), 2.95 (25%); each its own rifle 2.55, 2.93; pistol 2.51, 2.87; no falls of 48 in 10 s.
chain31: armed6 (from armed5, 120 min), reach18 (from reach17, well=0.25, 120 min): the two that missed, trained again.

armed6 (stage 38, the general gun, 120 min from armed5), measured 2026-12-13 (runs/armed6_measure.txt): passes cover, kept as the armed expert
(models/armed6.pt, tag expert-armed-armed6). Clear to shoot, KV-47 / varied guns: open right 95 / 95%, open left 93 / 92% (armed5 88 / 87),
low wall 95 / 93%; seen of it while hidden 3-4%; no falls in 512 x 20 s. Speed: told 0.8 walks 0.80 with rifle and pistol, falls 0-0.02 a walker
in 12 s; told 1.2 walks 1.15-1.18, falls 0.12-0.71 (still open). Standing shot hits: KV-47 91%, varied rifles 85%, pistol 76-79% (armed5 86 / 75 / 54).
reach18 running behind it.

reach18 (stage 39, the general gun, well=0.25, 120 min from reach17), measured 2026-12-13 (runs/reach18_measure.txt): kept as the reach expert
(models/reach18.pt, tag expert-reach-reach18). Within 6 cm, KV-47 / varied guns: rifle chest 100 / 99, belt 100 / 97, well 100 / 100, door's handle
99 / 99 (reach17 83 / 85); pistol chest 99 / 99, belt 94 / 96, well 94 / 94, handle 99 / 99, holster 93 / 93 (reach15 98: the one row down). Hand
back on the gun 100%; no falls. KV-47 reload: all 10 points reached between 1.2 s and 3.3 s, no fall. With run7 and armed6 the general gun's three
experts are all kept; the student is next.

reach19 (chain32, 2026-12-14; stage 39 from reach18, 150 min, well=0.25, wide=0.4, rmin=0.04): the off hand anywhere. A reload's points counted at 8 cm
(walkvideo --reach-r; the clips before had counted the armed's at 15 cm, reach_ra's start) took 3.3 s, and at 6 cm stalled 10 cm off the point over
the rifle on the way to the far side's handle: never asked. wide: that share of the armed's requests drawn in a box about the gun (its own frame)
or before the chest; rmin: the armed's radius comes in to 4 cm, not 6. walkreach has the two as rows (REACH_R sets its radius). reach18 before:
about the gun 77% rifle, 50% pistol; before the chest 83%, 76% (KV-47, 6 cm).

The magazines as bodies (2026-12-14, WalkGpuEnv mags=True, for tools; no walker trained with them): two free boxes of 0.45 kg that touch the floor alone,
held by equalities switched per world (mag_weld, mag_pin; eq_data is each world's own): welded in the left hand as gripped, pinned to the palm, pinned at
two points across the gun's front lip (the hinge), welded in the gun (the latch), welded on the chest (the pouch). walkvideo --mag-phys runs a reload with
them: the old one unlatched and pinned to the palm at the first point, let go past 24 degrees out or at the second point; the new one welded in the hand at
the pouch, the curve's end moved by what its top lacks of the lip, caught on the lip within --mag-catch (6 cm), latched within 4 degrees of home. The
rock-out point has to lie on the hinge's arc (G:0:-0.087:0.268: the first point turned 28 degrees about the lip), or the pinned hand cannot get there.
reach18, 8 cm: let go at 18 degrees, caught from 5.3 cm 23 degrees off, latched at 2.98 s, all seven points reached, no fall. No stop past home yet (it
latched 4 degrees past), the hand passes through the gun, the bolt is still drawn.

walkvideo --patrol DIST:SPEED:SIDE (2026-12-14): one clip of the three experts in turn, the KV-47 and the magazines as bodies. run7 runs to a corner (the
speed told down to 0.4 m/s over the last 2 m), armed6 stands behind it 1.5 s, peeks and shoots 30 rounds (4.2-4.5 s) and goes back, reach18 reloads.
Learned: the reach expert must be told of no cover (told of the corner its hold went soft: the muzzle 30 degrees down as the hand pulled the magazine);
the rocking points must be the palm's own arc about the lip (where it is pinned, turned 34 degrees out; home and half as far again), held until the
magazine is let go or latched; the carried magazine's point adds up what its top still lacks of the lip (the hand stops 6-9 cm short of a point told);
a latch from far out is a blow (NaN from 74 degrees): past 4 degrees at the end it is set home and said so. The dropped magazine off the floor: not
with reach18. The left hand of a rifle's holder, a point 25-45 cm ahead: 0.8 m up 96% picked up, 0.6 m 67%, 0.45 m 29%, 0.3 m and under none (nearest
15-33 cm), 6-7 of 48 fell at 0.15 m and under.
Stage 40 (reachturn: the hand's turn asked, 4 inputs) and the key back (the lean back's cost) are written and smoke-tested, not trained: reach18 driving
stage 40, 418 of 520 turns made at the first tolerance (0.6 rad).

reach19 measured 2026-12-14 (runs/reach19_measure.txt): passes, kept as the reach expert (models/reach19.pt, tag expert-reach-reach19). Within 6 cm,
KV-47 / varied guns: every old row 98-100% (the holster 100 / 100, reach18 93), about the gun 98 / 98 rifle and 97 / 96 pistol (reach18 77, 50), before
the chest 100 / 100 and 96 / 97 (83, 76); hand back 99-100%, no falls. Within 4 cm, KV-47: rifle 92-100%, pistol 85-100% (reach18 at 4 cm: 32-97%).

The head while a rifle is carried (2026-12-14): run7's looks 4-6 degrees up walking and 1 up running, over a chest 10-18 degrees down (the unarmed's
7-10 down). The cause: the armed's head is paid to face the aim, and a gun carried is told none (the env still draws one, 35 degrees up or down). The key
lookpath: the armed that are not ready (carried, the low ready, over 1.8 m/s) are paid as the unarmed, the head to the way told; standing, straight ahead.
chain33: run8 (stage 37, 60 min from run7, lookpath=1), then reach20 (stage 40, the hand's turn asked in half the armed left hand's reaches on a body,
150 min from reach19, its keys). The lean back's cost (back) is not in either.

A corner peeked from a crouch (2026-12-14): the stage tells 0 hidden and 0.24-0.40 out; armed6 told a crouch at a corner all the while (512 x 12 s,
KV-47): 0.6: seen hidden 3%, clear to shoot 93%, the pelvis 0.72 / 0.82 m; 1.0: 4%, 87%, 0.60 / 0.64 m; as trained 3%, 98%, 0.93 / 0.92; no falls.
walkvideo --patrol DIST:SPEED:SIDE:CROUCH holds that crouch behind the corner and out: at 1.0 its 30 shots take 7.1 s (4.2 standing). Next armed
round: a share of the corners told a deep crouch, to bring clear to shoot over 90%.

run8 measured 2026-12-14 (runs/run8_measure.txt): the head not mended, not kept (run7 stays the gait expert). A rifle carried, the head's pitch forward:
0.8 and 1.2 m/s -6 degrees (run7 -3, -5), 2.5 m/s -2 (-1), 3.0 m/s 0 (-2); the chest 16-18 forward at a walk (the same), 5 at a run (run7 11); speeds
0.79 / 1.20 / 2.50 / 2.89, air 20-24%, no falls; unarmed 3.0 told 2.86 (run7 3.02). The look bonus is near flat within 10 degrees of its target. For the
next gait round: looksharp (a cost per radian off, the armed not aimed) and lookdown (the target that far under the way told). For the next armed
round: cornerlow (a share of the covers, a corner peeked from a crouch of 0.5-1.0).
Guns, measured in clips with the current experts: the KV-47 at a 7.62x39's 7.5 N s (the model's rifle is 4.0): 30 shots crouched at a corner in 9.5 s
(6.1 at 4.0), no fall. GUN=gm6 (the game's GM6 Lynx: 11.5 kg, a bullpup, the magazine behind the grip; 36 N s a guess, a braked .50): armed6 stands and
shoots it, the muzzle thrown 10-15 degrees and the gun sagging 30; reach19 reloads it left-handed at 5 kg (7 points, 3.3 s) and not at 11.5 kg (the
right arm alone does not hold it). Asked for: its reload with the right hand, the left holding the gun: the rifle is a part of the right hand; a gun
of its own held by switched grips and a right hand's reach while armed are to be built and trained.

reach20 (stage 40 reachturn from reach19, 150 min, 824M steps, 92k steps/s, exit 0; runs/reach20_measure.txt): NOT kept, reach19 stays
the reach expert. walkreach --turn (new: the left hand's reaches on the body or about the gun have a turn of 15-45 degrees asked once
on the point, as the stage trains; TURN_TOL sets the tolerance, 0.26 rad by default): the point and the turn within 15 degrees 36-61%
(KV-47 and vary alike), within 23 degrees 54-80%; on the point before the turn 78-100%. The plain reaches fell back: within 6 cm about
the gun 94% rifle, 82% pistol (reach19 98, 97), the rest 96-100%; within 4 cm 48-100% (reach19 85-100): the rifle's magazine well 83%,
about the gun 71% rifle, 48% pistol. Hand back 98-100%, no falls. The patrol's reload at 6 cm still goes through (all 7 points, 3.6 s).
The turn's tolerance the training ended at is not logged (to add to the log line before the next try).
Next try (after the other experts' round): from reach19 again, a smaller share of turns or a smaller turn first (15-25 degrees), the
4 cm reaches kept in the mix by weight, longer.

chain34 (2026-12-14, one at a time): run9, then armed7.
run9 (stage 37 from run7, lookpath=1, looksharp=1.0, lookdown=0.1, 60 min, 351M steps; runs/run9_measure.txt): the head mended, kept as the gait
expert (models/run9.pt, tag expert-gait-run9, runs/run9_head). A rifle carried, the head's pitch forward: 3 deg at 0.8 and 1.2 m/s, 6 at 2.5 and 3.0
(run7 -3, -5, -2, -1: up), KV-47 and varied alike. Goes 0.79 / 1.20 / 2.54 / 2.93 told 0.8 / 1.2 / 2.5 / 3.0, both feet off 18-23% at a run, no
falls in 48 x 10 s a row (run7 1 at 3.0). The chest leans further at a walk (20 deg, run7 15-16) and the walk's steps are quicker (2.0-2.1 a
second, run7 1.9). Unarmed 0.82 / 1.55 / 2.02 / 2.56 / 3.02, the head 3-8 deg forward, no falls.
armed7 (stage 38 from armed6, cornerlow=0.4, 120 min, 738M steps; runs/armed7_measure.txt): NOT kept, armed6 stays the armed expert. walkcover
(CROUCH=x: every corner peeked from that crouch; the pelvis's height printed): a corner from the deepest crouch clear to shoot 89 / 90% right / left
(armed6 84 / 71 by the same tool), at 0.6 93 / 90%; standing corners 93 / 94% (armed6 95 / 93), low wall 96%, seen hidden 2-5%, no falls. But the
rest fell back: told 0.8 m/s with no shot asked 0.3-0.5 falls a walker in 12 s (armed6 0-0.02), told 1.2 goes 1.0-1.1 with 1.0-2.8 falls (armed6
1.15-1.18, 0.1-0.7); the pistol's standing hits 55-57% (armed6 76-79), the rifle's 83-88% (85-91). The patrol's crouched peek: 18 shots in the 10 s
it has (armed6 30 in 7.1 s). Next try: from armed6, a smaller share of low corners (0.2), and the shooting's and walking's shares held.

chain35 / chain36 (2026-12-14/15): armed8 (stopped at 19.5 min on the user's word, gone on from its checkpoint as armed8b, 100 min), then reach21.
armed8b (stage 38 from armed6, cornerlow=0.2; runs/armed8_measure.txt): kept as the armed expert (models/armed8.pt, tag expert-armed-armed8,
runs/armed8_crouch). Clear to shoot at a corner from the deepest crouch 92 / 92% right / left (armed6 84 / 71), at 0.6 93 / 93, standing 92-95,
low wall 91-92 (armed6 95); seen hidden 3-6%; no falls. Told 0.8 m/s falls 0-0.04 a walker in 12 s, told 1.2 goes 1.19-1.21 with 0.02-0.21
(armed6 0.12-0.71). Standing hits: rifle 92 / 88% KV-47 / varied, pistol 74 / 73 (armed6 91 / 85, 76-79).
reach21 (stage 40 from reach19, turn=0.25, 150 min; runs/reach21_measure.txt): NOT kept. The point and the turn within 15 degrees 28-69%, within
23 degrees 53-86% (reach20 36-61, 54-80: no better); within 4 cm 66-100% (reach19 85-100). A smaller share of turns did not mend it: the turn's
reward or its tolerance's schedule next, not the share.

The head in the air in the patrol's clips (2026-12-15): not the gait. Two faults of walkvideo --patrol, both mended: (1) the run to the corner
told the gait expert ready with an aim (the line for the gun up, before the patrol's block): it ran with the rifle up, leaning back; now not ready,
as it trained. (2) the stage's reset wounds 3 walkers in 10, and the clip's one had drawn a trunk at about half strength: it sagged back running
and standing, the head 30-45 degrees up, in every patrol clip so far; now nobody is hurt in a patrol. With both: the head 0-8 degrees down in
the run, 4-5 up standing with the rifle lowered (walkgait's numbers for run9 were right all along: 3-6 down). walkvideo prints the chest's and
head's pitch by phase for a patrol (HC=1: every half second).

student1 (chain37, 2026-12-15; walkdistill in stage 41, 120 min, 12,288 walkers, about 110k steps/s): the first student, copying alone, no reward.
Stage 41 is stage 32 made again on stage 39 (the general gun, the hurt): 6 in 10 armed, all told to walk and run to 3 m/s, cover for 3 runs in 10 of
the armed (2 covers in 10 from a crouch), reach19's requests, the unarmed asked as reach8 was. Four experts: gait run9 (the unarmed; the armed told
over 1.8 m/s, the gun carried, on the gait's clock: gaitfast, _walkclock), armed armed8b, reach reach19 (asked with a gun held), unarmed reach
reach8 (303 inputs: the first of the stage's). The student starts as armed8b, its normaliser kept. Cover's five inputs are zeros for the gait and
reach experts (neither has had a cover); no trigger pull is copied with no shot asked. No turn of the hand (not learned). Not in the stage: a pistol
picked up or drawn from a holstered start, getting up (getup14 stays apart). Smoke (512 walkers, 2.5 min) ran. To measure when done: each expert's
own tools on the student (walkgait, walkcover, walkspeed, walkshoot, walkreach, the patrol clip with one checkpoint for all three), against the
experts' numbers; then reward training on scenarios with the copy kept.

student1 done (120 min, 761M steps, exit 0). In training at the end, off its expert (legs): gait 0.0068, armed 0.0100, reach 0.081, unarmed 0.011;
falls a second among each expert's walkers 0.009, 0.003, 0.005, 0.019; most of it learned in the first 20 min. Measured: runs/student1_measure.txt.

The student's scenarios (2026-12-15; planned by a second reader of the code, built the same day): stage 42 and walktune.py.
Stage 42 = stage 41 with half the walkers on the flat tiles and 8 in 10 of those scripted (_scenario, after _picks in step): each walker's own
machine of phases in place of the command, aim, shot and request timers (parked, not edited): patrol, run (2-3 m/s to a point, the armed's 6 in 10
to a cover put there and shown only on arrival), hide, peek, open (a threat within 60 degrees, standing or moving, shots on and off), reach (a
reload's well, pouch, well one after another, or one request as _picks draws), stand; the next by a table (_SC) of the phase, armed or not, at a
cover or not. The scripted keep to a box of their tile (no crossing; 6 m to the side ends it). _cover_tell runs again after the hook, so a reach
behind a low wall keeps the crouch told. sit: the clock's term in the armed's walk form for those on the walk's clock. Stages 0-41 as they were
(every change behind scen, flat or sit; the aims' second trigger skips the scripted, none before 42).
walktune: PPO with the copy kept, beta an expert (0.05 at first, in nats of the student's noise), x 0.9 every 20 updates while that expert's walkers
earn no less and fall no more than 1.2 times what the student did as it came, x 1.25 when under 0.98 or over 1.5 times; all doubled and the rate
floored if falls pass twice the start's. The critic alone for the first 10 min (the baselines taken then). Advantages normalised among each expert's
walkers. Noise 0.14 on the joints (student1 had armed8b's 0.19; run9 ran with 0.11), held in 0.05-0.2. Actor lr 5e-5 by the KL (0.008), to 3e-4 at
most. The 1.5 s after a reach are the reach expert's only while told to stand. Saved as stage 41 (tuned_on 42).
Smoke (512 walkers, 4 min): runs; scripted falls about as the rest's; every phase comes up. Not done from the plan: the from-to table of falls
(one number: falls in the 1.5 s after a change), a walkscen tool, the neck copied less for the armed not ready, the arms-inside cost looked at for
the gait's walkers, a fixed-seed trace of stages 37-41 before and after.
student2: runs/chain38.sh, 150 min from student1, queued behind student1's measuring.

student1 measured (runs/student1_measure.txt; the experts' tools, the checkpoint read as stage 37, 38 and 39): the copy holds nearly all of each expert.
Gait: 0.8 -> 0.78, 1.5 -> 1.57, 2.0 -> 2.02, 2.5 -> 2.53 (21% in the air), 3.0 -> 2.97 (27%), no falls; the KV-47 carried 2.54 and 2.92, no falls.
Cover, clear to shoot, KV-47 / varied: open right 96 / 94, open left 92 / 91, low wall 93 / 94, deepest crouch 91 and 91 / 89 and 90 (armed8 92, 92); seen
hidden 3-5%; no falls. Standing shot hits: rifle 92 / 89%, pistol 82 / 77% (armed8 92 / 88, 74 / 73). Told 1.2 m/s armed: 1.16-1.20, falls 0.04-0.46 a
walker in 12 s (armed8 0.02-0.21): the one thing worse. Reach within 6 cm: rifle 93-100%, pistol 79-100% (about the gun 79-86, before the chest 85-89,
holster 97 / 86); within 4 cm 60-98% (reach19 85-100): the fine reaches are what the copy lost. Hand back on the rifle 74-76% after a door's handle.
The patrol with the one model (runs/student1_patrol.mp4): run 3.8 s, 30 shots, reload all 7 points in 4.2 s, no fall, head 3-5 degrees down.
student2 started (walktune, 12,288 walkers, about 96k steps/s, 6.1 GB).

student2 at 34 min of 150 (the policy trained from 10 min): going back, not on. By expert, as it came -> now: reward a decision gait 5.76 -> 5.57, armed
13.13 -> 12.44, reach 8.72 -> 7.28, unarmed 0.06 -> -0.69; falls a second 0.0021 -> 0.0081, 0.0020 -> 0.0041, 0.0020 -> 0.0048, 0.0084 -> 0.0183. Flat for
the first 6 min of the policy (the gait's reward up a little, its falls too), then down as the betas rose; the guard fired 7 times, every beta at its
ceiling 0.5 and the rate near its floor, and still down; the distance to the experts not falling either. Cause not known: to be found with short runs
(the copy alone in this trainer; PPO alone), not by reading.
Stage 43 (blends) and walktune's mixed targets, written, NOT RUN: half the reaches begun from a patrol, a run or a move in the open are made on the
move (no stand, no cost for leaving the place asked; the armed's reload, an unarmed hand to a point round the body); the copy's target there is the
mover's expert for legs and trunk (trunk at half weight) and the reach expert for the arms. Asked for by the user: the gym is to try what lies
between the experts, not only the changes from one to the next. Not in it yet: shots asked over 1.8 m/s, a reach with a shot asked.

student2's decline, read again by a second reader (logs and code, nothing run): most likely not the training. A new env has its pushes at 0 (plevel,
never saved by any trainer) and brings them in 0.1 an episode survived: full strength after 10 episodes, update 500, 27 min; the terrain's levels
start at 0-3 and climb too. walktune took its baselines in updates 21-190, the pushes at 0-30%. The curve fits: flat to update 300, down to 500 in
steps at the episodes' ends, flat since (to 850) at gait 5.55 / 0.0085 falls a second, armed 12.4 / 0.0043; student1's own log ends at the same falls
(0.009, 0.003, 0.005, 0.019), and armed8b's and run9's logs show the same ramp. So the guard and the betas acted on an artefact, and whether the
training helps cannot be read from this run. No bug found in walktune's PPO against walkppo's. Also found: the guard's floor on the rate did not hold
(the KL's rule had it back at 2-3e-5 in 10 updates); all episodes start together (a 50 update cycle in every column; the unarmed's beta moved on
noise); the noise set flat at 0.14 where student1 had armed8b's own a joint (0.07-0.42).
Stage 42's faults for a later round (in the warm-up too, so not the curve): a scripted walker's aim is never drawn again (stand may leave it ready
with an aim behind it); a reach at a cover is told small moves, not to stand; a reach ends and the run begins the same step; a crouched walker
stands up to reload (depth zeroed while asked); an unarmed right hand's reach to its own body takes a pistol half the time. Stage 43's: the crouch
again; a reach from a run begins at the goal (brake, turn, go); a mover from the open is not kept in its box; the head is told to the point; both
arms copy the reach expert (the other arm should be the mover's); each expert is shown what it never had (the mover the request, the reacher a
moving command).
walktune from here: --plevel 1 and --level 5 from the start (defaults), push and level in the log, the guard's cap on the rate, trials --pg,
--adv-global, --led. walkcross: --stage, --arm, --speed (the stage's own commands seldom cross).
Queued behind student2 (runs/chain39.sh), one after another: student2's measuring and clip; the terrain, every kind and four levels, told 1.0 and
0.6 m/s: run9 and both students unarmed and the KV-47 carried, armed8b the KV-47; then controls of 16 min each from student1 at full pushes:
ctrlA the policy held, ctrlB trained (beta fixed 0.05).

2026-12-15, student2 done (150 min, 755M steps) and the queue behind it read.
The controls settle the curve: ctrlA (student1's policy held, full pushes from the start) sits where student2's plateau sat (reward, falls/s:
gait 5.34 0.0093, armed 12.31 0.0065, reach 7.03 0.0073, unarmed -1.10 0.0212; student2's last: 5.63 0.0085, 12.37 0.0049, 7.25 0.0060,
-0.75 0.0216). The decline was the pushes' ramp, not the tuning. ctrlB (trained, beta 0.05 fixed) by 15 min: gait 5.59 0.0084, armed 12.30
0.0047, reach 7.37 0.0048, unarmed -0.64 0.0132: the little student2 gained over ctrlA it had in the first quarter hour; 135 min more added nothing
(betas at 0.5, the rate at its floor).
student2 measured as student1 was (runs/student2_measure.txt): level. Better: falls armed told 1.2 m/s (KV-47 0.17-0.27 a walker in 12 s from
0.25-0.40; varied rifle 0.27-0.29 from 0.44-0.46); the patrol's reload 3.2 s from 4.2. Worse: the hand back on the rifle after the well 79% from
93%. The 4 cm reaches moved both ways by point. Cover, hits, the unarmed gait within a point or two. These tests are each expert's own; the
switching the tuning trained is not in them.
Terrain, measured at last (runs/terrain_measure.txt; 128 walkers a cell, first episode, crossed / fell at level 9, told 1.0 m/s): stairs: run9
unarmed 99/1, run9 KV-47 91/7, armed8b 67/33, student1 unarmed 93/5 KV-47 77/21, student2 93/7 and 75/22. Gaps unarmed: run9 100/0, student1
84/16, student2 87/13. Curb and clutter 91-100 everywhere. To level 6 nearly all cross. Told 0.6 m/s the steepest stairs unarmed are crossed by
16-23% (run9 and the students alike) with no falls: not looked into (stalled or slow).

2026-12-15, the blended round. Stage 44 (blends2: stage 43 with sc2): a reach on the move begins on the way (a time drawn as a patrol or a run
begins), not on a run to a cover; a mover from the open out of its box is walked to its middle; its crouch kept through the reach; a stand told
ready has an aim ahead; an unarmed hand on its own body is handed no pistol. walktune: a reach on the move shows each expert what it has had (the
mover no request; the reacher a stand, the clock stopped), the unarmed's other arm is the mover's; the armed on the rough tiles from level 6 copy
the legs 0.3, the trunk 0.6 (ROUGH); the first episodes end apart (--desync); the terrain from level 6, beta at most 0.2. Left: a run may begin
the step a standing reach ends; the head told to the point. Smoke (512 walkers, 4 min): runs; the reach expert's share 19% (10), 72 nats off (43).
walkscen: a clip of one scripted walker. student2 in stage 44, before any training there (runs/student2_blend.mp4): told to go on at 1 m/s
and turn while it reloads, it all but stands, turns slowly, and has not reloaded in 9 s. Of 96, 5 fell or ended in 19 s.
The first clip read with its walker's numbers (walkscen prints them): the shots were fired and hit but nothing of them was drawn, the wall drawn
only while cov_kind was set; and the script's follower told a run and a turn together, which no expert does. walkturn (32 walkers a cell, 10 s,
falls a walker): told 2.3 m/s and 0.25-0.5 rad/s run9 falls 0.8-1.0 unarmed, 1.8-2.4 with the rifle, student2 1.5-1.9 and 2.8-3.3 (straight: none);
a rifle turns at about half the rate told (told 1.0 standing: 0.35 armed8b, 0.34 student2; at 1 m/s 0.7), and at a run told -0.5 turns +0.1.
Stage 44's follower now (sc2): turned to the goal at a walk (0.4 m/s over 0.6 rad off, 1.0 until within 0.08), then run straight, no turn told
over 1.8 m/s, until 0.25 off. walkscen draws the wall from the run to it on (left standing, fainter), the threat, each shot along the barrel, a hit.
A run with a turn, and the rifle's slow turn, are the experts' own gaps: not this round's.

### student3 measured (stage 44, 150 min from student2, 752M steps; 2026-12-16): worse than student2, not kept

A first try was stopped at 80 min at the user's word and started over (walktune's clock now skips a pause).

| | student2 | student3 |
|---|---|---|
| unarmed, told 2.5 / 3.0 m/s: goes | 2.57 / 3.01 | 2.31 / 2.64 (steps/s at 2.5: 3.85 from 2.72) |
| rifle, told 2.5 / 3.0: goes | 2.56 / 2.97 | 2.37 / 2.71 (2 of 48 fell at 3.0) |
| unarmed, level 9, stairs / gaps crossed | 93 / 87% | 73 / 76% |
| rifle, level 9, stairs / gaps crossed | 75 / 97% | 65 / 68% |
| KV-47 falls a walker in 12 s, told 1.2, gun ready | 0.27 | 0.02 (varied 0.12 from 0.29) |
| KV-47 falls, told 1.2, gun carried | 0.17 | 0.17 (varied 0.42 from 0.27) |
| hand back: well / door / before the chest | 79 / 71 / 80% | 91 / 88 / 89% |
| pistol hits at 0.8 m/s, 5.7 / 2.9 deg | 84 / 54% | 72 / 36% |

Cover about level. In training: points reached 50% -> 36% at the policy's start -> 46%; terrain level 6 -> 3.9.

The running was lost in the first 30 min of the policy's training (at40: told 2.5 goes 2.36; at70 2.31, at100 2.37,
at130 2.30), so a trade, not a slow drift. The script no longer asks for it: the share of the run phase told over 1.8 m/s
(1024 scripted walkers, 20 s, flat) is 28-33% in stage 43 and 23-26% in stage 44 with student2, and with student3 19%
unarmed, 5% rifle, 4% pistol. Stage 44's follower holds a run at 1.0 m/s until it is within 0.08 rad of its goal; student3
does not turn at small turns told (a rifle told -0.35 rad/s at 1.0 m/s went straight on for 8 s), so it never gets to run.
Likely the cause of the lost running; not shown by a run of its own. The terrain's loss is not explained.

For the next round: the run's goal drawn along the walker's own heading, so that it needs no turn first; the share told
over 1.8 m/s printed in the log; from student2 again, not student3.

### Stage 45 (blends3), student4's: a run's goal straight ahead

A run's goal is drawn along the way the walker faces where its box has 4 m that way; otherwise it turns at a walk as before,
and once within 0.3 rad the goal (and a cover planned there, not yet seen by the policy) is put straight ahead and it runs.
Told over 1.8 m/s, of the run phase (1024 walkers, 20 s): student2 22-27% in stage 44, 45-50% in 45; student3 41-48% in 45
(4-19% in 44). 315 of 325 runs to a cover ended behind it. walktune's log has that share, and how much of a speed told over
2 m/s is gone, unarmed and armed. student4: 150 min from student2, all else as student3.

### student4 measured (stage 45, 150 min from student2, 738M steps; 2026-12-16): as student3, not kept. The cause: the copy let go

The run phase was told to run 44-46% of the time throughout, and the running was lost all the same: the reading under student3
(the script seldom asks for a run) was wrong as the main cause. Unarmed told 2.5 / 3.0 goes 2.32 / 2.66 (student2 2.57 / 3.01);
KV-47 2.40 / 2.78 (2.56 / 2.97); level 9 stairs / gaps crossed unarmed 66 / 80% (93 / 87), KV-47 59 / 84% (75 / 97); pistol hits
at 0.8 m/s, 5.7 / 2.9 deg 70 / 35% (84 / 54). Better: hand back after the well 98% (79), door 91% (71), belt pouch at 4 cm 99% (86).

| | copy's beta, gait and armed | lr | unarmed told 2.5 / 3.0 goes | stairs / gaps, level 9 |
|---|---|---|---|---|
| student1 (the copy) | - | - | 2.53 / 2.97 | |
| student2, at40 | 0.5 from ~20 min | 1e-5 | 2.56 / 3.01 | 94 / 81% |
| student2, at130 | 0.5 | 1e-5 | 2.56 / 3.02 | 93 / 84% |
| ctrlB, 11 min of policy, stage 42 | 0.05 held | 3.3e-5 | 2.50 / 2.96 | 95 / 90% |
| student4, at40 | 0.04 -> 0.005 | 3.3e-5 | 2.37 / 2.76 | 90 / 84% |
| student4, the end | 0.005 | 3.3e-5 | 2.32 / 2.66 | 66 / 80% |

student2's guard (falls over twice the start's, 110 times, from the pushes' ramp under an early baseline) held every beta at its
maximum and the rate at its floor: by accident it was kept near the experts. With that mended, beta falls while the reward is at or
over the start's, and gait and armed reach beta-min 0.005 in 20-60 min; the armed ended 36 nats off from 7. The reward rose while
the speed fell, so the rule for beta cannot see the loss. The reach expert's beta stayed at its 0.2 and the reaches got better.
Not yet shown by a run over the full time. Next: stage 45 from student2 with --beta-min 0.1.

### student5 measured (stage 45, the copy at 0.1 or more, 150 min from student2, 737M steps; 2026-12-16): the skills kept, the reach on the move lost

The copy's strength was it: unarmed told 2.5 / 3.0 goes 2.55 / 2.99, KV-47 2.52 / 2.92 (student2 2.57 / 3.01, 2.56 / 2.97; student4
2.32 / 2.66, 2.40 / 2.78); pistol hits at 0.8 m/s 84 / 53% (84 / 54). Level 9 stairs / gaps crossed unarmed 85 / 82% (student2 93 / 87), KV-47
73 / 95% (75 / 97). Hand back after the well 94% (79), door 78% (71); 4 cm points: chest pouch 76% (86), belt pouch 81% (86).
So level with student2 on the standard measures, the stairs unarmed a little under.

**walkblend** (new) measures the script itself, which none of the measures did: a rifle's reaches, how near the palm was held 0.2 s:

| | told to 1.2 m/s: within 4 / 8 cm, median | over 1.2 m/s |
|---|---|---|
| student2 (never trained on it) | 40 / 93%, 4.4 cm | 30 / 70%, 5.6 cm |
| student4 | 3 / 24%, 10.0 cm | 0 / 23%, 10.4 cm |
| student5 | 5 / 27%, 9.8 cm | 3 / 28%, 9.4 cm |
| walktune's teacher itself (legs, trunk: the mover's expert; arms: the reach expert), on student2 | 5 / 37%, 9.2 cm | 3 / 37%, 9.5 cm |
| the reach expert's arms on student2's own legs and trunk | 66 / 99%, 3.9 cm | 40 / 89%, 4.4 cm |

(447-648 points a cell told to 1.2 m/s, 57-75 over it; falls about level, 0.2-0.4 a minute.) The teacher for a reach on the move was
wrong: the reach expert's arms count on a trunk that helps, and the mover's does not. Stages 43-45's students copied its miss. Next:
on a reach on the move the arms from the reach expert, the legs and trunk from the student as it came (--init, frozen); student2 again
the start; the copy at 0.1 or more.

A whole reload at a run (walkscen --reload 1): with 4 cm none of student5's finished in the clip's time; student2's do with 8 cm
counted as on the point, at about 1.7 m/s when told 2.6.

### student2 through mixes it was not trained on (walkmix, new; KV-47, steps 17 cm by 27, no pushes, 128 walkers)

| | |
|---|---|
| crouched (0.8) up the stairs, told 0.5 m/s | 87-94% on the landing, 0.36-0.38 m/s |
| up the stairs told 1.2 / 1.6 / 2.0 / 2.5 m/s, gun carried | 84 / 53-55 / 15 / 0% on the landing (11 cm steps, 2.5: 22%) |
| a reload standing, crouch 0 / 0.4 / 0.8 told | all three points (6 cm) 100 / 81-87 / 1-2% |
| crouched (0.6) up the stairs, told 0.4, reloading on the way | 44% on the landing, 11% the whole reload, 0.14 m/s |

Told to reach while crouched it stands up: the pelvis 0.62 m up before, 0.92 m reaching, the crouch still told 0.8 (ask_reach has always
asked for a body point standing, but behind a low wall). Runs were only ever on the flat (_commands: jog on kind 0). Both are gaps in what
was trained, not in the copy: for the next round, reaches at any crouch, and speeds over 1.2 m/s on the stairs.

### Stage 46 (stairspain), student6's: whole storeys of stairs, and pain in a hurt limb (written 2026-12-16, not trained)

In the game student2 falls on the houses' stairs: 21 steps of 20.5 cm by 29, and it had only ever had flights of 5. And a suspect with a broken
leg walks as before. Stage 46 is stage 45 with both, and no reaches on the move (what they copy is wrong yet: walkblend).

**Stairs.** Two more tiles (terrain.py KINDS_LONG), a whole storey up and a whole storey down: 7 steps of 12 x 33 cm at level 0 to 21 of 21 x 27 at level 9.
Half of the terrain's walkers are on them, told 0.5-1.1 m/s straight ahead 85% of the time. Earlier stages' tiles are the same, box for box.
student2 on them, told 0.9 m/s (across / fell):

| | L3 | L6 | L9 |
|---|---|---|---|
| up, unarmed | 99 / 1% | 92 / 1% | 29 / 5% |
| down, unarmed | 99 / 1% | 90 / 10% | 51 / 48% |
| up, rifle | 98 / 2% | 77 / 22% | 55 / 44% |
| down, rifle | 97 / 2% | 89 / 6% | 40 / 54% |

**Pain** (PAIN, _pain), made so that a hurt leg is spared, not given up:
- a leg: 0.6 x how hurt x what it carries past half the body's weight. Standing on both is free, so what costs is the time alone on it: an even walk pays
  for 40% of the time, a limp for less. The load is worked out from which feet are down and where the pelvis is between them.
- not used: the leg's share of the weight, over about a second, under 20%: up to 1.2, twice the most the pain can be. Hopping never pays.
- an arm: 0.3 x how hurt x its torques past 35% of what it has left. The gun's terms are many times that.
How hurt is 0 for whole, 1 at 30% of its strength. No new inputs. Walkers told of a hurt leg copy the experts' legs at 0.3 (walktune LIMP: the experts walk evenly).

student2 at 1.0 m/s, the left leg hurt (walklimp.py, new; on it: its share of the weight; alone: the time on that leg only):

| strength | on it | alone | the other alone | pain | reward | fell |
|---|---|---|---|---|---|---|
| 100% | 49% | 38% | 40% | 0 | 6.94 | 0% |
| 80% | 45% | 33% | 45% | 0.06 | 6.62 | 0% |
| 55% | 41% | 29% | 49% | 0.12 | 6.08 | 0% |
| 30% | 42% | 28% | 50% | 0.20 | 4.42 | 21% (1% with a rifle) |

The pain is 1 to 5% of the reward. To watch in the log: "a hurt leg: carries" (43-46% now) going down, "too little" staying near 0. If it doesn't limp, --st pain=2;
if "too little" climbs, --st pain=0.5. The loop was run 3 minutes with the policy held (nothing learned). runs/chain44.sh trains and measures it; not started.

### Turning and posture, measured (walkstance.py, new; 2026-12-17; flat, no pushes or wounds, 32 walkers a cell)

Asked for by the user: better posture, faster turns. On the spot, rad/s made (+ left, - right), and the chest's pitch with the rifle lowered (forward +):

| | told +1 / -1 | told +2.5 / -2.5 | 90 degrees, told 2.5, left / right | pelvis / chest standing | walking 1 m/s |
|---|---|---|---|---|---|
| student2 unarmed | 0.70 / 0.57 | 1.43 / 1.31 | 1.2 / 1.4 s | -2 / 0 | 2 / 7 |
| student2 rifle lowered | 0.31 / 0.03 | 0.87 / 0.41 | 1.8 / 4.7 s | -6 / 17 | -10 / 17 |
| student2 rifle up | 0.36 / 0.09 | 0.88 / 0.66 | 2.0 / 2.8 s | -5 / -1 | -10 / 1 |
| armed8b rifle lowered | 0.33 / 0.03 | 0.90 / - | 2.0 s / - | -7 / 15 | -9 / 18 |
| run9 unarmed | 0.87 / 0.81 | 1.65 / 1.60 | 1.2 / 1.2 s | -3 / 0 | 4 / 10 |
| run9 rifle lowered | 0.40 / 0.42 | 1.52 / 1.08 | 1.3 / 1.5 s | -14 / 18 | -9 / 20 |

Both come from the experts: student2 is armed8b within a few hundredths of a rad/s and a degree or two. Why, from the code:
- the turn's reward is 0.5 x exp(-(error)^2 / 0.5), of some 13 a decision armed: told 1 and not turning at all costs 0.43; nothing pays for which way.
  Told at most 1.5, and on the spot for 1 in 10 commands.
- the stoop: the chest's tilt is free to 24 degrees for anyone armed (TRUNK's free room, the 14 meant for an aim up or down), the spine's bend to 40
  (POSE_FREE trunk_armed). With the gun lowered it stands near the edge of what is free; with the gun up it is upright.
A fine-tuning of the student with the copy at 0.1 would be held to this, and with less copy student3 and 4 lost the run. So: the experts first, then the copy.

### Correction, 2026-12-17: the tools that build stage 2 measured the old body

walkspeed, walkshoot, walkturn, walkpose, walkomni, walkready (and others that make WalkGpuEnv(stage=2) and call like()) have the old ball-hip body unless
WALK_BODY=compat is set; no script in runs/ set it. Told a walk or a run on it student2 falls; on its own body it does not (one thing changed at a time:
the stage alone brings the falls, WALK_BODY alone takes them away; wounds and pushes did not bring them).
Wrong, so far as measured again (KV-47, flat):
- every fall these tools gave armed6, armed7, armed8b, student1 and student2 at 0.8 and 1.2 m/s: 0.00 for all. student2 did not better student1 there.
- "a run with a turn told falls" (walkturn): none at 2.3 m/s with 0.5 rad/s, student2 and run9. It turns at 0.1-0.2. Stage 44's rule of no turn over 1.8 m/s came of it.
Still right: armed7 not kept. Its falls were the tool's, its worse shooting is real: standing hits rifle / pistol 82 / 62% (armed6 89 / 82, armed8b 91 / 79).
Not from such a tool: walkgait, walkcover (stage 28, hinged hips), walkreach, walkcross, walklimp, walkstance (its second version, the table above).
Not measured again: the other runs' numbers from these tools.

### The cleanup, and stages 47-50 (2026-12-17)

An audit of the trainers and tools (asked for by the user), then: one body (the ball-hip one is in git up to bade0990), walksetup.py (load, make_env, a stage's
settings checked; a checkpoint keeps the settings, arguments and commit it was trained with), walktest.py with walktests/*.json in place of 13 tools, walkgolden.py
(what the stages in use do, recorded; all nine the same after all this). Mended on the way: env.arm() gave a gun its mass but not its inertia; cover was measured with 1/29 of the recoil;
the copy's stiffness numbers of the trunk and arms went by the legs' weights (walktune, walkdistill). walkhouse and walkipsc (scenes for the old body's walkers) are gone.
Against the old tools, student2: turns and posture as walkstance gave them, clear to shoot 98-100% (94-97, its covers begun out of them too), hits 92 / 86%.

Stages 47 (armed) and 48 (gait): brisk and upright (what and why: walkgpu.py at BRISK). 49 and 50: a student in them, and its tuning with the stairs and the pain, for
after the experts. Trained with walkppo --anchor (walkanchor.py): the expert before copied at 0.1, less where the stage asks for what it did badly. Found
while writing them: a lowered gun's butt was paid to stay at the aiming hold's place on the chest with the bore 45 degrees down, which draws the chest forward.
armed9: stage 47 from armed8b, 150 min; run10: stage 48 from run9, 120 min (runs/chain45.sh, after the baseline; each against the one before by walktest). student6 (chain44) is
not to be run: it would keep the old turns and stoop. The game has to have the clock's part (TURN_CLOCK) before it runs a student of these stages.

armed9 and run10, measured 2026-12-17 (runs/armed9_test.txt, runs/run10_test.txt): neither turns faster. armed9: what armed8b could do is kept (hits 92 / 68%, clear 99-100%), the rifle
lowered and told 2.5 rad/s turns 0.83 / 0.46 as before, the stoop 2-7 degrees less. run10: the stoop with a rifle carried 29 > 12 at 0.8 m/s, 26 > 10 at 1.2, standing 29 > 14; turns as
run9's; a storey up with a rifle at level 6 crossed 97 > 86%. Neither kept yet. In training the share of the turn told that is made stood at 34% (armed9) and 45% (run10) from first to last.
Why, so far (15-minute trials of stage 47 from armed8b, runs/_d*.log): with the gun up, those who turn more are paid 1.5 a decision less (the gun's hold -1.3: the shoulder -0.85, the
aim -0.28; the turn's own +0.73), so the reward is against it; lowered it is +1.0 for it. Without the anchor the share rises (TURN_W 2: 28 > 32%; 8: 28 > 42%, the stoop 25 > 21); with it,
it does not (8: 30 > 36%, and the same with the legs' and trunk's copy at 0 in a turn). The anchored runs also start at full pushes, the tight aim and the tiles half way: not yet told apart.
(walktest: a stage with carry measured with it off.)

### Responding to what is not in front (2026-12-17; the user's main goal for the turns)

walktests/react.json (someone to shoot appears at 45-175 degrees, either side; stands or stops and turns), react_path.json (keeps going) and a smaller turn.json; the walker is told as
js/walker.ts follow() tells it (walktest's GAME). Times from the event: the gun on, the first hit, the body facing; the median and the slowest tenth; who never hits in 7 s; left against right.
student2, standing, a rifle lowered, to the first hit: 0.8 s at 45, 2.2 at 90, 3.6 at 135, 4.3 at 175 (the slowest tenth 6.8; 14% never). To the right far slower (175: 3.3 left, 5.6 right).
Stopping from a walk it is quicker and even (90: 1.6 s; 175: 3.0). A pistol 1.6 / 3.0. Keeping its path at 1.0 m/s and someone at 90: 3.6 s, 21% never, the right 5.3 against 2.1; at 135
the game's own follower never asks the shot (the body turned 0.5 rad at most, the aim 1.1 off the front at most). armed9 is no faster than armed8b anywhere. (runs/turnrework_*.txt.)
No stage trains it: aims are drawn within 70 degrees of the front, the turn told is drawn apart from the aim, and stage 47's led aim has no shot asked. The game asks the shot in the turn,
raises a carried gun for a turn on the spot, tells under 1 rad/s as the turn ends (a rifle's walker hardly moves at that), and up to 1.5 rad/s at a run (the stages 1.0).

Stage 51 (armedreact; 52 the student's): someone to shoot 17-180 degrees round, told as the game's follower tells it (walkgpu.py at REACT), 35% of an armed walker's time on the flat.
15-minute trials from armed8b (runs/_rA.log, _rB.log; TURN_W 4): without the anchor the share of the turn told 32 > 36%, the stoop 30 > 22; with it (the levels from their start) 31 > 32%,
28 > 28. With TURN_W 8 and no react (runs/_dC.log) it was 28 > 42% in the same time: at 4 a turn with the gun up earns what its hold loses. So armed10: stage 51 from armed8b, TURN_W 8,
no anchor (as every expert before armed9 was trained), 150 min, then walktest against armed8b: what it keeps is measured there (runs/chain46.sh).

### armed10 measured (stage 51 from armed8b, TURN_W 8, no anchor, 150 min, 883M steps; 2026-12-18): the reactions standing far quicker, three things lost; not kept yet
In training the share of the turn told 28 > 62% (flat from 100 min), the stoop with the gun low 25 > 14. walktest against armed8b (runs/armed10_test.txt), old > new:
Standing, a rifle lowered, to the first hit: 90 degrees 2.8 > 1.3 s, 135 4.1 > 1.9, 175 4.8 > 2.3 (the slowest tenth 6.9 > 2.6; never 20 > 0%). Left against right now even
(175: 4.0/6.2 > 2.4/2.2). Rifle up 90: 2.1 > 1.1. Stopping from a walk or a run 175: 3.2 > 2.2, 3.1 > 2.3. Turns told 2.5-3.0 with a gun: the share 24-30 > 47-62%, 56-76 > 150-174
degrees in the test's time. Stoop with a rifle carried 25-29 > 4-5 at a walk, standing 24 > 7. Cover the same (98-100% clear). Rifle shots standing 92 > 89%.
Lost: (1) keeping its path at 1.0 m/s, someone at 90: never hits 20 > 56% (rifle), 35 > 76% (pistol), crouched at 0.8 16 > 55%; at 0.5 m/s it is quicker, so it is the case where
the body may turn 0.5 rad only and the aim must be 1.07 off the front. Why is not known. (2) the pistol's hits: standing 85 > 64%, at 0.8 57 > 46, after a turn 93 > 71%.
(3) stairs with a rifle: up a storey L9 crossed 61 > 22%, down L6 98 > 86%. Unarmed it walks worse (fell at 0.8 1 > 30%), which is the gait expert's to teach, not this one's.

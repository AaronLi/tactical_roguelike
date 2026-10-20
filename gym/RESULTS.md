# Results: the first baseline (particle body)

Run `runs/base`: PPO, 256×256 actor and critic, 22 workers × 32 bodies, 90 minutes, 166.7M steps (about 31k a
second), the curriculum's final stage reached after about 300 updates. Weights: `assets/bodypolicy.json` (open the game
with `?bodypolicy`).

## Per tier

Evaluated with `python -m bodygym.evaluate runs/base --episodes 96`, the final stage's conditions (every weapon and
armour weight, hits, near misses, moving targets, crouching and leaning), one episode per body (96 per tier and
controller):

- **formula:** the game as it was: hand-tuned muscles, the gun turned onto the target by formula.
- **hand:** the hand-tuned muscles with the gun held physically, which is what the policy starts from.
- **policy:** the trained network's mean action.

| tier | controller | aim err | on target | recovery | falls | landing | shots | return |
|---|---|---|---|---|---|---|---|---|
| strong | formula | 3.8° | 63% | 0.15 s | 0% | 0.0 m/s | 19.9 | 244 |
| strong | hand | 6.4° | 62% | 0.23 s | 0% | 0.0 m/s | 17.0 | 235 |
| strong | policy | 1.8° | 92% | 0.05 s | 0% | 0.0 m/s | 19.9 | 275 |
| weak | formula | 10.7° | 21% | 0.65 s | 0% | 0.0 m/s | 17.7 | 132 |
| weak | hand | 13.0° | 41% | 0.34 s | 3% | 0.0 m/s | 14.3 | 156 |
| weak | policy | 4.1° | 79% | 0.08 s | 9% | 0.0 m/s | 16.7 | 219 |
| onehand | formula | 27.6° | 0% | 0.99 s | 1% | 0.1 m/s | 10.6 | 16 |
| onehand | hand | 45.9° | 7% | 0.77 s | 6% | 0.0 m/s | 8.0 | 15 |
| onehand | policy | 25.5° | 30% | 0.36 s | 21% | 0.1 m/s | 8.5 | 69 |
| collapsed | formula | 38.6° | 0% | 0.99 s | 0% | 0.8 m/s | 8.3 | -29 |
| collapsed | hand | 71.1° | 1% | 0.99 s | 0% | 0.8 m/s | 7.1 | -45 |
| collapsed | policy | 59.8° | 2% | 0.93 s | 1% | 1.2 m/s | 7.3 | -38 |

Columns:

- **aim err:** mean bore error while engaged.
- **on target:** share of engaged time within 4°.
- **recovery:** time after a shot until back within 4°, capped at 1 s.
- **falls:** going down with the strength to stand.
- **landing:** hardest head or chest impact.

## What it shows

- **Strong and weak:** much better than the game's formula. Strong bodies hold 1.8° (formula 3.8°) and recover from a
  shot in 0.05 s (formula 0.15 s). Weak bodies hold 4.1° against the formula's 10.7°, and are on target 79% of the time
  against 21%. In the killhouse at 55% strength the formula hit 0 of 44 shots; the policy hit 6 of 12.
- **One-handed:** about level with the formula on aim (25.5° against 27.6°), and on target 30% of the time against 0%.
  But it falls in 21% of episodes. It trades balance for aim near the collapse threshold, where the reward has a cliff.
- **Collapsed:** worse than the formula (59.8° against 38.6°). The formula simply turns the gun onto the target; the
  physical body can't lift it from the floor, and the reward gave it little to learn from.

## The catch: the body hangs from its muscles

`node gym/test/skyhook.js` shows the particle body's muscles pull each joint toward a world-space target, so a body
lifted 0.5 m into the air hovers there. The legs aren't needed to stand. Part of what the policy learned is
puppeteering, not balance. That's why the next body is MuJoCo (rigid bodies, joint motors, nothing holding them up but
their feet): see `js/mjbody.js` and `gym/mujoco/`.

# Results: the MuJoCo body

**Training on the GPU** (`runs/mj`, `bodygym/ppo_mj.py`). 893M controller steps (about 8,300 simulated hours) in
two parts on an RTX 5080: 20,480 bodies for the first 28 minutes, then 51,200 for 92, resumed from the checkpoint. The
network is 209 → 512 → 256 → 37. The curriculum went from full helper to none in about 1,000 updates. On the GPU gym,
at no help:

| tier | aim error | on target | falls |
|---|---|---|---|
| strong | 1.8° | 90% | 11% |
| weak | 3.2° | 87% | 17% |
| one-handed | 7.1° | 79% | 14% |
| collapsed | 34.5° | 35% | (down is expected) |

**On the real build** (the game's rig and the WebAssembly build, `python -m bodygym.evaluate runs/mj --body mj`, 64
episodes per tier, no helper). The GPU-trained controller before fine-tuning, against the hand-tuned motors:

| tier | controller | aim err | on target | recovery | falls | landing | shots | return |
|---|---|---|---|---|---|---|---|---|
| strong | hand | 15.2° | 12% | 0.59 s | 56% | 0.2 m/s | 4.9 | 91 |
| strong | policy | 3.8° | 72% | 0.19 s | 25% | 0.1 m/s | 14.5 | 247 |
| weak | hand | 18.7° | 10% | 0.61 s | 58% | 0.2 m/s | 5.2 | 82 |
| weak | policy | 4.6° | 71% | 0.18 s | 33% | 0.1 m/s | 12.9 | 214 |
| onehand | hand | 31.3° | 7% | 0.69 s | 69% | 0.5 m/s | 2.6 | 32 |
| onehand | policy | 16.7° | 46% | 0.26 s | 58% | 0.3 m/s | 4.4 | 74 |
| collapsed | hand | 72.6° | 4% | 0.94 s | 6% | 1.2 m/s | 5.9 | 5 |
| collapsed | policy | 52.9° | 9% | 0.81 s | 6% | 0.9 m/s | 6.2 | 18 |

**Fine-tuned on the real build** (`runs/mjft`, `bodygym.ppo --body mj --init runs/mj/latest.pt`). 19.6M steps (about
180 hours) in 30 minutes, lr 1e-4:

| tier | controller | aim err | on target | recovery | falls | landing | shots | return |
|---|---|---|---|---|---|---|---|---|
| strong | fine-tuned | 2.9° | 92% | 0.05 s | 17% | 0.1 m/s | 16.1 | 305 |
| weak | fine-tuned | 2.9° | 90% | 0.05 s | 20% | 0.1 m/s | 14.5 | 286 |
| onehand | fine-tuned | 13.0° | 65% | 0.08 s | 59% | 0.4 m/s | 4.6 | 100 |
| collapsed | fine-tuned | 46.4° | 25% | 0.65 s | 6% | 0.9 m/s | 6.4 | 47 |

Weights: `assets/mjpolicy.json` (open the game with `?bodypolicy=mj`).

## What it shows

- **No strings.** Strong and weak suspects stand on their own feet, aim to 2.9°, are on target about 90% of the time
  and are back on target 0.05 s after a shot. That's better than the particle body (1.8° strong but 4.1° weak, while
  hanging from its muscles) and far better than the hand-tuned motors (15–19°, falling in more than half the episodes).
- **Fine-tuning closed most of the GPU-to-real gap:** aim from 3.8°/4.6° to 2.9°/2.9°, and falls from 25%/33% to
  17%/20% (strong, weak).
- **Still to fix:**
  - **Falls.** 17–20% strong and weak, 59% one-handed.
  - **The killhouse** (`?reel=mjl`) makes it plain. Standing, peeking and under fire are excellent (2.0–2.4°). Walking
    in, sharp turns toward pop-ups, crouching up from cover, and heavy loads (a PKM with assault armour) often end in an
    early fall, after which the suspect fires from the floor.
  - **Collapsed:** 46° (on target 25%), better than the particle body's 60° but not good.
- **Likely next steps:**
  - training scenarios like the killhouse's: sharp turns, standing up from a crouch, starting to walk, the heaviest loads
  - longer training, which the faster environment allows (one batch for all weapon classes, fused kernels)
  - a stronger penalty for falls as the helper goes

### A hidden force in those numbers (fixed)

The results above were measured with the *follow* helper still acting on bodies that had fallen. It was gated on
anything touching the ground, the pelvis and hands included, so a fallen body was dragged across the floor toward
the animation and turned to the host's facing: about 3,000 N·s over a killhouse segment. That's a righting force no
fallen person has. The snap-back reset could also stand a body back up once it was left 2.5 m behind the animation.
Both are fixed (`js/mjsuspect.js`, mirrored in the GPU gym):

- The helpers act only while standing: a foot planted, the hips above 0.5 m, the trunk upright.
- The reset happens only when the host teleports a suspect.

The controller is being fine-tuned again without them; see below.

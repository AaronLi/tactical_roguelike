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

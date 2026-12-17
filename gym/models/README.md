# Walker checkpoints kept in git

`gym/runs/` (every training run, its metrics and videos) is not in git. The checkpoints here are copies kept so the
models survive the machine: every finished run of the walker (walk1 to walk21) and its milestone snapshots. They are
stored with Git LFS (`gym/models/*.pt`), so a clone without LFS gets small pointer files.

Each is a full `bodygym.walkppo` checkpoint (policy, critic, normalisers, optimiser): it can be recorded from, tested,
or trained on from (`--init`), with the code of its time. The milestones (`*_mNa.pt`) match the git tags `walker-mNa`
and the snapshots' own notes in `gym/README.md`; the runs between were trained with code that was changing, not all of
it committed. `walk21.pt` is the newest (stage 11, not yet a snapshot; code at 3fe52331).

## The ones in use

`run9` (gait), `armed8` (armed; the run `armed8b`), `reach19` and `reach8` (reaching), `student2` (the student of the four, in the game) and `getup14`
(getting up). `python -m bodygym.walkmodels --check` (from gym/) puts them, and what walktest measured of them (`tests/`), in `runs/`, where every
command names them. Setting up a machine: "The walker on another machine" in `gym/README.md`.

## All of them

| File | From (gym/runs/) | Saved |
|---|---|---|
| `walk1.pt` | `walk1/latest.pt` | 2026-12-04 |
| `walk1_stage0.pt` | `walk1/stage0.pt` | 2026-12-04 |
| `walk10.pt` | `walk10/latest.pt` | 2026-12-06 |
| `walk10_nocur.pt` | `walk10_nocur/latest.pt` | 2026-12-06 |
| `walk11.pt` | `walk11/latest.pt` | 2026-12-06 |
| `walk12.pt` | `walk12/latest.pt` | 2026-12-06 |
| `walk12_m9a.pt` | `walk12_m9a/model.pt` | 2026-12-06 |
| `walk13.pt` | `walk13/latest.pt` | 2026-12-06 |
| `walk13_noblur.pt` | `walk13_noblur/latest.pt` | 2026-12-06 |
| `walk13a.pt` | `walk13a/latest.pt` | 2026-12-06 |
| `walk13b.pt` | `walk13b/latest.pt` | 2026-12-06 |
| `walk14.pt` | `walk14/latest.pt` | 2026-12-07 |
| `walk15.pt` | `walk15/latest.pt` | 2026-12-07 |
| `walk15_m10a.pt` | `walk15_m10a/model.pt` | 2026-12-07 |
| `walk16.pt` | `walk16/latest.pt` | 2026-12-07 |
| `walk16a.pt` | `walk16a/latest.pt` | 2026-12-07 |
| `walk16b.pt` | `walk16b/latest.pt` | 2026-12-07 |
| `walk17.pt` | `walk17/latest.pt` | 2026-12-07 |
| `walk18.pt` | `walk18/latest.pt` | 2026-12-07 |
| `walk19.pt` | `walk19/latest.pt` | 2026-12-07 |
| `walk2.pt` | `walk2/latest.pt` | 2026-12-05 |
| `walk2_snap_2333.pt` | `walk2/snap_2333.pt` | 2026-12-04 |
| `walk2_stage1.pt` | `walk2/stage1.pt` | 2026-12-04 |
| `walk20.pt` | `walk20/latest.pt` | 2026-12-07 |
| `walk21.pt` | `walk21/latest.pt` | 2026-12-07 |
| `walk2_m2a.pt` | `walk2_m2a/model.pt` | 2026-12-05 |
| `walk3.pt` | `walk3/latest.pt` | 2026-12-05 |
| `walk3_m3a.pt` | `walk3_m3a/model.pt` | 2026-12-05 |
| `walk4.pt` | `walk4/latest.pt` | 2026-12-05 |
| `walk4_m4a.pt` | `walk4_m4a/model.pt` | 2026-12-05 |
| `walk5.pt` | `walk5/latest.pt` | 2026-12-05 |
| `walk5_m5a.pt` | `walk5_m5a/model.pt` | 2026-12-05 |
| `walk6.pt` | `walk6/latest.pt` | 2026-12-05 |
| `walk6_m6a.pt` | `walk6_m6a/model.pt` | 2026-12-05 |
| `walk7.pt` | `walk7/latest.pt` | 2026-12-06 |
| `walk7_m7a.pt` | `walk7_m7a/model.pt` | 2026-12-06 |
| `walk8_m8a.pt` | `walk8_m8a/model.pt` | 2026-12-06 |
| `walk8a.pt` | `walk8a/latest.pt` | 2026-12-06 |
| `walk8b.pt` | `walk8b/latest.pt` | 2026-12-06 |
| `walk9.pt` | `walk9/latest.pt` | 2026-12-06 |
| `walk9_hip.pt` | `walk9_hip/latest.pt` | 2026-12-06 |
| `walk9_rsi.pt` | `walk9_rsi/latest.pt` | 2026-12-06 |
| `walk22_m11a.pt` | `walk22_m11a/model.pt` | 2026-12-07 |
| `walk23.pt` | `walk23/latest.pt` | 2026-12-07 |
| `walk24_m12a.pt` | `walk24_m12a/model.pt` | 2026-12-07 |
| `walk25_m14a.pt` | `walk25_m14a/model.pt` | 2026-12-08 |
| `getup7.pt` | `getup7/latest.pt` | 2026-12-07 |
| `getup9.pt` | `getup9/latest.pt` | 2026-12-08 |
| `getup10.pt` | `getup10/latest.pt` | 2026-12-08 |
| `getup11.pt` | `getup11/latest.pt` | 2026-12-08 |
| `getup12.pt` | `getup12/latest.pt` | 2026-12-08 |
| `getup13.pt` | `getup13/latest.pt` | 2026-12-08 |
| `walk26f.pt` | `walk26f/latest.pt` | 2026-12-09 |
| `getup14.pt` | `getup14/latest.pt` | 2026-12-09 |
| `walk27.pt` | `walk27/latest.pt` | 2026-12-09 |
| `walk28.pt` | `walk28/latest.pt` | 2026-12-09 |
| `walk32.pt` | `walk32/latest.pt` | 2026-12-09 |
| `run5.pt` | `run5/latest.pt` | 2026-12-12 |
| `armed2.pt` | `armed2/latest.pt` | 2026-12-12 |
| `reach14.pt` | `reach14/latest.pt` | 2026-12-12 |
| `reach19.pt` | `reach19/latest.pt` (the general gun, the hand anywhere) | 2026-12-14 |
| `reach18.pt` | `reach18/latest.pt` (the general gun) | 2026-12-13 |
| `armed8.pt` | `armed8b/latest.pt` (corners peeked from a crouch too) | 2026-12-15 |
| `armed6.pt` | `armed6/latest.pt` (the general gun) | 2026-12-13 |
| `student2.pt` | `student2/latest.pt` (the student of the four experts, tuned in stage 42) | 2026-12-15 |
| `run9.pt` | `run9/latest.pt` (the head along the path, the rifle carried) | 2026-12-14 |
| `run7.pt` | `run7/latest.pt` (the general gun) | 2026-12-13 |
| `reach15.pt` | `reach15/latest.pt` | 2026-12-13 |
| `run6.pt` | `run6/latest.pt` | 2026-12-13 |
| `armed3.pt` | `armed3/latest.pt` | 2026-12-13 |
| `reach8.pt` | `reach8/latest.pt` | 2026-12-12 |

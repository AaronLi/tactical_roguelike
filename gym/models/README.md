# Walker checkpoints kept in git

`gym/runs/` (every training run, its metrics and videos) is not in git. The checkpoints here are copies kept so a
model survives the machine. Each is a full `bodygym.walkppo` checkpoint (policy, critic, normalisers, optimiser), so
it can be recorded from, tested, or trained on from (`--init`).

| File | Run | Commit of the code it was trained with | Notes |
|---|---|---|---|
| `walk21.pt` | walk21 (stage 11, not yet a snapshot) | 3fe52331 | crouch, lean, elbows forward, no shot unless asked, holds the speed told while armed; before dry shots and slow speeds (walk22) |

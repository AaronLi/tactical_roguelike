"""How a terrain walker checkpoint does on each tile kind at fixed difficulty levels: walkers held on a kind and level,
the policy's mean action, the env's own commands; each walker's first episode counts (crossed, fell, or neither in
20 s). Also the most constraint rows any world needed (MuJoCo Warp drops rows past njmax).
    python -m bodygym.walkcross runs/walk4/latest.pt [--levels 0,3,6,9] [--n 256] [--stage 37] [--arm rifle|pistol]
--stage: the env's stage (3 by default, the first terrain walkers'; the general gun's models: 37, all unarmed). --arm: every walker
carries that gun lowered, no shot asked (the stage's carry), as walkgait's; GUN=kv47 or vary as the other tools."""
import argparse

import torch

from .walkgpu import WalkGpuEnv, EP_LEN, STAGES
from .walkppo import Agent
from .ppo_mj import TorchNorm
from .terrain import KINDS, KINDS_LONG

ap = argparse.ArgumentParser()
ap.add_argument('ckpt')
ap.add_argument('--levels', default='0,3,6,9')
ap.add_argument('--n', type=int, default=256)
ap.add_argument('--stage', type=int, default=3); ap.add_argument('--arm', default='none')
ap.add_argument('--speed', type=float, default=0.0, help='every walker told this speed straight ahead, standing tall (0: the stage own commands, most of which do not cross)')
a = ap.parse_args()
s = torch.load(a.ckpt, map_location='cuda', weights_only=False)
levels = [int(x) for x in a.levels.split(',')]
if STAGES[a.stage].get('long'): KINDS = KINDS_LONG  # (whole storeys of stairs too)
cells = [(k, l) for k in range(1, len(KINDS)) for l in levels]
N = a.n * len(cells)
env = WalkGpuEnv(n=N, graphs=False, stage=a.stage)
env.set_stage(a.stage, 0.0); env.hold = True; env.pick_auto = False; env.st = dict(env.st, armed=0.0)
if a.stage >= 37:
    from . import gunset; print('gun:', gunset.fix(env, s['stage']) or 'the old one')
if a.arm != 'none': env.st = dict(env.st, carry=1.0, covshare=0.0)
agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); agent.load_state_dict(s['agent'])
norm = TorchNorm(s['obs'], 'cuda'); norm.load(s['norm'])
env.kind[:] = torch.tensor([k for k, _ in cells], device='cuda').repeat_interleave(a.n)
env.level[:] = torch.tensor([l for _, l in cells], device='cuda').repeat_interleave(a.n)
obs = env.reset()
if a.arm != 'none': env.arm(list(range(N)), a.arm); obs = env._observe()
cell = torch.arange(len(cells), device='cuda').repeat_interleave(a.n)
open_ = torch.ones(N, dtype=torch.bool, device='cuda')
crossed, fell = torch.zeros(N, device='cuda'), torch.zeros(N, device='cuda')
nefc_max = 0
with torch.no_grad():
    for t in range(EP_LEN + 2):
        if a.speed > 0: env.cmd[:, 0] = a.speed; env.cmd[:, 1] = 0; env.still[:] = 0; env.depth[:] = 0; env.lean[:] = 0; env.tcmd[:] = 10 ** 6
        obs, rew, done, info = env.step(agent.actor(norm(obs[:, :s['obs']])))
        nefc_max = max(nefc_max, int(env.d.nefc.numpy().max()) if hasattr(env.d.nefc, 'numpy') else 0)
        if done.any():
            idx = done.nonzero().squeeze(-1)
            first = open_[idx]
            crossed[idx[first]] = info['ep']['crossed'][first]; fell[idx[first]] = info['ep']['fell'][first]
            open_[idx] = False
        if not open_.any(): break
print(f'{a.ckpt} (stage {a.stage}, carrying {a.arm}, told {a.speed} m/s; 0: the stage own commands): {a.n} walkers a cell, first episode (crossed / fell); most constraint rows in a world {nefc_max} (njmax {env.d.njmax})')
print(f'{"kind":8s} ' + ' '.join(f'{"L" + str(l):>11s}' for l in levels))
for k in range(1, len(KINDS)):
    row = []
    for l in levels:
        c = cells.index((k, l)); m = cell == c
        row.append(f'{crossed[m].mean():4.0%} / {fell[m].mean():3.0%}')
    print(f'{KINDS[k]:8s} ' + ' '.join(f'{r:>11s}' for r in row))

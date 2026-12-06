"""How hard a push a walker checkpoint survives: walkers on the flat floor, held at a speed and crouch depth, each pushed
once 2 s in (a change of the whole body's velocity of so many m/s, over 0.1 s, on the pelvis or the chest, forward,
back, left or right), counted fallen if it falls in the 3 s after. Walkers that fell before their push are left out.
    python -m bodygym.walkpush runs/walk5/latest.pt [--speeds 0,1] [--depth 0] [--mags 0.25,...] [--n 64]"""
import argparse

import torch

from .walkgpu import WalkGpuEnv
from .walkppo import Agent
from .ppo_mj import TorchNorm

DIRS = {'forward': (0, 0, -1), 'back': (0, 0, 1), 'left': (-1, 0, 0), 'right': (1, 0, 0)}
BODIES = ['pelvis', 'chest']

ap = argparse.ArgumentParser()
ap.add_argument('ckpt')
ap.add_argument('--speeds', default='0,1')
ap.add_argument('--depth', type=float, default=0.0)
ap.add_argument('--mags', default='0.25,0.5,0.75,1,1.25,1.5,1.75,2,2.5,3')
ap.add_argument('--dur', type=int, default=6, help='decisions the push lasts (1/60 s each)')
ap.add_argument('--n', type=int, default=64)
ap.add_argument('--seed', type=int, default=7)
a = ap.parse_args()
s = torch.load(a.ckpt, map_location='cuda', weights_only=False)
speeds = [float(x) for x in a.speeds.split(',')]
mags = [float(x) for x in a.mags.split(',')]
cells = [(v, d, b, m) for v in speeds for d in DIRS for b in range(2) for m in mags]
N = a.n * len(cells)
env = WalkGpuEnv(n=N, stage=4, terrain=False, seed=a.seed)
env.set_stage(4, 0.0); env.energy_k = 1.0
agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); agent.load_state_dict(s['agent'])
norm = TorchNorm(s['obs'], 'cuda'); norm.load(s['norm'])
rep = lambda xs: torch.tensor(xs, device='cuda', dtype=torch.float32).repeat_interleave(a.n, 0)
obs = env.reset()
v = rep([c[0] for c in cells])
env.cmd.zero_(); env.cmd[:, 0] = v; env.still[:] = (v == 0).float(); env.depth[:] = a.depth
env.cmd[:, 0] *= (1 - 0.5 * a.depth)
env.freq[:] = 0.75 + 0.2 * env.cmd[:, 0].abs(); env.tcmd[:] = 10 ** 9
obs = env._observe()
push_dv = rep([[m * x for x in DIRS[d]] for (_, d, _, m) in cells])
push_b = rep([b for (_, _, b, _) in cells]).long()
T0, T1 = 120, 120 + 180
alive = torch.ones(N, dtype=torch.bool, device='cuda'); before = torch.zeros(N, dtype=torch.bool, device='cuda')
fell = torch.zeros(N, dtype=torch.bool, device='cuda')
everyone = torch.arange(N, device='cuda')
with torch.no_grad():
    for t in range(T1):
        if t == T0: env.shove(everyone, push_dv, push_b, torch.full((N,), a.dur, device='cuda'))
        obs, rew, done, info = env.step(agent.actor(norm(obs[:, :s['obs']])))
        f = info['fell'] & alive
        if t < T0: before |= f
        else: fell |= f
        alive &= ~done
print(f'{a.ckpt}: pushed once over {a.dur / 60:.2f} s, the whole body\'s change of velocity (m/s); fallen within 3 s '
      f'({a.n} walkers a cell, crouch depth {a.depth}; {int(before.sum())} fell before their push, left out)')
cell = torch.arange(len(cells), device='cuda').repeat_interleave(a.n)
for sp in speeds:
    print(f'\nwalking {sp} m/s' if sp else '\nstanding still')
    print(f'{"":16s}' + ''.join(f'{m:>6g}' for m in mags) + '   survives (90%) up to')
    for d in DIRS:
        for b in range(2):
            row, ok, good = [], 0.0, True
            for m in mags:
                c = cells.index((sp, d, b, m)); k = (cell == c) & ~before
                fr = fell[k].float().mean().item() if k.any() else float('nan')
                row.append(f'{fr:6.0%}')
                good = good and fr <= 0.1
                if good: ok = m
            print(f'{d + " " + BODIES[b]:16s}' + ''.join(row) + f'   {ok:g}')

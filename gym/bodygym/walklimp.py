"""How a walker uses a hurt limb: walkers on the flat told to walk straight ahead, the left leg (or an arm) at each of these strengths
and told so. For each: the speed it goes, the share of its weight the hurt leg carries, how long it stands on that leg alone against the
other, how often the leg carries too little (PAIN's least: given up), falls, and stage 46's pain beside the whole reward, a decision.
A good limp: less weight and a shorter turn on the hurt leg, never near too little, as fast as told, no more falls.
    python -m bodygym.walklimp runs/student2/latest.pt [--part legL] [--speed 1.0] [--arm rifle] [--n 256]   (from gym/)"""
import argparse

import torch

from .walkgpu import WalkGpuEnv, PAIN
from .walkppo import Agent
from .ppo_mj import TorchNorm
from . import gunset

ap = argparse.ArgumentParser()
ap.add_argument('ckpt'); ap.add_argument('--part', default='legL'); ap.add_argument('--speed', type=float, default=1.0); ap.add_argument('--arm', default='none')
ap.add_argument('--n', type=int, default=256); ap.add_argument('--secs', type=float, default=10.0); ap.add_argument('--strengths', default='1,0.8,0.55,0.3')
a = ap.parse_args()
ks = [float(x) for x in a.strengths.split(',')]; N = a.n * len(ks)
s = torch.load(a.ckpt, map_location='cuda', weights_only=False)
env = WalkGpuEnv(n=N, graphs=False, stage=46); env.set_stage(46, 0.0); env.hold = True; env.pick_auto = False; env.energy_k = 1.0
env.st = dict(env.st, armed=0.0, push=0.0, scen=0.0, **(dict(carry=1.0, covshare=0.0) if a.arm != 'none' else {})); gunset.fix(env, s['stage'])
agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); agent.load_state_dict(s['agent']); norm = TorchNorm(s['obs'], 'cuda'); norm.load(s['norm'])
env.kind[:] = 0; env.sc_on[:] = False; env.reset(); env.sc_on[:] = False
if a.arm != 'none': env.arm(list(range(N)), a.arm)
cell = torch.arange(len(ks), device='cuda').repeat_interleave(a.n)
for c, k in enumerate(ks): env.weaken(torch.arange(c * a.n, (c + 1) * a.n, device='cuda')[:, None], a.part, k)
obs = env._observe(); up = torch.ones(N, dtype=torch.bool, device='cuda'); z = lambda: torch.zeros(N, device='cuda')
load, solo, other, few, pain, tot, dist, n_ = z(), z(), z(), z(), z(), z(), z(), z()
down_ = torch.zeros(N, dtype=torch.bool, device='cuda'); side = 1 if a.part.endswith('R') else 0
with torch.no_grad():
    for t in range(int(a.secs * 60)):
        env.cmd[:] = torch.tensor([a.speed, 0.0, 0.0], device='cuda'); env.still[:] = 0; env.depth[:] = 0; env.lean[:] = 0; env.tcmd[:] = 10 ** 6
        yaw = env._heading()[0]; env.cmd[:, 2] = (-1.5 * yaw).clamp(-1, 1)
        obs, rew, done, info = env.step(agent.actor(norm(obs[:, :s['obs']])))
        down_ |= up & info['fell'].bool(); up &= ~done; m = up & (t >= 120); f = m.float()  # (the end of its tile reached: no longer counted, and not a fall)
        ld = env.load; load += f * ld[:, side]; solo += f * (ld[:, side] > 0.99); other += f * (ld[:, 1 - side] > 0.99); few += f * (env.load_ema[:, side] < PAIN['least'])
        pain += f * env.pain_now; tot += f * rew; dist += f * torch.hypot(env.qvel[:, 0], env.qvel[:, 2]) / 60; n_ += f
print(f'{a.ckpt}: {a.part} hurt, told {a.speed} m/s, carrying {a.arm}; {a.n} walkers a row, {a.secs:g} s (the first 2 not counted)')
print(f'{"strength":>8s} {"goes m/s":>9s} {"on it":>7s} {"alone":>7s} {"other alone":>12s} {"too little":>11s} {"fell":>6s} {"pain":>6s} {"reward":>7s}')
for c, k in enumerate(ks):
    i = cell == c; d = n_[i].sum().clamp_min(1); g = lambda x: float(x[i].sum() / d)
    print(f'{k:8.0%} {g(dist) * 60:9.2f} {g(load):7.0%} {g(solo):7.0%} {g(other):12.0%} {g(few):11.0%} {float(down_[i].float().mean()):6.0%} {g(pain):6.2f} {g(tot):7.2f}')

"""How a walker checkpoint (bodygym/walkppo.py) shoots: on the flat, each weapon standing still and walking 0.8 m/s, a
shot asked for at a new aim every 3 s (within 60 degrees either side of the heading and 20 up or down), at each
tolerance (the angle the target covers, rad: 0.2 a 25 cm target at 1.2 m, 0.02 at 12 m). Per cell: shots a second, the
share that hit, hits a second, the share of targets hit at all and the time to the first hit on those, the aim's mean
error, and shots a second with none asked for (the last 3 s: the request dropped).
    python -m bodygym.walkshoot runs/walk10/latest.pt [--n 64] [--recoil 1.8]   (from gym/)"""
import argparse
import math

import torch

from .walkgpu import WalkGpuEnv, DT
from .walkppo import Agent
from .ppo_mj import TorchNorm
from .mjgpu import qrot

ap = argparse.ArgumentParser()
ap.add_argument('ckpt')
ap.add_argument('--n', type=int, default=64)
ap.add_argument('--recoil', type=float, default=-1, help="each gun's recoil (the class's own by default: rifle 1.8, pistol 1.5)")
a = ap.parse_args()

s = torch.load(a.ckpt, map_location='cuda', weights_only=False)
agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); agent.load_state_dict(s['agent'])
norm = TorchNorm(s['obs'], 'cuda'); norm.load(s['norm'])
TOLS = [0.2, 0.1, 0.05, 0.02]
CELLS = [(w, v, t) for w in ('rifle', 'pistol') for v in (0.0, 0.8) for t in TOLS]
K, n = len(CELLS), a.n
env = WalkGpuEnv(n=K * n, stage=2, terrain=False); env.set_stage(2, 0.0); env.energy_k = 1.0
env.like(s['stage']); env.st = dict(env.st, armed=1.0); env.hold_tol = True
from . import gunset; G = gunset.fix(env, s['stage']); print('gun:', G or 'the old one')
c = torch.tensor([[v, 0.0, 0.0] for _, v, _ in CELLS], device='cuda').repeat_interleave(n, 0)
tol = torch.tensor([t for _, _, t in CELLS], device='cuda').repeat_interleave(n, 0)
gen = torch.Generator(device='cuda'); gen.manual_seed(7)


def hold(want):
    env.cmd[:] = c; env.still[:] = (c.abs().sum(-1) == 0).float(); env.depth[:] = 0; env.tcmd[:] = 10 ** 6
    env.freq[:] = 0.75 + 0.2 * c[:, 0]
    env.taim[:] = 10 ** 6; env.twant[:] = 10 ** 6; env.tol[:] = tol; env.want[:] = want


def aims():
    N = env.n
    ya = (torch.rand(N, device='cuda', generator=gen) * 2 - 1) * math.pi / 3; pa = (torch.rand(N, device='cuda', generator=gen) * 2 - 1) * math.pi / 9
    _, yq = env._heading()
    env.aimw[:] = qrot(yq, torch.stack([ya.sin() * pa.cos(), pa.sin(), -ya.cos() * pa.cos()], -1))


obs = env.reset()
for k, (w, _, _) in enumerate(CELLS):
    env.arm(slice(k * n, (k + 1) * n), w, recoil=None if a.recoil < 0 else a.recoil)
hold(True); aims()
obs = env._observe(noise=False)
z = lambda: torch.zeros(K * n, device='cuda')
shots, hits, err, unasked, first, got, targets, falls = z(), z(), z(), z(), z(), z(), z(), z()
since = z(); hit_yet = torch.zeros(K * n, dtype=torch.bool, device='cuda')
T_ON, T_OFF, EVERY = int(15 / DT), int(3 / DT), int(3 / DT)
with torch.no_grad():
    for t in range(T_ON + T_OFF):
        on = t < T_ON
        if on and t % EVERY == 0:
            if t: aims()
            targets += 1; since.zero_(); hit_yet.zero_()
        hold(on)
        obs, rew, done, info = env.step(agent.actor(norm(obs[:, :s['obs']])))
        falls += info['fell'].float()
        if done.any():  # (a fallen walker starts again, armed as it was)
            for k, (w, _, _) in enumerate(CELLS):
                i = done[k * n:(k + 1) * n].nonzero().squeeze(-1) + k * n
                if i.numel(): env.arm(i, w, recoil=None if a.recoil < 0 else a.recoil)
        f, h = info['fire'].float(), info['hit']
        if on:
            shots += f; hits += h.float(); err += info['e_shot']
            new = h & ~hit_yet
            first += torch.where(new, since, torch.zeros_like(since)); got += new.float(); hit_yet |= h
            since += DT
        else:
            unasked += f
print(f'{a.ckpt}: a shot asked for at a new aim every 3 s for 15 s, then none for 3 s; {n} walkers a row'
      + ('' if a.recoil < 0 else f'; recoil {a.recoil}'))
print(f'{"weapon":7s} {"moving":>7s} {"within":>7s} | {"shots/s":>7s} {"hit":>5s} {"hits/s":>6s} {"targets hit":>11s} {"first hit":>9s} {"aim err":>7s} {"unasked/s":>9s} {"falls":>5s}')
for k, (w, v, tl) in enumerate(CELLS):
    sl = slice(k * n, (k + 1) * n)
    S, H = float(shots[sl].sum()), float(hits[sl].sum())
    print(f'{w:7s} {v:5.1f}   {tl * 180 / math.pi:5.1f}d  | {S / n / 15:7.2f} {H / max(S, 1):5.0%} {H / n / 15:6.2f} {float(got[sl].sum() / targets[sl].sum()):11.0%} '
          f'{float(first[sl].sum() / got[sl].sum().clamp_min(1)):8.2f}s {float(err[sl].mean()) / T_ON * 180 / math.pi:6.1f}d {float(unasked[sl].sum()) / n / 3:9.2f} {float(falls[sl].mean()):5.2f}')

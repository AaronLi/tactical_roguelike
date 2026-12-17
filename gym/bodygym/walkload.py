"""How hard a walker checkpoint works each joint: walkers told a fixed speed, no help, the policy's mean action, and
for each actuated joint over the last seconds: its mean torque against its limit, the share of time at the limit,
its share of the body's positive mechanical work, and its mean speed. (A hinge's torque is its one number; a ball's,
the size of its torque vector.)
    python -m bodygym.walkload runs/walk2_m2a/model.pt [--speeds 0.8,1.2] [--seconds 8] [--n 256]"""
import argparse

import numpy as np
import torch

from .walksetup import make_env
from .walkgpu import STAGES, DT, STEP
from .walkppo import Agent
from .ppo_mj import TorchNorm

ap = argparse.ArgumentParser()
ap.add_argument('ckpt')
ap.add_argument('--speeds', default='0.8,1.2')
ap.add_argument('--seconds', type=float, default=8)
ap.add_argument('--n', type=int, default=256)
a = ap.parse_args()
s = torch.load(a.ckpt, map_location='cuda', weights_only=False)
for v in [float(x) for x in a.speeds.split(',')]:
    env = make_env(s['stage'], a.n, terrain=False, **(dict(armed=0.0) if 'armed' in STAGES[s['stage']] else {}))
    agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); agent.load_state_dict(s['agent'])
    norm = TorchNorm(s['obs'], 'cuda'); norm.load(s['norm'])
    env.reset()
    env.kps.fill_(1); env.fs.fill_(1)
    env.cmd[:] = torch.tensor([v, 0.0, 0.0], device='cuda'); env.still.zero_(); env.freq[:] = env.stride(env.cmd); env.tcmd[:] = 10 ** 6
    obs = env._observe(noise=False)
    nh, nb = len(env.H), len(env.B)
    acc = {k: torch.zeros(nh + nb, device='cuda') for k in ('tau', 'sat', 'work', 'spd')}
    cnt, falls = 0, 0
    T = int(a.seconds / DT)
    with torch.no_grad():
        for t in range(T):
            obs, rew, done, info = env.step(agent.actor(norm(obs[:, :s["obs"]])))
            falls += int(info['fell'].sum())
            if done.any():
                env.cmd[:] = torch.tensor([v, 0.0, 0.0], device='cuda'); env.still.zero_(); env.freq[:] = env.stride(env.cmd); env.tcmd[:] = 10 ** 6
                obs = env._observe(noise=False)
            if t < T // 4: continue  # (settled first)
            qf, qv = env.qfrc, env.qvel
            th, wh = qf[:, env.H_da], qv[:, env.H_da]
            tb, wb = qf[:, env.B_da], qv[:, env.B_da]
            tau = torch.cat([th.abs(), tb.norm(dim=-1)], -1)
            lim = torch.cat([env.S['fh'], env.S['fb']], -1)
            acc['tau'] += (tau / lim).mean(0); acc['sat'] += (tau > 0.98 * lim).float().mean(0)
            acc['work'] += torch.cat([(th * wh).clamp_min(0), (tb * wb).sum(-1).clamp_min(0)], -1).mean(0)
            acc['spd'] += torch.cat([wh.abs(), wb.norm(dim=-1)], -1).mean(0)
            cnt += 1
    names = [env.J[i]['name'] for i in env.H] + [env.J[i]['name'] for i in env.B]
    lim0 = [env.J[i]['f'] for i in env.H] + [env.J[i]['f'] for i in env.B]
    r = {k: (x / cnt).cpu().numpy() for k, x in acc.items()}
    wsum = r['work'].sum()
    print(f'\ntold {v} m/s, {a.n} walkers, {a.seconds:.0f} s (the last {a.seconds * 0.75:.0f}), falls {falls}')
    print(f'{"joint":10s} {"limit":>6s} {"|tau|/limit":>12s} {"at limit":>9s} {"work share":>11s} {"speed":>8s}')
    order = np.argsort(-r['work'])
    for i in order:
        print(f'{names[i]:10s} {lim0[i]:6.0f} {r["tau"][i]:12.2f} {r["sat"][i]:9.0%} {r["work"][i] / wsum:11.0%} {r["spd"][i]:7.2f}r/s')

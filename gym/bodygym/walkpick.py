"""Picking up, measured (stage 19, bodygym/walkgpu.py): unarmed walkers on the flat, standing, told a point and a hand
every 8 s (5 s to do it) through three rounds: how many pick it up (the palm within 6 cm for 0.2 s) and how fast, by
the point's height; how close the palm gets when it fails; falls while asked and in the 3 s after; the pelvis's height
1.7 s after (stood again: 0.9 m).
    python -m bodygym.walkpick runs/walk26/latest.pt   (from gym/)"""
import sys

import torch

from .walkgpu import WalkGpuEnv, DT
from .walkppo import Agent
from .ppo_mj import TorchNorm

s = torch.load(sys.argv[1], map_location='cuda', weights_only=False)
agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); agent.load_state_dict(s['agent'])
norm = TorchNorm(s['obs'], 'cuda'); norm.load(s['norm'])
N = 1024; dv = 'cuda'
env = WalkGpuEnv(n=N, graphs=False, stage=s['stage'], terrain=False); env.set_stage(s['stage'], 0.0); env.energy_k = 1.0; env.hold = True; env.pick_auto = False
torch.manual_seed(5); obs = env.reset(); env.arm(list(range(N)), 'none'); obs = env._observe(noise=False)
BANDS = ((0.04, 0.15, 'on the ground (4-15 cm)'), (0.15, 0.5, '15-50 cm'), (0.5, 0.8, '50-80 cm'), (0.8, 1.1, '80-110 cm'))
band = torch.arange(N, device=dv) % len(BANDS)
lo = torch.tensor([b[0] for b in BANDS], device=dv)[band]; hi = torch.tensor([b[1] for b in BANDS], device=dv)[band]
ROUND, ASK = int(8 / DT), int(5 / DT)
asked = torch.zeros(len(BANDS)); got = torch.zeros(len(BANDS)); times = [[] for _ in BANDS]; closest = [[] for _ in BANDS]; falls_ask = falls_after = 0; after_h = []
t0 = torch.zeros(N, device=dv); best = torch.full((N,), 9.0, device=dv); live = torch.zeros(N, dtype=torch.bool, device=dv)
with torch.no_grad():
    for t in range(3 * ROUND):
        ph = t % ROUND
        env.cmd[:] = 0; env.still[:] = 1; env.tcmd[:] = 10 ** 6; env.depth[:] = torch.where(env.pick, env.pick_depth, torch.zeros_like(env.depth)); env.lean[:] = 0; env.push_next[:] = 10 ** 9
        if ph == 60:
            hand = torch.where(torch.rand(N, device=dv) < 0.5, -1.0, 1.0); th = (torch.rand(N, device=dv) * 1.7 - 0.3) * hand; r = 0.25 + 0.35 * torch.rand(N, device=dv)
            hgt = lo + (hi - lo) * torch.rand(N, device=dv)
            env.ask_pick(torch.ones(N, dtype=torch.bool, device=dv), hand, torch.stack([r * th.sin(), hgt, -r * th.cos()], -1), secs=5)
            live[:] = True; best[:] = 9.0; obs = env._observe(noise=False)
            for b in range(len(BANDS)): asked[b] += int((band == b).sum())
        obs, rew, done, info = env.step(agent.actor(norm(obs[:, :s['obs']])))
        g = env.pick_got > 0
        best = torch.where(env.pick, torch.minimum(best, env.pick_d), best)
        for b in range(len(BANDS)):
            m = g & (band == b); got[b] += int(m.sum())
            if m.any(): times[b].append(torch.full((int(m.sum()),), (ph - 60) * DT))
        if ph == 60 + ASK + 2:
            for b in range(len(BANDS)):
                m = live & (band == b); closest[b].append(best[m].cpu())
        live = live & ~g
        if ph == 60 + ASK + 100: after_h.append(env.qpos[:, 1].cpu())
        if done.any(): env.arm(done.nonzero().squeeze(-1).tolist(), 'none')
        if done.any():
            f = int(info['fell'].sum())
            if 60 <= ph < 60 + ASK: falls_ask += f
            else: falls_after += f
            live = live & ~done; obs = env._observe(noise=False)
print(f'{sys.argv[1]} (stage {s["stage"]}): {N} unarmed walkers standing on the flat, 3 requests each, 5 s to pick up')
for b, (_, _, nm) in enumerate(BANDS):
    tt = torch.cat(times[b]) if times[b] else torch.zeros(1); cc = torch.cat(closest[b]) if closest[b] else torch.zeros(1)
    print(f'  {nm:24s}: picked up {100 * got[b] / asked[b]:.0f}% of {int(asked[b])}; in {float(tt.median()):.1f} s (median; 9 in 10: {float(tt.quantile(0.9)):.1f}); not picked up: the palm got to {100 * float(cc.median()):.0f} cm (median)')
print(f'  falls while asked {falls_ask}, otherwise {falls_after}, of {3 * N} requests; the pelvis 1.7 s after: {float(torch.cat(after_h).median()):.2f} m (median), under 0.8 m: {100 * float((torch.cat(after_h) < 0.8).float().mean()):.0f}%')

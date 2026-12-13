import math, sys, torch
from bodygym.walkgpu import WalkGpuEnv, DT
from bodygym.walkppo import Agent
from bodygym.ppo_mj import TorchNorm
from bodygym.mjgpu import qrot
s = torch.load(sys.argv[1], map_location='cuda', weights_only=False)
agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); agent.load_state_dict(s['agent'])
norm = TorchNorm(s['obs'], 'cuda'); norm.load(s['norm'])
CELLS = [(w, v, sd, want) for w in ('none', 'rifle', 'pistol') for v, sd in ((0.8, 0.0), (1.2, 0.0), (0.0, 0.5), (-0.6, 0.0), (-0.1, 0.0), (0.0, 0.0)) for want in ((0,) if w == 'none' else (0, 1))]; n = 48; K = len(CELLS)
env = WalkGpuEnv(n=K * n, stage=2, terrain=False); env.set_stage(2, 0.0); env.energy_k = 1.0; env.like(s['stage']); env.st = dict(env.st, armed=1.0, covshare=0.0)  # (no walker put at cover: armed1 and armed2 read 0.5 m/s told 0.8 with 4 in 10 there); env.hold_tol = True
from . import gunset; G = gunset.fix(env, s['stage']); print('gun:', G or 'the old one')
rep = lambda xs: torch.tensor(xs, device='cuda').repeat_interleave(n, 0)
c = rep([[v, sd, 0.0] for _, v, sd, _ in CELLS]); wt = rep([w for *_, w in CELLS]).bool()
gen = torch.Generator(device='cuda'); gen.manual_seed(5)
def hold():
    env.cmd[:] = c; env.still[:] = (c.abs().sum(-1) == 0).float(); env.depth[:] = 0; env.lean[:] = 0; env.tcmd[:] = 10 ** 6; env.freq[:] = env.stride(c * torch.tensor([1.0, 1.0, 0.0], device=c.device)); env.taim[:] = 10 ** 6; env.twant[:] = 10 ** 6; env.want[:] = wt & env.armed; env.tol[:] = 0.06
def aims():
    N = env.n; ya = (torch.rand(N, device='cuda', generator=gen) * 2 - 1) * 0.7; pa = (torch.rand(N, device='cuda', generator=gen) * 2 - 1) * 0.17
    env.aimw[:] = qrot(env._heading()[1], torch.stack([ya.sin() * pa.cos(), pa.sin(), -ya.cos() * pa.cos()], -1))
def arm(idx_of):
    for k, (w, *_) in enumerate(CELLS):
        i = idx_of(k)
        if i.numel(): env.arm(i, w)
obs = env.reset(); arm(lambda k: torch.arange(k * n, (k + 1) * n, device='cuda')); hold(); aims(); obs = env._observe(noise=False)
z = lambda: torch.zeros(K * n, device='cuda'); shots, hits, falls, along = z(), z(), z(), z()
T = int(12 / DT); T0 = int(2 / DT)
with torch.no_grad():
    for t in range(T):
        if t % 180 == 0 and t: aims()
        hold(); prev = env.qpos[:, [0, 2]].clone(); yq = env._heading()[1]
        f = qrot(yq, torch.tensor([0.0, 0, -1], device='cuda').expand(K * n, 3)); r = qrot(yq, torch.tensor([1.0, 0, 0], device='cuda').expand(K * n, 3))
        obs, rew, done, inf = env.step(agent.actor(norm(obs[:, :s['obs']])))
        falls += inf['fell'].float(); shots += inf['fire'].float(); hits += inf['hit'].float()
        if done.any(): arm(lambda k: done[k * n:(k + 1) * n].nonzero().squeeze(-1) + k * n)
        if t >= T0:
            d2 = env.qpos[:, [0, 2]] - prev; ok = d2.norm(dim=-1) < 0.2
            cd = c[:, 0:1] * f[:, [0, 2]] + c[:, 1:2] * r[:, [0, 2]]; cn = cd.norm(dim=-1)
            u = torch.where(cn[:, None] > 0, cd / cn.clamp_min(1e-6)[:, None], f[:, [0, 2]])
            along += torch.where(ok, (d2 * u).sum(-1), torch.zeros_like(cn))
print('weapon told fwd side | shot asked | speed the way told m/s (told; standing: forward creep) | shots/s | hit | falls in 12 s')
for k, (w, v, sd, want) in enumerate(CELLS):
    sl = slice(k * n, (k + 1) * n); S = float(shots[sl].sum())
    print(f'{w:6s} {v:4.1f} {sd:3.1f} | {want} | {float(along[sl].mean()) / ((T - T0) * DT):5.2f} ({math.hypot(v, sd):3.1f}) | {S / n / 12:5.2f} | {float(hits[sl].sum()) / max(S, 1):4.0%} | {float(falls[sl].mean()):4.2f}')

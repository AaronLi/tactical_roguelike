"""How a checkpoint follows a turn told with a speed (the path follower of walkgpu's _scenario tells both): the turn rate and
the speed it goes, by weapon (a rifle carried, not ready). python -m bodygym.walkturn runs/X/latest.pt   (from gym/)"""
import math, sys, torch
from bodygym.walkgpu import WalkGpuEnv, DT
from bodygym.walkppo import Agent
from bodygym.ppo_mj import TorchNorm
s = torch.load(sys.argv[1], map_location='cuda', weights_only=False)
agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); agent.load_state_dict(s['agent'])
norm = TorchNorm(s['obs'], 'cuda'); norm.load(s['norm'])
CELLS = [(w, v, tr) for w in ('none', 'rifle') for v, tr in ((0.0, 1.0), (0.4, 1.0), (1.0, 1.0), (1.0, 0.5), (1.5, 0.5), (2.3, 0.5), (2.3, 0.25), (2.3, -0.5))]; n = 32; K = len(CELLS)
env = WalkGpuEnv(n=K * n, stage=2, terrain=False); env.set_stage(2, 0.0); env.energy_k = 1.0; env.like(s['stage']); env.st = dict(env.st, armed=1.0, covshare=0.0)
from . import gunset; G = gunset.fix(env, s['stage']); print('gun:', G or 'the old one')
rep = lambda xs: torch.tensor(xs, device='cuda').repeat_interleave(n, 0)
c = rep([[v, 0.0, tr] for _, v, tr in CELLS])
def hold():
    env.cmd[:] = c; env.still[:] = 0.0; env.depth[:] = 0; env.lean[:] = 0; env.tcmd[:] = 10 ** 6; env.freq[:] = env.stride(c * torch.tensor([1.0, 1.0, 0.0], device=c.device)); env.taim[:] = 10 ** 6; env.twant[:] = 10 ** 6; env.want[:] = False; env.ready[:] = False; env.tready[:] = 10 ** 6
def arm(idx_of):
    for k, (w, *_) in enumerate(CELLS):
        i = idx_of(k)
        if i.numel(): env.arm(i, w)
obs = env.reset(); arm(lambda k: torch.arange(k * n, (k + 1) * n, device='cuda')); hold(); obs = env._observe(noise=False)
z = lambda: torch.zeros(K * n, device='cuda'); falls, turned, went, cnt = z(), z(), z(), z()
T = int(10 / DT); T0 = int(2 / DT)
with torch.no_grad():
    for t in range(T):
        hold(); y0 = env._heading()[0].clone(); p0 = env.qpos[:, [0, 2]].clone()
        obs, rew, done, inf = env.step(agent.actor(norm(obs[:, :s['obs']])))
        falls += inf['fell'].float()
        if done.any(): arm(lambda k: done[k * n:(k + 1) * n].nonzero().squeeze(-1) + k * n)
        if t >= T0:
            dy = (env._heading()[0] - y0 + math.pi) % (2 * math.pi) - math.pi; ok = ~done
            turned += torch.where(ok, dy, torch.zeros_like(dy)); went += torch.where(ok, (env.qpos[:, [0, 2]] - p0).norm(dim=-1), torch.zeros_like(dy)); cnt += ok.float()
print(sys.argv[1], '| weapon | told m/s, rad/s | goes m/s | turns rad/s | falls a walker in 10 s')
for k, (w, v, tr) in enumerate(CELLS):
    sl = slice(k * n, (k + 1) * n); sec = float(cnt[sl].sum()) * DT
    print(f'{w:6s} | {v:3.1f} {tr:+.2f} | {float(went[sl].sum()) / sec:4.2f} | {float(turned[sl].sum()) / sec:+.2f} | {float(falls[sl].mean()):4.2f}')

"""Cover, measured (stage 28): by the kind of cover and its side, a shot asked and not. python -m bodygym.walkcover CKPT [N]"""
import sys, torch
from .walkgpu import WalkGpuEnv
from .walkppo import Agent
from .ppo_mj import TorchNorm
s = torch.load(sys.argv[1], map_location='cuda', weights_only=False)
agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); agent.load_state_dict(s['agent']); agent.bern = 1
N = int(sys.argv[2]) if len(sys.argv) > 2 else 1024; env = WalkGpuEnv(n=N, seed=3, stage=28, graphs=False, terrain=False); env.set_stage(28, 0.0); env.energy_k = 1.0; env.hold = True; env.pick_auto = False
from . import gunset; G = gunset.fix(env, s['stage']); print('gun:', G or 'the old one')
import os; LOW = float(os.environ.get('CROUCH', 0))  # (CROUCH=0.5-1: every corner peeked from that crouch, hidden and out, the stage's cornerlow at one depth)
norm = TorchNorm(env.OBS, 'cuda'); norm.load(s['norm']); obs = env.reset(); A = {}; falls = 0
def add(k, m, x):
    a = A.setdefault(k, [0.0, 0]); a[0] += float(x[m].sum()); a[1] += int(m.sum())
with torch.no_grad():
    for t in range(1300):
        if LOW: env.cov_low[:] = LOW
        obs, rew, done, info = env.step(agent.actor(norm(obs[:, :s['obs']])))
        if t < 60: continue
        falls += int(info['fell'].sum())
        f = env.cov_f; r = torch.stack([-f[:, 2], torch.zeros(N, device='cuda'), f[:, 0]], -1); lat = ((env.qpos[:, 0:3] - env.cov_o) * r).sum(-1) * env.cov_side
        for kn, b in (('corner, open right', (env.cov_kind == 1) & (env.cov_side > 0)), ('corner, open left', (env.cov_kind == 1) & (env.cov_side < 0)), ('low wall', env.cov_kind == 2)):
            b = b & env.armed; late = env.cov_since > 60
            add(kn + ' | hidden 1 s on: seen of it', b & ~env.want & late, env.cov_expo); add(kn + ' | shot asked 1 s on: clear to shoot', b & env.want & late, env.cov_clear.float())
            add(kn + ' | shot asked 1 s on: seen of it but the head', b & env.want & late, env.cov_x); add(kn + ' | through the wall, cm (deepest point)', b, env.cov_pen * 100)
            add(kn + ' | pelvis toward the open side, m: hidden', b & ~env.want & late, lat); add(kn + ' | pelvis toward the open side, m: shot asked', b & env.want & late, lat); add(kn + ' | pelvis height, m: hidden', b & ~env.want & late, env.qpos[:, 1]); add(kn + ' | pelvis height, m: shot asked', b & env.want & late, env.qpos[:, 1])
print(sys.argv[1], 'falls', falls, 'in', N, 'x 20 s')
for k, (a, c) in A.items(): print(f'  {k:62s} {a / max(c, 1):.2f}')

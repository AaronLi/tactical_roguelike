import math, sys, torch, mujoco
from bodygym.walkgpu import WalkGpuEnv, DT, LEAN
from bodygym.walkppo import Agent
from bodygym.ppo_mj import TorchNorm
from bodygym.mjgpu import qrot, qconj, rotvec
s = torch.load(sys.argv[1], map_location='cuda', weights_only=False)
agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); agent.load_state_dict(s['agent'])
norm = TorchNorm(s['obs'], 'cuda'); norm.load(s['norm'])
CELLS = [(w, v, d, l) for w in ('none', 'rifle', 'pistol') for v in (0.0, 0.8) for d, l in ((0.0, 0.0), (0.5, 0.0), (1.0, 0.0), (0.0, 1.0), (0.0, -1.0), (1.0, 1.0))]; n = 32; K = len(CELLS)
env = WalkGpuEnv(n=K * n, stage=2, terrain=False); env.set_stage(2, 0.0); env.energy_k = 1.0; env.like(s['stage']); env.st = dict(env.st, armed=1.0)
rep = lambda xs: torch.tensor(xs, device='cuda').repeat_interleave(n, 0)
c = rep([[v, 0.0, 0.0] for _, v, _, _ in CELLS]); dep = rep([d for _, _, d, _ in CELLS]); ln = rep([l for *_, l in CELLS])
def hold():
    env.cmd[:] = c; env.still[:] = (c.abs().sum(-1) == 0).float(); env.depth[:] = dep; env.lean[:] = ln; env.tcmd[:] = 10 ** 6; env.freq[:] = 0.75 + 0.2 * c[:, 0]; env.taim[:] = 10 ** 6; env.twant[:] = 10 ** 6; env.want[:] = False
    env.aimw[:] = qrot(env._heading()[1], torch.tensor([0.0, 0.0, -1.0], device='cuda').expand(K * n, 3))
def arm(idx_of):
    for k, (w, *_) in enumerate(CELLS):
        i = idx_of(k)
        if i.numel(): env.arm(i, w)
m = env.mjm; qa = lambda nm: int(m.jnt_qposadr[mujoco.mj_name2id(m, mujoco.mjtObj.mjOBJ_JOINT, nm)])
obs = env.reset(); arm(lambda k: torch.arange(k * n, (k + 1) * n, device='cuda')); hold(); obs = env._observe(noise=False)
acc = torch.zeros(6, K * n, device='cuda'); falls = torch.zeros(K * n, device='cuda'); cnt = 0
def up(body): return qrot(qconj(env._heading()[1]), qrot(env.xquat[:, env.bid[body]], env.ey.expand(K * n, 3)))
with torch.no_grad():
    for t in range(int(9 / DT)):
        hold(); obs, rew, done, inf = env.step(agent.actor(norm(obs[:, :s['obs']])))
        falls += inf['fell'].float()
        if done.any(): arm(lambda k: done[k * n:(k + 1) * n].nonzero().squeeze(-1) + k * n)
        if t > 240:
            acc[0] += env.xpos[:, env.bid['pelvis'], 1]; u = up('chest'); acc[1] += torch.atan2(u[:, 0], u[:, 1])
            p = up('pelvis'); acc[2] += torch.atan2(-p[:, 2], p[:, 1]); acc[3] += rotvec(env.qpos[:, qa('chest'):qa('chest') + 4])[:, 0]
            for i, sd in enumerate('LR'):
                q = env.qpos[:, qa('uarm' + sd):qa('uarm' + sd) + 4]; q = q * torch.where(q[:, :1] < 0, -1.0, 1.0); acc[4 + i] += 2 * torch.atan2(q[:, 2], q[:, 0])
            cnt += 1
print('weapon speed crouch lean | pelvis m (told) | chest lean deg (told) | pelvis tipped fwd deg | chest joint back deg | arm twist L, R deg | falls')
d = 57.3
for k, (w, v, dp, l) in enumerate(CELLS):
    sl = slice(k * n, (k + 1) * n); x = [float(acc[i, sl].mean()) / cnt for i in range(6)]
    print(f'{w:6s} {v:3.1f} {dp:3.1f} {l:4.1f} | {x[0]:4.2f} ({0.90 - 0.38 * dp:4.2f}) | {x[1] * d:5.1f} ({LEAN * l * d:5.1f}) | {x[2] * d:5.1f} | {x[3] * d:5.1f} | {x[4] * d:5.0f}, {x[5] * d:4.0f} | {float(falls[sl].mean()):4.2f}')

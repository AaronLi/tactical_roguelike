"""The gait, measured: unarmed walkers on the flat told a speed each, after 5 s: the speed made, the share of the time
both feet are off the ground and both down, steps a second (and the clock's), the step's length, the pelvis's rise and
fall, the pitch forward of pelvis, chest and head, falls.
    python -m bodygym.walkgait runs/run1/latest.pt [stage] [speeds] [--arm rifle|pistol]   (from gym/)
--arm: every walker carries that gun lowered, no shot asked for (the stage's carry), no cover given."""
import sys, torch
ARM = sys.argv.pop(sys.argv.index('--arm') + 1) if '--arm' in sys.argv else 'none'
if '--arm' in sys.argv: sys.argv.remove('--arm')
from .walkgpu import WalkGpuEnv, DT, qconj
from .walkppo import Agent
from .ppo_mj import TorchNorm
from .mjgpu import qrot
s = torch.load(sys.argv[1], map_location='cuda', weights_only=False); stage = int(sys.argv[2]) if len(sys.argv) > 2 else s['stage']
agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); agent.load_state_dict(s['agent'])
norm = TorchNorm(s['obs'], 'cuda'); norm.load(s['norm']); dv = 'cuda'
V = [float(x) for x in sys.argv[3].split(',')] if len(sys.argv) > 3 else [0.8, 1.5, 2.0, 2.5, 3.0]; n = 48; N = n * len(V)
env = WalkGpuEnv(n=N, graphs=False, stage=stage, terrain=False); env.set_stage(stage, 0.0); env.energy_k = 1.0; env.hold = True; env.pick_auto = False
from . import gunset; G = gunset.fix(env, s['stage']); print('gun:', G or 'the old one')
if ARM != 'none': env.st = dict(env.st, carry=1.0, covshare=0.0)
torch.manual_seed(5); obs = env.reset(); env.arm(list(range(N)), ARM); print('butt after arm', [round(float(x), 3) for x in env.g_butt[:3]])
if __import__('os').environ.get('REFIT'): env._gunfit(torch.arange(N, device=dv)); print('butt refit', [round(float(x), 3) for x in env.g_butt[:3]])
obs = env._observe(noise=False)
v = torch.tensor(V, device=dv).repeat_interleave(n); B = env.bid; z = lambda: torch.zeros(N, device=dv)
fl, dbl, td, sp, fq, falls = z(), z(), z(), z(), z(), z(); cnt = 0; prev = None; pit = {k: z() for k in ('pelvis', 'chest', 'neck')}; ph = []
with torch.no_grad():
    for t in range(int(15 / DT)):
        env.cmd[:] = 0; env.cmd[:, 0] = v; env.cmd[:, 2] = float(__import__('os').environ.get('TURN', 0)); env.still[:] = 0; env.tcmd[:] = 10 ** 6; env.depth[:] = 0; env.lean[:] = 0; env.push_next[:] = 10 ** 9
        if not env.st.get('gait'): env.freq[:] = env.stride(env.cmd)
        obs, rew, done, info = env.step(agent.actor(norm(obs[:, :s['obs']])))
        down = env._feet()[0] < 0.02
        if t > int(5 / DT):
            falls += info['fell'].float(); fl += (~down).all(-1).float(); dbl += down.all(-1).float(); sp += env.qvel[:, [0, 2]].norm(dim=-1); cnt += 1; fq += env.freq
            if prev is not None: td += (down & ~prev).float().sum(-1)
            iy = qconj(env._heading()[1])
            for k in pit:
                u = qrot(iy, qrot(env.xquat[:, B[k]], env.ey.expand(N, 3))); pit[k] += torch.rad2deg(torch.atan2(-u[:, 2], u[:, 1]))
            ph.append(env.qpos[:, 1].clone())
        prev = down.clone()
ph = torch.stack(ph); T = cnt * DT
print(sys.argv[1], 'stage', stage, 'carrying: ' + ARM)
print('told | goes | both feet off | both down | steps/s (clock) | step | pelvis rise and fall | pitch forward: pelvis, chest, head | falls of', n, 'in 10 s')
for i, x in enumerate(V):
    k = slice(i * n, (i + 1) * n); spd = float(sp[k].mean() / cnt); cad = float(td[k].mean() / T)
    print(f'{x:.1f} | {spd:.2f} m/s | {100 * float(fl[k].mean()) / cnt:.0f}% | {100 * float(dbl[k].mean()) / cnt:.0f}% | {cad:.2f} ({2 * float(fq[k].mean()) / cnt:.2f}) | {spd / max(cad, 1e-6):.2f} m | {100 * float((ph[:, k].quantile(0.95, 0) - ph[:, k].quantile(0.05, 0)).median()):.1f} cm | {float(pit["pelvis"][k].mean()) / cnt:.0f}, {float(pit["chest"][k].mean()) / cnt:.0f}, {float(pit["neck"][k].mean()) / cnt:.0f} deg | {int(falls[k].sum())}')

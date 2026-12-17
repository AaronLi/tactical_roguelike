"""How a checkpoint turns and holds itself: turn rates on the spot and walking, the chest's and head's tilt, the stance's height.
python -m bodygym.walkstance runs/X/latest.pt [...]   (from gym/)
pitch: forward +, degrees; lean: to its right +; wander: the turn rate's spread; 90: seconds from told to 90 degrees round (the half's; - never)"""
import math, sys, torch, mujoco
from bodygym.walkgpu import WalkGpuEnv, DT
from bodygym.walkppo import Agent
from bodygym.ppo_mj import TorchNorm
from bodygym.mjgpu import qrot, qconj
from . import gunset
W_ = (('none', False), ('rifle', False), ('rifle', True))
C_ = ((0.0, 0.0), (1.0, 0.0), (2.5, 0.0), (0.0, 1.0), (0.0, -1.0), (0.0, 1.5), (0.0, 2.5), (0.0, -2.5), (0.0, 4.0), (1.0, 1.0), (1.0, 1.5), (1.0, 2.5), (1.0, -2.5))
CELLS = [(w, r, v, tr) for w, r in W_ for v, tr in C_ if not (r and v > 1.8)]; n = 32; K = len(CELLS)
rep = lambda xs: torch.tensor(xs, device='cuda').repeat_interleave(n, 0)
def run(path):
    s = torch.load(path, map_location='cuda', weights_only=False)
    agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); agent.load_state_dict(s['agent'])
    norm = TorchNorm(s['obs'], 'cuda'); norm.load(s['norm'])
    env = WalkGpuEnv(n=K * n, graphs=False, stage=s['stage'], terrain=False); env.set_stage(s['stage'], 0.0); env.energy_k = 1.0; env.hold = True; env.pick_auto = False; gunset.fix(env, s['stage']); env.st = dict(env.st, covshare=0.0, carry=0.0)
    ids = [mujoco.mj_name2id(env.mjm, mujoco.mjtObj.mjOBJ_BODY, b) for b in ('pelvis', 'chest', 'neck')]
    tv = rep([v for _, _, v, _ in CELLS]); tt = rep([t for *_, t in CELLS]); rd = rep([r for _, r, _, _ in CELLS])
    def hold(t):
        tr = tt if t * DT >= 2 else torch.zeros_like(tt); c = torch.stack([tv, torch.zeros_like(tv), tr], -1)
        env.cmd[:] = c; env.still[:] = (c.abs().sum(-1) == 0).float(); env.depth[:] = 0; env.lean[:] = 0; env.tcmd[:] = 10 ** 6; env.push_next[:] = 10 ** 9; env.taim[:] = 10 ** 6; env.twant[:] = 10 ** 6; env.want[:] = False; env.ready[:] = rd; env.tready[:] = 10 ** 6
        if not env.st.get('gait'): env.freq[:] = env.stride(c)
        env.aimw[:] = qrot(env._heading()[1], torch.tensor([0.0, 0.0, -1.0], device='cuda').expand(K * n, 3))
    def arm(m):
        for k, (w, *_) in enumerate(CELLS):
            i = m[k * n:(k + 1) * n].nonzero().squeeze(-1) + k * n
            if i.numel(): env.arm(i, w)
    env.reset(); arm(torch.ones(K * n, dtype=torch.bool, device='cuda')); hold(0); obs = env._observe(noise=False)
    z = lambda: torch.zeros(K * n, device='cuda'); cum, t90, falls, cnt, w1, w2, went, ph, lean = z(), z(), z(), z(), z(), z(), z(), z(), z(); pit = [z(), z(), z()]; live = torch.ones(K * n, dtype=torch.bool, device='cuda')
    up = torch.tensor([0.0, 1.0, 0.0], device='cuda').expand(K * n, 3)
    with torch.no_grad():
        for t in range(int(9 / DT)):
            hold(t); y0 = env._heading()[0].clone(); p0 = env.qpos[:, [0, 2]].clone()
            obs, _, done, inf = env.step(agent.actor(norm(obs[:, :s['obs']])))
            falls += inf['fell'].float() * live; live &= ~done
            if done.any(): arm(done)
            dy = ((env._heading()[0] - y0 + math.pi) % (2 * math.pi) - math.pi) * live
            if t * DT >= 2:
                cum += dy; t90 = torch.where((t90 == 0) & (cum.abs() >= math.pi / 2) & live, torch.full_like(t90, t * DT - 2), t90)
            if t * DT >= 3:
                l = live.float(); cnt += l; w1 += dy / DT * l; w2 += (dy / DT) ** 2 * l; went += (env.qpos[:, [0, 2]] - p0).norm(dim=-1) * l; ph += env.qpos[:, 1] * l
                iq = qconj(env._heading()[1])
                for a, b in zip(pit, ids):
                    u = qrot(iq, qrot(env.xquat[:, b], up)); a += torch.atan2(-u[:, 2], u[:, 1]) * l
                    if b == ids[1]: lean += torch.atan2(u[:, 0], u[:, 1]) * l
    print(f'\n{path}\nweapon | told m/s rad/s | goes | turns | 90 in | wander | pitch pelvis chest neck | lean | pelvis m | fell')
    for k, (w, r, v, tr) in enumerate(CELLS):
        q = slice(k * n, (k + 1) * n); c = float(cnt[q].sum()) or 1.0; m = lambda x: float(x[q].sum()) / c; d = 180 / math.pi
        tt_ = torch.where(t90[q] > 0, t90[q], torch.full_like(t90[q], 99.0)).median().item(); ts = f'{tt_:4.1f}s' if tt_ < 50 else '  -  '
        print(f"{w + (' up' if r else ''):8s} | {v:3.1f} {tr:+.1f} | {m(went) / DT:4.2f} | {m(w1):+.2f} | {ts} | {max(m(w2) - m(w1) ** 2, 0) ** 0.5:4.2f} | {m(pit[0]) * d:+5.1f} {m(pit[1]) * d:+5.1f} {m(pit[2]) * d:+5.1f} | {m(lean) * d:+5.1f} | {m(ph):.2f} | {100 * float(falls[q].mean()):3.0f}%")
for p in sys.argv[1:]: run(p)

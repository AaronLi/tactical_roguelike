"""The handover from the get-up model to the walker, measured: walkers are dropped limp, the get-up model stands them
up, and once one has stood for --after seconds its state goes to the walker (told to stand for 2 s, then to walk 0.8 m/s
for 4 s). Both models must be on the same body (the hinge hip: a get-up model of stage 13, a walker of stage 14 on).

    python -m bodygym.walkhandover runs/getup10/latest.pt runs/walk25_m14a/model.pt [--after 0.3]   (from gym/)"""
import argparse, os, torch
import mujoco_warp as mjw
from bodygym.walkgpu import WalkGpuEnv, DT, GETUP_LEN
from bodygym.walkppo import Agent
from bodygym.ppo_mj import TorchNorm
ap = argparse.ArgumentParser(); ap.add_argument('getup'); ap.add_argument('walker'); ap.add_argument('--after', default='0.0,0.3,1.0'); ap.add_argument('--n', type=int, default=512)
a = ap.parse_args(); N = a.n
def load(p):
    s = torch.load(p, map_location='cuda', weights_only=False)
    ag = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); ag.load_state_dict(s['agent'])
    nm = TorchNorm(s['obs'], 'cuda'); nm.load(s['norm']); return s, ag, nm
sg, ag, ng = load(a.getup); sw, aw, nw = load(a.walker)
A = WalkGpuEnv(n=N, graphs=False, stage=sg['stage']); A.set_stage(sg['stage'], 0.0); A.hold = True; A.plevel[:] = 1.0
os.environ['WALK_BODY'] = 'compat'
B = WalkGpuEnv(n=N, graphs=False, stage=2, terrain=False); B.set_stage(2, 0.0); B.energy_k = 1.0; B.like(sw['stage'])
assert A.qpos.shape == B.qpos.shape and A.qvel.shape == B.qvel.shape, (A.qpos.shape, B.qpos.shape)
P, HD = A.bid['pelvis'], A.bid['neck']
print(f'{a.getup} to {a.walker}: {N} dropped limp, no lift, full strength; the walker told to stand 2 s, then to walk 0.8 m/s for 4 s')
print('handed over after standing | handed over | fell in the 2 s standing | fell walking | on its feet at the end | ground speed in the last 2 s m/s (told 0.8) | pelvis lowest m')
for after in [float(x) for x in a.after.split(',')]:
    og = A.reset(); og = A._observe(noise=False); ow = B.reset()
    stood = torch.zeros(N, device='cuda'); since = torch.full((N,), -1.0, device='cuda')  # (seconds stood in a row; seconds since the handover, -1 before)
    out = torch.zeros(N, dtype=torch.bool, device='cuda'); fell_t = torch.full((N,), -1.0, device='cuda'); low = torch.full((N,), 9.0, device='cuda')
    vsum = torch.zeros(N, device='cuda'); vcnt = torch.zeros(N, device='cuda')
    with torch.no_grad():
        for t in range(GETUP_LEN - 2 + int(6.2 / DT)):
            if t < GETUP_LEN - 2:
                og, *_ = A.step(ag.actor(ng(og[:, :sg['obs']])))
                up = (A.xpos[:, HD, 1] + 0.19 > 1.3) & (A.xpos[:, P, 1] > 0.78) & (A.settle <= 0)
                stood = torch.where(up, stood + DT, torch.zeros_like(stood))
                go = (stood > after) & (since < 0)
            else: go = torch.zeros(N, dtype=torch.bool, device='cuda')
            if go.any():
                i = go.nonzero().squeeze(-1)
                B.qpos[i] = A.qpos[i]; B.qvel[i] = A.qvel[i]; B.filt[i] = 0; B.last[i] = 0; B.prev_act[i] = 0; B.t[i] = 0
                mjw.kinematics(B.m, B.d); since[i] = 0.0
            live = (since >= 0) & ~out
            walk = (live & (since > 2.0)).float()
            B.cmd[:] = 0; B.cmd[:, 0] = 0.8 * walk; B.still[:] = 1 - walk; B.depth[:] = 0; B.lean[:] = 0; B.tcmd[:] = 10 ** 6; B.freq[:] = 0.75 + 0.2 * B.cmd[:, 0]; B.want[:] = False
            if go.any() or t == 0: ow = B._observe(noise=False)
            ow, _, done, inf = B.step(aw.actor(nw(ow[:, :sw['obs']])))
            f = live & inf['fell']; fell_t = torch.where(f, since, fell_t); out |= f | (live & (since > 6.0))
            low = torch.where(live & ~f, torch.minimum(low, B.xpos[:, P, 1]), low)
            m = live & ~f & (since > 4.0); v = B.qvel[:, [0, 2]].norm(dim=-1); vsum += torch.where(m, v, torch.zeros_like(v)); vcnt += m.float()
            since = torch.where(since >= 0, since + DT, since)
    h = since >= 0; k = int(h.sum()); ft = fell_t[h]
    print(f'  {after:3.1f} s | {k:4d} of {N} | {100 * float(((ft >= 0) & (ft <= 2.0)).float().mean()):4.1f}% | {100 * float((ft > 2.0).float().mean()):4.1f}% | {100 * float((ft < 0).float().mean()):5.1f}% | {float((vsum[h] / vcnt[h].clamp(min=1))[ft < 0].mean()):4.2f} | {float(low[h][ft < 0].median()):4.2f}')

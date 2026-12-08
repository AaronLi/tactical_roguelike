"""Getting up, measured (stage 13, bodygym/walkgpu.py): walkers dropped limp any way up, no lift, one episode. How many
stand and when, by how they lay; each leg joint's torque against its limit (the most, the mean, the share of the time at
the limit) and its speed; where the hands end up.
    python -m bodygym.walkgetup runs/getup3/latest.pt [0.7 [legs]]   (from gym/; the strength of every joint, or of the legs only)"""
import math
import sys

import torch

from .walkgpu import WalkGpuEnv, DT, GETUP_LEN
from .walkppo import Agent
from .mjgpu import qrot, qconj, qmul, rotvec
from .ppo_mj import TorchNorm

s = torch.load(sys.argv[1], map_location='cuda', weights_only=False)
agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); agent.load_state_dict(s['agent'])
norm = TorchNorm(s['obs'], 'cuda'); norm.load(s['norm'])
N = 1024
env = WalkGpuEnv(n=N, graphs=False, stage=s['stage']); env.set_stage(s['stage'], 0.0); env.hold = True; env.plevel[:] = 1.0
K = float(sys.argv[2]) if len(sys.argv) > 2 else 1.0; PART = sys.argv[3] if len(sys.argv) > 3 else 'all'  # (every joint's strength, 1 whole; a third argument: one part's only: legs, legL, legR, armL, armR, arms, trunk)
env.weaken(slice(None), PART, K)
obs = env.reset(); obs = env._observe(noise=False)
hn, bn = env.jn_h, env.jn_b
th_max = torch.zeros(N, len(hn), device='cuda'); th_sum = torch.zeros_like(th_max); th_sat = torch.zeros_like(th_max); hv_max = torch.zeros_like(th_max)
tb_max = torch.zeros(N, len(bn), device='cuda'); tb_sum = torch.zeros_like(tb_max); tb_sat = torch.zeros_like(tb_max); bv_max = torch.zeros_like(tb_max)
rs = {k: 0 for k in ('h', 'hs', 'b', 'bs', 'n')}  # (while rising, before it first stands: the torque summed, the time at the limit)
lay = None; steps = 0; rest = torch.zeros(N, dtype=torch.bool, device='cuda'); dropped = env.settle > 30
with torch.no_grad():
    for t in range(GETUP_LEN - 2):
        obs, rew, done, info = env.step(agent.actor(norm(obs[:, :s['obs']])))
        if t == int(env.settle.max()) or (lay is None and int(env.settle.max()) == 0):
            if lay is None:  # (as it came to rest: the chest's front up, down, or to a side)
                front = qrot(env.xquat[:, env.bid['chest']], torch.tensor([[0.0, 0, -1]], device='cuda').expand(N, 3))[:, 1]
                lay = torch.where(front > 0.5, 0, torch.where(front < -0.5, 1, 2))
        act_on = env.settle <= 0
        S = env.S; qp, qv = env.qpos, env.qvel
        th = (S['kh'] * (S['th'] - qp[:, env.H_qa])); th = torch.maximum(torch.minimum(th, S['fh']), -S['fh']).abs() * act_on[:, None]
        e = rotvec(qmul(qconj(qp[:, env.B_qa]), S['tb'])); tb = (S['kb'] * e.norm(dim=-1)).clamp(max=S['fb']) * act_on[:, None]
        th_max = torch.maximum(th_max, th); th_sum += th; th_sat += (th >= 0.98 * S['fh']).float() * act_on[:, None]
        tb_max = torch.maximum(tb_max, tb); tb_sum += tb; tb_sat += (tb >= 0.98 * S['fb']).float() * act_on[:, None]
        hv_max = torch.maximum(hv_max, qv[:, env.H_da].abs() * act_on[:, None]); bv_max = torch.maximum(bv_max, qv[:, env.B_da].norm(dim=-1) * act_on[:, None])
        steps += act_on.float()
        rz = (act_on & (env.upt < 0)).float()[:, None]; rs['h'] = rs['h'] + th * rz; rs['hs'] = rs['hs'] + (th >= 0.98 * S['fh']).float() * rz; rs['b'] = rs['b'] + tb * rz; rs['bs'] = rs['bs'] + (tb >= 0.98 * S['fb']).float() * rz; rs['n'] = rs['n'] + rz
    upt = env.upt.clone(); stood = (env.xpos[:, env.bid['neck'], 1] + 0.19 > 1.3) & (env.qpos[:, 1] > 0.78)
    iy = qconj(env.qpos[:, 3:7]); hands = [qrot(iy, env.xpos[:, env.bid['hand' + sd]] - env.qpos[:, 0:3]) for sd in 'LR']
d = dropped
print(f'{sys.argv[1]}: strength {K:g}{"" if PART == "all" else " (" + PART + " only)"}; {int(d.sum())} dropped, no lift: standing at the end {100 * float(stood[d].float().mean()):.0f}%')
for k, nm in enumerate(('on its back', 'face down', 'on a side')):
    mk = d & (lay == k); u = upt[mk & stood & (upt > 0)]
    if mk.any(): print(f'  {nm:12s} {int(mk.sum()):4d}: standing {100 * float(stood[mk].float().mean()):3.0f}%; first up after {float(u.median()) - 1.55:.1f} s (median, from coming to rest), {float(u.quantile(0.9)) - 1.55:.1f} s (9 in 10)')
print('  leg and trunk joints while getting up: the limit (N m); the most used (median walker, of the limit); the mean; the share of the time at the limit; the fastest (rad/s, median walker)')
st = steps.clamp_min(1)[:, None]; RN = rs['n']
for names, fmax, mx, sm, sat, vm, rsum, rsat in ((bn, env.f_b, tb_max, tb_sum, tb_sat, bv_max, rs['b'], rs['bs']), (hn, env.f_h, th_max, th_sum, th_sat, hv_max, rs['h'], rs['hs'])):
    print('   ', 'balls' if names is bn else 'hinges', len(names)) if not names else None
    for c, nm in enumerate(names):
        if 'R' in nm or 'arm' in nm or 'hand' in nm or 'toe' in nm: continue
        print(f'    {nm:10s} limit {float(fmax[c]):5.0f}   most {100 * float((mx[d, c] / fmax[c]).median()):4.0f}%   mean {100 * float((sm[d, c] / st[d, 0] / fmax[c]).mean()):3.0f}%   at the limit {100 * float((sat[d, c] / st[d, 0]).mean()):4.1f}%   fastest {float(vm[d, c].median()):5.1f}   | rising: mean {100 * float((rsum[d, c] / RN[d, 0].clamp_min(1) / fmax[c]).mean()):3.0f}% at the limit {100 * float((rsat[d, c] / RN[d, 0].clamp_min(1)).mean()):4.1f}%   standing: mean {100 * float(((sm[d, c] - rsum[d, c]) / (st[d, 0] - RN[d, 0]).clamp_min(1) / fmax[c]).mean()):3.0f}% at the limit {100 * float(((sat[d, c] - rsat[d, c]) / (st[d, 0] - RN[d, 0]).clamp_min(1)).mean()):4.1f}%')
fw = [-h[stood, 2] for h in hands]
print(f'  standing at the end, the hands ahead (+) or behind (-) of the pelvis, m: left {float(fw[0].mean()):+.2f} right {float(fw[1].mean()):+.2f}; behind it: {100 * float(((fw[0] < -0.05) | (fw[1] < -0.05)).float().mean()):.0f}% of walkers; hands apart {float((hands[0] - hands[1])[stood].norm(dim=-1).mean()):.2f} m')

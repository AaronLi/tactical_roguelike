"""Getting up, costed: the work the motors do from coming to rest to first standing, by muscle group and by the group's
size (its motors' torque limits summed), at each tiredness told; the time taken, and how far the back and the upper arms go.

    python -m bodygym.getupwork runs/getup12/latest.pt [--tired 0,0.5,1] [--strength 1]   (from gym/)"""
import argparse, torch
from bodygym.walkgpu import WalkGpuEnv, DT, GETUP_LEN
from bodygym.walkppo import Agent
from bodygym.ppo_mj import TorchNorm
from bodygym.mjgpu import rotvec, qmul, qconj, qrot
ap = argparse.ArgumentParser(); ap.add_argument('ckpt'); ap.add_argument('--tired', default='0'); ap.add_argument('--strength', type=float, default=1.0); ap.add_argument('--n', type=int, default=768)
a = ap.parse_args(); N = a.n
s = torch.load(a.ckpt, map_location='cuda', weights_only=False)
agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); agent.load_state_dict(s['agent'])
norm = TorchNorm(s['obs'], 'cuda'); norm.load(s['norm'])
env = WalkGpuEnv(n=N, graphs=False, stage=s['stage']); env.set_stage(s['stage'], 0.0); env.hold = True; env.plevel[:] = 1.0; env.weaken(slice(None), 'all', a.strength)
names = env.jn_b + env.jn_h; J = len(names); cap = torch.cat([env.f_b.reshape(-1)[:len(env.jn_b)], env.f_h.reshape(-1)[:len(env.jn_h)]]).float()
G = {'trunk': ('spine', 'chest'), 'neck': ('neck',), 'shoulders': ('uarm',), 'elbows': ('farm',), 'wrists': ('hand',), 'hips': ('thigh',), 'knees': ('shin',), 'ankles, toes': ('foot', 'toe')}
kvb = torch.tensor(env.mjm.dof_damping, device='cuda', dtype=torch.float32)[env.B_da]; kvh = torch.tensor(env.mjm.dof_damping, device='cuda', dtype=torch.float32)[env.H_da]
GI = {g: [i for i, n in enumerate(names) if n.startswith(pre)] for g, pre in G.items()}
print(f'{a.ckpt} (stage {s["stage"]}), every joint at {100 * a.strength:.0f}% strength, {N} drops, no lift. Work: every motor\'s |torque x speed| from coming to rest to first standing (the torque: the pull toward its target less its damping)')
print('sizes (torque limits summed, N m): ' + ', '.join(f'{g} {float(cap[ix].sum()):.0f}' for g, ix in GI.items()))
for tired in [float(x) for x in a.tired.split(',')]:
    obs = env.reset(); env.tired[:] = tired; obs = env._observe(noise=False)
    Wk = torch.zeros(N, J, device='cuda'); Wp = torch.zeros(N, device='cuda'); Tr = torch.zeros(N, device='cuda'); lay = torch.full((N,), -1, device='cuda'); dropped = torch.ones(N, dtype=torch.bool, device='cuda')
    back = torch.zeros(N, device='cuda'); arm = torch.full((N,), -90.0, device='cuda')
    with torch.no_grad():
        for t in range(GETUP_LEN - 2):
            if t < 60: dropped &= env.settle > 0
            obs, *_ = env.step(agent.actor(norm(obs[:, :s['obs']])))
            S, qp, qv = env.S, env.qpos, env.qvel
            th = S['kh'] * (S['th'] - qp[:, env.H_qa]); th = torch.maximum(torch.minimum(th, S['fh']), -S['fh'])
            e = rotvec(qmul(qconj(qp[:, env.B_qa]), S['tb'])); tb = S['kb'][..., None] * e; tl = tb.norm(dim=-1, keepdim=True); c = S['fb'][..., None]; tb = tb * torch.where(tl > c, c / tl.clamp_min(1e-9), torch.ones_like(tl))
            pb, ph = ((tb - kvb * qv[:, env.B_da]) * qv[:, env.B_da]).sum(-1), (th - kvh * qv[:, env.H_da]) * qv[:, env.H_da]
            ris = (env.settle <= 0) & (env.upt <= 0); rf = ris.float()
            Wk += torch.cat([pb.abs(), ph.abs()], -1) * rf[:, None] * DT; Wp += (pb.clamp_min(0).sum(-1) + ph.clamp_min(0).sum(-1)) * rf * DT; Tr += rf * DT
            r = rotvec(qp[:, env.B_qa]) * 57.3; bk = r[:, env.jn_b.index('spine'), 0] + r[:, env.jn_b.index('chest'), 0]; back = torch.where(ris, torch.maximum(back, bk), back)
            ad = torch.asin(qrot(qp[:, env.B_qa[env.sh]], env.down.expand(N, 2, 3))[..., 2].clamp(-1, 1)).max(-1).values * 57.3; arm = torch.where(ris, torch.maximum(arm, ad), arm)
            just = (env.settle == 0) & (lay < 0)
            if just.any():
                front = qrot(env.xquat[:, env.bid['chest']], torch.tensor([[0.0, 0, -1]], device='cuda').expand(N, 3))[:, 1]
                lay = torch.where(just, torch.where(front > 0.5, 0, torch.where(front < -0.5, 1, 2)), lay)
    ok = dropped & (env.upt > 0)
    print(f'tiredness {tired:g}: standing at the end {100 * float((env.upt > 0)[dropped].float().mean()):.0f}% of {int(dropped.sum())}')
    for li, ln in enumerate(('on its back', 'face down', 'on a side')):
        m = ok & (lay == li)
        if int(m.sum()) < 5: continue
        tot = float(Wk[m].sum(-1).mean())
        print(f'  {ln:11s} {int(m.sum()):3d} stood: {float(Tr[m].median()):.1f} s to stand (9 in 10: {float(Tr[m].quantile(0.9)):.1f}); work {tot:5.0f} J (pushing only {float(Wp[m].mean()):5.0f}); back bent back most {float(back[m].median()):.0f} deg, an upper arm behind most {float(arm[m].median()):.0f} deg')
        print('     J per N m of size: ' + ', '.join(f'{g} {float(Wk[m][:, ix].sum(-1).mean()) / float(cap[ix].sum()):.1f}' for g, ix in GI.items()) + ' | share: ' + ', '.join(f'{g} {100 * float(Wk[m][:, ix].sum(-1).mean()) / tot:.0f}%' for g, ix in GI.items()))

"""How checkpoints do in the scenarios' script itself (stage 45, all walkers scripted, flat, pushed, every reach that may be made on
the move made so), the mean action: falls a minute by phase, shots hit, and the armed's reaches by the speed told: how near the
palm was held for PICK_T decisions together, the best of a request.
    GUN=kv47 python -m bodygym.walkblend runs/student2/latest.pt runs/student5/latest.pt   (from gym/; N, T in the environment)"""
import os, sys, torch
from .walkgpu import WalkGpuEnv, KICK, PICK_T
from .walkppo import Agent
from .ppo_mj import TorchNorm
from . import gunset
dev = 'cuda'; N = int(os.environ.get('N', 1024)); TT = int(os.environ.get('T', 1200)); ST = 45; NAMES = ('patrol', 'run', 'hide', 'peek', 'open', 'reach', 'stand', 'reach on the move')
for ck in sys.argv[1:]:
    s = torch.load(ck, map_location=dev, weights_only=False)
    env = WalkGpuEnv(n=N, graphs=False, stage=ST, seed=11); env.set_stage(ST, 0.0); env.energy_k = 1.0; env.kick = KICK; env.trig_draw = False
    G = gunset.fix(env, ST); env.st = dict(env.st, scen=1.0, blend=1.0)
    for k, v in s.get('levels', {}).items(): setattr(env, k, v)
    env.hold = True; env.jog_level = 1.0; env.tlevel[:] = 1.0; env.kind[:] = 0; env.plevel[:] = 1.0
    ag = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).to(dev); ag.load_state_dict(s['agent'])
    nm = TorchNorm(s['obs'], dev); nm.load(s['norm']); obs = env.reset()
    z = lambda k: torch.zeros(k, device=dev); T, F = z(8), z(8); sh = hit = 0
    win = torch.full((PICK_T, N), 9.0, device=dev); best = torch.full((N,), 9.0, device=dev); vs = z(N); vn = z(N); R = []
    with torch.no_grad():
        for t in range(TT):
            ph = torch.where(env.sc_mr & (env.sc_ph == 5), 7, env.sc_ph); on = env.sc_on.clone(); want = env.want.clone(); pk = env.pick & env.pick_body & env.armed & ~env.pistol & ~env.holst; sp = env.cmd[:, 0].clone(); sq = env.sc_seq.clone()
            obs, _, done, info = env.step(ag.actor(nm(obs)))
            win[t % PICK_T] = torch.where(pk, env.pick_d, 9.0); best = torch.minimum(best, win.max(0).values); vs += sp * pk; vn += pk
            e = (pk & ~(env.pick & (env.sc_seq == sq))) | (pk & done); k = e & ~done & (vn > PICK_T)
            if bool(k.any()): R.append(torch.stack([(vs / vn.clamp_min(1))[k], best[k], vn[k]], 1))
            c = e | done | ~pk; best = torch.where(c, 9.0, best); vs = torch.where(c, 0.0, vs); vn = torch.where(c, 0.0, vn); win = torch.where(c[None], 9.0, win)
            T.index_add_(0, ph[on], torch.ones(int(on.sum()), device=dev)); F.index_add_(0, ph[on], info['fell'].float()[on])
            sh += int((info['fire'] & want).sum()); hit += int(info['hit'].sum())
    m = (F / T.clamp_min(1) * 3600).tolist(); R = torch.cat(R)
    print(f"{ck} gun {G or 'varied'} | falls a minute: all {float(F.sum() / T.sum() * 3600):.2f}; " + ' '.join(f'{a} {b:.2f}' for a, b in zip(NAMES, m)) + f' | hits {hit / max(sh, 1):.0%} of {sh}', flush=True)
    for nme, lo, hi in (('standing', -9, 0.05), ('to 1.2 m/s', 0.05, 1.2), ('over 1.2', 1.2, 9)):
        q = R[(R[:, 0] > lo) & (R[:, 0] <= hi)]
        if len(q): print(f'    rifle, {nme}: {len(q)} points; palm held within ' + ', '.join(f'{c} cm {float((q[:, 1] < c / 100).float().mean()):.0%}' for c in (4, 6, 8, 10, 15)) + f'; median {float(q[:, 1].median()) * 100:.1f} cm; a request lasts {float(q[:, 2].median()) / 60:.1f} s', flush=True)

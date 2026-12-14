"""The armed's reaches, measured (stage 31): rifle and pistol holders standing, the left hand asked to a point and 4 s to do
it: a chest pouch, a belt pouch, the gun's magazine well, a door's handle; how many get there (within 6 cm for 0.2 s), how
many have the hand back on the gun 3 s after the request ends, the aim's error meanwhile, falls.
    python -m bodygym.walkreach runs/reach7/latest.pt   (from gym/)"""
import sys, torch
WEAK = sys.argv.pop(sys.argv.index('--weak') + 1).split(':') if '--weak' in sys.argv else None  # (--weak part:K: every walker's part at K of its strength throughout, told where the stage tells: the env's weaken)
if WEAK: sys.argv.remove('--weak')
from .walkgpu import WalkGpuEnv, DT, RMAG, PMAG
from .walkppo import Agent
from .ppo_mj import TorchNorm
from .mjgpu import qrot
s = torch.load(sys.argv[1], map_location='cuda', weights_only=False)
agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); agent.load_state_dict(s['agent'])
norm = TorchNorm(s['obs'], 'cuda'); norm.load(s['norm']); dv = 'cuda'
KIND = ('chest pouch', 'belt pouch', 'magazine well', "door's handle", 'holster', 'about the gun', 'before the chest'); import os; RR = float(os.environ.get('REACH_R', 0.06)); n = 96; N = n * 2 * len(KIND)
ST = s['stage'] if s['stage'] in (31, 33, 36, 39, 40) else 31; env = WalkGpuEnv(n=N, graphs=False, stage=ST, terrain=False); env.set_stage(ST, 0.0); env.energy_k = 1.0; env.hold = True; env.pick_auto = False; env.reach_r = RR; env.reach_ra = RR; print('reached: the palm within', RR, 'm'); UN = '--unarmed' in sys.argv; TURN = '--turn' in sys.argv; env.turn_tol = float(os.environ.get('TURN_TOL', 0.26)); onpt = torch.zeros(N, dtype=torch.bool, device='cuda')  # (--turn: the left hand's reaches on the body or about the gun have a turn asked once on the point, 15-45 degrees, as stage 40 trains; reached means the point and the turn within TURN_TOL radians)  # (--unarmed: the same points asked of unarmed walkers, what the body can do)
from . import gunset; G = gunset.fix(env, s['stage']); print('gun:', G or 'the old one')
torch.manual_seed(5); obs = env.reset(); idx = torch.arange(N, device=dv); kind = idx % len(KIND); pis = (idx // len(KIND)) % 2 == 1
if not UN: env.arm(idx[~pis].tolist(), 'rifle'); env.arm(idx[pis].tolist(), 'pistol')
else: env.arm(idx.tolist(), 'none')
obs = env._observe(noise=False)
got = torch.zeros(N, dtype=torch.bool, device=dv); back = torch.zeros(N, dtype=torch.bool, device=dv); fell = torch.zeros(N, dtype=torch.bool, device=dv); tgot = torch.zeros(N, device=dv); aim = torch.zeros(N, device=dv); na = 0
one = torch.ones(N, dtype=torch.bool, device=dv)
with torch.no_grad():
    for t in range(60 + 240 + 180):
        env.cmd[:] = 0; env.still[:] = 1; env.tcmd[:] = 10 ** 6; env.depth[:] = 0; env.lean[:] = 0; env.push_next[:] = 10 ** 9; env.taim[:] = 10 ** 6; env.want[:] = False
        if t == 60:
            hand = -torch.ones(N, device=dv); r3 = lambda: torch.rand(N, device=dv)
            off = torch.stack([-0.1 + 0.2 * r3(), 0.0 + 0.15 * r3(), -0.18 * torch.ones(N, device=dv)], -1)                                   # chest
            off = torch.where((kind == 1)[:, None], torch.stack([-0.2 * torch.ones(N, device=dv), -0.05 + 0.1 * r3(), -0.05 + 0.1 * r3()], -1), off)   # belt, the left side
            off = torch.where((kind == 2)[:, None], torch.where(pis[:, None], torch.tensor(PMAG, device=dv).expand(N, 3), env.g_mag), off)
            anchor = torch.where(kind == 0, 1, torch.where(kind == 1, 0, 2)); offx = off[:, 0].clone(); muz = torch.zeros(N, device=dv)
            hol = (kind == 4) & pis & (not UN); hand = torch.where(hol, 1.0, hand); anchor = torch.where(hol, 0, anchor)  # (the pistol to its holster, the gun hand, 5 s)
            off = torch.where(hol[:, None], torch.stack([0.22 + 0.05 * r3(), -0.2 + 0.2 * r3(), -0.04 + 0.1 * r3()], -1), off)
            lo = torch.where(pis[:, None], torch.tensor([-0.10, -0.20, -0.20], device=dv), torch.tensor([-0.12, -0.25, -0.45], device=dv)); hi = torch.where(pis[:, None], torch.tensor([0.10, 0.10, 0.05], device=dv), torch.tensor([0.12, 0.15, 0.05], device=dv))
            off = torch.where((kind == 5)[:, None], lo + (hi - lo) * torch.rand(N, 3, device=dv), off); anchor = torch.where(kind == 5, 2, torch.where(kind == 6, 1, anchor))
            off = torch.where((kind == 6)[:, None], torch.stack([-0.30 + 0.55 * r3(), -0.10 + 0.45 * r3(), -0.15 - 0.30 * r3()], -1), off)
            env.ask_reach((kind < 3) | (kind >= 5), hand, anchor, off, secs=4); env.ask_reach(hol, hand, anchor, off, secs=5)
            if TURN: env.pick_turn = env.pick_turn | (((kind < 3) | (kind >= 5)) & ~hol)
            th = -(0.2 + 0.8 * r3()); r = 0.35 + 0.25 * r3()
            env.ask_pick(kind == 3, hand, torch.stack([r * th.sin(), 0.9 + 0.25 * r3(), -r * th.cos()], -1), secs=4); obs = env._observe(noise=False)
        if WEAK: env.weaken(idx, WEAK[0], float(WEAK[1]))
        obs, rew, done, info = env.step(agent.actor(norm(obs[:, :s['obs']])))
        fell |= done & info['fell']; onpt |= env.pick_rot
        if t >= 60:
            muz = torch.where(env.pick & env.holst, torch.rad2deg(env.hol_ang), muz)  # (the muzzle off straight down, the last of the request)
            g = (env.pick_got > 0) & ~got; tgot = torch.where(g, torch.full_like(tgot, (t - 60) * DT), tgot); got |= g
            if env.pick.any():
                bore = qrot(env._gunq(), env.enz.expand(N, 3)); aim += torch.rad2deg(torch.acos((bore * env._aim_eff()).sum(-1).clamp(-1, 1))) * env.pick.float(); na += 1
    back = (env.eq[:, 0] > 0) | (env.eq[:, 1] > 0)
print(sys.argv[1], 'weak: ' + ':'.join(WEAK) if WEAK else ''); print('chest pouch by side: the hand\'s (x < 0)', f'{100 * got[(kind == 0) & (offx < 0)].float().mean():.0f}%', 'across the middle (x > 0)', f'{100 * got[(kind == 0) & (offx > 0)].float().mean():.0f}%'); print('gun, asked | reached | in (median) | hand back on the gun 3 s after | the aim off while reaching | fell')
for w, wn in ((False, 'none' if UN else 'rifle'), (True, 'none' if UN else 'pistol')):
    for k, kn in enumerate(KIND):
        m = (kind == k) & (pis == w)
        if k == 4 and (UN or not w): continue
        print(f'{wn}, {kn:14s} | {100 * got[m].float().mean():3.0f}% | {float(tgot[m & got].median()) if bool((m & got).any()) else float("nan"):.1f} s | {100 * back[m].float().mean():3.0f}% | {float(aim[m].mean()) / max(na, 1):.0f} deg | {int(fell[m].sum())} of {int(m.sum())}' + (f' | the muzzle {float(muz[m].mean()):.0f} deg off down' if k == 4 else '') + (f' | on the point, the turn asked {100 * onpt[m].float().mean():.0f}%' if TURN and k not in (3, 4) else ''))

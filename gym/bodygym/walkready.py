"""The ready input, measured (stage 12, bodygym/walkgpu.py): armed walkers on the flat, half standing and half walking
0.6 m/s, through cycles of 3 s lowered (not ready: nothing asked) and 4 s ready (a new target within 40 degrees to a
side and 10 up or down, a shot asked for from 0.5 s in, within 3 degrees). Where the gun points while lowered, trigger
pulls with no leave to fire, how long the gun takes to come up, how far off the first shot is, the shooting once up.
    python -m bodygym.walkready runs/walk23/latest.pt   (from gym/)"""
import math
import sys

import torch

from .walkgpu import WalkGpuEnv, DT
from .walkppo import Agent
from .mjgpu import qrot
from .ppo_mj import TorchNorm

s = torch.load(sys.argv[1], map_location='cuda', weights_only=False)
agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); agent.load_state_dict(s['agent'])
norm = TorchNorm(s['obs'], 'cuda'); norm.load(s['norm'])
N = 512
env = WalkGpuEnv(n=N, graphs=False, stage=2, terrain=False); env.set_stage(2, 0.0); env.energy_k = 1.0; env.like(s['stage']); env.hold_tol = True
for wpn in ('rifle', 'pistol'):
    torch.manual_seed(5); obs = env.reset(); allidx = list(range(N)); env.arm(allidx, wpn)
    walk = torch.arange(N, device='cuda') >= N // 2
    LOW, UP = int(3 / DT), int(4 / DT); CYC = LOW + UP
    low_pitch, low_err, pulls_low, pulls_wait, fires_low, steps_low, steps_wait = [], [], 0, 0, 0, 0, 0
    raise_t = torch.full((N,), -1.0, device='cuda'); raises = []; first = torch.zeros(N, dtype=torch.bool, device='cuda'); first_err = []
    shots = hits = 0; falls = 0; up_steps = 0
    obs = env._observe(noise=False)
    with torch.no_grad():
        for t in range(4 * CYC):
            ph = t % CYC; rdy = ph >= LOW
            if ph == LOW:  # (up: a new target)
                ya = (torch.rand(N, device='cuda') * 2 - 1) * 0.7; pa = (torch.rand(N, device='cuda') * 2 - 1) * 0.17
                env.aimw[:] = qrot(env._heading()[1], torch.stack([ya.sin() * pa.cos(), pa.sin(), -ya.cos() * pa.cos()], -1))
                raise_t[:] = -1; first[:] = True
            env.cmd[:] = 0; env.cmd[:, 0] = walk.float() * 0.6; env.still[:] = (~walk).float(); env.freq[:] = 0.75 + 0.2 * env.cmd[:, 0]
            env.tcmd[:] = 10 ** 6; env.taim[:] = 10 ** 6; env.twant[:] = 10 ** 6; env.depth[:] = 0; env.lean[:] = 0; env.tol[:] = 0.05
            env.ready[:] = rdy; env.want[:] = rdy and ph >= LOW + 30
            if t and ph in (0, LOW): obs = env._observe(noise=False)
            act = agent.actor(norm(obs[:, :s['obs']])); pull = act[:, -1] > 0
            bore = qrot(env._gunq(), env.enz.expand(N, 3))
            if not rdy:
                pulls_low += int(pull.sum()); steps_low += N
                if ph >= LOW - 60:
                    low_pitch.append(torch.asin(bore[:, 1].clamp(-1, 1))); low_err.append(torch.acos((bore * env._aim_eff()).sum(-1).clamp(-1, 1)))
            else:
                e = torch.acos((bore * env.aimw).sum(-1).clamp(-1, 1))
                new = (raise_t < 0) & (e < 0.05); raise_t[new] = (ph - LOW) * DT
                if ph < LOW + 30: pulls_wait += int(pull.sum()); steps_wait += N
                if ph == CYC - 1: raises.append(raise_t.clone())
            obs, rew, done, info = env.step(act)
            f = info['fire']
            if not rdy: fires_low += int(f.sum())
            else:
                up_steps += N; shots += int(f.sum()); hits += int(info['hit'].sum())
                ff = f & first; first_err.append(info['e_shot'][ff]); first[ff] = False
            if done.any():
                falls += int(info['fell'].sum()); env.arm(done.nonzero().squeeze(-1).tolist(), wpn); obs = env._observe(noise=False)
    lp = torch.cat(low_pitch); le = torch.cat(low_err); rt = torch.cat(raises); fe = torch.cat(first_err); deg = 180 / math.pi; ok = rt >= 0
    print(f'{wpn}: lowered, the gun points {-float(lp.mean()) * deg:.0f} degrees below level (told 45), {float(le.mean()) * deg:.0f} off the low-ready line on average')
    print(f'  trigger pulled with no leave to fire: {100 * pulls_low / steps_low:.1f}% of the time lowered, {100 * pulls_wait / max(steps_wait, 1):.1f}% of the half second before the shot is asked; shots fired lowered: {fires_low}')
    print(f'  up: within 3 degrees of the target after {float(rt[ok].median()):.2f} s (median), {float(rt[ok].quantile(0.9)):.2f} s (9 in 10); never in 4 s: {100 * float((~ok).float().mean()):.0f}%')
    print(f'  the first shot after coming up: {float(fe.median()) * deg:.1f} degrees off (median), {100 * float((fe > 0.14).float().mean()):.0f}% over 8 degrees off; then {shots / (up_steps * DT - 0.5 * up_steps / UP):.1f} shots a second, {100 * hits / max(shots, 1):.0f}% hits; falls {falls} of {N} in {4 * CYC * DT:.0f} s')

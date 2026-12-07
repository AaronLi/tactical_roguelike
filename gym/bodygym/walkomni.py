"""Moving any way, and the posture while doing it: walkers on the flat floor held at commands in every direction (the
heading frame; forward, back, the sides, the diagonals, turns), for 8 s each; the velocity they reach, their falls,
and their posture over the last 5 s: the head's tilt from level, the upper arms' angle forward of hanging, the share of
time the neck sits on its stop, the spine's and chest's bend as a share of their range, how deep the legs pass into each
other (the deepest left-right overlap, averaged), and armed (--armed rifle: 3.5 kg, in both hands; --armed pistol: 1 kg, in the right) the aim's error
from a target --aim yaw,pitch degrees off straight ahead (+ right, up), fixed in the world.
    python -m bodygym.walkomni runs/walk7/latest.pt [--depth 0] [--n 128] [--armed rifle --aim 30,10] [--leg-contacts 1]"""
import argparse
import math

import torch
import mujoco_warp as mjw

from .walkgpu import WalkGpuEnv, segdist
from .walkppo import Agent
from .ppo_mj import TorchNorm
from .mjgpu import qrot, qconj, rotvec

CMDS = [('still', 0, 0, 0), ('forward 0.4', 0.4, 0, 0), ('forward 0.8', 0.8, 0, 0), ('forward 1.2', 1.2, 0, 0),
        ('back 0.4', -0.4, 0, 0), ('back 0.8', -0.8, 0, 0), ('right 0.3', 0, 0.3, 0), ('left 0.3', 0, -0.3, 0),
        ('right 0.6', 0, 0.6, 0), ('left 0.6', 0, -0.6, 0), ('fwd-right 0.7', 0.5, 0.5, 0), ('back-left 0.6', -0.42, -0.42, 0),
        ('turn 1.5', 0, 0, 1.5), ('fwd 0.8 turn 1', 0.8, 0, 1.0), ('right 0.4 turn -1', 0, 0.4, -1.0)]

ap = argparse.ArgumentParser()
ap.add_argument('ckpt')
ap.add_argument('--depth', type=float, default=0.0)
ap.add_argument('--n', type=int, default=128)
ap.add_argument('--armed', default='', choices=['', 'rifle', 'pistol'])
ap.add_argument('--aim', default='0,0')
ap.add_argument('--leg-contacts', type=int, default=1)
a = ap.parse_args()
s = torch.load(a.ckpt, map_location='cuda', weights_only=False)
agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); agent.load_state_dict(s['agent'])
norm = TorchNorm(s['obs'], 'cuda'); norm.load(s['norm'])
K, n = len(CMDS), a.n
env = WalkGpuEnv(n=K * n, stage=2, terrain=False, leg_contacts=bool(a.leg_contacts)); env.set_stage(2, 0.0); env.energy_k = 1.0
env.like(s['stage'])
if a.armed: env.st = dict(env.st, armed=1.0)
c = torch.tensor([x[1:] for x in CMDS], device='cuda', dtype=torch.float32).repeat_interleave(n, 0)


def hold():
    env.cmd[:] = c; env.still[:] = (c.abs().sum(-1) == 0).float(); env.depth[:] = a.depth; env.tcmd[:] = 10 ** 6
    env.freq[:] = 0.75 + 0.2 * torch.hypot(c[:, 0], c[:, 1]) + 0.1 * c[:, 2].abs()


obs = env.reset(); hold()
if a.armed:  # (the aim: yaw, pitch off the way each walker faces at the start)
    ya, pa = (float(x) * math.pi / 180 for x in a.aim.split(','))
    _, yq = env._heading()
    env.aimw[:] = qrot(yq, torch.tensor([math.sin(ya) * math.cos(pa), math.sin(pa), -math.cos(ya) * math.cos(pa)], device='cuda').expand(env.n, 3))
    env.arm(slice(None), a.armed); env.want[:] = False; mjw.kinematics(env.m, env.d)
obs = env._observe(noise=False)


def legs_overlap():
    n_ = env.n; fx = torch.tensor([-1.0, 1, 1], device='cuda'); worst = torch.full((n_,), -1.0, device='cuda')
    P = lambda b, v: env.xpos[:, b] + qrot(env.xquat[:, b], v.expand(n_, 3))
    for l1, _, a1, e1, r1 in env.legseg:
        for _, r_, a2, e2, r2 in env.legseg:
            worst = torch.maximum(worst, r1 + r2 - segdist(P(l1, a1), P(l1, e1), P(r_, a2 * fx), P(r_, e2 * fx)))
    return worst.clamp_min(0)
ey = torch.tensor([0.0, 1.0, 0.0], device='cuda')
names = [env.J[i]['name'] for i in env.B]
ineck, itrunk = names.index('neck'), [names.index('spine'), names.index('chest')]
acc = {k: torch.zeros(K * n, device='cuda') for k in ('vf', 'vs', 'w', 'tilt', 'arm', 'neck', 'trunk', 'legs', 'aim', 'stock')}
falls = torch.zeros(K * n, device='cuda'); m = 0
with torch.no_grad():
    for t in range(480):
        obs, rew, done, info = env.step(agent.actor(norm(obs[:, :s['obs']])))
        falls += info['fell'].float(); hold(); env.taim[:] = 10 ** 6
        if t < 180: continue
        _, yq = env._heading(); iy = qconj(yq)
        v = qrot(iy, env.qvel[:, 0:3]); w = qrot(iy, qrot(env.qpos[:, 3:7], env.qvel[:, 3:6]))
        acc['vf'] += -v[:, 2]; acc['vs'] += v[:, 0]; acc['w'] += w[:, 1]
        hu = qrot(env.xquat[:, env.bid['neck']], ey.expand(env.n, 3))[:, 1].clamp(-1, 1)
        acc['tilt'] += torch.acos(hu) * 180 / math.pi
        arm = 0
        for b in ('uarmL', 'uarmR'):
            d = qrot(iy, qrot(env.xquat[:, env.bid[b]], (-ey).expand(env.n, 3)))  # (the upper arm's line, shoulder to elbow)
            arm = arm + torch.atan2(-d[:, 2], -d[:, 1]) * 90 / math.pi
        acc['arm'] += arm
        frac = rotvec(env.qpos[:, env.B_qa]).norm(dim=-1) / env.b_rng
        acc['neck'] += (frac[:, ineck] > 0.9).float(); acc['trunk'] += frac[:, itrunk].mean(-1)
        acc['legs'] += legs_overlap() * 100
        bore = qrot(torch.where(env.pistol[:, None], env.xquat[:, env.pist], env.xquat[:, env.gun]), env.enz.expand(env.n, 3))
        acc['aim'] += torch.acos((bore * env.aimw).sum(-1).clamp(-1, 1)) * 180 / math.pi
        acc['stock'] += env._shoulder_err()[0] * 100
        m += 1
print(f'{a.ckpt}: held commands on the flat (crouch depth {a.depth}), {n} walkers each, 8 s; the last 5 s averaged'
      + (f'; armed, aiming {a.aim} deg (yaw, pitch)' if a.armed else '') + ('' if a.leg_contacts else '; the legs passing through each other'))
print(f'{"told":18s} {"got fwd":>7s} {"side":>6s} {"turn":>6s} {"falls":>6s} | {"head tilt":>9s} {"arms fwd":>8s} {"neck stop":>9s} {"trunk bend":>10s} {"legs in":>7s}' + (f' {"aim err":>7s}' if a.armed else '') + (f' {"stock off":>9s}' if a.armed == 'rifle' else ''))
for k, (lab, *_rest) in enumerate(CMDS):
    sl = slice(k * n, (k + 1) * n)
    g = {kk: float(x[sl].mean()) / m for kk, x in acc.items()}
    print(f'{lab:18s} {g["vf"]:+7.2f} {g["vs"]:+6.2f} {g["w"]:+6.2f} {float(falls[sl].mean()):6.2f} | {g["tilt"]:8.0f}d {g["arm"]:7.0f}d {g["neck"]:9.0%} {g["trunk"]:10.0%} {g["legs"]:5.1f}cm' + (f' {g["aim"]:6.1f}d' if a.armed else '') + (f' {g["stock"]:7.1f}cm' if a.armed == 'rifle' else ''))

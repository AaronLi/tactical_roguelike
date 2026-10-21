"""Teach a Transformer actor (bodygym/tfm.py) what an MLP controller does, to start PPO from it (--init, --arch tfm).

The student runs the bodies (mixed with the teacher at first, which fades) and the teacher says what it would have done in
every state the student reaches (DAgger): regression on the teacher's mean action. The critic and the observation
statistics come over from the teacher, grown to a longer history if the student has one.

    python -m bodygym.distill --teacher runs/mjwide4/latest.pt --name mjtfm --hist 10 --classes unarmed --range wide --from-stage 5
"""
import argparse
import os
import time

import numpy as np
import torch
import torch.nn as nn

from . import ppo_mj
from .mjgpu import MjGpuEnv, RANGES
from .ppo import Agent
from .ppo_mj import TorchNorm, remap_hist, BASIC
from .tfm import TfmActor

RUNS = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'runs')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--teacher', required=True)
    ap.add_argument('--name', required=True)
    ap.add_argument('--hist', type=int, default=10)
    ap.add_argument('--tfm', default='128,3,4,256', help='width, blocks, heads, feed-forward width')
    ap.add_argument('--range', default='wide', choices=list(RANGES))
    ap.add_argument('--classes', default='unarmed')
    ap.add_argument('--from-stage', type=int, default=5)
    ap.add_argument('--per', type=int, default=8192)
    ap.add_argument('--steps', type=int, default=16, help='rollout steps between fits')
    ap.add_argument('--epochs', type=int, default=4)
    ap.add_argument('--batch', type=int, default=16384)
    ap.add_argument('--lr', type=float, default=1e-3)
    ap.add_argument('--minutes', type=float, default=60)
    ap.add_argument('--beta', type=float, default=0.5, help='the share of bodies the teacher drives at first (faded to 0.05)')
    ap.add_argument('--noise', type=float, default=0.1, help='exploration noise on the actions the bodies take')
    ap.add_argument('--seed', type=int, default=1)
    a = ap.parse_args()
    torch.manual_seed(a.seed)
    out = os.path.join(RUNS, a.name); os.makedirs(out, exist_ok=True)
    off = dict(RANGES[a.range])
    env = MjGpuEnv(per_class=a.per, seed=a.seed, classes=tuple(a.classes.split(',')), hist=a.hist, cfg=dict(BASIC[a.from_stage]) | {'off': off, 'only_unarmed': a.classes == 'unarmed'})
    dev = env.dev
    s0 = torch.load(a.teacher, map_location=dev, weights_only=False)
    assert not s0.get('arch'), 'the teacher is an MLP'
    if s0.get('hist', 3) != env.HIST: s0 = remap_hist(s0, s0.get('hist', 3), env)
    so = s0.get('off') or {}
    assert so == off, f'the teacher is trained for ranges {so}: use --range of those'
    teacher = Agent(s0['obs'], env.ACT, s0['hidden'], cobs=s0['cobs']).to(dev); teacher.load_state_dict(s0['agent'])
    norm = TorchNorm(env.OBS, dev); norm.load(s0['norm'])
    arch = dict(zip(('d', 'layers', 'heads', 'ff'), map(int, a.tfm.split(',')))) | {'snap': env.SNAP, 'hist': env.HIST}
    student = TfmActor(env.OBS, env.ACT, **arch).to(dev)
    print(f"student: {sum(p.numel() for p in student.parameters()):,} weights ({arch}); teacher actor {sum(p.numel() for p in teacher.actor.parameters()):,}", flush=True)
    opt = torch.optim.Adam(student.parameters(), lr=a.lr)
    N, S, t0, it = env.N, a.steps, time.time(), 0
    ob = torch.zeros((S, N, env.OBS), device=dev); tb = torch.zeros((S, N, env.ACT), device=dev)
    raw = env.reset()
    while True:
        frac = (time.time() - t0) / (a.minutes * 60)
        beta = max(0.05, a.beta * (1 - 2 * frac))
        for g in opt.param_groups: g['lr'] = a.lr * max(0.05, 1 - frac)
        for t in range(S):
            o = norm(raw)
            with torch.no_grad():
                ta = teacher.actor(o); sa = student(o)
                drive = torch.where(torch.rand(N, 1, device=dev) < beta, ta, sa)
                act = (drive + torch.randn_like(drive) * a.noise).clamp(-1, 1)
            ob[t], tb[t] = o, ta
            raw, r, done, ep = env.step(act)
        x, y = ob.reshape(N * S, -1), tb.reshape(N * S, -1)
        loss_sum, nb = 0.0, 0
        for _ in range(a.epochs):
            perm = torch.randperm(N * S, device=dev)
            for i in range(0, N * S - a.batch + 1, a.batch):
                ix = perm[i:i + a.batch]
                p, tg = student(x[ix]), y[ix]
                sat = tg.abs() >= 1  # (a saturated teacher output is a push to the limit: falling short of it counts, going past doesn't)
                loss = (torch.where(sat, torch.relu(1 - p * tg.sign()), p - tg.clamp(-1, 1)) ** 2).mean()
                opt.zero_grad(); loss.backward(); nn.utils.clip_grad_norm_(student.parameters(), 1.0); opt.step()
                loss_sum += float(loss); nb += 1
        it += 1
        done_now = frac >= 1
        if it % 10 == 0 or done_now:
            with torch.no_grad(): err = float(((student(x[:65536]).clamp(-1, 1) - y[:65536].clamp(-1, 1)) ** 2).mean().sqrt())
            print(f'it {it} {(time.time() - t0) / 60:.1f}m beta {beta:.2f} loss {loss_sum / max(nb, 1):.5f} rms action error {err:.4f}', flush=True)
            agent = Agent(env.OBS, env.ACT, s0['hidden'], cobs=s0['cobs'], actor=student).to(dev)
            agent.critic.load_state_dict(teacher.critic.state_dict()); agent.log_std.data.copy_(teacher.log_std.data)
            s = {'agent': agent.state_dict(), 'norm': norm.state(), 'ret': s0['ret'], 'pnorm': s0['pnorm'], 'update': 0, 'total': s0['total'], 'stage': a.from_stage,
                 'hidden': agent.hidden, 'obs': env.OBS, 'act': env.ACT, 'cobs': env.OBS + env.PRIV, 'off': off, 'hist': env.HIST, 'arch': arch}
            torch.save(s, os.path.join(out, 'distilled.pt'))
        if done_now: break
    print(f'done -> {os.path.join(out, "distilled.pt")}', flush=True)


if __name__ == '__main__':
    main()

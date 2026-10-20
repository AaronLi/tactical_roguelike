"""Compare body controllers tier by tier on the same episodes (same seeds, full curriculum conditions: every weapon,
armour, hits, near misses, moving targets, crouching and leaning):

    formula   the game as it is today: hand-tuned muscles, the gun turned onto the target by formula
    hand      the hand-tuned muscles, the gun held physically (what the policy starts from: all-zero actions)
    policy    the trained policy (its mean action) on top of the hand-tuned muscles, held physically

    python -m bodygym.evaluate runs/base [--episodes 96] [--md runs/base/eval.md]

Per tier: aim error while engaged (mean, deg), time on target (< 4 deg), recoil recovery (time after a shot until
back within 4 deg, capped at 1 s), falls (strong/weak/one-handed: going down while they had the strength to
stay up), the hardest landing (head or chest, m/s; collapsed bodies should go down, not drop), shots and return.
"""
import argparse
import os

import numpy as np
import torch

from .ppo import STAGES, Agent, RunningNorm
from .vec import NodeVecEnv, TIERS

COLS = [('err', 'aim err', '{:.1f}°'), ('on', 'on target', '{:.0%}'), ('rec', 'recovery', '{:.2f} s'), ('fell', 'falls', '{:.0%}'),
        ('impact', 'landing', '{:.1f} m/s'), ('shots', 'shots', '{:.1f}'), ('shot_err', 'shot err', '{:.1f}°'), ('hit', 'hits', '{:.0%}'),
        ('throw', 'thrown', '{:.1f}°'), ('lag', 'lag', '{:.2f} m'), ('ret', 'return', '{:.0f}')]


def run(ctl, tier, episodes, policy=None, workers=8, seed=7, body='particle'):
    """Each of `episodes` bodies plays one episode (its first: no bias toward the ones that end early)."""
    per = -(-episodes // workers)
    cfg = dict(STAGES[-1], ctl=ctl, tiers=[1 if t == tier else 0 for t in range(4)])
    if body == 'mj': cfg = dict(body='mj', assist=0.0, hits=0.4, shoves=0.12, tiers=[1 if t == tier else 0 for t in range(4)])
    env = NodeVecEnv(workers, per, cfg, seed=seed)
    obs, _ = env.reset(seed=seed)
    first = [None] * env.num_envs
    while any(f is None for f in first):
        if policy:
            agent, norm = policy
            with torch.no_grad():
                act = agent.actor(torch.as_tensor(norm(obs))).clamp(-1, 1).numpy()
        else:
            act = np.zeros((env.num_envs, env.act_dim), np.float32)
        obs, r, te, tr, info = env.step(act)
        ep = info['episode']
        for i in np.nonzero(~np.isnan(ep['tier']))[0]:
            if first[i] is None:
                first[i] = {k: float(v[i]) for k, v in ep.items()}
    env.close()
    rows = first[:episodes]
    return {k: float(np.nanmean([r[k] for r in rows])) for k in rows[0]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('run', nargs='?', default=None)
    ap.add_argument('--episodes', type=int, default=96)
    ap.add_argument('--workers', type=int, default=8)
    ap.add_argument('--md', default=None, help='also write the table here (markdown)')
    ap.add_argument('--body', default='particle', choices=['particle', 'mj'])
    ap.add_argument('--ckpt', default='latest.pt')
    a = ap.parse_args()
    policy = None
    if a.run:
        s = torch.load(os.path.join(a.run, a.ckpt), map_location='cpu', weights_only=False)
        agent = Agent(s['obs'], s['act'], s['hidden'], cobs=s.get('cobs')); agent.load_state_dict(s['agent']); agent.eval()
        norm = RunningNorm(s['obs']); norm.load(s['norm'])
        policy = (agent, norm)
        print(f"{a.run}: update {s['update']}, {s['total']:,} steps, stage {s['stage']}")
    modes = (['hand'] if a.body == 'mj' else ['formula', 'hand']) + (['policy'] if policy else [])
    lines = ['| tier | controller | ' + ' | '.join(c[1] for c in COLS) + ' |', '|' + '---|' * (len(COLS) + 2)]
    for t in range(4):
        for m in modes:
            res = run('policy' if m == 'policy' else m, t, a.episodes, policy if m == 'policy' else None, workers=a.workers, body=a.body)
            lines.append(f'| {TIERS[t]} | {m} | ' + ' | '.join(f.format(res[k]) for k, _, f in COLS) + ' |')
            print(lines[-1], flush=True)
    if a.md:
        with open(a.md, 'w', encoding='utf8') as f:
            f.write('\n'.join(lines) + '\n')


if __name__ == '__main__':
    main()

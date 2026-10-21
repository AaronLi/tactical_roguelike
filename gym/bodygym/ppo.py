"""PPO for the suspects' body controller: a small MLP (256x256 by default) proposing residual muscle adjustments on top
of the hand-tuned controller (js/bodypolicy.js apply), trained on NodeVecEnv bodies across every strength tier,
weapon and armour weight, with a curriculum that starts on strong bodies and light guns and widens to all of it.

    python -m bodygym.ppo --name base --minutes 60
    python -m bodygym.ppo --name base --resume          (carry on from runs/base/latest.pt)

Writes runs/<name>/: latest.pt (and a snapshot every --save updates), metrics.csv (per update and per tier: return,
aim error, time on target, recoil recovery, falls), and bodypolicy.json (the weights for the game: --export).
"""
import argparse
import csv
import os
import time

import numpy as np
import torch
import torch.nn as nn

from .vec import NodeVecEnv, TIERS

RUNS = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'runs'))

# The curriculum: what episodes look like at each stage (gym/js/env.js DEFAULT_CFG), and what the bodies must manage
# (time on target, over the tiers in play) before the next one opens up.
STAGES = [
    dict(tiers=[1, 0.4, 0, 0], heavy=0.2, gear=0.2, move=0.2, walk=0.1, crouch=0.2, lean=0.15, hits=0.2, sup=0.3, bleed=0.0, boxes=0.2),
    dict(tiers=[1, 1, 0.6, 0.3], heavy=0.5, gear=0.4, move=0.3, walk=0.2, crouch=0.3, lean=0.25, hits=0.3, sup=0.5, bleed=0.15, boxes=0.3),
    dict(tiers=[1, 1, 1.3, 1.3], heavy=1.0, gear=0.5, move=0.4, walk=0.25, crouch=0.3, lean=0.25, hits=0.4, sup=0.6, bleed=0.3, boxes=0.3),
]
ADVANCE = [0.62, 0.45]  # mean time-on-target fraction to move past stage 0, 1
MIN_UPDATES = [40, 80]  # and at least this many updates in it


class RunningNorm:
    """Running mean and variance (Welford, in batches): observations are normalised with it, and it ships with the
    weights so the game normalises the same way."""

    def __init__(self, n, clip=10.0):
        self.mean, self.var, self.count, self.clip = np.zeros(n), np.ones(n), 1e-4, clip

    def update(self, x):
        m, v, c = x.mean(0), x.var(0), x.shape[0]
        d, tot = m - self.mean, self.count + c
        self.mean = self.mean + d * c / tot
        self.var = (self.var * self.count + v * c + d * d * self.count * c / tot) / tot
        self.count = tot

    @property
    def std(self):
        return np.sqrt(self.var + 1e-8)

    def __call__(self, x):
        return np.clip((x - self.mean) / self.std, -self.clip, self.clip).astype(np.float32)

    def state(self):
        return {'mean': self.mean, 'var': self.var, 'count': self.count, 'clip': self.clip}

    def load(self, s):
        self.mean, self.var, self.count, self.clip = s['mean'], s['var'], s['count'], s['clip']


def mlp(i, o, h, out_std=1.0):
    layers, d = [], i
    for w in h:
        lin = nn.Linear(d, w)
        nn.init.orthogonal_(lin.weight, np.sqrt(2)); nn.init.zeros_(lin.bias)
        layers += [lin, nn.Tanh()]; d = w
    lin = nn.Linear(d, o)
    nn.init.orthogonal_(lin.weight, out_std); nn.init.zeros_(lin.bias)
    return nn.Sequential(*layers, lin)


class Agent(nn.Module):
    def __init__(self, obs, act, hidden=(256, 256), log_std=-1.2, cobs=None, actor=None):
        super().__init__()
        self.hidden = list(hidden)
        # (the actor starts out near zero: the hand-tuned controller, a little explored around; or a given one, bodygym/tfm.py)
        self.actor = actor or mlp(obs, act, hidden, 0.01)
        # (the critic can see more than the actor: cobs, the observation and privileged extras, in training only)
        self.critic = mlp(cobs or obs, 1, hidden, 1.0)
        self.log_std = nn.Parameter(torch.full((act,), log_std))

    def value(self, x):
        return self.critic(x).squeeze(-1)

    def dist(self, x):
        return torch.distributions.Normal(self.actor(x), self.log_std.exp().expand(x.shape[0], -1))


class TierStats:
    """What finished episodes came to, by strength tier."""

    KEYS = ['ret', 'err', 'on', 'rec', 'fell', 'impact', 'shots', 'effort', 'lag', 'shot_err', 'hit', 'throw']

    def __init__(self):
        self.rows = {t: [] for t in range(4)}

    def add(self, ep):
        done = ~np.isnan(ep['tier'])
        for i in np.nonzero(done)[0]:
            self.rows[int(ep['tier'][i])].append({k: float(ep[k][i]) for k in self.KEYS})

    def summary(self, last=400):
        out = {}
        for t, rows in self.rows.items():
            rows = rows[-last:]
            if rows:
                out[t] = {k: float(np.nanmean([r[k] for r in rows])) for k in self.KEYS} | {'n': len(rows)}
        return out


def export_json(agent, norm, path, meta):
    """The actor's mean, for js/bodypolicy.js: Linear layers (out x in, row-major float32, base64) with tanh between
    them, and the observation normalisation."""
    import base64
    import json
    enc = lambda a: base64.b64encode(np.ascontiguousarray(a, np.float32).tobytes()).decode()
    if hasattr(agent.actor, 'export'):  # (a Transformer: js/bodypolicy.js forwardTfm)
        with open(path, 'w') as f:
            json.dump({'obs': {'mean': enc(norm.mean), 'std': enc(norm.std), 'clip': norm.clip}, 'tfm': agent.actor.export(), 'meta': meta}, f)
        return
    lins = [m for m in agent.actor if isinstance(m, nn.Linear)]
    layers = [{'in': l.in_features, 'out': l.out_features, 'W': enc(l.weight.detach().cpu().numpy()), 'b': enc(l.bias.detach().cpu().numpy()),
               'act': 'tanh' if i < len(lins) - 1 else None} for i, l in enumerate(lins)]
    with open(path, 'w') as f:
        json.dump({'obs': {'mean': enc(norm.mean), 'std': enc(norm.std), 'clip': norm.clip}, 'layers': layers, 'meta': meta}, f)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--name', default='base')
    ap.add_argument('--workers', type=int, default=max(1, (os.cpu_count() or 4) - 2))
    ap.add_argument('--per', type=int, default=32, help='bodies per worker')
    ap.add_argument('--steps', type=int, default=64, help='rollout length per body')
    ap.add_argument('--minutes', type=float, default=60)
    ap.add_argument('--updates', type=int, default=0, help='stop after this many (0: by --minutes)')
    ap.add_argument('--hidden', default='256,256')
    ap.add_argument('--lr', type=float, default=3e-4)
    ap.add_argument('--epochs', type=int, default=5)
    ap.add_argument('--minibatches', type=int, default=8)
    ap.add_argument('--gamma', type=float, default=0.99)
    ap.add_argument('--lam', type=float, default=0.95)
    ap.add_argument('--clip', type=float, default=0.2)
    ap.add_argument('--ent', type=float, default=0.0)
    ap.add_argument('--vf', type=float, default=0.5)
    ap.add_argument('--target-kl', type=float, default=0.03, help='stop an update early past this KL')
    ap.add_argument('--stage', type=int, default=-1, help='start (or stay) at this curriculum stage')
    ap.add_argument('--save', type=int, default=50)
    ap.add_argument('--resume', action='store_true')
    ap.add_argument('--device', default='cuda' if torch.cuda.is_available() else 'cpu')
    ap.add_argument('--seed', type=int, default=1)
    ap.add_argument('--body', default='particle', choices=['particle', 'mj'], help='mj: fine-tune the MuJoCo body on the WebAssembly build (gym/js/mjenv.js)')
    ap.add_argument('--init', default=None, help='start from this checkpoint (a .pt: the network and its observation normalisation)')
    ap.add_argument('--critic-warmup', type=int, default=0, help='updates that train only the critic first (fine-tuning with a fresh critic)')
    a = ap.parse_args()
    global STAGES
    if a.body == 'mj':
        # (the MuJoCo body, fine-tuned: no helper, every tier, a single stage)
        STAGES = [dict(body='mj', assist=0.0, tiers=[1, 1, 1, 1], hits=0.4, shoves=0.12)]

    out = os.path.join(RUNS, a.name)
    os.makedirs(out, exist_ok=True)
    torch.manual_seed(a.seed); np.random.seed(a.seed)
    stage = max(0, a.stage)
    env = NodeVecEnv(a.workers, a.per, dict(STAGES[stage], ctl='policy'), seed=a.seed)
    dev = torch.device(a.device)
    init = torch.load(a.init, map_location=dev, weights_only=False) if a.init else None
    agent = Agent(env.obs_dim, env.act_dim, init['hidden'] if init else [int(h) for h in a.hidden.split(',')]).to(dev)
    opt = torch.optim.Adam(agent.parameters(), lr=a.lr, eps=1e-5)
    norm, ret_rms = RunningNorm(env.obs_dim), RunningNorm(1)
    if init:
        sd = init['agent']
        if sd['critic.0.weight'].shape[1] != env.obs_dim:  # (trained with a privileged critic: take the actor; the critic starts over)
            sd = {k: v for k, v in sd.items() if not k.startswith('critic.')}
            agent.load_state_dict(sd, strict=False); a.critic_warmup = max(a.critic_warmup, 15)
        else: agent.load_state_dict(sd)
        nm = init['norm']; norm.load({k: (v[:env.obs_dim] if hasattr(v, '__len__') and len(v) > env.obs_dim else v) for k, v in nm.items()}); ret_rms.load(init['ret'])
        print(f"from {a.init}: update {init['update']}, {init['total']:,} steps")
    update, total, in_stage = 0, 0, 0
    ck = os.path.join(out, 'latest.pt')
    if a.resume and os.path.exists(ck):
        s = torch.load(ck, map_location=dev, weights_only=False)
        agent.load_state_dict(s['agent']); opt.load_state_dict(s['opt']); norm.load(s['norm']); ret_rms.load(s['ret'])
        update, total, stage = s['update'], s['total'], s['stage'] if a.stage < 0 else a.stage
        env.set_cfg(**STAGES[stage])
        print(f'resumed {ck}: update {update}, {total:,} steps, stage {stage}')

    N, S = env.num_envs, a.steps
    obs_b = torch.zeros((S, N, env.obs_dim), device=dev)
    act_b = torch.zeros((S, N, env.act_dim), device=dev)
    logp_b, rew_b, done_b, val_b = (torch.zeros((S, N), device=dev) for _ in range(4))
    raw, _ = env.reset(seed=a.seed)
    norm.update(raw)
    ret_acc = np.zeros(N)
    stats = TierStats()
    log = open(os.path.join(out, 'metrics.csv'), 'a', newline='')
    w = csv.writer(log)
    if log.tell() == 0:
        w.writerow(['update', 'steps', 'minutes', 'stage', 'sps', 'tier', 'n', 'ret', 'err', 'on', 'rec', 'fell', 'impact', 'shots', 'effort', 'std', 'vloss', 'kl'])
    t0 = time.time()
    print(f'{N} bodies ({a.workers} workers x {a.per}), batch {N * S:,}, on {dev}; stage {stage}')
    while True:
        tu = time.time()
        frac = 1.0 if not a.minutes else max(0.05, 1 - (time.time() - t0) / (a.minutes * 60))
        for g in opt.param_groups:
            g['lr'] = a.lr * frac
        # ---- the rollout
        for t in range(S):
            o = torch.as_tensor(norm(raw), device=dev)
            with torch.no_grad():
                d = agent.dist(o)
                act = d.sample()
                logp_b[t], val_b[t] = d.log_prob(act).sum(-1), agent.value(o)
            obs_b[t], act_b[t] = o, act
            raw, r, te, tr, info = env.step(act.cpu().numpy().clip(-1, 1))
            norm.update(raw)
            done = te | tr
            # rewards scaled by the running spread of the discounted return
            ret_acc = ret_acc * a.gamma + r
            ret_rms.update(ret_acc[:, None])
            ret_acc[done] = 0
            rew_b[t] = torch.as_tensor(r / float(ret_rms.std[0]), device=dev)
            done_b[t] = torch.as_tensor(done, device=dev, dtype=torch.float32)
            stats.add(info['episode'])
        total += N * S
        # ---- advantages (GAE)
        with torch.no_grad():
            nv = agent.value(torch.as_tensor(norm(raw), device=dev))
            adv = torch.zeros_like(rew_b)
            last = torch.zeros(N, device=dev)
            for t in reversed(range(S)):
                nxt = nv if t == S - 1 else val_b[t + 1]
                nd = 1.0 - done_b[t]
                delta = rew_b[t] + a.gamma * nxt * nd - val_b[t]
                last = delta + a.gamma * a.lam * nd * last
                adv[t] = last
            ret = adv + val_b
        # ---- the update
        bo, ba, bl, badv, bret, bv = (x.reshape(N * S, *x.shape[2:]) for x in (obs_b, act_b, logp_b, adv, ret, val_b))
        mb = N * S // a.minibatches
        kls, vls = [], []
        for _ in range(a.epochs):
            idx = torch.randperm(N * S, device=dev)
            for k in range(a.minibatches):
                j = idx[k * mb:(k + 1) * mb]
                d = agent.dist(bo[j])
                lp = d.log_prob(ba[j]).sum(-1)
                ratio = (lp - bl[j]).exp()
                ad = badv[j]; ad = (ad - ad.mean()) / (ad.std() + 1e-8)
                pg = torch.max(-ad * ratio, -ad * ratio.clamp(1 - a.clip, 1 + a.clip)).mean()
                v = agent.value(bo[j])
                vc = bv[j] + (v - bv[j]).clamp(-a.clip, a.clip)
                vl = 0.5 * torch.max((v - bret[j]) ** 2, (vc - bret[j]) ** 2).mean()
                loss = (pg if update >= a.critic_warmup else 0 * pg) + a.vf * vl - a.ent * d.entropy().sum(-1).mean()
                opt.zero_grad(); loss.backward()
                nn.utils.clip_grad_norm_(agent.parameters(), 0.5)
                opt.step()
                with torch.no_grad():
                    kls.append(float(((ratio - 1) - (lp - bl[j])).mean())); vls.append(float(vl))
            if a.target_kl and np.mean(kls[-a.minibatches:]) > a.target_kl:
                break
        update += 1; in_stage += 1
        # ---- metrics, the curriculum, checkpoints
        sm = stats.summary()
        mins = (time.time() - t0) / 60
        sps = int(N * S / (time.time() - tu))
        std = float(agent.log_std.detach().exp().mean())
        for t, m in sm.items():
            w.writerow([update, total, round(mins, 2), stage, sps, TIERS[t], m['n']] + [round(m[k], 4) for k in TierStats.KEYS] + [round(std, 4), round(np.mean(vls), 4), round(np.mean(kls), 5)])
        log.flush()
        line = ' | '.join(f"{TIERS[t][:6]} err {m['err']:5.1f} on {m['on']:.2f} rec {m['rec']:.2f} fell {m['fell']:.2f}" + (f" lag {m['lag']:.2f}" if m['lag'] == m['lag'] else '') for t, m in sm.items())
        print(f'u{update:4d} {total / 1e6:6.1f}M {mins:5.1f}m s{stage} {sps:6d}/s std {std:.2f} kl {np.mean(kls):.4f} | {line}', flush=True)
        if stage < len(STAGES) - 1 and a.stage < 0 and in_stage >= MIN_UPDATES[stage]:
            act = [t for t, wt in enumerate(STAGES[stage]['tiers']) if wt > 0 and t in sm]
            on = np.mean([sm[t]['on'] for t in act]) if act else 0
            if on >= ADVANCE[stage] or in_stage >= 3 * MIN_UPDATES[stage]:
                stage += 1; in_stage = 0
                env.set_cfg(**STAGES[stage])
                stats = TierStats()
                print(f'---- curriculum: stage {stage}', flush=True)
        done_now = (a.updates and update >= a.updates) or (not a.updates and a.minutes and mins >= a.minutes)
        if update % a.save == 0 or done_now:
            s = {'agent': agent.state_dict(), 'opt': opt.state_dict(), 'norm': norm.state(), 'ret': ret_rms.state(), 'update': update, 'total': total, 'stage': stage,
                 'hidden': agent.hidden, 'obs': env.obs_dim, 'act': env.act_dim}
            torch.save(s, ck)
            if update % (a.save * 4) == 0:
                torch.save(s, os.path.join(out, f'u{update}.pt'))
            export_json(agent, norm, os.path.join(out, 'mjpolicy.json' if a.body == 'mj' else 'bodypolicy.json'), {'run': a.name, 'update': update, 'steps': total, 'stage': stage, 'hidden': agent.hidden})
        if done_now:
            break
    env.close()
    log.close()
    print(f'done: {total:,} steps in {(time.time() - t0) / 60:.1f} min -> {out}')


if __name__ == '__main__':
    main()

"""PPO for the walker (bodygym/walkgpu.py), on the GPU, with the mirror-symmetry loss (gym/WALK_DESIGN.md §5, §8).

The curriculum (§6), stages 0-2:
  0 stand      still; the assist (the pelvis held up and upright) at full. Passed when 95% of episodes last 10 s.
  1 walk       0.4-1.2 m/s ahead; the assist and a pull toward the commanded velocity, eased off as the walkers manage
               (the assist steps down while falls are rare and the speed is tracked, up again if they fall). Passed when
               the assist is under 0.3 and the speed error is under 0.15 m/s.
  2 alone      no help; 0-1.8 m/s, sideways ±0.3 m/s, turning ±1 rad/s, 10% told to stand; the motors randomized.
               Passed (milestone 2 done) when 90% of episodes last the full 20 s and the speed error is under 0.15 m/s.

    python -m bodygym.walkppo --name walk --minutes 120
    python -m bodygym.walkppo --name walk --resume --minutes 60

Writes runs/<name>/: latest.pt (and one per stage passed: stage<k>.pt), metrics.csv."""
import argparse
import csv
import math
import os
import time

import numpy as np
import torch
import torch.nn as nn

from .walkgpu import WalkGpuEnv, STAGES, EP_LEN, DT, KICK0
from .terrain import KINDS
from .ppo_mj import TorchNorm
from .walksetup import constants, override, parse, record
from .walkanchor import Anchor

RUNS = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'runs'))


def mlp(i, hidden, o):
    layers, d = [], i
    for h in hidden: layers += [nn.Linear(d, h), nn.ELU()]; d = h
    layers.append(nn.Linear(d, o))
    return nn.Sequential(*layers)


class Agent(nn.Module):
    def __init__(self, obs, act, priv, hidden, critic_hidden, std0):
        super().__init__()
        self.obs, self.act, self.priv, self.hidden, self.critic_hidden = obs, act, priv, hidden, critic_hidden
        self.actor = mlp(obs, hidden, act)
        self.critic = mlp(obs + priv, critic_hidden, 1)
        self.log_std = nn.Parameter(torch.full((act,), math.log(std0)))
        with torch.no_grad():
            self.actor[-1].weight.mul_(0.01); self.actor[-1].bias.zero_()  # (starts at the neutral pose, mid stiffness)

    def dist(self, o):
        return torch.distributions.Normal(self.actor(o), self.log_std.exp().expand(o.shape[0], -1))

    # (stage 21 on, self.bern = 1: the last output, the trigger, is a choice: the logit of pulling, drawn as a coin of that
    # weight in training and sent as +1 or -1; the others a mean with the noise as before. Without the noise a tool's
    # walker pulls when the logit is over 0: more likely than not)
    bern = 0
    def _split(self, mu):
        k = self.act - self.bern
        return torch.distributions.Normal(mu[:, :k], self.log_std[:k].exp().expand(mu.shape[0], -1)), mu[:, k:]

    def sample(self, mu):
        nd, lg = self._split(mu); a = nd.sample(); lp = nd.log_prob(a).sum(-1)
        if self.bern:
            b = (torch.rand_like(lg) < torch.sigmoid(lg)).float()
            lp = lp - nn.functional.binary_cross_entropy_with_logits(lg, b, reduction='none').sum(-1); a = torch.cat([a, 2 * b - 1], -1)
        return a, lp

    def logp(self, mu, a):
        nd, lg = self._split(mu); k = self.act - self.bern; lp = nd.log_prob(a[:, :k]).sum(-1)
        if self.bern: lp = lp - nn.functional.binary_cross_entropy_with_logits(lg, (a[:, k:] > 0).float(), reduction='none').sum(-1)
        return lp


class Episodes:
    """The last episodes' outcomes (from env info['ep']), for the gates and the log."""
    KEYS = ('len', 'fell', 'verr', 'werr', 'ret', 'cot', 'still', 'vcmd', 'effort', 'ankle', 'heel', 'head', 'angmom', 'crossed', 'kind', 'level', 'support', 'herr', 'depth', 'push', 'stuck', 'armed', 'pistol', 'aim', 'legs', 'pose', 'stock', 'shots', 'hits', 'unasked', 'wanted', 'sight', 'lean', 'leant')

    def __init__(self, keep=4000):
        self.keep, self.d = keep, {k: [] for k in self.KEYS}

    def add(self, ep):
        for k in self.KEYS:
            self.d[k].extend(ep[k].float().cpu().tolist()); self.d[k] = self.d[k][-self.keep:]

    def clear(self): self.d = {k: [] for k in self.KEYS}

    def summary(self):
        if not self.d['len']: return None
        L = np.array(self.d['len']); F = np.array(self.d['fell']); walk = np.array(self.d['still']) < 0.5
        cot = np.array(self.d['cot'])[walk & (np.array(self.d['vcmd']) > 0.3)]
        return dict(n=len(L), len_s=float(L.mean() * DT), fall=float(F.mean()), surv10=float(np.mean((F < 0.5) | (L * DT >= 10))),
                    surv20=float(np.mean(L >= EP_LEN)), verr=float(np.mean(self.d['verr'])), werr=float(np.mean(self.d['werr'])),
                    ret=float(np.mean(self.d['ret'])), cot=float(np.median(cot)) if len(cot) else float('nan'),
                    effort=float(np.mean(self.d['effort'])), ankle=float(np.mean(self.d['ankle'])), heel=float(np.mean(np.array(self.d['heel'])[walk])) if walk.any() else float('nan'),
                    head=float(np.mean(self.d['head'])), angmom=float(np.mean(self.d['angmom'])), support=float(np.mean(self.d['support'])),
                    herr=float(np.mean(self.d['herr'])), herr_deep=(lambda m: float(np.mean(np.array(self.d['herr'])[m])) if m.any() else float('nan'))(np.array(self.d['depth']) > 0.5),
                    fall_crouch=(lambda m: float(np.mean(F[m])) if m.any() else float('nan'))(np.array(self.d['depth']) > 0.3),
                    stuck=float(np.mean(self.d['stuck'])), legs=float(np.mean(self.d['legs'])), pose=float(np.mean(self.d['pose'])),
                    aim=(lambda m: float(np.mean(np.array(self.d['aim'])[m])) if m.any() else float('nan'))((np.array(self.d['armed']) > 0.5) & (np.array(self.d['pistol']) < 0.5)),
                    stock=(lambda m: float(np.mean(np.array(self.d['stock'])[m])) if m.any() else float('nan'))((np.array(self.d['armed']) > 0.5) & (np.array(self.d['pistol']) < 0.5)),
                    shots_s=float(np.sum(self.d['shots']) / max(np.sum(self.d['wanted']), 1e-6)), hit_rate=float(np.sum(self.d['hits']) / max(np.sum(self.d['shots']), 1.0)),
                    hits_s=float(np.sum(self.d['hits']) / max(np.sum(self.d['wanted']), 1e-6)), unasked=float(np.mean(self.d['unasked'])), sight=float(np.sum(self.d['sight']) / max(np.sum(self.d['wanted']), 1e-6) * 100), lean=float(np.sum(self.d['lean']) / max(np.sum(self.d['leant']), 1e-6) * 57.3),
                    aim_p=(lambda m: float(np.mean(np.array(self.d['aim'])[m])) if m.any() else float('nan'))(np.array(self.d['pistol']) > 0.5),
                    fall_armed=(lambda m: float(np.mean(F[m])) if m.any() else float('nan'))(np.array(self.d['armed']) > 0.5),
                    crossed={int(k): float(np.mean(np.array(self.d['crossed'])[np.array(self.d['kind']) == k])) for k in set(self.d['kind'])})


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--name', default='walk')
    ap.add_argument('--envs', type=int, default=16384)
    ap.add_argument('--steps', type=int, default=32, help='decisions per env per rollout')
    ap.add_argument('--minutes', type=float, default=120)
    ap.add_argument('--st', default='', help='a trial: the stage changed for this run, key=value with commas (armed=0: the unarmed alone)')
    ap.add_argument('--set', default='', help="a trial: walkgpu's constants for this run, NAME=value with commas (LOOK=0.4)")
    ap.add_argument('--picks', type=int, default=1, help='a trial, 0: nothing asked to be picked up')
    ap.add_argument('--updates', type=int, default=0, help='stop after this many updates (0: by the clock)')
    ap.add_argument('--hidden', default='512,256,128')
    ap.add_argument('--critic-hidden', default='768,384,192')
    ap.add_argument('--lr', type=float, default=3e-4)
    ap.add_argument('--target-kl', type=float, default=0.01, help='the learning rate adapts to keep the KL near this')
    ap.add_argument('--epochs', type=int, default=5)
    ap.add_argument('--minibatches', type=int, default=4)
    ap.add_argument('--gamma', type=float, default=0.995)
    ap.add_argument('--lam', type=float, default=0.95)
    ap.add_argument('--clip', type=float, default=0.2)
    ap.add_argument('--vf', type=float, default=1.0)
    ap.add_argument('--sym', type=float, default=4.0, help='the mirror-symmetry loss weight (§5); 0: none')
    ap.add_argument('--std0', type=float, default=0.3)
    ap.add_argument('--std-min', type=float, default=0.05)
    ap.add_argument('--stage', type=int, default=-1, help='hold the curriculum at this stage')
    ap.add_argument('--from-stage', type=int, default=0)
    ap.add_argument('--gate-updates', type=int, default=40, help='updates a stage runs at least before its gate is checked')
    ap.add_argument('--save', type=int, default=25)
    ap.add_argument('--resume', action='store_true')
    ap.add_argument('--init-std', type=float, default=0, help='with --init: reset the action noise to this (0: as the checkpoint had it)')
    ap.add_argument('--init', default='', help="start from another run's checkpoint (weights and norms; the critic padded if the extras grew)")
    ap.add_argument('--energy-ramp', type=float, default=300e6, help='steps over which the energy term comes in, from its stage-2 start (0: at once)')
    ap.add_argument('--trig', type=float, default=0.5, help="the cost of the trigger output's mean past 0.5 either side")
    ap.add_argument('--kick', type=float, default=2.2, help="stage 10: a shot's impulse (N s) per unit of the game's recoil, at the end of its ramp")
    ap.add_argument('--kick-ramp', type=float, default=250e6, help='steps of this run over which the kick grows to it')
    ap.add_argument('--seed', type=int, default=1)
    ap.add_argument('--anchor', default='', help='the expert before this one: its actions copied (walkanchor.py), but where this stage asks for what it did badly')
    ap.add_argument('--anchor-easy', type=int, default=0, help='1: the levels from their start, as without an anchor (a trial)')
    ap.add_argument('--beta', type=float, default=0.1, help="the copy's weight, nats of the action's noise")
    ap.add_argument('--leg-contacts', type=int, default=1, help='1: the legs touch each other (walker_hip.xml pairs); 0: they pass through (only the overlap cost)')
    a = ap.parse_args(); st_ = parse(a.st); consts = constants(a.set)  # (a name that is none stops it here)

    out = os.path.join(RUNS, a.name); os.makedirs(out, exist_ok=True)
    torch.manual_seed(a.seed)
    stage = a.stage if a.stage >= 0 else a.from_stage
    env = WalkGpuEnv(n=a.envs, seed=a.seed, stage=stage, leg_contacts=bool(a.leg_contacts))
    dev = env.dev; env.kick = KICK0
    agent = Agent(env.OBS, env.ACT, env.PRIV, [int(h) for h in a.hidden.split(',')], [int(h) for h in a.critic_hidden.split(',')], a.std0).to(dev)
    opt = torch.optim.Adam(agent.parameters(), lr=a.lr, eps=1e-5)
    norm, pnorm, ret_var = TorchNorm(env.OBS, dev), TorchNorm(env.PRIV, dev), TorchNorm(1, dev)
    lr, update, total, in_stage = a.lr, 0, 0, 0
    assist = 1.0
    ck = os.path.join(out, 'latest.pt')
    if a.resume and os.path.exists(ck):
        s = torch.load(ck, map_location=dev, weights_only=False)
        agent.load_state_dict(s['agent']); opt.load_state_dict(s['opt']); norm.load(s['norm']); pnorm.load(s['pnorm']); ret_var.load(s['ret'])
        for k_, v_ in s.get('levels', {}).items(): setattr(env, k_, v_)
        update, total, lr, assist = s['update'], s['total'], s['lr'], s['assist']
        stage = s['stage'] if a.stage < 0 else a.stage
        print(f'resumed {ck}: update {update}, {total:,} steps, stage {stage}, assist {assist:.2f}', flush=True)
    elif a.init:
        s = torch.load(a.init, map_location=dev, weights_only=False)
        # (inputs added since, at the ends of the observation and of the critic's extras, start at zero weight: the
        # networks as they were; their norms start at a guess (the height scan's: about the pelvis's height below))
        sd = s['agent']; o0 = s['obs']; p0 = sd['critic.0.weight'].shape[1] - o0
        wa = torch.zeros(sd['actor.0.weight'].shape[0], env.OBS, device=dev); wa[:, :o0] = sd['actor.0.weight']; sd['actor.0.weight'] = wa
        wc0 = sd['critic.0.weight']; wc = torch.zeros(wc0.shape[0], env.OBS + env.PRIV, device=dev)
        wc[:, :o0] = wc0[:, :o0]; wc[:, env.OBS:env.OBS + p0] = wc0[:, o0:]; sd['critic.0.weight'] = wc
        # (outputs added since, at the end of the action (the trigger): no weight, a bias a little under its threshold, and
        # their own, wider, noise: about a decision in four tries a shot)
        last = max(int(k.split('.')[1]) for k in sd if k.startswith('actor.') and k.endswith('.weight')); a0 = sd[f'actor.{last}.weight'].shape[0]
        if a0 < env.ACT:
            wl = torch.zeros(env.ACT, sd[f'actor.{last}.weight'].shape[1], device=dev); wl[:a0] = sd[f'actor.{last}.weight']; sd[f'actor.{last}.weight'] = wl
            bl = torch.full((env.ACT,), -0.2, device=dev); bl[:a0] = sd[f'actor.{last}.bias']; sd[f'actor.{last}.bias'] = bl
            ls = torch.full((env.ACT,), math.log(0.3), device=dev); ls[:a0] = sd['log_std']; sd['log_std'] = ls
        agent.load_state_dict(sd); ret_var.load(s['ret'])
        for k_, v_ in s.get('levels', {}).items(): setattr(env, k_, v_)  # (where each curriculum had got to)
        if a.init_std > 0: agent.log_std.data[:a0].fill_(math.log(a.init_std))  # (more exploring for a new skill)
        for nm_, tn, k0, guess in ((norm, s['norm'], o0, (-0.95, 0.09)), (pnorm, s['pnorm'], p0, (0.0, 1.0))):
            nm_.mean[:] = guess[0]; nm_.var[:] = guess[1]
            nm_.mean[:k0] = torch.as_tensor(tn['mean'], device=dev); nm_.var[:k0] = torch.as_tensor(tn['var'], device=dev)
            if k0 < nm_.mean.numel():  # (a count an input: the new ones move fast, the old ones barely, or the policy's inputs drift under it)
                c0 = float(np.max(tn['count'])); nm_.count = torch.full_like(nm_.mean, 1e6); nm_.count[:k0] = max(c0, 1e8)
            else: nm_.count = torch.as_tensor(tn['count'], device=dev, dtype=torch.float64) if np.ndim(tn['count']) else tn['count']
        stage = s['stage'] if a.stage < 0 else a.stage; assist = s['assist']; lr = s['lr']
        if STAGES[stage].get('trigp') and not STAGES[s['stage']].get('trigp'):
            # (the trigger from a mean with noise 0.25 to a logit: as likely to pull as it was, P(mean + 0.25 z > 0) ~ sigmoid(6.8 mean))
            with torch.no_grad(): agent.actor[-1].weight[env.AJ:].mul_(6.8); agent.actor[-1].bias[env.AJ:].mul_(6.8)
        print(f'from {a.init}: update {s["update"]}, {s["total"]:,} steps, stage {stage}; observation {o0} -> {env.OBS}, extras {p0} -> {env.PRIV}', flush=True)
    if stage >= 2: assist = 0.0
    agent.bern = 1 if STAGES[stage].get('trigp') else 0; env.trig_draw = False  # (drawn here)
    e_start = None
    if stage >= 2:  # (the energy term's ramp starts with the walking alone; a run from another's checkpoint carries on its ramp)
        if a.resume and os.path.exists(ck): e_start = s.get('e_start', total)
        elif a.init and s.get('e_start') is not None: e_start = s['e_start'] - s['total']
        else: e_start = total
    anchor = Anchor(a.anchor, env) if a.anchor else None
    if anchor and not a.anchor_easy:  # (what it could do already, from the start: full pushes, the aim's own tolerance, the tiles half way up, the episodes apart)
        env.plevel[:] = 1.0; env.tlevel[:] = 1.0; env.level[:] = torch.where(env.kind > 0, torch.full_like(env.level, 5), env.level)
    env.set_stage(stage, assist)
    if a.st: override(env, **st_)
    if not a.picks: env.pick_auto = False
    setup = record(env, a, consts)
    total0 = total

    def save(path):
        # (written beside it and moved over when whole, and a save that fails is only told: walk22 died 81 minutes in on a
        # save with the machine out of memory, its checkpoint left cut short at 19 kB)
        try: _save(path + '.tmp'); os.replace(path + '.tmp', path)
        except Exception as e: print(f'save failed, the last one kept: {e}', flush=True)

    def _save(path):
        torch.save({'levels': dict(pick_low=env.pick_low, jog_level=env.jog_level, reach_r=env.reach_r, reach_ra=env.reach_ra), 'agent': agent.state_dict(), 'opt': opt.state_dict(), 'norm': norm.state(), 'pnorm': pnorm.state(), 'ret': ret_var.state(),
                    'update': update, 'total': total, 'lr': lr, 'stage': stage, 'assist': assist, 'obs': env.OBS, 'act': env.ACT, 'priv': env.PRIV,
                    'hidden': agent.hidden, 'critic_hidden': agent.critic_hidden, 'e_start': e_start, 'setup': setup,
                    'ramps': dict(push=float(env.plevel.mean()), aim=float(env.tlevel[env.armed].mean()) if env.armed.any() else 0.0, level=float(env.level[env.kind > 0].float().mean()) if env.terrain else 0.0)}, path)

    N, S = env.n, a.steps
    obs_b = torch.zeros((S, N, env.OBS), device=dev); priv_b = torch.zeros((S, N, env.PRIV), device=dev); act_b = torch.zeros((S, N, env.ACT), device=dev)
    logp_b, rew_b, done_b, val_b = (torch.zeros((S, N), device=dev) for _ in range(4))
    if anchor: tgt_b = torch.zeros((S, N, env.ACT), device=dev); wt_b = torch.zeros((S, N, env.AJ), device=dev)
    brisk = dict(s=0.0, n=0, b=0.0, bn=0)
    obs = env.reset(); priv = env.priv
    if anchor: env.t[:] = (torch.rand(N, device=dev) * EP_LEN).long()
    norm.update(torch.cat([obs, env.obs_mirror(obs)])); pnorm.update(torch.cat([priv, env.priv_mirror(priv)]))
    disc = torch.zeros(N, device=dev)
    eps = Episodes()
    newlog = not os.path.exists(os.path.join(out, 'metrics.csv'))
    log = open(os.path.join(out, 'metrics.csv'), 'a', newline=''); w = csv.writer(log)
    cols = ['update', 'steps', 'minutes', 'stage', 'assist', 'sps', 'episodes', 'len_s', 'fall', 'surv10', 'surv20', 'verr', 'werr', 'ret', 'cot', 'std', 'kl', 'lr', 'vloss', 'sym', 'r_vel', 'r_clock',
            'energy_k', 'effort', 'ankle', 'heel', 'head', 'angmom', 'support', 'level', 'crossed', 'herr', 'herr_deep', 'fall_crouch', 'push', 'head_tilt', 'limits', 'stuck', 'aim_deg', 'fall_armed', 'legs', 'pose', 'aim_pistol_deg', 'stock_cm', 'shots_s', 'hit_rate', 'hits_s', 'unasked_s', 'tol_level', 'sight_cm', 'kick', 'lean_deg']
    if newlog: w.writerow(cols)
    t0 = time.time()
    print(f'walker: {N} envs x {S} steps, obs {env.OBS}, act {env.ACT}, stage {stage} ({STAGES[stage]["name"]}), assist {assist:.2f}', flush=True)
    while True:
        mins = (time.time() - t0) / 60
        if (a.updates and update >= a.updates) or (not a.updates and mins >= a.minutes): break
        tu = time.time()
        rv, rc, rl, rm = 0.0, 0.0, 0.0, 0.0
        # ---------------- rollout
        with torch.no_grad():
            for t in range(S):
                on = norm(obs)
                act, lp_ = agent.sample(agent.actor(on))
                v = agent.critic(torch.cat([on, pnorm(priv)], -1)).squeeze(-1)
                if anchor: tgt_b[t], wt_b[t] = anchor(obs)
                obs_b[t] = obs; priv_b[t] = priv; act_b[t] = act; logp_b[t] = lp_; val_b[t] = v
                obs2, rew, done, info = env.step(act)
                priv2 = env.priv
                r = rew.clone()
                if info['trunc'].any():  # (a timeout isn't an end: the value of where it got to, as if it went on)
                    tr = info['trunc']
                    vf = agent.critic(torch.cat([norm(info['final_obs']), pnorm(priv2)], -1)).squeeze(-1)  # (priv after the reset: close enough for the bootstrap)
                    r = torch.where(tr, r + a.gamma * vf * ret_var.var.float().sqrt().squeeze(), r)
                disc = disc * a.gamma * (~done).float() + rew
                ret_var.update(disc[:, None])
                rew_b[t] = r / ret_var.var.float().sqrt().clamp_min(1e-3).squeeze(); done_b[t] = done.float()
                if 'ep' in info: eps.add(info['ep'])
                if env.st.get('react'): ro = env.re_on; brisk['rn'] = brisk.get('rn', 0) + int(ro.sum()); brisk['ra'] = brisk.get('ra', 0) + int((ro & env.want).sum()); brisk['rh'] = brisk.get('rh', 0) + int((ro & info['hit']).sum()); brisk['rf'] = brisk.get('rf', 0) + int((ro & info['fell']).sum())
                if env.st.get('brisk'): brisk['s'] += float(env.turn_share.sum()); brisk['n'] += int(env.told_turn.sum())
                if env.st.get('upright'): lw = env.armed & ~env.ready & (env.cov_kind == 0); brisk['b'] += float(env.bend[lw].sum()); brisk['bn'] += int(lw.sum())
                rv += float(info['r_vel']); rc += float(info['r_clock']); rl += float(info['level']); rm += float(info['lim'])
                obs, priv = obs2, priv2
            last_v = agent.critic(torch.cat([norm(obs), pnorm(priv)], -1)).squeeze(-1)
            # GAE
            adv = torch.zeros_like(rew_b); g = torch.zeros(N, device=dev)
            for t in reversed(range(S)):
                nv = last_v if t == S - 1 else val_b[t + 1]
                nd = 1 - done_b[t]
                delta = rew_b[t] + a.gamma * nv * nd - val_b[t]
                g = delta + a.gamma * a.lam * nd * g
                adv[t] = g
            ret = adv + val_b
        total += N * S
        if stage >= 2:
            if e_start is None: e_start = total
            env.energy_k = min(1.0, (total - e_start) / a.energy_ramp) if a.energy_ramp > 0 else 1.0
        if STAGES[stage].get('sights'):  # (the kick from the game's scale to a real gun's over this run's first steps)
            env.kick = KICK0 + (a.kick - KICK0) * min(1.0, (total - total0) / a.kick_ramp)
        # ---------------- update (the normalizers fixed during it; updated after, with the mirrored data too)
        B = N * S
        fo, fp, fa = obs_b.reshape(B, -1), priv_b.reshape(B, -1), act_b.reshape(B, -1)
        flp, fadv, fret = logp_b.reshape(B), adv.reshape(B), ret.reshape(B)
        if anchor: ftg, fwt = tgt_b.reshape(B, -1), wt_b.reshape(B, -1)
        fadv = (fadv - fadv.mean()) / (fadv.std() + 1e-8)
        mb = B // a.minibatches
        kls, vls, sls, cls = [], [], [], []
        for ep in range(a.epochs):
            perm = torch.randperm(B, device=dev)
            for k in range(a.minibatches):
                ix = perm[k * mb:(k + 1) * mb]
                o, p = fo[ix], fp[ix]
                on = norm(o)
                mu_all = agent.actor(on)
                lp = agent.logp(mu_all, fa[ix])
                ratio = (lp - flp[ix]).exp()
                pg = -torch.min(ratio * fadv[ix], ratio.clamp(1 - a.clip, 1 + a.clip) * fadv[ix]).mean()
                # the critic on the data and on its mirror image (the same returns: the mirrored world goes the same). Not
                # for the armed: the rifle is in the right hand, so their mirror image is no walker of this world
                sym_ok = o[:, env.ARMED] < 0.5
                om, pm = o[sym_ok], p[sym_ok]
                ci = torch.cat([torch.cat([on, pnorm(p)], -1), torch.cat([norm(env.obs_mirror(om)), pnorm(env.priv_mirror(pm))], -1)])
                vl = ((agent.critic(ci).squeeze(-1) - torch.cat([fret[ix], fret[ix][sym_ok]])) ** 2).mean()
                # the mirror-symmetry loss (§5): the action for the mirrored state, mirrored back, is the action
                sl = torch.zeros((), device=dev)
                if a.sym > 0:
                    mu = mu_all[sym_ok]
                    mu_m = agent.actor(norm(env.obs_mirror(om)))
                    sl = ((mu - env.act_mirror(mu_m)) ** 2).mean() if om.shape[0] else torch.zeros((), device=dev)
                # the trigger's mean held within 0.5 of its threshold, so its noise still tries both sides (a mean far
                # past it never tries the other, and never learns when not to fire)
                # (a choice, stage 21: the logit within 4 either side, a pull never surer than 98 in 100)
                tl = (mu_all[:, env.AJ:].abs() - (4.0 if agent.bern else 0.5)).clamp_min(0).pow(2).mean() if env.ACT > env.AJ else torch.zeros((), device=dev)
                loss = pg + a.vf * vl + a.sym * sl + a.trig * tl
                if anchor: cl = anchor.loss(mu_all, ftg[ix], fwt[ix], agent.log_std); loss = loss + a.beta * cl; cls.append(float(cl.detach()))
                opt.zero_grad(set_to_none=True)
                loss.backward()
                nn.utils.clip_grad_norm_(agent.parameters(), 1.0)
                opt.step()
                with torch.no_grad():
                    agent.log_std.clamp_(min=math.log(a.std_min))
                    agent.log_std[env.AJ:].clamp_(min=math.log(0.25))
                    kl = ((ratio - 1) - (lp - flp[ix])).mean()
                kls.append(float(kl)); vls.append(float(vl.detach())); sls.append(float(sl.detach()))
            # the learning rate, to the KL (rsl_rl's rule)
            km = float(np.mean(kls[-a.minibatches:]))
            if km > a.target_kl * 2: lr = max(1e-5, lr / 1.5)
            elif km < a.target_kl / 2: lr = min(1e-2, lr * 1.5)
            for gp in opt.param_groups: gp['lr'] = lr
        with torch.no_grad():
            norm.update(torch.cat([fo, env.obs_mirror(fo)])); pnorm.update(torch.cat([fp, env.priv_mirror(fp)]))
        update += 1; in_stage += 1
        sps = N * S / (time.time() - tu)
        # ---------------- the curriculum
        sm = eps.summary()
        note = ''
        if sm and a.stage < 0:
            if stage == 1:  # (the help eased off while it's managed without; back a little if they fall)
                if sm['fall'] < 0.1 and sm['verr'] < 0.35: assist = max(0.0, assist - 0.01)
                elif sm['fall'] > 0.3: assist = min(1.0, assist + 0.01)
                env.set_stage(stage, assist)
            passed = in_stage >= a.gate_updates and sm['n'] >= 1000 and (
                (stage == 0 and sm['surv10'] >= 0.95) or (stage == 1 and assist < 0.3 and sm['verr'] < 0.15) or (stage == 2 and sm['surv20'] >= 0.9 and sm['verr'] < 0.15))
            if passed:
                save(os.path.join(out, f'stage{stage}.pt'))
                note = f'  << stage {stage} ({STAGES[stage]["name"]}) passed'
                if stage < 2:
                    stage += 1; in_stage = 0; assist = 1.0 if stage == 1 else 0.0
                    env.set_stage(stage, assist); eps.clear()
                    obs = env.reset(); priv = env.priv
                else:
                    print(f'update {update}: milestone 2 gate passed (90% last 20 s, speed error {sm["verr"]:.3f} m/s)', flush=True)
        std = float(agent.log_std.detach().exp().mean())
        row = [update, total, round(mins, 2), stage, round(assist, 3), int(sps)]
        row += ([sm['n'], round(sm['len_s'], 2), round(sm['fall'], 3), round(sm['surv10'], 3), round(sm['surv20'], 3), round(sm['verr'], 3), round(sm['werr'], 3), round(sm['ret'], 1), round(sm['cot'], 3)]
                if sm else [0] + [''] * 8)
        row += [round(std, 3), round(float(np.mean(kls)), 4), f'{lr:.1e}', round(float(np.mean(vls)), 3), round(float(np.mean(sls)), 4), round(rv / S, 3), round(rc / S, 3)]
        row += [round(env.energy_k, 3)] + ([round(sm[k], 4) for k in ('effort', 'ankle', 'heel', 'head', 'angmom', 'support')] if sm else [''] * 6)
        tr = env.kind > 0
        row += [round(float(env.level[tr].float().mean()), 2) if env.terrain else '', round(float(np.mean(eps.d['crossed'])), 3) if eps.d['crossed'] else '']
        row += [round(sm[k], 4) for k in ('herr', 'herr_deep', 'fall_crouch')] if sm else [''] * 3
        row += [round(float(env.plevel.mean()) * STAGES[stage].get('push', 0), 3), round(rl / S, 4), round(rm / S, 4)]
        row += [round(sm[k], 4) for k in ('stuck', 'aim', 'fall_armed', 'legs', 'pose', 'aim_p', 'stock', 'shots_s', 'hit_rate', 'hits_s', 'unasked')] if sm else [''] * 11
        row += [round(float(env.tlevel[env.armed].mean()), 3) if env.armed.any() else ''] + [round(sm['sight'], 2) if sm else '', round(env.kick, 3), round(sm['lean'], 2) if sm else '']
        w.writerow(row); log.flush()
        if update % 5 == 0 or note:
            print(f'update {update} {total / 1e6:.0f}M {mins:.1f}m stage {stage} assist {assist:.2f} {sps / 1e3:.0f}k sps | ' +
                  (f'ep {sm["len_s"]:.1f}s fall {sm["fall"]:.2f} surv10 {sm["surv10"]:.2f} surv20 {sm["surv20"]:.2f} verr {sm["verr"]:.2f} werr {sm["werr"]:.2f} cot {sm["cot"]:.2f} | ' if sm else '') +
                  f'std {std:.2f} kl {np.mean(kls):.4f} lr {lr:.1e} sym {np.mean(sls):.4f} r_vel {rv / S:.2f} r_clock {rc / S:.2f} tilt {rl / S:.3f} lim {rm / S:.3f}' +
                  (' | ' + ' '.join(f'{KINDS[k]} L{float(env.level[env.kind == k].float().mean()):.1f} x{sm["crossed"].get(k, 0):.2f}' for k in range(len(KINDS))) if env.terrain and sm else '') +
                  (f' | off the anchor {np.mean(cls):.2f} nats' if cls else '') + (f' | of the turn told {brisk["s"] / max(brisk["n"], 1):.0%}' if brisk['n'] else '') + (f' | someone not ahead: in reach {brisk["ra"] / brisk["rn"]:.0%} of the time, hits {60 * brisk["rh"] / brisk["rn"]:.2f}/s, falls {60 * brisk["rf"] / brisk["rn"]:.3f}/s' if brisk.get('rn') else '') + (f' | bent, the gun low, {math.degrees(brisk["b"] / max(brisk["bn"], 1)):.0f}d' if brisk['bn'] else '') +
                  (f' | energy x{env.energy_k:.2f} effort {sm["effort"]:.3f} ankle {sm["ankle"]:.2f} heel {sm["heel"]:.2f} head {sm["head"]:.2f} angmom {sm["angmom"]:.2f}' if sm else '') +
                  (f' | crouch herr {sm["herr"]:.3f} deep {sm["herr_deep"]:.3f} fall {sm["fall_crouch"]:.2f}' if sm and STAGES[stage].get('crouch') else '') +
                  (f' | push max {float(env.plevel.mean()) * STAGES[stage]["push"]:.2f} m/s' if STAGES[stage].get('push') else '') + (f' | lift {(1 - float(env.plevel.mean())) * 0.7:.2f} of its weight' if STAGES[stage].get('getup') else '') + (f' | picked up {env.pick_ok}/{env.pick_n} low items from {env.pick_low:.2f} m ({env.low_ok}/{env.low_n}) points on the body reached {env.reach_ok}/{env.reach_n} within {env.reach_r * 100:.0f} cm (the armed {env.reach_aok}/{env.reach_an} within {env.reach_ra * 100:.0f} cm) pistols brought to both hands {env.draw_ok}/{env.draw_n} holstered {env.hol_ok}/{env.hol_n} head off {env.look_deg:.0f}d' + (f' | cover: seen hidden {env.cov_log[0] / max(env.cov_log[1], 1):.2f} peeking {env.cov_log[2] / max(env.cov_log[3], 1):.2f} clear to shoot {env.cov_log[4] / max(env.cov_log[3], 1):.2f}' if STAGES[stage].get('cover') else '') + (f' | jog to {1.2 + (STAGES[stage]["jog"] - 1.2) * min(1.0, env.jog_level + 0.1):.2f} m/s, {env.jog_ratio:.2f} of the speed told' if STAGES[stage].get('jog') else '') if STAGES[stage].get('pick') else '') +
                  (f' | armed: aim rifle {sm["aim"]:.1f}d pistol {sm["aim_p"]:.1f}d fall {sm["fall_armed"]:.2f} | stuck {sm["stuck"]:.3f} legs {sm["legs"]:.3f} pose {sm["pose"]:.3f} stock {sm["stock"]:.1f}cm' + (f' | shots {sm["shots_s"]:.2f}/s hit {sm["hit_rate"]:.0%} hits {sm["hits_s"]:.2f}/s unasked {sm["unasked"]:.3f}/s trig std {float(agent.log_std[-1].exp()):.2f} tol level {float(env.tlevel[env.armed].mean()):.2f}' + (f' | eye off sights {sm["sight"]:.1f}cm kick {env.kick:.2f}' if STAGES[stage].get("sights") else '') + (f' | lean off {sm["lean"]:.1f}d' if STAGES[stage].get("lean") else '') if STAGES[stage].get("shoot") else '') if sm and STAGES[stage].get('armed') else '') + note, flush=True)
            brisk = dict(s=0.0, n=0, b=0.0, bn=0)
        if update % a.save == 0: save(ck)
    save(ck)
    print(f'saved {ck}: update {update}, {total:,} steps, stage {stage}', flush=True)


if __name__ == '__main__':
    main()

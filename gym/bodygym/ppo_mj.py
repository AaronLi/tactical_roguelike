"""PPO for the MuJoCo body, on the GPU (bodygym/mjgpu.py): everything stays on the card, tens of thousands of bodies.

The curriculum is the helper: it starts holding the hips up and upright at full strength (assist 1) and is eased to
nothing (0.7, 0.45, 0.25, 0.1, 0) as the bodies learn to stand on their own; hits and shoves grow as it goes. A stage is
passed when strong and weak bodies mostly stay up (falls under 15%) and strong ones are on target 40% of the time.

    python -m bodygym.ppo_mj --name mj --minutes 120
    python -m bodygym.ppo_mj --name mj --resume --minutes 60

Writes runs/<name>/: latest.pt, metrics.csv (per update and tier), mjpolicy.json (for the game: js/mjpolicy.js).
"""
import argparse
import csv
import json
import os
import subprocess
import time
from types import SimpleNamespace

import numpy as np
import torch
import torch.nn as nn

from .tfm import TfmActor
from .mjgpu import STEP, MjGpuEnv, TIERS, POSES, NP, RANGES, OFF
from .ppo import Agent, export_json

RUNS = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'runs'))
ROOT = os.path.normpath(os.path.join(RUNS, '..', '..'))
STAGES = [dict(assist=1.0, hits=0.2, shoves=0.03), dict(assist=0.7, hits=0.3, shoves=0.05), dict(assist=0.45, hits=0.3, shoves=0.07),
          dict(assist=0.25, hits=0.4, shoves=0.1), dict(assist=0.1, hits=0.4, shoves=0.1), dict(assist=0.0, hits=0.4, shoves=0.12)]
# walking (--phase walk): no assist, the follow helper eased to nothing; passed when falls are rare and the body keeps
# within 0.4 m of where the host has it
WALK = [dict(assist=0.0, follow=1.0, hits=0.4, shoves=0.12), dict(assist=0.0, follow=0.6, hits=0.4, shoves=0.12), dict(assist=0.0, follow=0.3, hits=0.4, shoves=0.12),
        dict(assist=0.0, follow=0.1, hits=0.4, shoves=0.12), dict(assist=0.0, follow=0.0, hits=0.4, shoves=0.12)]
# balance first (--phase balance): no assist. Poses held in place (standing, kneeling, peeking, peeking low), firing,
# the recoil capped at 2 (rifles and pistols, not magnums or rifles' heavy end), with the follow helper eased to
# nothing; then heavier recoil, up to the Barrett's 7; then shoved and hit harder; then changing between poses in place;
# only then walking, follow eased off again. Passed as walking is.
_S = lambda clips, follow, rmax=99.0, hits=0.4, shoves=0.12, shove_k=6.0: dict(assist=0.0, follow=follow, clips=clips, recoil_max=rmax, hits=hits, shoves=shoves, shove_k=shove_k)
BALANCE = [_S('static', 0.6, 2.0, 0.3, 0.1), _S('static', 0.3, 2.0, 0.3, 0.1), _S('static', 0.1, 2.0), _S('static', 0.0, 2.0),
           _S('static', 0.0, 4.0), _S('static', 0.0), _S('static', 0.0, 99.0, 0.5, 0.2, 7.5),
           _S('still', 0.2), _S('still', 0.0), _S('still', 0.0, 99.0, 0.6, 0.3, 9.0),
           _S('all', 0.3), _S('all', 0.1), _S('all', 0.0)]
# the basics (--phase basic): standing and kneeling only, armed and unarmed, no helper. Each held under shoves, the shoves
# growing from the old 6 (up to 33 N s) to 18 (100 N s, a person's step and then some), the weak end raised and from any
# side; then changing between the two under the same. (gate_push: the share of hard shoves a stage must survive.)
_B = lambda clips, hits=0.4, shoves=0.12, shove_k=6.0, lo=0.0, every_side=False, gate=0.8: dict(
    assist=0.0, follow=0.0, clips=clips, poses=['stand', 'kneel'], recoil_max=99.0, hits=hits, shoves=shoves, shove_k=shove_k, shove_lo=lo, shove_all=every_side, gate_push=gate)
BASIC = [_B('static'), _B('static', 0.5, 0.2, 7.5), _B('static', 0.5, 0.2, 8.5, 0.3, True, 0.8), _B('static', 0.5, 0.2, 10, 0.3, True, 0.75),
         _B('static', 0.5, 0.2, 12, 0.3, True, 0.7), _B('static', 0.5, 0.25, 15, 0.3, True, 0.65), _B('static', 0.5, 0.25, 18, 0.3, True, 0.6),
         _B('still'), _B('still', 0.5, 0.2, 12, 0.3, True, 0.7), _B('still', 0.5, 0.25, 18, 0.3, True, 0.6)]
MIN_UPDATES = 60


def widen(src, dst):
    """Grow a trained Agent into a wider one that computes exactly the same thing to start with: the old weights in the
    corner of each layer, the new units' outgoing weights zero (and their incoming small and random)."""
    for net in ('actor', 'critic'):
        old = [m for m in getattr(src, net) if isinstance(m, nn.Linear)]
        new = [m for m in getattr(dst, net) if isinstance(m, nn.Linear)]
        with torch.no_grad():
            for i, (o, n) in enumerate(zip(old, new)):
                n.weight.mul_(0.1 if i < len(new) - 1 else 0.0); n.bias.zero_()
                n.weight[:, o.in_features:] = 0  # (what new units and new inputs feed forward: nothing, yet)
                n.weight[:o.out_features, :o.in_features] = o.weight; n.bias[:o.out_features] = o.bias
    dst.log_std.data.copy_(src.log_std.data)


def remap_hist(s0, oh, env):
    """A checkpoint's weights for a controller that remembers more (or fewer) decisions. The history sits at the end of the
    observation, oldest first, so its decisions move to the newest end and the new older ones feed forward nothing, yet."""
    sn, add = env.SNAP, (env.HIST - oh) * env.SNAP
    assert add > 0, 'only a longer history grows from a shorter one'
    head = s0['obs'] - oh * sn
    idx = torch.tensor(list(range(head)) + [c + add for c in range(head, s0['obs'])])
    cidx = torch.tensor(list(range(head)) + [c + add for c in range(head, s0['cobs'])])
    sd = dict(s0['agent'])
    for net, ix, n in (('actor', idx, s0['obs'] + add), ('critic', cidx, s0['cobs'] + add)):
        k = min((k for k in sd if k.startswith(net + '.') and k.endswith('.weight')), key=lambda k: int(k.split('.')[1]))
        w = sd[k]; nw = torch.zeros(w.shape[0], n, device=w.device, dtype=w.dtype); nw[:, ix.to(w.device)] = w; sd[k] = nw
    norm = dict(s0['norm'])
    mean, var = np.asarray(norm['mean']), np.asarray(norm['var'])
    fill = [head + (c % sn) for c in range(add)]  # (the new older decisions look like any decision)
    ix = np.concatenate([np.arange(head), np.asarray(fill, dtype=int), np.arange(head, s0['obs'])])
    norm['mean'], norm['var'] = mean[ix], var[ix]
    s0 = dict(s0); s0.update(agent=sd, norm=norm, obs=s0['obs'] + add, cobs=s0['cobs'] + add, hist=env.HIST)
    print(f'history: {oh} -> {env.HIST} decisions ({add} new inputs, unused to start)', flush=True)
    return s0


class TorchNorm:
    """Running mean and variance on the GPU (exported as the numpy RunningNorm's state)."""

    def __init__(self, n, dev, clip=10.0):
        self.mean, self.var, self.count, self.clip = torch.zeros(n, device=dev, dtype=torch.float64), torch.ones(n, device=dev, dtype=torch.float64), 1e-4, clip

    def update(self, x):
        x = x.double()
        m, v, c = x.mean(0), x.var(0, unbiased=False), x.shape[0]
        d, tot = m - self.mean, self.count + c
        self.mean = self.mean + d * c / tot
        self.var = (self.var * self.count + v * c + d * d * self.count * c / tot) / tot
        self.count = tot

    def __call__(self, x):
        if x.shape[-1] < self.mean.shape[-1]: x = torch.cat([x, x.new_zeros(*x.shape[:-1], self.mean.shape[-1] - x.shape[-1])], -1)  # (a tool's stage with fewer inputs than the model's: the rest zeros, as a later stage's are when whole)
        return ((x - self.mean.float()) / (self.var.float() + 1e-8).sqrt()).clamp(-self.clip, self.clip)

    def state(self):
        c = self.count.cpu().numpy() if torch.is_tensor(self.count) else self.count  # (a number, or one an input)
        return {'mean': self.mean.cpu().numpy(), 'var': self.var.cpu().numpy(), 'count': c, 'clip': self.clip}

    def load(self, s):
        self.mean = torch.as_tensor(s['mean'], device=self.mean.device); self.var = torch.as_tensor(s['var'], device=self.var.device); self.clip = s['clip']
        self.count = torch.as_tensor(s['count'], device=self.mean.device, dtype=torch.float64) if np.ndim(s['count']) else s['count']

    @property
    def std(self):  # (for export_json)
        return np.sqrt(self.var.cpu().numpy() + 1e-8)


class Stats:
    """What finished episodes came to, by tier (the unarmed their own). Body control comes first: falls per minute
    (unprovoked, and after a push), hard shoves survived, holding still (feet sliding, stray steps, sway). These are
    sums over the last `last` episodes, not averages of per-episode figures, so short (fallen) episodes don't weigh
    more. Aim and shooting are kept for later."""
    KEYS = ['ret', 'err', 'on', 'rec', 'fell', 'impact', 'shots', 'helped', 'len', 'lag', 'shot_err', 'hit', 'throw']
    SUMS = ['secs', 'fall_u', 'fall_p', 'push_n', 'push_ok', 'still_s', 'slip', 'steps', 'sway2', 'step_sum', 'step_n', 'step_big']
    DERIVED = ['falls_u', 'falls_p', 'push', 'step_cm', 'stepped', 'slip_cm', 'steps_min', 'sway_cm']

    def __init__(self):
        self.rows = {t: {k: [] for k in self.KEYS + self.SUMS} for t in range(len(TIERS))}
        self.pose = {k: np.zeros(NP) for k in ('ptime', 'pfall')} | {k: np.zeros(NP * NP) for k in ('tn', 'tfall')}

    def add(self, ep):
        if not ep: return
        tier = ep['tier'].long().cpu().numpy()
        cols = {k: ep[k].float().cpu().numpy() for k in self.KEYS + self.SUMS}
        for t in range(len(TIERS)):
            sel = tier == t
            if sel.any():
                for k in self.KEYS + self.SUMS: self.rows[t][k].extend(cols[k][sel].tolist())
        for k in self.pose: self.pose[k] += ep[k].float().sum(0).cpu().numpy()

    def summary(self, last=2000):
        out = {}
        q = lambda a, b: a / b if b > 0 else float('nan')
        for t, r in self.rows.items():
            if not r['ret']: continue
            o = {k: float(np.nanmean(r[k][-last:])) if not np.isnan(r[k][-last:]).all() else float('nan') for k in self.KEYS}  # (aim: only episodes that aimed)
            sm = {k: float(np.sum(r[k][-last:])) for k in self.SUMS}
            o |= {'falls_u': q(60 * sm['fall_u'], sm['secs']), 'falls_p': q(60 * sm['fall_p'], sm['secs']), 'push': q(sm['push_ok'], sm['push_n']),
                  'step_cm': q(100 * sm['step_sum'], sm['step_n']), 'stepped': q(sm['step_big'], sm['step_n']),
                  'slip_cm': q(100 * 60 * sm['slip'], sm['still_s']), 'steps_min': q(60 * sm['steps'], sm['still_s']),
                  'sway_cm': 100 * float(np.sqrt(q(sm['sway2'], sm['still_s'])))}
            out[t] = o | {'n': len(r['ret'])}
        return out

    def write_poses(self, out):
        """By pose (time, unprovoked falls, per minute) and by change of pose (how often, falls within 2 s), into
        poses.csv and transitions.csv: this stage's episodes so far."""
        P = self.pose
        with open(os.path.join(out, 'poses.csv'), 'w', newline='') as f:
            w = csv.writer(f); w.writerow(['pose', 'minutes', 'falls', 'falls_per_min'])
            for i, nm in enumerate(POSES):
                if P['ptime'][i] > 0: w.writerow([nm, round(P['ptime'][i] / 60, 1), int(P['pfall'][i]), round(60 * P['pfall'][i] / P['ptime'][i], 3)])
        with open(os.path.join(out, 'transitions.csv'), 'w', newline='') as f:
            w = csv.writer(f); w.writerow(['from', 'to', 'count', 'falls', 'fall_share'])
            for k in np.argsort(-(P['tfall'] / np.maximum(P['tn'], 1))):
                if P['tn'][k] > 0: w.writerow([POSES[k // NP], POSES[k % NP], int(P['tn'][k]), int(P['tfall'][k]), round(P['tfall'][k] / P['tn'][k], 4)])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--name', default='mj')
    ap.add_argument('--per', type=int, default=4096, help='bodies per weapon class (five classes)')
    ap.add_argument('--steps', type=int, default=32)
    ap.add_argument('--minutes', type=float, default=120)
    ap.add_argument('--updates', type=int, default=0)
    ap.add_argument('--hidden', default='512,256')
    ap.add_argument('--arch', default='mlp', choices=['mlp', 'tfm'], help='the actor: an MLP over the observation, or a causal Transformer over the last decisions (bodygym/tfm.py; start it with bodygym.distill)')
    ap.add_argument('--tfm', default='128,3,4,256', help='the Transformer: width, blocks, heads, feed-forward width')
    ap.add_argument('--hist', type=int, default=3, help='decisions the controller remembers (a checkpoint with fewer is grown: the older ones start unused, so it behaves the same to start)')
    ap.add_argument('--lr', type=float, default=3e-4)
    ap.add_argument('--epochs', type=int, default=4)
    ap.add_argument('--minibatches', type=int, default=16)
    ap.add_argument('--rate', type=int, default=30, choices=[30, 60], help='controller decisions a second (60: one every animation half-frame)')
    ap.add_argument('--filt', type=float, default=0.0, help='the low-pass filter time constant (s), in the gym and the game alike (0: none)')
    ap.add_argument('--smooth-ramp', type=float, default=0.0, help='minutes over which --filt and the smoothness penalty grow from nothing to full')
    ap.add_argument('--gamma', type=float, default=0.99)
    ap.add_argument('--lam', type=float, default=0.95)
    ap.add_argument('--clip', type=float, default=0.2)
    ap.add_argument('--vf', type=float, default=0.5)
    ap.add_argument('--target-kl', type=float, default=0.03)
    ap.add_argument('--stage', type=int, default=-1, help='hold the curriculum at this stage')
    ap.add_argument('--from-stage', type=int, default=0, help='start the curriculum at this stage (it still advances)')
    ap.add_argument('--save', type=int, default=20)
    ap.add_argument('--resume', action='store_true')
    ap.add_argument('--last-stage', type=int, default=-1, help='go no further than this stage (balance: 9 is the last in place, before walking)')
    ap.add_argument('--videos', type=float, default=10, help='minutes between progress videos, rendered at a checkpoint into gym/progress/<name>/ (0: none)')
    ap.add_argument('--video-segs', default='', help='killhouse reel segments (gym/demo/killhouse.js ?reel=mjl); by default the reel of the stage it is on')
    ap.add_argument('--range', default='narrow', choices=list(RANGES), help='how far the controller may move each joint off the animation (bodygym/mjgpu.py RANGES); a checkpoint trained with a different range is rescaled to behave the same to start')
    ap.add_argument('--range-std', type=float, default=1.5, help='the joints whose range grows exploring this many times as far (in radians) as before')
    ap.add_argument('--classes', default='pistol,smg,rifle,lmg,shotgun,unarmed', help='the bodies to train: weapon classes and unarmed (unarmed alone: bodies without a gun)')
    ap.add_argument('--ent', type=float, default=0.0, help='entropy bonus. Not with clipped actions unless --noise-ceil holds it: the noise ran away to 30x the range in one run, and the controller chattered')
    ap.add_argument('--reset-std', action='store_true', help='start the action noise from its floor (--noise-floor) or 0.17, whatever the checkpoint had (one whose noise had run away)')
    ap.add_argument('--noise-ceil', type=float, default=4.0, help='the action noise never above this many times its floor (with --noise-floor)')
    ap.add_argument('--smooth-l1', type=float, default=1.0, help='penalty on how far the policy\'s intended joint commands change a step, in radians (its mean, not its noise): |change|')
    ap.add_argument('--smooth-l2', type=float, default=3.0, help='... and change squared (chatter between extremes costs a lot, a deliberate move little)')
    ap.add_argument('--noise-floor', type=float, default=0.0, help='the action noise never below this many times bodygym/mjgpu.py NOISE_FLOOR (radians per kind of joint: the arms 0.25, the legs 0.1); 0: no floor')
    ap.add_argument('--gate-lag', type=float, default=0.15, help='holding a pose: how far (rad, mean) from the animation it may be to pass a stage (a jittery controller sits near 0.18)')
    ap.add_argument('--gate-falls', type=float, default=0.2, help='a stage passes under this many unprovoked falls per minute')
    ap.add_argument('--gate-push', type=float, default=0.8, help='... and surviving this share of hard shoves (unless the stage sets its own)')
    ap.add_argument('--no-timeout', action='store_true', help='stay on a stage until it passes (by default it moves on after 4x the minimum)')
    ap.add_argument('--seed', type=int, default=1)
    ap.add_argument('--phase', default='stand', choices=['stand', 'walk', 'balance', 'basic'], help='walk: no assist, the follow helper eased off (WALK); balance: standing on its own first (BALANCE)')
    ap.add_argument('--init', default=None, help='start from this checkpoint (widened to --hidden if that is wider)')
    ap.add_argument('--critic-warmup', type=int, default=-1, help='updates that train only the critic first (default: 15 after widening, else 0)')
    a = ap.parse_args()
    global STAGES
    if a.phase == 'walk': STAGES = WALK
    if a.phase == 'balance': STAGES = BALANCE
    if a.phase == 'basic': STAGES = BASIC

    out = os.path.join(RUNS, a.name)
    os.makedirs(out, exist_ok=True)
    torch.manual_seed(a.seed)
    stage = a.stage if a.stage >= 0 else a.from_stage
    off = dict(RANGES[a.range])
    env = MjGpuEnv(per_class=a.per, seed=a.seed, classes=tuple(a.classes.split(',')), hist=a.hist, rate=a.rate, cfg=dict(STAGES[stage]) | {'off': off, 'only_unarmed': a.classes == 'unarmed'})
    dev = env.dev
    arch = dict(zip(('d', 'layers', 'heads', 'ff'), map(int, a.tfm.split(',')))) | {'snap': env.SNAP, 'hist': env.HIST} if a.arch == 'tfm' else None
    mk = lambda ob, ar: TfmActor(ob, env.ACT, **ar) if ar else None
    agent = Agent(env.OBS, env.ACT, [int(h) for h in a.hidden.split(',')], cobs=env.OBS + env.PRIV, actor=mk(env.OBS, arch)).to(dev)
    norm, ret_var, pnorm = TorchNorm(env.OBS, dev), TorchNorm(1, dev), TorchNorm(env.PRIV, dev)
    cin = lambda o, pv: torch.cat([o, pnorm(pv)], -1)  # (the critic's input: the observation and the privileged extras)
    if a.init:
        s0 = torch.load(a.init, map_location=dev, weights_only=False)
        if s0.get('hist', 3) != env.HIST and not s0.get('arch'): s0 = remap_hist(s0, s0.get('hist', 3), env)
        assert (s0.get('arch') or None) == arch or not (s0.get('arch') or arch), f"the checkpoint's actor is {s0.get('arch') or 'an MLP'}: resume with the same --arch/--tfm/--hist (bodygym.distill makes a Transformer from an MLP)"
        src = Agent(s0['obs'], env.ACT, s0['hidden'], cobs=s0.get('cobs'), actor=mk(s0['obs'], s0.get('arch'))).to(dev); src.load_state_dict(s0['agent'])
        if 'pnorm' in s0: pnorm.load(s0['pnorm'])
        if list(s0['hidden']) == agent.hidden and s0['obs'] == env.OBS and s0.get('cobs') == env.OBS + env.PRIV: agent.load_state_dict(s0['agent'])
        else:
            widen(src, agent)
            if a.critic_warmup < 0: a.critic_warmup = 15  # (a grown critic, new inputs: let it and the input statistics settle first)
        norm.load(s0['norm']); ret_var.load(s0['ret'])
        old = s0.get('off') or ({'thigh': s0['legoff'], 'shin': s0['legoff']} if s0.get('legoff') else {})
        k = env.offsets(old) / env.OFFV  # (per action slot: radians before over radians now)
        if (k - 1).abs().max() > 1e-6:
            # (an action now means a different number of radians: scale the outputs so the body does what it did, and let the
            # joints that gained range explore further than before)
            last = [m for m in agent.actor if isinstance(m, nn.Linear)][-1]
            with torch.no_grad():
                last.weight[:env.NA] *= k[:, None]; last.bias[:env.NA] *= k
                agent.log_std[:env.NA] += torch.log(k) + torch.where(k < 1 - 1e-6, torch.full_like(k, float(np.log(a.range_std))), torch.zeros_like(k))
            print(f'range: {old or "narrow"} -> {a.range}: {int((k < 1 - 1e-6).sum())} of {env.NA} joint actions widened (outputs rescaled, exploring x{a.range_std})', flush=True)
        if s0['obs'] < env.OBS:  # (new inputs, appended: their running statistics start fresh)
            k = env.OBS - s0['obs']
            norm.mean = torch.cat([norm.mean, torch.zeros(k, device=dev, dtype=norm.mean.dtype)]); norm.var = torch.cat([norm.var, torch.ones(k, device=dev, dtype=norm.var.dtype)])
        print(f"from {a.init} ({s0['hidden']} -> {agent.hidden}): {s0['total']:,} steps before", flush=True)
    floor = torch.log(env.noise_floor(a.noise_floor)) if a.noise_floor > 0 else None
    ceil = floor + float(np.log(a.noise_ceil)) if floor is not None else None
    if a.reset_std:
        with torch.no_grad(): agent.log_std.copy_(floor if floor is not None else torch.full_like(agent.log_std, float(np.log(0.17))))
    if floor is not None:
        with torch.no_grad(): agent.log_std.copy_(torch.minimum(torch.maximum(agent.log_std, floor), ceil))
        print(f'noise floor x{a.noise_floor}: mean {float(floor.exp().mean()):.3f} action units (the arms {float(floor.exp()[[j["aa"] for j in env.J if j["bone"].startswith("uarm")]].mean()):.3f})', flush=True)
    opt = torch.optim.Adam(agent.parameters(), lr=a.lr, eps=1e-5)
    update, total, in_stage = 0, 0, 0
    ck = os.path.join(out, 'latest.pt')
    if a.resume and os.path.exists(ck):
        s = torch.load(ck, map_location=dev, weights_only=False)
        agent.load_state_dict(s['agent']); opt.load_state_dict(s['opt']); norm.load(s['norm']); ret_var.load(s['ret'])
        if 'pnorm' in s: pnorm.load(s['pnorm'])
        so = s.get('off') or ({'thigh': s['legoff'], 'shin': s['legoff']} if s.get('legoff') else {})
        assert so == off, f"the checkpoint is trained for ranges {so or 'narrow'}: resume with --range of those, not {a.range}"
        update, total, stage = s['update'], s['total'], s['stage'] if a.stage < 0 else a.stage
        env.cfg.update(STAGES[stage])
        print(f'resumed {ck}: update {update}, {total:,} steps, stage {stage}')
    N, S = env.N, a.steps
    obs_b = torch.zeros((S, N, env.OBS), device=dev); act_b = torch.zeros((S, N, env.ACT), device=dev); cob_b = torch.zeros((S, N, env.OBS + env.PRIV), device=dev)
    logp_b, rew_b, done_b, val_b = (torch.zeros((S, N), device=dev) for _ in range(4))
    raw = env.reset(); norm.update(raw); pnorm.update(env.priv)
    ret_acc = torch.zeros(N, device=dev)
    prev_rad = torch.zeros(N, env.NA, device=dev); fresh = torch.ones(N, dtype=torch.bool, device=dev); jit_sum, jit_n = 0.0, 0
    stats = Stats()
    log = open(os.path.join(out, 'metrics.csv'), 'a', newline='')
    w = csv.writer(log)
    hdr = ['update', 'steps', 'minutes', 'stage', 'assist', 'sps', 'tier', 'n'] + Stats.DERIVED + Stats.KEYS + ['std', 'vloss', 'kl']
    first = ''
    if log.tell():
        with open(os.path.join(out, 'metrics.csv'), encoding='utf8') as f: first = f.readline().strip()
    if log.tell() and first != ','.join(hdr):  # (new columns: the old rows kept in metrics.<k>.csv)
        log.close(); k = 1
        while os.path.exists(os.path.join(out, f'metrics.{k}.csv')): k += 1
        os.rename(os.path.join(out, 'metrics.csv'), os.path.join(out, f'metrics.{k}.csv'))
        log = open(os.path.join(out, 'metrics.csv'), 'a', newline=''); w = csv.writer(log)
    if log.tell() == 0: w.writerow(hdr)
    t0 = time.time()
    # progress videos: the weights at a checkpoint, rendered in the background (gym/demo/progress.js --once), kept with them
    video = {'proc': None, 'at': -1e9}
    def render(wait=False):
        if not a.videos: return
        if video['proc'] and video['proc'].poll() is None:
            if not wait: return  # (one at a time; the last one waits its turn)
            video['proc'].wait()
        lg = open(os.path.join(out, 'videos.log'), 'a')
        # (the reel of the stage it's on, unless --video-segs names the killhouse's segments)
        reel = ['--segs', a.video_segs] if a.video_segs else ['--cfg', json.dumps(dict(env.cfg) | {'stage': stage})] + (['--unarmed'] if env.unarmed_only else [])
        video['proc'] = subprocess.Popen(['node', os.path.join(ROOT, 'gym', 'demo', 'progress.js'), a.name, '--once', '--keep', '--port', '8095'] + reel,
                                         cwd=ROOT, stdout=lg, stderr=subprocess.STDOUT)
        video['at'] = time.time()
        if wait: video['proc'].wait()
    print(f'{N} bodies, batch {N * S:,}, obs {env.OBS}, act {env.ACT}; stage {stage} (assist {env.cfg["assist"]})', flush=True)
    fm = torch.zeros(N, env.NA, device=dev)
    while True:
        tu = time.time(); jit_sum, jit_n = 0.0, 0
        # (the filter and the smoothness penalty eased in over --smooth-ramp minutes)
        ramp_s = min(1.0, (time.time() - t0) / 60 / a.smooth_ramp) if a.smooth_ramp > 0 else 1.0
        env.cfg['filt'] = a.filt * ramp_s
        al = float(np.exp(-env.SUB * STEP / env.cfg['filt'])) if env.cfg['filt'] > 0 else 0.0
        frac = 1.0 if not a.minutes else max(0.05, 1 - (time.time() - t0) / (a.minutes * 60))
        # (and eased in over the first 20 policy updates: a fresh optimiser's first steps move every weight by about
        # the whole learning rate, too much for a network that already knows what it's doing)
        ramp = min(1.0, max(0.05, (update - max(0, a.critic_warmup) + 1) / 20))
        for g in opt.param_groups: g['lr'] = a.lr * frac * ramp
        for t in range(S):
            o = norm(raw); co = cin(o, env.priv)
            with torch.no_grad():
                d = agent.dist(o); act = d.sample()
                # (what it means to do, in radians of joint target: through the same filter as the commands)
                fm = torch.where(fresh[:, None], d.loc[:, :env.NA].clamp(-1, 1), al * fm + (1 - al) * d.loc[:, :env.NA].clamp(-1, 1))
                mrad = fm * env.OFFV
                logp_b[t], val_b[t] = d.log_prob(act).sum(-1), agent.value(co)
            obs_b[t], act_b[t], cob_b[t] = o, act, co
            raw, r, done, ep = env.step(act)
            # the smoothness penalty: on the intended command (the mean), so the noise isn't punished for being noise
            dr = (mrad - prev_rad) * (~fresh)[:, None]
            r = r - ramp_s * (a.smooth_l1 * dr.abs().mean(-1) + a.smooth_l2 * (dr ** 2).mean(-1))
            jit_sum += float(dr.abs().sum()) / env.NA; jit_n += int((~fresh).sum())
            prev_rad = mrad; fresh = done.clone()
            norm.update(raw); pnorm.update(env.priv)
            ret_acc = ret_acc * a.gamma + r
            ret_var.update(ret_acc[:, None]); ret_acc[done] = 0
            rew_b[t] = r / float(ret_var.var.sqrt()[0] + 1e-8)
            done_b[t] = done.float()
            stats.add(ep)
        total += N * S
        with torch.no_grad():
            nv = agent.value(cin(norm(raw), env.priv)); adv = torch.zeros_like(rew_b); last = torch.zeros(N, device=dev)
            for t in reversed(range(S)):
                nxt = nv if t == S - 1 else val_b[t + 1]; nd = 1.0 - done_b[t]
                last = rew_b[t] + a.gamma * nxt * nd - val_b[t] + a.gamma * a.lam * nd * last
                adv[t] = last
            ret = adv + val_b
        bo, ba, bl, badv, bret, bv, bc = (x.reshape(N * S, *x.shape[2:]) for x in (obs_b, act_b, logp_b, adv, ret, val_b, cob_b))
        mb = N * S // a.minibatches
        kls, vls = [], []
        for _ in range(a.epochs):
            idx = torch.randperm(N * S, device=dev)
            for k in range(a.minibatches):
                j = idx[k * mb:(k + 1) * mb]
                d = agent.dist(bo[j]); lp = d.log_prob(ba[j]).sum(-1); ratio = (lp - bl[j]).exp()
                ad = badv[j]; ad = (ad - ad.mean()) / (ad.std() + 1e-8)
                pg = torch.max(-ad * ratio, -ad * ratio.clamp(1 - a.clip, 1 + a.clip)).mean()
                v = agent.value(bc[j]); vc = bv[j] + (v - bv[j]).clamp(-a.clip, a.clip)
                vl = 0.5 * torch.max((v - bret[j]) ** 2, (vc - bret[j]) ** 2).mean()
                loss = (pg if update >= max(0, a.critic_warmup) else 0 * pg) + a.vf * vl - (a.ent * d.entropy().sum(-1).mean() if update >= max(0, a.critic_warmup) else 0)
                opt.zero_grad(); loss.backward(); nn.utils.clip_grad_norm_(agent.parameters(), 0.5); opt.step()
                if floor is not None:
                    with torch.no_grad(): agent.log_std.copy_(torch.minimum(torch.maximum(agent.log_std, floor), ceil))
                with torch.no_grad(): kls.append(float(((ratio - 1) - (lp - bl[j])).mean())); vls.append(float(vl))
                if a.target_kl and kls[-1] > 2 * a.target_kl: break  # (far past it: stop now, not at the epoch's end)
            if a.target_kl and (np.mean(kls[-a.minibatches:]) > a.target_kl or kls[-1] > 2 * a.target_kl): break
        update += 1; in_stage += 1
        sm = stats.summary(); mins = (time.time() - t0) / 60; sps = int(N * S / (time.time() - tu)); std = float(agent.log_std.detach().exp().mean())
        for t, m in sm.items():
            w.writerow([update, total, round(mins, 2), stage, env.cfg['assist'], sps, TIERS[t], m['n']] + [round(m[k], 4) for k in Stats.DERIVED + Stats.KEYS] + [round(std, 4), round(np.mean(vls), 4), round(np.mean(kls), 5)])
        log.flush()
        line = ' | '.join(f"{TIERS[t][:6]} falls/min {m['falls_u']:.2f}+{m['falls_p']:.2f} push {m['push']:.0%} stepped {m['stepped']:.0%} ({m['step_cm']:.0f}cm) slip {m['slip_cm']:3.0f}cm steps {m['steps_min']:4.1f} sway {m['sway_cm']:4.1f} lag {m['lag']:.2f}" for t, m in sm.items())
        print(f'u{update:4d} {total / 1e6:7.1f}M {mins:5.1f}m s{stage} a{env.cfg["assist"]:.2f} f{env.cfg.get("follow", 1):.2f} {sps:7d}/s std {std:.2f} jit {np.degrees(jit_sum / max(jit_n, 1)):.1f}deg ({np.degrees(jit_sum / max(jit_n, 1)) * env.rate:.0f}/s) kl {np.mean(kls):.4f} | {line}', flush=True)
        top = len(STAGES) - 1 if a.last_stage < 0 else min(a.last_stage, len(STAGES) - 1)
        if stage < top and a.stage < 0 and in_stage >= MIN_UPDATES and sm:
            # passed on body control alone (aim and shooting wait until it can stand, change pose and walk): strong, weak
            # and unarmed bodies rarely fall unprovoked, survive hard shoves, and keep where they're put
            lag_max = a.gate_lag if env.cfg.get('clips', 'all') in ('static', 'still') else 0.4
            gate = [t for t in (0, 1, 4) if t in sm]
            ok = bool(gate) and (env.unarmed_only or all(t in sm for t in (0, 1))) and all(sm[t]['falls_u'] < a.gate_falls and not sm[t]['push'] < env.cfg.get('gate_push', a.gate_push) and sm[t]['lag'] < lag_max for t in gate)
            if ok or (in_stage >= 4 * MIN_UPDATES and not a.no_timeout):
                stage += 1; in_stage = 0; env.cfg.update(STAGES[stage]); stats = Stats()
                print(f'---- curriculum: stage {stage}: {STAGES[stage]}', flush=True)
        done_now = (a.updates and update >= a.updates) or (not a.updates and a.minutes and mins >= a.minutes)
        if update % a.save == 0 or done_now:
            s = {'agent': agent.state_dict(), 'opt': opt.state_dict(), 'norm': norm.state(), 'ret': ret_var.state(), 'pnorm': pnorm.state(), 'update': update, 'total': total, 'stage': stage,
                 'hidden': agent.hidden, 'obs': env.OBS, 'act': env.ACT, 'cobs': env.OBS + env.PRIV, 'off': off, 'hist': env.HIST, 'arch': arch, 'rate': env.rate, 'filt': a.filt}
            torch.save(s, ck + '.tmp'); os.replace(ck + '.tmp', ck)  # (a crash mid-write leaves the last one whole)
            if update % (a.save * 5) == 0: torch.save(s, os.path.join(out, f'u{update}.pt'))
            export_json(agent, SimpleNamespace(mean=norm.mean.cpu().numpy(), std=norm.std, clip=norm.clip), os.path.join(out, 'mjpolicy.json'), {'run': a.name, 'update': update, 'steps': total, 'stage': stage, 'assist': env.cfg['assist'], 'follow': env.cfg.get('follow', 1), 'hidden': agent.hidden, 'body': 'mujoco', 'off': off, 'hist': env.HIST, 'rate': env.rate, 'filt': env.cfg['filt']})
            stats.write_poses(out)
            if time.time() - video['at'] >= a.videos * 60 or done_now: render(wait=done_now)
        if done_now: break
    log.close()
    print(f'done: {total:,} steps in {(time.time() - t0) / 60:.1f} min -> {out}')


if __name__ == '__main__':
    main()

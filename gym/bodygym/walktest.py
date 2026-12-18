"""A walker measured: suites of cells in gym/walktests/*.json, one runner, the whole setup saved with the results.

    python -m bodygym.walktest runs/student2/latest.pt                      (every suite its stage has the inputs for)
    python -m bodygym.walktest runs/armed8b/latest.pt --suites turn,shoot
    python -m bodygym.walktest runs/armed9/latest.pt --against runs/armed8b/latest.pt     (both, side by side; what got worse, exit 1)
Writes runs/<name>/tests/<suite>.json (a checkpoint measured already, by the same suite and code, is read from there; --again: anew).

A suite: {"about", "terrain": "flat" or "tiles", "seconds", "from" (the second the numbers start), "walkers" (a cell), "gun": "kv47", "vary" or "old",
  "stage": {settings of the stage changed}, "show": [columns], "cells": [...]}. A cell (a list is each of its values; several lists, every combination):
  weapon  none, rifle, pistol            kg, recoil   the class's own by default (3.5 and 1.8; 1.0 and 1.5)
  state   lowered, up (on an aim, no shot asked), shoot                  aim   [yaw, pitch] degrees from ahead (it goes round with the walker), "targets": a new
  first   lowered or up: the gun until the last telling, state after       one every 3 s, or "led": into the turn told as the game leads one (0.65 rad, 0.1 down)
  fwd, side, turn (m/s, m/s right, rad/s left), crouch 0-1, lean -1 to 1; at: {"2": {"turn": 2.5}}  (told from 2 s on)
  at: {"2": {"target": 135}}             someone to shoot appears 135 degrees round to the left of where the walker faces then, and stays there in the world.
          From then the turn, the speed, the aim, the gun up and the shot asked are the game's own (GAME below, from js/walker.ts): standing (or "fwd": 0
          with it: stopping) it is turned to face them; going on, it keeps its way, turned part of the way to them. The unarmed are only turned.
  mirror  true: every other walker is told the other way round (turn, side, lean, the aim's yaw, the target's side): both sides in one row
  wound   {"part", "strength"}           push  {"t", "dv": [right, ahead], "body": "pelvis" or "chest"}
  cover   "right", "left" or "low" (the corner's open side), low 0-1: peeked from that crouch; the stage tells the walker when to come out
  reach   chest, belt, well, door, holster, gun, front: asked at 1 s       tile {"kind", "level"}
It is measured at the checkpoint's own stage. What a cell tells is put in after the env's own timers and before the walker sees it, and it is
checked each step that the env left it so. A walker that falls is counted once and no more. Each cell's walkers are in 4 blocks: the spread between
them is how sure a number is. A stage without the inputs for some of a suite's cells is measured on the rest.

Of a turn (the last telling's, or to a target): share: of the turn told the part made, as training logs it ("of the turn told": over 0.25 s, each decision
a turn over 0.3 rad/s is told); turned: degrees round the way told in the 2 s after; t90: s to 90 degrees (never: the time there was); lr: the share to
the left less the share to the right; stock, d_stock: cm the butt (a pistol: its grip) is from its place on the chest in those 2 s, and more than in the
second before; bore: degrees between the bore and the aim told, the gun up, in those 2 s. Of a target, s from its appearing, the median of the walkers and
the slowest tenth's (90): t_on the bore within the cell's "within" of the target itself, t_hit the first hit, t_face the body within 0.35 rad of where the
game turns it (there the game tells no more turn); never there in the time: that time. never: the share with no hit (no shot asked: gun never on; unarmed:
never faced). t_left, t_right, lr_s: that time's median with the target to the left and to the right, and their difference. slows: m/s along its way
lost in the 2 s after, against the second before."""
import argparse, glob, itertools, json, math, os, sys

import torch

from . import gunset
from .mjgpu import qconj, qrot
from .terrain import KINDS_LONG
from .walkgpu import DT, EP_LEN, PMAG, STAGES
from .walksetup import code, load, make_env

HERE = os.path.dirname(os.path.abspath(__file__)); DIR = os.path.join(HERE, '..', 'walktests'); BLOCKS = 4
CELL = dict(name=None, weapon='none', kg=None, recoil=None, state='lowered', first=None, aim=[0, 0], within=0.06, fwd=0.0, side=0.0, turn=0.0, crouch=0.0, lean=0.0, at=None, mirror=False, wound=None, push=None, cover=None, low=0.0, reach=None, tile=None)
SUITE = dict(about='', terrain='flat', seconds=9, walkers=96, gun='kv47', stage={}, show=None, cells=None, seed=1, radius=0.06); SUITE['from'] = 3
TOLD = ('fwd', 'side', 'turn', 'crouch', 'lean')
# the game's own telling of a walker with someone to shoot (js/walker.ts, follow): the turn 2.5 x how far round it has to come, to 2.5 rad/s (1.5 going over 1 m/s);
# standing, none told within 0.35 rad; the aim at most 0.65 rad off its front while it has further than that to come round, 1.1 after; a turn with no one to
# shoot led by the gun 0.65 rad, 0.1 down; going over 'slow' it faces its way, turned half the way to the target (0.5 at most), slower into a sharp turn
GAME = dict(gain=2.5, rate=2.5, rate_going=1.5, near=0.35, reach=(0.65, 1.1), lead=(0.65, -0.1), slow=(0.55, 0.25), part=(0.5, 1.0), sharp=((1.2, 0.3), (0.6, 0.6)), back=0.8, sidle=0.6)
AFTER = 2.0  # (s: what a turn costs is measured this long from its telling, against the second before)
REACH = ('chest', 'belt', 'well', 'door', 'holster', 'gun', 'front')
# each number: is more better (1), less (-1), or only shown (0); how much worse is worse at least, beyond twice the blocks' spread; its format
# (2: the nearer nought the better)
JUDGE = dict(fell=(-1, 0.03, '{:.0%}'), goes=(0, 0, '{:.2f}'), off=(-1, 0.06, '{:.2f}'), turns=(0, 0, '{:+.2f}'), turn_off=(-1, 0.1, '{:.2f}'), t90=(-1, 0.25, '{:.1f}s'),
             pelvis=(0, 0, '{:+.0f}'), chest=(0, 0, '{:+.0f}'), head=(0, 0, '{:+.0f}'), stoop=(-1, 3, '{:.0f}'), leans=(0, 0, '{:+.0f}'), height=(0, 0, '{:.2f}'),
             air=(0, 0, '{:.0%}'), steps=(0, 0, '{:.1f}'), effort=(-1, 0.05, '{:.2f}'),
             shots=(1, 0.3, '{:.1f}'), hit=(1, 0.05, '{:.0%}'), aim_off=(-1, 0.7, '{:.1f}'), unasked=(-1, 0.1, '{:.2f}'),
             on_leg=(0, 0, '{:.0%}'), too_little=(-1, 0.05, '{:.0%}'), clear=(1, 0.04, '{:.0%}'), seen=(-1, 0.03, '{:.0%}'),
             reached=(1, 0.06, '{:.0%}'), in_s=(-1, 0.3, '{:.1f}s'), back=(1, 0.08, '{:.0%}'), crossed=(1, 0.06, '{:.0%}'),
             share=(1, 0.05, '{:.0%}'), lr=(2, 0.08, '{:+.2f}'), turned=(1, 8, '{:.0f}'), stock=(-1, 1.0, '{:.1f}'), d_stock=(-1, 1.0, '{:+.1f}'), bore=(-1, 1.5, '{:.1f}'),
             t_on=(-1, 0.2, '{:.1f}s'), t_on90=(-1, 0.4, '{:.1f}s'), t_hit=(-1, 0.2, '{:.1f}s'), t_hit90=(-1, 0.4, '{:.1f}s'), t_left=(0, 0, '{:.1f}s'), t_right=(0, 0, '{:.1f}s'), lr_s=(2, 0.3, '{:+.1f}s'),
             never=(-1, 0.05, '{:.0%}'), t_face=(-1, 0.2, '{:.1f}s'), t_face90=(-1, 0.4, '{:.1f}s'), slows=(-1, 0.1, '{:+.2f}'))


def stop(m): raise SystemExit('walktest: ' + m)


def short(k, v):
    """A value as it goes in a cell's name."""
    if k in ('weapon', 'state', 'cover', 'reach'): return str(v)
    if k == 'aim': return f'aim {v}'
    if k == 'first': return f'{v} first'
    if k == 'tile': return f'{v["kind"]} L{v["level"]}'
    if k == 'wound': return f'{v["part"]} {v["strength"]:.0%}' if v else 'whole'
    if k == 'push': return f'push {v["dv"]}'
    if k == 'at': return ' '.join(f'{a} {b}' for t in v.values() for a, b in t.items())
    return f'{k} {v}'


def expand(suite, name):
    """The suite with its cells written out, refused if anything in it is unknown or cannot be."""
    for k in suite:
        if k not in SUITE: stop(f'{name}: no "{k}" in a suite; there are {", ".join(SUITE)}')
    S = dict(SUITE, **suite); out = []
    for c in S['cells']:
        for k in c:
            if k not in CELL: stop(f'{name}: no "{k}" in a cell; there are {", ".join(CELL)}')
        many = [k for k, v in c.items() if isinstance(v, list) and k != 'aim']
        for vals in itertools.product(*(c[k] for k in many)):
            d = dict(CELL, **c); d.update(zip(many, vals))
            d['name'] = ' '.join(x for x in [c.get('name') or ''] + [short(k, v) for k, v in zip(many, vals)] if x); out.append(d)
    for d in out:
        def say(m): stop(f'{name}, "{d["name"]}": {m}')
        if d['weapon'] not in ('none', 'rifle', 'pistol') or d['state'] not in ('lowered', 'up', 'shoot'): say('weapon or state')
        if d['weapon'] == 'none' and (d['state'] != 'lowered' or d['cover']): say('up, shoot and cover want a gun')
        tl = [dict(t=0.0, **{k: d[k] for k in TOLD})] + [dict(t=float(t), **v) for t, v in sorted((d['at'] or {}).items(), key=lambda x: float(x[0]))]
        for a, b in zip(tl, tl[1:]):
            for k in b:
                if k not in TOLD + ('t', 'target'): say(f'"{k}" cannot be told later; {", ".join(TOLD)} and target can')
            for k in TOLD: b.setdefault(k, a[k])
        if any('target' in x for x in tl[:-1]): say('a target appears at the last telling')
        tg = d['target'] = tl[-1].pop('target', None)
        if d['first'] not in (None, 'lowered', 'up') or (d['first'] and (len(tl) < 2 or d['weapon'] == 'none')): say('first is lowered or up, of a gun, until the last telling')
        if any(x['state'] != 'lowered' and math.hypot(x['fwd'], x['side']) > 1.8 for x in [dict(x, state=d['first'] or d['state']) for x in tl[:-1]] + [dict(tl[-1], state=d['state'])]): say('over 1.8 m/s the gun is carried: the stage lowers it')
        if d['aim'] == 'led' and (d['state'] != 'up' or tg is not None): say('a led aim is a gun up with no shot asked and no target')
        if isinstance(d['aim'], str) and d['aim'] not in ('targets', 'led'): say('an aim is [yaw, pitch], "targets" or "led"')
        if tg is not None and (not 0 < abs(tg) < 180 or any(x['turn'] or x['side'] or x['lean'] or x['fwd'] < 0 for x in tl) or d['aim'] == 'targets' or (d['weapon'] == 'none') != (d['state'] == 'lowered') or d['tile'] or d['cover'] or d['reach']):
            say('a target is 0 to 180 degrees round (not 180: neither way is nearer), the walker standing or going ahead, its turns and its aim the game\'s; a gun is up or shoots at it')
        if d['mirror'] and (d['wound'] or d['push'] or d['cover'] or d['reach'] or d['tile'] or d['aim'] == 'targets'): say('mirrored: turns, side-steps, leans, aims and targets')
        if (d['tile'] is not None) != (S['terrain'] == 'tiles'): say('a tile and terrain "tiles" go together')
        if d['tile'] and (d['tile']['kind'] not in KINDS_LONG[1:] or not 0 <= d['tile']['level'] <= 9 or any(x['turn'] for x in tl)): say('no such tile, or a turn told on one (the stage steers there)')
        if d['cover'] and (d['cover'] not in ('right', 'left', 'low') or any(x[k] for x in tl for k in TOLD)): say('cover is right, left or low, and tells the walker itself')
        if d['reach'] and (d['reach'] not in REACH or any(x[k] for x in tl for k in TOLD)): say(f'a reach is one of {", ".join(REACH)}, standing')
        if d['reach'] == 'holster' and d['weapon'] != 'pistol': say('only a pistol is holstered')
        if d['reach'] in ('well', 'gun') and d['weapon'] == 'none': say('the well and about the gun want a gun')
        if d['wound'] and (set(d['wound']) != {'part', 'strength'} or not 0 < d['wound']['strength'] <= 1): say('a wound is part and strength')
        if d['push'] and (set(d['push']) != {'t', 'dv', 'body'} or d['push']['body'] not in ('pelvis', 'chest')): say('a push is t, dv and body')
        d['told'] = tl
    if len({d['name'] for d in out}) != len(out): stop(f'{name}: two cells with one name')
    if S['seconds'] * 60 >= EP_LEN: stop(f'{name}: an episode is {EP_LEN * DT:.0f} s')
    S['cells'] = out; return S


def wants(S, stage):
    """Why a checkpoint of this stage cannot be measured on this suite ('' if it can)."""
    st = STAGES[stage]; C = S['cells']
    if st.get('getup'): return 'a get-up model'
    for what, need in (('cover', any(c['cover'] for c in C) and not st.get('covshare')), ('reaching', any(c['reach'] for c in C) and not st.get('grab')), ('wounds', any(c['wound'] for c in C) and not st.get('hurt')),
                       ('general gun', any(c['weapon'] != 'none' for c in C) and S['gun'] != 'old' and not st.get('guns')), ('running', any(x['fwd'] > 1.8 for c in C for x in c['told']) and not st.get('jog'))):
        if need: return f'its stage ({stage}) has no {what}'
    return ''


def fit(S, stages):
    """The suite with the cells these stages all have the inputs for, and why the rest are left out."""
    keep, why = [], []
    for c in S['cells']:
        no = [w for w in (wants(dict(S, cells=[c]), s) for s in stages) if w]
        if no: why += [x for x in no[:1] if x not in why]
        else: keep.append(c)
    return dict(S, cells=keep), why


def ask(env, C, rep, rch, pis):
    """The reaches, as the gym asks them: a point on the body, on the gun, or a door's handle."""
    N, dv = env.n, env.dev; kind = rep([REACH.index(c['reach']) if c['reach'] else -1 for c in C]); r3 = lambda: torch.rand(N, device=dv); P = lambda x, y, z: torch.stack([x, y, z], -1)
    vec = lambda p, r: torch.where(pis[:, None], torch.tensor(p, device=dv), torch.tensor(r, device=dv)); full = lambda v: torch.full((N,), v, device=dv)
    lo, hi = vec([-0.10, -0.20, -0.20], [-0.12, -0.25, -0.45]), vec([0.10, 0.10, 0.05], [0.12, 0.15, 0.05])
    anchor = torch.ones(N, dtype=torch.long, device=dv); off = P(-0.1 + 0.2 * r3(), 0.15 * r3(), full(-0.18))  # (the chest's pouch)
    for k, a, o in ((1, 0, P(full(-0.2), -0.05 + 0.1 * r3(), -0.05 + 0.1 * r3())), (2, 2, torch.where(pis[:, None], torch.tensor(PMAG, device=dv).expand(N, 3), env.g_mag)), (4, 0, P(0.22 + 0.05 * r3(), -0.2 + 0.2 * r3(), -0.04 + 0.1 * r3())),
                    (5, 2, lo + (hi - lo) * torch.rand(N, 3, device=dv)), (6, 1, P(-0.30 + 0.55 * r3(), -0.10 + 0.45 * r3(), -0.15 - 0.30 * r3()))):
        anchor = torch.where(kind == k, a, anchor); off = torch.where((kind == k)[:, None], o, off)
    hand = torch.where(kind == 4, 1.0, full(-1.0))
    env.ask_reach(rch & (kind != 3) & (kind != 4), hand, anchor, off, secs=4)
    if bool((kind == 4).any()): env.ask_reach(kind == 4, hand, anchor, off, secs=5)
    th = -(0.2 + 0.8 * r3()); r = 0.35 + 0.25 * r3()
    if bool((kind == 3).any()): env.ask_pick(kind == 3, hand, P(r * th.sin(), 0.9 + 0.25 * r3(), -r * th.cos()), secs=4)


def run(pol, S, sname):
    C = S['cells']; n = S['walkers']; assert n % BLOCKS == 0, 'walkers in fours'
    N = n * len(C); dv = 'cuda'; torch.manual_seed(S['seed']); tiles = S['terrain'] == 'tiles'; over = dict(S['stage'])
    if STAGES[pol.stage].get('carry'): over['carry'] = 0  # (training's: every gun lowered. A suite says which are up)
    if STAGES[pol.stage].get('cover'): over['covshare'] = 1.0 if any(c['cover'] for c in C) else 0.0
    env = make_env(pol.stage, N, terrain=tiles, seed=S['seed'], long=tiles or None, graphs=True, **over)
    rep = lambda xs: torch.tensor(xs, device=dv).repeat_interleave(n); ar = torch.arange(N, device=dv); Z = lambda: torch.zeros(N, device=dv)
    if tiles: env.kind[:] = rep([KINDS_LONG.index(c['tile']['kind']) for c in C]); env.level[:] = rep([c['tile']['level'] for c in C])
    gunset.fix(env, pol.stage, '' if S['gun'] == 'old' else S['gun']); env.reach_r = env.reach_ra = S['radius']
    env.reset(); env.sc_on[:] = False
    for i, c in enumerate(C):
        ix = ar[i * n:(i + 1) * n]; env.arm(ix, c['weapon'], kg=c['kg'], recoil=c['recoil'])
        if c['wound']: env.weaken(ix[:, None], c['wound']['part'], c['wound']['strength'])
    armed, pis = env.armed.clone(), env.pistol.clone(); cov = rep([bool(c['cover']) for c in C]); rch = rep([bool(c['reach']) for c in C])
    ready = (rep([c['state'] != 'lowered' for c in C]) | cov) & armed; want = rep([c['state'] == 'shoot' for c in C]) & armed; within = rep([float(c['within']) for c in C])
    tgt = rep([c['aim'] == 'targets' for c in C]); ya, pa = (rep([0.0 if isinstance(c['aim'], str) else math.radians(c['aim'][j]) for c in C]) for j in (0, 1))
    if bool(cov.any()):  # (the stage's own cover, its kind and side as told, begun hidden)
        env._cover_new(ar); env.cov_set[:] = True; side = rep([-1.0 if c['cover'] == 'left' else 1.0 for c in C])
        env.cov_kind[:] = torch.where(cov, rep([2 if c['cover'] == 'low' else 1 for c in C]), 0); env.cov_side[:] = side; env.cov_edge[:] = side * env.cov_edge.abs(); env.cov_low[:] = rep([float(c['low']) for c in C])
        o = env.qpos[:, 0:3].clone(); o[:, 1] = env._ground(env.qpos[:, 0:1], env.qpos[:, 2:3])[:, 0]; env.cov_o[:] = o
        env.want[:] = False; env.cov_since[:] = 0; env.twant[:] = (90 + 90 * torch.rand(N, device=dv)).long()
    t_last = rep([float(c['told'][-1]['t']) for c in C]); turn_last = rep([float(c['told'][-1]['turn']) for c in C]); turning = rep([bool(c['turn'] or c['at']) for c in C])
    aimt = None; up3 = env.ey.expand(N, 3); nan = float('nan'); B = env.bid
    sg = torch.where(rep([bool(c['mirror']) for c in C]) & (ar % 2 == 1), -1.0, 1.0)  # (mirrored: every other walker told it the other way)
    has_t = rep([c['target'] is not None for c in C]); bear = rep([math.radians(c['target'] or 0.0) for c in C]) * sg; led = rep([c['aim'] == 'led' for c in C])
    low1 = rep([c['first'] == 'lowered' for c in C]); up1 = rep([c['first'] == 'up' for c in C]); ya = torch.where(led, 0.0, ya) * sg; pa = torch.where(led, 0.0, pa)
    way_ = torch.where(has_t, bear, turn_last * sg).sign(); y_at = Z() + nan; G = dict(ev=has_t & False, to=Z(), tg=Z())
    wrap = lambda a: torch.remainder(a + math.pi, 2 * math.pi) - math.pi; Gm = GAME

    def game(w, yaw, ev):
        """What the game tells those with a target (the bearing from where they faced when it appeared; the host taken to face it and to go on the way it went)."""
        tg = y_at + bear; sp = w[:, 0]; going = sp > 0; path = going & (sp > Gm['slow'][0] + Gm['slow'][1] * (-(y_at - tg).cos()).clamp_min(0))
        part = torch.where(path & armed & (sp < 1.8), (Gm['part'][0] * wrap(tg - y_at).clamp(-Gm['part'][1], Gm['part'][1])), torch.zeros_like(sp))
        to = torch.where(path, y_at + part, tg); err = wrap(to - yaw); top = torch.where(going & (sp > 1), Gm['rate_going'], Gm['rate']); tr = (Gm['gain'] * err).clamp(-top, top)
        s2 = torch.minimum(sp, torch.where(w[:, 3] > 0.3, 1.2 - 0.5 * w[:, 3], 3.0)) * torch.where(err.abs() > Gm['sharp'][0][0], Gm['sharp'][0][1], torch.where(err.abs() > Gm['sharp'][1][0], Gm['sharp'][1][1], 1.0))
        al = wrap(y_at - yaw); f = (al.cos() * s2).clamp(-Gm['back'], 3.0); sd = (-al.sin() * s2).clamp(-Gm['sidle'], Gm['sidle']); sd = torch.where((sd.abs() > 0.05) & (f > 1.2), 0.5 * sd, sd)
        stood = ~going & (err.abs() <= Gm['near']); cm = torch.stack([f, sd, tr], -1) * (~stood)[:, None].float()
        reach = torch.where(err.abs() > Gm['near'], Gm['reach'][0], Gm['reach'][1]); o = wrap(tg - yaw)
        G.update(ev=ev, to=to, tg=tg); return cm, torch.hypot(cm[:, 0], cm[:, 1]) <= 1.8, o.abs() < reach, -torch.minimum(torch.maximum(o, -reach), reach)

    def tell(t):
        """What each walker is told now; which of them the stage is telling (behind cover, reaching)."""
        nonlocal aimt
        w = torch.tensor([[next(x for x in reversed(c['told']) if t * DT >= x['t'] - 1e-9)[k] for k in TOLD] for c in C], device=dv, dtype=torch.float32).repeat_interleave(n, 0)
        w[:, 1] *= sg; w[:, 2] *= sg; w[:, 4] *= sg; yaw = env._heading()[0]; aft = t * DT >= t_last - 1e-9; ev = has_t & aft; rd, wn, at = ready & ~(low1 & ~aft), want & ~((low1 | up1) & ~aft), None
        if bool(ev.any()):
            y_at[:] = torch.where(ev & y_at.isnan(), yaw, y_at); cg, slow_, inr, at = game(w, yaw, ev)
            w[:, :3] = torch.where(ev[:, None], cg, w[:, :3]); rd = torch.where(ev, armed & slow_, rd); wn = torch.where(ev, want & slow_ & inr, wn)
        own = cov | (rch & (env.pick | env.hand_off | env.draw | (env.pick_grace > 0))); cm = torch.stack([w[:, 0], w[:, 1], env.cmd[:, 2] if tiles else w[:, 2]], -1)
        env.cmd[:] = torch.where(own[:, None], env.cmd, cm); env.still[:] = torch.where(own, env.still, (w[:, :3].abs().sum(-1) == 0).float())
        env.depth[:] = torch.where(own, env.depth, w[:, 3]); env.lean[:] = torch.where(own, env.lean, w[:, 4])
        for x in (env.tcmd, env.taim, env.tready): x[:] = 10 ** 6
        env.push_next[:] = 10 ** 9; env.twant[:] = torch.where(cov, env.twant, 10 ** 6); env.tol[:] = torch.where(cov, env.tol, within)
        env.ready[:] = rd; env.want[:] = torch.where(cov, env.want, wn)
        if not env.st.get('gait'): env.freq[:] = env.clock(env.cmd)
        yq = env._heading()[1]; way = lambda y, p: qrot(yq, torch.stack([y.sin() * p.cos(), p.sin(), -y.cos() * p.cos()], -1))
        if t % 180 == 0 or aimt is None: r = torch.rand(N, 2, device=dv) * 2 - 1; aimt = way(r[:, 0] * math.radians(60), r[:, 1] * math.radians(20))
        ld = led & (w[:, 2] != 0); a1 = way(ya - w[:, 2].sign() * Gm['lead'][0] * ld, pa + Gm['lead'][1] * ld)  # (an aim's yaw is + to the right, a turn + to the left)
        if at is not None: a1 = torch.where(ev[:, None], way(at, torch.zeros_like(at)), a1)
        env.aimw[:] = torch.where(cov[:, None], env.aimw, torch.where(tgt[:, None], aimt, a1))
        return own

    T, T0 = int(S['seconds'] / DT), int(S['from'] / DT); live = torch.ones(N, dtype=torch.bool, device=dv); M = {}; bad = 0; prev = None
    cnt, fell, crossed, cum, back, shots, hits, una, asked, clr, clrn, see, seen = (Z() for _ in range(13)); t90 = Z() + nan; tgot = Z() + nan; got = torch.zeros(N, dtype=torch.bool, device=dv)
    ye, sh, shn, sto, ston, sto0, ston0, bo, bon, v2, v2n, v0, v0n = (Z() for _ in range(13)); turned, t_on, t_hit, t_face = (Z() + nan for _ in range(4)); enz = env.enz.expand(N, 3)
    def add(k, x, m): M[k] = M.get(k, 0) + torch.where(m, x, torch.zeros_like(x))
    with torch.no_grad():
        for t in range(T):
            own = tell(t); now = t * DT
            if t == int(1 / DT) and bool(rch.any()): ask(env, C, rep, rch, pis); own = own | rch
            for i, c in enumerate(C):
                if c['push'] and t == int(c['push']['t'] / DT):
                    ix = ar[i * n:(i + 1) * n]; d = c['push']['dv']
                    env.shove(ix, torch.tensor([d[0], 0.0, -d[1]], device=dv, dtype=torch.float32).expand(n, 3), torch.full((n,), int(c['push']['body'] == 'chest'), device=dv), torch.full((n,), 6, device=dv))
            obs = env._observe()
            if t == 0: assert any(torch.equal(obs[:, i:i + 3], env.cmd) for i in range(obs.shape[1] - 2)), 'the command is not among the inputs'
            cmd, dep, ln, rdy, wnt = (x.clone() for x in (env.cmd, env.depth, env.lean, env.ready, env.want)); y0 = env._heading()[0].clone(); aim0 = env.aimw.clone(); cool = env.cool <= 0
            _, _, done, info = env.step(pol(obs)); m = live & ~done
            fell += (live & info['fell']).float()
            if bool(done.any()): ix = done.nonzero().squeeze(-1); first = live[ix]; crossed[ix[first]] = info['ep']['crossed'][first]
            ah = env._aim_h(aim0); off_ = torch.atan2(ah[:, 0], -ah[:, 2]).abs()  # (a target gone 80 degrees round is drawn anew by the env, with its own request; told again before it is seen)
            live = m; chk = m & ~own & ~rch  # (told one thing and scored on another is no measurement)
            bad += int((chk & ((env.cmd[:, :2 if tiles else 3] != cmd[:, :2 if tiles else 3]).any(-1) | (env.depth != dep) | (env.lean != ln) | (env.ready != rdy) | (((env.want != wnt) | ((env.aimw != aim0).any(-1) & armed)) & (off_ < 1.3)))).sum())
            yaw, yq = env._heading(); iy = qconj(yq); dy = torch.remainder(yaw - y0 + math.pi, 2 * math.pi) - math.pi
            cum = torch.where(m & (now >= t_last), cum + dy, cum); t90 = torch.where(t90.isnan() & (cum * way_ >= math.pi / 2) & m, now - t_last, t90)
            g = (env.pick_got > 0) & ~got & rch & m; tgot = torch.where(g, now - 1, tgot); got |= g
            # ---- a turn: the share of it made as training counts it, how far round in AFTER s, what it costs the gun's hold and the speed; a target: when the gun, a hit and the body got there
            since = now + DT - t_last; aft = now >= t_last - 1e-9; tn = cmd[:, 2]; ye = ye + (dy / DT - ye) * (DT / 0.25); tm = m & aft & (tn.abs() > 0.3)
            sh += torch.where(tm, (ye * tn.sign() / tn.abs().clamp_min(0.3)).clamp(-0.5, 1.0), Z()); shn += tm
            turned = torch.where(turned.isnan() & m & (since >= AFTER - 1e-6), torch.rad2deg(cum * way_), turned)
            w2 = m & aft & (since <= AFTER + 1e-6); w0 = m & ~aft & (now >= t_last - 1 - 1e-9); es = info['e_stock'] * 100; vp = -(env.qvel[:, 0] * y_at.sin() + env.qvel[:, 2] * y_at.cos()); vh = -(env.qvel[:, 0] * y0.sin() + env.qvel[:, 2] * y0.cos())
            sto += torch.where(w2, es, Z()); ston += w2; sto0 += torch.where(w0, es, Z()); ston0 += w0; bo += torch.where(w2 & rdy, torch.rad2deg(info['e_shot']), Z()); bon += w2 & rdy
            v2 += torch.where(w2 & has_t, vp, Z()); v2n += w2 & has_t; v0 += torch.where(w0, vh, Z()); v0n += w0
            if bool(has_t.any()):
                e = m & G['ev']; tv = torch.stack([-G['tg'].sin(), Z(), -G['tg'].cos()], -1); eb = torch.acos((qrot(env._gunq(), enz) * tv).sum(-1).clamp(-1, 1))
                t_on = torch.where(t_on.isnan() & e & armed & (eb < within), since, t_on); t_hit = torch.where(t_hit.isnan() & e & info['hit'], since, t_hit)
                t_face = torch.where(t_face.isnan() & e & (wrap(G['to'] - yaw).abs() <= Gm['near']), since, t_face)
            if bool(cov.any()):
                late = m & cov & (env.cov_since > 60); clr += (late & env.want & env.cov_clear).float(); clrn += (late & env.want).float(); see += (late & ~env.want).float() * env.cov_expo; seen += (late & ~env.want).float()
            if t < T0: continue
            cnt += m; v = qrot(iy, env.qvel[:, 0:3]); s = cmd[:, :2].norm(dim=-1, keepdim=True); d = torch.where(s > 0, cmd[:, :2] / s.clamp_min(1e-6), torch.tensor([1.0, 0.0], device=dv))
            add('goes', -v[:, 2] * d[:, 0] + v[:, 0] * d[:, 1], m); add('turns', dy / DT * sg, m)  # (mirrored: + the way the cell says)
            for nm, b in (('pelvis', 'pelvis'), ('chest', 'chest'), ('head', 'neck')):
                u = qrot(iy, qrot(env.xquat[:, B[b]], up3)); add(nm, torch.rad2deg(torch.atan2(-u[:, 2], u[:, 1])), m)
                if nm == 'chest': add('leans', torch.rad2deg(torch.atan2(u[:, 0], u[:, 1])), m)
            add('height', env.qpos[:, 1] - env._ground(env.qpos[:, 0:1], env.qpos[:, 2:3])[:, 0], m); add('effort', env.S['effort'], m)
            dn = env._feet()[0] < 0.02; add('air', (~dn).all(-1).float(), m)
            if prev is not None: add('steps', (dn & ~prev).float().sum(-1) / DT, m)
            prev = dn; env._pain(dn.float()); add('left', env.load[:, 0], m); add('right', env.load[:, 1], m); add('few', (env.load_ema.min(-1).values < 0.2).float(), m)
            w = wnt & m; shots += (info['fire'] & w).float(); hits += (info['hit'] & w).float(); asked += w.float(); add('aim_off', torch.rad2deg(info['e_shot']), w); una += (armed & (env.last[:, env.AJ] > 0) & ~wnt & m & cool).float()
        back = ((env.eq[:, 0] > 0) | (env.eq[:, 1] > 0)).float()
    if bad: stop(f'{sname}: the env changed what the walkers were told {bad} times: the suite asks for what the stage does not allow')
    # ---- each cell's numbers, over 4 blocks of its walkers
    R = []; k_ = n // BLOCKS
    for i, c in enumerate(C):
        rows = []; last = c['told'][-1]; sp = math.hypot(last['fwd'], last['side'])
        for b in range(BLOCKS):
            s = slice(i * n + b * k_, i * n + (b + 1) * k_); q = lambda x: float(x[s].sum()); d = max(q(cnt), 1e-6); a = lambda k: q(M[k]) / d
            r = dict(fell=q(fell) / k_)
            if not c['tile']:
                r.update({k: a(k) for k in ('goes', 'pelvis', 'chest', 'head', 'leans', 'height', 'effort')}, stoop=abs(a('chest') - a('pelvis')))
                if not c['cover'] and not c['reach']: r.update(off=abs(a('goes') - sp), turns=a('turns'), turn_off=abs(a('turns') - last['turn']))
                if last['turn'] or c['target'] is not None:
                    L, Rt = way_[s] > 0, way_[s] < 0; per = lambda x, y, k=None: float(x[s].sum() / y[s].sum().clamp_min(1)) if k is None else float(x[s][k].sum() / y[s][k].sum().clamp_min(1))
                    h = turned[s]; r.update(share=per(sh, shn), turned=float(h[~h.isnan()].mean()) if bool((~h.isnan()).any()) else 0.0)
                    if c['mirror'] and not c['target']: r['lr'] = per(sh, shn, L) - per(sh, shn, Rt)
                    if c['weapon'] != 'none': r.update(stock=per(sto, ston), d_stock=per(sto, ston) - per(sto0, ston0))
                    if float(bon[s].sum()): r['bore'] = per(bo, bon)
                if c['target'] is not None:
                    cap = S['seconds'] - last['t']; tm_ = lambda x, k=None: torch.where(x[s].isnan(), torch.full_like(x[s], cap), x[s])[slice(None) if k is None else k]  # (never there: the time there was)
                    qt = lambda x, p_: float(torch.quantile(x, p_)) if x.numel() else cap; main = t_face if c['weapon'] == 'none' else t_hit if c['state'] == 'shoot' else t_on
                    r.update(t_face=qt(tm_(t_face), 0.5), t_face90=qt(tm_(t_face), 0.9), never=float(main[s].isnan().float().mean()))
                    if c['weapon'] != 'none': r.update(t_on=qt(tm_(t_on), 0.5), t_on90=qt(tm_(t_on), 0.9))
                    if c['state'] == 'shoot': r.update(t_hit=qt(tm_(t_hit), 0.5), t_hit90=qt(tm_(t_hit), 0.9))
                    if c['mirror']: r.update(t_left=qt(tm_(main, L), 0.5), t_right=qt(tm_(main, Rt), 0.5)); r['lr_s'] = r['t_left'] - r['t_right']
                    if c['told'][-2]['fwd'] > 0 and last['fwd'] > 0: r['slows'] = per(v0, v0n) - per(v2, v2n)
                if sp > 0: r.update(air=a('air'), steps=a('steps'))
                if last['turn']: h = t90[s]; r['t90'] = float(torch.where(h.isnan(), torch.full_like(h, S['seconds'] - last['t']), h).median())  # (never round: the time there was)
            if c['state'] == 'shoot': r.update(shots=q(shots) / max(q(asked) * DT, 1e-6), hit=q(hits) / max(q(shots), 1), aim_off=q(M['aim_off']) / max(q(asked), 1))
            elif c['weapon'] != 'none' and not c['cover']: r['unasked'] = q(una) / (d * DT)
            if c['wound'] and c['wound']['part'] in ('legL', 'legR'): r.update(on_leg=a('left' if c['wound']['part'] == 'legL' else 'right'), too_little=a('few'))
            if c['cover']: r.update(clear=q(clr) / max(q(clrn), 1), seen=q(see) / max(q(seen), 1))
            if c['reach']:
                h = tgot[s]; h = h[~h.isnan()]; r.update(reached=float(got[s].float().mean()), in_s=float(h.median()) if h.numel() else 4.0)
                if c['weapon'] != 'none': r['back'] = float(back[s].mean())
            if c['tile']: r['crossed'] = q(crossed) / k_
            rows.append(r)
        mean = {k: sum(r[k] for r in rows) / BLOCKS for k in JUDGE if k in rows[0]}
        R.append(dict(name=c['name'], cell={k: v for k, v in c.items() if k not in ('told', 'name')}, told=c['told'], mean=mean, spread={k: (sum((r[k] - mean[k]) ** 2 for r in rows) / (BLOCKS - 1) / BLOCKS) ** 0.5 for k in mean}))
    setup = dict(stage=pol.stage, st=dict(env.st), kick=env.kick, compat=env.compat, terrain=env.terrain, levels_held=env.hold, training=pol.s.get('setup'))
    return dict(suite=sname, about=S['about'], checkpoint=pol.path, actor=pol.hash, code=code(), spec={k: v for k, v in S.items() if k != 'cells'}, setup=setup, cells=R)


def same(r, p, S):
    """Is this saved result that checkpoint's, by this code and suite?"""
    js = lambda x: json.loads(json.dumps(x))
    return r['actor'] == p.hash and r['setup']['stage'] == p.stage and r['code'] == code() and r['spec'] == js({k: v for k, v in S.items() if k != 'cells'}) and [(c['cell'], c['told']) for c in r['cells']] == [(js({k: v for k, v in c.items() if k not in ('told', 'name')}), js(c['told'])) for c in S['cells']]


def worse(k, o, c):
    """This number in the new cell (c) against the old (o): 1 worse, -1 better, 0 level."""
    way, least, _ = JUDGE[k]; d = abs(c['mean'][k]) - abs(o['mean'][k]) if way == 2 else (o['mean'][k] - c['mean'][k]) * way; lim = max(least, 2 * math.hypot(o['spread'][k], c['spread'][k]))
    return 0 if not way else 1 if d > lim else -1 if d < -lim else 0


def show(res, old=None):
    cols = res['spec'].get('show') or [k for k in JUDGE if any(k in c['mean'] for c in res['cells'])]; bad = []; good = 0; tb = [[''] + cols]
    print(f'\n== {res["suite"]}: {res["about"]}\n   {res["checkpoint"]} (stage {res["setup"]["stage"]})' + (f' against {old["checkpoint"]} (stage {old["setup"]["stage"]}): old > new, ! worse, + better' if old else ''))
    for i, c in enumerate(res['cells']):
        row = [c['name']]
        for k in cols:
            if k not in c['mean']: row.append(''); continue
            f = JUDGE[k][2].format; x = f(c['mean'][k])
            if old:
                o = old['cells'][i]; s = worse(k, o, c); x = f'{f(o["mean"][k])}>{x}' + {1: '!', -1: '+', 0: ' '}[s]; good += s < 0
                if s > 0: bad.append((c['name'], k, f(o['mean'][k]), f(c['mean'][k])))
            row.append(x)
        tb.append(row)
    ws = [max(len(r[j]) for r in tb) for j in range(len(tb[0]))]
    for r in tb: print('   ' + r[0].ljust(ws[0]) + '  ' + '  '.join(x.rjust(wd) for x, wd in zip(r[1:], ws[1:])))
    return bad, good


def main():
    ap = argparse.ArgumentParser(); ap.add_argument('ckpt'); ap.add_argument('--suites', default=''); ap.add_argument('--against', default='')
    ap.add_argument('--again', action='store_true', help='measure anew what is measured already'); a = ap.parse_args()
    for k in ('GUN', 'CROUCH', 'REACH_R', 'WEAK', 'TURN', 'TURN_TOL', 'WALK_BODY'):
        if k in os.environ: stop(f'{k} is set in the shell: the suites say what is measured, not the shell')
    names = a.suites.split(',') if a.suites else [os.path.splitext(os.path.basename(p))[0] for p in sorted(glob.glob(os.path.join(DIR, '*.json')))]
    suites = {nm: expand(json.load(open(os.path.join(DIR, nm + '.json'), encoding='utf-8')), nm) for nm in names}  # (all of them read first: a fault in the last is told at once)
    pols = [load(p) for p in ([a.against] if a.against else []) + [a.ckpt]]; bad, good = [], 0
    for nm, S in suites.items():
        S, no = fit(S, [p.stage for p in pols])
        if not S['cells']: print(f'\n== {nm}: not measured, {no[0]}'); continue
        out = []
        for p in pols:
            f = os.path.join(os.path.dirname(p.path), 'tests', nm + '.json'); r = None
            if os.path.exists(f) and not a.again: r = json.load(open(f, encoding='utf-8')); r = r if same(r, p, S) else None
            if r is None:
                r = run(p, S, nm); os.makedirs(os.path.dirname(f), exist_ok=True); torch.cuda.empty_cache()
                with open(f, 'w', encoding='utf-8') as fh: json.dump(r, fh, indent=1)
            out.append(r)
        b, g = show(out[-1], out[0] if len(out) > 1 else None); bad += [(nm,) + x for x in b]; good += g
        if no: print(f'   (cells left out: {"; ".join(no)})')
        sys.stdout.flush()
    if a.against:
        print(f'\n{len(bad)} worse, {good} better' + (':' if bad else ''))
        for s, c, k, x, y in bad: print(f'   {s}, {c}: {k} {x} > {y}')
        sys.exit(1 if bad else 0)


if __name__ == '__main__': main()

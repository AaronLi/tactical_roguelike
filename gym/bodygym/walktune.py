"""The student trained on (WALK_DESIGN.md, experts and a student): PPO in stage 42, where 4 walkers in 10 are run as a game
runs an enemy (walkgpu's _scenario) and the rest are stage 41's, with the copy of the experts kept as a term of the loss.
    loss = PPO's + beta[whose] x how far the student's action is from that expert's (in the noise's units: nats),
           each part of the body by PARTS as walkdistill has them; a reach at a cover copies the reach expert's legs and
           trunk less (it has never had a cover).
    beta, an expert's own, moves every --beta-every updates by how its walkers do against the student as it came (measured
    through the warm-up): the reward a decision no lower and the falls no more than 1.2 times: x 0.9; the reward under 0.98
    of it or the falls over 1.5 times: x 1.25. Falls over twice the start's among all of them: every beta doubled and the
    learning rate to its floor.
    The first --warm minutes only the critic is trained (it is the checkpoint's, which has never seen this stage); the policy
    is held, and what it earns and how it falls then are the baselines above.
    The advantages are normalised among each expert's walkers apart (a shot's +-4 would set the gait's step otherwise).
The inputs' normaliser is the checkpoint's, held. The checkpoint is walkppo's, saved as stage 41 (tuned_on 42: a tool that
makes its env from the stage gets no scripted walkers), so the tools read it and walkppo --init goes on from it.
    python -m bodygym.walktune --name student2 --init runs/student1/latest.pt --gait runs/run9/latest.pt \\
        --armed runs/armed8b/latest.pt --reach runs/reach19/latest.pt --unarmed runs/reach8/latest.pt --minutes 150   (from gym/)"""
import argparse, math, os, time

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

from .walkgpu import WalkGpuEnv, STAGES, GROUPS, KICK, EP_LEN, qrot
from .walkppo import Agent
from .walkdistill import NAMES, PARTS, FAST
from .terrain import KINDS
from .ppo_mj import TorchNorm
from .walkanchor import parts
from .walksetup import override, parse, record

PHASES = ('patrol', 'run', 'hide', 'peek', 'open', 'reach', 'stand')
COVER_REACH = dict(legs=0.2, trunk=0.5, arms=1.0)  # (a reach at a cover: the reach expert's legs and trunk copied this much)
MOVE_REACH = dict(legs=1.0, trunk=0.5, arms=1.0)   # (a reach on the move, stage 43: the legs and trunk are the mover's expert's, the arms the reach expert's)
ROUGH = dict(legs=0.3, trunk=0.6, arms=1.0)        # (the armed on the rough tiles from --rough-level up: armed8b falls on 33 in 100 of the steepest stairs, run9 with the rifle 7; the reward has the legs there)
LIMP = dict(legs=0.3, trunk=0.6, arms=1.0)         # (a walker told of a hurt leg, in a stage with pain: the experts walk it evenly, and the reward would have it limp)


def whose(env):
    """Each walker's expert now (an index into NAMES). As walkdistill's, but the 1.5 s after a reach are the reach expert's
    only while the walker is still told to stand (told to move, its expert is the mover: the reach experts never ran)."""
    sp = torch.hypot(env.cmd[:, 0], env.cmd[:, 1])
    reach = env.pick | env.draw_back | env.hand_off | ((env.pick_grace > 0) & (sp < 0.2))
    return torch.where(reach, torch.where(env.armed, 2, 3), torch.where(env.armed & ~(sp > FAST), 1, 0))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--name', required=True); ap.add_argument('--init', required=True, help='the student (walkdistill\'s checkpoint)')
    ap.add_argument('--gait', required=True); ap.add_argument('--armed', required=True); ap.add_argument('--reach', required=True); ap.add_argument('--unarmed', required=True)
    ap.add_argument('--envs', type=int, default=12288); ap.add_argument('--minutes', type=float, default=150); ap.add_argument('--stage', type=int, default=42)
    ap.add_argument('--steps', type=int, default=24); ap.add_argument('--epochs', type=int, default=3); ap.add_argument('--minibatches', type=int, default=8)
    ap.add_argument('--lr', type=float, default=5e-5); ap.add_argument('--lr-max', type=float, default=3e-4); ap.add_argument('--critic-lr', type=float, default=3e-4)
    ap.add_argument('--target-kl', type=float, default=0.008); ap.add_argument('--clip', type=float, default=0.15)
    ap.add_argument('--gamma', type=float, default=0.995); ap.add_argument('--lam', type=float, default=0.95); ap.add_argument('--vf', type=float, default=1.0)
    ap.add_argument('--sym', type=float, default=1.0); ap.add_argument('--trig', type=float, default=0.5)
    ap.add_argument('--warm', type=float, default=10.0, help='minutes of the critic alone, the policy held')
    ap.add_argument('--beta0', type=float, default=0.05); ap.add_argument('--beta-min', type=float, default=0.005); ap.add_argument('--beta-max', type=float, default=0.5); ap.add_argument('--beta-every', type=int, default=20)
    ap.add_argument('--std', type=float, default=0.14, help='the joints\' noise at the start (0: the checkpoint\'s)'); ap.add_argument('--std-min', type=float, default=0.05); ap.add_argument('--std-max', type=float, default=0.2)
    ap.add_argument('--snap', type=float, default=30.0, help='minutes between kept copies'); ap.add_argument('--seed', type=int, default=1)
    ap.add_argument('--plevel', type=float, default=1.0, help='the pushes from the start (1: full strength; a new env has them at 0 and takes 10 episodes, 27 min, to bring them in: student2 had its baselines taken on the easy start)')
    ap.add_argument('--level', type=int, default=5, help='the terrain tiles level at the start (-1: as a new env draws them, 0-3)')
    ap.add_argument('--pg', type=float, default=1.0, help='a trial: the PPO term times this (0: the copy alone)'); ap.add_argument('--adv-global', type=int, default=0, help='a trial, 1: the advantages normalised over all walkers')
    ap.add_argument('--rough-level', type=int, default=6); ap.add_argument('--desync', type=int, default=1, help='1: the first episodes end at times drawn apart (student2: all together, a 50 update cycle in every column)')
    ap.add_argument('--led', type=int, default=0, help='a trial, 1: the experts act (the teachers as a policy, phase by phase)')
    ap.add_argument('--leg-contacts', type=int, default=1); ap.add_argument('--st', default='', help='a trial: the stage changed for this run, key=value with commas')
    a = ap.parse_args(); st_ = parse(a.st)
    torch.manual_seed(a.seed); dev = 'cuda'
    env = WalkGpuEnv(n=a.envs, seed=a.seed, stage=a.stage, leg_contacts=bool(a.leg_contacts)); env.set_stage(a.stage, 0.0); env.energy_k = 1.0; env.trig_draw = False; env.kick = KICK
    if a.st: override(env, **st_)
    setup = record(env, a)
    N, S, AJ, NE = a.envs, a.steps, env.ACT - 1, len(NAMES)

    def load(path):
        s = torch.load(path, map_location=dev, weights_only=False)
        assert s['obs'] <= env.OBS and s['act'] == env.ACT, f'{path}: observation {s["obs"]}, action {s["act"]}; the stage has {env.OBS}, {env.ACT}'
        ag = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).to(dev); ag.load_state_dict(s['agent']); ag.bern = 1
        nm = TorchNorm(s['obs'], dev); nm.load(s['norm'])
        return s, ag, nm, s['obs']

    s0, agent, norm, so = load(a.init)
    assert so == env.OBS and s0['priv'] == env.PRIV, f'the student has {so} inputs and {s0["priv"]} extras; the stage {env.OBS}, {env.PRIV}'
    pnorm, ret_var = TorchNorm(env.PRIV, dev), TorchNorm(1, dev); pnorm.load(s0['pnorm']); ret_var.load(s0['ret'])
    paths = (a.gait, a.armed, a.reach, a.unarmed)
    experts = [load(p)[1:] for p in paths]
    for ag, _, _ in experts: ag.requires_grad_(False)
    for k_, v_ in s0.get('levels', {}).items(): setattr(env, k_, v_)
    env.jog_level = 1.0; env.tlevel[:] = 1.0; env.plevel[:] = a.plevel
    if a.level >= 0: env.level[:] = torch.where(env.kind > 0, torch.full_like(env.level, a.level), env.level)
    c0 = env.OBS - 17; nocover = (True, False, True, False)
    assert STAGES[a.stage].get('hurt') and STAGES[a.stage].get('guns') and not STAGES[a.stage].get('hrot')
    if a.std > 0:
        with torch.no_grad(): agent.log_std[:AJ].fill_(math.log(a.std))
    # each action's part of the body; the weights' rows: each expert's, then a reach at a cover
    part = torch.zeros(AJ, dtype=torch.long, device=dev); pn = ('legs', 'trunk', 'arms'); gi = {'legL': 0, 'legR': 0, 'trunk': 1, 'armL': 2, 'armR': 2}
    armside = torch.zeros(env.ACT, device=dev); sd_ = {'armL': -1.0, 'armR': 1.0}  # (each action's arm: -1 the left's, 1 the right's, 0 no arm's)
    for sl, g in zip(env.a_h.tolist(), env.g_h.tolist()): part[sl] = gi[GROUPS[g]]; armside[sl] = sd_.get(GROUPS[g], 0.0)
    for sls, g in zip(env.a_b.tolist(), env.g_b.tolist()):
        for sl in sls: part[sl] = gi[GROUPS[g]]; armside[sl] = sd_.get(GROUPS[g], 0.0)
    part = parts(env)  # (the stiffness numbers with their own parts: they went with the legs to student5)
    wt = torch.tensor([[PARTS[nm][pn[int(p_)]] for p_ in part] for nm in NAMES] + [[COVER_REACH[pn[int(p_)]] for p_ in part], [MOVE_REACH[pn[int(p_)]] for p_ in part], [ROUGH[pn[int(p_)]] for p_ in part], [LIMP[pn[int(p_)]] for p_ in part]], device=dev)   # [NE + 4, AJ]
    arms = torch.cat([part == 2, torch.zeros(1, dtype=torch.bool, device=dev)])  # (the action's arm slots; the trigger is not one)
    opt_a = torch.optim.Adam(list(agent.actor.parameters()) + [agent.log_std], lr=a.lr, eps=1e-5)
    opt_c = torch.optim.Adam(agent.critic.parameters(), lr=a.critic_lr, eps=1e-5)
    out = os.path.join('runs', a.name); os.makedirs(out, exist_ok=True)
    beta = torch.full((NE,), a.beta0, device=dev); lr = a.lr; lr_cap = a.lr_max

    def save(name='latest.pt'):
        p = os.path.join(out, name)
        try:
            torch.save(dict(s0, setup=setup, agent=agent.state_dict(), pnorm=pnorm.state(), ret=ret_var.state(), stage=41, tuned_on=a.stage, update=it, total=total, lr=lr,
                            levels=dict(pick_low=env.pick_low, jog_level=env.jog_level, reach_r=env.reach_r, reach_ra=env.reach_ra),
                            experts=dict(zip(NAMES, paths)), beta=beta.tolist(), parts=PARTS), p + '.tmp'); os.replace(p + '.tmp', p)
        except Exception as e: print(f'save failed, the last one kept: {e}', flush=True)

    # the run's clock: a gap of over a minute between two looks (the process suspended; an update takes about 4 s) is not counted
    ck = dict(seen=time.time(), off=0.0)
    def clock():
        n = time.time(); gap = n - ck['seen']; ck['seen'] = n
        if gap > 60: ck['off'] += gap; print(f'paused for {gap / 60:.1f} min, not counted', flush=True)
        return n - ck['off']
    obs = env.reset(); priv = env.priv; t0 = clock(); it = 0; total = 0; tl = t0; nl = 0; snaps = 0
    if a.desync: env.t[:] = (torch.rand(N, device=dev) * EP_LEN).long()
    # where the command is among the inputs (found, not counted): 3, then the clock's 4, then the stand
    c_ = env.cmd.clone(); env.cmd[:] = torch.tensor([7.0, 8.0, 9.0], device=dev); o_ = env._observe(False)[0]; env.cmd[:] = c_
    ic = int(((o_[:-2] == 7.0) & (o_[1:-1] == 8.0) & (o_[2:] == 9.0)).nonzero()[0]); pk0 = c0 - 4
    assert torch.allclose(obs[:, ic:ic + 3], env.cmd) and torch.allclose(obs[:, ic + 7], env.still) and STAGES[a.stage].get('pick'), 'the command is not where it was found'
    obs_b = torch.zeros(S, N, env.OBS, device=dev); priv_b = torch.zeros(S, N, env.PRIV, device=dev); act_b = torch.zeros(S, N, env.ACT, device=dev); tgt_b = torch.zeros(S, N, env.ACT, device=dev)
    own_b = torch.zeros(S, N, dtype=torch.long, device=dev); row_b = torch.zeros(S, N, dtype=torch.long, device=dev)
    logp_b, rew_b, done_b, val_b = (torch.zeros(S, N, device=dev) for _ in range(4))
    ar = torch.arange(N, device=dev); disc = torch.zeros(N, device=dev)
    z = lambda k: torch.zeros(k, device=dev)
    # the log's sums: by expert (falls, reward, decisions), by a scripted walker's phase, in the 1.5 s after a phase's change, shots
    A = dict(fo=z(NE), ro=z(NE), no=z(NE), fp=z(7), rp=z(7), np_=z(7), fc=z(1), nc=z(1), sh=z(1), hit=z(1), want=z(1), clear=z(1), cw=z(1), seen=z(1), hid=z(1), rph=z(1), rrun=z(1), ft=z(2), fg=z(2), fn=z(2), pain=z(1), pn=z(1), ld=z(1), ln=z(1), idle=z(1), lc=z(2), lf=z(2), le=z(2))
    R0 = F0 = None; base = dict(ro=z(NE), fo=z(NE), no=z(NE)); Re = Fe = None; fall0 = None; guard = dict(f=0.0, n=0.0)
    print(f'tune: {N} walkers x {S} steps, stage {a.stage} ({STAGES[a.stage]["name"]}), {env.OBS} inputs; from {a.init}; scripted {float(env.sc_on.float().mean()):.0%}; '
          + ', '.join(f'{nm} {p}' for nm, p in zip(NAMES, paths)), flush=True)
    while (clock() - t0) / 60 < a.minutes:
        mins = (clock() - t0) / 60; warm = mins < a.warm
        with torch.no_grad():
            for t in range(S):
                own = whose(env); row = torch.where((own == 2) & (env.cov_kind > 0), NE, own); sc, ph, since = env.sc_on.clone(), env.sc_ph.clone(), env.sc_since.clone()
                oc = obs.clone(); oc[:, c0:c0 + 5] = 0
                mus = torch.stack([ag.actor(nm((oc if nc else obs)[:, :k])) for (ag, nm, k), nc in zip(experts, nocover)], 0)
                tgt = mus[own, ar]
                mr = env.sc_on & env.sc_mr & (env.sc_ph == 5) & (own >= 2)
                if bool(mr.any()):  # (a reach on the move: all but the arms from the mover's expert)
                    # (each expert shown what it has had: the mover no request; the reacher told to stand, the clock stopped. The unarmed's other arm is the mover's)
                    mover = torch.where(env.armed & ~(torch.hypot(env.cmd[:, 0], env.cmd[:, 1]) > FAST), 1, 0)
                    om = oc.clone(); om[:, pk0:pk0 + 4] = 0; orc = oc.clone(); orc[:, ic:ic + 7] = 0; orc[:, ic + 7] = 1
                    mu_mv = torch.stack([ag.actor(nm(om[:, :k])) for ag, nm, k in experts[:2]], 0)[mover, ar]
                    mu_rc = torch.stack([ag.actor(nm(orc[:, :k])) for ag, nm, k in experts[2:]], 0)[(own - 2).clamp_min(0), ar]
                    rarm = arms[None, :] & (env.armed[:, None] | (armside[None, :] == env.pick_hand[:, None]))
                    tgt = torch.where(mr[:, None], torch.where(rarm, mu_rc, mu_mv), tgt); row = torch.where(mr, NE + 1, row)
                row = torch.where((own == 1) & (env.kind > 0) & (env.level >= a.rough_level), NE + 2, row)
                if env.st.get('long'): row = torch.where((own <= 1) & (env.kind >= len(KINDS)), NE + 2, row)  # (a storey's flight: no expert has had one)
                if env.st.get('pain'): row = torch.where((own <= 1) & (env.t >= env.hurt_tell) & (env.hurt_leg < 0.8), NE + 3, row)
                tgt[:, AJ] = torch.where(env.want, tgt[:, AJ], tgt[:, AJ].clamp(max=-3.0))
                on = norm(obs)
                act, lp_ = agent.sample(tgt if a.led else agent.actor(on))
                v = agent.critic(torch.cat([on, pnorm(priv)], -1)).squeeze(-1)
                obs_b[t] = obs; priv_b[t] = priv; act_b[t] = act; logp_b[t] = lp_; val_b[t] = v; tgt_b[t] = tgt; own_b[t] = own; row_b[t] = row
                wanted = env.want.clone(); hidden = (env.cov_kind > 0) & env.armed & ~env.want & (env.cov_since > 48)
                obs2, rew, done, info = env.step(act)
                priv2 = env.priv
                r = rew.clone()
                if info['trunc'].any():
                    tr = info['trunc']
                    vf = agent.critic(torch.cat([norm(info['final_obs']), pnorm(priv2)], -1)).squeeze(-1)
                    r = torch.where(tr, r + a.gamma * vf * ret_var.var.float().sqrt().squeeze(), r)
                disc = disc * a.gamma * (~done).float() + rew
                ret_var.update(disc[:, None])
                rew_b[t] = r / ret_var.var.float().sqrt().clamp_min(1e-3).squeeze(); done_b[t] = done.float()
                fell = info['fell'].float(); one = torch.ones(N, device=dev)
                A['fo'].index_add_(0, own, fell); A['ro'].index_add_(0, own, rew * (1 - fell)); A['no'].index_add_(0, own, one)
                A['fp'].index_add_(0, ph[sc], fell[sc]); A['rp'].index_add_(0, ph[sc], (rew * (1 - fell))[sc]); A['np_'].index_add_(0, ph[sc], one[sc])
                chg = sc & (since < 90); A['fc'] += fell[chg].sum(); A['nc'] += chg.sum()
                A['sh'] += (info['fire'] & wanted).sum(); A['hit'] += info['hit'].sum(); A['want'] += wanted.sum()
                cw = wanted & (env.cov_kind > 0); A['clear'] += (env.cov_clear & cw).sum(); A['cw'] += cw.sum(); A['seen'] += env.cov_expo[hidden].sum(); A['hid'] += hidden.sum()
                # (is a run told to run, and does it: the share of the scripted run phase told over 1.8 m/s; told and gone, unarmed and armed, of all told over 2 m/s)
                rp_ = env.sc_on & (env.sc_ph == 1); A['rph'] += rp_.sum(); A['rrun'] += (rp_ & (env.cmd[:, 0] > 1.8)).sum()
                fs = (env.cmd[:, 0] > 2.0) & ~done; yq_ = env._heading()[1]; vf_ = (env.qvel[:, :3] * qrot(yq_, env.enz.expand(N, 3))).sum(-1); ar_ = env.armed[fs].long()
                A['ft'].index_add_(0, ar_, env.cmd[fs, 0]); A['fg'].index_add_(0, ar_, vf_[fs]); A['fn'].index_add_(0, ar_, one[fs])
                if env.st.get('pain'):
                    hl = env.pain_leg.sum(-1) > 0.3; mvh = hl & (env.cmd[:, 0] > 0.4) & ~done; wl = (env.load_ema * (env.pain_leg > 0)).sum(-1)
                    A['pain'] += env.pain_now[hl].sum(); A['pn'] += hl.sum(); A['ld'] += wl[mvh].sum(); A['ln'] += mvh.sum(); A['idle'] += (env.idle[hl] > 0).sum()
                if env.st.get('long') and 'ep' in info:
                    kd_ = info['ep']['kind'].long() - len(KINDS); lg = kd_ >= 0
                    if lg.any(): A['lc'].index_add_(0, kd_[lg], info['ep']['crossed'][lg]); A['lf'].index_add_(0, kd_[lg], info['ep']['fell'][lg]); A['le'].index_add_(0, kd_[lg], torch.ones_like(info['ep']['fell'][lg]))
                obs, priv = obs2, priv2
            last_v = agent.critic(torch.cat([norm(obs), pnorm(priv)], -1)).squeeze(-1)
            adv = torch.zeros_like(rew_b); g = torch.zeros(N, device=dev)
            for t in reversed(range(S)):
                nv = last_v if t == S - 1 else val_b[t + 1]; nd = 1 - done_b[t]
                delta = rew_b[t] + a.gamma * nv * nd - val_b[t]; g = delta + a.gamma * a.lam * nd * g; adv[t] = g
            ret = adv + val_b
        total += N * S; B = N * S
        fo, fp, fa, ft = obs_b.reshape(B, -1), priv_b.reshape(B, -1), act_b.reshape(B, -1), tgt_b.reshape(B, -1)
        flp, fadv, fret, fown, frow = logp_b.reshape(B), adv.reshape(B), ret.reshape(B), own_b.reshape(B), row_b.reshape(B)
        ev = float(1 - (fret - val_b.reshape(B)).var() / fret.var().clamp_min(1e-8))
        with torch.no_grad():  # (the advantages, each expert's walkers apart)
            cn = z(NE).index_add_(0, fown, torch.ones(B, device=dev)).clamp_min(1); mn = z(NE).index_add_(0, fown, fadv) / cn
            sd = (z(NE).index_add_(0, fown, (fadv - mn[fown]) ** 2) / cn).sqrt()
            fadv = (fadv - fadv.mean()) / (fadv.std() + 1e-8) if a.adv_global else (fadv - mn[fown]) / (sd[fown] + 1e-8)
        mb = B // a.minibatches; kls, vls, ims = [], [], []
        per = torch.zeros(NE, device=dev); cnt = torch.zeros(NE, device=dev)
        for ep in range(a.epochs):
            perm = torch.randperm(B, device=dev)
            for k in range(a.minibatches):
                ix = perm[k * mb:(k + 1) * mb]
                o, p = fo[ix], fp[ix]; on = norm(o)
                sym_ok = o[:, env.ARMED] < 0.5; om, pm = o[sym_ok], p[sym_ok]
                ci = torch.cat([torch.cat([on, pnorm(p)], -1), torch.cat([norm(env.obs_mirror(om)), pnorm(env.priv_mirror(pm))], -1)])
                vl = ((agent.critic(ci).squeeze(-1) - torch.cat([fret[ix], fret[ix][sym_ok]])) ** 2).mean()
                opt_c.zero_grad(set_to_none=True); (a.vf * vl).backward(); nn.utils.clip_grad_norm_(agent.critic.parameters(), 1.0); opt_c.step()
                vls.append(float(vl.detach()))
                if warm and ep > 0: continue
                with torch.set_grad_enabled(not warm):
                    mu_all = agent.actor(on); tg = ft[ix]; ow = fown[ix]
                    var2 = 2 * (agent.log_std[:AJ].detach().exp() ** 2)
                    sq = (mu_all[:, :AJ] - tg[:, :AJ]) ** 2
                    im = (sq * wt[frow[ix]] / var2).sum(-1) + F.binary_cross_entropy_with_logits(mu_all[:, AJ], torch.sigmoid(tg[:, AJ]), reduction='none') - F.binary_cross_entropy_with_logits(tg[:, AJ], torch.sigmoid(tg[:, AJ]), reduction='none')
                with torch.no_grad(): per.index_add_(0, ow, im.detach()); cnt.index_add_(0, ow, torch.ones_like(im))
                if warm: continue
                lp = agent.logp(mu_all, fa[ix]); ratio = (lp - flp[ix]).exp()
                pg = -torch.min(ratio * fadv[ix], ratio.clamp(1 - a.clip, 1 + a.clip) * fadv[ix]).mean()
                sl = torch.zeros((), device=dev)
                if a.sym > 0 and om.shape[0]: sl = ((mu_all[sym_ok] - env.act_mirror(agent.actor(norm(env.obs_mirror(om))))) ** 2).mean()
                tl_ = (mu_all[:, AJ:].abs() - 4.0).clamp_min(0).pow(2).mean()
                iml = (beta[ow] * im).mean()
                loss = a.pg * pg + a.sym * sl + a.trig * tl_ + iml
                opt_a.zero_grad(set_to_none=True); loss.backward(); nn.utils.clip_grad_norm_(list(agent.actor.parameters()) + [agent.log_std], 1.0); opt_a.step()
                with torch.no_grad():
                    agent.log_std[:AJ].clamp_(min=math.log(a.std_min), max=math.log(a.std_max)); agent.log_std[AJ:].clamp_(min=math.log(0.25))
                    kls.append(float(((ratio - 1) - (lp - flp[ix])).mean())); ims.append(float(iml))
            if not warm and kls:
                km = float(np.mean(kls[-a.minibatches:]))
                if km > a.target_kl * 2: lr = max(1e-5, lr / 1.5)
                elif km < a.target_kl / 2: lr = min(lr_cap, lr * 1.5)
                for gp in opt_a.param_groups: gp['lr'] = lr
        with torch.no_grad(): pnorm.update(torch.cat([fp, env.priv_mirror(fp)]))
        it += 1; nl += 1
        if warm:
            for k_ in base: base[k_] += A[k_] if it > 20 else 0  # (the baselines: the student as it came, once the first episodes are under way)
        elif R0 is None:
            R0 = base['ro'] / base['no'].clamp_min(1); F0 = (base['fo'] / base['no'].clamp_min(1) * 60).clamp_min(0.002); fall0 = float(base['fo'].sum() / base['no'].sum().clamp_min(1) * 60)
            Re, Fe = R0.clone(), F0.clone()
            print('the policy from here. As it came, by expert: ' + ' '.join(f'{nm} reward {float(R0[i]):.2f} falls/s {float(F0[i]):.4f}' for i, nm in enumerate(NAMES)) + f' | all {fall0:.4f}', flush=True)
        if it % 10 == 0:
            now = clock(); no = A['no'].clamp_min(1); Rg = A['ro'] / no; Fg = A['fo'] / no * 60; np_ = A['np_'].clamp_min(1)
            if not warm:
                Re = 0.7 * Re + 0.3 * Rg; Fe = 0.7 * Fe + 0.3 * Fg; guard['f'] += float(A['fo'].sum()); guard['n'] += float(A['no'].sum())
                if it % a.beta_every == 0:
                    ok = (Re >= R0) & (Fe <= 1.2 * F0); bad = (Re < R0 - 0.02 * R0.abs()) | (Fe > 1.5 * F0)
                    beta = (beta * torch.where(bad, 1.25, torch.where(ok, 0.9, 1.0))).clamp(a.beta_min, a.beta_max)
                    if guard['f'] / max(guard['n'], 1) * 60 > 2 * fall0:
                        beta = (beta * 2).clamp(a.beta_min, a.beta_max); lr = 1e-5; lr_cap = max(1e-5, lr_cap / 2)  # (a cap the KL rule cannot raise: student2 was back at 2-3e-5 within 10 updates of each floor)
                        for gp in opt_a.param_groups: gp['lr'] = lr
                        print('falls over twice the start\'s: every beta doubled, the learning rate to its floor', flush=True)
                    guard = dict(f=0.0, n=0.0)
            pl = per / cnt.clamp_min(1)
            print(f'update {it} {total / 1e6:.0f}M {mins:.1f}m {nl * N * S / (now - tl):,.0f} sps {"critic alone" if warm else f"lr {lr:.1e} kl {np.mean(kls):.4f}"} ev {ev:.2f} vloss {np.mean(vls):.3f} std {float(agent.log_std[:AJ].exp().mean()):.3f}'
                  + ' | by expert (reward, falls/s, nats off, beta, share): ' + ' '.join(f'{nm} {float(Rg[i]):.2f} {float(Fg[i]):.4f} {float(pl[i]):.2f} {float(beta[i]):.3f} ({float(A["no"][i] / A["no"].sum()):.0%})' for i, nm in enumerate(NAMES))
                  + ' | scripted, by phase (reward, falls/s): ' + ' '.join(f'{nm} {float(A["rp"][i] / np_[i]):.2f} {float(A["fp"][i] / np_[i] * 60):.4f}' for i, nm in enumerate(PHASES))
                  + f' | falls/s in the 1.5 s after a change {float(A["fc"] / A["nc"].clamp_min(1) * 60):.4f}'
                  + f' | shots/s {float(A["sh"] / A["want"].clamp_min(1) * 60):.2f} hit {float(A["hit"] / A["sh"].clamp_min(1)):.0%} clear to shoot {float(A["clear"] / A["cw"].clamp_min(1)):.0%} seen hidden {float(A["seen"] / A["hid"].clamp_min(1)):.0%}'
                  + f' | run phase told to run {float(A["rrun"] / A["rph"].clamp_min(1)):.0%}; told over 2 m/s, goes of it: ' + ' '.join(f'{nm} {float(A["fg"][i] / A["ft"][i].clamp_min(1)):.0%} of {float(A["ft"][i] / A["fn"][i].clamp_min(1)):.2f}' for i, nm in enumerate(('unarmed', 'armed')))
                  + (f' | a hurt leg: carries {float(A["ld"] / A["ln"].clamp_min(1)):.0%} walking, too little {float(A["idle"] / A["pn"].clamp_min(1)):.0%} of the time, pain {float(A["pain"] / A["pn"].clamp_min(1)):.2f}' if env.st.get('pain') else '')
                  + (' | a storey ' + ' '.join(f'{nm} L{float(env.level[env.kind == len(KINDS) + i].float().mean()):.1f} made {float(A["lc"][i] / A["le"][i].clamp_min(1)):.0%} fell {float(A["lf"][i] / A["le"][i].clamp_min(1)):.0%}' for i, nm in enumerate(('up', 'down'))) if env.st.get('long') else '')
                  + f' | push {float(env.plevel.mean()):.2f} level {float(env.level[env.kind > 0].float().mean()):.1f} | points reached {env.pick_ok}/{env.pick_n} hands back {env.draw_ok}/{env.draw_n} holstered {env.hol_ok}/{env.hol_n}', flush=True)
            for v_ in A.values(): v_.zero_()
            env.pick_ok = env.pick_n = env.draw_ok = env.draw_n = env.hol_ok = env.hol_n = 0
            tl = now; nl = 0
        if it % 50 == 0: save()
        if not warm and mins - a.warm >= (snaps + 1) * a.snap: snaps += 1; save(f'at{int(mins)}.pt')
    save(); print(f'saved {os.path.join(out, "latest.pt")}: update {it}, {total:,} steps', flush=True)


if __name__ == '__main__':
    main()

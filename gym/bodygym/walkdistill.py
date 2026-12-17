"""A student that copies the experts (WALK_DESIGN.md, experts and a student): one network acting in stage 41, where
every expert's situation comes up, taught by the expert whose situation it is in: what that expert would do where the
student now is. No reward: nothing of one skill is scored against another.
    whose: asked to reach (and the 1.5 s after, and a hand on its way back to the gun): the reach expert if it holds a
           gun, the unarmed reach expert if not;
           else armed and told 1.8 m/s or less: the armed expert (moving, shooting, cover);
           else: the gait expert (the unarmed walking and running; the armed running, the gun carried lowered).
An expert that has fewer inputs than the stage is shown the first of them. The gait and reach experts have never had a
cover: its five inputs are zeros for them. No expert is copied pulling the trigger with no shot asked.
How much each part of the body copies each expert is PARTS (a reach's legs only stand: half weight), and the log
gives how far the student is off each expert, part by part, and the falls a second among each expert's walkers.
The student acts (its own noise), so it is taught where it goes, not where the experts would have been; for the first
--mix minutes a falling share of the walkers are moved by their expert instead. The checkpoint is walkppo's (the critic
is the one it started with), so the tools read it and walkppo --init goes on from it.
    python -m bodygym.walkdistill --name student1 --init runs/armed8b/latest.pt --gait runs/run9/latest.pt \\
        --armed runs/armed8b/latest.pt --reach runs/reach19/latest.pt --unarmed runs/reach8/latest.pt --minutes 120   (from gym/)"""
import argparse, os, time

import torch
import torch.nn.functional as F

from .walkgpu import WalkGpuEnv, STAGES, GROUPS, KICK
from .walkppo import Agent
from .ppo_mj import TorchNorm
from .walkanchor import parts
from .walksetup import override, parse, record

NAMES = ('gait', 'armed', 'reach', 'unarmed')
# (how much each part copies each expert: legs, trunk, arms)
PARTS = dict(gait=dict(legs=1.0, trunk=1.0, arms=1.0), armed=dict(legs=1.0, trunk=1.0, arms=1.0), reach=dict(legs=0.5, trunk=1.0, arms=1.0), unarmed=dict(legs=0.5, trunk=1.0, arms=1.0))
FAST = 1.8  # (m/s told: over it an armed walker carries the gun lowered and is the gait expert's; walkgpu's gaitfast)


def whose(env):
    """Each walker's expert now (an index into NAMES)."""
    reach = env.pick | (env.pick_grace > 0) | env.draw_back | env.hand_off
    fast = torch.hypot(env.cmd[:, 0], env.cmd[:, 1]) > FAST
    return torch.where(reach, torch.where(env.armed, 2, 3), torch.where(env.armed & ~fast, 1, 0))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--name', required=True); ap.add_argument('--init', required=True, help='the student starts as this checkpoint (the stage\'s inputs)')
    ap.add_argument('--gait', required=True); ap.add_argument('--armed', required=True); ap.add_argument('--reach', required=True); ap.add_argument('--unarmed', required=True)
    ap.add_argument('--envs', type=int, default=12288); ap.add_argument('--minutes', type=float, default=60); ap.add_argument('--stage', type=int, default=41)
    ap.add_argument('--steps', type=int, default=16); ap.add_argument('--epochs', type=int, default=2); ap.add_argument('--batches', type=int, default=8)
    ap.add_argument('--lr', type=float, default=3e-4); ap.add_argument('--mix', type=float, default=3.0); ap.add_argument('--seed', type=int, default=1)
    ap.add_argument('--leg-contacts', type=int, default=1); ap.add_argument('--st', default='', help='a trial: the stage changed for this run, key=value with commas')
    a = ap.parse_args(); st_ = parse(a.st)
    torch.manual_seed(a.seed); dev = 'cuda'
    env = WalkGpuEnv(n=a.envs, seed=a.seed, stage=a.stage, leg_contacts=bool(a.leg_contacts)); env.set_stage(a.stage, 0.0); env.energy_k = 1.0; env.trig_draw = False; env.kick = KICK
    if a.st: override(env, **st_)
    setup = record(env, a)
    N, S, AJ = a.envs, a.steps, env.ACT - 1
    NE = len(NAMES)

    def load(path):
        s = torch.load(path, map_location=dev, weights_only=False)
        assert s['obs'] <= env.OBS and s['act'] == env.ACT, f'{path}: observation {s["obs"]}, action {s["act"]}; the stage has {env.OBS}, {env.ACT}'
        assert STAGES[s['stage']].get('trigp'), f'{path}: its trigger is not a choice'
        ag = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).to(dev); ag.load_state_dict(s['agent']); ag.bern = 1
        nm = TorchNorm(s['obs'], dev); nm.load(s['norm'])
        return s, ag, nm, s['obs']

    s0, student, norm, so = load(a.init)
    assert so == env.OBS, f'the student starts from {so} inputs and the stage has {env.OBS}: start it from a checkpoint of the general gun\'s stages'
    paths = (a.gait, a.armed, a.reach, a.unarmed)
    loaded = [load(p) for p in paths]; experts = [l[1:] for l in loaded]
    for ag, _, _ in experts: ag.requires_grad_(False)
    for k_, v_ in loaded[2][0].get('levels', {}).items(): setattr(env, k_, v_)  # (the radii and the low items as the reach expert had them)
    env.jog_level = 1.0
    c0 = env.OBS - 17; nocover = (True, False, True, False)  # (cover's five inputs: before the hurt's five and the gun's seven)
    assert STAGES[a.stage].get('hurt') and STAGES[a.stage].get('guns') and not STAGES[a.stage].get('hrot'), 'the stage is to end with cover, hurt and the gun'
    # each action's part of the body, and each expert's weight on it
    part = torch.zeros(AJ, dtype=torch.long, device=dev); pn = ('legs', 'trunk', 'arms'); gi = {'legL': 0, 'legR': 0, 'trunk': 1, 'armL': 2, 'armR': 2}
    for sl, g in zip(env.a_h.tolist(), env.g_h.tolist()): part[sl] = gi[GROUPS[g]]
    for sls, g in zip(env.a_b.tolist(), env.g_b.tolist()):
        for sl in sls: part[sl] = gi[GROUPS[g]]
    part = parts(env)  # (the stiffness numbers with their own parts: they went with the legs to student1)
    wt = torch.tensor([[PARTS[nm][pn[int(p_)]] for p_ in part] for nm in NAMES], device=dev)   # [NE, AJ]
    opt = torch.optim.Adam(student.actor.parameters(), lr=a.lr)
    out = os.path.join('runs', a.name); os.makedirs(out, exist_ok=True)

    def save():
        p = os.path.join(out, 'latest.pt')
        try:
            torch.save(dict(s0, setup=setup, agent=student.state_dict(), stage=a.stage, update=it, total=total, levels=dict(pick_low=env.pick_low, jog_level=env.jog_level, reach_r=env.reach_r, reach_ra=env.reach_ra),
                            experts=dict(zip(NAMES, paths)), parts=PARTS), p + '.tmp'); os.replace(p + '.tmp', p)
        except Exception as e: print(f'save failed, the last one kept: {e}', flush=True)

    obs = env.reset(); t0 = time.time(); it = 0; total = 0; tl = t0; nl = 0
    obs_b = torch.zeros(S, N, env.OBS, device=dev); tgt_b = torch.zeros(S, N, env.ACT, device=dev); own_b = torch.zeros(S, N, dtype=torch.long, device=dev)
    ar = torch.arange(N, device=dev)
    fall_o = torch.zeros(NE, device=dev); step_o = torch.zeros(NE, device=dev)
    print(f'student: {N} walkers x {S} steps, stage {a.stage} ({STAGES[a.stage]["name"]}), {env.OBS} inputs; from {a.init}; ' + ', '.join(f'{nm} {p}' for nm, p in zip(NAMES, paths)), flush=True)
    while (time.time() - t0) / 60 < a.minutes:
        mins = (time.time() - t0) / 60; beta = max(0.0, 1 - mins / a.mix) if a.mix > 0 else 0.0
        rv = 0.0
        with torch.no_grad():
            for t in range(S):
                own = whose(env)
                oc = obs.clone(); oc[:, c0:c0 + 5] = 0
                mus = torch.stack([ag.actor(nm((oc if nc else obs)[:, :k])) for (ag, nm, k), nc in zip(experts, nocover)], 0)
                tgt = mus[own, ar]
                tgt[:, AJ] = torch.where(env.want, tgt[:, AJ], tgt[:, AJ].clamp(max=-3.0))  # (no shot asked: the trigger left alone, whatever its expert does)
                act, _ = student.sample(student.actor(norm(obs)))
                if beta > 0:
                    led = torch.rand(N, device=dev) < beta
                    act = torch.where(led[:, None], student.sample(tgt)[0], act)
                obs_b[t] = obs; tgt_b[t] = tgt; own_b[t] = own
                obs, rew, done, info = env.step(act)
                fall_o.index_add_(0, own, info['fell'].float()); step_o.index_add_(0, own, torch.ones(N, device=dev)); rv += float(info['r_vel'])
        total += N * S
        fo, ft, fw = obs_b.reshape(-1, env.OBS), tgt_b.reshape(-1, env.ACT), own_b.reshape(-1)
        B = fo.shape[0]; per = torch.zeros(NE, 3, device=dev); cnt = torch.zeros(NE, device=dev)
        for ep in range(a.epochs):
            for ix in torch.randperm(B, device=dev).chunk(a.batches):
                mu = student.actor(norm(fo[ix])); tg = ft[ix]; ow = fw[ix]
                sq = (mu[:, :AJ] - tg[:, :AJ]) ** 2
                e = (sq * wt[ow]).mean(-1) + F.binary_cross_entropy_with_logits(mu[:, AJ], torch.sigmoid(tg[:, AJ]), reduction='none') - F.binary_cross_entropy_with_logits(tg[:, AJ], torch.sigmoid(tg[:, AJ]), reduction='none')
                loss = e.mean(); opt.zero_grad(); loss.backward(); torch.nn.utils.clip_grad_norm_(student.actor.parameters(), 1.0); opt.step()
                with torch.no_grad():
                    cnt.index_add_(0, ow, torch.ones_like(e))
                    for p_ in range(3): per[:, p_].index_add_(0, ow, sq.detach()[:, part == p_].mean(-1))
        it += 1; nl += 1
        if it % 10 == 0:
            sh = cnt / cnt.sum(); pl = per / cnt.clamp_min(1)[:, None]; fs = fall_o / step_o.clamp_min(1) * 60; now = time.time()
            print(f'update {it} {total / 1e6:.0f}M {mins:.1f}m {nl * N * S / (now - tl):,.0f} sps led {beta:.2f} | off its expert (legs, trunk, arms; falls/s; share): '
                  + ' '.join(f'{nm} {float(pl[i, 0]):.4f} {float(pl[i, 1]):.4f} {float(pl[i, 2]):.4f} {float(fs[i]):.3f} ({float(sh[i]):.0%})' for i, nm in enumerate(NAMES))
                  + f' | r_vel {rv / S:.2f} | points reached {env.pick_ok}/{env.pick_n} hands back on the gun {env.draw_ok}/{env.draw_n} holstered {env.hol_ok}/{env.hol_n}', flush=True)
            fall_o.zero_(); step_o.zero_(); tl = now; nl = 0
        if it % 100 == 0: save()
    save(); print(f'saved {os.path.join(out, "latest.pt")}: update {it}, {total:,} steps', flush=True)


if __name__ == '__main__':
    main()

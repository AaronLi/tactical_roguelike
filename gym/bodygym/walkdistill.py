"""A student that copies the experts (WALK_DESIGN.md, milestone 8): one network acting in stage 25, where every
expert's situation comes up, taught by the expert whose situation it is in: what that expert would do where the
student now is. No reward: nothing of one skill is scored against another.
    whose: asked to grab (and the 1.5 s after, and a hand on its way back to the pistol): the grabbing expert;
           else armed: the armed expert; else: the unarmed expert.
The student acts (its own noise), so it is taught where it goes, not where the experts would have been; for the first
--mix minutes a falling share of the walkers are moved by their expert instead. The checkpoint is walkppo's (the critic
is the one it started with), so the tools read it and walkppo --init goes on from it.
    python -m bodygym.walkdistill --name student1 --init runs/walk32/latest.pt --armed runs/walk32/latest.pt \\
        --unarmed runs/unarmed1/latest.pt --grab runs/grab1/latest.pt --minutes 60   (from gym/)"""
import argparse, os, time

import torch
import torch.nn.functional as F

from .walkgpu import WalkGpuEnv, STAGES
from .walkppo import Agent
from .ppo_mj import TorchNorm


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--name', required=True); ap.add_argument('--init', required=True, help='the student starts as this checkpoint')
    ap.add_argument('--armed', required=True); ap.add_argument('--unarmed', required=True); ap.add_argument('--grab', required=True)
    ap.add_argument('--envs', type=int, default=12288); ap.add_argument('--minutes', type=float, default=60); ap.add_argument('--stage', type=int, default=25)
    ap.add_argument('--steps', type=int, default=16); ap.add_argument('--epochs', type=int, default=2); ap.add_argument('--batches', type=int, default=8)
    ap.add_argument('--lr', type=float, default=3e-4); ap.add_argument('--mix', type=float, default=3.0); ap.add_argument('--seed', type=int, default=1)
    ap.add_argument('--leg-contacts', type=int, default=1)
    a = ap.parse_args()
    torch.manual_seed(a.seed); dev = 'cuda'
    env = WalkGpuEnv(n=a.envs, seed=a.seed, stage=a.stage, leg_contacts=bool(a.leg_contacts)); env.set_stage(a.stage, 0.0); env.energy_k = 1.0; env.trig_draw = False
    N, S, AJ = a.envs, a.steps, env.ACT - 1

    def load(path):
        s = torch.load(path, map_location=dev, weights_only=False)
        assert s['obs'] == env.OBS and s['act'] == env.ACT, f'{path}: observation {s["obs"]}, action {s["act"]}; the stage has {env.OBS}, {env.ACT}'
        assert STAGES[s['stage']].get('trigp'), f'{path}: its trigger is not a choice'
        ag = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).to(dev); ag.load_state_dict(s['agent']); ag.bern = 1
        nm = TorchNorm(s['obs'], dev); nm.load(s['norm'])
        return s, ag, nm

    s0, student, norm = load(a.init)
    for k_, v_ in s0.get('levels', {}).items(): setattr(env, k_, v_)
    experts = [load(p)[1:] for p in (a.unarmed, a.armed, a.grab)]; names = ('unarmed', 'armed', 'grab')
    for ag, _ in experts: ag.requires_grad_(False)
    opt = torch.optim.Adam(student.actor.parameters(), lr=a.lr)
    out = os.path.join('runs', a.name); os.makedirs(out, exist_ok=True)

    def save():
        torch.save(dict(s0, agent=student.state_dict(), stage=a.stage, update=it, total=total, levels=dict(pick_low=env.pick_low, jog_level=env.jog_level, reach_r=env.reach_r),
                        experts=dict(unarmed=a.unarmed, armed=a.armed, grab=a.grab)), os.path.join(out, 'latest.pt'))

    obs = env.reset(); t0 = time.time(); it = 0; total = 0
    obs_b = torch.zeros(S, N, env.OBS, device=dev); tgt_b = torch.zeros(S, N, env.ACT, device=dev); own_b = torch.zeros(S, N, dtype=torch.long, device=dev)
    while (time.time() - t0) / 60 < a.minutes:
        mins = (time.time() - t0) / 60; beta = max(0.0, 1 - mins / a.mix) if a.mix > 0 else 0.0
        fell = 0.0; rv = 0.0
        with torch.no_grad():
            for t in range(S):
                own = torch.where(env.pick | (env.pick_grace > 0) | env.draw_back, 2, torch.where(env.armed, 1, 0))
                mus = torch.stack([ag.actor(nm(obs)) for ag, nm in experts], 0)
                tgt = mus[own, torch.arange(N, device=dev)]
                act, _ = student.sample(student.actor(norm(obs)))
                if beta > 0:
                    led = torch.rand(N, device=dev) < beta
                    act = torch.where(led[:, None], student.sample(tgt)[0], act)
                obs_b[t] = obs; tgt_b[t] = tgt; own_b[t] = own
                obs, rew, done, info = env.step(act)
                fell += float(info['fell'].float().mean()); rv += float(info['r_vel'])
        total += N * S
        fo, ft, fw = obs_b.reshape(-1, env.OBS), tgt_b.reshape(-1, env.ACT), own_b.reshape(-1)
        B = fo.shape[0]; per = torch.zeros(3, device=dev); cnt = torch.zeros(3, device=dev)
        for ep in range(a.epochs):
            for ix in torch.randperm(B, device=dev).chunk(a.batches):
                mu = student.actor(norm(fo[ix])); tg = ft[ix]
                e = ((mu[:, :AJ] - tg[:, :AJ]) ** 2).mean(-1) + F.binary_cross_entropy_with_logits(mu[:, AJ], torch.sigmoid(tg[:, AJ]), reduction='none') - F.binary_cross_entropy_with_logits(tg[:, AJ], torch.sigmoid(tg[:, AJ]), reduction='none')
                loss = e.mean(); opt.zero_grad(); loss.backward(); torch.nn.utils.clip_grad_norm_(student.actor.parameters(), 1.0); opt.step()
                with torch.no_grad(): per.index_add_(0, fw[ix], e.detach()); cnt.index_add_(0, fw[ix], torch.ones_like(e))
        it += 1
        if it % 10 == 0:
            sh = cnt / cnt.sum(); pl = per / cnt.clamp_min(1)
            print(f'update {it} {total / 1e6:.0f}M {mins:.1f}m led {beta:.2f} | off its expert: ' + ' '.join(f'{nm} {float(pl[i]):.4f} ({float(sh[i]):.0%})' for i, nm in enumerate(names))
                  + f' | falls {fell / S * 60:.3f}/s r_vel {rv / S:.2f} | picked up {env.pick_ok}/{env.pick_n} points on the body {env.reach_ok}/{env.reach_n} hands joined {env.draw_ok}/{env.draw_n}', flush=True)
        if it % 100 == 0: save()
    save(); print(f'saved {os.path.join(out, "latest.pt")}: update {it}, {total:,} steps', flush=True)


if __name__ == '__main__':
    main()

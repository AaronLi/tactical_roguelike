"""What the stages in use do, recorded, so a change that should change nothing can be shown to (the cleanup of 2026-12-17).
    python -m bodygym.walkgolden record    (writes runs/golden.pt)
    python -m bodygym.walkgolden check     (the same runs again, against it)
Each stage in use with its own checkpoint's policy and the same noise, 512 walkers: the inputs, the critic's extras, the reward and the ends at
a few steps, kept whole. Two runs of the same code agree to the bit at first and drift apart as contacts are solved on the GPU, so each
step is compared on the share of walkers that differ; what the code's own two runs give is in the file (record runs it twice)."""
import os, sys, torch
from .walkgpu import WalkGpuEnv, KICK
from .walkppo import Agent
from .ppo_mj import TorchNorm
CASES = {20: 'getup14', 31: 'reach8', 37: 'run9', 38: 'armed8b', 39: 'reach19', 41: 'student2', 42: 'student2', 45: 'student2', 46: 'student2'}
AT = (0, 1, 2, 5, 20, 60, 180)


def trace(stage, ckpt, n=512):
    s = torch.load(f'runs/{ckpt}/latest.pt', map_location='cuda', weights_only=False)
    ag = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); ag.load_state_dict(s['agent'])
    nm = TorchNorm(s['obs'], 'cuda'); nm.load(s['norm'])
    torch.manual_seed(1); env = WalkGpuEnv(n=n, seed=1, stage=stage, graphs=False); env.set_stage(stage, 0.0); env.energy_k = 1.0; env.kick = KICK; env.trig_draw = False; env.plevel[:] = 1.0
    g = torch.Generator(device='cpu'); g.manual_seed(7); obs = env.reset(); out = [dict(obs=obs.cpu().clone(), priv=env.priv.cpu().clone())]
    assert obs.shape[1] >= s['obs']
    with torch.no_grad():
        for t in range(1, max(AT) + 1):
            act = ag.actor(nm(obs[:, :s['obs']])) + 0.1 * torch.randn(n, env.ACT, generator=g).cuda()
            obs, rew, done, info = env.step(act)
            if t in AT: out.append(dict(obs=obs.cpu().clone(), priv=env.priv.cpu().clone(), rew=rew.cpu().clone(), done=done.cpu().clone()))
    return out


def differ(a, b):
    """Per recorded step: the share of walkers any of whose numbers differ by over 1e-4, and the mean reward of each."""
    r = []
    for x, y in zip(a, b):
        bad = torch.zeros(x['obs'].shape[0], dtype=torch.bool)
        for k in x:
            if x[k].shape != y[k].shape: return [(1.0, 0.0, 0.0)] * len(a)
            d = (x[k].float() - y[k].float()).abs() > 1e-4; bad |= d if d.dim() == 1 else d.any(-1)
        r.append((float(bad.float().mean()), float(x['rew'].mean()) if 'rew' in x else 0.0, float(y['rew'].mean()) if 'rew' in y else 0.0))
    return r


if __name__ == '__main__':
    F = 'runs/golden.pt'; mode = sys.argv[1]; only = [int(x) for x in sys.argv[2].split(',')] if len(sys.argv) > 2 else list(CASES)
    if mode == 'record':
        G = {}
        for st in CASES:
            a, b = trace(st, CASES[st]), trace(st, CASES[st]); d = differ(a, b); G[st] = dict(a=a, own=d)
            print(f'GOLD stage {st:2d} {CASES[st]:8s} two runs differ at steps {AT}: ' + ' '.join(f'{x[0]:.1%}' for x in d), flush=True)
        torch.save(G, F)
    else:
        G = torch.load(F, weights_only=False); ok = True
        for st in only:
            d = differ(G[st]['a'], trace(st, CASES[st])); own = G[st]['own']
            good = all((AT[i] > 5 or x[0] <= 2 * o[0] + 0.02) and abs(x[1] - x[2]) <= 0.04 * max(abs(x[1]), 1.0) + 2 * abs(o[1] - o[2]) for i, (x, o) in enumerate(zip(d, own)))  # (past a few steps one walker's reset shifts everyone's draws: the mean reward alone); ok &= good
            print(f'GOLD stage {st:2d} {"same" if good else "CHANGED"}: ' + ' '.join(f'{x[0]:.1%}/{o[0]:.1%}' for x, o in zip(d, own)) + f' | reward at the last {d[-1][1]:.3f} {d[-1][2]:.3f}', flush=True)
        sys.exit(0 if ok else 1)

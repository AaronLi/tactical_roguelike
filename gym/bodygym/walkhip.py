"""The hip's range in a walker's motions (bodygym/walkgpu.py): each thigh against the pelvis, as the hinge hip's three
angles (js/mjbody.ts WALKER_HIP: forward 120 and back 30, out 45 and in 20, turned 35 either way), over 8 s of each
motion on the flat (unarmed and with a rifle) and over a stairs tile. For each: the 1st and 99th percentiles and the
furthest, degrees, and the share of the time outside the hinge hip's ranges.
    python -m bodygym.walkhip runs/walk24_m12a/model.pt   (from gym/)"""
import math
import sys

import torch

from .walkgpu import WalkGpuEnv, DT
from .terrain import KINDS
from .walkppo import Agent
from .mjgpu import qrot
from .ppo_mj import TorchNorm

s = torch.load(sys.argv[1], map_location='cuda', weights_only=False)
agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); agent.load_state_dict(s['agent'])
norm = TorchNorm(s['obs'], 'cuda'); norm.load(s['norm'])
# a motion: forward, sideways (+ right), turn; crouch depth; lean
M = [('standing', 0, 0, 0, 0, 0), ('forward 0.8', 0.8, 0, 0, 0, 0), ('forward 1.2', 1.2, 0, 0, 0, 0), ('backward 0.6', -0.6, 0, 0, 0, 0), ('side-step 0.5', 0, 0.5, 0, 0, 0),
     ('turning 1.5 rad/s', 0, 0, 1.5, 0, 0), ('forward 0.6, turning 1', 0.6, 0, 1.0, 0, 0), ('full crouch', 0, 0, 0, 1, 0), ('crouched, forward 0.5', 0.5, 0, 0, 1, 0), ('leaning right', 0, 0, 0, 0, 1)]
n = 64; K = len(M)


def angles(env):
    """[N, 2 legs, 3]: forward (+) or back, out (+) or in, turned out (+) or in; rad."""
    out = []
    for sd, sg in (('L', -1.0), ('R', 1.0)):
        j = next(j for j in env.J if j['name'] == 'thigh' + sd); q = env.qpos[:, j['qa']:j['qa'] + 4]
        v = qrot(q, torch.tensor([[0.0, -1, 0]], device='cuda').expand(q.shape[0], 3))
        out.append(torch.stack([torch.atan2(-v[:, 2], -v[:, 1]), torch.asin((sg * v[:, 0]).clamp(-1, 1)), -sg * 2 * torch.atan2(q[:, 2], q[:, 0])], -1))
    return torch.stack(out, 1)


def show(name, a):
    a = a * 180 / math.pi; f, o, t = a[..., 0].flatten(), a[..., 1].flatten(), a[..., 2].flatten()
    t = (t + 180) % 360 - 180
    pc = lambda x: f'{float(x.quantile(0.01)):+5.0f} to {float(x.quantile(0.99)):+4.0f} (furthest {float(x.min()):+5.0f}, {float(x.max()):+4.0f})'
    bad = ((f > 120) | (f < -30) | (o > 45) | (o < -20) | (t.abs() > 35)).float().mean()
    print(f'  {name:26s} forward {pc(f)} | out {pc(o)} | turned {pc(t)} | outside the hinge hip {100 * float(bad):4.1f}%')


def flat(wpn):
    env = WalkGpuEnv(n=K * n, graphs=False, stage=2, terrain=False); env.set_stage(2, 0.0); env.like(s['stage'])
    obs = env.reset()
    if wpn: env.arm(list(range(K * n)), wpn)
    C = torch.tensor([m[1:] for m in M], device='cuda', dtype=torch.float32).repeat_interleave(n, 0); rec = []
    obs = env._observe(noise=False)
    with torch.no_grad():
        for t in range(600):
            env.cmd[:] = C[:, :3]; env.still[:] = (C[:, :3].abs().sum(-1) == 0).float(); env.freq[:] = 0.75 + 0.2 * torch.hypot(C[:, 0], C[:, 1]) + 0.1 * C[:, 2].abs()
            env.tcmd[:] = 10 ** 6; env.taim[:] = 10 ** 6; env.twant[:] = 10 ** 6; env.depth[:] = C[:, 3]; env.lean[:] = C[:, 4]; env.want[:] = False
            if wpn: env.aimw[:] = qrot(env._heading()[1], torch.tensor([[0.0, 0, -1]], device='cuda').expand(K * n, 3))
            obs, _, done, _ = env.step(agent.actor(norm(obs[:, :s['obs']])))
            if done.any() and wpn: env.arm(done.nonzero().squeeze(-1).tolist(), wpn)
            if t >= 120: rec.append(angles(env))
    R = torch.stack(rec)
    print(f'on the flat, {wpn or "unarmed"}:')
    for k, m in enumerate(M): show(m[0], R[:, k * n:(k + 1) * n])
    return R


R = torch.cat([flat(None).flatten(0, 1), flat('rifle').flatten(0, 1)])
env = WalkGpuEnv(n=256, graphs=False, stage=3, terrain=True); env.set_stage(3, 0.0); env.like(s['stage']); env.hold = True
print('crossing a tile (told about 0.4-1.2 m/s forward, the tile\'s own steering), unarmed:')
for kind, lv in (('stairs', 3), ('stairs', 6), ('curb', 6), ('clutter', 6), ('gaps', 4)):
    env.kind[:] = KINDS.index(kind); env.level[:] = lv; obs = env.reset(); rec = []
    with torch.no_grad():
        for t in range(600):
            obs, *_ = env.step(agent.actor(norm(obs[:, :s['obs']]))); rec.append(angles(env))
    show(f'{kind} level {lv}', torch.stack(rec)); R = torch.cat([R, torch.stack(rec).flatten(0, 1)])
show('everything above', R)

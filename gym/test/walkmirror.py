"""The walking gym's mirror maps (bodygym/walkgpu.py obs_mirror, act_mirror) against its own physics: a batch of random
states and, beside them, their mirror images (bodygym/mirror.py's qpos and qvel maps, the commands, the clock and the
last actions mirrored). The mirrored states' observations must be the mirror of the originals', and a step with
mirrored actions must give the same rewards and keep the two worlds mirror images. Exits 1 on a failure.
    python test/walkmirror.py            (from gym/; the built game: npx tsc -p . at the root)"""
import os, sys
import torch
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
from bodygym.walkgpu import WalkGpuEnv  # noqa: E402

K = 64
env = WalkGpuEnv(n=2 * K, graphs=False, stage=2)
env.reset()
g = torch.Generator(device='cuda'); g.manual_seed(5)
R = lambda *s: torch.rand(*s, device='cuda', generator=g) * 2 - 1
jm = env.jm
Mq, Mv = jm.qpos(), jm.qvel()
fails = []


def check(name, ok, detail=''):
    print(f'{"ok  " if ok else "FAIL"} {name}{"  " + detail if detail else ""}')
    if not ok: fails.append(name)


# random states in the first K (standing, a little off the pose, moving), their mirrors in the second K
q = env.qpos[:K].clone(); v = env.qvel[:K].clone()
for j in env.J:
    if j['type'] == 'hinge': q[:, j['qa']] = R(K) * 0.3
    else:
        from bodygym.mjgpu import from_rotvec
        q[:, j['qa']:j['qa'] + 4] = from_rotvec(R(K, 3) * 0.3)
q[:, 0] = R(K) * 3; q[:, 2] = R(K) * 3; q[:, 1] = env.h0 + 0.02
v[:] = R(K, env.mjm.nv) * 0.5
env.qpos[:K] = q; env.qvel[:K] = v
env.qpos[K:] = Mq(q); env.qvel[K:] = Mv(v)
for nm in ('last', 'filt', 'prev_act'):
    x = getattr(env, nm); x[:K] = R(K, env.ACT); x[K:] = env.act_mirror(x[:K])
env.cmd[:K] = torch.stack([R(K).abs() * 1.5, R(K) * 0.3, R(K)], -1); env.cmd[K:] = env.cmd[:K] * torch.tensor([1.0, -1.0, -1.0], device='cuda')
env.freq[K:] = env.freq[:K]
env.phase[:K] = R(K).abs(); env.phase[K:] = (env.phase[:K] + 0.5) % 1.0
env.still.zero_(); env.tcmd[:] = 10 ** 6; env.t[:] = 0
env.kps[K:] = env.kps[:K]; env.fs[K:] = env.fs[:K]  # (the randomized motors: the same either side)
import mujoco_warp as mjw  # noqa: E402
mjw.kinematics(env.m, env.d)
env.feet_prev.copy_(env._feet()[1]); env.fresh.zero_()

o = env._observe(noise=False)
d = (o[K:] - env.obs_mirror(o[:K])).abs().max()
check(f'a mirrored state is observed as the mirrored observation ({env.OBS} numbers)', d < 1e-5, f'max {float(d):.1e}')
p = env.priv
d = (p[K:] - env.priv_mirror(p[:K])).abs().max()
check(f'the critic\'s extras too ({env.PRIV})', d < 1e-5, f'max {float(d):.1e}')
for nm, m in (('observation', env.obs_mirror), ('action', env.act_mirror)):
    x = torch.randn(8, env.OBS if nm == 'observation' else env.ACT, device='cuda')
    check(f'the {nm} map undoes itself', torch.allclose(m(m(x)), x))

# a step: mirrored actions, the same rewards, mirror-image worlds
a = R(K, env.ACT)
_, rew, done, info = env.step(torch.cat([a, env.act_mirror(a)]))
dr = (rew[:K] - rew[K:]).abs().max()
dq = (env.qpos[K:] - Mq(env.qpos[:K])).abs().max()
check('a mirrored step gives the same rewards', dr < 1e-3, f'max {float(dr):.1e}')
check('... and keeps the worlds mirror images', dq < 1e-3, f'qpos max {float(dq):.1e}')
print('all passed' if not fails else f'{len(fails)} failed')
sys.exit(1 if fails else 0)

"""The walking gym's mirror maps (bodygym/walkgpu.py obs_mirror, act_mirror) against its own physics: a batch of random
states and, beside them, their mirror images (bodygym/mirror.py's qpos and qvel maps, the commands, the clock and the
last actions mirrored). The mirrored states' observations must be the mirror of the originals', and a step with
mirrored actions must give the same rewards and keep the two worlds mirror images. Exits 1 on a failure.
    python test/walkmirror.py            (from gym/; the built game: npx tsc -p . at the root)
    python test/walkmirror.py --terrain  (the same on the stairs tiles: each mirror reflected about its tile's middle)"""
import os, sys
import torch
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
from bodygym.walkgpu import WalkGpuEnv  # noqa: E402

K = 64
TER = '--terrain' in sys.argv
env = WalkGpuEnv(n=2 * K, graphs=False, stage=3 if TER else 2)
if TER:  # (every pair on a stairs tile, the same difficulty)
    from bodygym.terrain import KINDS, LEVELS  # noqa: E402
    env.kind[:] = KINDS.index('stairs'); env.level[:K] = torch.arange(K, device='cuda') % LEVELS; env.level[K:] = env.level[:K]
env.reset()
g = torch.Generator(device='cuda'); g.manual_seed(5)
R = lambda *s: torch.rand(*s, device='cuda', generator=g) * 2 - 1
from bodygym.mirror import JointMap  # noqa: E402
jm = JointMap(env.J)  # (the body's own joints: the hinged hips; the env's map is of the inputs, where they are seen as balls)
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
if TER:  # (somewhere on the flight, standing on the ground there)
    ox, oz = env.T.origin[env.tile[:K], 0], env.T.origin[env.tile[:K], 1]
    q[:, 0] = ox + R(K) * 1.5; q[:, 2] = oz + R(K) * 3
    q[:, 1] = env._ground(q[:, 0:1], q[:, 2:3], env.tile[:K])[:, 0] + env.h0 + 0.02
v[:] = R(K, env.mjm.nv) * 0.5
env.qpos[:K] = q; env.qvel[:K] = v
if TER:  # (lifted until both feet are clear of the steps: no walker starting inside a box)
    import mujoco_warp as mjw  # noqa: E402
    env.qpos[:K] = q; mjw.kinematics(env.m, env.d)
    q[:, 1] += (0.01 - env._feet()[0][:K].min(-1).values).clamp_min(0); env.qpos[:K] = q
env.qpos[K:] = Mq(q); env.qvel[K:] = Mv(v)
if TER: env.qpos[K:, 0] += 2 * ox
for nm in ('last', 'filt', 'prev_act'):
    x = getattr(env, nm); x[:K] = R(K, env.ACT); x[K:] = env.act_mirror(x[:K])
env.zstart[K:] = env.zstart[:K]
env.cmd[:K] = torch.stack([R(K).abs() * 1.5, R(K) * 0.3, R(K)], -1); env.cmd[K:] = env.cmd[:K] * torch.tensor([1.0, -1.0, -1.0], device='cuda')
env.freq[K:] = env.freq[:K]
env.phase[:K] = R(K).abs(); env.phase[K:] = (env.phase[:K] + 0.5) % 1.0
env.still.zero_(); env.tcmd[:] = 10 ** 6; env.t[:] = 0
env.depth[:K] = R(K).abs(); env.depth[K:] = env.depth[:K]  # (the stance: the same depth)
env.kps[K:] = env.kps[:K]; env.fs[K:] = env.fs[:K]  # (the randomized motors: the same either side)
# (the randomized links' masses: each world's mirror has its left and right links' swapped; friction and the delay the same)
names = [env.mjm.body(i).name for i in range(env.mjm.nbody)]
sw = lambda nm: nm[:-1] + {'L': 'R', 'R': 'L'}[nm[-1]] if nm[-1:] in ('L', 'R') and nm[:-1] + {'L': 'R', 'R': 'L'}[nm[-1]] in names else nm
perm = torch.tensor([names.index(sw(nm)) for nm in names], device='cuda')
env.bmass[K:] = env.bmass[:K][:, perm]; env.binert[K:] = env.binert[:K][:, perm]
env.gfric[K:] = env.gfric[:K]; env.fric[K:] = env.fric[:K]; env.mscale[K:] = env.mscale[:K]
env.lat[:K] = torch.arange(K, device='cuda') % 2 == 0; env.lat[K:] = env.lat[:K]
env.lag[:K] = R(K, env.ACT); env.lag[K:] = env.act_mirror(env.lag[:K])
env.energy_k = 1.0
check('the randomization varies the worlds', float(env.bmass[:K, 1:].std(0).mean()) > 0 and float(env.fric[:K].std()) > 0)
import mujoco_warp as mjw  # noqa: E402
mjw.kinematics(env.m, env.d)
env.feet_prev.copy_(env._feet()[1]); env.fresh.zero_()
# (pushes: the same shoves, mirrored, on the pelvis or the chest, for the first two steps)
dvp = R(K, 3) * 1.5; dvp[:, 1] = 0; bp = (torch.arange(K, device='cuda') % 2).long()
env.shove(torch.arange(2 * K, device='cuda'), torch.cat([dvp, dvp * torch.tensor([-1.0, 1.0, 1.0], device='cuda')]), torch.cat([bp, bp]), torch.full((2 * K,), 2, device='cuda'))

o = env._observe(noise=False)
d = (o[K:] - env.obs_mirror(o[:K])).abs().max()
check(f'a mirrored state is observed as the mirrored observation ({env.OBS} numbers)', d < 1e-5, f'max {float(d):.1e}')
p = env.priv
d = (p[K:] - env.priv_mirror(p[:K])).abs().max()
check(f'the critic\'s extras too ({env.PRIV})', d < 1e-5, f'max {float(d):.1e}')
for nm, m in (('observation', env.obs_mirror), ('action', env.act_mirror)):
    x = torch.randn(8, env.OBS if nm == 'observation' else env.ACT, device='cuda')
    check(f'the {nm} map undoes itself', torch.allclose(m(m(x)), x))



def legs_touch():
    """Worlds (either of a mirrored pair) with a leg-on-leg contact now: box-on-box contact isn't exactly
    mirror-symmetric, as on the stairs."""
    import warp as wp
    na = int(env.d.nacon.numpy()[0]); gm = wp.to_torch(env.d.contact.geom)[:na].long(); wid = wp.to_torch(env.d.contact.worldid)[:na].long()
    body = torch.as_tensor(env.mjm.geom_bodyid, device='cuda').long()
    leg = (body[gm[:, 0]] > 0) & (body[gm[:, 1]] > 0)
    t = torch.zeros(env.n, dtype=torch.bool, device='cuda'); t[wid[leg]] = True
    return t[:K] | t[K:]


touched = torch.zeros(K, dtype=torch.bool, device='cuda')
# three steps: mirrored actions, the same rewards (the head and spin terms from the third), mirror-image worlds
for k in range(3):
    a = R(K, env.ACT) * 0.5
    if TER: env.cmd[K:, 2] = -env.cmd[:K, 2]  # (the steering: mirrored)
    _, rew, done, info = env.step(torch.cat([a, env.act_mirror(a)]))
    touched |= legs_touch()
    dr = (rew[:K] - rew[K:]).abs(); mq = Mq(env.qpos[:K])
    if TER: mq[:, 0] += 2 * ox
    dq = (env.qpos[K:] - mq).abs().amax(-1)
    if TER:  # (a foot on a step's edge: box-on-box contact isn't exactly mirror-symmetric, so a few worlds part, more each step; 80% must not)
        ok_ = (dq < 1e-3) & (dr < 1e-3)
        check(f'step {k + 1}: mirrored steps on the stairs: same rewards and mirror-image worlds', float(ok_.float().mean()) >= 0.8, f'{int(ok_.sum())} of {K} worlds')
    else:  # (worlds whose legs touched may part, as on the stairs: 80% must not; the others exactly, but for 2: a toe's contact with the floor may be solved differently)
        ok_ = (dq < 1e-3) & (dr < 1e-3); free = ~touched
        check(f'step {k + 1}: mirrored steps give the same rewards', int((dr[free] > 1e-3).sum()) <= 2, f'max {float(dr[free].max()):.1e} over the {int(free.sum())} worlds whose legs never touched  (energy {float(info["energy"]):.3f} head {float(info["head"]):.3f} angmom {float(info["angmom"]):.3f})')
        check(f'step {k + 1}: ... and keep the worlds mirror images', int((dq[free] > 1e-3).sum()) <= 2, f'qpos max {float(dq[free].max()):.1e}')
        check(f'step {k + 1}: ... and 80% of all the worlds', float(ok_.float().mean()) >= 0.8, f'{int(ok_.sum())} of {K} worlds')
print('all passed' if not fails else f'{len(fails)} failed')
sys.exit(1 if fails else 0)

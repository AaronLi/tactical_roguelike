"""The mirror maps (bodygym/mirror.py) against the walker's own MuJoCo model (gym/mujoco/walker.xml, made by js/mjbody.ts
from MjBody.WALKER): each map undone by itself, a mirrored pose putting every body where its partner's mirror image is,
and a mirrored state under mirrored joint forces moving as the mirror image of the original. Exits 1 on a failure.
    python test/mirror.py            (from gym/; reads the joints from the built game: npx tsc -p . at the root)"""
import sys, os, json, subprocess
import numpy as np
import mujoco
sys.path.insert(0, os.getcwd())
from bodygym.mirror import Layout, JointMap, POLAR, body_pairs

ROOT = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
J = json.loads(subprocess.run(['node', '--no-warnings', '-e', "const { MjBody: M } = require('./dist/js/mjbody.js'); process.stdout.write(JSON.stringify(M.joints(M.WALKER)))"],
                              cwd=ROOT, capture_output=True, text=True, check=True).stdout)
# (walker.xml without its guns: a gun in the right hand is no mirror image of itself)
XML = subprocess.run(['node', '--no-warnings', '-e', "const { MjBody: M } = require('./dist/js/mjbody.js'); process.stdout.write(M.xml(Object.assign({}, M.WALKER, { gun: null, pistol: null })))"],
                     cwd=ROOT, capture_output=True, text=True, check=True).stdout
jm = JointMap(J)
fails = []


def check(name, ok, detail=''):
    print(f'{"ok  " if ok else "FAIL"} {name}{"  " + detail if detail else ""}')
    if not ok:
        fails.append(name)


# ---- 1. every map undoes itself
lay = Layout().scalar(2).neg(1).vec(2).axial(1).quat(1).rot6(1).swap(3).swap(2, -1).grid(3, 5)
for nm, m in [('qpos', jm.qpos()), ('qvel', jm.qvel()), ('act', Layout().piece(*jm.act())), ('per joint', Layout().piece(*jm.per_joint())), ('a mixed layout', lay)]:
    M = m.matrix()
    x = np.random.default_rng(1).standard_normal((4, m.size))
    check(f'{nm}: mirrored twice is itself ({m.size} numbers)', np.allclose(M @ M, np.eye(m.size)) and np.allclose(m(m(x)), x))

# ---- the model, and what its arrays are in the maps' terms
model = mujoco.MjModel.from_xml_string(XML)
check('the model has the joints in mjbody order', model.nq == jm.qpos().size and model.nv == jm.qvel().size, f'nq {model.nq} nv {model.nv}')
names = [mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_BODY, i) for i in range(model.nbody)]
pair = body_pairs(names)
Mq, Mv = jm.qpos(), jm.qvel()
SIGNQ = np.array((1, 1, -1, -1))


def random_state(rng, spread=1.0):
    d = mujoco.MjData(model)
    q = d.qpos
    q[0:3] = rng.uniform(-1, 1, 3) * spread + (0, 3, 0)  # (up in the air: no contacts)
    for a in range(model.njnt):
        t, qa = model.jnt_type[a], model.jnt_qposadr[a]
        if t in (mujoco.mjtJoint.mjJNT_FREE, mujoco.mjtJoint.mjJNT_BALL):
            o = qa + (3 if t == mujoco.mjtJoint.mjJNT_FREE else 0)
            v = rng.standard_normal(4); q[o:o + 4] = v / np.linalg.norm(v)
        else:
            lo, hi = model.jnt_range[a] if model.jnt_limited[a] else (-1, 1)
            q[qa] = rng.uniform(lo, hi) * spread
    d.qvel[:] = rng.standard_normal(model.nv) * spread
    return d


def mirrored(d):
    e = mujoco.MjData(model)
    e.qpos[:] = Mq(d.qpos.copy()); e.qvel[:] = Mv(d.qvel.copy())
    return e


def compare(a, b):
    """How far b is from the mirror image of a: the bodies' places and orientations, worst case."""
    mujoco.mj_kinematics(model, a); mujoco.mj_kinematics(model, b)
    dp = dq = 0.0
    for i in range(1, model.nbody):
        p = a.xpos[i] * POLAR
        dp = max(dp, np.abs(p - b.xpos[pair[i]]).max())
        qa, qb = a.xquat[i] * SIGNQ, b.xquat[pair[i]]
        dq = max(dq, min(np.abs(qa - qb).max(), np.abs(qa + qb).max()))
    return dp, dq


# ---- 2. a mirrored pose: every body where its partner's mirror image is
rng = np.random.default_rng(7)
worst = (0.0, 0.0)
for _ in range(50):
    d = random_state(rng)
    dp, dq = compare(d, mirrored(d))
    worst = (max(worst[0], dp), max(worst[1], dq))
check('a mirrored pose is the mirror image (50 random poses)', worst[0] < 1e-9 and worst[1] < 1e-9, f'place {worst[0]:.1e} m, orientation {worst[1]:.1e}')

# ---- 3. mirrored dynamics: mirrored state, mirrored joint forces, the mirror image a second later (in the air, so
#         exact up to rounding), and on the floor (contacts: close, not exact)
def rollout(d, frc, steps):
    for k in range(steps):
        d.qfrc_applied[:] = frc[k]
        mujoco.mj_step(model, d)
    return d


for label, air, steps, tol in [('in the air, 1 s', True, 250, 1e-6), ('standing on the floor, 0.2 s', False, 50, 2e-3)]:
    rng = np.random.default_rng(11)
    worst = (0.0, 0.0)
    for _ in range(5):
        if air:
            d = random_state(rng, 0.6)
        else:
            d = mujoco.MjData(model); mujoco.mj_resetData(model, d)
            d.qvel[:] = rng.standard_normal(model.nv) * 0.2; d.qvel[0] = 0.0  # (no sideways start: the mirror of it is the other way)
            d.qvel[:3] *= 0
        e = mirrored(d)
        frc = rng.standard_normal((steps, model.nv)) * 20
        frc[:, :6] = 0  # (joint forces only: the root's own is a gravity's worth on a free body)
        a, b = rollout(d, frc, steps), rollout(e, np.stack([Mv(f) for f in frc]), steps)
        dp, dq = compare(a, b)
        worst = (max(worst[0], dp), max(worst[1], dq))
    check(f'mirrored dynamics, {label}', worst[0] < tol and worst[1] < tol * 10, f'place {worst[0]:.1e} m, orientation {worst[1]:.1e}')

print('all passed' if not fails else f'{len(fails)} failed')
sys.exit(1 if fails else 0)

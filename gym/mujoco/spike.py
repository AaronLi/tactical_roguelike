"""The MuJoCo body spike: what the humanoid (js/mjbody.js) does with its motors simply holding a standing pose, no
balance control and no learning. Standing, lifted into the air, pushed, and at lower strengths (motor gains as
stiffness as set, torque limits scaled by strength: weak muscles can't push as hard).
    python mujoco/spike.py"""
import time, sys, os
import mujoco, numpy as np
HERE = os.path.dirname(os.path.abspath(__file__))
m = mujoco.MjModel.from_xml_path(os.path.join(HERE, 'suspect.xml'))
gp, bp, fr = m.actuator_gainprm.copy(), m.actuator_biasprm.copy(), m.actuator_forcerange.copy()


def run(lift=0.0, push=0.0, strength=1.0, secs=6.0, knee=0.0):
    d = mujoco.MjData(m)
    d.qpos[2] += lift
    k = 1.0  # (stiffness is the controller's choice; strength caps the torque)
    m.actuator_gainprm[:, 0] = gp[:, 0] * k; m.actuator_biasprm[:, 1] = bp[:, 1] * k; m.actuator_biasprm[:, 2] = bp[:, 2] * k
    m.actuator_forcerange[:] = fr * max(strength, 1e-3)
    ctrl = np.zeros(m.nu)
    for s in 'LR':
        ctrl[m.actuator('m_hip_x' + s).id] = knee * 0.5; ctrl[m.actuator('m_kn_x' + s).id] = -knee; ctrl[m.actuator('m_an_x' + s).id] = knee * 0.5
    mujoco.mj_forward(m, d)
    low, n, t0 = 9, int(secs / m.opt.timestep), time.perf_counter()
    for i in range(n):
        d.ctrl[:] = ctrl
        d.xfrc_applied[:] = 0
        if push and 1.0 <= d.time < 1.1: d.xfrc_applied[m.body('chest').id, 1] = push
        mujoco.mj_step(m, d)
        low = min(low, d.xpos[m.body('head').id][2] + 0.19)
    us = (time.perf_counter() - t0) / n * 1e6
    m.actuator_gainprm[:] = gp; m.actuator_biasprm[:] = bp; m.actuator_forcerange[:] = fr
    pel, head = d.xpos[m.body('pelvis').id], d.xpos[m.body('head').id][2] + 0.19
    return f'pelvis {pel[2]:.2f} m  head {head:.2f} m (lowest {low:.2f})  moved {np.hypot(pel[0], pel[1]):.2f} m  {us:.0f} us/step'


for name, kw in [('standing, full strength', {}), ('standing, knees bent', dict(knee=0.35)), ('lifted 0.5 m', dict(lift=0.5)),
                 ('pushed 150 N, 0.1 s', dict(push=150)), ('pushed 400 N, 0.1 s', dict(push=400)),
                 ('strength 0.6', dict(strength=0.6)), ('strength 0.4', dict(strength=0.4)), ('strength 0.25', dict(strength=0.25)), ('strength 0.1', dict(strength=0.1)),
                 ('crouched, strength 1', dict(knee=1.2)), ('crouched, strength 0.5', dict(knee=1.2, strength=0.5)), ('crouched, strength 0.3', dict(knee=1.2, strength=0.3)), ('crouched, strength 0.15', dict(knee=1.2, strength=0.15))]:
    print(f'{name:28s}', run(**kw), flush=True)

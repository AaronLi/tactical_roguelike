"""The MuJoCo body's observation: the GPU gym (bodygym/mjgpu.py) against the game's (js/mjpolicy.js), on the same states.
A suspect is run in Node on the WebAssembly build (gym/test/mjparity_dump.js); its states go into a GPU batch, and the
two observations must agree, number by number.
    python test/mjparity.py [unarmed]
"""
import json
import os
import subprocess
import sys

import numpy as np
import torch

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..'))
from bodygym.mjgpu import MjGpuEnv, LIMBS  # noqa: E402
import mujoco_warp as mjw  # noqa: E402

UNARMED = 'unarmed' in sys.argv
dump = json.loads(subprocess.run(['node', os.path.join(HERE, 'mjparity_dump.js')] + (['unarmed'] if UNARMED else []), capture_output=True, text=True, check=True, cwd=os.path.join(HERE, '..', '..')).stdout)
S = dump['states']
n = len(S)
cls = 'unarmed' if UNARMED else 'rifle'
env = MjGpuEnv(per_class=n, classes=(cls,), graphs=False, guns=None if UNARMED else {cls: dump['gun']})
b = env.batches[0]
dv = env.dev
T = lambda x: torch.tensor(np.array(x, dtype=np.float32), device=dv)
b.qpos[:] = T([s['qpos'] for s in S]); b.qvel[:] = T([s['qvel'] for s in S])
# the model as follow() (js/mjsuspect.ts) had it at each state: per world (MuJoCo Warp's model fields take a world axis)
import warp as wp  # noqa: E402
def per_world(field, rows, ids):
    a = np.repeat(getattr(b.m, field).numpy(), n, axis=0)
    for i, r in enumerate(rows):
        for j, v in zip(ids, r):
            if v is not None: a[i, j] = v
    setattr(b.m, field, wp.array(a, dtype=getattr(b.m, field).dtype, device=getattr(b.m, field).device))
M = [s['model'] for s in S]
per_world('body_pos', [[m['uarmL'], m['uarmR'], m.get('gunPos')] for m in M], [b.id['uarmL'], b.id['uarmR'], b.id.get('gun', 0)])
if not UNARMED: per_world('body_quat', [[m['gunQuat']] for m in M], [b.id['gun']])
if M[0].get('palmL'):
    import mujoco  # noqa: E402
    per_world('site_pos', [[m['palmL']] for m in M], [mujoco.mj_name2id(b.mjm, mujoco.mjtObj.mjOBJ_SITE, 'palmL')])
mjw.forward(b.m, b.d)
b.target = T([s['target'] for s in S]).reshape(n, env.NJ, 4)
b.limbs[:] = T([s['limbs'] for s in S]); b.kg[:] = T([s['kg'] for s in S]); b.recoil[:] = T([s['recoil'] for s in S])
b.vest[:] = T([s['vest'] for s in S]); b.helmet[:] = T([s['helmet'] for s in S]); b.assist[:] = T([s['assist'] for s in S])
b.shotT[:] = T([s['shotT'] for s in S]); b.act = T([s['act'] for s in S])
F = b.meta['frame']; L = b.lay
f = torch.zeros(n, F, device=dv)
f[:, L['hips'][0]:L['hips'][1]] = T([s['hips'] for s in S]); f[:, L['cmd'][0]:L['cmd'][1]] = T([s['cmd'] for s in S])
f[:, L['phase'][0]:L['phase'][1]] = T([s['phase'] for s in S])
fp = f.clone()
# the history as the JS had it before observing (empty: filled with the present, on both sides)
for i, s in enumerate(S):
    if s['hist']: b.hist[i] = T(s['hist']); b.fresh[i] = False
    else: b.fresh[i] = True
now, then = T([s['trail']['now'] for s in S]), T([s['trail']['then'] for s in S])
f[:, L['root'][0]:L['root'][1]] = now[:, 0:3]; fp[:, L['root'][0]:L['root'][1]] = then[:, 0:3]
fp[:, L['hips'][0]:L['hips'][0] + 3] = f[:, L['hips'][0]:L['hips'][0] + 3] - (now[:, 3:6] - then[:, 3:6])
info = dict(str=T([s['str'] for s in S]), yaw=T([s['yaw'] for s in S]), aim=T([s['aim'] for s in S]), has=T([s['has'] for s in S]) > 0.5,
            gaw=T([s['gunAimW'] for s in S]), brace=T([s['braceW'] for s in S]), f0=f, fp=fp, two=T([s['two'] for s in S]) > 0.5, impact=torch.zeros(n, device=dv))
obs, _ = env._observe(b, info)
js = T([s['obs'] for s in S])
d = (obs - js).abs()
names = (['pelvis y'] + ['up'] * 3 + ['vel'] * 3 + ['spin'] * 3 + ['joint q'] * 40 + ['joint v'] * 33 + ['joint err'] * 33 + ['hips at'] * 3 + ['hips turn'] * 3
         + ['ends'] * 15 + ['feet down'] * 2 + ['gun'] * 10 + ['person'] * 20 + ['cmd'] * 3 + ['act'] * env.ACT + ['host motion'] * 6 + ['phase'] * 2 + ['history'] * (3 * env.SNAP))
worst = d.max(0).values
bad = [(i, names[i] if i < len(names) else '?', float(worst[i])) for i in range(env.OBS) if worst[i] > 1e-3]
print(f'{n} states, {env.OBS} numbers each: max |GPU - JS| = {float(d.max()):.2e}')
for i, nm, w in bad[:20]: print(f'  [{i}] {nm}: {w:.3e}')
sys.exit(1 if bad else 0)

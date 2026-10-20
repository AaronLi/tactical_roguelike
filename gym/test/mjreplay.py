"""Replay one real-build episode (gym/test/mjreplay_dump.js) in the GPU gym: the same start, the same person, the same
animation frame by frame, the same actions (open loop), and compare where the body goes. If the GPU body stays up
where the real one falls, the two simulations of the same thing disagree.
    python test/mjreplay.py <mjpolicy.json> [seed]"""
import json, os, subprocess, sys
import numpy as np, torch
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, '..'))
from bodygym.mjgpu import MjGpuEnv
import mujoco_warp as mjw, warp as wp
w = os.path.abspath(sys.argv[1]); seed = sys.argv[2] if len(sys.argv) > 2 else '5'
R = json.loads(subprocess.run(['node', os.path.join(HERE, 'mjreplay_dump.js'), w, seed, os.environ.get('STEPS', '150')], capture_output=True, text=True, check=True, cwd=os.path.join(HERE, '..', '..')).stdout)
env = MjGpuEnv(per_class=1, classes=('rifle',), graphs=False, guns={'rifle': R['gun']}, cfg=dict(assist=0.0, follow=0.0, hits=0.0, shoves=0.0, chunk=4, limb_p=0, gear_p=0, off=(lambda m: m.get('off') or ({'thigh': m['legOff'], 'shin': m['legOff']} if m.get('legOff') else None))(json.load(open(w)).get('meta') or {})))
env._friction = lambda: None
b = env.batches[0]; dv = env.dev
gf = wp.to_torch(b.m.geom_friction); gf[0, :, 0] = torch.tensor(b.mjm.geom_friction[:, 0], device=dv)  # (the model's own: the game's)
env.reset()
T = lambda x: torch.tensor(np.array(x, dtype=np.float32), device=dv)
frames = T(R['frames'])[None]; b.clips = frames; b.meta['steps'] = frames.shape[1]
b.clip[:] = 0; b.t[:] = 0
L = R['load']; b.limbs[:] = 1; b.vest[:] = L['vest']; b.helmet[:] = L['helmet']; b.kg[:] = L['gun']; b.gun_kg0 = float(R['gun']['kg']); b.recoil[:] = R['wpn']['recoil']
b.assist[:] = 0; b.mstr[:] = 1; b.cool[:] = 1e9; b.fresh[:] = True
b.qpos[:] = T(R['qpos0'])[None]; b.qvel[:] = T(R['qvel0'])[None]; mjw.forward(b.m, b.d)
acts = T(R['acts']); real = np.array(R['pelvis'])
gpu = []; gobs = [o0 := env._observe(push=False)[0].cpu().numpy()] if False else []
for s in range(len(acts)):
    o, r, d, ep = env.step(acts[s:s + 1])
    p = b.xpos[0, b.id['pelvis']].cpu().numpy(); hy = float(b.xpos[0, b.id['neck'], 1])
    gpu.append([*p, hy]); gobs.append(o[0].cpu().numpy())
    if bool(d[0]): break
gpu = np.array(gpu)
n = min(len(gpu), len(real))
print(f"real build: {len(real)} steps{' (fell at ' + str(R.get('ended')) + ')' if R.get('ended') is not None else ''}; GPU replay: {len(gpu)} steps")
for s in list(range(0, n, 10)) + [n - 1]:
    print(f"  step {s:3d}: real pelvis {real[s, :3].round(2)} neck y {real[s, 3]:.2f} | GPU pelvis {gpu[s, :3].round(2)} neck y {gpu[s, 3]:.2f} | apart {np.linalg.norm(real[s, :3] - gpu[s, :3]):.3f} m")

# what the controller saw: per step, the biggest differences between the real build's observation and the GPU's
jo = np.array(R['obs']); go = np.array(gobs); m = min(len(jo), len(go))
for s in []:
    if s >= m: break
    dlt = np.abs(jo[s] - go[s]); top = np.argsort(-dlt)[:8]
    print(f"  obs step {s}: max diff {dlt.max():.4f}; worst " + ', '.join(f"{i}:{jo[s, i]:.3f}/{go[s, i]:.3f}" for i in top))

# closed loop: the same start and animation, the controller deciding from the GPU gym's own observation
import base64
J = json.load(open(w)); dec = lambda s: np.frombuffer(base64.b64decode(s), np.float32)
mu, sd, cl = dec(J['obs']['mean']), dec(J['obs']['std']), J['obs']['clip']
LY = [(dec(l['W']).reshape(l['out'], l['in']), dec(l['b']), l['act']) for l in J['layers']]
def act(o):
    x = np.clip((o - mu) / sd, -cl, cl)
    for W, bb, a in LY: x = W @ x + bb; x = np.tanh(x) if a == 'tanh' else x
    return np.clip(x, -1, 1)
env.reset(); b.clips = frames; b.meta['steps'] = frames.shape[1]; b.clip[:] = 0; b.t[:] = 0
b.limbs[:] = 1; b.vest[:] = L['vest']; b.helmet[:] = L['helmet']; b.kg[:] = L['gun']; b.recoil[:] = R['wpn']['recoil']
b.assist[:] = 0; b.mstr[:] = 1; b.cool[:] = 1e9; b.fresh[:] = True
b.qpos[:] = T(R['qpos0'])[None]; b.qvel[:] = T(R['qvel0'])[None]; mjw.forward(b.m, b.d)
o = T(R['obs0'])[None]; cl_tr = []
for s in range(len(frames[0]) - 2):
    o, r, d, ep = env.step(T(act(o[0].cpu().numpy()))[None])
    cl_tr.append(b.xpos[0, b.id['pelvis']].cpu().numpy().tolist())
    if bool(d[0]): break
print(f"closed loop on the GPU, same start and animation: {len(cl_tr)} steps{' (ended)' if bool(d[0]) else ' (still up)'}; pelvis y at 10/20/end: " + ', '.join(f"{cl_tr[i][1]:.2f}" for i in [10, 20, len(cl_tr) - 2] if i < len(cl_tr)))

# and from the GPU gym's own start (the body on the animated pose, still) with the same animation
env.reset(); b.clips = frames; b.meta['steps'] = frames.shape[1]
env._sample(b, torch.arange(1, device=dv))
b.limbs[:] = 1; b.vest[:] = L['vest']; b.helmet[:] = L['helmet']; b.kg[:] = L['gun']; b.recoil[:] = R['wpn']['recoil']
b.assist[:] = 0; b.mstr[:] = 1; b.cool[:] = 1e9; mjw.forward(b.m, b.d)
o = env._observe(b, env._peek(b), push=False)[0]; tr2 = []
for s in range(len(frames[0]) - 2):
    o, r, d, ep = env.step(T(act(o[0].cpu().numpy()))[None])
    tr2.append(b.xpos[0, b.id['pelvis'], 1].item())
    if bool(d[0]): break
print(f"closed loop on the GPU from its own start: {len(tr2)} steps{' (ended)' if bool(d[0]) else ' (still up)'}; pelvis y min {min(tr2):.2f}")

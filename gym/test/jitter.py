"""How much does a controller jitter when held still (no shoves, no noise)? Per kind of joint: how far its command changes
step to step, in degrees. Under 1 is smooth; the chattering controller of a runaway-noise run was 50-100.
    python test/jitter.py <mjpolicy.json> [...]"""
import sys, os, json, base64, numpy as np, torch
sys.path.insert(0, os.getcwd())
from bodygym.mjgpu import MjGpuEnv
def load(f):
    J = json.load(open(f)); dec = lambda s: torch.tensor(np.frombuffer(base64.b64decode(s), np.float32).copy(), device='cuda')
    return J, dec(J['obs']['mean']), dec(J['obs']['std']), J['obs']['clip'], [(dec(l['W']).reshape(l['out'], l['in']), dec(l['b']), l['act']) for l in J['layers']]
def run(m, o):
    J, mu, sd, cl, LY = m
    x = ((o - mu) / sd).clamp(-cl, cl)
    for W, bb, a in LY: x = x @ W.T + bb; x = torch.tanh(x) if a == 'tanh' else x
    return x.clamp(-1, 1)
for f in sys.argv[1:]:
    m = load(f); meta = m[0]['meta']
    off = meta.get('off') or ({'thigh': meta['legOff'], 'shin': meta['legOff']} if meta.get('legOff') else {})
    env = MjGpuEnv(per_class=2048, classes=('unarmed',), graphs=False, cfg=dict(off=off, assist=0, follow=0, hits=0, shoves=0, clips='static', poses=['stand'], limb_p=0, gear_p=0, tiers=[1, 0, 0, 0]))
    b = env.batches[0]; o = env.reset(); prev = None
    kinds = {}
    for j in env.J: kinds.setdefault(j['bone'].rstrip('LR'), []).extend(range(j['aa'], j['aa'] + j['nv']))
    dA = {k: [] for k in kinds}; V = {k: [] for k in kinds}; up = []
    with torch.no_grad():
        for s in range(90):
            a = run(m, o)
            if prev is not None and s > 10:
                for k, sl in kinds.items(): dA[k].append(((a[:, sl] - prev[:, sl]) * env.OFFV[sl]).abs().mean().item())
                up.append(b.xpos[:, b.id['pelvis'], 1].mean().item())
            prev = a.clone()
            o, r, d, ep = env.step(a)
    print(f"{os.path.basename(f)} ({meta['run']} u{meta['update']}): command change per step, degrees: " + ', '.join(f"{k} {np.degrees(np.mean(v)):.1f}" for k, v in dA.items()))

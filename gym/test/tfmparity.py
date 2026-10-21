"""The Transformer actor exported to JSON and run in js/bodypolicy.js must say what bodygym/tfm.py says.

    .venv/Scripts/python -m test.tfmparity   (from gym/)
"""
import base64, json, os, subprocess, sys, tempfile

import numpy as np
import torch

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
from bodygym.tfm import TfmActor

torch.manual_seed(3)
SNAP, HIST, HEAD, ACT, n = 83, 10, 217, 37, 6
OBS = HEAD + HIST * SNAP
dims = [int(v) for v in os.environ.get('TFM', '64,3,4,96').split(',')]
net = TfmActor(OBS, ACT, SNAP, HIST, *dims)
with torch.no_grad():
    for p in net.parameters(): p.add_(torch.randn_like(p) * 0.1)  # (an untrained net's output layer is near zero: make everything count)
mean, std = np.random.randn(OBS).astype(np.float32), np.random.rand(OBS).astype(np.float32) + 0.5
raw = np.random.randn(n, OBS).astype(np.float32) * 2
x = torch.as_tensor(np.clip((raw - mean) / std, -10, 10))
with torch.no_grad(): want = net(x).clamp(-1, 1).numpy()
enc = lambda a: base64.b64encode(np.ascontiguousarray(a, np.float32).tobytes()).decode()
js = {'obs': {'mean': enc(mean), 'std': enc(std), 'clip': 10}, 'tfm': net.export(), 'meta': {}}
f = os.path.join(tempfile.mkdtemp(), 'tfm.json')
json.dump({'json': js, 'obs': raw.flatten().tolist(), 'want': want.flatten().tolist(), 'n': n, 'act': ACT}, open(f, 'w'))
sys.exit(subprocess.run(['node', os.path.join(os.path.dirname(__file__), 'tfmparity.js'), f]).returncode)

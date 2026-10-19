"""Check an exported bodypolicy.json against the PyTorch policy it came from: the same observations through the
game's own JS network (js/bodypolicy.js forward, in Node) and through torch must give the same actions.

    python -m bodygym.check_export runs/base
"""
import json
import os
import subprocess
import sys

import numpy as np
import torch

from .ppo import Agent, RunningNorm
from .vec import NodeVecEnv

HERE = os.path.dirname(os.path.abspath(__file__))


def main(run):
    s = torch.load(os.path.join(run, 'latest.pt'), map_location='cpu', weights_only=False)
    agent = Agent(s['obs'], s['act'], s['hidden']); agent.load_state_dict(s['agent'])
    norm = RunningNorm(s['obs']); norm.load(s['norm'])
    env = NodeVecEnv(1, 8, {'ctl': 'policy'})
    o, _ = env.reset(seed=3)
    for _ in range(20):
        o, *_ = env.step(np.random.uniform(-0.2, 0.2, (8, env.act_dim)).astype(np.float32))
    env.close()
    with torch.no_grad():
        ref = agent.actor(torch.as_tensor(norm(o))).clamp(-1, 1).numpy()
    js = r"""
      const { load } = require(process.argv[1]); load();
      const fs = require('fs'), j = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')), obs = JSON.parse(fs.readFileSync(0, 'utf8'));
      const net = G.BodyPolicy.fromJSON(j);
      console.log(JSON.stringify(obs.map((o) => Array.from(G.BodyPolicy.forward(net, Float32Array.from(o))))));
    """
    loader = os.path.normpath(os.path.join(HERE, '..', 'js', 'load.js'))
    r = subprocess.run(['node', '-e', js, loader, os.path.join(run, 'bodypolicy.json')], input=json.dumps(o.tolist()), capture_output=True, text=True, check=True)
    got = np.array(json.loads(r.stdout))
    d = np.abs(got - ref).max()
    print(f'max |JS - torch| over {o.shape[0]} observations x {ref.shape[1]} actions: {d:.2e}', 'ok' if d < 1e-4 else 'MISMATCH')
    return 0 if d < 1e-4 else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, '..', 'runs', 'base')))

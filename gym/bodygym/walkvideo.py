"""A video of a walker checkpoint (bodygym/walkppo.py): walkers told fixed speeds, rolled out on the GPU with the
policy's mean action, replayed through MuJoCo's own renderer from the side, side by side, captioned.
    python -m bodygym.walkvideo runs/walk2/latest.pt [--speeds 0.4,0.8,1.2] [--seconds 10] [--assist 0.41] [--stage 1] [--out x.mp4]
--assist -1 (the default): the checkpoint's own. A walker that falls starts again (the env resets it).
On terrain (stage 3): --tiles stairs:0,stairs:9,gaps:9 (a panel a kind:level, each told the first of --speeds and
steered across its tile as in training).
--pushes chest:left:1,pelvis:back:1.5 (a panel each): that shove (whole-body m/s, over 0.1 s) at 2 s, then every 3 s."""
import argparse
import math
import os
import subprocess

import mujoco
import numpy as np
import torch

from .walkgpu import WalkGpuEnv, DT
from .terrain import KINDS
from .walkppo import Agent
from .ppo_mj import TorchNorm

DIRS = {'forward': (0, 0, -1), 'back': (0, 0, 1), 'left': (-1, 0, 0), 'right': (1, 0, 0)}  # (as bodygym/walkpush.py's)
BODIES = ['pelvis', 'chest']

ap = argparse.ArgumentParser()
ap.add_argument('ckpt')
ap.add_argument('--speeds', default='0.4,0.8,1.2')
ap.add_argument('--seconds', type=float, default=10)
ap.add_argument('--assist', type=float, default=-1)
ap.add_argument('--stage', type=int, default=-1)
ap.add_argument('--out', default=None)
ap.add_argument('--tiles', default='')
ap.add_argument('--depths', default='', help='a crouch depth a panel (0-1), held')
ap.add_argument('--cmds', default='', help='fwd:side:turn a panel (m/s, m/s + right, rad/s), held; in place of --speeds')
ap.add_argument('--pushes', default='', help='body:direction:m/s a panel (forward, back, left, right), every 3 s from 2 s')
ap.add_argument('--w', type=int, default=480)
ap.add_argument('--h', type=int, default=400)
a = ap.parse_args()

s = torch.load(a.ckpt, map_location='cuda', weights_only=False)
stage = s['stage'] if a.stage < 0 else a.stage
assist = s['assist'] if a.assist < 0 else a.assist
cmds = [[float(x) for x in c.split(':')] for c in a.cmds.split(',')] if a.cmds else []
speeds = [c[0] for c in cmds] if cmds else [float(x) for x in a.speeds.split(',')]
tiles = [(KINDS.index(t.split(':')[0]), int(t.split(':')[1])) for t in a.tiles.split(',')] if a.tiles else []
if tiles: stage = 3; speeds = [speeds[0]] * len(tiles)
depths = [float(x) for x in a.depths.split(',')] if a.depths else []
pushes = [p.split(':') for p in a.pushes.split(',')] if a.pushes else []
K = max(len(speeds), len(depths), len(pushes))
if len(speeds) < K: speeds = speeds + [speeds[-1]] * (K - len(speeds))
env = WalkGpuEnv(n=K, graphs=False, stage=stage)
env.set_stage(stage, assist)
if tiles:
    env.hold = True
    env.kind[:] = torch.tensor([k for k, _ in tiles], device='cuda'); env.level[:] = torch.tensor([l for _, l in tiles], device='cuda')
agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); agent.load_state_dict(s['agent'])
norm = TorchNorm(s['obs'], 'cuda'); norm.load(s['norm'])
obs = env.reset()
# (facing -z, the camera's right; told a fixed speed, no turning)
env.qpos[:, 3:7] = torch.tensor([1.0, 0, 0, 0], device='cuda')
if not tiles: env.qpos[:, 0] = 0; env.qpos[:, 2] = 0
CM = torch.tensor(cmds if cmds else [[v, 0.0, 0.0] for v in speeds], device='cuda')
def hold():
    env.cmd[:] = CM; env.still[:] = (CM.abs().sum(-1) == 0).float()
    env.freq[:] = 0.75 + 0.2 * torch.hypot(CM[:, 0], CM[:, 1]) + 0.1 * CM[:, 2].abs(); env.tcmd[:] = 10 ** 6
hold()
obs = env._observe(noise=False)
T = int(a.seconds / DT)
qs, falls = [], [0] * K
with torch.no_grad():
    for t in range(T):
        if depths: env.depth[:] = torch.tensor(depths, device='cuda')
        if cmds and not tiles: hold()
        if pushes and t >= 120 and (t - 120) % 180 == 0:
            dv = torch.tensor([[float(m) * x for x in DIRS[dr]] for _, dr, m in pushes], device='cuda')
            env.shove(torch.arange(K, device='cuda'), dv, torch.tensor([BODIES.index(b) for b, _, _ in pushes], device='cuda'), torch.full((K,), 6, device='cuda'))
        obs, rew, done, info = env.step(agent.actor(norm(obs[:, :s["obs"]])))
        if done.any():
            for i in done.nonzero().squeeze(-1).tolist():
                if bool(info['fell'][i]): falls[i] += 1
            env.qpos[done, 3:7] = torch.tensor([1.0, 0, 0, 0], device='cuda'); hold()
            obs = env._observe(noise=False)
        if t % 2 == 0: qs.append(env.qpos.cpu().numpy().copy())

# ---- render: the walker's model with a checkered floor and a camera beside the pelvis, following it
xml = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'mujoco', 'walker.xml')).read()
if tiles: xml = env.T.xml(xml)
xml = xml.replace('<worldbody>', '''<asset><texture name="grid" type="2d" builtin="checker" rgb1=".32 .34 .37" rgb2=".24 .25 .28" width="512" height="512"/>
<material name="grid" texture="grid" texrepeat="60 60" reflectance="0.05"/></asset>
<visual><headlight ambient=".45 .45 .45" diffuse=".6 .6 .6"/></visual>
<worldbody><light pos="0 6 4" dir="0 -1 -0.5" directional="true"/>''', 1)
xml = xml.replace('<geom name="floor"', '<geom name="floor" material="grid"', 1)
xml = xml.replace('<body name="pelvis" pos="0 0.95 0"><freejoint name="root"/>',
                  '<body name="pelvis" pos="0 0.95 0"><freejoint name="root"/><camera name="side" mode="trackcom" pos="3.2 0.15 -0.4" xyaxes="0 0 -1 0 1 0"/>', 1)
m = mujoco.MjModel.from_xml_string(xml); d = mujoco.MjData(m)
r = mujoco.Renderer(m, a.h, a.w)
out = a.out or os.path.join(os.path.dirname(a.ckpt), f'walk_{"alone" if assist == 0 else "assist"}.mp4')
W = a.w * K
# (the captions: ffmpeg's drawtext, a tile each)
FONT = 'C\:/Windows/Fonts/arial.ttf' if os.name == 'nt' else '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'
help_ = f'assist {assist:.2f}' if assist > 0 else 'no help'
sub = [f'{KINDS[k]} level {l}' for k, l in tiles] if tiles else [help_] * K
if pushes: sub = [f'pushed {dr} {m} m/s at the {b}' for b, dr, m in pushes]
if depths: sub = [f'{x}, crouch {d:.1f}' for x, d in zip(sub, depths)]
told = [f'told fwd {c[0]:g} side {c[1]:g} turn {c[2]:g}' for c in cmds] if cmds else [f'told {v:.1f} m/s' for v in speeds]
vf = ','.join(f"drawtext=fontfile='{FONT}':text='{told[i]}':x={i * a.w + 10}:y=8:fontsize=20:fontcolor=white,"
              f"drawtext=fontfile='{FONT}':text='{sub[i]}':x={i * a.w + 10}:y=34:fontsize=15:fontcolor=0xd0d0c8" for i, v in enumerate(speeds))
ff = subprocess.Popen(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{W}x{a.h}', '-r', '30', '-i', '-',
                       '-vf', vf, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', out], stdin=subprocess.PIPE)
for f, q in enumerate(qs):
    row = []
    for i in range(K):
        d.qpos[:] = q[i]; mujoco.mj_forward(m, d)
        r.update_scene(d, camera='side'); row.append(r.render().copy())
    ff.stdin.write(np.concatenate(row, 1).tobytes())
ff.stdin.close(); ff.wait()
print(f'{out}: {len(qs)} frames; falls {falls}')

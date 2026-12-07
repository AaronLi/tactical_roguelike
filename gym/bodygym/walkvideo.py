"""A video of a walker checkpoint (bodygym/walkppo.py): walkers told fixed speeds, rolled out on the GPU with the
policy's mean action, replayed through MuJoCo's own renderer from the side, side by side, captioned.
    python -m bodygym.walkvideo runs/walk2/latest.pt [--speeds 0.4,0.8,1.2] [--seconds 10] [--assist 0.41] [--stage 1] [--out x.mp4]
--assist -1 (the default): the checkpoint's own. A walker that falls starts again (the env resets it).
On terrain (stage 3): --tiles stairs:0,stairs:9,gaps:9 (a panel a kind:level, each told the first of --speeds and
steered across its tile as in training).
--pushes chest:left:1,pelvis:back:1.5 (a panel each): that shove (whole-body m/s, over 0.1 s) at 2 s, then every 3 s.
--arms rifle:30:10,pistol:-40:0,none (a panel each; rifle:30:10:5.8 a shot's impulse too, N s): the weapon held and the aim (yaw, pitch degrees off the way it faces at
the start, + right, up; fixed in the world), drawn as a red line from the muzzle; the gun not held is hidden.
A shooting checkpoint is asked for a shot from 1 s to 4 s of every 5 (within 3 degrees): the line red while asked, grey
while not, and a flash at the muzzle for each shot."""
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
from .mjgpu import qrot, qconj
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
ap.add_argument('--face', type=int, default=0, help='1: with --arms, each panel is told to turn (its turn command, up to 1.5 rad/s) until it faces its aim; the aim it is given is kept within 70 degrees of its facing, the line drawn is the target')
ap.add_argument('--then', type=int, default=0, help='1, with --face: each panel turns to its target with no shot asked for, crouches fully once it faces it (within 10 degrees), and is asked to shoot 1.5 s after that, to the end')
ap.add_argument('--face-rate', type=float, default=1.5, help='--face: the most turn told, rad/s (training tells up to 1.5)')
ap.add_argument('--stock', type=int, default=0, help="1: the rifle's butt bears on the chest (WalkGpuEnv stock, a trial)")
ap.add_argument('--arms', default='', help='rifle|pistol|none:yaw:pitch a panel')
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
arms = [(x.split(':') + ['0', '0'])[:3] + x.split(':')[3:4] + [''] * (len(x.split(':')) < 4) for x in a.arms.split(',')] if a.arms else []
K = max(len(speeds), len(depths), len(pushes), len(arms))
if len(speeds) < K: speeds = speeds + [speeds[-1]] * (K - len(speeds))
env = WalkGpuEnv(n=K, graphs=False, stage=stage, terrain=bool(tiles), stock=bool(a.stock))  # (flat panels on the flat: a terrain env puts each on a tile, off the drawn floor)
env.set_stage(stage, assist)
env.like(s['stage'])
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
TGT = torch.zeros(K, 3, device='cuda'); FACED = torch.full((K,), -1.0, device='cuda'); T_NOW = [0]
def face():
    """The turn command that brings the heading round to the aim (as the game would turn a suspect to its target)."""
    _, yq = env._heading()
    v = qrot(qconj(yq), TGT); ya = torch.atan2(v[:, 0], -v[:, 2]); err = -ya
    # (the aim the policy is given: the target, no further than 70 degrees off the way it faces: training never asks
    # for more than 80, and the env draws a new aim past that)
    yc = ya.clamp(-1.22, 1.22); pc = torch.asin(v[:, 1].clamp(-1, 1))
    env.aimw[:] = qrot(yq, torch.stack([yc.sin() * pc.cos(), pc.sin(), -yc.cos() * pc.cos()], -1)); env.taim[:] = 10 ** 6
    tr = torch.where(err.abs() < 0.05, torch.zeros_like(err), (2.0 * a.face_rate / 1.5 * err).clamp(-a.face_rate, a.face_rate)) * env.armed.float()
    FACED[:] = torch.where((FACED < 0) & (err.abs() < 0.17), torch.full_like(FACED, float(T_NOW[0]) * DT), FACED)
    env.cmd[:, 2] = CM[:, 2] + tr; env.still[:] = (env.cmd.abs().sum(-1) == 0).float()
    env.freq[:] = 0.75 + 0.2 * torch.hypot(CM[:, 0], CM[:, 1]) + 0.1 * env.cmd[:, 2].abs()
def arm(idx):
    """Each panel's weapon and aim (the aim set off the way it faces now)."""
    if not arms: return
    for i in idx:
        w, ya, pa = arms[i][0], float(arms[i][1]) * math.pi / 180, float(arms[i][2]) * math.pi / 180
        env.arm([i], w, recoil=float(arms[i][3]) / env.kick if arms[i][3] else None)  # (a 4th number: a shot's impulse, N s)
        _, yq = env._heading()
        env.aimw[i] = qrot(yq[i:i + 1], torch.tensor([[math.sin(ya) * math.cos(pa), math.sin(pa), -math.cos(ya) * math.cos(pa)]], device='cuda'))[0]
        TGT[i] = env.aimw[i]
    env.taim[:] = 10 ** 6
hold(); arm(range(K))
if a.face and arms: face()
obs = env._observe(noise=False)
T = int(a.seconds / DT)
qs, aws, falls, wants, fires = [], [], [0] * K, [], []
shoot = bool(arms) and bool(env.st.get('shoot'))
fired = torch.zeros(K, dtype=torch.bool, device='cuda')
with torch.no_grad():
    for t in range(T):
        if depths: env.depth[:] = torch.tensor(depths, device='cuda')
        T_NOW[0] = t
        if cmds and not tiles: hold()
        if a.face and arms: face()
        if pushes and t >= 120 and (t - 120) % 180 == 0:
            dv = torch.tensor([[float(m) * x for x in DIRS[dr]] for _, dr, m in pushes], device='cuda')
            env.shove(torch.arange(K, device='cuda'), dv, torch.tensor([BODIES.index(b) for b, _, _ in pushes], device='cuda'), torch.full((K,), 6, device='cuda'))
        if shoot:  # (a shot asked for from 1 s to 4 s of every 5, within 3 degrees)
            env.want[:] = env.armed & (60 <= t % 300 < 240); env.tol[:] = 0.05; env.twant[:] = 10 ** 6
        if a.then and a.face:
            since = torch.where(FACED >= 0, t * DT - FACED, torch.full_like(FACED, -1.0))
            env.depth[:] = (since >= 0).float(); env.want[:] = env.armed & (since >= 1.5)
        obs, rew, done, info = env.step(agent.actor(norm(obs[:, :s["obs"]])))
        if shoot: fired |= info['fire']
        if done.any():
            for i in done.nonzero().squeeze(-1).tolist():
                if bool(info['fell'][i]): falls[i] += 1
            env.qpos[done, 3:7] = torch.tensor([1.0, 0, 0, 0], device='cuda'); hold(); arm(done.nonzero().squeeze(-1).tolist())
            obs = env._observe(noise=False)
        env.taim[:] = 10 ** 6
        if a.face and arms: face(); obs = env._observe(noise=False)  # (the aim as fed from here on)
        if t % 2 == 1 or not shoot: wants.append(env.want.cpu().numpy().copy()); fires.append(fired.cpu().numpy().copy()); fired.zero_()
        if t % 2 == 0: qs.append(env.qpos.cpu().numpy().copy()); aws.append((TGT if a.face and arms else env.aimw).cpu().numpy().copy())

# ---- render: the walker's model with a checkered floor and a camera beside the pelvis, following it
xml = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'mujoco', 'walker.xml')).read()
if tiles: xml = env.T.xml(xml)
xml = xml.replace('<worldbody>', '''<asset><texture name="grid" type="2d" builtin="checker" rgb1=".32 .34 .37" rgb2=".24 .25 .28" width="512" height="512"/>
<material name="grid" texture="grid" texrepeat="60 60" reflectance="0"/></asset>
<visual><headlight ambient=".45 .45 .45" diffuse=".6 .6 .6"/></visual>
<worldbody><light pos="0 6 4" dir="0 -1 -0.5" directional="true" castshadow="false"/>''', 1)
xml = xml.replace('<geom name="floor"', '<geom name="floor" material="grid"', 1)
xml = xml.replace('<body name="pelvis" pos="0 0.95 0"><freejoint name="root"/>',
                  '<body name="pelvis" pos="0 0.95 0"><freejoint name="root"/><camera name="side" mode="trackcom" pos="3.2 0.15 -0.4" xyaxes="0 0 -1 0 1 0"/>', 1)
m = mujoco.MjModel.from_xml_string(xml); ds = [mujoco.MjData(m) for _ in range(K)]
rs = [mujoco.Renderer(m, a.h, a.w) for _ in range(K)]  # (one each: a shared one smeared black wedges across panels)
sub_of = lambda b: [g for g in range(m.ngeom) if m.geom_bodyid[g] == m.body(b).id]
gun_g, pist_g = sub_of('gun'), sub_of('pistol')
out = a.out or os.path.join(os.path.dirname(a.ckpt), f'walk_{"alone" if assist == 0 else "assist"}.mp4')
W = a.w * K
# (the captions: ffmpeg's drawtext, a tile each)
FONT = 'C\:/Windows/Fonts/arial.ttf' if os.name == 'nt' else '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'
help_ = f'assist {assist:.2f}' if assist > 0 else 'no help'
sub = [f'{KINDS[k]} level {l}' for k, l in tiles] if tiles else [help_] * K
if pushes: sub = [f'pushed {dr} {m} m/s at the {b}' for b, dr, m in pushes]
if depths: sub = [f'{x}, crouch {d:.1f}' for x, d in zip(sub, depths)]
if arms: sub = [f'{w} aim {y} {p}' + (f', {k} N s a shot' if k else '') if w != 'none' else 'unarmed' for w, y, p, k in arms]
told = [f'told fwd {c[0]:g} side {c[1]:g} turn {c[2]:g}' for c in cmds] if cmds else [f'told {v:.1f} m/s' for v in speeds]
vf = ','.join(f"drawtext=fontfile='{FONT}':text='{told[i]}':x={i * a.w + 10}:y=8:fontsize=20:fontcolor=white,"
              f"drawtext=fontfile='{FONT}':text='{sub[i]}':x={i * a.w + 10}:y=34:fontsize=15:fontcolor=0xd0d0c8" for i, v in enumerate(speeds))
ff = subprocess.Popen(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{W}x{a.h}', '-r', '30', '-i', '-',
                       '-vf', vf, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', out], stdin=subprocess.PIPE)
for f, q in enumerate(qs):
    row = []
    for i in range(K):
        d, r = ds[i], rs[i]
        d.qpos[:] = q[i]; mujoco.mj_forward(m, d)
        if arms:
            w = arms[i][0]
            for g, b in ((gun_g, "gun"), (pist_g, "pistol")):
                m.geom_rgba[g] = [0.12, 0.12, 0.14, 1.0 if w == b else 0.0]; m.site_rgba[m.site_bodyid == m.body(b).id, 3] = 0.0
        r.update_scene(d, camera='side')
        if arms and arms[i][0] != 'none':
            mz = d.site_xpos[m.site('pmuzzle' if arms[i][0] == 'pistol' else 'muzzle').id]
            sc = r.scene; g = sc.geoms[sc.ngeom]; sc.ngeom += 1
            mujoco.mjv_initGeom(g, mujoco.mjtGeom.mjGEOM_CAPSULE, np.zeros(3), np.zeros(3), np.eye(3).flatten(), np.array([1, 0.2, 0.2, 1] if not shoot or wants[min(f, len(wants) - 1)][i] else [0.5, 0.5, 0.5, 1], dtype=np.float32)); g.category = mujoco.mjtCatBit.mjCAT_DECOR; g.emission = 0.5
            mujoco.mjv_connector(g, mujoco.mjtGeom.mjGEOM_CAPSULE, 0.006, mz, mz + 1.5 * aws[f][i])
            if shoot and fires[min(f, len(fires) - 1)][i]:  # (a shot: a flash at the muzzle)
                g = sc.geoms[sc.ngeom]; sc.ngeom += 1
                mujoco.mjv_initGeom(g, mujoco.mjtGeom.mjGEOM_SPHERE, np.array([0.045, 0, 0]), mz, np.eye(3).flatten(), np.array([1, 0.85, 0.3, 1], dtype=np.float32)); g.category = mujoco.mjtCatBit.mjCAT_DECOR; g.emission = 1.0
        row.append(r.render().copy())
    ff.stdin.write(np.concatenate(row, 1).tobytes())
ff.stdin.close(); ff.wait()
print(f'{out}: {len(qs)} frames; falls {falls}')
if a.face and arms: print(f'told to turn up to {a.face_rate} rad/s; seconds until within 10 degrees of facing the target:', [round(float(x), 2) for x in FACED])

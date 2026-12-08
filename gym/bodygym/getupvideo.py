"""Getting up, one drop after another, each with what its muscles do (stage 13, bodygym/walkgpu.py). Above: the body
from the side it ends up facing, a vertical line through its centre of mass (yellow; the dot is the centre itself) and a
bar on the floor between its feet. Below: every motor's torque over the drop, as a share of the most it can give at
full strength, in four graphs (trunk, arms, left leg, right leg), a line moving along them with the picture; the limp
stretch at the start is shaded and the moment it first stands marked.
    python -m bodygym.getupvideo runs/getup7/latest.pt [--drops back:1,front:1,side:1,back:0.7] [--out getup.mp4]   (from gym/)
--drops: how each lay as it came to rest (back, front, side, any) and every joint's strength (1 whole); back:0.3:legL, that part's only (legs, legL, legR, armL, armR, arms, trunk)."""
import argparse
import math
import os
import re
import subprocess

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
import mujoco
import numpy as np
import torch

from .walkgpu import WalkGpuEnv, DT, GETUP_LEN
from .walkppo import Agent
from .mjgpu import qrot, qconj, qmul, rotvec
from .ppo_mj import TorchNorm

ap = argparse.ArgumentParser()
ap.add_argument('ckpt')
ap.add_argument('--stage', type=int, default=-1, help="the stage's body, in place of the checkpoint's (15: the back's, neck's and shoulders' stops)")
ap.add_argument('--tired', type=float, default=0.0, help='the tiredness told (0-1; a model of stage 17 on)')
ap.add_argument('--drops', default='back:1,front:1,side:1,back:0.7')
ap.add_argument('--seed', type=int, default=3)
ap.add_argument('--out', default=None)
ap.add_argument('--w', type=int, default=1100)
ap.add_argument('--hv', type=int, default=460, help="the picture's height")
ap.add_argument('--hg', type=int, default=600, help="the graphs' height")
a = ap.parse_args()
drops = [(d.split(':')[0], ((float(d.split(':')[1]) if ':' in d else 1.0), (d.split(':') + ['', 'all'])[2] or 'all')) for d in a.drops.split(',')]
strengths = sorted(set(k for _, k in drops))

s = torch.load(a.ckpt, map_location='cuda', weights_only=False)
agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); agent.load_state_dict(s['agent'])
norm = TorchNorm(s['obs'], 'cuda'); norm.load(s['norm']); s['stage'] = a.stage if a.stage >= 0 else s['stage']
N = 96 * len(strengths)
env = WalkGpuEnv(n=N, graphs=False, stage=s['stage'], seed=a.seed); env.set_stage(s['stage'], 0.0); env.hold = True; env.plevel[:] = 1.0
Kn = np.array([i % len(strengths) for i in range(N)]); PARTS = {'all': 'every joint', 'legs': 'the legs', 'legL': 'the left leg', 'legR': 'the right leg', 'armL': 'the left arm', 'armR': 'the right arm', 'arms': 'the arms', 'trunk': 'the trunk'}
for c, (k, part) in enumerate(strengths): env.weaken(torch.tensor(np.nonzero(Kn == c)[0], device='cuda'), part, k)
obs = env.reset(); env.tired[:] = a.tired; obs = env._observe(noise=False)
bm = torch.tensor(env.mjm.body_mass, device='cuda', dtype=torch.float32)
Q, COM, TQ, LIMP = [], [], [], []
lay = torch.full((N,), -1, device='cuda'); T = GETUP_LEN - 2
with torch.no_grad():
    for t in range(T):
        Q.append(env.qpos.clone()); LIMP.append(env.settle > 0)
        obs, *_ = env.step(agent.actor(norm(obs[:, :s['obs']])))
        S, qp = env.S, env.qpos; on = (env.settle <= 0).float()[:, None]
        th = (S['kh'] * (S['th'] - qp[:, env.H_qa])).abs().clamp(max=S['fh']) / env.f_h * on    # (of the most at full strength)
        tb = (S['kb'] * rotvec(qmul(qconj(qp[:, env.B_qa]), S['tb'])).norm(dim=-1)).clamp(max=S['fb']) / env.f_b * on
        TQ.append(torch.cat([tb, th], -1)); COM.append((env.xpos * bm[None, :, None]).sum(1) / bm.sum())
        just = (env.settle == 0) & (lay < 0)  # (as it came to rest: the chest's front up, down, or to a side)
        if just.any():
            front = qrot(env.xquat[:, env.bid['chest']], torch.tensor([[0.0, 0, -1]], device='cuda').expand(N, 3))[:, 1]
            lay = torch.where(just, torch.where(front > 0.5, 0, torch.where(front < -0.5, 1, 2)), lay)
Q, COM, TQ, LIMP = (torch.stack(x).cpu().numpy() for x in (Q, COM, TQ, LIMP))
upt = env.upt.cpu().numpy(); lay = lay.cpu().numpy(); dropped = LIMP[:60].all(0)
names = env.jn_b + env.jn_h
LAY = {'back': 0, 'front': 1, 'side': 2}; LAYS = ['on its back', 'face down', 'on its side']
picks, used = [], set()
for kind, k in drops:  # (for each: the first walker that lay so, at that strength; one that stood if any did)
    c = [i for i in range(N) if dropped[i] and strengths[Kn[i]] == k and i not in used and (kind == 'any' or lay[i] == LAY[kind])]
    c = [i for i in c if upt[i] > 0] or c
    if c: picks.append(c[0]); used.add(c[0])
print('standing at the end, by strength:', {k: f'{100 * float(np.mean(upt[dropped & (Kn == c)] > 0)):.0f}%' for c, k in enumerate(strengths)})

# ---- the graphs: a figure a drop, drawn once; a line moved along it frame by frame
GROUPS = [('trunk', ['spine', 'chest', 'neck']),
          ('arms', ['uarmL', 'uarmR', 'farmL_x', 'farmR_x', 'handL_x', 'handR_x', 'handL_z', 'handR_z']),
          ('left leg', [n for n in names if re.match(r'(thigh|shin|foot)L', n)]), ('right leg', [n for n in names if re.match(r'(thigh|shin|foot)R', n)])]
NICE = {'spine': 'lower back', 'chest': 'upper back', 'neck': 'neck', 'uarm': 'shoulder', 'farm_x': 'elbow', 'hand_x': 'wrist bend', 'hand_z': 'wrist side', 'thigh': 'hip (ball)',
        'thigh_x': 'hip forward/back', 'thigh_z': 'hip out/in', 'thigh_y': 'hip twist', 'shin_x': 'knee', 'foot_x': 'ankle', 'foot_z': 'ankle roll'}
COLS = ['#ff6b6b', '#4dabf7', '#ffd43b', '#69db7c', '#da77f2', '#ffa94d', '#38d9a9', '#f783ac']


def nice(n, side):
    mt = re.match(r'([a-z]+)([LR]?)(_[xyz])?$', n); base = mt.group(1) + (mt.group(3) or '')
    return NICE.get(base, n) + (' ' + mt.group(2) if side and mt.group(2) else '')


def graph(i):
    """The drop's figure as an image, and where time 0 and the end fall across it (pixels)."""
    fig, axs = plt.subplots(4, 1, figsize=(a.w / 100, a.hg / 100), dpi=100, sharex=True, facecolor='#101216')
    tt = np.arange(T) * DT; limp_end = float(LIMP[:, i].sum()) * DT
    for ax, (title, js) in zip(axs, GROUPS):
        ax.set_facecolor('#16181d')
        for c, n in enumerate([j for j in js if j in names]):
            y = TQ[:, i, names.index(n)] * 100; y = np.convolve(y, np.ones(5) / 5, mode='same')  # (smoothed over 5 decisions)
            ax.plot(tt, y, color=COLS[c % len(COLS)], lw=1.2, label=nice(n, title == 'arms'), ls='--' if title == 'arms' and re.match(r'[a-z]+R', n) else '-')
        ax.axvspan(0, limp_end, color='#ffffff', alpha=0.07)
        if upt[i] > 0: ax.axvline(upt[i], color='#8ce99a', lw=1, ls=':')
        ax.axhline(100 * strengths[Kn[i]][0], color='#868e96', lw=0.6, ls='--')
        ax.set_ylim(0, 105); ax.set_xlim(0, (min(T, int((upt[i] + 2.5) / DT)) if upt[i] > 0 else T) * DT); ax.set_ylabel(title, color='#ced4da', fontsize=9); ax.tick_params(colors='#adb5bd', labelsize=8)
        for sp in ax.spines.values(): sp.set_color('#495057')
        ax.legend(loc='upper right', fontsize=7, ncol=4, frameon=False, labelcolor='#dee2e6')
    axs[-1].set_xlabel('seconds (shaded: limp, coming to rest; dotted green: first standing; dashed grey: the most its strength allows)', color='#ced4da', fontsize=8)
    how = f'stood after {upt[i] - limp_end:.1f} s' if upt[i] > 0 else 'did not stand'
    fig.suptitle(f'{LAYS[lay[i]]}, {PARTS[strengths[Kn[i]][1]]} at {100 * strengths[Kn[i]][0]:.0f}% strength: {how}.  Each motor\'s torque, % of its most at full strength', color='#f1f3f5', fontsize=10, y=0.995)
    fig.subplots_adjust(left=0.06, right=0.995, top=0.955, bottom=0.07, hspace=0.12)
    fig.canvas.draw(); img = np.asarray(fig.canvas.buffer_rgba())[..., :3].copy()
    bb = axs[0].get_window_extent(); plt.close(fig)
    return img, bb.x0, bb.x1


# ---- the picture
xml = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'mujoco', 'walker_hip.xml' if env.hip else 'walker.xml')).read()
xml = xml.replace('<worldbody>', f'''<asset><texture name="grid" type="2d" builtin="checker" rgb1=".32 .34 .37" rgb2=".24 .25 .28" width="512" height="512"/>
<material name="grid" texture="grid" texrepeat="60 60" reflectance="0"/></asset>
<visual><headlight ambient=".45 .45 .45" diffuse=".6 .6 .6"/><global offwidth="{a.w}" offheight="{a.hv}"/></visual>
<worldbody><light pos="0 6 4" dir="0 -1 -0.5" directional="true" castshadow="false"/><camera name="side" fovy="42" pos="0 1 4"/>''', 1)
xml = xml.replace('<geom name="floor"', '<geom name="floor" material="grid"', 1)
m = mujoco.MjModel.from_xml_string(xml); d = mujoco.MjData(m)
for b in ('gun', 'pistol'):
    m.geom_rgba[[g for g in range(m.ngeom) if m.geom_bodyid[g] == m.body(b).id], 3] = 0.0
m.site_rgba[:, 3] = 0.0
m.geom_rgba[[g for g in range(m.ngeom) if m.geom_bodyid[g] > 0 and m.geom_rgba[g, 3] > 0], 3] = 0.7  # (the body a little see-through: the centre of mass is inside it)
r = mujoco.Renderer(m, a.hv, a.w)
out = a.out or os.path.join(os.path.dirname(a.ckpt), 'getup.mp4')
ff = subprocess.Popen(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{a.w}x{a.hv + a.hg}', '-r', '30', '-i', '-',
                       '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', out], stdin=subprocess.PIPE)


def geom(sc, kind, size, pos, rgba, mat=np.eye(3)):
    g = sc.geoms[sc.ngeom]; sc.ngeom += 1
    mujoco.mjv_initGeom(g, kind, np.array(size, float), np.array(pos, float), np.asarray(mat, float).flatten(), np.array(rgba, dtype=np.float32))
    g.category = mujoco.mjtCatBit.mjCAT_DECOR; g.emission = 0.7
    return g


for i in picks:
    img, x0, x1 = graph(i)
    # (the camera: level with the hips, square to the way it faces at the end, following the centre of mass along the floor)
    d.qpos[:] = Q[-1, i]; mujoco.mj_forward(m, d); f = -d.xmat[m.body('pelvis').id].reshape(3, 3)[:, 2]; yaw = math.degrees(math.atan2(f[2], f[0]))
    rt = np.array([f[0], 0.0, f[2]]); rt = rt / max(np.linalg.norm(rt), 1e-6); side = np.array([-rt[2], 0.0, rt[0]])  # (the way it faces along the floor; its right)
    cid = m.camera('side').id
    look = COM[0, i].copy()
    Te = min(T, int((upt[i] + 2.5) / DT)) if upt[i] > 0 else T  # (to 2.5 s after it first stands)
    for t in range(0, Te, 2):
        if os.environ.get('GV_DEBUG') and t == 156: print('com', COM[t, i], 'pelvis', Q[t, i, :3], 'body mass', float(bm.sum()))
        d.qpos[:] = Q[t, i]; mujoco.mj_forward(m, d)
        c = COM[min(t, T - 1), i]; look = look + 0.15 * (c - look); at = np.array([look[0], 0.85, look[2]]); pos = at + side * 4.2 + np.array([0, 0.25, 0])
        dz = pos - at; dz /= np.linalg.norm(dz); dx = np.cross([0, 1, 0], dz); dx /= np.linalg.norm(dx); dy = np.cross(dz, dx); qc = np.zeros(4)
        mujoco.mju_mat2Quat(qc, np.stack([dx, dy, dz], 1).flatten()); m.cam_pos[cid] = pos; m.cam_quat[cid] = qc
        r.update_scene(d, camera='side'); sc = r.scene
        g = geom(sc, mujoco.mjtGeom.mjGEOM_CAPSULE, [0, 0, 0], [0, 0, 0], [1, 0.85, 0.1, 1])
        mujoco.mjv_connector(g, mujoco.mjtGeom.mjGEOM_CAPSULE, 0.007, np.array([c[0], 0.0, c[2]]), np.array([c[0], 1.9, c[2]]))
        geom(sc, mujoco.mjtGeom.mjGEOM_SPHERE, [0.045, 0, 0], c, [1, 0.85, 0.1, 1])
        fl, fr = d.xpos[m.body('footL').id], d.xpos[m.body('footR').id]; g = geom(sc, mujoco.mjtGeom.mjGEOM_CAPSULE, [0, 0, 0], [0, 0, 0], [0.3, 0.8, 1, 1])
        mujoco.mjv_connector(g, mujoco.mjtGeom.mjGEOM_CAPSULE, 0.012, np.array([fl[0], 0.012, fl[2]]), np.array([fr[0], 0.012, fr[2]]))
        pic = r.render()
        gr = img.copy(); x = int(round(x0 + (x1 - x0) * t / Te)); gr[30:-40, max(0, x - 1):x + 1] = [255, 255, 255]
        ff.stdin.write(np.concatenate([pic, gr], 0).tobytes())
    for _ in range(12): ff.stdin.write(np.concatenate([pic, gr], 0).tobytes())  # (a pause between drops)
ff.stdin.close(); ff.wait()
print(f'{out}: {len(picks)} drops, {len(picks) * (T / 2 + 12) / 30:.0f} s')

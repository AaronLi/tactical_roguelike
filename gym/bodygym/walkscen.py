"""A clip of one walker run by the scenarios' script (walkgpu's _scenario, stage 42 on): --n walkers on flat tiles, all
scripted, the checkpoint's mean action; the armed rifle that never fell and spent the longest reaching on the move is
drawn, followed from behind and to the side: its goal a disc on the floor, the point its hand is asked to a yellow ball,
its cover a wall; what the script has it doing and what it is told, captioned.
    GUN=kv47 python -m bodygym.walkscen runs/student2/latest.pt --stage 44 --out runs/student2_blend.mp4   (from gym/)"""
import argparse, json, math, os, subprocess

import mujoco
import numpy as np
import torch

from .walkgpu import WalkGpuEnv, DT, KICK
from .walkppo import Agent
from .ppo_mj import TorchNorm
from . import gunset

ap = argparse.ArgumentParser()
ap.add_argument('ckpt'); ap.add_argument('--stage', type=int, default=44); ap.add_argument('--n', type=int, default=96); ap.add_argument('--seconds', type=float, default=19.0)
ap.add_argument('--out', default=None); ap.add_argument('--w', type=int, default=960); ap.add_argument('--h', type=int, default=540); ap.add_argument('--seed', type=int, default=3)
ap.add_argument('--blend', type=float, default=-1, help='the share of reaches made on the move (-1: the stage\'s)'); ap.add_argument('--walker', type=int, default=-1, help='this one drawn, not the chosen')
ap.add_argument('--reach-r', type=float, default=0.0, help='m: the palm this near a point counts as on it (0: the checkpoint\'s, 4 cm for a rifle)'); ap.add_argument('--cam', default='2.9,1.3,3.4', help='the camera from the walker, m (they set out toward -z: a negative z is in front; pass it as --cam=-2,1,-2)'); ap.add_argument('--reload', type=int, default=0, help='1: the walker with the most of a reload (well, pouch, well) reached at a run, the clip cut to it')
a = ap.parse_args()
dev = 'cuda'; N = a.n
s = torch.load(a.ckpt, map_location=dev, weights_only=False)
env = WalkGpuEnv(n=N, graphs=False, stage=a.stage, seed=a.seed); env.set_stage(a.stage, 0.0); env.energy_k = 1.0; env.trig_draw = False; env.kick = KICK
G = gunset.fix(env, a.stage); print('gun:', G or 'the stage\'s own')
env.st = dict(env.st, scen=1.0)
if a.blend >= 0: env.st = dict(env.st, blend=a.blend)
for k_, v_ in s.get('levels', {}).items(): setattr(env, k_, v_)
env.jog_level = 1.0; env.tlevel[:] = 1.0; env.kind[:] = 0
if a.reach_r > 0: env.reach_r = env.reach_ra = a.reach_r
agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).to(dev); agent.load_state_dict(s['agent'])
norm = TorchNorm(s['obs'], dev); norm.load(s['norm'])
obs = env.reset(); T = int(a.seconds / DT)
c = lambda x: x.cpu().numpy().copy()
qs, L = [], []; gone = torch.zeros(N, dtype=torch.bool, device=dev); arm0, pis0 = env.armed.clone(), env.pistol.clone()
with torch.no_grad():
    for t in range(T):
        if t % 2 == 0:
            qs.append(c(env.qpos)); mr = env.sc_on & env.sc_mr & (env.sc_ph == 5)
            L.append(dict(ph=c(env.sc_ph), mr=c(mr), seq=c(env.sc_seq), aut=c(env.sc_auto), okn=c(env.sc_nseq), cmd=c(env.cmd), dep=c(env.depth), want=c(env.want), pick=c(env.pick), pp=c(env.pick_p), goal=c(env.sc_goal), ck=c(env.sc_ck),
                          cov=c(env.cov_kind), co=c(env.cov_o), cf=c(env.cov_f), cd=c(env.cov_d), cs=c(env.cov_side), ce=c(env.cov_edge), ct=c(env.cov_top), aim=c(env.aimw), rdy=c(env.ready), cT=c(env.cov_T), clear=c(env.cov_clear), expo=c(env.cov_expo), v=c(env.qvel[:, 0:3]), yaw=c(env._heading()[0]), still=c(env.still), fire=np.zeros(N, bool), hit=np.zeros(N, bool)))
        obs, rew, done, info = env.step(agent.actor(norm(obs)))
        gone |= done; L[-1]['fire'] |= c(info['fire']); L[-1]['hit'] |= c(info['hit'].bool())
ph = np.stack([l['ph'] for l in L]); mrs = np.stack([l['mr'] for l in L])
ok = (arm0 & ~pis0 & ~gone & env.sc_on).cpu().numpy()
ckr = np.stack([(l['ph'] == 1) & (l['ck'] > 0) for l in L]).any(0)
fired = np.stack([l['fire'] & (l['ph'] == 3) for l in L]).sum(0)
score = np.minimum(mrs.sum(0), 150) + np.minimum((ph == 3).sum(0), 120) + 150 * ckr + 10 * np.minimum(fired, 10) - 10 ** 6 * ~ok
CUT = (0, len(L))
if a.reload:  # (the reload's own walkers: told over 1.8 m/s and going over 1.5 for most of it, the furthest in its three points)
    fast = np.stack([(l['cmd'][:, 0] > 1.8) & (np.hypot(l['v'][:, 0], l['v'][:, 2]) > 1.5) for l in L]); rl = np.stack([l['mr'] & ~l['aut'] for l in L]); seq = np.stack([l['seq'] for l in L])
    best = []
    for w in np.nonzero(ok)[0]:
        f = 0
        while f < len(L):
            if not rl[f, w]: f += 1; continue
            g = f
            while g < len(L) and rl[g, w]: g += 1
            done3 = g < len(L) and seq[g - 1, w] >= 2; best.append((bool(done3) + fast[f:g, w].mean() + 0.2 * seq[f:g, w].max(), int(w), f, g, float(fast[f:g, w].mean()), int(seq[f:g, w].max()))); f = g
    best.sort(reverse=True); print('reloads on the move:', len(best), '; the best (score, walker, from s, to s, at a run, last point):', [(round(b[0], 2), b[1], round(b[2] * 2 * DT, 1), round(b[3] * 2 * DT, 1), round(b[4], 2), b[5]) for b in best[:6]])
    score = np.full(N, -1.0); score[best[0][1]] = 1.0; CUT = (max(0, best[0][2] - 45), min(len(L), best[0][3] + 45))
i = a.walker if a.walker >= 0 else int(score.argmax())
print(f'{int(ok.sum())} of {N} armed with a rifle and never down in {a.seconds:g} s; fell or ended: {int(gone.sum())}; reaching on the move, s, the best five: {sorted((mrs.sum(0) * ok * 2 * DT).round(1).tolist())[-5:]}')
assert a.walker >= 0 or ok[i], 'no walker to draw'
NAMES = ('walking to a point', 'running', 'behind cover', 'out to shoot', 'a threat in the open', 'reloading', 'standing')
def what(f):
    l = L[f]; p = int(l['ph'][i])
    if p == 5: return 'reloading on the move' if l['mr'][i] else 'reloading'
    if p == 1 and l['ck'][i] > 0: return 'running to cover'
    return NAMES[p]
tl = [(0, what(0))]
for f in range(1, len(L)):
    if what(f) != tl[-1][1]: tl.append((round(f * 2 * DT, 1), what(f)))
print('walker', i, 'timeline:', tl)
print('s | doing | told fwd side turn | goes fwd side m/s, turns rad/s | to its goal m | from its cover place m | shots hits | clear to shoot, seen')
for f0 in range(0, len(L) - 15, 15):
    l = L[f0]; l2 = L[f0 + 15]; y = float(l['yaw'][i]); v = np.mean([x['v'][i] for x in L[f0:f0 + 15]], 0); q0 = qs[f0][i]
    fw = -(v[0] * math.sin(y) + v[2] * math.cos(y)) if False else float(v[0] * -math.sin(y) + v[2] * -math.cos(y)); sd = float(v[0] * math.cos(y) - v[2] * math.sin(y))
    dy = (float(l2['yaw'][i]) - y + math.pi) % (2 * math.pi) - math.pi
    print(f"{f0 * 2 * DT:4.1f} | {what(f0):22s} | {l['cmd'][i][0]:+.2f} {l['cmd'][i][1]:+.2f} {l['cmd'][i][2]:+.2f} | {fw:+.2f} {sd:+.2f} {dy / (15 * 2 * DT):+.2f} | {np.linalg.norm((l['goal'][i] - q0[:3])[[0, 2]]):.2f} | {np.linalg.norm((l['co'][i] - q0[:3])[[0, 2]]):.2f} | {sum(int(x['fire'][i]) for x in L[f0:f0 + 15])} {sum(int(x['hit'][i]) for x in L[f0:f0 + 15])} | {bool(l['clear'][i])} {float(l['expo'][i]):.2f} | want {bool(l['want'][i])} ready {bool(l['rdy'][i])} cov {int(l['cov'][i])} ck {int(l['ck'][i])}")

# ---- render (as walkvideo: the walker's model, a checkered floor, the game's KV-47)
xml = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'mujoco', 'walker_hip.xml' if env.hip else 'walker.xml')).read()
xml = env.T.xml(xml)
xml = xml.replace('<worldbody>', '''<asset><texture name="grid" type="2d" builtin="checker" rgb1=".32 .34 .37" rgb2=".24 .25 .28" width="512" height="512"/>
<material name="grid" texture="grid" texrepeat="60 60" reflectance="0"/></asset>
<visual><global offwidth="1280" offheight="720"/><headlight ambient=".45 .45 .45" diffuse=".6 .6 .6"/></visual>
<worldbody><light pos="0 6 4" dir="0 -1 -0.5" directional="true" castshadow="false"/>''', 1)
xml = xml.replace('<geom name="floor"', '<geom name="floor" material="grid"', 1)
c_ = np.array([float(x) for x in a.cam.split(',')]); z_ = c_ / np.linalg.norm(c_); x_ = np.cross(np.array([0.0, 1.0, 0.0]), z_); x_ /= np.linalg.norm(x_); y_ = np.cross(z_, x_)
assert xml.count('<freejoint name="root"/>') == 1
xml = xml.replace('<freejoint name="root"/>', f'<freejoint name="root"/><camera name="follow" mode="trackcom" pos="{c_[0]:.3f} {c_[1]:.3f} {c_[2]:.3f}" xyaxes="{x_[0]:.4f} {x_[1]:.4f} {x_[2]:.4f} {y_[0]:.4f} {y_[1]:.4f} {y_[2]:.4f}"/>', 1)
GUNBOX = '<geom type="box" size="0.02 0.04 0.2" pos="0 0 -0.12" mass="3" contype="0" conaffinity="0"/>'
assert GUNBOX in xml
SB = (0.085, 0.165, 0.11, -0.43) if G == 'kv47' else (0.04, 0.115, 0.165, -0.485)
xml = xml.replace(GUNBOX, GUNBOX + f'<geom type="box" size="0.016 0.035 {SB[0]}" pos="0 -0.015 {SB[1]}" mass="0.001" contype="0" conaffinity="0"/><geom type="box" size="0.009 0.009 {SB[2]}" pos="0 0.012 {SB[3]}" mass="0.001" contype="0" conaffinity="0"/>', 1)
MESHG = G == 'kv47'
if MESHG:
    gd = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'mujoco', 'guns'); parts = json.load(open(os.path.join(gd, 'ak.json')))
    xml = xml.replace(xml[xml.index(GUNBOX):xml.index('<site name="support"')], GUNBOX + ''.join(f'<geom type="mesh" mesh="kv{k}" rgba="{p["rgb"][0]} {p["rgb"][1]} {p["rgb"][2]} 1" mass="0.001" contype="0" conaffinity="0"/>' for k, p in enumerate(parts)), 1)
    assert xml.count('<worldbody>') == 1; xml = xml.replace('<worldbody>', '<asset>' + ''.join(f'<mesh name="kv{k}" file="{os.path.join(gd, p["file"]).replace(os.sep, "/")}" inertia="shell"/>' for k, p in enumerate(parts)) + '</asset><worldbody>', 1)
m = mujoco.MjModel.from_xml_string(xml); d = mujoco.MjData(m); r = mujoco.Renderer(m, a.h, a.w)
sub_of = lambda b: [g for g in range(m.ngeom) if m.geom_bodyid[g] == m.body(b).id]
for g_ in sub_of('gun'):
    if m.geom_type[g_] != mujoco.mjtGeom.mjGEOM_MESH: m.geom_rgba[g_] = [0.12, 0.12, 0.14, 0.0 if MESHG else 1.0]
m.geom_rgba[sub_of('pistol'), 3] = 0.0; m.site_rgba[:, 3] = 0.0
out = a.out or os.path.join(os.path.dirname(a.ckpt), 'scenario.mp4')
FONT = 'C\\:/Windows/Fonts/arial.ttf' if os.name == 'nt' else '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'
def lab(f):
    l = L[min(f, len(L) - 1)]; cm = l['cmd'][i]
    return what(min(f, len(L) - 1)), f'fwd {cm[0]:+.2f}  side {cm[1]:+.2f}  turn {cm[2]:+.2f}  crouch {l["dep"][i]:.1f}' + ('  SHOT ASKED' if l['want'][i] else '') + ('  HAND ASKED TO A POINT' if l['pick'][i] else '')
cmdf = os.path.splitext(out)[0] + '_labels.txt'
with open(cmdf, 'w') as fh:
    for f in range(CUT[0], CUT[1], 3):
        fh.write(f'{(f - CUT[0]) / 30:.3f} ' + ', '.join(f"drawtext@p{ab} reinit 'text={tx}'" for ab, tx in zip('ab', lab(f))) + ';' + chr(10))
vf = (f"sendcmd=f='{os.path.relpath(cmdf).replace(os.sep, '/')}',drawtext@pa=fontfile='{FONT}':text='{lab(CUT[0])[0]}':x=14:y=10:fontsize=26:fontcolor=white,"
      f"drawtext@pb=fontfile='{FONT}':text='{lab(CUT[0])[1]}':x=14:y=44:fontsize=18:fontcolor=0xd0d0c8")
ff = subprocess.Popen(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{a.w}x{a.h}', '-r', '30', '-i', '-', '-vf', vf, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', out], stdin=subprocess.PIPE)
def geom(kind, size, pos, mat, rgba):
    sc = r.scene; g = sc.geoms[sc.ngeom]; sc.ngeom += 1
    mujoco.mjv_initGeom(g, kind, np.array(size, dtype=float), np.array(pos, dtype=float), np.array(mat, dtype=float).flatten(), np.array(rgba, dtype=np.float32)); g.category = mujoco.mjtCatBit.mjCAT_DECOR
UP = np.array([[1.0, 0, 0], [0, 0, 1], [0, 1, 0]])  # (a cylinder's axis up: y)
def line(p0, p1, wd, rgba):
    sc = r.scene; g = sc.geoms[sc.ngeom]; sc.ngeom += 1
    mujoco.mjv_initGeom(g, mujoco.mjtGeom.mjGEOM_CAPSULE, np.zeros(3), np.zeros(3), np.eye(3).flatten(), np.array(rgba, dtype=np.float32)); mujoco.mjv_connector(g, mujoco.mjtGeom.mjGEOM_CAPSULE, wd, np.array(p0, dtype=float), np.array(p1, dtype=float)); g.category = mujoco.mjtCatBit.mjCAT_DECOR
WALL = None; FL = 0; HT = 0; gb = m.body('gun').id
for f, q in enumerate(qs):
    if not CUT[0] <= f < CUT[1]: continue
    l = L[f]; d.qpos[:] = q[i]; mujoco.mj_forward(m, d); r.update_scene(d, camera='follow'); p = int(l['ph'][i])
    if p <= 1 or l['mr'][i]: geom(mujoco.mjtGeom.mjGEOM_CYLINDER, [0.18, 0.006, 0], l['goal'][i] + np.array([0, 0.008, 0]), UP, [0.2, 0.75, 0.9, 0.8])
    if l['pick'][i]: geom(mujoco.mjtGeom.mjGEOM_SPHERE, [0.035, 0, 0], l['pp'][i], np.eye(3), [1.0, 0.85, 0.1, 1])
    kd = int(l['cov'][i]) or (int(l['ck'][i]) if p == 1 else 0)  # (the wall: from the run to it on; left standing, fainter, when the walker is sent on)
    if kd > 0:
        fo = l['cf'][i].astype(float); oo = l['co'][i].astype(float); rr = np.array([-fo[2], 0.0, fo[0]]); dd = float(l['cd'][i]); sd_ = float(l['cs'][i]); ed = float(l['ce'][i]); tp = float(l['ct'][i])
        half = [1.0, 1.1, 0.02] if kd == 1 else [1.5, tp / 2, 0.02]
        cen = oo + fo * dd + (rr * (ed - sd_ * 1.0) + np.array([0, 1.1, 0]) if kd == 1 else np.array([0, tp / 2, 0]))
        WALL = (half, cen, np.stack([rr, np.array([0.0, 1.0, 0.0]), fo], 1))
    if WALL: geom(mujoco.mjtGeom.mjGEOM_BOX, WALL[0], WALL[1], WALL[2], [0.5, 0.46, 0.4, 0.6 if kd > 0 else 0.25])
    tg = l['cT'][i].astype(float) if int(l['cov'][i]) > 0 else (q[i][:3] + np.array([0, 0.5, 0]) + 8.0 * l['aim'][i]) if p == 4 else None  # (the threat: its cover's, or 8 m along the aim told)
    FL = 3 if l['fire'][i] else FL - 1; HT = 4 if l['hit'][i] else HT - 1
    if tg is not None and l['rdy'][i]: geom(mujoco.mjtGeom.mjGEOM_SPHERE, [0.3 if HT > 0 else 0.18, 0, 0], tg, np.eye(3), [1.0, 0.9, 0.2, 1] if HT > 0 else [0.9, 0.15, 0.1, 1])
    if FL > 0:  # (a shot: along the barrel as it points, to the threat's distance)
        gm = d.xmat[gb].reshape(3, 3); mz = d.xpos[gb] + gm @ np.array([0.0, 0.012, -0.54]); far = np.linalg.norm(tg - mz) if tg is not None else 8.0
        line(mz, mz + gm @ np.array([0.0, 0.0, -1.0]) * far, 0.012, [1.0, 0.85, 0.3, 0.9]); geom(mujoco.mjtGeom.mjGEOM_SPHERE, [0.05, 0, 0], mz, np.eye(3), [1.0, 0.8, 0.3, 1])
    ff.stdin.write(r.render().tobytes())
ff.stdin.close(); ff.wait(); print(out, len(qs), 'frames')

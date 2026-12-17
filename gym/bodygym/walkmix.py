"""Mixed scenarios a walker is put through by hand, with what share of --n walkers managed each, and a clip of one:
  crouchstairs  up the stairs and over, crouched, the gun up        crouchreload  a whole reload (well, pouch, well) standing crouched
  runstairs     the same stairs at a run, the gun carried           stairsreload  crouched up the stairs, a reload on the way
Pushes off; the checkpoint's mean action. No stage trained a run on the stairs (runs were on the flat only).
    GUN=kv47 python -m bodygym.walkmix runs/student2/latest.pt --do runstairs --level 7 --out runs/x.mp4   (from gym/)"""
import argparse, json, math, os, subprocess

import mujoco
import numpy as np
import torch

from .walkgpu import WalkGpuEnv, DT, KICK
from .walkppo import Agent
from .ppo_mj import TorchNorm
from .mjgpu import qrot
from . import gunset

DO = dict(crouchstairs=dict(v=0.5, dep=0.8, up=True, start=4.2, say='crouched up the stairs'), runstairs=dict(v=2.5, dep=0.0, up=False, start=6.3, say='up the stairs at a run'),
          crouchreload=dict(v=0.0, dep=0.8, up=True, start=None, rel=2.5, say='a reload, crouched'), stairsreload=dict(v=0.4, dep=0.6, up=True, start=4.2, rel=1.5, say='crouched up the stairs, reloading'))
ap = argparse.ArgumentParser()
ap.add_argument('ckpt'); ap.add_argument('--do', choices=list(DO), required=True); ap.add_argument('--level', type=int, default=7, help="the stairs' (0-9: 8 to 20 cm steps; 7: 17 cm, a house's)")
ap.add_argument('--n', type=int, default=128); ap.add_argument('--seconds', type=float, default=12.0); ap.add_argument('--speed', type=float, default=-1); ap.add_argument('--depth', type=float, default=-1); ap.add_argument('--reach-r', type=float, default=0.06)
ap.add_argument('--out', default=''); ap.add_argument('--w', type=int, default=960); ap.add_argument('--h', type=int, default=540); ap.add_argument('--cam', default='-2.6,0.9,-1.2', help='the camera from the walker, m (they go toward -z)')
a = ap.parse_args(); D = DO[a.do]; V = a.speed if a.speed >= 0 else D['v']; DEP = a.depth if a.depth >= 0 else D['dep']
dev = 'cuda'; N = a.n; s = torch.load(a.ckpt, map_location=dev, weights_only=False)
env = WalkGpuEnv(n=N, graphs=False, stage=45, seed=5); env.set_stage(45, 0.0); env.energy_k = 1.0; env.kick = KICK; env.trig_draw = False
G = gunset.fix(env, 45); env.st = dict(env.st, scen=0.0, covshare=0.0, armed=0.0); env.hold = True; env.pick_auto = False; env.reach_r = env.reach_ra = a.reach_r
stairs = D['start'] is not None; env.kind[:] = 2 if stairs else 0; env.level[:] = a.level; env.plevel[:] = 0.0
agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).to(dev); agent.load_state_dict(s['agent']); norm = TorchNorm(s['obs'], dev); norm.load(s['norm'])
env.reset(); oz = env.T.origin[env.tile, 1].clone(); ox = env.T.origin[env.tile, 0].clone(); gnd = lambda: env._ground(env.qpos[:, 0:1], env.qpos[:, 2:3])[:, 0]
g0 = gnd().clone(); env.qpos[:, 0] = ox; env.qpos[:, 2] = oz + (D['start'] if stairs else 0.0); env.qpos[:, 1] += gnd() - g0; env.zstart[:] = env.qpos[:, 2]
env.qpos[:, 3:7] = torch.tensor([1.0, 0, 0, 0], device=dev); env.qvel[:] = 0; env.arm(list(range(N)), 'rifle')
tread, rise = 0.35 - 0.10 * a.level / 9, 0.08 + 0.12 * a.level / 9; ZT = 3.0 - 5 * tread  # (the landing's near edge)
big = 10 ** 6; enz = torch.tensor([0.0, 0.0, -1.0], device=dev).expand(N, 3)
seq = torch.full((N,), -1, dtype=torch.long, device=dev); okp = torch.zeros(N, dtype=torch.long, device=dev); tdone = torch.full((N,), -1, dtype=torch.long, device=dev)
def tell(t):
    go = t > 45; v = V * min(1.0, max(0, t - 45) / 45) if go else 0.0; dp = DEP * min(1.0, t / 45)
    fin = seq >= 3; st = (~torch.zeros(N, dtype=torch.bool, device=dev)) if V == 0 or not go else torch.zeros(N, dtype=torch.bool, device=dev)
    env.cmd[:, 0] = v; env.cmd[:, 1] = 0; env.cmd[:, 2] = 0; env.still[:] = st.float(); env.depth[:] = dp; env.pick_depth[:] = dp; env.lean[:] = 0; env.pick_wait[:] = False; env.pick_x0[:] = env.qpos[:, [0, 2]]
    env.ready[:] = D['up']; env.want[:] = False; env.aimw[:] = enz
    for q in ('tcmd', 'taim', 'twant', 'tready'): getattr(env, q)[:] = big
    env.tpick[:] = torch.where(env.pick, env.tpick, big)
tell(0); obs = env._observe(); obs = obs[0] if isinstance(obs, tuple) else obs
alive = torch.ones(N, dtype=torch.bool, device=dev); up = torch.zeros(N, dtype=torch.bool, device=dev); over = up.clone(); fell = up.clone(); end = torch.full((N,), int(a.seconds / DT), device=dev); top = end.clone(); c = lambda x: x.cpu().numpy().copy()
qs, L = [], []; vv = torch.zeros(N, device=dev); vn = torch.zeros(N, device=dev); HS = {k: [0.0, 0, 0.0] for k in ('crouched before', 'reaching')}
with torch.no_grad():
    for t in range(int(a.seconds / DT)):
        if t % 2 == 0: qs.append(c(env.qpos)); L.append(dict(pick=c(env.pick), pp=c(env.pick_p), seq=c(seq), v=float(env.cmd[0, 0]), dep=float(env.depth[0])))
        if 'rel' in D and t * DT >= D['rel']:
            nx = alive & ~env.pick & (seq < 3)
            if bool(nx.any()):
                seq = seq + nx.long(); ask = nx & (seq < 3)
                tdone = torch.where(nx & (seq == 3), t, tdone)
                if bool(ask.any()): env.sc_seq = torch.where(ask, seq, env.sc_seq); env._scen_ask(ask); env.draw_back = env.draw_back & ~ask
        tell(t); wasp = env.pick.clone()
        obs, _, done, info = env.step(agent.actor(norm(obs)))
        if 'rel' in D and t > 100:  # (how low it is, and the crouch it is told as it is seen)
            h_ = env.qpos[:, 1] - gnd()
            for k_, m_ in (('crouched before', alive & (seq < 0)), ('reaching', alive & wasp)): HS[k_][0] += float(h_[m_].sum()); HS[k_][1] += int(m_.sum()); HS[k_][2] += float(env.depth[m_].sum())
        okp += (alive & wasp & (env.pick_got > 0)).long()
        f = info['fell'].bool() & alive; fell |= f; cr = done & alive & ~f; over |= cr & stairs
        end = torch.where(done & alive, t, end); alive &= ~done
        lz = env.qpos[:, 2] - oz; u = alive & stairs & (lz < ZT - 0.15); top = torch.where(u & ~up, t, top); up |= u
        on = alive & (lz < 3.0) & (lz > ZT); vv += on * -env.qvel[:, 2]; vn += on
rel = okp >= 3; good = (up if stairs else ~fell) & (rel if 'rel' in D else True)
msg = f"{a.ckpt} {a.do} gun {G or 'old'}, {N} walkers, told {V} m/s, crouch {DEP}"
if stairs: msg += f', steps {rise * 100:.0f} cm by {tread * 100:.0f} | on the landing {float(up.float().mean()):.0%}, over and down {float(over.float().mean()):.0%}, fell {float(fell.float().mean()):.0%} (going up {float((fell & ~up).float().mean()):.0%}); up the flight at {float(vv.sum() / vn.sum().clamp_min(1)):.2f} m/s'
else: msg += f' | fell {float(fell.float().mean()):.0%}'
if 'rel' in D: msg += f"; all three points reached {float(rel.float().mean()):.0%} within {a.reach_r * 100:.0f} cm, in {float((tdone[rel].float() * DT - D['rel']).median()) if bool(rel.any()) else 0:.1f} s; points reached {float(okp.clamp(max=3).float().mean()) / 3:.0%}"
if 'rel' in D: msg += '; pelvis up, m: ' + ', '.join(f'{k} {v[0] / max(v[1], 1):.2f} (told crouch {v[2] / max(v[1], 1):.2f})' for k, v in HS.items())
print(msg)
if not a.out: raise SystemExit
# the one drawn: of those that managed it (and the way down, if any did), the median in time
pool = good & (over if bool((good & over).any()) else good) if stairs else good
if not bool(pool.any()): print('none managed it: the one that lasted longest is drawn'); pool = end == end.max()
ix = pool.nonzero()[:, 0]; key = top[ix] if stairs else tdone[ix]; i = int(ix[key.argsort()[len(ix) // 2]]); F1 = min(len(qs), int(end[i]) // 2 - 1 if int(end[i]) < int(a.seconds / DT) else len(qs)); print('walker', i, 'frames', F1, 'fell', bool(fell[i]))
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
sub = f"told {V:g} m/s  crouch {DEP:g}" + (f"  steps {rise * 100:.0f} cm" if stairs else '') 
FONT = 'C\\:/Windows/Fonts/arial.ttf'
vf = f"drawtext=fontfile='{FONT}':text='{D['say']}':x=14:y=10:fontsize=26:fontcolor=white,drawtext=fontfile='{FONT}':text='{sub}':x=14:y=44:fontsize=18:fontcolor=0xd0d0c8"
ff = subprocess.Popen(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{a.w}x{a.h}', '-r', '30', '-i', '-', '-vf', vf, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', a.out], stdin=subprocess.PIPE)
def geom(kind, size, pos, mat, rgba):
    sc = r.scene; g = sc.geoms[sc.ngeom]; sc.ngeom += 1
    mujoco.mjv_initGeom(g, kind, np.array(size, dtype=float), np.array(pos, dtype=float), np.array(mat, dtype=float).flatten(), np.array(rgba, dtype=np.float32)); g.category = mujoco.mjtCatBit.mjCAT_DECOR
UP = np.array([[1.0, 0, 0], [0, 0, 1], [0, 1, 0]])  # (a cylinder's axis up: y)
for f in range(F1):
    d.qpos[:] = qs[f][i]; mujoco.mj_forward(m, d); r.update_scene(d, camera='follow')
    if L[f]['pick'][i]: geom(mujoco.mjtGeom.mjGEOM_SPHERE, [0.035, 0, 0], L[f]['pp'][i], np.eye(3), [1.0, 0.85, 0.1, 1])
    ff.stdin.write(r.render().tobytes())
ff.stdin.close(); ff.wait(); print(a.out, F1, 'frames')

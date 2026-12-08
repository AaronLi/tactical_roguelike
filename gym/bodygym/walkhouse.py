"""A kill-house run for a walker checkpoint (bodygym/walkppo.py), recorded from three cameras: a fixed security camera,
the gun's and the helmet's. One walker with a rifle (7.62 by default: 11.6 N s a shot) crosses a stairs tile to a script:
walks in, shoots a flip-up target on the move, climbs the flight shooting a second, side-steps behind a low wall on the
landing, crouches, comes up and shoots a third over it, goes down the far flight shooting a fourth, leans round a corner
for a fifth and side-steps along shooting a sixth. Its commands come from the script (a point to walk to, a target, a
crouch depth, a lean); a target drops when a shot lands within the angle it covers (a 20 cm disc at its distance).
The stairs are felt; the walls are only drawn (the walker neither feels nor sees them) and so are the targets. A run
with a fall is thrown away and tried again (--tries).
    python -m bodygym.walkhouse runs/walk19/latest.pt [--impulse 11.6] [--level 3] [--out house.mp4]   (from gym/)"""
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

ap = argparse.ArgumentParser()
ap.add_argument('ckpt')
ap.add_argument('--impulse', type=float, default=11.6, help='a shot, N s (5.56: 5.8; 7.62: 11.6)')
ap.add_argument('--level', type=int, default=3, help="the stairs' level (0-9: 8 to 20 cm steps)")
ap.add_argument('--tries', type=int, default=8)
ap.add_argument('--out', default=None)
ap.add_argument('--w', type=int, default=560)
ap.add_argument('--h', type=int, default=420)
a = ap.parse_args()

s = torch.load(a.ckpt, map_location='cuda', weights_only=False)
agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); agent.load_state_dict(s['agent'])
norm = TorchNorm(s['obs'], 'cuda'); norm.load(s['norm'])
env = WalkGpuEnv(n=1, graphs=False, stage=3, terrain=True); env.set_stage(3, 0.0); env.like(s['stage']); env.hold = True
env.kind[:] = KINDS.index('stairs'); env.level[:] = a.level; env.free_turn = True
dv = 'cuda'
# the stairs (terrain.py): the flight up from local z = 3, a 1.2 m landing, the flight down
d_ = a.level / 9; RISE, TREAD = 0.08 + 0.12 * d_, 0.35 - 0.10 * d_
TOP, Z1 = 5 * RISE, 3.0 - 5 * TREAD; Z2 = Z1 - 1.2; Z3 = Z2 - 5 * TREAD  # (the landing's height, its near and far edges, the foot of the far flight)
ZL = (Z1 + Z2) / 2
# the targets: local x, z and the height of their centre above the floor
TG = [(-1.5, Z2 + 0.25, TOP + 1.3), (2.0, Z3 - 1.1, 1.2), (-1.4, Z3 - 0.8, 1.2), (1.5, -4.2, 1.3), (0.9, -4.3, 1.3), (1.7, -4.3, 1.3)]
WALLZ = Z3 - 1.3  # (the corner's wall)
# the walls drawn: centre x, y, z and half sizes
WALLS = [((-0.9, TOP + 0.5, Z2 + 0.1), (0.6, 0.5, 0.06)), ((-1.1, 1.1, WALLZ), (1.4, 1.1, 0.08))]
SY = WALLZ + 0.7  # (where it stands at the corner)
# the script: walk to (x, z) at v m/s; the target shot at; crouch depth; lean; ends at the point reached, the target hit, or after t s
PH = [dict(to=(0, 3.7), v=0.8, t=6, say='walks in'),
      dict(to=(0, 3.15), v=0.5, tgt=0, t=8, say='target 1, on the move'), dict(tgt=0, end='hit', t=3, say='target 1'),
      dict(to=(0, ZL + 0.1), v=0.5, tgt=1, t=20, say='target 2, climbing'), dict(tgt=1, end='hit', t=3, say='target 2'),
      dict(to=(-0.9, ZL + 0.1), v=0.4, t=8, say='to cover'), dict(depth=1.0, end='time', t=2.0, say='down behind cover'),
      dict(depth=0.35, tgt=2, end='hit', t=5, say='target 3, over cover'),
      dict(to=(0, ZL), v=0.4, t=8, say='back to the stairs'),
      dict(to=(0, Z3 - 0.3), v=0.5, tgt=3, t=20, say='target 4, going down'), dict(tgt=3, end='hit', t=3, say='target 4'),
      dict(to=(0.05, SY), v=0.6, t=8, say='to the corner'), dict(end='time', t=0.8, say='at the corner'),
      dict(lean=1.0, tgt=4, end='hit', t=5, say='target 5, leaning out'), dict(end='time', t=0.6, say='back in'),
      dict(to=(1.0, SY), v=0.4, tgt=5, t=8, say='target 6, side-stepping'), dict(tgt=5, end='hit', t=3, say='target 6'),
      dict(end='time', t=1.0, say='clear')]


def run(seed):
    """One run: frames (30 a second) of [qpos, each target up?, hit?, fired?, phase], and how it ended."""
    torch.manual_seed(seed); np.random.seed(seed)
    obs = env.reset(); env.qpos[:, 3:7] = torch.tensor([1.0, 0, 0, 0], device=dv)
    env.arm([0], 'rifle', recoil=a.impulse / env.kick)
    o = env.T.origin[env.tile][0]; L = lambda x, z: torch.tensor([float(o[0]) + x, float(o[1]) + z], device=dv)
    T3 = [torch.tensor([float(o[0]) + x, y, float(o[1]) + z], device=dv) for x, z, y in TG]
    up, hit = [False] * len(TG), [False] * len(TG)
    frames, shots, k, t0, t, fired, log = [], 0, 0, 0, 0, False, []; stats = {}
    obs = env._observe(noise=False)
    with torch.no_grad():
        while k < len(PH):
            p = PH[k]; tg = p.get('tgt'); el = (t - t0) * DT
            if tg is not None and not hit[tg]: up[tg] = True
            act_t = tg is not None and not hit[tg]
            _, yq = env._heading(); pos = env.qpos[0, [0, 2]]
            f = qrot(yq, torch.tensor([[0.0, 0, -1]], device=dv))[0]; r = qrot(yq, torch.tensor([[1.0, 0, 0]], device=dv))[0]
            # the aim: at the target from the gun; none: straight ahead
            if act_t:
                dr = T3[tg] - env.xpos[0, env.bid['gun']]; dist = float(dr.norm()); dr = dr / dr.norm()
                env.tol[:] = min(0.2, max(0.02, math.atan(0.2 / dist)))
            else:
                dr = torch.tensor([0.0, 0, -1], device=dv)
            v = qrot(qconj(yq), dr[None])[0]; ya = float(torch.atan2(v[0], -v[2])); pa = float(torch.asin(v[1].clamp(-1, 1)))
            yc = max(-1.22, min(1.22, ya))  # (the aim it is given: no further than 70 degrees off the way it faces)
            env.aimw[:] = qrot(yq, torch.tensor([[math.sin(yc) * math.cos(pa), math.sin(pa), -math.cos(yc) * math.cos(pa)]], device=dv))
            yh = float(torch.atan2(f[0], -f[2]))  # (it keeps facing down the course, -z: every target is within 45 degrees of that)
            # (it keeps facing down the course. env.free_turn: on a terrain tile the env's own steering otherwise takes the turn
            # command over, turning each walker until the way it is told to walk points across its tile: told to side-step
            # along the landing, that spun it right round)
            yd = 0.0
            ye = (yh - yd + math.pi) % (2 * math.pi) - math.pi
            turn = 0.0 if abs(ye) < 0.05 else max(-1.5, min(1.5, 3.0 * ye))
            # the walk: toward the point, as the heading frame sees it, inside what training told (1 ahead, 0.6 back, 0.5 sideways)
            cf = cs = 0.0; reached = True
            if p.get('to') is not None:
                dp = L(*p['to']) - pos; dist_p = float(dp.norm()); reached = dist_p < 0.15
                if not reached:
                    w3 = torch.tensor([float(dp[0]), 0.0, float(dp[1])], device=dv) / dist_p * min(p['v'], 0.3 + 1.5 * dist_p)
                    cf, cs = float((w3 * f).sum()), float((w3 * r).sum())
                    sc = math.hypot(cf / (1.0 if cf > 0 else 0.6), cs / 0.5)
                    if sc > 1: cf, cs = cf / sc, cs / sc
            env.cmd[:] = torch.tensor([[cf, cs, turn]], device=dv); env.still[:] = float(cf == 0 and cs == 0 and turn == 0)
            env.freq[:] = 0.75 + 0.2 * math.hypot(cf, cs) + 0.1 * abs(turn); env.tcmd[:] = 10 ** 6
            env.depth[:] = p.get('depth', 0.0); env.lean[:] = p.get('lean', 0.0)
            env.want[:] = act_t; env.taim[:] = 10 ** 6; env.twant[:] = 10 ** 6; env.t[:] = 300  # (no 20 s episode end)
            if os.environ.get('HOUSE_TRACE') and p['say'] in ('to cover', 'target 2') and t % 20 == 0: print(f'   t {t * DT:5.1f} {p["say"]:10s} facing off {math.degrees(yh):6.1f} cmd fwd {cf:+.2f} side {cs:+.2f} turn {turn:+.2f}  at x {float(pos[0] - o[0]):+.2f} z {float(pos[1] - o[1]):+.2f}  aim yaw fed {math.degrees(yc):+.0f}')
            obs, rew, done, info = env.step(agent.actor(norm(obs[:, :s['obs']])))
            env.taim[:] = 10 ** 6
            if bool(info['fire'][0]): fired = True; shots += 1
            st = stats.setdefault(k, [p['say'], 0, 0, 0.0, 0.0]); st[1] += 1; st[2] += int(bool(info['fire'][0])); st[3] = max(st[3], abs(ye)); st[4] = max(st[4], float(info['e_shot'][0]) if bool(info['fire'][0]) else 0.0)
            if act_t and bool(info['hit'][0]): hit[tg] = True; log.append((p['say'], round(el, 2)))
            if t % 2 == 0:
                frames.append((env.qpos[0].cpu().numpy().copy(), list(up), list(hit), fired, k)); fired = False
            t += 1
            if bool(done[0]): return frames, f'fell or left at "{p["say"]}"', shots, hit, log, stats
            end = p.get('end', 'reach')
            if (end == 'reach' and reached) or (end == 'hit' and (tg is None or hit[tg])) or (end == 'time' and el >= p['t']) or (end == 'hit' and el >= p['t']):
                k += 1; t0 = t
            elif end == 'reach' and el >= p['t'] and all(hit):
                k += 1; t0 = t  # (every target down: on to the end)
            elif end == 'reach' and el >= p['t']:
                return frames, f'stuck at "{p["say"]}"', shots, hit, log, stats
    return frames, 'done', shots, hit, log, stats


best = None
for i in range(a.tries):
    res = run(11 + i)
    print(f'try {i + 1}: {res[1]}; {len(res[0]) / 30:.1f} s, {res[2]} shots, targets hit {sum(res[3])} of {len(TG)}; hit after (s): {res[4]}')
    if best is None or (res[1] == 'done', sum(res[3]), len(res[0])) > (best[1] == 'done', sum(best[3]), len(best[0])): best = res
    if res[1] == 'done' and all(res[3]): break
frames, how, shots, hits, log, stats = best
print('each part: seconds, shots, furthest off the facing told (deg), worst shot off the target (deg)')
for k_ in sorted(stats): print(f'  {stats[k_][0]:28s} {stats[k_][1] * DT:5.1f} s {stats[k_][2]:3d} shots  turned {math.degrees(stats[k_][3]):5.1f}  worst shot {math.degrees(stats[k_][4]):5.1f}')
o = env.T.origin[env.tile][0].cpu().numpy(); OX, OZ = float(o[0]), float(o[1])

# ---- render: the walker's world (every tile's boxes), the walls and targets drawn in, three cameras
xml = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'mujoco', 'walker.xml')).read()
_bx = env.T.boxes[int(env.tile[0])]
xml = xml.replace('<worldbody>', '<worldbody>' + ' '.join(f'<geom type="box" pos="{x:.4f} {top / 2:.4f} {z:.4f}" size="{hx:.4f} {top / 2:.4f} {hz:.4f}" rgba=".55 .52 .48 1"/>' for (x, z, hx, hz, top) in _bx), 1)


def look(pos, at):
    d = np.array(at, float) - np.array(pos, float); d /= np.linalg.norm(d)
    rt = np.cross(d, [0, 1, 0]); rt /= np.linalg.norm(rt); u = np.cross(rt, d)
    return f'pos="{pos[0]:.3f} {pos[1]:.3f} {pos[2]:.3f}" xyaxes="{rt[0]:.4f} {rt[1]:.4f} {rt[2]:.4f} {u[0]:.4f} {u[1]:.4f} {u[2]:.4f}"'


xml = xml.replace('<worldbody>', f'''<asset><texture name="grid" type="2d" builtin="checker" rgb1=".32 .34 .37" rgb2=".24 .25 .28" width="512" height="512"/>
<material name="grid" texture="grid" texrepeat="200 200" reflectance="0"/></asset>
<visual><headlight ambient=".45 .45 .45" diffuse=".6 .6 .6"/><global offwidth="{a.w}" offheight="{a.h}"/></visual>
<worldbody><light pos="{OX} 6 {OZ}" dir="0 -1 -0.3" directional="true" castshadow="false"/>
<camera name="cctv" fovy="62" {look((OX + 3.4, 3.6, OZ + 2.6), (OX - 0.3, 0.7, OZ - 0.9))}/>''', 1)
xml = xml.replace('<geom name="floor"', '<geom name="floor" material="grid"', 1)
xml = xml.replace('<body name="neck" pos="0 0.3 0">', '<body name="neck" pos="0 0.3 0"><camera name="helmet" fovy="105" pos="0 0.27 -0.13" xyaxes="1 0 0 0 1 0"/>', 1)
gi = xml.index('<body name="gun"'); ge = xml.index('>', gi) + 1
xml = xml[:ge] + '<camera name="gun" fovy="70" pos="0 0.085 0.06" xyaxes="1 0 0 0 1 0"/>' + xml[ge:]
m = mujoco.MjModel.from_xml_string(xml); d = mujoco.MjData(m)
for g in range(m.ngeom):
    if m.geom_bodyid[g] == m.body('pistol').id: m.geom_rgba[g, 3] = 0.0
    if m.geom_bodyid[g] == m.body('gun').id: m.geom_rgba[g] = [0.38, 0.38, 0.42, 1.0]
m.site_rgba[:, 3] = 0.0
CAMS = [('cctv', 'security camera'), ('gun', 'gun camera'), ('helmet', 'helmet camera')]
rs = [mujoco.Renderer(m, a.h, a.w) for _ in CAMS]


def box(sc, pos, half, rgba, mat=np.eye(3)):
    g = sc.geoms[sc.ngeom]; sc.ngeom += 1
    mujoco.mjv_initGeom(g, mujoco.mjtGeom.mjGEOM_BOX, np.array(half, float), np.array(pos, float), np.asarray(mat, float).flatten(), np.array(rgba, dtype=np.float32))
    g.category = mujoco.mjtCatBit.mjCAT_DECOR


def ground(x, z):
    return float(env.T.ground(env.tile, torch.tensor([[OX + x]], device=dv), torch.tensor([[OZ + z]], device=dv))[0, 0])


GT = [ground(x, z) for x, z, _ in TG]
out = a.out or os.path.join(os.path.dirname(a.ckpt), 'house.mp4')
FONT = 'C\\:/Windows/Fonts/arial.ttf' if os.name == 'nt' else '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'
vf = ','.join(f"drawtext=fontfile='{FONT}':text='{nm}':x={i * a.w + 10}:y=8:fontsize=20:fontcolor=white" for i, (_, nm) in enumerate(CAMS))
ff = subprocess.Popen(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{a.w * len(CAMS)}x{a.h}', '-r', '30', '-i', '-',
                       '-vf', vf, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', out], stdin=subprocess.PIPE)
ang = [0.0] * len(TG)  # (each target's plate: 0 lying back, 1 upright)
rolls = []
for q, up, hit, fired, k in frames:
    d.qpos[:] = q; mujoco.mj_forward(m, d)
    for i in range(len(TG)): ang[i] = min(1.0, ang[i] + 0.2) if up[i] and not hit[i] else max(0.0, ang[i] - 0.2)
    if any(u and not h for u, h in zip(up, hit)):  # (aiming: how far the gun and the head are rolled over, degrees)
        rolls.append([math.degrees(math.asin(max(-1, min(1, d.xmat[m.body(b).id].reshape(3, 3)[1, 0])))) for b in ('gun', 'neck')])
    row = []
    for r, (cam, _) in zip(rs, CAMS):
        r.update_scene(d, camera=cam); sc = r.scene
        for (c, h) in WALLS: box(sc, (OX + c[0], c[1], OZ + c[2]), h, [0.5, 0.47, 0.42, 1])
        for i, (x, z, y) in enumerate(TG):
            base = np.array([OX + x, y - 0.3, OZ + z]); th = (ang[i] - 1) * math.pi / 2
            R = np.array([[1, 0, 0], [0, math.cos(th), -math.sin(th)], [0, math.sin(th), math.cos(th)]])
            box(sc, (OX + x, (GT[i] + y - 0.3) / 2, OZ + z - 0.03), (0.025, (y - 0.3 - GT[i]) / 2, 0.025), [0.2, 0.2, 0.2, 1])
            if ang[i] > 0 or hit[i]: box(sc, base + R @ np.array([0, 0.3, 0]), (0.2, 0.3, 0.012), [0.95, 0.45, 0.1, 1] if not hit[i] else [0.35, 0.35, 0.35, 1], R)
        if fired:
            g = sc.geoms[sc.ngeom]; sc.ngeom += 1
            mujoco.mjv_initGeom(g, mujoco.mjtGeom.mjGEOM_SPHERE, np.array([0.05, 0, 0]), d.site_xpos[m.site('muzzle').id], np.eye(3).flatten(), np.array([1, 0.85, 0.3, 1], dtype=np.float32))
            g.category = mujoco.mjtCatBit.mjCAT_DECOR; g.emission = 1.0
        row.append(r.render().copy())
    ff.stdin.write(np.concatenate(row, 1).tobytes())
ff.stdin.close(); ff.wait()
print(f'{out}: {len(frames) / 30:.1f} s; {how}; {shots} shots at {a.impulse} N s, targets hit {sum(hits)} of {len(TG)}')
if rolls: print('while aiming, rolled to its side, degrees (mean, most): the gun', [round(float(x), 1) for x in (np.mean(np.array(rolls)[:, 0]), np.abs(np.array(rolls)[:, 0]).max())], 'the head', [round(float(x), 1) for x in (np.mean(np.array(rolls)[:, 1]), np.abs(np.array(rolls)[:, 1]).max())])

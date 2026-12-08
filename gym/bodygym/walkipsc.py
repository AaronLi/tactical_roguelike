"""An IPSC-style stage for a walker checkpoint (bodygym/walkppo.py), recorded from three cameras: a fixed one over the
range, the gun's and the helmet's. A medium course on flat ground (20 rounds at least: 9 paper targets wanting two hits
each, 3 steel plates that must be hit once, 2 no-shoots), shot freestyle to a script:
    array 1   three papers and a no-shoot from the start box, 5 m
    array 2   two papers shot while walking up the range
    steel     two 30 cm plates at 7 m (the least the rules allow a handgun or carbine; a rifle's 50 m is out of reach here)
    array 3   two papers and a no-shoot round the right end of a wall: only a lean (or a step out) brings them into view
    array 4   two papers and a plate through a port 0.7 to 1.35 m off the ground (as low as walk22's crouch gets its gun under: 1.29 m): only a crouch brings them into view
The walls are solid (the body touches them as it does the floor; the gun itself has no collision shape, and the walker
has no sense of walls: the script walks it round them) and they stop shots: a shot counts where its bore line lands, on
the nearest thing in its way. Scoring is Comstock, minor: an A (within 7.5 cm of a paper's centre) 5, any other hit on
the paper 3, a plate 5, each hit a target still wants and never got -10, each no-shoot hit -10; hit factor = points / s,
the time from the start signal to the last shot. Between positions it turns the way it goes (no more than 80 degrees off down the range), walks forwards with the gun
lowered (a checkpoint with the ready input; an older one: pointing ahead) and turns back; --sidestep 1: it faces down
the range throughout and side-steps. (Told to face the way it walked with the gun kept down the range, 70 degrees to
one side, walk22 turned right round: the muzzle 180 degrees off.)
    python -m bodygym.walkipsc runs/walk22_m11a/model.pt [--impulse 5.8] [--out ipsc.mp4]   (from gym/)"""
import argparse
import math
import os
import subprocess

import mujoco
import numpy as np
import torch

from .walkgpu import WalkGpuEnv, DT
from .walkppo import Agent
from .mjgpu import qrot, qconj
from .ppo_mj import TorchNorm

ap = argparse.ArgumentParser()
ap.add_argument('ckpt')
ap.add_argument('--impulse', type=float, default=5.8, help='a shot, N s (5.56: 5.8; 7.62: 11.6)')
ap.add_argument('--sidestep', type=int, default=0, help='1: between positions it side-steps facing down the range; 0: it turns the way it goes (no more than 80 degrees off down the range), walks there forwards at up to 1.2 m/s with the gun lowered (a checkpoint with the ready input) or pointing ahead, and turns back')
ap.add_argument('--tries', type=int, default=6)
ap.add_argument('--out', default=None)
ap.add_argument('--w', type=int, default=560)
ap.add_argument('--h', type=int, default=420)
a = ap.parse_args()
dv = 'cuda'

# ---- the stage. x: to the right; y: down the range (the world's -z); the start box at the origin
PAPER, PLATE = 0.20, 0.15  # (a paper's scoring radius: its 45 cm width, near enough; a 30 cm plate)
# the targets: name, kind (p: paper, two hits; s: steel, one; n: no-shoot), x, y, height of the centre
TG = [('T1', 'p', -1.6, 5.0, 0.9), ('T2', 'p', 0.0, 5.2, 0.9), ('T3', 'p', 1.6, 5.0, 0.9), ('NS1', 'n', 0.8, 5.1, 0.9),
      ('T4', 'p', -2.2, 5.8, 0.9), ('T5', 'p', 2.2, 5.8, 0.9),
      ('S1', 's', -1.1, 9.5, 1.1), ('S2', 's', 1.1, 9.5, 1.1),
      ('T6', 'p', 5.2, 8.0, 0.9), ('T7', 'p', 5.9, 8.6, 0.9), ('NS2', 'n', 4.65, 8.3, 0.9),
      ('T8', 'p', -4.3, 7.8, 0.9), ('T9', 'p', -3.3, 7.8, 0.9), ('S3', 's', -3.8, 9.8, 1.0)]
NAME = {t[0]: i for i, t in enumerate(TG)}
NEED = [dict(p=2, s=1, n=0)[t[1]] for t in TG]
RAD = [PLATE if t[1] == 's' else PAPER for t in TG]
# the walls, solid: centre x, height, world z, and half sizes. One to lean round; one with a port
WALLS = [(3.5, 1.0, -4.0, 0.9, 1.0, 0.05),
         (-4.6, 1.0, -3.6, 0.4, 1.0, 0.05), (-3.0, 1.0, -3.6, 0.4, 1.0, 0.05), (-3.8, 0.35, -3.6, 0.4, 0.35, 0.05), (-3.8, 1.675, -3.6, 0.4, 0.325, 0.05)]
# the script: walk to (x, y) at v m/s; the targets shot, in order; the way it faces (rad right of down the range);
# crouch depth; lean; creep: no line to the target after 1.5 s, it side-steps that way until there is one.
# A part ends once it is there and its targets are done, or after t s
PH = [dict(t=1.5, say='stand by'),
      dict(tg=['T1', 'T2', 'T3'], t=20, say='array 1, from the box'),
      dict(to=(0, 2.5), v=0.6, tg=['T4', 'T5'], t=25, say='array 2, on the move'),
      dict(tg=['S1', 'S2'], t=20, say='steel, 7 m'),
      dict(to=(4.15, 3.2), v=0.5 if a.sidestep else 1.2, run=not a.sidestep, t=25, say='to the wall'),
      dict(lean=1.0, creep=1, tg=['T6', 'T7'], t=20, say='array 3, leaning out'),
      dict(t=0.6, say='back in'),
      dict(to=(-3.8, 2.8), v=0.5 if a.sidestep else 1.2, run=not a.sidestep, down=0.9, t=40, say='to the port'),
      dict(depth=0.9, tg=['T8', 'T9', 'S3'], t=25, say='array 4, through the port'),
      dict(t=1.0, say='finished')]

s = torch.load(a.ckpt, map_location='cuda', weights_only=False)
agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); agent.load_state_dict(s['agent'])
norm = TorchNorm(s['obs'], 'cuda'); norm.load(s['norm'])
env = WalkGpuEnv(n=1, graphs=False, stage=2, terrain=False, walls=WALLS); env.set_stage(2, 0.0); env.like(s['stage']); env.hold = True
T3 = [np.array([x, h, -y]) for _, _, x, y, h in TG]
WB = [(np.array(w[:3]) - np.array(w[3:]), np.array(w[:3]) + np.array(w[3:])) for w in WALLS]


def wall_at(p, d):
    """How far along the ray from p (unit d) the first wall is; inf: none."""
    best = math.inf
    for lo, hi in WB:
        t0, t1 = 0.0, math.inf
        for i in range(3):
            if abs(d[i]) < 1e-9:
                if p[i] < lo[i] or p[i] > hi[i]: t0, t1 = 1.0, 0.0; break
            else:
                u, v = (lo[i] - p[i]) / d[i], (hi[i] - p[i]) / d[i]
                t0, t1 = max(t0, min(u, v)), min(t1, max(u, v))
        if t0 <= t1: best = min(best, t0)
    return best


def run(seed):
    """One run: frames (30 a second) of [qpos, each target's hits, fired?, part], and how it went."""
    torch.manual_seed(seed); np.random.seed(seed)
    env.reset(); env.qpos[:, 3:7] = torch.tensor([1.0, 0, 0, 0], device=dv); env.qpos[:, 0] = 0; env.qpos[:, 2] = 0
    env.arm([0], 'rifle', recoil=a.impulse / env.kick)
    hits = [0] * len(TG); pts = 0; frames, shots, k, t0, t, fired = [], 0, 0, 0, 0, False; stats = {}; t_last = 0; wallhits = 0
    hold = np.array([0.0, 0.0]); crept = 0.0  # (the spot it keeps to, world x and z)
    obs = env._observe(noise=False)
    with torch.no_grad():
        while k < len(PH):
            p = PH[k]; el = (t - t0) * DT
            left = [NAME[n] for n in p.get('tg', []) if hits[NAME[n]] < NEED[NAME[n]]]
            tg = left[0] if left else None
            _, yq = env._heading(); pos = env.qpos[0, [0, 2]].cpu().numpy()
            f = qrot(yq, torch.tensor([[0.0, 0, -1]], device=dv))[0].cpu().numpy(); r = qrot(yq, torch.tensor([[1.0, 0, 0]], device=dv))[0].cpu().numpy()
            gp = env.xpos[0, env.bid['gun']].cpu().numpy(); bore = qrot(env._gunq(), env.enz.expand(1, 3))[0].cpu().numpy()
            running = False
            if p.get('run'):
                dgo = np.array([p['to'][0], -p['to'][1]]) - pos; running = float(np.linalg.norm(dgo)) > 0.6
            # (the last 1.6 m, as it slows, it turns back to face down the range, and goes down if a crouch waits there: one motion)
            near = max(0.0, min(1.0, (float(np.linalg.norm(dgo)) - 0.4) / 1.2)) if p.get('run') else 0.0
            face = max(-1.4, min(1.4, math.atan2(dgo[0], -dgo[1]))) * near if p.get('run') else p.get('face', 0.0)
            carry = running or (bool(p.get('run')) and abs(math.atan2(f[0], -f[2])) > 0.6)  # (and turning back, until within 35 degrees of down the range: the gun told down the range from further round, 70 degrees to a side, both walk22 and walk23 turned right round)
            if s['obs'] >= 299: env.ready[:] = not carry
            # the aim: at the target from the gun; none: down the range (running: the way it faces)
            see = False
            if tg is not None:
                dr = T3[tg] - gp; dist = float(np.linalg.norm(dr)); dr = dr / dist
                env.tol[:] = max(0.02, math.atan(RAD[tg] / dist)); see = wall_at(gp, dr) > dist
            else:
                dr = f.copy() if carry else np.array([0.0, 0, -1])
            v = qrot(qconj(yq), torch.tensor(dr[None], device=dv, dtype=torch.float32))[0]; ya = float(torch.atan2(v[0], -v[2])); pa = float(torch.asin(v[1].clamp(-1, 1)))
            yc = max(-1.22, min(1.22, ya))  # (the aim it is given: no further than 70 degrees off the way it faces)
            env.aimw[:] = qrot(yq, torch.tensor([[math.sin(yc) * math.cos(pa), math.sin(pa), -math.cos(yc) * math.cos(pa)]], device=dv))
            yh = math.atan2(f[0], -f[2]); ye = (yh - face + math.pi) % (2 * math.pi) - math.pi
            turn = 0.0 if abs(ye) < 0.05 else max(-1.5, min(1.5, 3.0 * ye))
            # the walk: to the point, or keeping to the spot it stopped on (which creeps sideways while a wall hides the target)
            if p.get('to') is not None: hold = np.array([p['to'][0], -p['to'][1]])
            if p.get('creep') and tg is not None and not see and el > 1.5 and crept < 0.6: hold[0] += p['creep'] * 0.15 * DT; crept += 0.15 * DT
            dp = hold - pos; dist_p = float(np.linalg.norm(dp)); reached = dist_p < 0.15
            cf = cs = 0.0
            if dist_p > 0.06:
                w3 = np.array([dp[0], 0.0, dp[1]]) / dist_p * (min(p['v'], 0.3 + 1.5 * dist_p) if p.get('to') is not None and not reached else min(0.5, 2.0 * dist_p))
                cf, cs = float((w3 * f).sum()), float((w3 * r).sum())
                sc = math.hypot(cf / ((1.2 if running else 1.0) if cf > 0 else 0.6), cs / 0.5)
                if sc > 1: cf, cs = cf / sc, cs / sc
            env.cmd[:] = torch.tensor([[cf, cs, turn]], device=dv); env.still[:] = float(cf == 0 and cs == 0 and turn == 0)
            env.freq[:] = 0.75 + 0.2 * math.hypot(cf, cs) + 0.1 * abs(turn); env.tcmd[:] = 10 ** 6
            env.depth[:] = p.get('depth', 0.0) if not p.get('run') else p.get('down', 0.0) * (1 - near); env.lean[:] = p.get('lean', 0.0)
            env.want[:] = bool(tg is not None and see); env.taim[:] = 10 ** 6; env.twant[:] = 10 ** 6; env.t[:] = 300  # (no 20 s episode end)
            if os.environ.get('IPSC_TRACE') and t % 30 == 0: print(f'      {t * DT:5.1f} {p["say"][:12]:12s} facing {math.degrees(yh):+6.0f} told turn {turn:+.2f} fwd {cf:+.2f} side {cs:+.2f} aim fed {math.degrees(yc):+4.0f} bore {math.degrees(math.atan2(bore[0], -bore[2])):+5.0f}', flush=True)
            obs, rew, done, info = env.step(agent.actor(norm(obs[:, :s['obs']])))
            env.taim[:] = 10 ** 6
            st = stats.setdefault(k, [p['say'], 0, 0, 0, 0.0, 0]); st[1] += 1; st[5] += int(see)
            st[4] = max(st[4], abs(math.degrees(math.atan2(bore[0], -bore[2]))))  # (the muzzle's furthest off down the range)
            if bool(info['fire'][0]):  # (where the shot lands: the nearest standing target its line passes through, unless a wall is nearer)
                fired = True; shots += 1; st[2] += 1; t_last = t; near = (wall_at(gp, bore), None)
                for i in range(len(TG)):
                    if TG[i][1] == 's' and hits[i]: continue  # (a plate down)
                    dr_i = T3[i] - gp; di = float(np.linalg.norm(dr_i)); off = di * math.tan(min(1.5, math.acos(max(-1, min(1, float((dr_i / di) @ bore))))))
                    if off < RAD[i] and di < near[0]: near = (di, i, off)
                if near[1] is None: wallhits += int(near[0] < math.inf)
                else:
                    i = near[1]; kind = TG[i][1]; hits[i] += 1
                    if kind == 'n': pts -= 10
                    elif hits[i] <= NEED[i]: pts += 5 if kind == 's' or near[2] < 0.075 else 3; st[3] += 1
            if t % 2 == 0:
                frames.append((env.qpos[0].cpu().numpy().copy(), list(hits), fired, k)); fired = False
            t += 1
            if bool(done[0]): return dict(frames=frames, how=f'fell at "{p["say"]}"', shots=shots, hits=hits, pts=pts, stats=stats, time=0, walls=wallhits)
            has_to = p.get('to') is not None
            over = ((reached or not has_to) and (not left or el >= p['t'])) if p.get('tg') else (reached and (not p.get('run') or abs(ye) < 0.2)) if has_to else el >= p['t']
            if over or el >= p['t'] + 15:
                if has_to and not reached: return dict(frames=frames, how=f'stuck at "{p["say"]}"', shots=shots, hits=hits, pts=pts, stats=stats, time=0, walls=wallhits)
                if k == 0: t_start = t
                print(f'   {t * DT:6.1f} s  "{p["say"]}" over: {shots} shots, hits {sum(min(h, n_) for h, n_ in zip(hits, NEED))}, at x {pos[0]:+.2f} y {-pos[1]:+.2f}, gun {gp[1]:.2f} m up', flush=True)
                k += 1; t0 = t
    missing = sum(max(0, NEED[i] - hits[i]) for i in range(len(TG)))
    return dict(frames=frames, how='done', shots=shots, hits=hits, pts=pts - 10 * missing, stats=stats, time=(t_last - t_start) * DT, walls=wallhits, missing=missing)


best = None
for i in range(a.tries):
    res = run(11 + i)
    print(f"try {i + 1}: {res['how']}; {res['time']:.1f} s, {res['shots']} shots, {res['pts']} points, hits {dict(zip(NAME, res['hits']))}")
    key = lambda q: (q['how'] == 'done', q['pts'] / max(q['time'], 1.0))
    if best is None or key(res) > key(best): best = res
    if res['how'] == 'done' and res.get('missing') == 0: break
frames, stats, hits = best['frames'], best['stats'], best['hits']
print('each part: seconds, shots, scoring hits, the muzzle furthest off down the range (deg), share of the time the target was in view')
for k_ in sorted(stats): print(f'  {stats[k_][0]:28s} {stats[k_][1] * DT:5.1f} s {stats[k_][2]:3d} shots {stats[k_][3]:2d} hits  muzzle {stats[k_][4]:5.1f}  in view {stats[k_][5] / stats[k_][1]:.2f}')

# ---- render: the walker's world with the walls, the targets drawn in, three cameras
xml = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'mujoco', 'walker.xml')).read()


def look(pos, at):
    d = np.array(at, float) - np.array(pos, float); d /= np.linalg.norm(d)
    rt = np.cross(d, [0, 1, 0]); rt /= np.linalg.norm(rt); u = np.cross(rt, d)
    return f'pos="{pos[0]:.3f} {pos[1]:.3f} {pos[2]:.3f}" xyaxes="{rt[0]:.4f} {rt[1]:.4f} {rt[2]:.4f} {u[0]:.4f} {u[1]:.4f} {u[2]:.4f}"'


xml = xml.replace('<worldbody>', f'''<asset><texture name="grid" type="2d" builtin="checker" rgb1=".32 .34 .37" rgb2=".24 .25 .28" width="512" height="512"/>
<material name="grid" texture="grid" texrepeat="200 200" reflectance="0"/></asset>
<visual><headlight ambient=".45 .45 .45" diffuse=".6 .6 .6"/><global offwidth="{a.w}" offheight="{a.h}"/></visual>
<worldbody><light pos="0 8 -4" dir="0 -1 -0.2" directional="true" castshadow="false"/>
<camera name="cctv" fovy="62" {look((2.2, 6.5, 6.0), (0.3, 0.3, -4.2))}/>''' + ''.join(f'<geom type="box" pos="{w[0]} {w[1]} {w[2]}" size="{w[3]} {w[4]} {w[5]}" rgba=".5 .47 .42 1"/>' for w in WALLS), 1)
xml = xml.replace('<geom name="floor"', '<geom name="floor" material="grid"', 1)
xml = xml.replace('<body name="neck" pos="0 0.3 0">', '<body name="neck" pos="0 0.3 0"><camera name="helmet" fovy="105" pos="0 0.27 -0.13" xyaxes="1 0 0 0 1 0"/>', 1)
gi = xml.index('<body name="gun"'); ge = xml.index('>', gi) + 1
xml = xml[:ge] + '<camera name="gun" fovy="70" pos="0 0.085 0.06" xyaxes="1 0 0 0 1 0"/>' + xml[ge:]
m = mujoco.MjModel.from_xml_string(xml); d = mujoco.MjData(m)
for g in range(m.ngeom):
    if m.geom_bodyid[g] == m.body('pistol').id: m.geom_rgba[g, 3] = 0.0
    if m.geom_bodyid[g] == m.body('gun').id: m.geom_rgba[g] = [0.38, 0.38, 0.42, 1.0]
m.site_rgba[:, 3] = 0.0
CAMS = [('cctv', 'range camera'), ('gun', 'gun camera'), ('helmet', 'helmet camera')]
rs = [mujoco.Renderer(m, a.h, a.w) for _ in CAMS]


def geom(sc, kind, pos, size, rgba, mat=np.eye(3)):
    g = sc.geoms[sc.ngeom]; sc.ngeom += 1
    mujoco.mjv_initGeom(g, kind, np.array(size, float), np.array(pos, float), np.asarray(mat, float).flatten(), np.array(rgba, dtype=np.float32))
    g.category = mujoco.mjtCatBit.mjCAT_DECOR
    return g


BOX, CYL = mujoco.mjtGeom.mjGEOM_BOX, mujoco.mjtGeom.mjGEOM_CYLINDER
out = a.out or os.path.join(os.path.dirname(a.ckpt), 'ipsc.mp4')
FONT = 'C\\:/Windows/Fonts/arial.ttf' if os.name == 'nt' else '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'
vf = ','.join(f"drawtext=fontfile='{FONT}':text='{nm}':x={i * a.w + 10}:y=8:fontsize=20:fontcolor=white" for i, (_, nm) in enumerate(CAMS))
ff = subprocess.Popen(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{a.w * len(CAMS)}x{a.h}', '-r', '30', '-i', '-',
                       '-vf', vf, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', out], stdin=subprocess.PIPE)
fall = [0.0] * len(TG)  # (a plate: 0 standing, 1 down)
rolls = []
for q, hs, fired, k in frames:
    d.qpos[:] = q; mujoco.mj_forward(m, d)
    if PH[k].get('tg'): rolls.append([math.degrees(math.asin(max(-1, min(1, d.xmat[m.body(b).id].reshape(3, 3)[1, 0])))) for b in ('gun', 'neck')])
    for i in range(len(TG)):
        if TG[i][1] == 's' and hs[i]: fall[i] = min(1.0, fall[i] + 0.2)
    row = []
    for rr, (cam, _) in zip(rs, CAMS):
        rr.update_scene(d, camera=cam); sc = rr.scene
        for (x0, x1) in ((-0.5, 0.5),):  # (the start box)
            for c, h in (((0, 0.01, 0.5), (0.5, 0.01, 0.02)), ((0, 0.01, -0.5), (0.5, 0.01, 0.02)), ((-0.5, 0.01, 0), (0.02, 0.01, 0.5)), ((0.5, 0.01, 0), (0.02, 0.01, 0.5))): geom(sc, BOX, c, h, [0.8, 0.15, 0.1, 1])
        for i, (nm, kind, x, y, h) in enumerate(TG):
            if kind == 's':
                th = -fall[i] * math.pi / 2; R = np.array([[1, 0, 0], [0, math.cos(th), -math.sin(th)], [0, math.sin(th), math.cos(th)]])
                geom(sc, BOX, (x, (h - PLATE) / 2, -y - 0.03), (0.02, (h - PLATE) / 2, 0.02), [0.2, 0.2, 0.2, 1])
                geom(sc, CYL, np.array([x, 0.0, -y]) + R @ np.array([0, h, 0]), (PLATE, PLATE, 0.008), [0.95, 0.95, 0.95, 1], R)
            else:
                col = [0.95, 0.95, 0.95, 1] if kind == 'n' and not hs[i] else [0.9, 0.2, 0.15, 1] if kind == 'n' else [[0.78, 0.62, 0.42, 1], [0.6, 0.5, 0.38, 1], [0.33, 0.33, 0.33, 1]][min(2, hs[i])]
                for sx in (-0.15, 0.15): geom(sc, BOX, (x + sx, (h - 0.285) / 2, -y - 0.02), (0.012, (h - 0.285) / 2, 0.012), [0.5, 0.4, 0.3, 1])
                geom(sc, BOX, (x, h, -y), (0.225, 0.285, 0.008), col)
        if fired:
            g = geom(sc, mujoco.mjtGeom.mjGEOM_SPHERE, d.site_xpos[m.site('muzzle').id], [0.05, 0, 0], [1, 0.85, 0.3, 1]); g.emission = 1.0
        row.append(rr.render().copy())
    ff.stdin.write(np.concatenate(row, 1).tobytes())
ff.stdin.close(); ff.wait()
need = sum(NEED)
print(f"{out}: {len(frames) / 30:.1f} s; {best['how']}; {best['shots']} shots at {a.impulse} N s for {need} wanted; {best['pts']} points of {5 * need} in {best['time']:.1f} s: hit factor {best['pts'] / max(best['time'], 0.1):.2f}")
print(f"  hits wanted and not made {best.get('missing')}, no-shoot hits {sum(hits[i] for i in range(len(TG)) if TG[i][1] == 'n')}, shots into a wall {best['walls']}")
if rolls: print('while shooting, rolled to its side, degrees (mean, most): the gun', [round(float(x), 1) for x in (np.mean(np.array(rolls)[:, 0]), np.abs(np.array(rolls)[:, 0]).max())], 'the head', [round(float(x), 1) for x in (np.mean(np.array(rolls)[:, 1]), np.abs(np.array(rolls)[:, 1]).max())])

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

from .walkgpu import WalkGpuEnv, DT, STAGES, RMAG, PMAG, KV47, MAGC, MAGLIP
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
ap.add_argument('--leans', default='', help='a lean a panel (-1 fully left to 1 fully right, 23 degrees), held')
ap.add_argument('--retarget', default='', help='S:YAW:PITCH: with --arms, each armed panel gets a new random target every S seconds, within YAW degrees either side of the way it then faces and PITCH up or down (training draws 69 and 34)')
ap.add_argument('--yaws', default='', help='the way each panel faces at the start, degrees turned to its left from -z (180: backwards; 90: its right side leading)')
ap.add_argument('--start-z', type=float, default=None, help="with --tiles: start at this local z of the tile, on the ground there (0.6: near the far edge of the stairs' landing)")
ap.add_argument('--corner', type=int, default=0, help="1, with --leans: seen from behind, a wall drawn (not felt) 0.9 m ahead of each panel, its edge 15 cm to the lean's side of where it stands; the lean told from 0.5 s to 4.3 s of every 5 (a shot asked for from 1 s to 4 s)")
ap.add_argument('--keep-facing', type=int, default=0, help='1: each panel is told to turn (up to 1.5 rad/s) back to the way it faced at the start, whatever else it is told')
ap.add_argument('--follow-line', type=int, default=0, help="1: each panel's forward and sideways commands steer it along the line it was first told to walk (drawn on the floor): the speed told along it, and back toward it (up to 0.8 m/s)")
ap.add_argument('--carry', default='', help='S:M, with --arms and --cmds: each panel stands S seconds with shots asked for (a new random target every 2.5 s, --retarget its range), then moves as told for M seconds with none asked for and its aim straight ahead, and so on')
ap.add_argument('--cmds', default='', help='fwd:side:turn a panel (m/s, m/s + right, rad/s), held; in place of --speeds')
ap.add_argument('--pushes', default='', help='body:direction:m/s a panel (forward, back, left, right), every 3 s from 2 s')
ap.add_argument('--weak', default='', help='part:PCT:AT[:OVER] a panel: that part (all, legs, legL, legR, armL, armR, arms, trunk; none) goes to PCT percent of its strength (gain and most torque) at AT seconds, over OVER seconds (0: at once); with --pushes, each push is given once, at 2 s')
ap.add_argument('--face', type=int, default=0, help='1: with --arms, each panel is told to turn (its turn command, up to 1.5 rad/s) until it faces its aim; the aim it is given is kept within 70 degrees of its facing, the line drawn is the target')
ap.add_argument('--then', type=int, default=0, help='1, with --face: each panel turns to its target with no shot asked for, crouches fully once it faces it (within 10 degrees), and is asked to shoot 1.5 s after that, to the end')
ap.add_argument('--face-rate', type=float, default=1.5, help='--face: the most turn told, rad/s (training tells up to 1.5)')
ap.add_argument('--stock', type=int, default=0, help="1: the rifle's butt bears on the chest (WalkGpuEnv stock, a trial)")
ap.add_argument('--picks', default='', help='hand:right:up:ahead a panel (L or R; metres from the pelvis, above the ground): told to pick up from there (a yellow ball) at 1 s and every 7 s after, 5 s to do it (a checkpoint of stage 19 on)')
ap.add_argument('--pick-every', type=float, default=7.0, help='--picks: seconds between requests (each has that less half a second, 5 at most); a panel may list several places, / between, asked in turn')
ap.add_argument('--cover', default='', help='with --arms, a checkpoint of stage 26: left, right (a corner open on that side), low (a low wall) or none a panel: the cover drawn across the line to the threat, seen from behind; a shot asked for (out to shoot) from 1 s to 4 s of every 5, hidden otherwise; the lean and crouch told as training tells them')
ap.add_argument('--lower', type=int, default=0, help='1, with --arms: the gun told lowered from 5.5 s to 9.5 s of every 10 (no shot asked for then), up otherwise')
ap.add_argument('--freearm', type=int, default=1, help="0: stage 33's left arm off the gun takes its action from the hold, as before reach11 (for reach10 and older)")
ap.add_argument('--arms', default='', help='rifle|pistol|none:yaw:pitch a panel')
ap.add_argument('--unarmed-ckpt', default='', help='a second checkpoint: it moves a panel while that panel is unarmed (the unarmed reach expert under --holstered, as the student is to hand over)')
ap.add_argument('--scene', default='', help="S:YAW,... a panel, with --holstered 1, --arms pistol, --gait-ckpt, --unarmed-ckpt and --armed-ckpt: a patrol. It walks unarmed at its --speeds S seconds (the gait expert, its stage's settings), stops and turns to a threat YAW degrees to its right, draws from --holster-at (the unarmed expert to the holster, the checkpoint itself until both hands are on the pistol) and is asked to shoot at the threat (the armed expert)")
ap.add_argument('--hits', default='', help="--scene: T:part:PCT a panel, / between several: at T seconds a bullet from the threat hits that part (legL, legR, armL, armR, trunk): its joints at PCT percent of their strength from then (the env's weaken), a knock of 0.2 m/s along the bullet's way on the pelvis (a leg) or the chest, a red mark on it")
ap.add_argument('--holster-at', default='0.24:-0.05:0', help='--scene: the holster, right:up:ahead of the pelvis, m')
ap.add_argument('--gait-ckpt', default=''); ap.add_argument('--armed-ckpt', default='')
ap.add_argument('--reload', type=int, default=0, help="1, with --arms and --picks: a panel's points are a reload, asked once in turn, each as the one before is reached (or 3 s on): the magazine well (the magazine let go: it falls from the gun), the pouch (a new one in the hand), the well (it goes in), then the rest (the charging handle, pulled). The magazines are drawn")
ap.add_argument('--holstered', type=int, default=0, help="1, with --arms and --picks: a pistol panel starts with the pistol in its holster (drawn at the panel's first R:P point) and the hands empty; a right hand's request there by an unarmed walker, reached, puts the pistol in the hand (the draw: the env's _take), and by an armed one leaves it in the holster (the env's arm none)")
ap.add_argument('--carried', type=int, default=0, help="1, with --arms: the gun carried lowered throughout, no shot asked for (the gait expert's armed: the env's carry)")
ap.add_argument('--reach-r', type=float, default=0.08, help='--reload: the palm within this of a point (m), a fifth of a second, counts as reached')
ap.add_argument('--bezier', type=float, default=0.0, help="--reload: seconds; the leg from the last point on the chest to the gun's point after it is a curve the asked point moves along in that time (eased), not a jump")
ap.add_argument('--bezier-ctl', default='0.10:-0.06:-0.10:-0.04', help='--bezier: how far the curve leaves the chest point upward (m), and where it comes to the gun point from: right:up:ahead of it (m)')
ap.add_argument('--mag-tip', type=int, default=0, help="1, with --bezier: the magazine is drawn as the hand holds it, and the curve's end moves so that its top comes to the gun's front lip")
ap.add_argument('--mag-phys', type=int, default=0, help="1, with --reload, --bezier and GUN=kv47: the magazines are bodies (the env's mags). The old one is unlatched and pinned to the palm when the hand reaches it, hinged on the gun's front lip, and let go rocked out; the new one is welded in the hand from the pouch, caught on the lip when its top comes within --mag-catch of it (the hinge), and latched when rocked home")
ap.add_argument('--mag-catch', type=float, default=0.05)
ap.add_argument('--patrol', default='', help="DIST:SPEED:SIDE, one panel, with --arms rifle, GUN=kv47, --gait-ckpt, --armed-ckpt, --reload, --picks, --bezier and --mag-phys: it runs DIST m at SPEED to a corner open on SIDE (the gait expert, the rifle carried), stops behind it, peeks and shoots 30 rounds (the armed expert), goes back behind it, reloads (the checkpoint given), picks the dropped magazine up off the floor and puts it in the pouch on its chest")
ap.add_argument('--w', type=int, default=480)
ap.add_argument('--cam', default='', help="eyes: the view from the walker's own eyes (a camera on the head, between them), as a player's first person; FOV=degrees (85)")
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
leans = [float(x) for x in a.leans.split(',')] if a.leans else []
weak = [(w.split(':') + ['0'])[:4] for w in a.weak.split(',')] if a.weak else []
picks = [[y.split(':') for y in x.split('/')] for x in a.picks.split(',')] if a.picks else []
covers = a.cover.split(',') if a.cover else []
K = max(len(speeds), len(depths), len(pushes), len(arms), len(leans), len(weak), len(picks), len(covers))
if len(speeds) < K: speeds = speeds + [speeds[-1]] * (K - len(speeds))
env = WalkGpuEnv(n=K, graphs=False, stage=stage, terrain=bool(tiles), stock=bool(a.stock), mags=bool(a.mag_phys))  # (flat panels on the flat: a terrain env puts each on a tile, off the drawn floor)
env.set_stage(stage, assist)
env.like(s['stage'])
from . import gunset; G = gunset.fix(env, s['stage']); print('gun:', G or 'the old one')
if not a.freearm: env.st = dict(env.st, freearm=False)
if a.carried: env.st = dict(env.st, carry=1.0)
if not covers: env.st = dict(env.st, covshare=0.0)  # (no cover asked for: none given by the reset. armed1's and armed2's clips had a panel sent to cover no one drew: it turned to the threat and stood)
if tiles:
    env.hold = True; env.free_turn = bool(a.keep_facing or a.face or a.yaws)  # (those steer it themselves: not the env's turn across the tile)
    env.kind[:] = torch.tensor([k for k, _ in tiles], device='cuda'); env.level[:] = torch.tensor([l for _, l in tiles], device='cuda')
if a.retarget: env.aim_yaw, env.aim_pitch = (float(x) * math.pi / 180 for x in a.retarget.split(':')[1:3])  # (and any aim the env draws itself: one gone more than 80 degrees round)
agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); agent.load_state_dict(s['agent'])
norm = TorchNorm(s['obs'], 'cuda'); norm.load(s['norm'])
if a.unarmed_ckpt:
    s2 = torch.load(a.unarmed_ckpt, map_location='cuda', weights_only=False); agent2 = Agent(s2['obs'], s2['act'], s2['priv'], s2['hidden'], s2['critic_hidden'], 0.1).cuda(); agent2.load_state_dict(s2['agent'])
    norm2 = TorchNorm(s2['obs'], 'cuda'); norm2.load(s2['norm'])
def load2(pth):
    s_ = torch.load(pth, map_location='cuda', weights_only=False); ag_ = Agent(s_['obs'], s_['act'], s_['priv'], s_['hidden'], s_['critic_hidden'], 0.1).cuda(); ag_.load_state_dict(s_['agent'])
    n_ = TorchNorm(s_['obs'], 'cuda'); n_.load(s_['norm']); return s_, (lambda o: ag_.actor(n_(torch.nn.functional.pad(o, (0, max(0, s_['obs'] - o.shape[1])))[:, :s_['obs']])))  # (inputs its stage has not: zeros, as it trained)
if a.patrol:
    PT = a.patrol.split(':'); PD, PV, PSD = float(PT[0]), float(PT[1]), (-1.0 if PT[2] == 'left' else 1.0); sG, actG = load2(a.gait_ckpt); sA, actA = load2(a.armed_ckpt)
    fx_ = lambda st_: dict(st_, hurt=st_.get('hurt') or 1e-12, guns=True)  # (as gunset.fix: the gun's inputs fed)
    ST_R = env.st; ST_G = fx_(dict(STAGES[sG['stage']], covshare=0.0, armed=1.0, carry=1.0)); ST_A = fx_(dict(STAGES[sA['stage']], armed=1.0)); PA = dict(ph='run', t0=0, shots=0, log=[(0, 'running to the corner')])
    if len(PT) > 3:  # (DIST:SPEED:SIDE:CROUCH: behind the corner and out of it at this crouch depth, not the stage's 0 hidden and 0.24-0.40 out)
        tell0_ = env._cover_tell
        def tell_():
            tell0_()
            if PA['ph'] in ('hide', 'shoot', 'back'): env.depth[:] = float(PT[3])
        env._cover_tell = tell_
if a.scene:
    SCN = [[float(x) for x in c.split(':')] for c in a.scene.split(',')]; sG, actG = load2(a.gait_ckpt); sA, actA = load2(a.armed_ckpt); HAT = [float(x) for x in a.holster_at.split(':')]
    HITS = [[(float(h.split(':')[0]), h.split(':')[1], float(h.split(':')[2])) for h in x.split('/') if h] for x in a.hits.split(',')] if a.hits else [[] for _ in range(K)]
    HITB = dict(legL=('thighL', (0.0, -0.2, 0.0)), legR=('thighR', (0.0, -0.2, 0.0)), armL=('uarmL', (0.0, -0.12, 0.0)), armR=('uarmR', (0.0, -0.12, 0.0)), trunk=('chest', (0.0, 0.12, -0.13)))
    ST_R = env.st; ST_G = dict(STAGES[sG['stage']], covshare=0.0); SC = dict(ph=0, t1=0, shots=[0] * K, drawn=[None] * K, first=[None] * K)
if env.st.get('getup'): env.plevel[:] = 1.0; env.hold = True  # (getting up: no lift)
obs = env.reset()
_u, _, _vt = np.linalg.svd(np.array([[-0.81, -0.23, -0.54], [-0.31, -0.62, 0.72], [-0.5, 0.75, 0.43]]) + np.array([[-0.47, 0.24, -0.85], [-0.77, -0.59, 0.25], [-0.44, 0.77, 0.46]]))
GRIP = _u @ _vt  # (--mag-tip: the magazine's turn in the left hand's frame, held by its middle in the palm: midway between how reach18's hand met it in the pouch and at the gun's lip, 35 degrees apart)
env.pick_auto = False; PK = []; GOT = [0] * K; RL = dict(seq=[0] * K, nxt=[60] * K, due=[0] * K, ev=[[] for _ in range(K)], rel=[None] * K, hg=[{} for _ in range(K)])
if a.patrol: RL['t0'] = -1
if a.reload: env.reach_r = a.reach_r; env.reach_ra = a.reach_r; print('a point counts as reached within, m:', a.reach_r)
# (facing -z, the camera's right; told a fixed speed, no turning)
YAWS = torch.tensor([float(x) * math.pi / 180 for x in a.yaws.split(',')] if a.yaws else [0.0] * K, device='cuda')
def place(i):
    """Panels i (a mask) set facing their yaw, and at --start-z of their tile."""
    if env.st.get('getup'): return  # (getting up: left as dropped, any way up)
    env.qpos[i, 3:7] = torch.stack([(YAWS / 2).cos(), torch.zeros_like(YAWS), (YAWS / 2).sin(), torch.zeros_like(YAWS)], -1)[i]
    if tiles and a.start_z is not None:
        g0 = env._ground(env.qpos[:, 0:1], env.qpos[:, 2:3])[:, 0]; z1 = env.T.origin[env.tile, 1] + a.start_z
        g1 = env._ground(env.qpos[:, 0:1], z1[:, None])[:, 0]
        env.qpos[i, 1] = (env.qpos[:, 1] + g1 - g0)[i]; env.qpos[i, 2] = z1[i]
place(torch.ones(K, dtype=torch.bool, device='cuda'))
if not tiles and not env.st.get('getup'): env.qpos[:, 0] = 0; env.qpos[:, 2] = 0
CM = torch.tensor(cmds if cmds else [[v, 0.0, 0.0] for v in speeds], device='cuda')
def hold():
    env.cmd[:] = CM; env.still[:] = (CM.abs().sum(-1) == 0).float()
    env.freq[:] = env.stride(CM); env.tcmd[:] = 10 ** 6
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
    env.freq[:] = env.stride(torch.cat([CM[:, :2], env.cmd[:, 2:3]], -1))
def arm(idx):
    """Each panel's weapon and aim (the aim set off the way it faces now)."""
    if not arms: return
    for i in idx:
        w, ya, pa = arms[i][0], float(arms[i][1]) * math.pi / 180, float(arms[i][2]) * math.pi / 180
        x5 = a.arms.split(',')[i].split(':')[4:5]; env.arm([i], w, kg=float(x5[0]) if x5 else None, recoil=float(arms[i][3]) / env.kick if arms[i][3] else None)  # (a 4th number: a shot's impulse, N s; a 5th: the gun's mass, kg)
        if a.holstered and w == 'pistol': env.arm([i], 'none')
        _, yq = env._heading()
        env.aimw[i] = qrot(yq[i:i + 1], torch.tensor([[math.sin(ya) * math.cos(pa), math.sin(pa), -math.cos(ya) * math.cos(pa)]], device='cuda'))[0]
        TGT[i] = env.aimw[i]
    if covers:  # (each panel's cover, set against its aim)
        ii = torch.tensor(list(idx), device='cuda', dtype=torch.long)
        if ii.numel():
            env._cover_new(ii)
            env.cov_kind[ii] = torch.tensor([dict(left=1, right=1, low=2, none=0)[covers[i]] for i in ii.tolist()], device='cuda')
            sd = torch.tensor([-1.0 if covers[i] == 'left' else 1.0 for i in ii.tolist()], device='cuda'); env.cov_edge[ii] = env.cov_edge[ii].abs() * sd; env.cov_side[ii] = sd
    env.taim[:] = 10 ** 6
hold(); arm(range(K)); EXPO = [[0.0, 0, 0.0, 0, 0] for _ in range(K)]
if a.face and arms: face()
obs = env._observe(noise=False)
T = int(a.seconds / DT)
qs, aws, falls, wants, fires = [], [], [0] * K, [], []; PIS = []
shoot = bool(arms) and bool(env.st.get('shoot'))
fired = torch.zeros(K, dtype=torch.bool, device='cuda')
LIVE = []; STR = [1.0] * K; FELL = [None] * K; MOVE = 1.0; RG = torch.Generator(device='cuda'); RG.manual_seed(3); DRIFT = [torch.zeros(K, device='cuda'), torch.zeros(K, device='cuda')]; OFFL = [torch.zeros(K, device='cuda'), torch.zeros(K, device='cuda')]; OFFI = [torch.zeros(K, 3, device='cuda'), torch.zeros(K, 3, device='cuda')]
with torch.no_grad():
    for t in range(T):
        if t == 0: print('crouch depth and lean each panel was left with from its reset (now set to 0 unless told):', [round(float(x), 2) for x in env.depth], [round(float(x), 2) for x in env.lean])
        if not covers: env.depth[:] = torch.tensor(depths, device='cuda') if depths else 0.0
        if picks: env.depth[:] = torch.where(env.pick, env.pick_depth, env.depth)  # (the crouch told with a low item)
        if not leans and not covers: env.lean[:] = 0.0
        if leans: env.lean[:] = torch.tensor(leans, device='cuda') * (1.0 if not a.corner or 30 <= t % 300 < 258 else 0.0)
        T_NOW[0] = t
        for i, (wp_, pc, at, ov) in enumerate(weak):
            if wp_ != 'none': STR[i] = 1 - (1 - float(pc) / 100) * min(1.0, max(0.0, (t * DT - float(at)) / max(float(ov), 1e-6))); env.weaken(i, wp_, STR[i])
        if cmds and not tiles: hold()
        if a.carry:
            cs_, cm_ = (float(x) for x in a.carry.split(':')); ph = (t * DT) % (cs_ + cm_); MOVE = 1.0 if ph >= cs_ else 0.0
            env.cmd[:, :2] = CM[:, :2] * MOVE; env.still[:] = (env.cmd.abs().sum(-1) == 0).float()
        if a.face and arms: face()
        if a.follow_line:
            if t == 0:
                zz = torch.zeros_like(YAWS); f0 = torch.stack([-YAWS.sin(), zz, -YAWS.cos()], -1); r0 = torch.stack([YAWS.cos(), zz, -YAWS.sin()], -1)  # (the way it was set facing: the bodies' poses aren't worked out yet)
                LD = CM[:, 0:1] * f0 + CM[:, 1:2] * r0; LV = LD.norm(dim=-1, keepdim=True); LU = LD / LV.clamp_min(1e-6); LP = env.qpos[:, 0:3].clone() * torch.tensor([1.0, 0.0, 1.0], device='cuda')
            dp = env.qpos[:, 0:3] * torch.tensor([1.0, 0.0, 1.0], device='cuda') - LP; off = dp - (dp * LU).sum(-1, keepdim=True) * LU
            OFFL[0] = torch.maximum(OFFL[0], off.norm(dim=-1)); OFFL[1] += off.norm(dim=-1) / T
            # (back toward it: 2.5 m/s a metre off, and what it has stayed off summed, 1 m/s a metre-second: a rifle's kicks push a side-stepper
            # steadily back, and the walker gives less of a speed than it is told; no more than 0.8 m/s in all)
            OFFI[0] = (OFFI[0] + off * DT).clamp(-0.5, 0.5); doff = (off - OFFI[1]) / DT if t else torch.zeros_like(off); OFFI[1] = off.clone()
            back = -2.5 * off - 1.0 * OFFI[0] - 0.3 * doff;  # (a PID on where it is off the line; a panel told no speed: on where it stood)
            bn = back.norm(dim=-1, keepdim=True); back = back * (0.8 / bn.clamp_min(1e-6)).clamp(max=1.0)
            wv = LU * LV * MOVE + back; yq1 = env._heading()[1]
            cf = (wv * qrot(yq1, torch.tensor([0.0, 0.0, -1.0], device='cuda').expand(K, 3))).sum(-1); cs = (wv * qrot(yq1, torch.tensor([1.0, 0.0, 0.0], device='cuda').expand(K, 3))).sum(-1)
            sc = torch.hypot(cf / torch.where(cf > 0, 1.2, 0.8), cs / 0.6).clamp_min(1.0)  # (inside what training tells: 1.2 ahead, 0.8 back, 0.6 sideways)
            env.cmd[:, 0] = cf / sc; env.cmd[:, 1] = cs / sc
        if True:
            fw = qrot(env._heading()[1], torch.tensor([0.0, 0.0, -1.0], device='cuda').expand(K, 3)); yh = torch.atan2(fw[:, 0], -fw[:, 2]) + YAWS
            yh = (yh + math.pi) % (2 * math.pi) - math.pi; DRIFT[0] = torch.maximum(DRIFT[0], yh.abs()); DRIFT[1] += yh.abs() / T
            if a.keep_facing: env.cmd[:, 2] = CM[:, 2] + torch.where(yh.abs() < 0.03, torch.zeros_like(yh), (3.0 * yh).clamp(-1.5, 1.5)); env.still[:] = (env.cmd.abs().sum(-1) == 0).float()
        if pushes and t >= 120 and (t - 120) % 180 == 0 and (not weak or t == 120):
            dv = torch.tensor([[float(m) * x for x in DIRS[dr]] for _, dr, m in pushes], device='cuda')
            env.shove(torch.arange(K, device='cuda'), dv, torch.tensor([BODIES.index(b) for b, _, _ in pushes], device='cuda'), torch.full((K,), 6, device='cuda'))
        if a.retarget and arms and t and t % int(float(a.retarget.split(':')[0]) / DT) == 0:
            ry, rp = (float(x) * math.pi / 180 for x in a.retarget.split(':')[1:3])
            ya = (torch.rand(K, device='cuda', generator=RG) * 2 - 1) * ry; pa = (torch.rand(K, device='cuda', generator=RG) * 2 - 1) * rp
            env.aimw[:] = qrot(env._heading()[1], torch.stack([ya.sin() * pa.cos(), pa.sin(), -ya.cos() * pa.cos()], -1)); TGT[:] = env.aimw
        if shoot:  # (a shot asked for from 1 s to 4 s of every 5, within 3 degrees)
            env.want[:] = env.armed & (60 <= t % 300 < 240); env.tol[:] = 0.05; env.twant[:] = 10 ** 6
            if not a.carry:  # (the gun up: left to the env it was lowered at random, a shot labelled asked for over it; --lower: told down from 5.5 s to 9.5 s of every 10, no shot asked for then)
                up = not (a.lower and 330 <= t % 600 < 570); env.ready[:] = up; env.tready[:] = 10 ** 6; env.want[:] = env.want & up
            env.want[:] = env.want & ~(env.pick | env.hand_off | env.draw)  # (no shot asked for with a reach, or until the hand is back)
        if a.carry:
            ry, rp = ((float(x) * math.pi / 180 for x in a.retarget.split(':')[1:3]) if a.retarget else (0.7, 0.17))
            if MOVE:  # (carrying it: no shot asked for, the aim straight ahead)
                env.aimw[:] = qrot(env._heading()[1], torch.tensor([0.0, 0.0, -1.0], device='cuda').expand(K, 3))
            elif round(ph / DT) % 150 == 0:
                ya = (torch.rand(K, device='cuda', generator=RG) * 2 - 1) * ry; pa = (torch.rand(K, device='cuda', generator=RG) * 2 - 1) * rp
                env.aimw[:] = qrot(env._heading()[1], torch.stack([ya.sin() * pa.cos(), pa.sin(), -ya.cos() * pa.cos()], -1))
            env.want[:] = env.armed & (not MOVE) & (ph >= 0.7); env.twant[:] = 10 ** 6; TGT[:] = env.aimw
            if s['obs'] >= 299: env.ready[:] = not MOVE  # (a checkpoint with the ready input, stage 12: the gun lowered while it moves)
        if a.then and a.face:
            since = torch.where(FACED >= 0, t * DT - FACED, torch.full_like(FACED, -1.0))
            env.depth[:] = (since >= 0).float(); env.want[:] = env.armed & (since >= 1.5)
        def rl_ask(i):  # (the reload's next point, asked of panel i)
            h = picks[i][RL['seq'][i]]; mk = torch.zeros(K, dtype=torch.bool, device='cuda'); mk[i] = True
            env.ask_reach(mk, torch.full((K,), -1.0 if h[0] == 'L' else 1.0, device='cuda'), torch.full((K,), 1 if h[1] == 'C' else 2 if h[1] == 'G' else 0, device='cuda'), torch.tensor([[float(h[2]), float(h[3]), -float(h[4])]] * K, device='cuda'), secs=3.0)
            RL['due'][i] = t + int(3.0 / DT)
        if a.mag_phys and picks and a.reload and t == 0:  # (the old magazine seated and latched; the new one welded on the chest where its pouch is drawn)
            MG = [dict(st0='in', st1='pouch', log=[]) for _ in range(K)]
            for i in range(K):
                ix = torch.tensor([i], device='cuda'); env.mag_seat(0, ix); h = next(h_ for h_ in picks[i] if h_[1] == 'C'); cb = env.bid['chest']; cq = env.xquat[ix, cb]
                env.mag_put(1, ix, env.xpos[ix, cb] + qrot(cq, torch.tensor([[float(h[2]), float(h[3]) + 0.01, -float(h[4]) + 0.03]], device='cuda') - torch.tensor([MAGC], device='cuda')), cq); env.mag_weld(1, 'pouch', ix, True)
        if picks and a.reload and t == RL.get('t0', 60):
            for i in range(K): rl_ask(i)
            obs = env._observe(noise=False)
        if picks and not a.reload and t >= 60 and (t - 60) % int(a.pick_every / DT) == 0:
            pn = [h[((t - 60) // int(a.pick_every / DT)) % len(h)] for h in picks]
            hd = torch.tensor([-1.0 if h[0] == 'L' else 1.0 for h in pn], device='cuda'); onb = torch.tensor([h[1] in ('P', 'C', 'G') for h in pn], device='cuda')
            if bool((~onb).any()): env.ask_pick(~onb, hd, torch.tensor([[0.0, 1.0, -0.3] if h[1] in ('P', 'C', 'G') else [float(h[1]), float(h[2]), -float(h[3])] for h in pn], device='cuda'), secs=min(5.0, a.pick_every - 0.5))
            if bool(onb.any()):  # (hand:P|C:right:up:ahead: a point on the pelvis or the chest, in its frame)
                env.ask_reach(onb, hd, torch.tensor([1 if h[1] == 'C' else 2 if h[1] == 'G' else 0 for h in pn], device='cuda'), torch.tensor([[float(h[2]), float(h[3]), -float(h[4])] if h[1] in ('P', 'C', 'G') else [0.0, 0.0, 0.0] for h in pn], device='cuda'), secs=min(4.0, a.pick_every - 0.5))
            obs = env._observe(noise=False)
        if covers: env._cover_tell()
        if a.patrol:
            _, yq_ = env._heading(); env.tcmd[:] = 10 ** 6; env.taim[:] = 10 ** 6; env.twant[:] = 10 ** 6; ZK = torch.zeros(K, device='cuda'); pos = env.qpos[:, 0:3]
            if t == 0:  # (the corner: DIST ahead of where it starts, the wall 1 m past the place to stand, its edge 26 cm to the open side; the threat 12 m on)
                f0 = qrot(yq_, torch.tensor([[0.0, 0.0, -1.0]], device='cuda').expand(K, 3)); o = pos.clone(); o[:, 1] = 0.0; o = o + f0 * PD
                PA['f0'] = f0; PA['o'] = o; PA['T'] = o + torch.tensor([0.0, 1.3, 0.0], device='cuda') + f0 * 12.0
            env.t.clamp_(max=900)  # (the env ends an episode at 20 s and draws a new one: the patrol is one take)
            for _w in ('hurt_h', 'hurt_b', 'weak_h', 'weak_b', 'bel_h', 'bel_b', 'hurt_leg'): getattr(env, _w).fill_(1.0)  # (nobody hurt: the stage's reset wounds 3 in 10, and the patrol's walker had drawn a trunk at half strength: it ran and stood sagging back, the head 30-45 degrees up, in every patrol clip before this)
            f0, o = PA['f0'], PA['o']  # (the corner and the threat kept as they were set: a reset or a new aim of the env's draws its own)
            env.cov_kind[:] = 1; env.cov_side[:] = PSD; env.cov_edge[:] = PSD * 0.26; env.cov_d[:] = 1.0; env.cov_top[:] = 1.4; env.cov_o[:] = o; env.cov_f[:] = f0; env.cov_n[:] = 0.0; env.cov_T[:] = PA['T']; left = ((o - pos) * f0).sum(-1); ph = PA['ph']; now = round(t * DT, 2); ix0 = torch.arange(K, device='cuda')
            def go(nm, txt): PA['ph'] = nm; PA['t0'] = t; PA['log'].append((now, txt))
            if ph == 'run':
                env.st = ST_G; to = (o - pos) * torch.tensor([1.0, 0.0, 1.0], device='cuda'); to = torch.where((left > 1.5)[:, None], to / to.norm(dim=-1, keepdim=True).clamp_min(1e-6), f0)
                v_ = qrot(qconj(yq_), to); err = -torch.atan2(v_[:, 0], -v_[:, 2]); sp = (left * 1.3).clamp(0.4, PV)
                env.cmd[:] = torch.stack([sp, ZK, (2.0 * err).clamp(-1.5, 1.5)], -1); env.still[:] = 0.0; env.freq[:] = env.stride(env.cmd); env.want[:] = False; env.depth[:] = 0.0; env.lean[:] = 0.0
                aim_ = f0; env.ready[:] = False; env.tready[:] = 10 ** 6  # (the gait expert's carry: not ready, as it trained; the line above had told it ready with an aim, and it ran with the rifle up, leaning back, the head 45 degrees up)
                if float(left[0]) < 0.3: go('hide', 'behind the corner')
            else: aim_ = PA['T'] - (pos + torch.tensor([0.0, 0.45, 0.0], device='cuda')); aim_ = aim_ / aim_.norm(dim=-1, keepdim=True)
            env.aimw[:] = aim_; TGT[:] = aim_; ph = PA['ph']
            if ph in ('hide', 'shoot', 'back'):
                env.st = ST_A; env.want[:] = env.armed & (ph == 'shoot'); env.ready[:] = True; env.tready[:] = 10 ** 6; env.tol[:] = 0.05; env._cover_tell()
                if ph == 'hide' and t - PA['t0'] > 90: go('shoot', 'out to shoot')
                elif ph == 'shoot' and (PA['shots'] >= 30 or t - PA['t0'] > 600): go('back', f"back behind it, {PA['shots']} shots")
                elif ph == 'back' and t - PA['t0'] > 75: go('reload', 'reloading'); RL['t0'] = t + 1
            if PA['ph'] == 'lower':  # (the gait expert, standing: its carry, the gun lowered in both hands)
                env.cov_kind[:] = 0; env.st = ST_G; env.cmd[:] = 0.0; env.still[:] = 1.0; env.freq[:] = env.stride(env.cmd); env.lean[:] = 0.0; env.depth[:] = 0.0; env.want[:] = False; env.ready[:] = False; env.tready[:] = 10 ** 6  # (the env ends an episode at 20 s: keep the clip under it)
            if PA['ph'] in ('reload', 'wait', 'pickup', 'stow', 'done'):
                env.cov_kind[:] = 0  # (the reach expert has seen no cover: told of none)
                env.st = ST_R; env.cmd[:] = 0.0; env.still[:] = 1.0; env.freq[:] = env.stride(env.cmd); env.lean[:] = 0.0; env.want[:] = False; env.ready[:] = True; env.tready[:] = 10 ** 6; env.depth[:] = torch.where(env.pick, env.pick_depth, ZK)
                busy = bool((env.pick | env.hand_off | env.draw)[0]); mb0 = env.bid['mag0']
                if PA['ph'] == 'reload' and RL['seq'][0] >= len(picks[0]) and not busy and t - PA['t0'] > 90:  # (the dropped magazine: where it lies, from the pelvis in the heading's frame)
                    go('wait', 'reloaded')  # (the magazine off the floor: not with reach18 or reach19, see WALK_DESIGN)
                if PA['ph'] == 'wait' and t - PA['t0'] > 45: go('lower', 'rifle lowered')
                if PA['ph'] == 'pickup' and PA.get('got'):
                    env.mag_weld(0, 'grip', ix0, True); hC = next(h_ for h_ in picks[0] if h_[1] == 'C'); PA['got'] = False
                    env.ask_reach(torch.ones(K, dtype=torch.bool, device='cuda'), -torch.ones(K, device='cuda'), torch.ones(K, dtype=torch.long, device='cuda'), torch.tensor([[float(hC[2]), float(hC[3]) + 0.06, -float(hC[4])]], device='cuda').expand(K, 3).contiguous(), secs=5); go('stow', 'picked up; to the pouch')
                elif PA['ph'] == 'pickup' and not bool(env.pick[0]) and t - PA['t0'] > 30: go('done', 'not picked up')
                elif PA['ph'] == 'stow' and PA.get('got'): env.mag_weld(0, 'grip', ix0, False); env.mag_weld(0, 'pouch', ix0, True); PA['got'] = False; go('done', 'in the pouch')
                elif PA['ph'] == 'stow' and not bool(env.pick[0]) and t - PA['t0'] > 30: go('done', 'not put away (still in the hand)')
            obs = env._observe(noise=False)
        if a.scene:
            _, yq_ = env._heading()
            if t == 0:
                ya_ = torch.tensor([c[1] * math.pi / 180 for c in SCN], device='cuda'); THR = qrot(yq_, torch.stack([ya_.sin(), torch.zeros_like(ya_), -ya_.cos()], -1)); env.st = ST_G
            v_ = qrot(qconj(yq_), THR); err = -torch.atan2(v_[:, 0], -v_[:, 2]); env.tcmd[:] = 10 ** 6; env.taim[:] = 10 ** 6; env.aimw[:] = THR; TGT[:] = THR
            for i in range(K):
                for ht, hp, hc in HITS[i]:
                    if int(ht / DT) == t:
                        env.weaken(i, hp, hc / 100); ii = torch.tensor([i], device='cuda')
                        env.shove(ii, qrot(qconj(yq_[i:i + 1]), -0.2 * THR[i:i + 1]), torch.tensor([0 if hp.startswith('leg') else 1], device='cuda'), torch.tensor([3], device='cuda'))
                        print(f'panel {i}: hit at {ht} s, {hp} at {hc:.0f}%')
            if SC['ph'] == 0:
                walk = torch.tensor([t * DT < c[0] for c in SCN], device='cuda')
                env.cmd[:] = torch.where(walk[:, None], CM, torch.stack([torch.zeros_like(err), torch.zeros_like(err), torch.where(err.abs() < 0.05, torch.zeros_like(err), (2.0 * err).clamp(-1.5, 1.5))], -1))
                env.still[:] = (env.cmd.abs().sum(-1) == 0).float(); env.freq[:] = env.stride(env.cmd); env.want[:] = False
                if not bool(walk.any()) and (bool((err.abs() < 0.2).all()) and float(env.qvel[:, [0, 2]].norm(dim=-1).max()) < 0.3 or t * DT > max(c[0] for c in SCN) + 6):
                    SC['ph'] = 1; SC['t1'] = t; env.st = ST_R; print('facing the threat at', round(t * DT, 1), 's; off it, degrees:', [round(float(x) * 57.3) for x in err])
            if SC['ph'] == 1:
                env.cmd[:] = 0; env.still[:] = 1.0; env.freq[:] = env.stride(env.cmd)
                ask = ~env.armed & ~env.pick & ((t - SC['t1']) % 330 == 15)
                if bool(ask.any()): env.ask_reach(ask, torch.ones(K, device='cuda'), torch.zeros(K, dtype=torch.long, device='cuda'), torch.tensor([[HAT[0], HAT[1], -HAT[2]]], device='cuda').expand(K, 3).contiguous(), secs=5)
                env.ready[:] = True; env.tready[:] = 10 ** 6; env.tol[:] = 0.05; env.twant[:] = 10 ** 6; env.want[:] = env.armed & ~(env.pick | env.hand_off | env.draw)
            obs = env._observe(noise=False)
        CMD_IN, DEP_IN, LEAN_IN, WANT_IN = env.cmd.clone(), env.depth.clone(), env.lean.clone(), env.want.clone()  # (what it is told this decision: the labels)
        HB = env.pick & env.holst; DR = env.pick & env.pick_body & ~env.armed & (env.pick_hand > 0)
        if obs.shape[1] < s['obs']: obs = torch.nn.functional.pad(obs, (0, s['obs'] - obs.shape[1]))  # (--scene, the gait's stage: fewer inputs)
        act = agent.actor(norm(obs[:, :s["obs"]]))
        if a.unarmed_ckpt: act = torch.where(env.armed[:, None], act, agent2.actor(norm2(obs[:, :s2['obs']])))
        if a.patrol: act = actG(obs) if PA['ph'] in ('run', 'lower') else actA(obs) if PA['ph'] in ('hide', 'shoot', 'back') else act
        if a.scene:
            if SC['ph'] == 0: act = actG(obs)
            else: act = torch.where((env.armed & ~(env.pick | env.hand_off | env.draw))[:, None], actA(obs), act)
        obs, rew, done, info = env.step(act)
        if a.holstered:  # (the pistol into the holster, and out of it)
            gt = env.pick_got > 0
            for i in (gt & HB).nonzero().squeeze(-1).tolist(): env.arm([i], 'none'); env.hand_off[i] = False
            if bool((gt & DR).any()): env._take((gt & DR).nonzero().squeeze(-1))
            if bool((gt & (HB | DR)).any()): obs = env._observe(noise=False)
        if a.patrol:
            if PA['ph'] == 'shoot': PA['shots'] += int(info['fire'][0])
            from .mjgpu import qrot as _qr, qconj as _qc; _iy = _qc(env._heading()[1]); _pp = PA.setdefault('pit', {}).setdefault(PA['ph'], [0.0, 0.0, 0])  # (the pitch forward of chest and head, by phase)
            for _j, _b in enumerate(('chest', 'neck')):
                _u = _qr(_iy, _qr(env.xquat[:, env.bid[_b]], env.ey.expand(env.n, 3))); _pp[_j] += float(torch.rad2deg(torch.atan2(-_u[0, 2], _u[0, 1])))
            _pp[2] += 1; PA.setdefault('hp', []).append((PA['ph'], round(float(torch.rad2deg(torch.atan2(-_u[0, 2], _u[0, 1]))))))
            if os.environ.get('HC') and len(PA['hp']) % 30 == 0: print('HC', round(len(PA['hp']) * DT, 1), PA['ph'], 'head', PA['hp'][-1][1], 'cmd', [round(float(x), 2) for x in env.cmd[0]], 'ready', bool(env.ready[0]), 'want', bool(env.want[0]), 'pick', bool(env.pick[0]), 'depth', round(float(env.depth[0]), 2), 'aim y', round(float(env.aimw[0, 1]), 2), 'eq', [round(float(x), 1) for x in env.eq[0, :2]], flush=True)
            if PA['ph'] in ('pickup', 'stow') and bool(env.pick_got[0] > 0): PA['got'] = True
        if shoot: fired |= info['fire']
        if a.scene:
            for i in range(K):
                if bool(env.armed[i]) and SC['drawn'][i] is None: SC['drawn'][i] = round(t * DT, 1)
                if bool(info['fire'][i]):
                    SC['shots'][i] += 1
                    if SC['first'][i] is None: SC['first'][i] = round(t * DT, 1)
        if covers:
            for i in range(K):
                e = EXPO[i]; w_ = bool(WANT_IN[i]); e[0 if not w_ else 2] += float(env.cov_expo[i]); e[1 if not w_ else 3] += 1; e[4] += int(w_ and bool(env.cov_clear[i]))
        if a.mag_phys and picks and a.reload:
            rk0, _ = env.mag_rock(0); rk1, gap1 = env.mag_rock(1)
            for i in range(K):
                ix = torch.tensor([i], device='cuda'); g_ = MG[i]; k = RL['seq'][i]; ig_ = next(c for c, h_ in enumerate(picks[i]) if h_[1] == 'C'); ii_ = next(c for c, h_ in enumerate(picks[i]) if c > ig_ and h_[1:] == picks[i][0][1:])
                d0_, d1_ = math.degrees(float(rk0[i])), math.degrees(float(rk1[i])); now = round(t * DT, 2)
                if g_['st0'] == 'in' and k >= 1: env.mag_weld(0, 'latch', ix, False); env.mag_pin(0, 'lip', ix, True); env.mag_pin(0, 'ball', ix, True); g_['st0'] = 'rock'; g_['log'].append((now, 'old: unlatched, in the palm'))
                elif g_['st0'] == 'rock' and (d0_ > 24 or k >= 2): env.mag_pin(0, 'lip', ix, False); env.mag_pin(0, 'ball', ix, False); g_['st0'] = 'dropped'; g_['log'].append((now, f'old: let go, rocked {d0_:.0f} deg'))
                if g_['st1'] == 'hand': g_['near'] = min(g_.get('near', 9.0), float(gap1[i]))
                if g_['st1'] == 'pouch' and k >= ig_ + 1: env.mag_weld(1, 'pouch', ix, False); env.mag_weld(1, 'grip', ix, True); g_['st1'] = 'hand'; g_['log'].append((now, 'new: gripped'))
                elif g_['st1'] == 'hand' and float(gap1[i]) < a.mag_catch and g_['st0'] == 'dropped':
                    env.mag_weld(1, 'grip', ix, False); env.mag_pin(1, 'lip', ix, True); env.mag_pin(1, 'ball', ix, True); g_['st1'] = 'lip'; g_['log'].append((now, f"new: caught on the lip from {float(gap1[i]) * 100:.1f} cm, turned {math.degrees(2 * math.acos(min(1.0, abs(float((env.xquat[i, env.gun] * env.xquat[i, env.bid['mag1']]).sum()))))):.0f} deg from seated"))
                elif g_['st1'] == 'lip' and k >= ii_ and abs(d1_) < 4: env.mag_pin(1, 'lip', ix, False); env.mag_pin(1, 'ball', ix, False); env.mag_weld(1, 'latch', ix, True, exact=True); g_['st1'] = 'in'; g_['log'].append((now, f'new: latched from {d1_:.0f} deg out'))
                elif g_['st1'] == 'lip' and k > ii_: env.mag_seat(1, ix); g_['st1'] = 'in'; g_['log'].append((now, f'new: NOT rocked home, set there from {d1_:.0f} deg out'))
                # (the rocking legs: the point asked is the palm's own, turned about the lip: where it is pinned on the old magazine, 34 degrees out; where it is on
                # the new one, home, and half as far again. Each lasts until the magazine is let go or latched, 2.5 s at most)
                gq_ = env.xquat[i, env.gun]; LPt = torch.tensor(MAGLIP, device='cuda'); pg_ = qrot(qconj(gq_)[None], (env._palm()[i, 0] - env.xpos[i, env.gun])[None])[0]
                rx_ = lambda v, th: torch.stack([v[0], math.cos(th) * v[1] - math.sin(th) * v[2], math.sin(th) * v[1] + math.cos(th) * v[2]])
                if g_['st0'] == 'rock' and 'pin0' not in g_: g_['pin0'] = pg_.clone(); g_['tr0'] = t
                hold_ = False
                if g_['st0'] == 'rock' and k == 1 and bool(env.pick[i]): env.pick_anchor[i] = 2; env.pick_off[i] = LPt + rx_(g_['pin0'] - LPt, math.radians(34)); hold_ = t - g_['tr0'] < 150
                if g_['st1'] == 'lip' and k == ii_ and bool(env.pick[i]): g_.setdefault('tr1', t); home = LPt + rx_(pg_ - LPt, -float(rk1[i])); env.pick_anchor[i] = 2; env.pick_off[i] = pg_ + 1.5 * (home - pg_); hold_ = t - g_['tr1'] < 150
                if hold_: env.pick_near[i] = 0; RL['due'][i] = max(RL['due'][i], t + 90); env.tpick[i] = max(int(env.tpick[i]), 120); env._body_pts()
            for i in range(K):  # (the old magazine once let go: where its middle is and how fast, each decision)
                if MG[i]['st0'] == 'dropped': mb0 = env.bid['mag0']; v_ = env.mag_da[0]; MG[i].setdefault('fall', []).append((round(t * DT, 2), [round(float(x), 2) for x in env.xipos[i, mb0]], [round(float(x), 1) for x in env.qvel[i, v_:v_ + 3]], round(float(env.qvel[i, v_ + 3:v_ + 6].norm()), 1)))
        def bz_step(i):  # (--bezier: the leg from the last point on the chest to the first on the gun after it: the point asked moves along a curve)
            if True:
                k = RL['seq'][i]
                if 0 < k < len(picks[i]) and picks[i][k][1] == 'G' and picks[i][k - 1][1] == 'C' and bool(env.pick[i]):
                    t0 = RL.setdefault('bz', {}).setdefault((i, k), t); u = min(1.0, (t - t0) * DT / a.bezier); u = u * u * (3 - 2 * u)
                    v3 = lambda h, d=(0.0, 0.0, 0.0): torch.tensor([float(h[2]) + d[0], float(h[3]) + d[1], -float(h[4]) - d[2]], device='cuda')
                    cb = env.bid['chest']; gb_ = int(env.gun); cq, cx, gq, gx = env.xquat[i, cb], env.xpos[i, cb], env.xquat[i, gb_], env.xpos[i, gb_]
                    ing = lambda o: qrot(qconj(gq)[None], (cx + qrot(cq[None], o[None])[0] - gx)[None])[0]  # (a point of the chest's frame, in the gun's)
                    BZ = [float(x) for x in a.bezier_ctl.split(':')]
                    p0 = ing(v3(picks[i][k - 1])); p1 = ing(v3(picks[i][k - 1], (0.0, BZ[0], 0.0))); p3 = v3(picks[i][k]); p2 = v3(picks[i][k], (BZ[1], BZ[2], BZ[3]))
                    if a.mag_phys:  # (the curve's end: the palm moved by what the carried magazine's top lacks of the gun's front lip, as it is held now; caught, where the palm is)
                        LIPt = torch.tensor(MAGLIP, device='cuda'); mb1 = env.bid['mag1']; lipw = env.xpos[i, mb1] + qrot(env.xquat[i, mb1][None], LIPt[None])[0]; ctl_ = p2 - p3; pg_ = qrot(qconj(gq)[None], (env._palm()[i, 0] - gx)[None])[0]
                        er_ = LIPt - qrot(qconj(gq)[None], (lipw - gx)[None])[0]; I_ = RL.setdefault('bzI', {}).get(i, torch.zeros(3, device='cuda'))
                        if MG[i]['st1'] == 'hand' and u >= 1: I_ = I_ + 0.06 * er_; I_ = I_ * min(1.0, 0.2 / max(float(I_.norm()), 1e-6)); RL['bzI'][i] = I_  # (what it still lacks, added up: the hand stops some centimetres short of any point it is told)
                        p3 = pg_ + (er_ + I_ if MG[i]['st1'] == 'hand' else 0.0); p2 = p3 + ctl_
                    elif a.mag_tip:  # (the curve's end is where the palm must be for the carried magazine's top, held as the hand holds it now, to be at the gun's front lip)
                        hb2 = env.bid['handL']; hq = env.xquat[i, hb2]; LIPt = torch.tensor([0.0, -0.012, -0.158], device='cuda'); CENt = torch.tensor([0.0, -0.12, -0.235], device='cuda')
                        tipw = qrot(hq[None], (torch.tensor(GRIP, dtype=torch.float32, device='cuda') @ (LIPt - CENt))[None])[0]; ctl_ = p2 - p3  # (from the palm to the magazine's top, as held now)
                        p3 = LIPt - qrot(qconj(gq)[None], tipw[None])[0]; p2 = p3 + ctl_
                        RL['tip'] = round(float((gx + qrot(gq[None], LIPt[None])[0] - (env._palm()[i, 0] + tipw)).norm()) * 100, 1)
                    env.pick_anchor[i] = 2; env.pick_off[i] = (1 - u) ** 3 * p0 + 3 * (1 - u) ** 2 * u * p1 + 3 * (1 - u) * u * u * p2 + u ** 3 * p3
                    if u < 1 or (a.mag_phys and MG[i]['st1'] == 'hand' and (t - t0) * DT < a.bezier + 2.5): env.pick_near[i] = 0; RL['due'][i] = max(RL['due'][i], t + 90); env.tpick[i] = max(int(env.tpick[i]), 120)  # (a carried magazine: the leg lasts until its top is caught on the lip, 2.5 s at most)
                    env._body_pts()
                    RL.setdefault('bzp', []).append((t // 2, i, (gx + qrot(gq[None], env.pick_off[i][None])[0]).tolist()))
        if picks and a.reload:
            for i in range(K):
                k = RL['seq'][i]
                if k < len(picks[i]) and RL['nxt'][i] <= t and 0 <= RL.get('t0', 60) < t and (bool(env.pick_got[i] > 0) or t >= RL['due'][i]):
                    RL['ev'][i].append((t // 2, bool(env.pick_got[i] > 0), round(t * DT, 1), round(float(env.pick_d[i]) * 100, 1))); RL['seq'][i] += 1
                    if RL['seq'][i] < len(picks[i]):
                        rl_ask(i)
                        if a.bezier > 0: bz_step(i)
                        obs = env._observe(noise=False)  # (the next at once: the hand does not start back to the gun between)
        if picks and a.reload and a.bezier > 0:
            for i in range(K): bz_step(i)
        if picks:
            for i in range(K): GOT[i] += int(env.pick_got[i])
            if t % 2 == 0: PK.append((env.pick.cpu().numpy().copy(), env.pick_p.cpu().numpy().copy()))
        if done.any():
            for i in done.nonzero().squeeze(-1).tolist():
                if bool(info['fell'][i]):
                    falls[i] += 1
                    if FELL[i] is None: FELL[i] = (round(t * DT, 1), round(STR[i] * 100))
            place(done); hold(); arm(done.nonzero().squeeze(-1).tolist())
            obs = env._observe(noise=False)
        env.taim[:] = 10 ** 6
        if a.face and arms: face(); obs = env._observe(noise=False)  # (the aim as fed from here on)
        if t % 2 == 1 or not shoot: wants.append(env.want.cpu().numpy().copy()); fires.append(fired.cpu().numpy().copy()); fired.zero_()
        if t % 2 == 0: PIS.append(env.pistol.cpu().numpy().copy())
        if t % 2 == 0: LIVE.append((CMD_IN.cpu().numpy().copy(), DEP_IN.cpu().numpy().copy(), LEAN_IN.cpu().numpy().copy(), WANT_IN.cpu().numpy().copy(), list(STR), env.ready.cpu().numpy().copy())); qs.append(env.qpos.cpu().numpy().copy()); aws.append((TGT if a.face and arms else env.aimw).cpu().numpy().copy())

if a.patrol: env.cov_kind[:] = 1  # (drawn to the end)
# ---- render: the walker's model with a checkered floor and a camera beside the pelvis, following it
xml = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'mujoco', 'walker_hip.xml' if env.hip else 'walker.xml')).read()
if tiles: xml = env.T.xml(xml)
xml = xml.replace('<worldbody>', '''<asset><texture name="grid" type="2d" builtin="checker" rgb1=".32 .34 .37" rgb2=".24 .25 .28" width="512" height="512"/>
<material name="grid" texture="grid" texrepeat="60 60" reflectance="0"/></asset>
<visual><headlight ambient=".45 .45 .45" diffuse=".6 .6 .6"/></visual>
<worldbody><light pos="0 6 4" dir="0 -1 -0.5" directional="true" castshadow="false"/>''', 1)
xml = xml.replace('<geom name="floor"', '<geom name="floor" material="grid"', 1)
xml = xml.replace('<body name="pelvis" pos="0 0.95 0"><freejoint name="root"/>',
                  '<body name="pelvis" pos="0 0.95 0"><freejoint name="root"/><camera name="side" mode="trackcom" pos="3.2 0.15 -0.4" xyaxes="0 0 -1 0 1 0"/><camera name="back" mode="trackcom" pos="0 0.1 3.8" xyaxes="1 0 0 0 1 0"/><camera name="close" mode="trackcom" pos="-1.9 0.05 -1.5" xyaxes="-0.565 0 0.825 0.036 0.999 0.025"/>', 1)
GUNBOX = '<geom type="box" size="0.02 0.04 0.2" pos="0 0 -0.12" mass="3" contype="0" conaffinity="0"/>'
assert GUNBOX in xml  # (the rifle drawn whole: the env's is its middle 40 cm; the stock to 15 cm behind the grip (STOCK), the barrel to the muzzle 65 cm ahead)
SB = (0.085, 0.165, 0.11, -0.43) if G == 'kv47' else (0.04, 0.115, 0.165, -0.485)  # (the KV-47: its butt 25 cm behind the origin, its muzzle 54 cm ahead)
xml = xml.replace(GUNBOX, GUNBOX + f'<geom type="box" size="0.016 0.035 {SB[0]}" pos="0 -0.015 {SB[1]}" mass="0.001" contype="0" conaffinity="0"/><geom type="box" size="0.009 0.009 {SB[2]}" pos="0 0.012 {SB[3]}" mass="0.001" contype="0" conaffinity="0"/>', 1)
MESHG = G in ('kv47', 'gm6'); MOFF = gunset.GM6['back'] if G == 'gm6' else 0.0
if MESHG:  # (the game's own KV-47, its default build: gym/gun_obj.mjs writes it from the baked parts; the magazine left out of a reload's clip, drawn by hand there)
    import json; gd = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'mujoco', 'guns'); parts = [p for p in json.load(open(os.path.join(gd, 'ak.json' if G == 'kv47' else 'gm6.json'))) ]; KVP = parts; fixed = lambda p: not (a.reload and ('_mag_' in p['file'] or ('_bolt_' in p['file'] and G == 'kv47')))  # (a reload's clip moves the magazine and the bolt itself)
    xml = xml.replace(old_gun := xml[xml.index(GUNBOX):xml.index('<site name="support"')], GUNBOX + ''.join(f'<geom type="mesh" mesh="kv{k}" pos="0 0 {MOFF}" rgba="{p["rgb"][0]} {p["rgb"][1]} {p["rgb"][2]} 1" mass="0.001" contype="0" conaffinity="0"/>' for k, p in enumerate(parts) if fixed(p)), 1)
    assert xml.count('<worldbody>') == 1; xml = xml.replace('<worldbody>', '<asset>' + ''.join(f'<mesh name="kv{k}" file="{os.path.join(gd, p["file"]).replace(os.sep, "/")}" inertia="shell"/>' for k, p in enumerate(parts)) + '</asset><worldbody>', 1)
if a.mag_phys:  # (the env's two magazines, drawn as the game's; the old one tinted)
    assert G == 'kv47'; xml = xml.replace('</worldbody>', ''.join(f'<body name="mag{j}"><freejoint name="mag{j}_j"/><geom type="box" size="0.001 0.001 0.001" mass="0.45" rgba="0 0 0 0" contype="0" conaffinity="0"/>' + ''.join(f'<geom type="mesh" mesh="kv{k}" rgba="{" ".join(str(c) for c in ((0.75, 0.3, 0.12) if j == 0 else p["rgb"]))} 1" mass="0.001" contype="0" conaffinity="0"/>' for k, p in enumerate(KVP) if '_mag_' in p['file']) + '</body>' for j in (0, 1)) + '</worldbody>', 1)
if a.patrol:  # (a camera behind the walker on the corner's open side, above, following it without turning)
    f_ = np.array(PA['f0'][0].tolist()); r_ = np.array([-f_[2], 0.0, f_[0]]); c_ = -f_ * 2.6 + r_ * PSD * 2.4 + np.array([0.0, 0.9, 0.0]); z_ = c_ / np.linalg.norm(c_); x_ = np.cross(np.array([0.0, 1.0, 0.0]), z_); x_ /= np.linalg.norm(x_); y_ = np.cross(z_, x_)
    assert xml.count('<freejoint name="root"/>') == 1; xml = xml.replace('<freejoint name="root"/>', f'<freejoint name="root"/><camera name="pat" mode="trackcom" pos="{c_[0]:.3f} {c_[1]:.3f} {c_[2]:.3f}" xyaxes="{x_[0]:.4f} {x_[1]:.4f} {x_[2]:.4f} {y_[0]:.4f} {y_[1]:.4f} {y_[2]:.4f}"/>', 1)
if a.cam == 'eyes':
    assert xml.count('<body name="neck" pos="0 0.3 0">') == 1; xml = xml.replace('<body name="neck" pos="0 0.3 0">', f'<body name="neck" pos="0 0.3 0"><camera name="eyes" fovy="{float(os.environ.get("FOV", 85))}" pos="0 0.2 -0.115" xyaxes="1 0 0 0 1 0"/>', 1)
m = mujoco.MjModel.from_xml_string(xml); ds = [mujoco.MjData(m) for _ in range(K)]
rs = [mujoco.Renderer(m, a.h, a.w) for _ in range(K)]  # (one each: a shared one smeared black wedges across panels)
sub_of = lambda b: [g for g in range(m.ngeom) if m.geom_bodyid[g] == m.body(b).id]
gun_g, pist_g = sub_of('gun'), sub_of('pistol'); GC = m.geom_rgba.copy()  # (each gun geom's own colour: the boxes dark, a mesh its part's)
for g_ in gun_g + pist_g:
    if m.geom_type[g_] != mujoco.mjtGeom.mjGEOM_MESH: GC[g_] = [0.12, 0.12, 0.14, 0.0 if MESHG and g_ in gun_g else 1.0]
if not arms:  # (nothing carried: neither gun drawn)
    m.geom_rgba[gun_g + pist_g, 3] = 0.0; m.site_rgba[:, 3] = 0.0
out = a.out or os.path.join(os.path.dirname(a.ckpt), f'walk_{"alone" if assist == 0 else "assist"}.mp4')
W = a.w * K
# (the captions: ffmpeg's drawtext, a tile each)
FONT = 'C\:/Windows/Fonts/arial.ttf' if os.name == 'nt' else '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'
help_ = f'assist {assist:.2f}' if assist > 0 else 'no help'
sub = [f'{KINDS[k]} level {l}' for k, l in tiles] if tiles else [help_] * K
if pushes: sub = [f'pushed {dr} {m} m/s at the {b}' for b, dr, m in pushes]
if depths: sub = [f'{x}, crouch {d:.1f}' for x, d in zip(sub, depths)]
if leans: sub = [f'{x}, lean {l:+.1f}' for x, l in zip(sub, leans)]
if arms: sub = [f'{w} aim {y} {p}' + (f', {k} N s a shot' if k else '') if w != 'none' else 'unarmed' for w, y, p, k in arms]
told = [f'told fwd {c[0]:g} side {c[1]:g} turn {c[2]:g}' for c in cmds] if cmds else [f'told {v:.1f} m/s' for v in speeds]
# (the labels: what each panel's model is told as it goes, ten times a second: forward, sideways (+ its right), turn (rad/s), crouch, lean, a shot asked for)
gunl = [(f'{w} {k} Ns' if k else w) if w != 'none' else 'unarmed' for w, y, p, k in arms] if arms else [''] * K
def rl_idx(i):  # (a reload's points: the first chest point is the pouch, the well's point after it is the magazine going in)
    ig = next((k for k, h in enumerate(picks[i]) if h[1] == 'C'), 1); return ig, next((k for k, h in enumerate(picks[i]) if k > ig and h == picks[i][0]), ig + 1)
def rl_lab(f, i):
    if not a.reload or f < RL.get('t0', 60) // 2 or RL.get('t0', 60) < 0: return ''
    k = sum(1 for e in RL['ev'][i] if e[0] <= f); ig, ii = rl_idx(i)
    if G == 'kv47' and arms[i][0] == 'rifle' and len(picks[i]) >= 7: return '  ' + ('to the magazine' if k == 0 else 'rocking it out' if k == 1 else 'to the pouch' if k <= ig else 'pulling it out' if k < ii - 1 else 'front lip hooked' if k == ii - 1 else 'rocking it in' if k == ii else 'to the handle' if k < len(picks[i]) - 1 else 'racking' if k < len(picks[i]) else 'done')
    return '  ' + ('magazine out' if k == 0 else 'to the pouch' if k <= ig else 'pulling it out' if k < ii else 'magazine in' if k == ii else 'racking' if k < len(picks[i]) else 'done')
def lab(f, i):
    c, dp, ln, wn, sg_, rd_ = LIVE[min(f, len(LIVE) - 1)]
    if a.patrol: return (next((tx for ts_, tx in reversed(PA['log']) if ts_ <= f / 30), '').replace(',', ' ').replace(':', ' ').replace(';', ' ') + rl_lab(f, i).replace('  ', ' - ', 1), f'fwd {c[i][0]:+.2f}  turn {c[i][2]:+.2f}  crouch {dp[i]:.1f}  lean {ln[i]:+.1f}' + ('  SHOT ASKED' if wn[i] else ''))
    return (f'fwd {c[i][0]:+.2f}  side {c[i][1]:+.2f}  turn {c[i][2]:+.2f}', f'{gunl[i]}  crouch {dp[i]:.1f}  lean {ln[i]:+.1f}' + ('  SHOT ASKED' if wn[i] else '') + ('' if rd_[i] else '  NOT READY') + (f'  {weak[i][0]} {sg_[i] * 100:.0f} pct' if weak and weak[i][0] != 'none' else '') + rl_lab(f, i))
cmdf = os.path.splitext(out)[0] + '_labels.txt'
with open(cmdf, 'w') as fh:
    for f in range(0, len(qs), 3):
        fh.write(f'{f / 30:.3f} ' + ', '.join(f"drawtext@p{i}{ab} reinit 'text={tx}'" for i in range(K) for ab, tx in zip('ab', lab(f, i))) + ';' + chr(10))
vf = f"sendcmd=f='{os.path.relpath(cmdf).replace(os.sep, '/')}'," + ','.join(f"drawtext@p{i}a=fontfile='{FONT}':text='{lab(0, i)[0]}':x={i * a.w + 10}:y=8:fontsize=18:fontcolor=white,"
              f"drawtext@p{i}b=fontfile='{FONT}':text='{lab(0, i)[1]}':x={i * a.w + 10}:y=32:fontsize=15:fontcolor=0xd0d0c8" for i in range(K))
ff = subprocess.Popen(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{W}x{a.h}', '-r', '30', '-i', '-',
                       '-vf', vf, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', out], stdin=subprocess.PIPE)
for f, q in enumerate(qs):
    row = []
    for i in range(K):
        d, r = ds[i], rs[i]
        d.qpos[:] = q[i]; mujoco.mj_forward(m, d)
        if arms:
            w = arms[i][0]; inh = not (a.holstered and w == 'pistol') or bool(PIS[min(f, len(PIS) - 1)][i])
            if not inh: w = 'none'
            for g, b in ((gun_g, "rifle"), (pist_g, "pistol")):
                m.geom_rgba[g] = GC[g] * np.array([1, 1, 1, 1.0 if w == b else 0.0], dtype=np.float32); m.site_rgba[m.site_bodyid == m.body("gun" if b == "rifle" else b).id, 3] = 0.0
        r.update_scene(d, camera=a.cam or ('pat' if a.patrol else 'close' if a.reload else 'back' if a.corner or covers else 'side'))  # (close: from ahead and the left, the off hand's side)
        if (covers or a.patrol) and int(env.cov_kind[i]) > 0:  # (the cover, and the line to the threat)
            fo = env.cov_f[i].cpu().numpy().astype(float); oo = env.cov_o[i].cpu().numpy().astype(float); rr = np.array([-fo[2], 0.0, fo[0]]); dd = float(env.cov_d[i]); kd = int(env.cov_kind[i])
            sd_ = float(env.cov_side[i]); ed = float(env.cov_edge[i]); tp = float(env.cov_top[i])
            half = np.array([1.0, 1.1, 0.02]) if kd == 1 else np.array([1.5, tp / 2, 0.02])
            cen = oo + fo * dd + (rr * (ed - sd_ * 1.0) + np.array([0, 1.1, 0]) if kd == 1 else np.array([0, tp / 2, 0]))
            sc = r.scene; g = sc.geoms[sc.ngeom]; sc.ngeom += 1
            mujoco.mjv_initGeom(g, mujoco.mjtGeom.mjGEOM_BOX, half, cen, np.stack([rr, np.array([0.0, 1.0, 0.0]), fo], 1).flatten(), np.array([0.5, 0.46, 0.4, 0.55], dtype=np.float32)); g.category = mujoco.mjtCatBit.mjCAT_DECOR
        if a.scene:  # (where it has been hit)
            for ht, hp, hc in HITS[i]:
                if f * 2 * DT >= ht:
                    hb = m.body(HITB[hp][0]).id; sc = r.scene; g = sc.geoms[sc.ngeom]; sc.ngeom += 1
                    mujoco.mjv_initGeom(g, mujoco.mjtGeom.mjGEOM_SPHERE, np.array([(0.085 if hp.startswith('leg') else 0.062) * (1.5 if f * 2 * DT < ht + 0.3 else 1.0), 0, 0]), d.xpos[hb] + d.xmat[hb].reshape(3, 3) @ np.array(HITB[hp][1]), np.eye(3).flatten(), np.array([0.9, 0.05, 0.05, 1], dtype=np.float32)); g.category = mujoco.mjtCatBit.mjCAT_DECOR
        if arms and a.holstered and arms[i][0] == 'pistol' and not inh:  # (the pistol in its holster)
            hq = ['R', 'P'] + a.holster_at.split(':') if a.scene else next((h for h in picks[i] if h[0] == 'R' and h[1] == 'P'), None) if picks else None
            if hq:
                pb = m.body('pelvis').id; pm = d.xmat[pb].reshape(3, 3); sc = r.scene; g = sc.geoms[sc.ngeom]; sc.ngeom += 1
                mujoco.mjv_initGeom(g, mujoco.mjtGeom.mjGEOM_BOX, np.array([0.015, 0.09, 0.035]), d.xpos[pb] + pm @ np.array([float(hq[2]), float(hq[3]) - 0.07, -float(hq[4])]), pm.flatten(), np.array([0.12, 0.12, 0.14, 1], dtype=np.float32)); g.category = mujoco.mjtCatBit.mjCAT_DECOR
        if a.reload and arms and arms[i][0] in ('rifle', 'pistol'):  # (the magazines: in the gun, in the hand, falling)
            ev = [e[0] for e in RL['ev'][i]] + [10 ** 9] * 6; pis_ = arms[i][0] == 'pistol'; gb = m.body('pistol' if pis_ else 'gun').id; hb_ = m.body('handL').id
            gm = d.xmat[gb].reshape(3, 3); well = d.xpos[gb] + gm @ np.array(PMAG if pis_ else env.g_mag[i].tolist()); hm = d.xmat[hb_].reshape(3, 3); half_ = np.array([0.009, 0.05, 0.016] if pis_ else [0.027, 0.072, 0.075] if G == 'gm6' else [0.012, 0.06, 0.024])
            def mag(cen, mat, col):
                sc = r.scene; g = sc.geoms[sc.ngeom]; sc.ngeom += 1
                mujoco.mjv_initGeom(g, mujoco.mjtGeom.mjGEOM_BOX, half_, cen, mat.flatten(), np.array(col, dtype=np.float32)); g.category = mujoco.mjtCatBit.mjCAT_DECOR; g.emission = 0.4
            if G == 'kv47' and not pis_ and len(picks[i]) >= 7:  # (the KV-47's own magazine and bolt: rocked out about its front lip, dropped; the new one hooked by the lip and rocked in; the handle pulled back with the hand)
                ig, ii = rl_idx(i); n_ = len(picks[i]); gp_ = d.xpos[gb]; hg = gm.T @ (d.xpos[hb_] - gp_); ROCK, LIP, CEN = math.radians(28), np.array([0.0, -0.012, -0.158]), np.array([0.0, -0.12, -0.235])
                def part(key, org, R, tint=None):
                    if a.mag_phys and key == '_mag_': return  # (they are bodies)
                    for k_, p_ in enumerate(KVP):
                        if key not in p_['file']: continue
                        mi = m.mesh(f'kv{k_}').id; q_ = np.zeros(9); mujoco.mju_quat2Mat(q_, m.mesh_quat[mi]); sc = r.scene; g = sc.geoms[sc.ngeom]; sc.ngeom += 1
                        mujoco.mjv_initGeom(g, mujoco.mjtGeom.mjGEOM_MESH, np.zeros(3), org + R @ m.mesh_pos[mi], (R @ q_.reshape(3, 3)).flatten(), np.array(list(tint or p_['rgb']) + [1], dtype=np.float32)); g.dataid = 2 * mi; g.category = mujoco.mjtCatBit.mjCAT_DECOR
                def rocked(s_):  # (in the gun, turned s_ of the way out about the front lip)
                    c, s2 = math.cos(ROCK * s_), math.sin(ROCK * s_); Rx = np.array([[1, 0, 0], [0, c, -s2], [0, s2, c]]); return gp_ + gm @ (LIP - Rx @ LIP), gm @ Rx
                went = lambda k_: float(np.clip(np.linalg.norm(hg - RL['hg'][i][k_]) / 0.08, 0, 1)) if k_ in RL['hg'][i] else 0.0
                for k_ in range(n_):
                    if k_ < len(ev) and f >= ev[k_] and k_ not in RL['hg'][i]: RL['hg'][i][k_] = hg.copy()
                OLDC = [0.75, 0.3, 0.12]
                if f < ev[0]: part('_mag_', gp_, gm, OLDC)
                elif f < ev[1]: o_, R_ = rocked(went(0)); part('_mag_', o_, R_, OLDC); RL['rel'][i] = (o_.copy(), R_.copy(), f)
                elif RL['rel'][i] is not None:
                    o_, R_, f0 = RL['rel'][i]; tau = (f - f0) / 30.0; drop = min(4.9 * tau * tau, max(0.0, (o_ + R_ @ CEN)[1] - 0.02))
                    if drop < (o_ + R_ @ CEN)[1] - 0.021: part('_mag_', o_ - np.array([0, drop, 0]), R_, OLDC)
                    else: Rf = np.array([[1.0, 0, 0], [0, 0, 1], [0, -1, 0]]); part('_mag_', np.array([(o_ + R_ @ CEN)[0], 0.02, (o_ + R_ @ CEN)[2]]) - Rf @ CEN, Rf, OLDC)  # (on the floor, on its side)
                hp_ = picks[i][ig]; cb_ = m.body('chest').id; cm_ = d.xmat[cb_].reshape(3, 3); pp_ = d.xpos[cb_] + cm_ @ np.array([float(hp_[2]), float(hp_[3]) - 0.05, -float(hp_[4]) + 0.03])
                sc = r.scene; g = sc.geoms[sc.ngeom]; sc.ngeom += 1
                mujoco.mjv_initGeom(g, mujoco.mjtGeom.mjGEOM_BOX, np.array([0.022, 0.07, 0.045]), pp_, cm_.flatten(), np.array([0.35, 0.33, 0.25, 1], dtype=np.float32)); g.category = mujoco.mjtCatBit.mjCAT_DECOR
                if f < ev[ig]: part('_mag_', pp_ + cm_ @ np.array([0.0, 0.06, 0.0]) - cm_ @ CEN, cm_)
                elif f < ev[ii - 1]:  # (carried: it turns from how it stood in the pouch to how it hooks on, by how far the hand has come, and comes off the palm onto the lip at the last; the hand's own turn is not asked for and not shown)
                    if a.mag_tip:
                        Rh_ = hm @ GRIP; RL['tipang'] = round(math.degrees(math.acos(max(-1.0, min(1.0, (np.trace(Rh_.T @ rocked(1.0)[1]) - 1) / 2)))), 0); part('_mag_', d.xpos[hb_] + hm @ np.array([0.0, -0.06, 0.0]) - Rh_ @ CEN, Rh_); continue_tip = True
                    else: continue_tip = False
                    RL['cal'] = np.round(hm.T @ rocked(1.0)[1], 2).tolist(); RL['cal0'] = RL.get('cal0') or np.round(hm.T @ cm_, 2).tolist()
                    of_, Rf_ = rocked(1.0); grip = of_ + Rf_ @ CEN; dd = float(np.linalg.norm(d.xpos[hb_] - grip)); d0 = RL.setdefault('d0', {}).setdefault(i, max(dd, 0.06))
                    sp = float(np.clip(1.0 - (dd - 0.05) / max(d0 - 0.05, 1e-3), 0.0, 1.0)); sp = sp * sp * (3 - 2 * sp)
                    qa, qb = np.zeros(4), np.zeros(4); mujoco.mju_mat2Quat(qa, cm_.flatten()); mujoco.mju_mat2Quat(qb, Rf_.flatten())
                    if float(qa @ qb) < 0: qb = -qb
                    th_ = math.acos(min(1.0, float(qa @ qb))); qm = ((math.sin((1 - sp) * th_) * qa + math.sin(sp * th_) * qb) / math.sin(th_)) if th_ > 1e-4 else qb
                    Rm = np.zeros(9); mujoco.mju_quat2Mat(Rm, qm / np.linalg.norm(qm)); Rm = Rm.reshape(3, 3); w_ = sp ** 3
                    if not continue_tip: part('_mag_', (1 - w_) * (d.xpos[hb_] - Rm @ CEN) + w_ * of_, Rm)
                elif f < ev[ii]: o_, R_ = rocked(1.0 - went(ii - 1)); part('_mag_', o_, R_)
                else: part('_mag_', gp_, gm)
                back = KV47['travel'] * (went(n_ - 2) if ev[n_ - 2] <= f < ev[n_ - 1] else max(0.0, 1.0 - (f - ev[n_ - 1]) / 2.0) if f >= ev[n_ - 1] else 0.0)  # (let go: it runs home)
                part('_bolt_', gp_ + gm @ np.array([0.0, 0.0, back]), gm)
                continue_ = True
            else: continue_ = False
            OLD, NEW = [0.9, 0.35, 0.1, 1], [0.2, 0.8, 0.35, 1]
            if continue_: pass
            elif f < ev[0]: mag(well, gm, OLD); RL['rel'][i] = (well.copy(), gm.copy())  # (let go at the well: it falls from the gun)
            elif RL['rel'][i] is not None and not continue_:
                tau = (f - ev[0]) / 30.0; c_ = RL['rel'][i][0].copy(); c_[1] = max(0.02, c_[1] - 4.9 * tau * tau); mag(c_, RL['rel'][i][1] if c_[1] > 0.02 else np.array([[1.0, 0, 0], [0, 0, 1], [0, 1, 0]]), OLD)
            if continue_: mag = lambda *a_: None  # (drawn above)
            ig, ii = rl_idx(i); hp_ = picks[i][ig]; cb_ = m.body('chest').id; cm_ = d.xmat[cb_].reshape(3, 3); pp_ = d.xpos[cb_] + cm_ @ np.array([float(hp_[2]), float(hp_[3]) - 0.05, -float(hp_[4]) + 0.03])
            sc = r.scene; g = sc.geoms[sc.ngeom]; sc.ngeom += 1  # (the pouch on the chest, the new magazine standing in it)
            mujoco.mjv_initGeom(g, mujoco.mjtGeom.mjGEOM_BOX, half_ * np.array([1.6, 0.8, 1.4]), pp_, cm_.flatten(), np.array([0.35, 0.33, 0.25, 1], dtype=np.float32)); g.category = mujoco.mjtCatBit.mjCAT_DECOR
            if f < ev[ig]: mag(pp_ + cm_ @ np.array([0.0, 0.04, 0.0]), cm_, NEW)
            elif f < ev[ii]: mag(d.xpos[hb_], hm, NEW)
            else: mag(well, gm, NEW)
        if picks and PK[min(f, len(PK) - 1)][0][i]:  # (the item asked for)
            sc = r.scene; g = sc.geoms[sc.ngeom]; sc.ngeom += 1
            mujoco.mjv_initGeom(g, mujoco.mjtGeom.mjGEOM_SPHERE, np.array([0.04, 0, 0]), PK[min(f, len(PK) - 1)][1][i].astype(float), np.eye(3).flatten(), np.array([1, 0.85, 0.2, 1], dtype=np.float32)); g.category = mujoco.mjtCatBit.mjCAT_DECOR; g.emission = 0.6
        if a.follow_line:  # (its line, on the floor)
            u = LU[i].cpu().numpy(); p0 = LP[i].cpu().numpy(); sc = r.scene; g = sc.geoms[sc.ngeom]; sc.ngeom += 1
            mujoco.mjv_initGeom(g, mujoco.mjtGeom.mjGEOM_BOX, np.array([0.02, 0.003, 30.0]), p0 + u * 28.0 + np.array([0, 0.004, 0]), np.array([[u[2], 0, u[0]], [0, 1, 0], [-u[0], 0, u[2]]], dtype=float).flatten(), np.array([1.0, 0.9, 0.2, 1], dtype=np.float32)); g.category = mujoco.mjtCatBit.mjCAT_DECOR; g.emission = 0.6
        if a.corner and leans and leans[i]:
            sg = 1.0 if leans[i] > 0 else -1.0; sc = r.scene; g = sc.geoms[sc.ngeom]; sc.ngeom += 1
            mujoco.mjv_initGeom(g, mujoco.mjtGeom.mjGEOM_BOX, np.array([1.0, 1.1, 0.08]), np.array([sg * 0.15 - sg * 1.0, 1.1, -0.98]), np.eye(3).flatten(), np.array([0.45, 0.42, 0.38, 1], dtype=np.float32)); g.category = mujoco.mjtCatBit.mjCAT_DECOR
        if arms and arms[i][0] != 'none':
            mz = d.site_xpos[m.site('pmuzzle' if arms[i][0] == 'pistol' else 'muzzle').id]
            sc = r.scene; g = sc.geoms[sc.ngeom]; sc.ngeom += 1
            mujoco.mjv_initGeom(g, mujoco.mjtGeom.mjGEOM_CAPSULE, np.zeros(3), np.zeros(3), np.eye(3).flatten(), np.array([1, 0.2, 0.2, 1] if not shoot or wants[min(f, len(wants) - 1)][i] else [0.5, 0.5, 0.5, 1], dtype=np.float32)); g.category = mujoco.mjtCatBit.mjCAT_DECOR; g.emission = 0.5
            mujoco.mjv_connector(g, mujoco.mjtGeom.mjGEOM_CAPSULE, 0.006, mz, mz + 1.5 * aws[f][i])
            bore = -d.xmat[m.body('pistol' if arms[i][0] == 'pistol' else 'gun').id].reshape(3, 3)[:, 2]  # (the way the gun points: blue)
            g = sc.geoms[sc.ngeom]; sc.ngeom += 1
            mujoco.mjv_initGeom(g, mujoco.mjtGeom.mjGEOM_CAPSULE, np.zeros(3), np.zeros(3), np.eye(3).flatten(), np.array([0.2, 0.7, 1, 1], dtype=np.float32)); g.category = mujoco.mjtCatBit.mjCAT_DECOR; g.emission = 0.5
            mujoco.mjv_connector(g, mujoco.mjtGeom.mjGEOM_CAPSULE, 0.004, mz, mz + 1.5 * bore)
            if shoot and fires[min(f, len(fires) - 1)][i]:  # (a shot: a flash at the muzzle)
                g = sc.geoms[sc.ngeom]; sc.ngeom += 1
                mujoco.mjv_initGeom(g, mujoco.mjtGeom.mjGEOM_SPHERE, np.array([0.045, 0, 0]), mz, np.eye(3).flatten(), np.array([1, 0.85, 0.3, 1], dtype=np.float32)); g.category = mujoco.mjtCatBit.mjCAT_DECOR; g.emission = 1.0
        row.append(r.render().copy())
    ff.stdin.write(np.concatenate(row, 1).tobytes())
ff.stdin.close(); ff.wait()
print(f'{out}: {len(qs)} frames; falls {falls}')
if picks: print('picked up, a panel:', GOT)
if a.reload: print('the hooked magazine in the hand frame at the last of the carry:', RL.get('cal'), 'the pouch one at the first:', RL.get('cal0'))
if a.patrol: print('the patrol:', PA['log'], 'shots', PA['shots']); print('head pitch every half second:', [(x[0], x[1]) for x in PA.get('hp', [])[::30]]); print('pitch forward, chest and head, degrees, by phase:', {k: (round(v[0] / max(v[2], 1)), round(v[1] / max(v[2], 1))) for k, v in PA.get('pit', {}).items()})
if a.reload and a.mag_phys: print('the magazines:', [g_['log'] for g_ in MG], "the new one's top at its nearest to the lip while carried, cm:", [round(g_.get('near', 9.0) * 100, 1) for g_ in MG])
if a.reload and a.mag_phys and os.environ.get('MAG_FALL'):
    for e in MG[0].get('fall', [])[:int(os.environ['MAG_FALL'])]: print('  old magazine: s, middle (x right of the start, y up, z), speed m/s, spin rad/s:', *e)
if a.reload and a.mag_tip: print("the magazine's top off the gun's lip at the last of the carry, cm:", RL.get('tip'), '; turned from the hooked way, degrees:', RL.get('tipang'))
if a.reload: print('reload, a panel: each point (reached, at s, the palm off it then, cm):', [[(e[1], e[2], e[3]) for e in ev] for ev in RL['ev']])
if a.scene: print('the pistol in the hand at, s:', SC['drawn'], 'the first shot at:', SC['first'], 'shots:', SC['shots'])
if covers: print('cover, a panel: seen of it hidden / out to shoot / clear to shoot:', [(round(e[0] / max(e[1], 1), 2), round(e[2] / max(e[3], 1), 2), round(e[4] / max(e[3], 1), 2)) for e in EXPO])
if weak: print('first fall, a panel (seconds, percent of strength then):', FELL)
_q = np.stack(qs); _d = np.hypot(np.diff(_q[:, :, 0], axis=0), np.diff(_q[:, :, 2], axis=0)); _d[_d > 0.5] = 0  # (a restart's jump left out)
print('ground speed over the clip, m/s:', [round(float(x), 2) for x in _d.sum(0) / (len(qs) / 30)])
if a.face and arms: print(f'told to turn up to {a.face_rate} rad/s; seconds until within 10 degrees of facing the target:', [round(float(x), 2) for x in FACED])
if arms:
    _a = np.stack(aws); print('steepest target drawn, degrees up or down, a panel:', [round(float(x), 1) for x in np.degrees(np.arcsin(np.clip(np.abs(_a[:, :, 1]), 0, 1))).max(0)])
print('turned from the way it started, degrees, a panel: furthest', [round(float(x) * 180 / math.pi, 1) for x in DRIFT[0]], 'on average', [round(float(x) * 180 / math.pi, 1) for x in DRIFT[1]])
if a.follow_line: print('off its line, cm, a panel: furthest', [round(float(x) * 100, 1) for x in OFFL[0]], 'on average', [round(float(x) * 100, 1) for x in OFFL[1]])

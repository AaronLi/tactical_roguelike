"""The MuJoCo body's gym on the GPU: thousands of suspects at once with MuJoCo Warp, everything else in torch on the GPU.

A torch mirror of js/mjsuspect.js (the joint motors, helpers, gear weight, recoil and hits) and js/mjpolicy.js (the
observation and action), playing the real rig's animation back from pose clips (gym/js/clips.js) instead of running
Three.js. gym/test/mjparity.py checks the observation against the JS; fine-tuning on the WebAssembly build in Node
(gym/js/mjenv.js) closes whatever gap the GPU's approximations leave (contacts are judged by height here; the level is
a flat floor).

    env = MjGpuEnv(per_class=2048)          # five weapon classes, a batch of bodies each
    obs = env.reset()                         # [N, OBS] on the GPU
    obs, rew, done, info = env.step(act)      # act [N, ACT] in -1..1; episodes restart themselves
"""
import json
import math
import os
import subprocess

import mujoco
import numpy as np
import torch
import warp as wp
import mujoco_warp as mjw

HERE = os.path.dirname(os.path.abspath(__file__))
GYM = os.path.normpath(os.path.join(HERE, '..'))
ROOT = os.path.normpath(os.path.join(GYM, '..'))
CLIPS = os.path.join(GYM, 'runs', 'clips')
STEP = 1 / 240
SUB = 8                     # physics steps per animation frame (30 Hz); per controller step at 30 Hz (the env's rate: self.SUB)
HIST = 3                    # decisions the controller remembers (js/mjpolicy.js HIST)
OFF = 0.35                  # how far (rad) the controller can move a joint's target (a kind of joint: cfg off, see RANGES)
G = 9.81
LIMBS = ['thighL', 'shinL', 'thighR', 'shinR', 'uarmL', 'farmL', 'uarmR', 'farmR', 'trunk', 'neck']
TIERS = ['strong', 'weak', 'onehand', 'collapsed', 'unarmed']
# how far (rad) the controller may move each kind of joint's target off the animation's (the bone, without its side);
# what a --range of the trainer names. A joint's own limits still hold: the knee goes no further than it bends.
RANGES = {'narrow': {}, 'legs': {'thigh': 0.8, 'shin': 0.8},
          'wide': {'spine': 0.7, 'chest': 0.7, 'neck': 0.6, 'uarm': 1.3, 'farm': 1.3, 'hand': 0.7, 'thigh': 1.0, 'shin': 1.2, 'foot': 0.7}}
# the least the controller's action noise may shrink to, in radians of joint target, by kind of joint (the legs, which
# hold the body up, stay quiet; the arms and trunk, which it has to find a use for, explore); the trainer's --noise-floor
NOISE_FLOOR = {'spine': 0.15, 'chest': 0.15, 'neck': 0.1, 'uarm': 0.25, 'farm': 0.25, 'hand': 0.1, 'thigh': 0.1, 'shin': 0.1, 'foot': 0.1}
# what a body is doing, for the body-control metrics (by the clip frame's commands and pose)
POSES = ['stand', 'kneel', 'peek', 'low peek', 'hands up', 'behind back', 'hands up kneeling', 'cower', 'walking']
NP = len(POSES)
PUSH_K = 2.0  # (a shove this hard or harder, about 11 N s, counts for push survival)  # (the unarmed reported apart, whatever their strength)
# the recoil each class stands in for (the game's guns, js/data.js WEAPONS): pistols from machine pistols to the .500,
# rifles from carbines to the Barrett. Drawn on a log scale, so light and heavy both get practice.
RECOIL = {'pistol': (0.9, 6.0), 'smg': (0.3, 1.2), 'rifle': (0.7, 7.0), 'lmg': (0.3, 1.5), 'shotgun': (2.5, 5.0)}


def node(js):
    # (the compiled game: dist/js, `npx tsc -p .` at the root; --no-warnings: node's note that dist/js has no package type)
    return subprocess.run(['node', '--no-warnings', '-e', js], cwd=ROOT, capture_output=True, text=True, check=True).stdout


def joint_spec():
    """The joints in js/mjbody.js order, with the addresses js/mjsuspect.js gives them."""
    J = json.loads(node("process.stdout.write(JSON.stringify(require('./dist/js/mjbody.js').MjBody.joints()))"))
    qa, da, aa = 7, 6, 0
    for j in J:
        j['qa'], j['da'], j['aa'] = qa, da, aa
        qa += j['nq']; da += j['nv']; aa += j['nv']
    return J


# ---------------------------------------------------------------- quaternions (w x y z), batched on the last axis
def qmul(a, b):
    aw, ax, ay, az = a.unbind(-1); bw, bx, by, bz = b.unbind(-1)
    return torch.stack([aw * bw - ax * bx - ay * by - az * bz, aw * bx + ax * bw + ay * bz - az * by,
                        aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw], -1)


def qconj(q):
    return torch.cat([q[..., :1], -q[..., 1:]], -1)


def qrot(q, v):
    w, u = q[..., :1], q[..., 1:]
    t = 2 * torch.cross(u, v, dim=-1)
    return v + w * t + torch.cross(u, t, dim=-1)


def rotvec(q):
    """The rotation vector of q (taking w >= 0: the short way round)."""
    q = torch.where(q[..., :1] < 0, -q, q)
    sn = q[..., 1:].norm(dim=-1, keepdim=True)
    k = torch.where(sn > 1e-9, 2 * torch.atan2(sn, q[..., :1]) / sn.clamp_min(1e-9), torch.full_like(sn, 2.0))
    return q[..., 1:] * k


def from_rotvec(v):
    a = v.norm(dim=-1, keepdim=True)
    h = a / 2
    k = torch.where(a > 1e-9, torch.sin(h) / a.clamp_min(1e-9), torch.full_like(a, 0.5))
    return torch.cat([torch.cos(h), v * k], -1)


def nlerp(a, b, t):
    b = torch.where((a * b).sum(-1, keepdim=True) < 0, -b, b)
    q = a + (b - a) * t
    return q / q.norm(dim=-1, keepdim=True)


def euler_xyz(q):
    """As THREE.Euler.setFromQuaternion(q, 'XYZ'): (x, y, z)."""
    w, x, y, z = q.unbind(-1)
    m11 = 1 - 2 * (y * y + z * z); m12 = 2 * (x * y - w * z); m13 = 2 * (x * z + w * y)
    m22 = 1 - 2 * (x * x + z * z); m23 = 2 * (y * z - w * x); m32 = 2 * (y * z + w * x); m33 = 1 - 2 * (x * x + y * y)
    ey = torch.asin(m13.clamp(-1, 1))
    ok = m13.abs() < 0.9999999
    ex = torch.where(ok, torch.atan2(-m23, m33), torch.atan2(m32, m22))
    ez = torch.where(ok, torch.atan2(-m12, m11), torch.zeros_like(m11))
    return ex, ey, ez


def yaw_quat(yaw):
    return torch.stack([torch.cos(yaw / 2), torch.zeros_like(yaw), torch.sin(yaw / 2), torch.zeros_like(yaw)], -1)


def to_yaw(v, yaw):
    """world -> the yaw frame (as js/mjpolicy.js yawv)."""
    c, s = torch.cos(yaw)[..., None], torch.sin(yaw)[..., None]
    x, y, z = v[..., 0:1], v[..., 1:2], v[..., 2:3]
    return torch.cat([x * c - z * s, y, x * s + z * c], -1)


class Batch:
    """One weapon class: its model (the gun where this class's weapon sits in the hand), its clips and its bodies."""

    def __init__(self, cls, n, J, dev, seed, gun=None):
        meta = json.load(open(os.path.join(CLIPS, f'{cls}.json')))
        if gun: meta['gun'] = gun  # (a given gun in the hand: the parity test's)
        self.cls, self.meta, self.n, self.dev = cls, meta, n, dev
        gun = meta['gun']
        xml = node("process.stdout.write(require('./dist/js/mjbody.js').MjBody.xml(" + json.dumps({'timestep': STEP, 'gun': gun}) + "))")
        mjm = mujoco.MjModel.from_xml_string(xml)
        for j in J:
            mjm.dof_damping[j['da']:j['da'] + j['nv']] = j['kv']
        self.mjm = mjm
        self.mass = float(mjm.body_mass[1:].sum())
        self.armed = gun is not None  # (unarmed: civilians, suspects who've given up or put the gun away)
        self.gun_kg0 = float(gun['kg']) if gun else 0.0
        mjd = mujoco.MjData(mjm)
        mujoco.mj_forward(mjm, mjd)
        self.m = mjw.put_model(mjm)
        self.d = mjw.put_data(mjm, mjd, nworld=n, nconmax=32, njmax=128)
        t = lambda a: wp.to_torch(a)
        d = self.d
        self.qpos, self.qvel, self.xpos, self.xquat = t(d.qpos), t(d.qvel), t(d.xpos), t(d.xquat)
        self.qfrc, self.xfrc, self.bias = t(d.qfrc_applied), t(d.xfrc_applied), t(d.qfrc_bias)
        self.eq = t(d.eq_active) if hasattr(d, 'eq_active') else None
        names = [mjm.body(i).name for i in range(mjm.nbody)]
        self.id = {nm: i for i, nm in enumerate(names)}
        self.muzzle_off = torch.tensor(gun['muzzle'] if gun else [0, 0, 0], device=dev, dtype=torch.float32)
        self.pistol = bool(gun and gun['pistol'])
        # (where the gun is read from: the gun body, or for the unarmed the right hand, which then never fires and carries
        # nothing extra, so every gun term comes to nothing)
        self.gid = self.id['gun' if gun else 'handR']
        clips = np.fromfile(os.path.join(CLIPS, f'{cls}.bin'), dtype=np.float32).reshape(meta['episodes'], meta['steps'], meta['frame'])
        self.clips = torch.as_tensor(clips, device=dev)
        lay, o = {}, 0
        for k, w in meta['layout']:
            lay[k] = (o, o + w); o += w
        self.lay = lay
        self.recoil0, self.rpm, self.auto = meta['recoil'], meta['rpm'], meta['auto']
        self.recoil_range = RECOIL.get(cls, (meta['recoil'] * 0.7, meta['recoil'] * 1.3))
        self.gen = torch.Generator(device=dev); self.gen.manual_seed(seed)


class Cfg(dict):
    """The env's settings, unreadable while the physics is being recorded as a CUDA graph: a number read there would be
    baked into the graph, and the curriculum changing it later would quietly change nothing (it once kept the follow
    helper on through a whole run that logged it as off)."""
    sealed = False

    def __getitem__(self, k):
        if self.sealed: raise RuntimeError(f'cfg[{k!r}] read inside the captured physics: put it in a buffer')
        return super().__getitem__(k)

    def get(self, k, d=None):
        if self.sealed: raise RuntimeError(f'cfg[{k!r}] read inside the captured physics: put it in a buffer')
        return super().get(k, d)


class MjGpuEnv:
    def __init__(self, per_class=2048, classes=('pistol', 'smg', 'rifle', 'lmg', 'shotgun', 'unarmed'), device='cuda', seed=1, cfg=None, graphs=True, guns=None, hist=HIST, rate=30):
        wp.init()
        self.dev = torch.device(device)
        # torch and warp on one stream (so their work stays in order), and each batch's physics step recorded as a CUDA
        # graph: MuJoCo Warp launches hundreds of small kernels a step, and replaying them as one is most of the speed
        self.stream = wp.get_stream(device if ':' in str(device) else 'cuda:0')
        torch.cuda.set_stream(wp.stream_to_torch(self.stream))
        self.graphs = graphs
        self.J = joint_spec()
        self.NJ = len(self.J)
        self.unarmed_only = tuple(classes) == ('unarmed',)
        self.NA = sum(j['nv'] for j in self.J)
        self.ACT = self.NA + 4
        nb = sum(1 for j in self.J if j['type'] == 'ball'); nh = self.NJ - nb
        self.SNAP = nb * 4 + nh + 3 + 3 + self.ACT
        self.HIST = hist  # (decisions remembered; the trainer's --hist)
        # decisions a second: 30 (one an animation frame) or 60 (two); cfg filt, the commands' low-pass time constant (s)
        assert rate in (30, 60), rate
        self.rate, self.K, self.SUB = rate, rate // 30, SUB // (rate // 30)
        self.OBS = 1 + 3 + 3 + 3 + (nb * 4 + nh) + self.NA + self.NA + 6 + 15 + 2 + 10 + 20 + 3 + self.ACT + 6 + 2 + self.HIST * self.SNAP
        self.NQ = nb * 4 + nh
        self.PRIV = 12 + 17 + self.NJ + 7  # (the critic's extra: see _privileged)
        self.batches = [Batch(c, per_class, self.J, self.dev, seed * 100 + i, (guns or {}).get(c)) for i, c in enumerate(classes)]
        self.N = per_class * len(classes)
        self.cfg = Cfg(assist=1.0, follow=1.0, limb_p=0.35, gear_p=0.5, hits=0.4, shoves=0.1, shove_k=6.0, tiers=[1, 1, 1, 1])
        self.cfg.update(cfg or {})
        dv = self.dev
        J = self.J
        # per joint constants
        self.kp = torch.tensor([j['kp'] for j in J], device=dv)
        self.f = torch.tensor([j['f'] for j in J], device=dv)
        self.lo = torch.tensor([j.get('lo', 0) * math.pi / 180 for j in J], device=dv)
        self.hi = torch.tensor([j.get('hi', 0) * math.pi / 180 for j in J], device=dv)
        self.group = torch.tensor([0 if any(b in j['bone'] for b in ('thigh', 'shin', 'foot')) else 1 if any(b in j['bone'] for b in ('spine', 'chest', 'neck')) else 2 if j['side'] == 'L' else 3 for j in J], device=dv)
        limb_of = {'thighL': 'thighL', 'shinL': 'shinL', 'footL': 'shinL', 'thighR': 'thighR', 'shinR': 'shinR', 'footR': 'shinR', 'uarmL': 'uarmL', 'farmL': 'farmL', 'handL': 'farmL',
                   'uarmR': 'uarmR', 'farmR': 'farmR', 'handR': 'farmR', 'spine': 'trunk', 'chest': 'trunk', 'neck': 'neck'}
        self.limb_idx = torch.tensor([LIMBS.index(limb_of[j['bone']]) for j in J], device=dv)
        self.balls = [i for i, j in enumerate(J) if j['type'] == 'ball']
        self.hinges = [i for i, j in enumerate(J) if j['type'] == 'hinge']
        self.wrist = [i for i, j in enumerate(J) if j['name'] in ('handR_x', 'handR_z')]
        self.knee = {'L': next(i for i, j in enumerate(J) if j['name'] == 'shinL_x'), 'R': next(i for i, j in enumerate(J) if j['name'] == 'shinR_x')}
        self.ankle = {s: [i for i, j in enumerate(J) if j['bone'] == 'foot' + s] for s in 'LR'}
        # the clip's joints (the animated ones) in order, and where each sits in a frame
        anim = json.load(open(os.path.join(CLIPS, f'{classes[0]}.json')))['joints']
        self.anim = [next(i for i, j in enumerate(J) if j['name'] == nm) for nm in anim]
        # pose-error weights: everything but the wrists and ankles
        self.pose_mask = torch.tensor([0.0 if j['bone'].startswith(('hand', 'foot')) else 1.0 for j in J], device=dv)
        self.ex = torch.tensor([[1., 0., 0.]], device=dv); self.ey = torch.tensor([[0., 1., 0.]], device=dv)
        self.ez = torch.tensor([[0., 0., 1.]], device=dv); self.enz = torch.tensor([[0., 0., -1.]], device=dv)
        # vectorised joint addresses
        H, B = self.hinges, self.balls
        self.H = torch.tensor(H, device=dv); self.B = torch.tensor(B, device=dv)
        self.H_qa = torch.tensor([J[i]['qa'] for i in H], device=dv); self.H_da = torch.tensor([J[i]['da'] for i in H], device=dv); self.H_aa = torch.tensor([J[i]['aa'] for i in H], device=dv)
        self.B_qa = torch.tensor([[J[i]['qa'] + c for c in range(4)] for i in B], device=dv); self.B_da = torch.tensor([[J[i]['da'] + c for c in range(3)] for i in B], device=dv)
        self.B_aa = torch.tensor([[J[i]['aa'] + c for c in range(3)] for i in B], device=dv)
        # how far each action slot moves its joint's target: the legs (thighs and knees: to step, to catch a fall) further
        self.OFFV = self.offsets(self.cfg.get('off') or ({'thigh': self.cfg['legoff'], 'shin': self.cfg['legoff']} if self.cfg.get('legoff') else None))
        self.knees = torch.tensor([self.knee['L'], self.knee['R']], device=dv)
        self.H_knee = torch.tensor([H.index(self.knee['L']), H.index(self.knee['R'])], device=dv)
        # where the clip's frame holds each animated joint: balls (4 numbers), hinges (1)
        o, ab, ah, abi, ahi = 0, [], [], [], []
        for i in self.anim:
            if J[i]['type'] == 'ball': ab.append(list(range(o, o + 4))); abi.append(i); o += 4
            else: ah.append(o); ahi.append(i); o += 1
        self.A_ball, self.A_ballj = torch.tensor(ab, device=dv), torch.tensor(abi, device=dv)
        self.A_hinge, self.A_hingej = torch.tensor(ah, device=dv), torch.tensor(ahi, device=dv)
        self.T0 = torch.zeros(1, self.NJ, 4, device=dv); self.T0[0, self.B, 0] = 1  # (balls at rest: the identity)
        self.pose_idx_b = torch.tensor([i for i in B if self.pose_mask[i]], device=dv)
        self.pose_idx_h = torch.tensor([k for k, i in enumerate(H) if self.pose_mask[i]], device=dv)
        self.state = {}
        self.updates = 0
        for b in self.batches:
            self._alloc(b)
            b.graph = None
            b.fric_geoms = [i for i in range(b.mjm.ngeom) if b.mjm.geom(i).name in ('floor', 'soleL', 'soleR')]
            b.fric = 0.9

    # ---------------------------------------------------------------- per-batch state
    def _alloc(self, b):
        n, dv = b.n, self.dev
        z = lambda *s: torch.zeros(n, *s, device=dv)
        b.clip = torch.zeros(n, dtype=torch.long, device=dv); b.t = torch.zeros(n, dtype=torch.long, device=dv)
        b.limbs = torch.ones(n, len(LIMBS), device=dv); b.vest = z(); b.helmet = z(); b.kg = z(); b.recoil = z(); b.assist = z(); b.follow = z()
        b.act = z(self.ACT); b.prev = z(self.ACT)
        b.k = torch.zeros(n, dtype=torch.long, device=dv); b.chunk = torch.full((n,), 8, dtype=torch.long, device=dv)
        b.cmd = z(self.ACT); b.cnew = torch.ones(n, dtype=torch.bool, device=dv)
        b.kick = z(); b.cool = z(); b.onwait = z(); b.burst = z(); b.shotT = z() + 9
        b.target = z(self.NJ, 4)
        b.ms = {k: z() for k in ('ret', 'errs', 'errn', 'on', 'shots', 'recs', 'recn', 'recopen', 'fell', 'impact', 'helped', 'len', 'lag',
                                 'sherr', 'shhit', 'thrs', 'thrn', 'thropen', 'thrbase', 'thrpk',
                                 'secs', 'tsince', 'fall_u', 'fall_p', 'pwin', 'push_n', 'push_ok', 'plab', 'tfrom', 'tto', 'tchg',
                                 'still_s', 'slip', 'steps', 'sway2')}
        b.ms.update(ptime=z(NP), pfall=z(NP), tn=z(NP * NP), tfall=z(NP * NP), fprev=z(4), fdown=z(2), fbase=z(4))
        for k in ('tpush', 'smax', 'step_sum', 'step_n', 'step_big'): b.ms[k] = z()
        b.ms['tpush'] += 9
        b.com_prev = z(3); b.mass_v = torch.tensor(b.mjm.body_mass, device=dv, dtype=torch.float32); b.xipos = wp.to_torch(b.d.xipos)
        b.ms['recopen'] -= 1; b.ms['thropen'] -= 1; b.ms['pwin'] -= 1; b.ms['plab'] -= 1; b.ms['tsince'] += 9; b.ms['tchg'] += 9
        b.ep_tier = z()
        b.helped_step = z()
        b.hist = z(self.HIST, self.SNAP); b.fresh = torch.ones(n, dtype=torch.bool, device=dv)
        b.mstr = torch.ones(n, device=dv); b.hitlog = z(3)
        F = b.meta['frame']
        b.S = dict(frw=z(self.SUB), f0=z(F), f1=z(F), yaw=z(), aim=z(3), has=z(), gaw=z(), kp=z(self.NJ), fmax=z(self.NJ), a_off=z(self.NA), brk=z(2), Fg=z(), Tg=z(), Fh=z(), hdir=z(3),
                   helped=z(), impact=z(), tg=z(self.NJ, 4))

    def frame(self, b, t=None):
        return b.clips[b.clip, b.t if t is None else t]

    def _sample(self, b, idx):
        """New episodes for bodies idx of batch b."""
        n, dv, g = len(idx), self.dev, b.gen
        c = self.cfg
        # a clip with a strength in a tier the curriculum wants (clips cover all tiers: pick by their first frame)
        str0 = b.clips[:, 0, b.lay['str'][0]]
        tier_of = torch.where(str0 >= 0.7, 0, torch.where(str0 >= 0.4, 1, torch.where(str0 >= 0.3, 2, 3)))
        w = torch.tensor(c['tiers'], device=dv, dtype=torch.float32)[tier_of]
        if c.get('clips', 'all') != 'all':  # (a curriculum's share of the clips: see _kinds)
            keep = (self._kinds(b) <= {'static': 0, 'still': 1}[c['clips']]).float()
            if (w * keep).sum() > 0: w = w * keep
        if c.get('poses'):  # (and only clips that stay within these poses, by name: see POSES)
            keep = self._within(b, c['poses']).float()
            if (w * keep).sum() > 0: w = w * keep
        b.clip[idx] = torch.multinomial(w / w.sum(), n, replacement=True, generator=g)
        b.t[idx] = 0; b.k[idx] = 0; b.cnew[idx] = True
        r = lambda: torch.rand(n, device=dv, generator=g)
        # limb damage: sometimes one or two limbs, the legs most often
        lim = torch.ones(n, len(LIMBS), device=dv)
        hurt = r() < c['limb_p']
        for _ in range(2):
            pick = torch.multinomial(torch.tensor([3, 3, 3, 3, 1.5, 1.5, 1.5, 1.5, 0.7, 0.3], device=dv), n, replacement=True, generator=g)
            hv = 0.05 + 0.75 * r()
            sel = hurt & (r() < 0.6)
            lim[sel, pick[sel]] = torch.minimum(lim[sel, pick[sel]], hv[sel])
        b.limbs[idx] = lim
        geared = r() < c['gear_p']
        vests = torch.tensor([0, 2.5, 8, 11, 16], device=dv); helms = torch.tensor([0, 1.4, 1.8, 2.6], device=dv)
        b.vest[idx] = torch.where(geared, vests[torch.randint(0, 5, (n,), device=dv, generator=g)], torch.zeros(n, device=dv))
        b.helmet[idx] = torch.where(geared, helms[torch.randint(0, 4, (n,), device=dv, generator=g)], torch.zeros(n, device=dv))
        b.kg[idx] = b.meta['kg'] * (0.85 + 0.4 * r()); lo, hi = b.recoil_range; hi = max(lo, min(hi, c.get('recoil_max', hi)))  # (the curriculum's cap)
        b.recoil[idx] = torch.exp(math.log(lo) + (math.log(hi) - math.log(lo)) * r()) if b.armed else torch.zeros(n, device=dv)
        b.assist[idx] = c['assist'] * torch.where(r() < 0.25, r(), torch.ones(n, device=dv))  # (some with less help than the stage)
        for k in ('kick', 'onwait', 'burst'): getattr(b, k)[idx] = 0
        b.mstr[idx] = 0.85 + 0.3 * r()  # (motors a little stronger or weaker than the model says: domain randomisation)
        b.fresh[idx] = True
        b.cool[idx] = 0.2 + 0.4 * r(); b.shotT[idx] = 9
        b.act[idx] = 0; b.prev[idx] = 0
        for k in b.ms: b.ms[k][idx] = 0
        b.ms['recopen'][idx] = -1; b.ms['thropen'][idx] = -1; b.ms['pwin'][idx] = -1; b.ms['plab'][idx] = -1; b.ms['tpush'][idx] = 9; b.ms['tsince'][idx] = 9; b.ms['tchg'][idx] = 9
        b.ep_tier[idx] = tier_of[b.clip[idx]].float() if b.armed or self.unarmed_only else torch.full((n,), 4.0, device=dv)  # (the unarmed reported apart, unless they're all there is)
        # the body at the pose, still
        f = self.frame(b)[idx]
        tg = self._anim_targets(b, f)
        qp = b.qpos
        h0, h1 = b.lay['hips']
        qp[idx, 0:3] = f[:, h0:h0 + 3]; qp[idx, 3:7] = f[:, h0 + 3:h0 + 7]
        for i, j in enumerate(self.J):
            if j['type'] == 'ball': qp[idx, j['qa']:j['qa'] + 4] = tg[:, i]
            else: qp[idx, j['qa']] = tg[:, i, 0]
        b.qvel[idx] = 0
        b.qfrc[idx] = 0; b.xfrc[idx] = 0

    def offsets(self, off):
        """The range (rad) of every action slot, for a {bone: rad} map (the rest OFF)."""
        v = torch.full((self.NA,), OFF, device=self.dev)
        for j in self.J:
            r = (off or {}).get(j['bone'].rstrip('LR'))
            if r: v[j['aa']:j['aa'] + j['nv']] = float(r)
        return v

    def noise_floor(self, scale=1.0):
        """The action noise's floor per action (in action units: the joint's radians over its range; the stiffness dials 0.1)."""
        v = torch.zeros(self.ACT, device=self.dev)
        for j in self.J:
            v[j['aa']:j['aa'] + j['nv']] = NOISE_FLOOR.get(j['bone'].rstrip('LR'), 0.1) * scale / self.OFFV[j['aa']]
        v[self.NA:] = 0.1 * scale
        return v.clamp(max=0.6)

    def _within(self, b, names):
        """Per clip, whether every frame is one of these poses (POSES names)."""
        key = tuple(names)
        if getattr(b, 'within_of', None) != (id(b.clips), key):
            E, T, F = b.clips.shape
            lab = self._label(b, b.clips.reshape(E * T, F)).reshape(E, T)
            ok = torch.zeros(NP, dtype=torch.bool, device=self.dev); ok[[POSES.index(nm) for nm in names]] = True
            b.within = ok[lab].all(1); b.within_of = (id(b.clips), key)
        return b.within

    def _kinds(self, b):
        """Per clip: 0 a pose held in place (the host stays within 5 cm, kneeling and leaning don't change; turning to
        aim is allowed), 1 in place but changing pose, 2 walking."""
        if getattr(b, 'kinds_of', None) is not b.clips:
            r0, c0 = b.lay['root'][0], b.lay['cmd'][0]
            rt = b.clips[:, :, r0:r0 + 2]; cm = b.clips[:, :, c0:c0 + 2]
            still = (rt - rt[:, :1]).norm(dim=-1).amax(1) < 0.05
            held = (cm.amax(1) - cm.amin(1)).amax(-1) < 0.1
            if 'pose' in b.lay: pz = b.clips[:, :, b.lay['pose'][0]]; held = held & (pz.amax(1) == pz.amin(1))  # (and the arms' pose)
            b.kinds = torch.where(still & held, 0, torch.where(still, 1, 2)); b.kinds_of = b.clips
        return b.kinds

    def _anim_targets(self, b, f):
        """The clip frame's joint targets: [n, NJ, 4] (balls' quaternions; hinges' angle first; wrists and ankles 0)."""
        n, o = f.shape[0], b.lay['q'][0]
        out = self.T0.repeat(n, 1, 1)
        out[:, self.A_ballj] = f[:, o + self.A_ball]
        out[:, self.A_hingej, 0] = f[:, o + self.A_hinge]
        return out

    # ---------------------------------------------------------------- one controller step for one batch
    def _batch_step(self, b, act):
        dv, J, c = self.dev, self.J, self.cfg
        n = b.n
        f0 = self.frame(b)
        f1 = self.frame(b, (b.t + 1).clamp(max=b.meta['steps'] - 1))
        L = b.lay
        str_ = f0[:, L['str'][0]]
        mm = (str_ / 0.6).clamp(0, 1)
        yaw = f0[:, L['root'][0] + 2]
        aim = f0[:, L['aim'][0]:L['aim'][0] + 3]; has = f0[:, L['aim'][0] + 3] > 0.5
        gaw = f0[:, L['gunAimW'][0]]; brace = f0[:, L['braceW'][0]]
        b.act = act
        b.follow.fill_(float(c.get('follow', 1)))  # (the curriculum's: a buffer, so the captured physics sees it change)
        # muscles: torque limits (strength, limb damage), stiffness from the action
        hv = b.limbs[:, self.limb_idx]
        h = torch.where(hv < 0.3, hv * 0.5, hv).clamp_min(0.02)
        # strength's share of the torque, by muscle group (as js/mjsuspect.js strengthOf)
        sm = lambda a, b_, x: ((x - a) / (b_ - a)).clamp(0, 1) ** 2 * (3 - 2 * ((x - a) / (b_ - a)).clamp(0, 1))
        s_leg, s_arm = 0.15 + 0.85 * sm(0.15, 0.6, str_), 0.3 + 0.7 * sm(0.1, 0.6, str_)
        fmax = self.f * torch.where(self.group >= 2, s_arm[:, None], s_leg[:, None]) * h * b.mstr[:, None]
        # the animation reaches the motors a frame at a time: as at 120, 60 or 30 fps (the game's frame rate varies)
        # (picked at a frame's first decision: at 60 Hz the frame's second decision carries on through the same frame)
        chunk = torch.tensor([2, 4, 8], device=dv)[torch.randint(0, 3, (n,), device=dv, generator=b.gen)]
        if self.cfg.get('chunk'): chunk = torch.full((n,), int(self.cfg['chunk']), device=dv)  # (pinned: the replay test)
        b.chunk = torch.where(b.k == 0, chunk, b.chunk); chunk = b.chunk
        sidx = b.k[:, None] * self.SUB + torch.arange(1, self.SUB + 1, device=dv)[None, :]
        b.S['frw'].copy_((torch.ceil(sidx / chunk[:, None]) * chunk[:, None]).clamp(max=SUB) / SUB)
        # the commands the muscles get: the action, low-pass filtered (cfg filt, seconds: as js/mjsuspect.js), from the
        # first action of an episode
        tau = float(self.cfg.get('filt', 0.0))
        al = math.exp(-self.SUB * STEP / tau) if tau > 0 else 0.0
        ac = act.clamp(-1, 1)
        b.cmd = torch.where(b.cnew[:, None], ac, al * b.cmd + (1 - al) * ac); b.cnew[:] = False
        stiff = torch.pow(2.0, b.cmd[:, self.NA + self.group])
        kp = self.kp * stiff
        # two hands on the gun
        armL = torch.minimum(b.limbs[:, LIMBS.index('uarmL')], b.limbs[:, LIMBS.index('farmL')])
        two = (~torch.tensor(b.pistol or not b.armed, device=dv)) & (brace < 0.5) & (armL >= 0.3)
        if b.eq is not None and b.eq.shape[-1] > 0: b.eq[:, 0] = two.to(b.eq.dtype)
        broken = {s: torch.minimum(b.limbs[:, LIMBS.index('shin' + s)], b.limbs[:, LIMBS.index('thigh' + s)]) < 0.3 for s in 'LR'}
        a_off = b.cmd[:, :self.NA] * self.OFFV
        ids = b.id
        helped = torch.zeros(n, device=dv)
        impact = torch.zeros(n, device=dv)
        fired = torch.zeros(n, dtype=torch.bool, device=dv)
        hit_k = torch.zeros(n, device=dv); hit_dir = torch.zeros(n, 3, device=dv)
        # this step's shots (the host's firing rule) and hits, decided at the start, applied on the first substep
        bore, muzzle, e_ang, e_yaw, e_pitch = self._gun(b, aim)
        dx, dz = aim[:, 0] - f0[:, L['root'][0]], aim[:, 2] - f0[:, L['root'][0] + 1]
        facing = (torch.remainder(torch.atan2(-dx, -dz) - yaw + math.pi, 2 * math.pi) - math.pi).abs() < 0.16
        e_deg = e_ang * 180 / math.pi
        b.kick *= torch.exp(-torch.where(str_ >= 0.4, 7.0, 4.0) * (0.4 + 0.6 * mm) * (self.SUB * STEP))
        b.cool -= self.SUB * STEP
        on = facing & (b.kick < 2.5) & (e_deg < 6 + (1 - mm) * 45 * 1.1) & has
        b.onwait = torch.where(on, torch.zeros_like(b.onwait), b.onwait + self.SUB * STEP)
        fire = (b.cool <= 0) & (on | (b.onwait > 0.8)) & (gaw > 0.3) & has
        deg = b.recoil * 3 * torch.where(str_ < 0.4, 1.6, 1.0) * (1 + 0.6 * (1 - str_))
        b.kick = torch.where(fire, b.kick + deg, b.kick); b.onwait = torch.where(fire, torch.zeros_like(b.onwait), b.onwait)
        b.shotT = torch.where(fire, torch.zeros_like(b.shotT), b.shotT + self.SUB * STEP)
        gap = 60.0 / b.rpm
        if b.auto:
            b.burst = torch.where(fire, torch.where(b.burst > 0, b.burst - 1, torch.randint(2, 8, (n,), device=dv, generator=b.gen).float()), b.burst)
            b.cool = torch.where(fire, torch.where(b.burst > 0, torch.full_like(b.cool, gap), (0.25 + 0.65 * torch.rand(n, device=dv, generator=b.gen)).clamp_min(gap)), b.cool)
        else:
            b.cool = torch.where(fire, (0.25 + 0.65 * torch.rand(n, device=dv, generator=b.gen)).clamp_min(gap), b.cool)
        fired = fire
        b.ms['shots'] += fire.float()
        # where this shot goes: its error as the round leaves, and whether that's on a torso (0.5 m wide) at this range
        shot_hit = fire & (e_deg < torch.atan2(torch.full_like(e_deg, 0.25), (aim - muzzle).norm(dim=-1).clamp_min(0.5)) * 180 / math.pi)
        b.ms['sherr'] += torch.where(fire, e_deg, torch.zeros_like(e_deg)); b.ms['shhit'] += shot_hit.float()
        b.ms['recopen'] = torch.where(fire & (b.ms['recopen'] < 0), torch.zeros_like(b.ms['recopen']), b.ms['recopen'])
        # hits and shoves (from in front, either side)
        rr = lambda: torch.rand(n, device=dv, generator=b.gen)
        hit = rr() < c['hits'] * self.SUB * STEP
        shove = rr() < c['shoves'] * self.SUB * STEP
        ang = yaw + torch.where(rr() < 0.5, -1.0, 1.0) * (0.3 + 0.6 * rr())
        # (a shove from any direction when cfg shove_all: to step, they have to be pushed every way, not only from the front)
        if c.get('shove_all'): ang = torch.where(shove, 2 * math.pi * rr(), ang)
        hit_dir = torch.stack([torch.sin(ang), torch.zeros_like(ang), torch.cos(ang)], -1)  # (from the shooter to them)
        # (a shove between shove_lo and 1 of shove_k: its weak end raised, so none is too slight to need more than standing)
        lo = float(c.get('shove_lo', 0.0))
        hit_k = torch.where(hit, 1.0, 0.0) + torch.where(shove, c['shove_k'] * (lo + (1 - lo) * rr()), 0.0)
        S = b.S
        b.hitlog = torch.cat([hit_k[:, None], hit_dir[:, 0:1], hit_dir[:, 2:3]], -1)
        S['f0'].copy_(f0); S['f1'].copy_(f1); S['yaw'].copy_(yaw); S['aim'].copy_(aim); S['has'].copy_(has.float()); S['gaw'].copy_(gaw)
        S['kp'].copy_(kp); S['fmax'].copy_(fmax); S['a_off'].copy_(a_off); S['brk'].copy_(torch.stack([broken['L'], broken['R']], -1).float())
        S['Fg'].copy_((deg * 0.9 / STEP / 40) * fired.float()); S['Tg'].copy_((deg * 0.12 / STEP / 40) * fired.float())
        S['Fh'].copy_(22 * hit_k / STEP / 4); S['hdir'].copy_(hit_dir)
        if self.graphs:
            if b.graph is None: self._capture(b)
            b.graph.replay()
        else:
            self._sub(b)
        mjw.kinematics(b.m, b.d)  # (the bodies' places brought up to date, as js/mjsuspect.js does after stepping)
        b.helped_step = S['helped'] / self.SUB
        b.target = S['tg'].clone()
        b.k += 1; b.t += (b.k >= self.K).long(); b.k %= self.K  # (the next animation frame, every K decisions)
        return dict(str=str_, yaw=yaw, aim=aim, has=has, gaw=gaw, brace=brace, f0=f1, fp=f0, two=two, impact=S['impact'].clone(), fmax=fmax, fired=fired, shot_e=e_deg, hit_k=hit_k)

    def _sub(self, b):
        """The eight physics steps of a controller step, from b.S only (so they can be captured as one CUDA graph)."""
        S, n, ids, L = b.S, b.n, b.id, b.lay
        f0, f1, yaw, aim, has, gaw, kp, fmax, a_off = S['f0'], S['f1'], S['yaw'], S['aim'], S['has'] > 0.5, S['gaw'], S['kp'], S['fmax'], S['a_off']
        broken = {'L': S['brk'][:, 0] > 0.5, 'R': S['brk'][:, 1] > 0.5}
        S['helped'].zero_(); S['impact'].zero_()
        self.cfg.sealed = True
        for s in range(self.SUB):
            fr = S['frw'][:, s:s + 1]  # [n, 1]
            tg = self._targets(b, f0, f1, fr, yaw, aim, has, gaw, broken)
            # motors (as js/mjsuspect.js motors): hinges, then ball joints, all at once
            qp, qf, bias = b.qpos, b.qfrc, b.bias
            H = self.H
            ah = a_off[:, self.H_aa].clone()
            ah[:, self.H_knee] = ah[:, self.H_knee] * (1 - S['brk'])
            want = torch.maximum(torch.minimum(tg[:, H, 0] + ah, self.hi[H]), self.lo[H])
            tq = kp[:, H] * (want - qp[:, self.H_qa]) + bias[:, self.H_da]
            qf[:, self.H_da] = torch.maximum(torch.minimum(tq, fmax[:, H]), -fmax[:, H])
            B = self.B
            qt = qmul(tg[:, B], from_rotvec(a_off[:, self.B_aa]))
            e = rotvec(qmul(qconj(qp[:, self.B_qa]), qt))
            tq = kp[:, B, None] * e + bias[:, self.B_da]
            tl = tq.norm(dim=-1, keepdim=True); cap = fmax[:, B, None]
            qf[:, self.B_da.reshape(-1)] = (tq * torch.where(tl > cap, cap / tl.clamp_min(1e-9), torch.ones_like(tl))).reshape(n, -1)
            # helpers, gear's weight (the vest on the chest, the helmet on the head, the gun's extra on the gun), impulses
            xf = b.xfrc
            xf.zero_()
            hips_at = f0[:, L['hips'][0]:L['hips'][0] + 3] * (1 - fr) + f1[:, L['hips'][0]:L['hips'][0] + 3] * fr
            hips_q = nlerp(f0[:, L['hips'][0] + 3:L['hips'][0] + 7], f1[:, L['hips'][0] + 3:L['hips'][0] + 7], fr)
            S['helped'] += self._helpers(b, hips_at, hips_q)
            xf[:, ids['chest'], 1] -= b.vest * G; xf[:, ids['neck'], 1] -= b.helmet * G
            xf[:, b.gid, 1] -= (b.kg - b.gun_kg0) * G
            if s == 0:
                # a shot: back along the bore and the muzzle up, for one step (as js/mjsuspect.js recoil); a hit or a shove
                gq = b.xquat[:, b.gid]
                back = qrot(gq, self.ez.expand(n, 3)); side = qrot(gq, self.ex.expand(n, 3))
                xf[:, b.gid, 0:3] += back * S['Fg'][:, None]; xf[:, b.gid, 3:6] += side * S['Tg'][:, None]
                xf[:, ids['chest'], 0] += S['hdir'][:, 0] * S['Fh']; xf[:, ids['chest'], 2] += S['hdir'][:, 2] * S['Fh']
            self._physics(b)
            # how hard the head and chest come down on the floor
            for nm in ('neck', 'chest'):
                y = b.xpos[:, ids[nm], 1]
                S['impact'].copy_(torch.maximum(S['impact'], torch.where(y < 0.35, (-b.qvel[:, 1]).clamp_min(0), torch.zeros_like(y))))
        S['tg'].copy_(tg)
        self.cfg.sealed = False

    def _capture(self, b):
        """Record _sub as a CUDA graph (torch's work and MuJoCo Warp's on one stream)."""
        side = torch.cuda.Stream()
        side.wait_stream(torch.cuda.current_stream())
        snap = {k: v.clone() for k, v in (('qpos', b.qpos), ('qvel', b.qvel))}
        with torch.cuda.stream(side), wp.ScopedStream(wp.stream_from_torch(side), sync_enter=False, sync_exit=False):
            for _ in range(2): self._sub(b)  # (warm up: compile everything first)
        torch.cuda.current_stream().wait_stream(side)
        b.qpos.copy_(snap['qpos']); b.qvel.copy_(snap['qvel'])
        g = torch.cuda.CUDAGraph()
        with torch.cuda.graph(g, capture_error_mode='thread_local'):
            ws = wp.stream_from_torch(torch.cuda.current_stream())
            # (warp joins torch's capture: told so, it allocates and launches the graph-safe way)
            wp.capture_begin(stream=ws, external=True)
            try:
                with wp.ScopedStream(ws, sync_enter=False, sync_exit=False):
                    self._sub(b)
            finally:
                wp.capture_end(stream=ws)
        b.qpos.copy_(snap['qpos']); b.qvel.copy_(snap['qvel'])
        b.graph = g
        g.replay()  # (this step's)

    def _physics(self, b):
        mjw.step(b.m, b.d)

    def _locked(self, i, broken):
        for s in 'LR':
            if i == self.knee[s]: return broken[s]
        return torch.zeros_like(broken['L'])

    def _targets(self, b, f0, f1, fr, yaw, aim, has, gaw, broken):
        """As js/mjsuspect.js targets: the clip's pose (between two frames), feet flat, the wrist aiming, broken knees bent."""
        dv = self.dev
        t0, t1 = self._anim_targets(b, f0), self._anim_targets(b, f1)
        tg = t0.clone()
        tg[:, self.B] = nlerp(t0[:, self.B], t1[:, self.B], fr[:, :, None])
        tg[:, self.H, 0] = t0[:, self.H, 0] * (1 - fr) + t1[:, self.H, 0] * fr
        n, ids = b.n, b.id
        for s in 'LR':
            q = qmul(qconj(b.xquat[:, ids['shin' + s]]), yaw_quat(yaw))
            ex, ey, ez = euler_xyz(q)
            for i in self.ankle[s]:
                v = ex if self.J[i]['axis'] == 'x' else ez
                tg[:, i, 0] = v.clamp(self.lo[i], self.hi[i])
            kn = self.knee[s]
            tg[:, kn, 0] = torch.where(broken[s], torch.minimum(tg[:, kn, 0], torch.full_like(tg[:, kn, 0], -1.1)), tg[:, kn, 0])
        # the gun hand: as far as the wrist reaches toward the target
        gq, hq = b.xquat[:, b.gid], b.xquat[:, ids['handR']]
        bore = qrot(gq, self.enz.expand(n, 3))
        want = aim - b.xpos[:, b.gid]; want = want / want.norm(dim=-1, keepdim=True).clamp_min(1e-9)
        b2, w2 = qrot(qconj(hq), bore), qrot(qconj(hq), want)
        pitch = torch.atan2(b2[:, 1] * w2[:, 2] - b2[:, 2] * w2[:, 1], b2[:, 1] * w2[:, 1] + b2[:, 2] * w2[:, 2])
        yw = torch.atan2(b2[:, 0] * w2[:, 1] - b2[:, 1] * w2[:, 0], b2[:, 0] * w2[:, 0] + b2[:, 1] * w2[:, 1])
        use = has & (gaw > 0.05)
        for i, d in zip(self.wrist, (pitch, yw)):
            v = (b.qpos[:, self.J[i]['qa']] + d * gaw).clamp(self.lo[i], self.hi[i])
            tg[:, i, 0] = torch.where(use, v, torch.zeros_like(v))
        return tg

    def _helpers(self, b, at, q):
        """As js/mjsuspect.js helpers: sideways follow and turning, the assist (up and upright): only while standing
        (as js/mjsuspect.js standing: a foot down, the hips over 0.5 m, the trunk upright). Returns the assist used."""
        ids, xp, xf, M = b.id, b.xpos, b.xfrc, b.mass
        pup = qrot(b.xquat[:, ids['pelvis']], self.ey.expand(b.n, 3))[:, 1]
        grounded = (torch.minimum(xp[:, ids['footL'], 1], xp[:, ids['footR'], 1]) < 0.09) & (xp[:, ids['pelvis'], 1] >= 0.5) & (pup >= 0.5)
        gf = grounded.float()
        p, v = xp[:, ids['pelvis']], b.qvel
        pq = b.xquat[:, ids['pelvis']]
        follow = b.follow  # (never self.cfg here: a number read inside the captured graph is frozen at capture)
        fx = (at[:, 0] - p[:, 0]) * 900 - v[:, 0] * 160; fz = (at[:, 2] - p[:, 2]) * 900 - v[:, 2] * 160
        l = torch.hypot(fx, fz); cap = 0.6 * M * G * follow
        k = torch.where(l > cap, cap / l.clamp_min(1e-9), torch.ones_like(l)) * gf
        P = ids['pelvis']
        xf[:, P, 0] += fx * k; xf[:, P, 2] += fz * k
        f1 = qrot(pq, self.enz.expand(b.n, 3)); f2 = qrot(q, self.enz.expand(b.n, 3))
        dy = torch.atan2(-f2[:, 0], -f2[:, 2]) - torch.atan2(-f1[:, 0], -f1[:, 2]); dy = torch.atan2(torch.sin(dy), torch.cos(dy))
        wy = qrot(pq, v[:, 3:6])[:, 1]
        xf[:, P, 4] += (dy * 700 - wy * 90).clamp(-180, 180) * follow * gf
        a = b.assist
        fy = ((at[:, 1] - p[:, 1]) * 2500 - v[:, 1] * 300)
        fy = torch.maximum(torch.minimum(fy, 1.2 * M * G * a), -0.5 * M * G * a) * gf
        xf[:, P, 1] += fy
        e = qmul(q, qconj(pq)); rv = rotvec(e)
        w = qrot(pq, v[:, 3:6])
        tq = rv * (900 * a)[:, None] - w * (90 * a)[:, None]
        tl = tq.norm(dim=-1, keepdim=True); capt = (400 * a)[:, None]
        tq = tq * torch.where(tl > capt, capt / tl.clamp_min(1e-9), torch.ones_like(tl)) * gf[:, None]
        xf[:, P, 3:6] += tq
        return (fy.abs() / (M * G) + tq.norm(dim=-1) / 400) * gf

    def _gun(self, b, aim):
        """The bore and muzzle (world) and the aim error: angle, yaw and pitch (as js/bodypolicy.js aimError)."""
        n, dv, ids = b.n, self.dev, b.id
        gq, gp = b.xquat[:, b.gid], b.xpos[:, b.gid]
        bore = qrot(gq, self.enz.expand(n, 3))
        muzzle = gp + qrot(gq, b.muzzle_off.expand(n, 3))
        d = aim - muzzle; d = d / d.norm(dim=-1, keepdim=True).clamp_min(1e-9)
        rx, rz = -bore[:, 2], bore[:, 0]; rl = torch.hypot(rx, rz).clamp_min(1e-9)
        r = torch.stack([rx / rl, torch.zeros_like(rx), rz / rl], -1)
        yaw = torch.atan2((d * r).sum(-1), (d * bore).sum(-1))
        up = torch.cross(r, bore, dim=-1)
        pitch = torch.atan2((d * up).sum(-1), (d * bore).sum(-1))
        ang = torch.acos((bore * d).sum(-1).clamp(-1, 1))
        return bore, muzzle, ang, yaw, pitch

    # ---------------------------------------------------------------- the observation (js/mjpolicy.js observe)
    def _observe(self, b, info, push=True):
        n, ids, J = b.n, b.id, self.J
        yaw = info['yaw']
        P = ids['pelvis']
        p, pq = b.xpos[:, P], b.xquat[:, P]
        o = [p[:, 1:2], qrot(qconj(pq), torch.tensor([0., 1., 0.], device=self.dev).expand(n, 3)), to_yaw(b.qvel[:, 0:3], yaw), b.qvel[:, 3:6]]
        for j in J:
            if j['type'] == 'ball':
                q = b.qpos[:, j['qa']:j['qa'] + 4]; o.append(torch.where(q[:, :1] < 0, -q, q))
            else: o.append(b.qpos[:, j['qa']:j['qa'] + 1])
        o.append(b.qvel[:, 6:6 + self.NA])
        tg = b.target
        for i, j in enumerate(J):
            if j['type'] == 'ball': o.append(rotvec(qmul(qconj(b.qpos[:, j['qa']:j['qa'] + 4]), tg[:, i])))
            else: o.append((tg[:, i, 0] - b.qpos[:, j['qa']])[:, None])
        f = info['f0']; L = b.lay
        ha, hq = f[:, L['hips'][0]:L['hips'][0] + 3], f[:, L['hips'][0] + 3:L['hips'][0] + 7]
        o.append(to_yaw(ha - p, yaw)); o.append(rotvec(qmul(qconj(pq), hq)))
        for nm in ('handL', 'handR', 'footL', 'footR', 'neck'): o.append(to_yaw(b.xpos[:, ids[nm]] - p, yaw))
        o.append((b.xpos[:, ids['footL'], 1:2] < 0.08).float()); o.append((b.xpos[:, ids['footR'], 1:2] < 0.08).float())
        bore, muzzle, ang, ey, ep = self._gun(b, info['aim'])
        dd = info['aim'] - muzzle; dist = dd.norm(dim=-1, keepdim=True)
        hm = info['has'][:, None].float()
        o += [to_yaw(bore, yaw) * hm, to_yaw(dd / dist.clamp_min(1e-9), yaw) * hm, dist.clamp(max=30) / 10 * hm, ey[:, None] * hm, ep[:, None] * hm, b.shotT.clamp(max=2)[:, None] * hm]
        o += [info['str'][:, None], b.limbs, (b.kg / 8)[:, None], (b.recoil / 5)[:, None], torch.full((n, 1), 1.0 if b.pistol else 0.0, device=self.dev),
              (b.vest / 16)[:, None], (b.helmet / 3)[:, None], b.assist[:, None], info['two'].float()[:, None], info['gaw'][:, None], info['brace'][:, None]]
        cmd = f[:, L['cmd'][0]:L['cmd'][1]]
        o += [cmd[:, 0:2], (cmd[:, 2:3].clamp(max=6) / 3)]
        o.append(b.act)
        # where the host is taking them: their velocity and turning rate, the animated hips' velocity (over 1/30 s)
        fp, R0, H0 = info['fp'], L['root'][0], L['hips'][0]
        rv = torch.stack([f[:, R0] - fp[:, R0], torch.zeros_like(f[:, R0]), f[:, R0 + 1] - fp[:, R0 + 1]], -1) * 30
        ry = to_yaw(rv, yaw) / 3
        dyaw = f[:, R0 + 2] - fp[:, R0 + 2]
        o += [ry[:, 0:1], ry[:, 2:3], (torch.atan2(torch.sin(dyaw), torch.cos(dyaw)) * 30)[:, None], to_yaw((f[:, H0:H0 + 3] - fp[:, H0:H0 + 3]) * 30, yaw) / 3]
        o.append(f[:, L['phase'][0]:L['phase'][1]])
        # the last decisions' snapshots (as js/mjpolicy.js): joint angles, up, spin, action
        head = torch.cat(o, -1)
        snap = torch.cat([head[:, 10:10 + self.NQ], head[:, 1:4], head[:, 7:10], b.act], -1)
        if b.fresh.any():
            b.hist[b.fresh] = snap[b.fresh][:, None].expand(-1, self.HIST, -1); b.fresh[:] = False
        out = torch.cat([head, b.hist.reshape(n, -1)], -1)
        if push: b.hist = torch.cat([b.hist[:, 1:], snap[:, None]], 1)
        assert out.shape[1] == self.OBS, out.shape
        return out, (ang, ey, ep)

    # ---------------------------------------------------------------- reward and episode ends
    def _reward(self, b, info, aimerr, act):
        dv, n = self.dev, b.n
        ang = aimerr[0] * 180 / math.pi
        str_ = info['str']
        engaged = info['has'] & (info['gaw'] > 0.5)
        r = torch.zeros(n, device=dv)
        r += torch.where(engaged, torch.exp(-(ang / 3) ** 2) + 0.5 * torch.exp(-(ang / 15) ** 2) - 0.6 * ang.clamp(max=180) / 180, torch.zeros_like(ang))
        # the pose: following the animation (joints), the hips where the animation has them
        tg = b.target
        eb = rotvec(qmul(qconj(b.qpos[:, self.B_qa]), tg[:, self.B])).norm(dim=-1)  # [n, balls] (all balls count)
        eh = (tg[:, self.H, 0] - b.qpos[:, self.H_qa]).abs()[:, self.pose_idx_h]
        err = (eb.sum(-1) + eh.sum(-1)) / float(self.pose_mask.sum())
        # (for a second after a hard shove, the animation counts for a quarter: to recover, the body has to leave it)
        hurt = (b.ms['tpush'] < 1.0) | (info['hit_k'] >= PUSH_K)
        relax = torch.where(hurt, torch.full_like(err, 0.25), torch.ones_like(err))
        r += 0.3 * relax * torch.exp(-(err / 0.3) ** 2)
        P = b.id['pelvis']; f = info['f0']; L = b.lay
        dh = b.xpos[:, P, 1] - f[:, L['hips'][0] + 1]
        dq = rotvec(qmul(qconj(b.xquat[:, P]), f[:, L['hips'][0] + 3:L['hips'][0] + 7])).norm(dim=-1)
        r += 0.3 * relax * torch.exp(-(dh / 0.1) ** 2) * torch.exp(-(dq / 0.3) ** 2)
        # keeping up: the body where the host has the suspect (the animation's hips, on the floor), on its own feet
        lag = (b.xpos[:, P, [0, 2]] - f[:, [L['hips'][0], L['hips'][0] + 2]]).norm(dim=-1)
        r += 0.4 * relax * torch.exp(-(lag / 0.25) ** 2)
        lost = lag > 1.5
        # the capture point: the centre of mass where it will be in a moment (its position plus its velocity over the time
        # a pendulum of that height takes to fall), wanted over something the body is standing or kneeling on: the nearest
        # foot (down) or knee (down). Stepping the foot to it, or turning the leg under it, is what earns it.
        mass = b.mass_v[None, :, None]
        com = (b.xipos * mass).sum(1) / mass.sum(1)
        v = torch.where(b.ms['secs'][:, None] > 0, (com - b.com_prev) / (self.SUB * STEP), torch.zeros_like(com))
        b.com_prev = com.clone()
        cp = com[:, [0, 2]] + v[:, [0, 2]] * torch.sqrt(com[:, 1:2].clamp_min(0.2) / 9.81)
        sup = torch.stack([b.xpos[:, b.id[k]] for k in ('footL', 'footR', 'shinL', 'shinR')], 1)  # [n, 4, 3]
        down = torch.stack([sup[:, 0, 1] < 0.09, sup[:, 1, 1] < 0.09, sup[:, 2, 1] < 0.16, sup[:, 3, 1] < 0.16], -1)
        dcp = (sup[:, :, [0, 2]] - cp[:, None]).norm(dim=-1)
        dcp = torch.where(down, dcp, torch.full_like(dcp, 1.0)).amin(-1)
        r += 0.5 * torch.exp(-(dcp / 0.2) ** 2)
        # standing, while they have the strength to (blended across the collapse point: no cliff)
        wup = ((str_ - 0.25) / 0.15).clamp(0, 1)
        up = qrot(b.xquat[:, P], torch.tensor([0., 1., 0.], device=dv).expand(n, 3))[:, 1]
        r += 0.2 * wup * up + 0.1 * wup
        head = b.xpos[:, b.id['neck'], 1]
        fell = (wup > 0.5) & (head < 0.75) & (b.limbs[:, :4].min(-1).values >= 0.3)
        r -= 10 * wup * fell.float() + 5 * lost.float()
        r -= (1 - wup) * 0.5 * (info['impact'] - 1.5).clamp_min(0) ** 2
        # the helper, and effort
        r -= 1.0 * b.helped_step
        r -= 0.02 * (act ** 2).mean(-1) + 0.1 * ((act - b.prev) ** 2).mean(-1)
        # each shot: where it went (the body doesn't choose when, but it holds the gun steady for it)
        fired, shot_e = info['fired'], info['shot_e']
        r += torch.where(fired, torch.exp(-(shot_e / 2) ** 2), torch.zeros_like(shot_e))
        b.prev = act.clone()
        bad = ~torch.isfinite(b.qpos).all(-1) | (b.qpos[:, 1].abs() > 50)
        r = torch.where(bad, torch.full_like(r, -10), r)
        # metrics
        m = b.ms
        m['ret'] += r; m['len'] += 1; m['helped'] += b.helped_step; m['lag'] += lag
        m['errs'] += torch.where(engaged, ang, torch.zeros_like(ang)); m['errn'] += engaged.float(); m['on'] += (engaged & (ang < 4)).float()
        ro = m['recopen'] >= 0
        m['recopen'] = torch.where(ro, m['recopen'] + self.SUB * STEP, m['recopen'])
        done_rec = ro & engaged & ((ang < 4) | (m['recopen'] > 1))
        m['recs'] += torch.where(done_rec, m['recopen'].clamp(max=1), torch.zeros_like(ang)); m['recn'] += done_rec.float()
        m['recopen'] = torch.where(done_rec, torch.full_like(ang, -1), m['recopen'])
        m['fell'] = torch.maximum(m['fell'], fell.float()); m['impact'] = torch.maximum(m['impact'], info['impact'])
        # how far a shot throws the aim: the peak of the error past where it was as the round left, over the next 0.3 s
        # (a new shot closes the last one's)
        tw = m['thropen'] >= 0
        m['thrpk'] = torch.where(tw & engaged, torch.maximum(m['thrpk'], ang - m['thrbase']), m['thrpk'])  # (while still aiming)
        m['thropen'] = torch.where(tw, m['thropen'] + self.SUB * STEP, m['thropen'])
        shut = tw & ((m['thropen'] >= 0.3) | fired)
        m['thrs'] += torch.where(shut, m['thrpk'], torch.zeros_like(ang)); m['thrn'] += shut.float()
        m['thropen'] = torch.where(fired, torch.full_like(ang, self.SUB * STEP), torch.where(shut, torch.full_like(ang, -1), m['thropen']))
        m['thrbase'] = torch.where(fired, shot_e, m['thrbase'])
        m['thrpk'] = torch.where(fired & engaged, (ang - shot_e).clamp_min(0), torch.where(fired | shut, torch.zeros_like(ang), m['thrpk']))
        trunc = b.t >= b.meta['steps'] - 1
        term = fell | bad | lost
        self._control_metrics(b, info, fell)
        return r, term, trunc

    def _label(self, b, f):
        """What each body is doing (an index into POSES), from a clip frame."""
        L = b.lay; c0 = L['cmd'][0]
        kneel, lean, speed = f[:, c0] > 0.5, f[:, c0 + 1].abs() > 0.3, f[:, c0 + 2]
        lab = torch.where(kneel, torch.where(lean, 3, 1), torch.where(lean, 2, 0))
        if 'pose' in L:
            pz = f[:, L['pose'][0]].round().long()
            lab = torch.where(pz > 0, pz + 3, lab)
        return torch.where(speed > 0.2, NP - 1, lab)

    def _control_metrics(self, b, info, down):
        """Body control, aim aside: falls per minute, unprovoked (nothing hit or shoved them in the last 1.5 s) or after a
        push; surviving hard shoves (PUSH_K and up, for 1.5 s); falls by pose and by the change of pose they came within
        2 s of; and holding still: feet sliding, stray steps, sway."""
        m, n, dv, dt = b.ms, b.n, self.dev, self.SUB * STEP
        ar = torch.arange(n, device=dv)
        f = info['f0']; lab = self._label(b, f)
        m['secs'] += dt
        hk = info['hit_k']
        ids, xp = b.id, b.xpos
        feet = torch.cat([xp[:, ids['footL'], 0::2], xp[:, ids['footR'], 0::2]], -1)  # [n, 4]: xz, xz
        m['tpush'] = torch.where(hk >= PUSH_K, torch.zeros_like(hk), m['tpush'] + dt)
        m['tsince'] = torch.where(hk > 0, torch.zeros_like(hk), m['tsince'] + dt)
        # pose time, and changes of pose
        first = m['plab'] < 0
        prev = torch.where(first, lab.float(), m['plab']).long()
        chg = (prev != lab) & ~first
        m['tn'][ar[chg], (prev * NP + lab)[chg]] += 1
        m['tfrom'] = torch.where(chg, prev.float(), m['tfrom']); m['tto'] = torch.where(chg, lab.float(), m['tto'])
        m['tchg'] = torch.where(chg, torch.zeros_like(m['tchg']), m['tchg'] + dt)
        m['plab'] = lab.float()
        m['ptime'][ar, lab] += dt
        # a hard shove opens a window; 1.5 s up and it's survived (a new one closes the last, survived)
        pw = m['pwin'] >= 0
        hard = hk >= PUSH_K
        m['pwin'] = torch.where(pw, m['pwin'] + dt, m['pwin'])
        ok = pw & ~down & ((m['pwin'] >= 1.5) | hard)
        m['push_ok'] += ok.float(); m['push_n'] += ok.float()
        m['push_n'] += (pw & down).float()
        # how far a foot moved in the window (a step, a lunge, a leg turned under): its largest move from where it
        # stood when the shove came
        disp = (feet - m['fbase']).reshape(n, 2, 2).norm(dim=-1).amax(-1)
        m['smax'] = torch.where(pw, torch.maximum(m['smax'], disp), m['smax'])
        # (counted only for shoves survived, with no change of pose in the window: a falling body's feet move, and so do
        # the animation's when it changes pose)
        closing = ok & (m['tchg'] >= 1.5)
        m['step_sum'] += torch.where(closing, m['smax'], torch.zeros_like(disp)); m['step_n'] += closing.float()
        m['step_big'] += (closing & (m['smax'] > 0.10)).float()
        m['pwin'] = torch.where(hard & ~down, torch.zeros_like(m['pwin']), torch.where(ok | down, torch.full_like(m['pwin'], -1), m['pwin']))
        m['fbase'] = torch.where(hard[:, None], feet, m['fbase']); m['smax'] = torch.where(hard, torch.zeros_like(disp), m['smax'])
        # falls
        prov = m['tsince'] < 1.5
        fu, fp = down & ~prov, down & prov
        m['fall_u'] += fu.float(); m['fall_p'] += fp.float()
        m['pfall'][ar[fu], lab[fu]] += 1
        tf = fu & (m['tchg'] < 2)
        m['tfall'][ar[tf], (m['tfrom'] * NP + m['tto']).long()[tf]] += 1
        # holding still: feet sliding while down, feet lifting, the hips swaying
        r2 = b.lay['root'][0] + 2
        turn = torch.atan2(torch.sin(f[:, r2] - info['fp'][:, r2]), torch.cos(f[:, r2] - info['fp'][:, r2])).abs() / dt
        # (not walking, not turning to face something, and not just pushed: stepping to catch a shove is good)
        still = (f[:, b.lay['cmd'][0] + 2] < 0.05) & (lab != NP - 1) & (turn < 0.2) & ~prov & (m['tchg'] >= 1.0)  # (nor changing pose: the animation moves the feet)
        fd = torch.stack([xp[:, ids['footL'], 1] < 0.08, xp[:, ids['footR'], 1] < 0.08], -1).float()
        valid = (m['secs'] > dt + 1e-6)[:, None]
        both = (fd * m['fdown'] > 0.5) & valid & still[:, None]
        slide = (feet - m['fprev']).reshape(n, 2, 2).norm(dim=-1)
        m['slip'] += (slide * (both & (slide > 0.003)).float()).sum(-1)  # (a slide, not jitter)
        m['steps'] += ((m['fdown'] > 0.5) & (fd < 0.5) & valid & still[:, None]).float().sum(-1)
        v2 = b.qvel[:, 0] ** 2 + b.qvel[:, 2] ** 2
        m['sway2'] += torch.where(still, v2 * dt, torch.zeros_like(v2)); m['still_s'] += still.float() * dt
        m['fprev'] = feet.clone(); m['fdown'] = fd

    # ---------------------------------------------------------------- the public face
    def reset(self):
        outs, privs = [], []
        self.updates = 0
        self._friction()
        for b in self.batches:
            idx = torch.arange(b.n, device=self.dev)
            self._sample(b, idx)
            mjw.forward(b.m, b.d)
            info = self._peek(b)
            outs.append(self._observe(b, info, push=False)[0]); privs.append(self._privileged(b, info))
        self.priv = torch.cat(privs)
        return torch.cat(outs)

    def _friction(self):
        """The floor and the soles: friction from 0.5 to 1.2, a new value per weapon class every few steps."""
        for b in self.batches:
            fr = 0.5 + 0.7 * torch.rand((), device=self.dev, generator=b.gen)
            gf = wp.to_torch(b.m.geom_friction)  # [1, ngeom, 3]
            for g in b.fric_geoms: gf[0, g, 0] = fr
            b.fric = float(fr)

    def _privileged(self, b, info):
        """What the critic sees and the controller doesn't (training only): where the animation goes in the next
        0.13 and 0.27 s, which parts are on the floor, every joint's torque limit, the motors' strength, the friction,
        this step's hit or shove, the helpers."""
        n, dv, L, P = b.n, self.dev, b.lay, b.id['pelvis']
        p, pq, yaw = b.xpos[:, P], b.xquat[:, P], info['yaw']
        out = []
        for k in (4, 8):
            fk = b.clips[b.clip, (b.t + k).clamp(max=b.meta['steps'] - 1)]
            H0 = L['hips'][0]
            out += [to_yaw(fk[:, H0:H0 + 3] - p, yaw), rotvec(qmul(qconj(pq), fk[:, H0 + 3:H0 + 7]))]
        nf = (b.xpos[:, 1:, 1] < 0.12).float()  # (every body: near the floor)
        if not b.armed: nf = torch.cat([nf[:, :b.id['handR']], torch.zeros(n, 1, device=dv), nf[:, b.id['handR']:]], -1)  # (no gun: its place kept)
        out.append(nf)
        out.append(info.get('fmax', torch.zeros(n, self.NJ, device=dv)) / self.f)
        out += [b.mstr[:, None], torch.full((n, 1), b.fric, device=dv), b.hitlog, b.assist[:, None], b.follow[:, None]]
        pv = torch.cat(out, -1)
        assert pv.shape[1] == self.PRIV, pv.shape
        return pv

    def _peek(self, b):
        f = self.frame(b); L = b.lay
        n = b.n
        return dict(str=f[:, L['str'][0]], yaw=f[:, L['root'][0] + 2], aim=f[:, L['aim'][0]:L['aim'][0] + 3], has=f[:, L['aim'][0] + 3] > 0.5,
                    gaw=f[:, L['gunAimW'][0]], brace=f[:, L['braceW'][0]], f0=f, fp=f, two=torch.zeros(n, dtype=torch.bool, device=self.dev),
                    impact=torch.zeros(n, device=self.dev))

    def step(self, act):
        obs, rews, dones, eps, privs = [], [], [], [], []
        o = 0
        for b in self.batches:
            a = act[o:o + b.n].clamp(-1, 1); o += b.n
            info = self._batch_step(b, a)
            ob, aimerr = self._observe(b, info)
            pv = self._privileged(b, info)
            r, term, trunc = self._reward(b, info, aimerr, a)
            done = term | trunc
            ep = None
            if done.any():
                idx = done.nonzero(as_tuple=True)[0]
                m = b.ms
                nan = lambda num, den: torch.where(den > 0, num / den.clamp_min(1), torch.full_like(num, float('nan')))  # (none: not counted)
                ep = dict(tier=b.ep_tier[idx], ret=m['ret'][idx], len=m['len'][idx], err=nan(m['errs'][idx], m['errn'][idx]),
                          on=nan(m['on'][idx], m['errn'][idx]), rec=nan(m['recs'][idx], m['recn'][idx]), shots=m['shots'][idx],
                          shot_err=nan(m['sherr'][idx], m['shots'][idx]), hit=nan(m['shhit'][idx], m['shots'][idx]), throw=nan(m['thrs'][idx], m['thrn'][idx]),
                          **{k: m[k][idx] for k in ('secs', 'fall_u', 'fall_p', 'push_n', 'push_ok', 'still_s', 'slip', 'steps', 'sway2', 'step_sum', 'step_n', 'step_big', 'ptime', 'pfall', 'tn', 'tfall')},
                          fell=m['fell'][idx], impact=m['impact'][idx], helped=m['helped'][idx] / m['len'][idx].clamp_min(1), assist=b.assist[idx],
                          lag=m['lag'][idx] / m['len'][idx].clamp_min(1))
                ep = {k: v.clone() for k, v in ep.items()}
                self._sample(b, idx)
                mjw.forward(b.m, b.d)
                pk = self._peek(b)
                ob2, _ = self._observe(b, pk, push=False)
                ob[idx] = ob2[idx]
                pv[idx] = self._privileged(b, pk)[idx]
            obs.append(ob); rews.append(r); dones.append(done); eps.append(ep); privs.append(pv)
        ep = {}
        for e in eps:
            if e is None: continue
            for k, v in e.items(): ep.setdefault(k, []).append(v)
        ep = {k: torch.cat(v) for k, v in ep.items()}
        self.priv = torch.cat(privs)  # (for the critic only: never the controller)
        self.updates += 1
        if self.updates % 4 == 0: self._friction()
        return torch.cat(obs), torch.cat(rews), torch.cat(dones), ep

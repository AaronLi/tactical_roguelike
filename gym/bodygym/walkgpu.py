"""The walker's gym on the GPU (gym/WALK_DESIGN.md): thousands of walkers (gym/mujoco/walker.xml, js/mjbody.ts
MjBody.WALKER) stepped at once with MuJoCo Warp, everything else in torch. No reference motion anywhere: the action is
an absolute PD target around the one neutral standing pose, plus a stiffness for each group of joints.

Milestone 2 of the design: stages 0-2 (stand with the assist; walk with the assist and a forward pull, both eased off;
walk alone at every commanded speed and turn), the fixed clock (§4.3), plain torque clamps (no MTG yet), a flat floor.

    env = WalkGpuEnv(n=16384)
    obs = env.reset()                          # [N, OBS] on the GPU
    obs, rew, done, info = env.step(act)       # act [N, ACT] in -1..1; episodes restart themselves
    env.obs_mirror(obs), env.act_mirror(act)   # the left/right mirror of an observation, an action (bodygym/mirror.py)

The body is y up, forward -z, its left on -x. The heading frame is the pelvis's yaw alone. 60 decisions a second, 4
physics steps of 1/240 s each, captured as one CUDA graph."""
import json
import math
import os
import subprocess

import mujoco
import numpy as np
import torch
import warp as wp
import mujoco_warp as mjw

from .mjgpu import qmul, qconj, qrot, rotvec, from_rotvec, yaw_quat
from .mirror import Layout, JointMap

HERE = os.path.dirname(os.path.abspath(__file__))
GYM = os.path.normpath(os.path.join(HERE, '..'))
ROOT = os.path.normpath(os.path.join(GYM, '..'))
STEP = 1 / 240
SUB = 4                 # physics steps per decision (60 Hz)
DT = STEP * SUB
G = 9.81
EP_LEN = 1200           # decisions in an episode (20 s)
FILT = 0.03             # the action's low-pass filter, its time constant (s)
GROUPS = ['legL', 'legR', 'trunk', 'armL', 'armR']  # the stiffness groups
ROT6 = (1, -1, -1, -1, 1, 1)  # a rotation's first two matrix columns under the mirror (mirror.py Layout.rot6)
# the reward's weights (§4.2). energy: its full weight, reached as env.energy_k goes 0 to 1 (the trainer's ramp)
W = dict(vel=1.0, turn=0.5, alive=0.2, upright=0.2, slip=0.3, clear=0.2, clock=0.5, smooth=0.05, limits=0.1, energy=0.6, head=0.1, angmom=0.1, fall=10.0)
EFFORT = 0.3            # the energy term's activation part: 0.3 x the mean over joints of (torque / its limit)^2
# the stages (§6): commands, the assist (up and upright on the pelvis) and the pull (toward the commanded velocity)
STAGES = [dict(name='stand', vmin=0.0, vmax=0.0, side=0.0, turn=0.0, still=1.0, pull=0.0, dr=False),
          dict(name='walk, helped', vmin=0.4, vmax=1.2, side=0.0, turn=0.0, still=0.0, pull=1.0, dr=False),
          dict(name='walk, alone', vmin=0.0, vmax=1.8, side=0.3, turn=1.0, still=0.1, pull=0.0, dr=True)]


def node(js):
    return subprocess.run(['node', '--no-warnings', '-e', js], cwd=ROOT, capture_output=True, text=True, check=True).stdout


def rot6(q):
    """The first two columns of a quaternion's (w x y z) rotation matrix, column by column: [.., 6]."""
    w, x, y, z = q.unbind(-1)
    c0 = torch.stack([1 - 2 * (y * y + z * z), 2 * (x * y + w * z), 2 * (x * z - w * y)], -1)
    c1 = torch.stack([2 * (x * y - w * z), 1 - 2 * (x * x + z * z), 2 * (y * z + w * x)], -1)
    return torch.cat([c0, c1], -1)


class WalkGpuEnv:
    def __init__(self, n=4096, device='cuda', seed=1, graphs=True, stage=0):
        self.n, self.dev, self.graphs = n, torch.device(device), graphs
        dv = self.dev
        self.gen = torch.Generator(device=dv); self.gen.manual_seed(seed)
        # ---- the body, as the game makes it
        J = json.loads(node("const { MjBody: M } = require('./dist/js/mjbody.js'); process.stdout.write(JSON.stringify(M.joints(M.WALKER)))"))
        qa, da = 7, 6
        for j in J:
            j['qa'], j['da'] = qa, da; qa += j['nq']; da += j['nv']
        self.J = J
        xml = open(os.path.join(GYM, 'mujoco', 'walker.xml')).read()
        mjm = mujoco.MjModel.from_xml_string(xml)
        for j in J:
            if not j.get('passive'): mjm.dof_damping[j['da']:j['da'] + j['nv']] = j['kv']
        self.mjm = mjm
        self.mass = float(mjm.body_mass[1:].sum())
        mjd = mujoco.MjData(mjm)
        mujoco.mj_forward(mjm, mjd)
        # (standing height: the pelvis lowered until the lowest point of a foot is on the floor)
        low = min(mjd.geom_xpos[mjm.geom(nm).id][1] - (mjm.geom_size[mjm.geom(nm).id][0] if mjm.geom_type[mjm.geom(nm).id] == mujoco.mjtGeom.mjGEOM_CAPSULE else mjm.geom_size[mjm.geom(nm).id][1])
                  for nm in ('heelL', 'soleL', 'foreL'))
        self.h0 = float(mjd.qpos[1] - low)
        self.qpos0 = torch.tensor(mjd.qpos, device=dv, dtype=torch.float32); self.qpos0[1] = self.h0
        self.m = mjw.put_model(mjm)
        self.d = mjw.put_data(mjm, mjd, nworld=n, nconmax=24, njmax=128)
        t = wp.to_torch
        self.qpos, self.qvel, self.xpos, self.xquat, self.gxpos = t(self.d.qpos), t(self.d.qvel), t(self.d.xpos), t(self.d.xquat), t(self.d.geom_xpos)
        self.qfrc, self.xfrc = t(self.d.qfrc_applied), t(self.d.xfrc_applied)
        self.xipos = t(self.d.xipos)
        # (per-world model fields, for the randomization: each world its own masses, inertias and friction)
        def batch(field):
            a = getattr(self.m, field)
            setattr(self.m, field, wp.array(np.repeat(a.numpy(), n, 0), dtype=a.dtype, device=a.device))
            return wp.to_torch(getattr(self.m, field))
        self.bmass, self.binert, self.gfric = batch('body_mass'), batch('body_inertia'), batch('geom_friction')
        self.bmass0, self.binert0, self.gfric0 = self.bmass[0].clone(), self.binert[0].clone(), self.gfric[0].clone()
        self.fric_g = torch.tensor([mjm.geom(nm).id for nm in ('floor', 'heelL', 'soleL', 'foreL', 'heelR', 'soleR', 'foreR')], device=dv)
        self.bid = {mjm.body(i).name: i for i in range(mjm.nbody)}
        self.gid = {nm: mjm.geom(nm).id for nm in ('heelL', 'soleL', 'foreL', 'heelR', 'soleR', 'foreR')}
        # ---- the actuated joints: hinges and balls, in J order (the action's order: mirror.py JointMap.act)
        act = [i for i, j in enumerate(J) if not j.get('passive')]
        self.H = [i for i in act if J[i]['type'] == 'hinge']; self.B = [i for i in act if J[i]['type'] == 'ball']
        L = lambda xs: torch.tensor(xs, device=dv)
        self.H_qa, self.H_da = L([J[i]['qa'] for i in self.H]), L([J[i]['da'] for i in self.H])
        self.B_qa = L([[J[i]['qa'] + k for k in range(4)] for i in self.B]); self.B_da = L([[J[i]['da'] + k for k in range(3)] for i in self.B])
        D2R = math.pi / 180
        self.h_lo, self.h_hi = L([J[i]['lo'] * D2R for i in self.H]).float(), L([J[i]['hi'] * D2R for i in self.H]).float()
        self.b_rng = L([J[i]['range'] * D2R for i in self.B]).float()
        self.kp_h, self.f_h = L([J[i]['kp'] for i in self.H]).float(), L([J[i]['f'] for i in self.H]).float()
        self.kp_b, self.f_b = L([J[i]['kp'] for i in self.B]).float(), L([J[i]['f'] for i in self.B]).float()
        # where each action number goes: the joints' (ball 3, hinge 1) in J order, then the stiffness groups
        slots, o = {}, 0
        for i in act:
            k = 3 if J[i]['type'] == 'ball' else 1
            slots[i] = list(range(o, o + k)); o += k
        self.NA = o
        self.a_h = L([slots[i][0] for i in self.H]); self.a_b = L([slots[i] for i in self.B])
        self.ACT = self.NA + len(GROUPS)
        grp = lambda j: 'trunk' if not j['side'] else ('leg' if j['bone'][:-1] in ('thigh', 'shin', 'foot', 'toe') else 'arm') + j['side']
        self.g_h = L([GROUPS.index(grp(J[i])) for i in self.H]); self.g_b = L([GROUPS.index(grp(J[i])) for i in self.B])
        # hinges' observation and limits: all of them (the toes too)
        self.Ho = [i for i, j in enumerate(J) if j['type'] == 'hinge']
        self.Ho_qa = L([J[i]['qa'] for i in self.Ho])
        self.ho_lo, self.ho_hi = L([J[i]['lo'] * D2R for i in self.Ho]).float(), L([J[i]['hi'] * D2R for i in self.Ho]).float()
        self.Bo = [i for i, j in enumerate(J) if j['type'] == 'ball']
        # ---- the mirror maps (bodygym/mirror.py): the observation, the action, the critic's extras
        jm = JointMap(J); self.jm = jm
        ma = Layout().piece(*jm.act()).piece([1, 0, 2, 4, 3], [1] * 5)
        jq = jm._block(lambda j: 6 if j['type'] == 'ball' else 1, lambda j: ROT6 if j['type'] == 'ball' else jm._hinge(j), lambda j: True)
        mo = Layout().scalar(1).vec(1).vec(1).axial(1).piece(*jq).piece(*jm.v())
        mo.piece(ma.perm, ma.sign).piece(ma.perm, ma.sign)  # (the last action, the filtered command)
        mo.scalar(1).neg(2).swap(2).scalar(1)                # (the command: forward, side, turn; the clock; standing still)
        self.OBS = mo.size
        self.mo, self.ma = mo, ma
        self.mp = Layout().scalar(3).swap(1).swap(1).scalar(1).scalar(3)  # (assist, kp and torque scales; feet down; feet heights; the pull; friction, delay, mass scale)
        self.PRIV = self.mp.size
        self.ey = torch.tensor([0.0, 1.0, 0.0], device=dv); self.enz = torch.tensor([0.0, 0.0, -1.0], device=dv)
        self.alpha = 1 - math.exp(-DT / FILT)
        self.energy_k = 0.0  # (the energy term's share of its weight: the trainer ramps it)
        self.foot_x = torch.tensor([self.H.index(i) for i, j in enumerate(J) if j['name'] in ('footL_x', 'footR_x')], device=dv)
        self._alloc()
        self.set_stage(stage)
        self.graph = None

    # ------------------------------------------------------------------ state
    def _alloc(self):
        n, dv = self.n, self.dev
        z = lambda *s: torch.zeros(n, *s, device=dv)
        self.filt, self.last, self.prev_act = z(self.ACT), z(self.ACT), z(self.ACT)
        self.cmd = z(3); self.still = z(); self.phase = z(); self.freq = z()
        self.t = torch.zeros(n, dtype=torch.long, device=dv); self.tcmd = torch.zeros(n, dtype=torch.long, device=dv)
        self.kps, self.fs = torch.ones(n, device=dv), torch.ones(n, device=dv)
        self.feet_prev = z(2, 3); self.fresh = torch.ones(n, dtype=torch.bool, device=dv); self.fresh_1 = self.fresh.clone(); self.fresh2 = self.fresh.clone()
        self.lat = torch.zeros(n, dtype=torch.bool, device=dv); self.lag = z(self.ACT)  # (the action delay: one decision late, or none)
        self.fric = torch.ones(n, device=dv); self.mscale = torch.ones(n, device=dv)
        nb = self.mjm.nbody
        self.head_p, self.head_v, self.head_q, self.xi_prev = z(3), z(3), z(4), z(nb, 3)
        self.MS = ('ret', 'verr', 'werr', 'cot_w', 'cot_d', 'len', 'effort', 'ankle', 'heel', 'stance', 'head', 'angmom')
        self.ms = {k: z() for k in self.MS}
        # what the captured physics reads (tensors only: a number read inside the graph is frozen at capture)
        self.S = dict(th=z(len(self.H)), tb=z(len(self.B), 4), kh=z(len(self.H)), kb=z(len(self.B)), fh=z(len(self.H)), fb=z(len(self.B)),
                      assist=z(), pull=z(), vgoal=z(3), yq=z(4), work=z(), effort=z(), ankle=z())

    def set_stage(self, stage, assist=None):
        self.stage = stage; self.st = STAGES[stage]
        if assist is not None: self.assist = float(assist)
        elif not hasattr(self, 'assist'): self.assist = 1.0

    def _rand(self, *s):
        return torch.rand(*s, device=self.dev, generator=self.gen)

    def _commands(self, idx):
        """New commands for these envs (§4.1): forward speed, side speed and turn rate; a share told to stand still."""
        k, st = idx.numel(), self.st
        still = self._rand(k) < st['still']
        v = st['vmin'] + (st['vmax'] - st['vmin']) * self._rand(k)
        sd = (self._rand(k) * 2 - 1) * st['side']; tr = (self._rand(k) * 2 - 1) * st['turn']
        c = torch.stack([v, sd, tr], -1) * (~still)[:, None]
        self.cmd[idx] = c; self.still[idx] = still.float()
        # the clock (§4.3): a stride a cycle, quicker the faster (about 1 Hz, 2 steps a second, at 1.3 m/s)
        self.freq[idx] = 0.75 + 0.2 * c[:, 0].abs() + 0.1 * c[:, 2].abs()
        self.tcmd[idx] = (180 + 180 * self._rand(k)).long()  # (3 to 6 s)

    def _reset(self, idx):
        if idx.numel() == 0: return
        k, dv = idx.numel(), self.dev
        q = self.qpos0.expand(k, -1).clone()
        yaw = (self._rand(k) * 2 - 1) * math.pi
        q[:, 3:7] = yaw_quat(yaw)
        # (a little off the neutral pose: the hinges a few degrees, the balls a small turn)
        for i in self.Ho:
            j = self.J[i]
            if not j.get('passive'): q[:, j['qa']] = ((self._rand(k) * 2 - 1) * 0.05).clamp(self.ho_lo[self.Ho.index(i)], self.ho_hi[self.Ho.index(i)])
        for i in self.Bo:
            qa = self.J[i]['qa']
            q[:, qa:qa + 4] = from_rotvec((self._rand(k, 3) * 2 - 1) * 0.05)
        self.qpos[idx] = q
        self.qvel[idx] = (self._rand(k, self.mjm.nv) * 2 - 1) * 0.05
        self.filt[idx] = 0; self.last[idx] = 0; self.prev_act[idx] = 0
        self.t[idx] = 0; self.phase[idx] = self._rand(k)
        self._commands(idx)
        nb = self.mjm.nbody
        if self.st['dr']:  # (domain randomization from stage 2, §6: the motors' gains and limits, each link's mass, the feet's friction, a decision's delay)
            self.kps[idx] = 0.8 + 0.4 * self._rand(k); self.fs[idx] = 0.85 + 0.3 * self._rand(k)
            ms = 0.9 + 0.2 * self._rand(k, nb)
            self.fric[idx] = 0.5 + 0.7 * self._rand(k); self.lat[idx] = self._rand(k) < 0.5
        else:
            self.kps[idx] = 1; self.fs[idx] = 1
            ms = torch.ones(k, nb, device=dv); self.fric[idx] = self.gfric0[0, 0]; self.lat[idx] = False
        self.bmass[idx] = self.bmass0 * ms; self.binert[idx] = self.binert0 * ms[..., None]; self.mscale[idx] = ms[:, 1:].mean(-1)
        fr = self.gfric0.expand(k, -1, -1).clone(); fr[:, self.fric_g, 0] = self.fric[idx][:, None]; self.gfric[idx] = fr
        self.lag[idx] = 0
        self.fresh[idx] = True
        for kk in self.MS: self.ms[kk][idx] = 0

    def reset(self):
        self._reset(torch.arange(self.n, device=self.dev))
        mjw.kinematics(self.m, self.d)
        return self._observe()

    # ------------------------------------------------------------------ physics
    def _sub(self):
        """The four physics steps of a decision, from self.S only (captured as one CUDA graph)."""
        S, n, P = self.S, self.n, self.bid['pelvis']
        S['work'].zero_(); S['effort'].zero_(); S['ankle'].zero_()
        for _ in range(SUB):
            qp, qv, qf = self.qpos, self.qvel, self.qfrc
            # hinges: a PD toward the target, clamped (passive damping: the joints' kv, implicit)
            th = S['kh'] * (S['th'] - qp[:, self.H_qa])
            th = torch.maximum(torch.minimum(th, S['fh']), -S['fh'])
            qf[:, self.H_da] = th
            # balls: toward the target turn, the torque's size clamped
            e = rotvec(qmul(qconj(qp[:, self.B_qa]), S['tb']))
            tb = S['kb'][..., None] * e
            tl = tb.norm(dim=-1, keepdim=True); cap = S['fb'][..., None]
            tb = tb * torch.where(tl > cap, cap / tl.clamp_min(1e-9), torch.ones_like(tl))
            qf[:, self.B_da.reshape(-1)] = tb.reshape(n, -1)
            # effort: each joint's torque against its limit, squared, averaged (the energy term's activation part); the ankles' own
            S['effort'].add_(torch.cat([(th / S['fh']) ** 2, (tl.squeeze(-1).clamp(max=1e9) / S['fb']).clamp(max=1) ** 2], -1).mean(-1) / SUB)
            S['ankle'].add_((th[:, self.foot_x].abs() / S['fh'][:, self.foot_x]).mean(-1) / SUB)
            # positive mechanical work (for the cost of transport)
            S['work'].add_((th * qv[:, self.H_da]).clamp_min(0).sum(-1) * STEP + (tb * qv[:, self.B_da]).sum(-1).clamp_min(0).sum(-1) * STEP)
            # the assist: the pelvis held up and upright (only while it's up: never a fallen body lifted); the pull
            xf = self.xfrc; xf.zero_()
            a, M = S['assist'], self.mass
            py, pq = qp[:, 1], qp[:, 3:7]
            up = (py > 0.55).float()
            fy = ((self.h0 - py) * 2500 - qv[:, 1] * 300)
            fy = torch.maximum(torch.minimum(fy, 1.2 * M * G * a), -0.5 * M * G * a) * up
            w = qrot(pq, qv[:, 3:6])
            rv = rotvec(qmul(S['yq'], qconj(pq)))
            tq = rv * (900 * a)[:, None] - w * (90 * a)[:, None]
            tl = tq.norm(dim=-1, keepdim=True); capt = (400 * a)[:, None]
            xf[:, P, 3:6] = tq * torch.where(tl > capt, capt / tl.clamp_min(1e-9), torch.ones_like(tl)) * up[:, None]
            pv = S['pull']
            fx = (S['vgoal'][:, 0] - qv[:, 0]) * M * 8 * pv; fz = (S['vgoal'][:, 2] - qv[:, 2]) * M * 8 * pv
            fl = torch.hypot(fx, fz); capf = 0.6 * M * G * pv
            kf = torch.where(fl > capf, capf / fl.clamp_min(1e-9), torch.ones_like(fl)) * up
            xf[:, P, 0] = fx * kf; xf[:, P, 1] = fy; xf[:, P, 2] = fz * kf
            mjw.step(self.m, self.d)
        mjw.kinematics(self.m, self.d)  # (the bodies where the state now has them)

    def _capture(self):
        side = torch.cuda.Stream()
        side.wait_stream(torch.cuda.current_stream())
        snap = (self.qpos.clone(), self.qvel.clone())
        with torch.cuda.stream(side), wp.ScopedStream(wp.stream_from_torch(side), sync_enter=False, sync_exit=False):
            for _ in range(2): self._sub()
        torch.cuda.current_stream().wait_stream(side)
        self.qpos.copy_(snap[0]); self.qvel.copy_(snap[1])
        g = torch.cuda.CUDAGraph()
        with torch.cuda.graph(g, capture_error_mode='thread_local'):
            ws = wp.stream_from_torch(torch.cuda.current_stream())
            wp.capture_begin(stream=ws, external=True)
            try:
                with wp.ScopedStream(ws, sync_enter=False, sync_exit=False):
                    self._sub()
            finally:
                wp.capture_end(stream=ws)
        self.qpos.copy_(snap[0]); self.qvel.copy_(snap[1])
        self.graph = g

    def _targets(self, f):
        """The filtered action [n, ACT] as the motors' targets, gains and limits (into self.S)."""
        S = self.S
        ah = f[:, self.a_h]
        S['th'].copy_(torch.where(ah > 0, ah * self.h_hi, -ah * self.h_lo))  # (0: the neutral pose; +1 and -1: the ends of the range)
        rv = f[:, self.a_b] * self.b_rng[:, None]
        nrm = rv.norm(dim=-1, keepdim=True)
        rv = rv * torch.where(nrm > self.b_rng[:, None], self.b_rng[:, None] / nrm.clamp_min(1e-9), torch.ones_like(nrm))
        S['tb'].copy_(from_rotvec(rv))
        s = 0.6 + 0.4 * f[:, self.NA:]  # (stiffness 0.2 to 1 a group)
        S['kh'].copy_(self.kp_h * s[:, self.g_h] * self.kps[:, None]); S['kb'].copy_(self.kp_b * s[:, self.g_b] * self.kps[:, None])
        S['fh'].copy_(self.f_h * self.fs[:, None]); S['fb'].copy_(self.f_b * self.fs[:, None])

    # ------------------------------------------------------------------ what the walker knows
    def _heading(self):
        pq = self.qpos[:, 3:7]
        f = qrot(pq, self.enz.expand(self.n, 3))
        yaw = torch.atan2(-f[:, 0], -f[:, 2])
        return yaw, yaw_quat(yaw)

    def _clock(self):
        """sin and cos of each leg's phase (the right half a cycle on), and how much each leg is in stance (smooth, duty 0.6)."""
        ph = torch.stack([self.phase, self.phase + 0.5], -1) * 2 * math.pi
        sc = torch.stack([ph[:, 0].sin(), ph[:, 0].cos(), ph[:, 1].sin(), ph[:, 1].cos()], -1)
        stance = torch.sigmoid(8 * (torch.cos(ph - 0.3 * 2 * math.pi) - math.cos(0.3 * 2 * math.pi)))
        still = self.still[:, None] > 0.5
        sc = torch.where(still, torch.zeros_like(sc), sc); stance = torch.where(still, torch.ones_like(stance), stance)
        return sc, stance

    def _observe(self, noise=True):
        n, qp, qv = self.n, self.qpos, self.qvel
        pq = qp[:, 3:7]
        _, yq = self._heading()
        iy = qconj(yq)
        grav = qrot(qconj(pq), -self.ey.expand(n, 3))
        v = qrot(iy, qv[:, 0:3]); w = qrot(iy, qrot(pq, qv[:, 3:6]))
        jb = rot6(qp[:, [self.J[i]['qa'] + k for i in self.Bo for k in range(4)]].reshape(n, len(self.Bo), 4))
        # (joint positions in J order: a ball's 6, a hinge's 1)
        parts = []
        bi = hi = 0
        for j in self.J:
            if j['type'] == 'ball': parts.append(jb[:, bi]); bi += 1
            else: parts.append(qp[:, j['qa']:j['qa'] + 1])
        jq = torch.cat(parts, -1); jv = qv[:, 6:]
        if noise and self.st['dr']:
            jq = jq + (self._rand(n, jq.shape[1]) * 2 - 1) * 0.01; jv = jv + (self._rand(n, jv.shape[1]) * 2 - 1) * 0.1
        sc, _ = self._clock()
        return torch.cat([qp[:, 1:2], grav, v, w, jq, jv, self.last, self.filt, self.cmd, sc, self.still[:, None]], -1)

    def _feet(self):
        g = self.gid
        def foot(s):
            h = torch.stack([self.gxpos[:, g['heel' + s], 1] - 0.035, self.gxpos[:, g['sole' + s], 1] - 0.03, self.gxpos[:, g['fore' + s], 1] - 0.03], -1)
            return h.min(-1).values, self.gxpos[:, g['sole' + s]], self.gxpos[:, g['fore' + s], 1] - 0.03
        hl, pl, fl = foot('L'); hr, pr, fr = foot('R')
        return torch.stack([hl, hr], -1), torch.stack([pl, pr], 1), torch.stack([fl, fr], -1)

    @property
    def priv(self):
        low, _, _ = self._feet()
        down = (low < 0.02).float()
        return torch.cat([torch.full((self.n, 1), self.assist, device=self.dev), self.kps[:, None], self.fs[:, None], down[:, 0:1], down[:, 1:2], low[:, 0:1], low[:, 1:2],
                          torch.full((self.n, 1), self.assist * self.st['pull'], device=self.dev), self.fric[:, None], self.lat.float()[:, None], self.mscale[:, None]], -1)

    def obs_mirror(self, o): return self.mo(o)
    def act_mirror(self, a): return self.ma(a)
    def priv_mirror(self, p): return self.mp(p)

    # ------------------------------------------------------------------ a decision
    def step(self, act):
        n, dv = self.n, self.dev
        a = act.clamp(-1, 1)
        self.prev_act.copy_(self.last); self.last.copy_(a)
        used = torch.where(self.lat[:, None], self.lag, a); self.lag.copy_(a)  # (a delayed walker acts on its last decision)
        self.filt.add_(self.alpha * (used - self.filt))
        self._targets(self.filt)
        yaw, yq = self._heading()
        S = self.S
        S['yq'].copy_(yq)
        S['assist'].fill_(self.assist); S['pull'].fill_(self.assist * self.st['pull'])
        fw = qrot(yq, torch.stack([self.cmd[:, 1], torch.zeros_like(self.cmd[:, 0]), -self.cmd[:, 0]], -1))  # (the command in the world)
        S['vgoal'].copy_(fw)
        if self.graphs:
            if self.graph is None: self._capture()
            self.graph.replay()
        else:
            self._sub()
        self.phase.add_(self.freq * DT).remainder_(1.0)
        self.t += 1; self.tcmd -= 1
        # ---- reward (§4.2)
        qp, qv = self.qpos, self.qvel
        yaw, yq = self._heading(); iy = qconj(yq)
        v = qrot(iy, qv[:, 0:3]); w = qrot(iy, qrot(qp[:, 3:7], qv[:, 3:6]))
        fwd, side = -v[:, 2], v[:, 0]
        ev = (fwd - self.cmd[:, 0]) ** 2 + (side - self.cmd[:, 1]) ** 2
        ew = (w[:, 1] - self.cmd[:, 2]) ** 2
        r_vel = torch.exp(-ev / 0.25); r_turn = torch.exp(-ew / 0.5)  # (legged_gym's widths, not the design's 0.25 m/s: at 0.25 a standing walker told 0.8 m/s gets e^-10, nothing to climb)
        chest_up = qrot(self.xquat[:, self.bid['chest']], self.ey.expand(n, 3))[:, 1].clamp(-1, 1)
        r_up = 1 - torch.acos(chest_up) / math.pi
        low, sole, fore = self._feet()
        down = (low < 0.02).float()
        vfoot = (sole - self.feet_prev) / DT; vfoot = torch.where(self.fresh[:, None, None], torch.zeros_like(vfoot), vfoot)
        self.feet_prev.copy_(sole)
        self.fresh2 = self.fresh | self.fresh_1; self.fresh_1 = self.fresh.clone()  # (just reset, or one decision since: no acceleration yet)
        vxz = (vfoot[..., 0] ** 2 + vfoot[..., 2] ** 2).clamp(max=4.0)
        p_slip = (down * vxz).sum(-1)
        _, stance = self._clock()
        r_clock = ((1 - stance) * (1 - down) + stance * torch.exp(-vxz / 0.05)).mean(-1)
        p_clear = ((1 - stance) * ((0.04 - fore).clamp_min(0) / 0.04)).sum(-1)
        p_smooth = ((self.last - self.prev_act) ** 2).mean(-1)
        hq = qp[:, self.Ho_qa]; mid = (self.ho_lo + self.ho_hi) / 2; half = (self.ho_hi - self.ho_lo) / 2
        p_lim = ((((hq - mid).abs() / half) - 0.9).clamp_min(0) / 0.1).sum(-1)
        cot = S['work'] / DT / (self.mass * G * torch.clamp(self.cmd[:, 0].abs(), min=0.5))
        p_energy = cot + EFFORT * S['effort']
        # the head steady (§4.2): its acceleration, and its pitching and rolling, in the heading frame
        hb = self.bid['neck']
        hp, hq = self.xpos[:, hb], self.xquat[:, hb]
        hv = (hp - self.head_p) / DT; ha = (hv - self.head_v) / DT
        hw = qrot(iy, rotvec(qmul(hq, qconj(self.head_q))) / DT)
        p_head = 0.01 * (ha ** 2).sum(-1).clamp(max=1e4) + (hw[:, 0] ** 2 + hw[:, 2] ** 2).clamp(max=100)
        # the whole body's spin about the vertical through its centre of mass, past what the commanded turn needs (§4.2:
        # legs swinging unopposed spin the body; arms swinging against them cancel it). From the links' motion alone.
        bm = self.bmass[:, 1:]; xi = self.xipos[:, 1:]
        c = (bm[..., None] * xi).sum(1) / bm.sum(1, keepdim=True)
        vi = (xi - self.xi_prev[:, 1:]) / DT; vc = (bm[..., None] * vi).sum(1) / bm.sum(1, keepdim=True)
        r_ = xi - c[:, None]; v_ = vi - vc[:, None]
        Ly = (bm * (r_[..., 2] * v_[..., 0] - r_[..., 0] * v_[..., 2])).sum(-1)
        Iy = (bm * (r_[..., 0] ** 2 + r_[..., 2] ** 2)).sum(-1)
        p_angmom = (Ly / Iy.clamp_min(1e-3) - self.cmd[:, 2]).clamp(-10, 10) ** 2
        stale = self.fresh2
        p_head = torch.where(stale, torch.zeros_like(p_head), p_head); p_angmom = torch.where(stale, torch.zeros_like(p_angmom), p_angmom)
        self.head_v.copy_(torch.where(self.fresh[:, None], torch.zeros_like(hv), hv)); self.head_p.copy_(hp); self.head_q.copy_(hq); self.xi_prev.copy_(self.xipos)
        heel_down = torch.stack([self.gxpos[:, self.gid['heelL'], 1], self.gxpos[:, self.gid['heelR'], 1]], -1) - 0.035 < 0.02
        head = self.xpos[:, self.bid['neck'], 1] + 0.19
        fell = (head < 0.75) | (chest_up < 0.3)
        rew = (W['vel'] * r_vel + W['turn'] * r_turn + W['alive'] + W['upright'] * r_up + W['clock'] * r_clock
               - W['slip'] * p_slip - W['clear'] * p_clear - W['smooth'] * p_smooth - W['limits'] * p_lim - W['energy'] * self.energy_k * p_energy
               - W['head'] * p_head - W['angmom'] * p_angmom)
        self.fresh.zero_()
        rew = torch.where(fell, torch.full_like(rew, -W['fall']), rew)
        trunc = (self.t >= EP_LEN) & ~fell
        done = fell | trunc
        # ---- episode metrics
        ms = self.ms
        ms['ret'] += rew; ms['verr'] += ev.sqrt(); ms['werr'] += ew.sqrt(); ms['cot_w'] += S['work']; ms['cot_d'] += fwd.clamp_min(0) * DT; ms['len'] += 1
        ms['effort'] += S['effort']; ms['ankle'] += S['ankle']; ms['head'] += p_head; ms['angmom'] += p_angmom
        ms['heel'] += (heel_down & (down > 0.5)).float().sum(-1); ms['stance'] += down.sum(-1)  # (of the time a foot's down, the share its heel is)
        info = {'trunc': trunc, 'fell': fell, 'r_vel': r_vel.mean(), 'r_clock': r_clock.mean(), 'slip': p_slip.mean(), 'cot': cot.mean(), 'energy': p_energy.mean(),
                'head': p_head.mean(), 'angmom': p_angmom.mean()}
        if done.any():
            idx = done.nonzero().squeeze(-1)
            info['final_obs'] = self._observe(noise=False)
            L = ms['len'][idx]
            info['ep'] = dict(len=L, fell=fell[idx].float(), verr=ms['verr'][idx] / L, werr=ms['werr'][idx] / L, ret=ms['ret'][idx],
                              cot=ms['cot_w'][idx] / (self.mass * G * ms['cot_d'][idx].clamp_min(1e-3)), still=self.still[idx], vcmd=self.cmd[idx, 0],
                              effort=ms['effort'][idx] / L, ankle=ms['ankle'][idx] / L, heel=ms['heel'][idx] / ms['stance'][idx].clamp_min(1), head=ms['head'][idx] / L, angmom=ms['angmom'][idx] / L)
            self._reset(idx)
        # new commands now and then
        nc = (self.tcmd <= 0).nonzero().squeeze(-1)
        if nc.numel(): self._commands(nc)
        obs = self._observe()
        return obs, rew, done, info

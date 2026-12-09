"""One clip of the lot: a body dropped limp gets up (the get-up model), is handed to the walker once it has stood 0.3
s, walks 2.6 m to a table (drawn, not felt), picks a pistol up off it (the pick-up command: the item at the table's
height; the game's part, here the tool's, is to put the pistol in the hand once the palm has been on it, the arms left as they are), brings its other hand to it
and shoots at a target 30 degrees to its left. --n bodies go through it at once; the first to get through it all is drawn.
    python -m bodygym.demovideo runs/getup13/latest.pt runs/walk26f/latest.pt [--out runs/demo.mp4]   (from gym/)"""
import argparse, math, os, subprocess
import numpy as np, torch, mujoco
import mujoco_warp as mjw
from bodygym.walkgpu import WalkGpuEnv, DT, GETUP_LEN
from bodygym.mjgpu import qrot, qconj
from bodygym.walkppo import Agent
from bodygym.ppo_mj import TorchNorm
ap = argparse.ArgumentParser(); ap.add_argument('getup'); ap.add_argument('walker'); ap.add_argument('--n', type=int, default=32); ap.add_argument('--out', default='runs/demo.mp4')
ap.add_argument('--table', type=float, default=0.8, help="the table top's height, m"); ap.add_argument('--seed', type=int, default=3)
# (the waits between the steps, each a condition: s stood before the handover; s after it before walking; the approach's gain (the speed told, a metre left: 0.2-0.8 m/s);
# the pelvis's speed under which it is asked to reach (1 s at most); 1: the gun brought up as soon as it is in the hand, 0: once both hands are on it; s after that before a shot is asked for)
ap.add_argument('--stood', type=float, default=1.0); ap.add_argument('--start', type=float, default=1.0); ap.add_argument('--gain', type=float, default=1.5)
ap.add_argument('--settle', type=float, default=0.0, help='0: 0.7 s after stopping'); ap.add_argument('--raise-early', type=int, default=0); ap.add_argument('--want', type=float, default=1.0)
a = ap.parse_args(); N = a.n; dv = 'cuda'
def load(p):
    s = torch.load(p, map_location=dv, weights_only=False)
    ag = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); ag.load_state_dict(s['agent'])
    nm = TorchNorm(s['obs'], dv); nm.load(s['norm']); return s, ag, nm
sg, ag, ng = load(a.getup); sw, aw, nw = load(a.walker)
torch.manual_seed(a.seed)
A = WalkGpuEnv(n=N, graphs=False, stage=sg['stage'], seed=a.seed); A.set_stage(sg['stage'], 0.0); A.hold = True; A.plevel[:] = 1.0
B = WalkGpuEnv(n=N, graphs=False, stage=sw['stage'], terrain=False, seed=a.seed); B.set_stage(sw['stage'], 0.0); B.energy_k = 1.0; B.hold = True; B.pick_auto = False
assert A.qpos.shape == B.qpos.shape, (A.qpos.shape, B.qpos.shape)
P, HD = A.bid['pelvis'], A.bid['neck']
og = A.reset(); og = A._observe(noise=False); B.reset(); B.arm(list(range(N)), 'none')
ph = torch.zeros(N, dtype=torch.long, device=dv)   # 0 getting up, 1 standing, 2 walking, 3 stopped, 4 reaching, 5 armed and lowered, 6 shooting, 7 done, 9 failed
tp = torch.zeros(N, device=dv); stood = torch.zeros(N, device=dv)
item = torch.zeros(N, 3, device=dv); stop = torch.zeros(N, 3, device=dv); f0 = torch.zeros(N, 3, device=dv); aim = torch.zeros(N, 3, device=dv)
tj = torch.full((N,), -1.0, device=dv); shots = torch.zeros(N, device=dv); hits = torch.zeros(N, device=dv); why = [''] * N
ENZ = torch.tensor([0.0, 0.0, -1.0], device=dv); EX = torch.tensor([1.0, 0.0, 0.0], device=dv)
REC = []; FR = torch.zeros(N, dtype=torch.bool, device=dv)
def setph(m, k):
    global ph, tp
    ph = torch.where(m, torch.full_like(ph, k), ph); tp = torch.where(m, torch.zeros_like(tp), tp)
with torch.no_grad():
    for t in range(GETUP_LEN - 2 + int(26 / DT)):
        if t < GETUP_LEN - 2:
            og, *_ = A.step(ag.actor(ng(og[:, :sg['obs']])))
            up = (A.xpos[:, HD, 1] + 0.19 > 1.3) & (A.xpos[:, P, 1] > 0.78) & (A.settle <= 0)
            stood = torch.where(up, stood + DT, torch.zeros_like(stood))
            go = (stood > a.stood) & (ph == 0)
            if go.any():
                i = go.nonzero().squeeze(-1)
                B.qpos[i] = A.qpos[i]; B.qvel[i] = A.qvel[i]; B.filt[i] = 0; B.last[i] = 0; B.prev_act[i] = 0; B.t[i] = 0
                mjw.kinematics(B.m, B.d)
                _, yq = B._heading(); fw = qrot(yq, ENZ.expand(N, 3)); rt = qrot(yq, EX.expand(N, 3)); pel = B.qpos[:, 0:3] * torch.tensor([1.0, 0.0, 1.0], device=dv)
                it = pel + 2.6 * fw + 0.25 * rt; it[:, 1] = a.table + 0.05
                item = torch.where(go[:, None], it, item); stop = torch.where(go[:, None], pel + 2.15 * fw, stop); f0 = torch.where(go[:, None], fw, f0)
                setph(go, 1)
        elif (ph == 0).any(): why = [w or ('did not get up' if int(ph[i]) == 0 else '') for i, w in enumerate(why)]; setph(ph == 0, 9)
        _, yq = B._heading(); iy = qconj(yq); pel = B.qpos[:, 0:3]
        vs = qrot(iy, (stop - pel) * torch.tensor([1.0, 0.0, 1.0], device=dv)); vf = qrot(iy, f0); ya = torch.atan2(vf[:, 0], -vf[:, 2])
        setph((ph == 1) & (tp > a.start), 2)
        setph((ph == 2) & (vs[:, [0, 2]].norm(dim=-1) < 0.1), 3)
        ask = (ph == 3) & (((B.qvel[:, [0, 2]].norm(dim=-1) < a.settle) | (tp > 1.0)) if a.settle > 0 else (tp > 0.7))
        if ask.any():
            vi = qrot(iy, item - pel); B.ask_pick(ask, torch.ones(N, device=dv), torch.stack([vi[:, 0], torch.full((N,), a.table + 0.05, device=dv), vi[:, 2]], -1), secs=5); setph(ask, 4)
        walk = ph == 2
        B.cmd[:] = 0; B.cmd[:, 0] = torch.where(walk, (a.gain * -vs[:, 2]).clamp(0.2, 0.8), torch.zeros(N, device=dv)); B.cmd[:, 1] = torch.where(walk, (1.5 * vs[:, 0]).clamp(-0.3, 0.3), torch.zeros(N, device=dv))
        B.cmd[:, 2] = torch.where(walk, (-2.0 * ya).clamp(-1.0, 1.0), torch.zeros(N, device=dv))
        B.still[:] = (~walk).float(); B.freq[:] = 0.75 + 0.2 * torch.hypot(B.cmd[:, 0], B.cmd[:, 1]) + 0.1 * B.cmd[:, 2].abs(); B.tcmd[:] = 10 ** 6; B.lean[:] = 0
        B.depth[:] = torch.where(B.pick, B.pick_depth, torch.zeros(N, device=dv)); B.push_next[:] = 10 ** 9
        B.taim[:] = 10 ** 6; B.twant[:] = 10 ** 6; B.tready[:] = 10 ** 6; B.tol[:] = 0.05
        B.ready[:] = ph >= (5 if a.raise_early else 6); B.want[:] = (ph == 6) & (tp > 0.5)  # (the gun brought up as soon as it is in the hand, a shot asked for once both hands are on it)
        B.aimw[:] = torch.where((ph >= 5)[:, None], aim, qrot(yq, ENZ.expand(N, 3)))
        ow = B._observe(noise=False)
        ow, _, done, inf = B.step(aw.actor(nw(ow[:, :sw['obs']])))
        got = (ph == 4) & (B.pick_got > 0)
        if got.any():
            B.arm(got.nonzero().squeeze(-1).tolist(), 'pistol', hold=False); _, yq2 = B._heading()
            aim = torch.where(got[:, None], qrot(yq2, torch.tensor([-math.sin(0.5), 0.0, -math.cos(0.5)], device=dv).expand(N, 3)), aim); setph(got, 5)
        # (the env fixes the left hand to the pistol once the walker has brought it there; 4 s to do it)
        slow = (ph == 5) & B.draw & (tp > 4.0)
        why = [w or ('did not bring its hands together' if bool(slow[i]) else '') for i, w in enumerate(why)]; setph(slow, 9)
        miss = (ph == 4) & ~B.pick & ~got
        why = [w or ('did not pick it up' if bool(miss[i]) else '') for i, w in enumerate(why)]; setph(miss, 9)
        tj = torch.where((ph == 5) & ~B.draw & (tj < 0), tp, tj); setph((ph == 5) & ~B.draw & (tp >= tj + a.want - 0.5), 6)
        m6 = ph == 6; shots += (inf['fire'] & m6).float(); hits += (inf['hit'] & m6).float()
        FR = FR | (inf['fire'] & m6)
        setph(m6 & (tp > 5.0), 7)
        f = done & (ph >= 1) & (ph < 7); fl = inf['fell']  # (the env's episode over without a fall: 20 s gone since the handover)
        why = [w or ((f'fell (phase {int(ph[i])})' if bool(fl[i]) else f'ran out of time (phase {int(ph[i])})') if bool(f[i]) else '') for i, w in enumerate(why)]; setph(f, 9)
        tp += DT
        if t % 2 == 0:
            q = torch.where((ph == 0)[:, None], A.qpos, B.qpos)
            REC.append((q.cpu().numpy().copy(), ph.cpu().numpy().copy(), B.pick.cpu().numpy().copy(), FR.cpu().numpy().copy())); FR = torch.zeros_like(FR)
        if bool(((ph == 7) | (ph == 9)).all()): break
ok = (ph == 7).nonzero().squeeze(-1).tolist()
print(f'{N} bodies: through it all {len(ok)}; ' + ', '.join(f'{w}: {why.count(w)}' for w in sorted(set(why)) if w))
if ok: print('of those, the pistol in both hands after, s (median, slowest)', round(float(tj[ok].median()), 1), round(float(tj[ok].max()), 1))
if ok: print('of those, shots fired in 5 s (median)', float(shots[ok].median()), 'within 3 degrees', float(hits[ok].median()))
# (every body's run kept, for demoreel.py: all of them in one clip)
np.savez_compressed(os.path.splitext(a.out)[0] + '_all.npz', q=np.stack([r_[0] for r_ in REC]).astype(np.float32), ph=np.stack([r_[1] for r_ in REC]), fr=np.stack([r_[3] for r_ in REC]),
                    why=np.array(why), item=item.cpu().numpy(), f0=f0.cpu().numpy(), table=a.table, shots=shots.cpu().numpy(), hits=hits.cpu().numpy())
i = ok[0] if ok else int(torch.stack([torch.tensor(max(r[1][j] if r[1][j] != 9 else 0 for r in REC)) for j in range(N)]).argmax())
last = max(k for k, r in enumerate(REC) if r[1][i] not in (7, 9)) + 30 if not ok else len(REC) - 1
REC = REC[:min(last, len(REC) - 1) + 1]
np.savez(os.path.splitext(a.out)[0] + '.npz', q=np.stack([r_[0][i] for r_ in REC]), ph=np.array([r_[1][i] for r_ in REC]))
names = {0: 'getting up', 1: 'standing', 2: 'walking', 3: 'stopped', 4: 'reaching', 5: 'armed', 6: 'shooting'}
prev = None
for k, r in enumerate(REC):
    if r[1][i] != prev: prev = r[1][i]; print(f'at {k / 30:5.1f} s: {names.get(int(prev), "end")}')
# ---- render
xml = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'mujoco', 'walker_hip.xml')).read()
xml = xml.replace('<worldbody>', '''<asset><texture name="grid" type="2d" builtin="checker" rgb1=".32 .34 .37" rgb2=".24 .25 .28" width="512" height="512"/>
<material name="grid" texture="grid" texrepeat="60 60" reflectance="0"/></asset>
<visual><headlight ambient=".45 .45 .45" diffuse=".6 .6 .6"/></visual>
<worldbody><light pos="0 6 4" dir="0 -1 -0.5" directional="true" castshadow="false"/>''', 1)
xml = xml.replace('<geom name="floor"', '<geom name="floor" material="grid"', 1)
itp = item[i].cpu().numpy().astype(float); fw = f0[i].cpu().numpy().astype(float); stp = stop[i].cpu().numpy().astype(float)
if not abs(fw).sum(): fw = np.array([0.0, 0.0, -1.0])
rt = np.array([-fw[2], 0.0, fw[0]]); cp = 3.6 * rt + 0.6 * fw + np.array([0.0, 0.25, 0.0]); cz = cp * np.array([1.0, 0.0, 1.0]); cz = cz / np.linalg.norm(cz)  # (the camera to its right and a little ahead, y up)
xml = xml.replace('<freejoint name="root"/>', f'<freejoint name="root"/><camera name="demo" mode="trackcom" pos="{cp[0]:.3f} {cp[1]:.3f} {cp[2]:.3f}" xyaxes="{cz[2]:.4f} 0 {-cz[0]:.4f} 0 1 0"/>', 1)
assert 'name="demo"' in xml
m = mujoco.MjModel.from_xml_string(xml); d = mujoco.MjData(m); r = mujoco.Renderer(m, 480, 640)
sub_of = lambda b: [g for g in range(m.ngeom) if m.geom_bodyid[g] == m.body(b).id]
gun_g, pist_g = sub_of('gun'), sub_of('pistol'); m.site_rgba[:, 3] = 0.0
ff = subprocess.Popen(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '640x480', '-r', '30', '-i', '-', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', a.out], stdin=subprocess.PIPE)
def box(sc, size, pos, rgba):
    g = sc.geoms[sc.ngeom]; sc.ngeom += 1
    mujoco.mjv_initGeom(g, mujoco.mjtGeom.mjGEOM_BOX, np.array(size, dtype=float), np.array(pos, dtype=float), np.eye(3).flatten(), np.array(rgba, dtype=np.float32)); g.category = mujoco.mjtCatBit.mjCAT_DECOR
look = None
for k, (q, p_, pk, fr) in enumerate(REC):
    d.qpos[:] = q[i]; mujoco.mj_forward(m, d)
    armed = p_[i] in (5, 6, 7)
    m.geom_rgba[gun_g] = [0.12, 0.12, 0.14, 0.0]; m.geom_rgba[pist_g] = [0.12, 0.12, 0.14, 1.0 if armed else 0.0]
    r.update_scene(d, camera='demo'); sc = r.scene
    if p_[i] >= 1 and abs(fw).sum():
        c = itp + 0.12 * fw; box(sc, [0.32, 0.02, 0.32], [c[0], a.table - 0.02, c[2]], [0.45, 0.33, 0.22, 1])
        for sx in (-1, 1):
            for sz in (-1, 1): box(sc, [0.025, (a.table - 0.04) / 2, 0.025], [c[0] + sx * 0.27, (a.table - 0.04) / 2, c[2] + sz * 0.27], [0.35, 0.26, 0.18, 1])
        if not armed: box(sc, [0.07, 0.015, 0.02], [itp[0], a.table + 0.015, itp[2]], [0.12, 0.12, 0.14, 1])
    if fr[i]:
        mz = d.site_xpos[m.site('pmuzzle').id]; g = sc.geoms[sc.ngeom]; sc.ngeom += 1
        mujoco.mjv_initGeom(g, mujoco.mjtGeom.mjGEOM_SPHERE, np.array([0.05, 0, 0]), mz, np.eye(3).flatten(), np.array([1, 0.85, 0.3, 1], dtype=np.float32)); g.category = mujoco.mjtCatBit.mjCAT_DECOR; g.emission = 1.0
    ff.stdin.write(r.render().tobytes())
ff.stdin.close(); ff.wait()
print(f'{a.out}: body {i}, {len(REC) / 30:.0f} s')

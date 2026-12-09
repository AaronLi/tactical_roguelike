"""Every body of a demovideo run in one clip, the ones that got furthest first: those through it all (most hits first),
then the failures by the step they reached and how long they lasted, each captioned with its place and how it ended.
From the run's own record (demo_all.npz, written beside its mp4): nothing is simulated again.
    python -m bodygym.demoreel runs/demo_all.npz [--out runs/demo_reel.mp4] [--show 12]   (from gym/)"""
import argparse, os, subprocess, tempfile
import numpy as np, mujoco
ap = argparse.ArgumentParser(); ap.add_argument('npz'); ap.add_argument('--out', default=None); ap.add_argument('--show', type=int, default=0, help='this many, spread through the order (0: all)')
a = ap.parse_args(); out = a.out or a.npz.replace('_all.npz', '_reel.mp4')
z = np.load(a.npz); Q, PH, FR, why, item, f0, table, shots, hits = z['q'], z['ph'], z['fr'], [str(w) for w in z['why']], z['item'], z['f0'], float(z['table']), z['shots'], z['hits']
T, N = PH.shape
NAMES = {0: 'getting up', 1: 'standing', 2: 'walking', 3: 'stopped at the table', 4: 'reaching', 5: 'bringing its hands together', 6: 'shooting'}
done = [int(np.argmax((PH[:, j] == 7) | (PH[:, j] == 9))) if ((PH[:, j] == 7) | (PH[:, j] == 9)).any() else T - 1 for j in range(N)]
far = [int(max(p for p in PH[:done[j] + 1, j] if p != 9)) for j in range(N)]
order = sorted(range(N), key=lambda j: (-(far[j] == 7), -far[j], -(hits[j] if far[j] == 7 else done[j])))
if a.show and a.show < N: order = [order[round(k * (N - 1) / (a.show - 1))] for k in range(a.show)]
def how(j):
    if far[j] == 7: return f'through it all - {int(shots[j])} shots - {int(hits[j])} on target'
    w = why[j]
    if w.startswith('fell'): return 'fell while ' + NAMES.get(far[j], 'at it')
    if w.startswith('ran out'): return 'ran out of time ' + NAMES.get(far[j], 'at it')
    return w or ('stopped while ' + NAMES.get(far[j], 'at it'))
base = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'mujoco', 'walker_hip.xml')).read()
base = base.replace('<worldbody>', '''<asset><texture name="grid" type="2d" builtin="checker" rgb1=".32 .34 .37" rgb2=".24 .25 .28" width="512" height="512"/>
<material name="grid" texture="grid" texrepeat="60 60" reflectance="0"/></asset>
<visual><headlight ambient=".45 .45 .45" diffuse=".6 .6 .6"/></visual>
<worldbody><light pos="0 6 4" dir="0 -1 -0.5" directional="true" castshadow="false"/>''', 1).replace('<geom name="floor"', '<geom name="floor" material="grid"', 1)
FONT = 'C\\:/Windows/Fonts/arial.ttf' if os.name == 'nt' else '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'
def box(sc, size, pos, rgba):
    g = sc.geoms[sc.ngeom]; sc.ngeom += 1
    mujoco.mjv_initGeom(g, mujoco.mjtGeom.mjGEOM_BOX, np.array(size, dtype=float), np.array(pos, dtype=float), np.eye(3).flatten(), np.array(rgba, dtype=np.float32)); g.category = mujoco.mjtCatBit.mjCAT_DECOR
tmp = tempfile.mkdtemp(); parts = []
for rank, j in enumerate(order):
    fw = f0[j].astype(float)
    if not abs(fw).sum(): fw = np.array([0.0, 0.0, -1.0])
    rt = np.array([-fw[2], 0.0, fw[0]]); cp = 3.6 * rt + 0.6 * fw + np.array([0.0, 0.25, 0.0]); cz = cp * np.array([1.0, 0.0, 1.0]); cz = cz / np.linalg.norm(cz)
    xml = base.replace('<freejoint name="root"/>', f'<freejoint name="root"/><camera name="demo" mode="trackcom" pos="{cp[0]:.3f} {cp[1]:.3f} {cp[2]:.3f}" xyaxes="{cz[2]:.4f} 0 {-cz[0]:.4f} 0 1 0"/>', 1)
    m = mujoco.MjModel.from_xml_string(xml); d = mujoco.MjData(m); r = mujoco.Renderer(m, 480, 640)
    sub_of = lambda b: [g for g in range(m.ngeom) if m.geom_bodyid[g] == m.body(b).id]
    gun_g, pist_g = sub_of('gun'), sub_of('pistol'); m.site_rgba[:, 3] = 0.0
    place = f'{order.index(j) + 1} of {len(order)}' if not a.show else f'{rank + 1} of {len(order)} shown ({N} run)'
    cap = [place, how(j).replace(':', ' ').replace(',', ' ').replace("'", '').replace('(', '').replace(')', '')]
    part = os.path.join(tmp, f'{rank:03d}.mp4'); parts.append(part)
    vf = f"drawtext=fontfile='{FONT}':text='{cap[0]}':x=10:y=8:fontsize=18:fontcolor=white,drawtext=fontfile='{FONT}':text='{cap[1]}':x=10:y=32:fontsize=16:fontcolor={'0x9be89b' if far[j] == 7 else '0xf0a090'}"
    ff = subprocess.Popen(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '640x480', '-r', '30', '-i', '-', '-vf', vf, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '21', part], stdin=subprocess.PIPE)
    end = done[j] if far[j] == 7 else max(done[j] - 1, 0)   # (a fall: the frame before the env set the body up again)
    img = None
    for k in range(end + 1):
        d.qpos[:] = Q[k, j]; mujoco.mj_forward(m, d)
        armed = PH[k, j] in (5, 6, 7)
        m.geom_rgba[gun_g] = [0.12, 0.12, 0.14, 0.0]; m.geom_rgba[pist_g] = [0.12, 0.12, 0.14, 1.0 if armed else 0.0]
        r.update_scene(d, camera='demo'); sc = r.scene
        if PH[k, j] >= 1 and abs(f0[j]).sum():
            c = item[j] + 0.12 * fw; box(sc, [0.32, 0.02, 0.32], [c[0], table - 0.02, c[2]], [0.45, 0.33, 0.22, 1])
            for sx in (-1, 1):
                for sz in (-1, 1): box(sc, [0.025, (table - 0.04) / 2, 0.025], [c[0] + sx * 0.27, (table - 0.04) / 2, c[2] + sz * 0.27], [0.35, 0.26, 0.18, 1])
            if not armed: box(sc, [0.07, 0.015, 0.02], [item[j][0], table + 0.015, item[j][2]], [0.12, 0.12, 0.14, 1])
        if FR[k, j]:
            mz = d.site_xpos[m.site('pmuzzle').id]; g = sc.geoms[sc.ngeom]; sc.ngeom += 1
            mujoco.mjv_initGeom(g, mujoco.mjtGeom.mjGEOM_SPHERE, np.array([0.05, 0, 0]), mz, np.eye(3).flatten(), np.array([1, 0.85, 0.3, 1], dtype=np.float32)); g.category = mujoco.mjtCatBit.mjCAT_DECOR; g.emission = 1.0
        img = r.render().tobytes(); ff.stdin.write(img)
    for _ in range(24): ff.stdin.write(img)   # (the end held 0.8 s)
    ff.stdin.close(); ff.wait(); r.close()
lst = os.path.join(tmp, 'list.txt'); open(lst, 'w').write(''.join(f"file '{p_.replace(os.sep, '/')}'\n" for p_ in parts))
subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', lst, '-c', 'copy', out], check=True)
print(f'{out}: {len(order)} of {N} bodies; through it all {sum(f == 7 for f in far)}; ' + ', '.join(f'{w}: {n}' for w, n in sorted({how(j): sum(how(i) == how(j) for i in range(N)) for j in range(N) if far[j] != 7}.items())))

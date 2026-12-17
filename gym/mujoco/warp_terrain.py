"""The walker's throughput on the GPU with the terrain tiles in (gym/WALK_DESIGN.md §6, §8): one model (walker_hip.xml, made by
js/mjbody.ts from MjBody.WALKER_HIP) with every tile's boxes in its world, every world started at the head of a tile and
sent forward at walking pace into what's there, unpowered (a stumble and a fall: as many contacts as a body gets).
Against the same on the flat floor, for each broadphase MuJoCo Warp has.
    python mujoco/warp_terrain.py [nworld ...] [--diffs 10] [--steps 300] [--bp nxn,sap_tile,sap_segmented]
What it prints, a line a case: physics steps a second, policy steps a second at 4 physics steps a decision (60 Hz),
the boxes in the model, the contacts a world has on average and at most, and whether any buffer overflowed."""
import os, sys, time, argparse
import numpy as np
import mujoco
import warp as wp
import mujoco_warp as mjw

HERE = os.path.dirname(os.path.abspath(__file__))
ap = argparse.ArgumentParser()
ap.add_argument('nworld', nargs='*', type=int, default=[4096, 16384])
ap.add_argument('--diffs', type=int, default=10, help='difficulty levels per tile kind')
ap.add_argument('--steps', type=int, default=300, help='physics steps timed (after 100 to settle the graph)')
ap.add_argument('--bp', default='nxn,sap_tile,sap_segmented')
ap.add_argument('--nconmax', type=int, default=48, help='contacts a world, at most')
ap.add_argument('--sole', default='asis', help='how the box soles meet box terrain: asis (walker_hip.xml: no margin), margin0 (any margin taken off),'
                ' nomulticcd (one point a box-box contact). MuJoCo Warp has no box-box contact with a margin, so a sole with one fails on boxes')
ap.add_argument('--njmax', type=int, default=256, help='constraint rows a world, at most')
args = ap.parse_args()

TILE = 10.0  # (m between tile centres)
KINDS = ['flat', 'curb', 'stairs', 'clutter', 'gaps', 'furniture']


def tile_boxes(kind, d, rng):
    """A tile's boxes, (cx, cy, cz, hx, hy, hz) about its centre, the walker starting at z = +1 facing -z; and the height it
    starts at. d: difficulty, 0 to 1 (the design's table)."""
    b = []
    if kind == 'curb':  # up a step, 2 m on, down again
        h = 0.05 + 0.25 * d
        b.append((0, h / 2, -2.0, 1.5, h / 2, 1.0))
    elif kind == 'stairs':  # straight run up, a landing, down
        rise, tread, n = 0.08 + 0.12 * d, 0.35 - 0.10 * d, 6
        z = -0.5
        for i in range(n):
            h = rise * (i + 1)
            b.append((0, h / 2, z - tread / 2, 1.0, h / 2, tread / 2)); z -= tread
        top = rise * n
        b.append((0, top / 2, z - 0.75, 1.0, top / 2, 0.75)); z -= 1.5
        for i in range(n):
            h = rise * (n - i)
            b.append((0, h / 2, z - tread / 2, 1.0, h / 2, tread / 2)); z -= tread
    elif kind == 'clutter':  # low debris in a 4 x 5 m patch ahead
        hmax = 0.04 + 0.16 * d
        for _ in range(20):
            h = rng.uniform(0.02, hmax)
            b.append((rng.uniform(-2, 2), h / 2, rng.uniform(-5.5, -0.5), rng.uniform(0.05, 0.2), h / 2, rng.uniform(0.05, 0.2)))
    elif kind == 'gaps':  # raised platforms with gaps between, the walker on the first
        gap, h, z = 0.10 + 0.30 * d, 0.4, 2.0
        for i in range(6):
            b.append((0, h / 2, z - 0.6, 1.0, h / 2, 0.6)); z -= 1.2 + gap
        return b, h
    elif kind == 'furniture':  # tables and crates to walk round
        for _ in range(6):
            h = rng.choice([0.75, 0.5, 0.9, 1.0])
            b.append((rng.uniform(-2.5, 2.5), h / 2, rng.uniform(-6, -1), rng.uniform(0.25, 0.6), h / 2, rng.uniform(0.25, 0.5)))
    return b, 0.0


def build(terrain, sole):
    """walker_hip.xml with the tiles' boxes in its world (terrain) or without; the tiles' centres and start heights."""
    xml = open(os.path.join(HERE, 'walker_hip.xml')).read()
    if sole == 'margin0':
        import re
        xml = re.sub(r' margin="[^"]*" gap="[^"]*"', '', xml)
    xml = xml.replace('size="60 60 0.1" zaxis="0 1 0"', 'size="400 400 0.1" zaxis="0 1 0"')
    rng = np.random.default_rng(3)
    tiles, geoms = [], []
    for ki, kind in enumerate(KINDS):
        for di in range(args.diffs):
            d = di / max(1, args.diffs - 1)
            cx, cz = ki * TILE, di * TILE
            boxes, y0 = tile_boxes(kind, d, rng)
            tiles.append((cx, cz, y0))
            if terrain:
                for (x, y, z, hx, hy, hz) in boxes:  # (as the floor: the body's geoms touch it, it touches nothing)
                    geoms.append(f'<geom type="box" pos="{cx + x:.4f} {y:.4f} {cz + z:.4f}" size="{hx:.4f} {hy:.4f} {hz:.4f}" contype="1" conaffinity="2"/>')
    xml = xml.replace('<worldbody>', '<worldbody>\n' + '\n'.join(geoms), 1)
    mjm = mujoco.MjModel.from_xml_string(xml)
    if sole == 'nomulticcd':
        mjm.opt.disableflags |= mujoco.mjtDisableBit.mjDSBL_MULTICCD
    return mjm, tiles, len(geoms)


def run(terrain, nworld, bp, sole):
    mjm, tiles, nbox = build(terrain, sole)
    mjd = mujoco.MjData(mjm)
    mujoco.mj_forward(mjm, mjd)
    m = mjw.put_model(mjm)
    m.opt.broadphase = getattr(mjw.BroadphaseType, bp.upper())
    d = mjw.put_data(mjm, mjd, nworld=nworld, nconmax=args.nconmax, njmax=args.njmax)
    # each world at the head of its tile, walking forward (-z) at 1.3 m/s
    q, v = np.tile(mjd.qpos, (nworld, 1)), np.zeros((nworld, mjm.nv))
    t = np.array([tiles[i % len(tiles)] for i in range(nworld)])
    q[:, 0] += t[:, 0]; q[:, 1] += t[:, 2]; q[:, 2] += t[:, 1] + 1.0
    v[:, 2] = -1.3
    d.qpos.assign(q.astype(np.float32)); d.qvel.assign(v.astype(np.float32))
    mjw.forward(m, d)
    mjw.step(m, d)  # (compile)
    wp.synchronize()
    K = 10
    with wp.ScopedCapture() as cap:
        for _ in range(K):
            mjw.step(m, d)
    graph = cap.graph
    for _ in range(100 // K):  # (into the obstacles before timing)
        wp.capture_launch(graph)
    wp.synchronize()
    n, peak, tot = args.steps // K, 0, 0
    t0 = time.perf_counter()
    for i in range(n):
        wp.capture_launch(graph)
    wp.synchronize()
    dt = time.perf_counter() - t0
    nacon = int(d.nacon.numpy()[0])
    wid = d.contact.worldid.numpy()[:nacon] if nacon else np.zeros(0, int)
    per = np.bincount(wid, minlength=nworld) if nacon else np.zeros(nworld, int)
    sps = nworld * K * n / dt
    y = d.xpos.numpy()[:, 1, 1] - t[:, 2]
    over = 'OVERFLOW' if nacon >= d.naconmax or per.max() >= args.nconmax else ''
    print(f'{sole:10s} {"terrain" if terrain else "flat":7s} {bp:13s} {nworld:6d} worlds {nbox:4d} boxes: {sps / 1e6:6.2f} M phys steps/s = {sps / 4 / 1e3:6.0f} k policy steps/s'
          f' | contacts/world mean {per.mean():5.1f} max {per.max():3d} | pelvis up {np.mean(y > 0.6):.0%} {over}', flush=True)
    return sps


wp.config.quiet = True
print(f'{wp.get_device().name}  MuJoCo {mujoco.__version__}  warp {wp.__version__}  {len(KINDS)} kinds x {args.diffs} difficulties', flush=True)
for sole in args.sole.split(','):
  for nworld in args.nworld:
    for bp in args.bp.split(','):
        for terrain in (False, True):
            try:
                run(terrain, nworld, bp, sole)
            except Exception as e:  # (one case that won't run: say so, go on)
                print(f'{sole:10s} {"terrain" if terrain else "flat":7s} {bp:13s} {nworld:6d} worlds: failed: {type(e).__name__}: {str(e)[:200]}', flush=True)

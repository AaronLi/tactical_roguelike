"""The MuJoCo body spike on the GPU: many copies of the suspect's body (js/mjbody.js) stepped at once with MuJoCo Warp,
standing still with their motors holding the pose, to see how many body-steps a second the GPU gives.
    python mujoco/warp_spike.py [nworld ...]"""
import os, sys, time
import mujoco, numpy as np
import warp as wp
import mujoco_warp as mjw

HERE = os.path.dirname(os.path.abspath(__file__))
mjm = mujoco.MjModel.from_xml_path(os.path.join(HERE, 'suspect.xml'))
mjd = mujoco.MjData(mjm)
mujoco.mj_forward(mjm, mjd)
m = mjw.put_model(mjm)
for nworld in [int(a) for a in sys.argv[1:]] or [1024, 4096, 16384]:
    d = mjw.put_data(mjm, mjd, nworld=nworld, nconmax=24, njmax=96)
    mjw.step(m, d)  # (compile)
    wp.synchronize()
    with wp.ScopedCapture() as cap:
        for _ in range(10):
            mjw.step(m, d)
    graph = cap.graph
    n, t0 = 30, time.perf_counter()
    for _ in range(n):
        wp.capture_launch(graph)
    wp.synchronize()
    dt = time.perf_counter() - t0
    sps = nworld * 10 * n / dt
    z = d.xpos.numpy()[:, 1, 2]
    print(f'{nworld:6d} bodies: {sps / 1e6:6.2f} M steps/s (physics, 4 ms each)  = {sps / 7.5 / 1e3:7.0f} k policy steps/s at 30 Hz | pelvis height after {10 * n * 0.004 + 0.004:.1f} s: mean {z.mean():.2f} m, min {z.min():.2f} m', flush=True)

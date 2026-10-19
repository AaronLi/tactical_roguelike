"""Smoke test of the GPU gym (bodygym/mjgpu.py): all-zero actions (the hand-tuned motors), with and without the helper.
    python mujoco/gpu_smoke.py [per_class] [steps]"""
import sys, time, torch
sys.path.insert(0, '.')
from bodygym.mjgpu import MjGpuEnv
pc = int(sys.argv[1]) if len(sys.argv) > 1 else 64
steps = int(sys.argv[2]) if len(sys.argv) > 2 else 200
for assist in (1.0, 0.0):
    env = MjGpuEnv(per_class=pc, cfg=dict(assist=assist))
    obs = env.reset()
    print('assist', assist, 'N', env.N, 'OBS', env.OBS, tuple(obs.shape), 'finite', bool(torch.isfinite(obs).all()), flush=True)
    act = torch.zeros(env.N, env.ACT, device='cuda')
    env.step(act); torch.cuda.synchronize()
    t0 = time.time(); eps = []; R = 0
    for i in range(steps):
        obs, r, d, ep = env.step(act)
        R += r.mean().item()
        if ep: eps.append(ep)
    torch.cuda.synchronize(); dt = time.time() - t0
    print(f'  {steps * env.N / dt:.0f} steps/s, mean reward {R / steps:.3f}, finite obs {bool(torch.isfinite(obs).all())}', flush=True)
    if eps:
        cat = {k: torch.cat([e[k] for e in eps]) for k in eps[0]}
        for t in range(4):
            s = cat['tier'] == t
            if s.any(): print(f'  tier {t}: n {int(s.sum())} len {cat["len"][s].mean():.0f} err {cat["err"][s].mean():.1f} on {cat["on"][s].mean():.2f} fell {cat["fell"][s].mean():.2f} helped {cat["helped"][s].mean():.3f} shots {cat["shots"][s].mean():.1f}', flush=True)

"""For tools: which gun the walkers hold, from the environment variable GUN.
  GUN=kv47  every rifle the game's KV-47 (walkgpu.KV47), pistols the old one
  GUN=vary  each walker its own gun drawn once from the training ranges (walkgpu.GUNS), kept through resets
  (unset)   the old rifle and pistol
A checkpoint of a general-gun stage is told the gun either way: fix(env, stage) after the env is made."""
import os, torch
from .walkgpu import STAGES, GUNS, KV47, PSUP
GM6 = dict(butt=0.30, sup=0.36, mag=(0.0, -0.11, 0.075), back=0.32, kg=11.5)  # (back: the model's origin, its butt plate, behind the gym's)


def fix(env, stage, name=None):
    name = os.environ.get('GUN', '') if name is None else name
    if STAGES[stage].get('guns'): env.st = dict(env.st, hurt=env.st.get('hurt') or 1e-12, guns=True)  # (its inputs fed, in their places; nobody hurt by it)
    if not name: return ''
    n, dv = env.g_butt.shape[0], env.g_butt.device
    T = dict(butt=env.g_butt.clone(), sup=env.g_sup.clone(), supy=env.g_supy.clone(), mag=env.g_mag.clone(), psup=env.g_psup.clone(), grip=env.g_grip.clone(), sh=env.g_sh.clone(), psh=env.g_sh.clone())
    if name == 'kv47':
        T['butt'][:] = KV47['butt']; T['sup'][:] = KV47['sup']; T['mag'][:] = torch.tensor(KV47['mag'], device=dv)
    elif name == 'vary':
        g = torch.Generator(device='cpu'); g.manual_seed(11)
        r = lambda q: (GUNS[q][0] + (GUNS[q][1] - GUNS[q][0]) * torch.rand(n, generator=g)).to(dv)
        T['butt'] = r('butt'); T['sup'] = r('sup'); T['supy'] = r('supy'); T['mag'] = torch.stack([torch.zeros(n, device=dv), r('magy'), -r('magz')], -1)
        T['psup'] = torch.stack([torch.full((n,), PSUP[0], device=dv), r('psupy'), -r('psupz')], -1); T['grip'] = torch.stack([r('gripf'), r('gripd')], -1); T['sh'] = r('sight'); T['psh'] = r('psight')
    elif name == 'gm6':  # (the game's GM6 Lynx, a bullpup: the grip 36 cm ahead of the butt plate, the magazine behind it; the butt told at the trained range's end, 2 cm short)
        T['butt'][:] = GM6['butt']; T['sup'][:] = GM6['sup']; T['mag'][:] = torch.tensor(GM6['mag'], device=dv)
    else: raise SystemExit(f'GUN={name}: kv47, gm6 or vary')
    fit = env._gunfit

    def pinned(idx):  # (a reset's own draw written over)
        env.g_butt[idx] = T['butt'][idx]; env.g_sup[idx] = T['sup'][idx]; env.g_supy[idx] = T['supy'][idx]; env.g_mag[idx] = T['mag'][idx]; env.g_psup[idx] = T['psup'][idx]; env.g_grip[idx] = T['grip'][idx]
        env.g_sh[idx] = torch.where(env.pistol[idx], T['psh'][idx], T['sh'][idx]); fit(idx)
    step = env.step

    def stepped(act):  # (the sight's height by the class each holds now)
        env.g_sh[:] = torch.where(env.pistol, T['psh'], T['sh']); return step(act)
    env._gunfit = pinned; env.step = stepped; pinned(torch.arange(n, device=dv))
    return name

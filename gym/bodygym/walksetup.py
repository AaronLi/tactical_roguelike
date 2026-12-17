"""The one way to load a walker's checkpoint, make its environment and change a stage's settings: for the trainers and every tool.

    p = load('runs/student2/latest.pt')             # p(obs): the policy's mean action; p.s: the checkpoint
    env = make_env(p.stage, n=64, terrain=False)    # at the checkpoint's own stage, quiet: no wounds, pushes, requests or guns but what is set
    override(env, covshare=0.0)                     # a stage's settings changed, a name no stage has refused

An environment of another stage is another environment (its inputs, its clock, what the arms' actions mean): a checkpoint is measured at its own."""
import hashlib, os, subprocess
import torch
from . import walkgpu as W
from .ppo_mj import TorchNorm

EXTRA = {'back', 'carry', 'tolmin'}  # (settings read and in no stage: given to a run by hand)
KEYS = {k for st in W.STAGES for k in st} | EXTRA
BUILT = ('LEG_HIP', 'LEG_KNEE', 'LEG_ANKLE')  # (constants read while the environment is built: changed after, they would do nothing)


def check(kv):
    bad = sorted(set(kv) - KEYS)
    if bad: raise SystemExit(f'no stage has a setting called {", ".join(bad)}; they are: {" ".join(sorted(KEYS))}')
    return kv


def parse(text):
    """'a=1,b=0.5' as a dict of numbers, the names checked."""
    return check({k.strip(): float(v) for k, v in (kv.split('=') for kv in text.split(','))}) if text else {}


def override(env, **kv):
    for k in ('hurt', 'guns', 'pick', 'cover', 'hrot', 'getup', 'hip', 'hipcompat', 'terrain', 'armtouch'):  # (what the inputs or the body are made of: fixed when the env was built)
        if k in kv and bool(kv[k]) != bool(W.STAGES[env.stage].get(k)): raise SystemExit(f'{k} cannot be changed after the environment is built (stage {env.stage})')
    env.st = dict(env.st, **check(kv)); return env


def constants(text):
    """walkgpu's constants for this run, 'NAME=value,...'."""
    out = {}
    for kv in (text.split(',') if text else []):
        k, v = kv.split('=')
        if not isinstance(getattr(W, k, None), (int, float)) or k in BUILT: raise SystemExit(f'{k}: not a number of walkgpu\'s that can be set for a run')
        setattr(W, k, float(v)); out[k] = float(v)
    return out


def commit():
    try:
        g = lambda *a: subprocess.run(['git', *a], capture_output=True, text=True, cwd=os.path.dirname(os.path.abspath(__file__))).stdout.strip()
        return g('rev-parse', '--short=8', 'HEAD') + ('+changes' if g('status', '--porcelain', '--untracked-files=no', '.') else '')
    except Exception: return '?'


def code():
    """What a measurement depends on, as one number: the files that make the environment and measure it."""
    h = hashlib.sha1(); d = os.path.dirname(os.path.abspath(__file__))
    for f in ('walkgpu.py', 'terrain.py', 'mjgpu.py', 'mirror.py', 'gunset.py', 'walksetup.py', 'walktest.py', '../mujoco/walker_hip.xml', '../../js/mjbody.ts'):
        with open(os.path.join(d, f), 'rb') as fh: h.update(fh.read().replace(b'\r\n', b'\n'))
    return h.hexdigest()[:10]


def record(env, args, consts=None):
    """What a checkpoint keeps of how it was trained: the stage's settings as they were, the run's arguments, the code."""
    return dict(stage=env.stage, st=dict(env.st), args={k: v for k, v in vars(args).items()}, constants=consts or {}, commit=commit(), compat=env.compat, pick_auto=env.pick_auto)


class Policy:
    def __init__(self, path, dev='cuda'):
        from .walkppo import Agent
        self.path = path; s = self.s = torch.load(path, map_location=dev, weights_only=False); self.stage = s['stage']; self.obs = s['obs']
        self.agent = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).to(dev); self.agent.load_state_dict(s['agent']); self.agent.requires_grad_(False)
        self.agent.bern = 1 if W.STAGES[s['stage']].get('trigp') else 0
        self.norm = TorchNorm(s['obs'], dev); self.norm.load(s['norm'])
        self.hash = hashlib.sha1(b''.join(v.cpu().numpy().tobytes() for v in self.agent.actor.state_dict().values())).hexdigest()[:10]

    def __call__(self, obs): return self.agent.actor(self.norm(obs[:, :self.obs]))


def load(path, dev='cuda'): return Policy(path, dev)


def make_env(stage, n, terrain=None, seed=1, quiet=True, graphs=False, level=None, long=None, **kv):
    """The stage's environment with everything the training ramps at its end (energy, recoil, the aim's tolerance). quiet: the levels held, no wounds,
    no pushes, no requests to reach, no gun but the standard one (arm it, weaken it, shove it, ask it yourself)."""
    env = W.WalkGpuEnv(n=n, seed=seed, stage=stage, terrain=terrain, graphs=graphs, long=long); env.set_stage(stage, 0.0); env.energy_k = 1.0; env.kick = W.KICK; env.jog_level = 1.0
    if kv: override(env, **kv)
    if quiet: env.hold = True; env.hold_tol = True; env.pick_auto = False; env.st = dict(env.st, push=0.0, scen=0.0)
    else: env.plevel[:] = 1.0; env.tlevel[:] = 1.0
    if level is not None: env.level[:] = torch.where(env.kind > 0, torch.full_like(env.level, level), env.level)
    return env

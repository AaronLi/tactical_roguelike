"""What an expert could do, kept while it learns more: the checkpoint before it (the anchor) acts beside it, and how far the new one's actions are from
the anchor's is a term of the loss (walkppo --anchor runs/armed8b/latest.pt --beta 0.1), as walktune keeps a student near its experts.

Not everywhere: where the new stage asks for what the anchor does badly, its copy is let go, a part of the body at a time:
  told to turn (brisk, over 0.3 rad/s)       legs and trunk 0.1, arms 0.5: the steps of a turn are new
  the gun carried lowered (upright)          trunk 0, arms 0.1, legs 0.5: the stoop is the anchor's, and the arms are to bring the gun down
  the gun up (upright)                       trunk 0.5
The trigger is copied everywhere but with no shot asked, where a pull is never copied. beta stays as given: student4's, let go by its reward, lost its
running while the reward said all was well."""
import torch
import torch.nn.functional as F

from .walkgpu import GROUPS
from .walksetup import load

REACTING = (0.0, 0.0, 0.2); TURNING = (0.1, 0.1, 0.5); LOWERED = (0.5, 0.0, 0.1); RAISED = (1.0, 0.5, 1.0)  # (legs, trunk, arms)


def parts(env):
    """Each action's part of the body: 0 the legs, 1 the trunk, 2 the arms ([AJ], the trigger apart)."""
    part = torch.zeros(env.AJ, dtype=torch.long, device=env.dev); gi = {'legL': 0, 'legR': 0, 'trunk': 1, 'armL': 2, 'armR': 2}
    for sl, g in zip(env.a_h.tolist(), env.g_h.tolist()): part[sl] = gi[GROUPS[g]]
    for sls, g in zip(env.a_b.tolist(), env.g_b.tolist()):
        for sl in sls: part[sl] = gi[GROUPS[g]]
    for k, g in enumerate(GROUPS): part[env.NA + k] = gi[g]  # (the stiffness numbers)
    return part


class Anchor:
    def __init__(self, path, env):
        self.p = load(path); self.env = env; self.part = parts(env)
        assert self.p.obs == env.OBS and self.p.s['act'] == env.ACT, f'{path} has {self.p.obs} inputs and {self.p.s["act"]} actions, the stage {env.OBS} and {env.ACT}'

    def __call__(self, obs):
        """The anchor's action for these inputs, and how much each number of it is to be copied now."""
        e = self.env; tgt = self.p(obs); one = torch.ones(e.n, 3, device=e.dev); row = lambda m, r: torch.where(m[:, None], torch.tensor(r, device=e.dev), one)
        w = one
        if e.st.get('upright'): w = w * row(e.armed & ~e.ready & (e.cov_kind == 0), LOWERED) * row(e.armed & e.ready, RAISED)
        if e.st.get('react'): w = w * row(e.re_on, REACTING)
        if e.st.get('brisk'): w = w * row(~getattr(e, 're_on', e.armed & False) & (e.cmd[:, 2].abs() > 0.3) & (e.cov_kind == 0) & (e.kind == 0), TURNING)
        tgt = tgt.clone(); tgt[:, e.AJ] = torch.where(e.want, tgt[:, e.AJ], tgt[:, e.AJ].clamp(max=-3.0))
        return tgt, w[:, self.part]

    def loss(self, mu, tgt, w, log_std):
        """How far off, a decision: nats of the action's own noise, and of the trigger's coin."""
        k = self.env.AJ; var2 = 2 * log_std[:k].detach().exp() ** 2; q = torch.sigmoid(tgt[:, k]); bce = F.binary_cross_entropy_with_logits
        return (((mu[:, :k] - tgt[:, :k]) ** 2 * w / var2).sum(-1) + bce(mu[:, k], q, reduction='none') - bce(tgt[:, k], q, reduction='none')).mean()

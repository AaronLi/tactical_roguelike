"""The walker for the game: a walker's and a get-up model's networks, and every number their inputs and motors are worked
out with, as one JSON file js/walker.ts reads (assets/walker.json on branch feature/walker-suspects; ?walker). And --cases: states of the gym's
walkers with their inputs and motor targets, for the game's tools/walker_parity.mjs to check the game's against.

    python -m bodygym.walkexport runs/student2/latest.pt runs/getup14/latest.pt [--out <the game>/assets/walker.json]
    python -m bodygym.walkexport runs/student2/latest.pt runs/getup14/latest.pt --cases runs/walkcases.json   (from gym/)"""
import argparse, base64, json, math

import numpy as np
import torch

from . import walkgpu as W
from .terrain import SCAN_X, SCAN_F


def net(path):
    s = torch.load(path, map_location='cpu', weights_only=False); sd, nm = s['agent'], s['norm']
    enc = lambda x: base64.b64encode(np.ascontiguousarray(x, np.float32).tobytes()).decode()
    ks = sorted((k for k in sd if k.startswith('actor.') and k.endswith('.weight')), key=lambda k: int(k.split('.')[1]))
    layers = [{'in': sd[k].shape[1], 'out': sd[k].shape[0], 'W': enc(sd[k].numpy()), 'b': enc(sd[k[:-6] + 'bias'].numpy()), 'act': 'elu' if i < len(ks) - 1 else None} for i, k in enumerate(ks)]
    var = np.asarray(nm['var'], np.float64)
    return {'obs': {'mean': enc(np.asarray(nm['mean'])), 'std': enc(np.sqrt(var.astype(np.float32) + 1e-8)), 'clip': nm['clip']}, 'layers': layers,
            'stage': W.STAGES[s['stage']]['name'], 'from': path.replace('\\', '/')}, s


def spec():
    J = json.loads(W.node("const { MjBody: M } = require('./dist/js/mjbody.js'); process.stdout.write(JSON.stringify(M.joints(M.WALKER_HIP)))"))
    for j in J:
        if j['name'].endswith('_x'): j['f'] = {'thigh': W.LEG_HIP, 'shin': W.LEG_KNEE, 'foot': W.LEG_ANKLE}.get(j['name'][:-3], j['f'])
    return dict(joints=J, groups=W.GROUPS, filt=W.FILT, scanX=SCAN_X, scanF=SCAN_F, stops={k: dict(x=v[0], y=v[1], z=v[2], k=v[3], c=v[4]) for k, v in W.STOPS.items()},
                arm=dict(back=W.ARM_BACK, inn=W.ARM_IN, k=W.ARM_K, c=W.ARM_C, tw=W.ARM_TW, twk=W.TW_K, twc=W.TW_C), hold=dict(rifle=W.SHOULDERED, pistol=W.PISTOL_HOLD), gap=W.GAP, kick=W.KICK, kickUp=W.KICK_UP,
                eye=W.EYE, sight=W.SIGHT, blur=W.BLUR, blurD=W.BLUR_D, butt=W.STOCK[0][2], rsup=W.RSUP, psup=W.PSUP, rmag=W.RMAG, pmag=W.PMAG, guns=W.GUNS, drawR=W.DRAW_R, jog0=W.JOG0, hWalk=W.H_WALK, hDeep=W.H_DEEP)


def cases(path, sw, sg, n=96):
    """Walkers of the student's stage and of the get-up's, run a while on their own networks; then each one's state, what it was told, its inputs and its motors' targets."""
    from .walkppo import Agent
    from .ppo_mj import TorchNorm
    out = []
    for s, warm in ((sw, 150), (sg, 120)):
        env = W.WalkGpuEnv(n=n, graphs=False, stage=s['stage'], seed=11); env.set_stage(s['stage'], 0.0); env.energy_k = 1.0; env.kick = W.KICK; env.trig_draw = False
        ag = Agent(s['obs'], s['act'], s['priv'], s['hidden'], s['critic_hidden'], 0.1).cuda(); ag.load_state_dict(s['agent']); nm = TorchNorm(s['obs'], 'cuda'); nm.load(s['norm'])
        L = lambda t: t.detach().cpu().double().tolist()
        with torch.no_grad():
            o = env.reset()
            for _ in range(warm): o, *_ = env.step(ag.actor(nm(o)))
            env.blur[:] = 0; env.kps[:] = 1; env.fs[:] = 1; env.limp[:] = 1
            env._steer() if env.terrain else None
            o = env._observe(noise=False); act = ag.actor(nm(o)); gu = bool(env.st.get('getup'))
            hurt = torch.stack([(1 - ((wh * env.m_part[g][0]).sum(-1) + (wb * env.m_part[g][1]).sum(-1)) / (env.m_part[g][0].sum() + env.m_part[g][1].sum())) * 2 for g in ('trunk', 'legL', 'legR', 'armL', 'armR') for wh, wb in [(env.weak_h, env.weak_b) if gu else (env.bel_h, env.bel_b)]], -1)
            env.weak_h[:] = 1; env.weak_b[:] = 1; env._targets(env.filt)
            S = env.S; tile = env.tile.cpu() if env.terrain else None
            # (the motors' torques at this state, as the first physics step works them out)
            q0, v0 = env.qpos.clone(), env.qvel.clone(); sub = W.SUB; W.SUB = 1; S['assist'][:] = 0; S['pull'][:] = 0; S['yq'].copy_(env._heading()[1]); env._sub(); W.SUB = sub; tq = env.qfrc.clone(); env.qpos[:] = q0; env.qvel[:] = v0
            import mujoco_warp as mjw; mjw.kinematics(env.m, env.d)
            F = dict(qpos=q0[:, :env.nvw + 100], qvel=v0, last=env.last, filt=env.filt, cmd=env.cmd, still=env.still, depth=env.depth, lean=env.lean, phase=env.phase, armed=env.armed.float(), pistol=env.pistol.float(), ready=env.ready.float(), want=env.want.float(), tol=env.tol,
                     cool=env.cool.float(), recoil=env.recoil, aim=env.aimw, pick=env.pick.float(), pickP=env.pick_p, pickHand=env.pick_hand, off=(env.hand_off | env.draw).float(), hurt=hurt, tired=env.tired, kg=env.gunkg,
                     butt=env.g_butt, sup=env.g_sup, supy=env.g_supy, psup=env.g_psup, grip=env.g_grip, sh=env.g_sh, obs=o, act=act, th=S['th'], tb=S['tb'].reshape(n, -1), kh=S['kh'], kb=S['kb'], tq=tq,
                     cover=torch.stack([env.cov_side, env.cov_edge, env.cov_d, env.cov_top], -1), coverKind=((env.cov_kind * env.armed).float()))
            F = {k: L(v) for k, v in F.items()}
            for i in range(n):
                c = {k: v[i] for k, v in F.items()}; c['net'] = 'getup' if gu else 'walk'; c['boxes'] = env.T.boxes[int(tile[i])] if env.terrain else []; out.append(c)
        del env; torch.cuda.empty_cache()
    json.dump(out, open(path, 'w')); print(path, len(out), 'cases')


if __name__ == '__main__':
    ap = argparse.ArgumentParser(); ap.add_argument('walker'); ap.add_argument('getup'); ap.add_argument('--out', default='runs/walker.json'); ap.add_argument('--cases', default='')
    a = ap.parse_args(); nw, sw = net(a.walker); ng, sg = net(a.getup)
    if a.cases: cases(a.cases, sw, sg)
    else:
        json.dump(dict(spec=spec(), walk=nw, getup=ng), open(a.out, 'w')); print(a.out, 'walk', sw['obs'], 'getup', sg['obs'])

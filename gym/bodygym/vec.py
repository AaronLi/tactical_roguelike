"""The gym's bridge to the game's physics: Node worker processes (gym/js/worker.js), each stepping a batch of bodies
with the game's own code, driven over pipes in binary. One message out and one back per worker per step, all the
workers stepping at once, so Python only ever moves arrays.

    NodeVecEnv(workers=20, per_worker=32, cfg={...})   a gymnasium VectorEnv of workers * per_worker bodies
    BodyEnv(cfg={...})                                 a single gymnasium.Env (one body), for tools that want one
"""
import json
import os
import struct
import subprocess
import threading

import gymnasium as gym
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
WORKER = os.path.normpath(os.path.join(HERE, '..', 'js', 'worker.js'))
# what an episode's summary holds (gym/js/worker.js STATS), in order
STATS = ['tier', 'str0', 'ret', 'len', 'err', 'on', 'rec', 'shots', 'fell', 'impact', 'effort', 'kg', 'lag', 'shot_err', 'hit', 'throw']
TIERS = ['strong', 'weak', 'onehand', 'collapsed']


class _Worker:
    def __init__(self, n, node='node'):
        self.n = n
        self.p = subprocess.Popen([node, WORKER, str(n)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0)

    def send(self, kind, payload=b''):
        self.p.stdin.write(struct.pack('<II', kind, len(payload)) + payload)

    def recv(self):
        n = struct.unpack('<I', self._read(4))[0]
        return self._read(n)

    def _read(self, n):
        buf = bytearray()
        while len(buf) < n:
            chunk = self.p.stdout.read(n - len(buf))
            if not chunk:
                raise RuntimeError(f'gym worker exited (code {self.p.poll()})')
            buf += chunk
        return bytes(buf)

    def close(self):
        try:
            self.send(9)
            self.p.stdin.close()
            self.p.wait(timeout=5)
        except Exception:
            self.p.kill()


class NodeVecEnv(gym.vector.VectorEnv):
    """workers x per_worker bodies. Episodes reset themselves: when one ends, the observation returned for it is its
    next episode's first, and infos['episode'] holds what the finished ones came to (a dict of arrays, NaN where
    nothing finished)."""

    metadata = {'autoreset_mode': gym.vector.AutoresetMode.SAME_STEP}

    def __init__(self, workers=8, per_worker=16, cfg=None, seed=1, node='node'):
        self.workers = [_Worker(per_worker, node) for _ in range(workers)]
        self.per = per_worker
        self.num_envs = workers * per_worker
        self.seed_ = seed
        dims = self._configure(cfg or {})
        self.obs_dim, self.act_dim = dims
        self.single_observation_space = gym.spaces.Box(-np.inf, np.inf, (self.obs_dim,), np.float32)
        self.single_action_space = gym.spaces.Box(-1.0, 1.0, (self.act_dim,), np.float32)
        self.observation_space = gym.vector.utils.batch_space(self.single_observation_space, self.num_envs)
        self.action_space = gym.vector.utils.batch_space(self.single_action_space, self.num_envs)
        self.cfg = dict(cfg or {})

    def _all(self, fn):
        # each worker's exchange on its own thread: the pipes wait, the Node processes work in parallel
        res = [None] * len(self.workers)

        def run(i):
            res[i] = fn(i, self.workers[i])
        ts = [threading.Thread(target=run, args=(i,)) for i in range(len(self.workers))]
        for t in ts:
            t.start()
        for t in ts:
            t.join()
        return res

    def _configure(self, cfg):
        def go(i, w):
            w.send(1, json.dumps({'cfg': cfg, 'seed': self.seed_ * 100 + i + 1}).encode())
            return struct.unpack('<III', w.recv())
        r = self._all(go)
        return r[0][1], r[0][2]

    def set_cfg(self, **cfg):
        """Change what episodes look like (the curriculum): takes effect as each body's next episode starts."""
        self.cfg.update(cfg)
        self._configure(self.cfg)

    def reset(self, seed=None, options=None):
        if seed is not None:
            self.seed_ = seed
            self._configure(self.cfg)

        def go(i, w):
            w.send(2)
            return np.frombuffer(w.recv(), np.float32).reshape(self.per, self.obs_dim)
        return np.concatenate(self._all(go)), {}

    def step(self, actions):
        actions = np.ascontiguousarray(actions, dtype=np.float32).reshape(len(self.workers), self.per, self.act_dim)
        k = 3 + len(STATS)

        def go(i, w):
            w.send(3, actions[i].tobytes())
            buf = w.recv()
            o = np.frombuffer(buf, np.float32, self.per * self.obs_dim).reshape(self.per, self.obs_dim)
            x = np.frombuffer(buf, np.float32, offset=self.per * self.obs_dim * 4).reshape(self.per, k)
            return o, x
        res = self._all(go)
        obs = np.concatenate([r[0] for r in res])
        x = np.concatenate([r[1] for r in res])
        rew, term, trunc = x[:, 0].astype(np.float32), x[:, 1] > 0.5, x[:, 2] > 0.5
        info = {'episode': {s: x[:, 3 + q] for q, s in enumerate(STATS)}}
        return obs, rew, term, trunc, info

    def close(self, **kw):
        for w in self.workers:
            w.close()


class BodyEnv(gym.Env):
    """One body, as a plain gymnasium.Env (slow next to NodeVecEnv: one pipe round trip a step)."""

    def __init__(self, cfg=None, node='node'):
        self.v = NodeVecEnv(1, 1, cfg, node=node)
        self.observation_space = self.v.single_observation_space
        self.action_space = self.v.single_action_space

    def reset(self, seed=None, options=None):
        o, _ = self.v.reset(seed)
        return o[0], {}

    def step(self, action):
        o, r, te, tr, info = self.v.step(np.asarray(action, np.float32)[None])
        ep = {k: float(v[0]) for k, v in info['episode'].items()} if (te[0] or tr[0]) else {}
        return o[0], float(r[0]), bool(te[0]), bool(tr[0]), {'episode': ep} if ep else {}

    def close(self):
        self.v.close()


gym.register('BreachBody-v0', entry_point='bodygym.vec:BodyEnv')

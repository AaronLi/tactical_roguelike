"""Left/right mirroring for the walker (gym/WALK_DESIGN.md §5): maps that turn a state, observation or action into its
mirror image across the body's sagittal plane, for the mirror-symmetry loss and mirrored data augmentation.

The body is y up with forward -z, so left and right lie on x, and mirroring is x -> -x:
    positions, linear velocities          (x, y, z) -> (-x, y, z)
    angular velocities, rotation vectors  (x, y, z) -> (x, -y, -z)      (axial vectors)
    quaternions (w x y z)                 -> (w, x, -y, -z)
    hinges about x (knee, elbow, ankle pitch, toe, wrist pitch): kept, sides swapped
    hinges about z (ankle roll, wrist roll): negated, sides swapped
    a joint in the middle (spine, chest, neck) is its own partner.
MuJoCo's free and ball joint velocities are in the body's local frame; the same axial rule holds for those, because
a mirrored body's local frame is the mirror of its frame.

Every map here is a signed permutation: mirror(x) = x[..., perm] * sign. A Layout builds one from named pieces, in
the order an observation or action lays them out, and works on numpy arrays and torch tensors alike.

    jm = JointMap(J)                   # J: js/mjbody.js joints(MjBody.WALKER)
    lay = Layout()
    lay.scalar(1)                      # root height
    lay.vec(1)                         # gravity in the pelvis frame
    lay.axial(1)                       # the pelvis's angular velocity
    lay.piece(*jm.act())               # the PD targets
    obs_m = lay(obs)
"""
import numpy as np

POLAR = (-1, 1, 1)   # a vector's components under the mirror
AXIAL = (1, -1, -1)  # an axial vector's (rotations)


def partner(name, side):
    """The joint on the other side: 'uarmL' -> 'uarmR', 'footL_z' -> 'footR_z'; the middle ones are their own."""
    if not side:
        return name
    other = 'R' if side == 'L' else 'L'
    i = name.rindex(side)
    return name[:i] + other + name[i + 1:]


class Layout:
    """A signed permutation, built piece by piece."""

    def __init__(self):
        self.perm, self.sign = [], []
        self._t = {}

    @property
    def size(self):
        return len(self.perm)

    def _add(self, perm, sign):
        base = self.size
        self.perm += [base + p for p in perm]
        self.sign += list(sign)
        return self

    def scalar(self, n=1):
        """Numbers the mirror leaves alone (heights, forward speed, |anything|)."""
        return self._add(range(n), [1] * n)

    def neg(self, n=1):
        """Numbers the mirror negates (side speed, turn rate, a lateral offset)."""
        return self._add(range(n), [-1] * n)

    def vec(self, k=1):
        """k polar 3-vectors (positions, linear velocities, gravity in a body frame)."""
        return self._add(range(3 * k), POLAR * k)

    def axial(self, k=1):
        """k axial 3-vectors (angular velocities, rotation vectors)."""
        return self._add(range(3 * k), AXIAL * k)

    def quat(self, k=1):
        """k quaternions, w x y z."""
        return self._add(range(4 * k), (1, 1, -1, -1) * k)

    def rot6(self, k=1):
        """k rotations as the first two columns of their matrix (6 numbers, column by column). A mirrored rotation is
        M R M with M = diag(-1, 1, 1): column 0 becomes -M c0, column 1 M c1."""
        return self._add(range(6 * k), (1, -1, -1, -1, 1, 1) * k)

    def swap(self, n, sign=1):
        """Two blocks of n numbers, left then right, that trade places (with an optional sign)."""
        s = [sign] * n
        return self._add(list(range(n, 2 * n)) + list(range(n)), s + s)

    def grid(self, rows, cols):
        """A height scan laid out row by row, its columns running from one side to the other: flipped left to right."""
        return self._add([r * cols + (cols - 1 - c) for r in range(rows) for c in range(cols)], [1] * (rows * cols))

    def piece(self, perm, sign):
        """Any signed permutation of a block (from JointMap)."""
        return self._add(perm, sign)

    def __call__(self, x):
        if not isinstance(x, np.ndarray):  # torch (numpy 2's arrays have a .device too)
            import torch
            k = (x.device, x.dtype)
            if k not in self._t:
                self._t[k] = (torch.tensor(self.perm, device=x.device), torch.tensor(self.sign, device=x.device, dtype=x.dtype))
            p, s = self._t[k]
            return x[..., p] * s
        return x[..., self.perm] * np.asarray(self.sign, dtype=x.dtype)

    def matrix(self):
        """The map as a matrix (for checks): mirror(x) = x @ matrix()."""
        m = np.zeros((self.size, self.size))
        for i, (p, s) in enumerate(zip(self.perm, self.sign)):
            m[p, i] = s
        return m


class JointMap:
    """The mirror of joint-space quantities for a body's joints (js/mjbody.js joints(), in order), as MuJoCo lays them
    out after the free joint: positions (a ball is a quaternion, a hinge an angle) and velocities or torques (a ball is
    3 numbers, a hinge 1). Joints with passive=True (the toes) count for positions and velocities but not actions."""

    def __init__(self, J):
        self.J = J
        names = [j['name'] for j in J]
        self.idx = {n: i for i, n in enumerate(names)}
        self.mate = [self.idx[partner(j['name'], j['side'])] for j in J]
        for i, j in enumerate(J):
            m = J[self.mate[i]]
            assert m['type'] == j['type'] and m.get('axis') == j.get('axis'), f'{j["name"]} and {m["name"]} differ'
            if j['type'] == 'hinge':
                assert j['axis'] in 'xyz', f'{j["name"]}: no mirror rule for a hinge about {j["axis"]}'

    def _block(self, sizes, rule, use):
        """A signed permutation over the joints in use, each taking sizes(j) numbers, mirrored by rule(j)."""
        J = [i for i in range(len(self.J)) if use(self.J[i])]
        start, at = {}, 0
        for i in J:
            start[i] = at
            at += sizes(self.J[i])
        perm, sign = [0] * at, [0] * at
        for i in J:
            m = self.mate[i]
            assert m in start, f'{self.J[i]["name"]} has no partner in use'
            r = rule(self.J[i])
            for k in range(sizes(self.J[i])):
                perm[start[i] + k] = start[m] + k
                sign[start[i] + k] = r[k]
        return perm, sign

    @staticmethod
    def _hinge(j):
        return (1,) if j['axis'] == 'x' else (-1,)

    def q(self):
        """Joint positions (MuJoCo qpos after the free joint)."""
        return self._block(lambda j: 4 if j['type'] == 'ball' else 1,
                           lambda j: (1, 1, -1, -1) if j['type'] == 'ball' else self._hinge(j), lambda j: True)

    def v(self):
        """Joint velocities or torques (qvel, qfrc after the free joint)."""
        return self._block(lambda j: 3 if j['type'] == 'ball' else 1,
                           lambda j: AXIAL if j['type'] == 'ball' else self._hinge(j), lambda j: True)

    def act(self):
        """The actuated joints' actions: a ball's target as a rotation vector (3), a hinge's as an angle (1)."""
        return self._block(lambda j: 3 if j['type'] == 'ball' else 1,
                           lambda j: AXIAL if j['type'] == 'ball' else self._hinge(j), lambda j: not j.get('passive'))

    def per_joint(self, use=lambda j: True):
        """One number per joint in use (a stiffness, an activation): kept, sides swapped."""
        return self._block(lambda j: 1, lambda j: (1,), use)

    def qpos(self):
        """All of MuJoCo's qpos: the free joint (position, quaternion), then the joints."""
        lay = Layout().vec(1).quat(1)
        return lay.piece(*self.q())

    def qvel(self):
        """All of MuJoCo's qvel (or a dof-space force): the free joint (linear, then angular, local), then the joints."""
        lay = Layout().vec(1).axial(1)
        return lay.piece(*self.v())


def body_pairs(names):
    """Index of each body's mirror partner, from MuJoCo's body names (for checks on xpos and the like)."""
    idx = {n: i for i, n in enumerate(names)}
    out = []
    for n in names:
        side = 'L' if n.endswith('L') else 'R' if n.endswith('R') else ''
        out.append(idx[partner(n, side)] if side else idx[n])
    return out

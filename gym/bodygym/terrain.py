"""Terrain for the walker (gym/WALK_DESIGN.md §4.4, §6.1): tiles of axis-aligned boxes, as the game's levels are built,
in one shared world, and the height scan computed from the same boxes (no ray casts: the game can compute it the same
way from a level's boxes).

The tiles are a grid, TILE metres apart across and TILE_Z along: a column for each kind, a row for each difficulty (0 to 1). A walker starts
near one end of its tile (local z = +START), facing -z, and crosses it when it gets past local z = -START. Every box
stands on the floor (y = 0 to its top), so the ground at a point is the highest box top over it, or 0.

    T = Terrain(device)                       # T.xml(walker_xml) adds the boxes to the walker's world
    g = T.ground(tile, x, z)                  # [n, P] ground heights under world points, each env on its tile"""
import math

import numpy as np
import torch

TILE = 10.0          # (m between tile centres across: a column a kind)
TILE_Z = 14.0        # (m between tile centres along: a row a difficulty; no tile reaches its neighbour's boxes)
HALF = 3.5           # (a tile's boxes keep within ±HALF in x; a walker past ±(HALF + 0.2) has left its tile)
START = 4.5          # (the walker starts at local z = +START; past -START it has crossed)
KINDS = ['flat', 'curb', 'stairs', 'clutter', 'gaps']
# (stage 46 on, Terrain(long=True): whole storeys of stairs, as the game's houses have them, one tile up and one down: 7 steps of 12 x 33 cm
# at difficulty 0 to 21 of 21 x 27 cm at 1; a house's are 21 of 20.5 x 29. The stairs above are 5 steps: student2, down 21, fell 1 time in 8 to 1 in 2.
# After the others, so the tiles and the walkers of every earlier stage are as they were)
KINDS_LONG = KINDS + ['up', 'down']
LEVELS = 10

# the height scan (§4.4): a grid in the heading frame, its columns left to right (the body's left is -x), its rows from
# behind the pelvis to ahead; then the ground under each foot's heel, sole and forefoot (left foot, then right)
SCAN_X = [-0.4, -0.2, -0.1, 0.0, 0.1, 0.2, 0.4]
SCAN_F = [-0.3, -0.2, -0.1, 0.0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.8, 1.0, 1.2]
NSCAN = len(SCAN_X) * len(SCAN_F) + 6


def tile_boxes(kind, d, rng):
    """A tile's boxes about its centre: (cx, cz, hx, hz, top), each from the floor up; and the height the walker starts
    at. d: difficulty, 0 to 1 (the design's table)."""
    b = []
    if kind == 'curb':  # a step up, 3 m on, a step down
        h = 0.05 + 0.25 * d
        b.append((0, 0.5, HALF, 1.5, h))
    elif kind == 'stairs':  # a straight flight up, a landing, a flight down
        rise, tread, n = 0.08 + 0.12 * d, 0.35 - 0.10 * d, 5
        z = 3.0
        for i in range(n):
            b.append((0, z - tread / 2, HALF, tread / 2, rise * (i + 1))); z -= tread
        b.append((0, z - 0.6, HALF, 0.6, rise * n)); z -= 1.2
        for i in range(n):
            b.append((0, z - tread / 2, HALF, tread / 2, rise * (n - i))); z -= tread
    elif kind in ('up', 'down'):  # a whole storey: the flight from 1.2 m ahead of the start, the upper floor beyond it, or under the start
        rise, tread, n = 0.12 + 0.09 * d, 0.33 - 0.06 * d, int(round(7 + 14 * d)); z0 = START - 1.2; zm = TILE_Z / 2 - 0.1
        if kind == 'up':
            for i in range(n): b.append((0, z0 - tread * (i + 0.5), HALF, tread / 2, rise * (i + 1)))
            e = z0 - tread * n; b.append((0, (e - zm) / 2, HALF, (e + zm) / 2, rise * n))
            return b, 0.0
        b.append((0, (zm + z0) / 2, HALF, (zm - z0) / 2, rise * n))
        for i in range(n - 1): b.append((0, z0 - tread * (i + 0.5), HALF, tread / 2, rise * (n - 1 - i)))
        return b, rise * n
    elif kind == 'clutter':  # low debris ahead
        hmax = 0.04 + 0.16 * d
        for _ in range(30):
            b.append((rng.uniform(-3, 3), rng.uniform(-START, 3.5), rng.uniform(0.05, 0.2), rng.uniform(0.05, 0.2), rng.uniform(0.02, hmax)))
    elif kind == 'gaps':  # raised platforms with gaps between, the walker starting on the first
        gap, h = 0.10 + 0.30 * d, 0.3
        b.append((0, START, HALF, 1.0, h))
        z = START - 1.0
        while z > -START:
            z -= gap
            b.append((0, z - 0.5, HALF, 0.5, h)); z -= 1.0
        b.append((0, z - 0.5, HALF, 0.5, h))  # (the last: past the crossing line)
        return b, h
    return b, 0.0


class Terrain:
    def __init__(self, device, seed=3, long=False):
        rng = np.random.default_rng(seed); self.kinds = KINDS_LONG if long else KINDS
        tiles, boxes = [], []
        for ki, kind in enumerate(self.kinds):
            for li in range(LEVELS):
                d = li / (LEVELS - 1)
                cx, cz = ki * TILE, li * TILE_Z
                bx, y0 = tile_boxes(kind, d, rng)
                tiles.append((cx, cz, y0))
                boxes.append([(cx + x, cz + z, hx, hz, top) for (x, z, hx, hz, top) in bx])
        self.tiles, self.boxes = tiles, boxes
        B = max(1, max(len(b) for b in boxes))
        t = np.zeros((len(tiles), B, 5), np.float32)
        t[:, :, 0] = 1e6; t[:, :, 1] = -1e6  # (padding: an empty box)
        for i, bx in enumerate(boxes):
            for k, (x, z, hx, hz, top) in enumerate(bx):
                t[i, k] = (x - hx, x + hx, z - hz, z + hz, top)
        self.tb = torch.tensor(t, device=device)
        self.origin = torch.tensor([(cx, cz) for cx, cz, _ in tiles], device=device)
        self.y0 = torch.tensor([y0 for _, _, y0 in tiles], device=device)
        self.nbox = sum(len(b) for b in boxes)
        for i, bx in enumerate(boxes):  # (each tile's boxes stay inside its own cell)
            _, cz = self.tiles[i][:2]
            assert all(abs(z - cz) + hz < TILE_Z / 2 for (x, z, hx, hz, top) in bx), f'tile {i} reaches its neighbour'
        sx, sf = np.meshgrid(SCAN_X, SCAN_F)  # (row by row: forward distance, then across)
        self.scan_local = torch.tensor(np.stack([sx.ravel(), np.zeros(sx.size), -sf.ravel()], -1), device=device, dtype=torch.float32)

    def xml(self, xml):
        """The walker's model with every tile's boxes in its world (touching the body as the floor does) and a floor big
        enough for them all."""
        geoms = [f'<geom type="box" pos="{x:.4f} {top / 2:.4f} {z:.4f}" size="{hx:.4f} {top / 2:.4f} {hz:.4f}" contype="1" conaffinity="2" rgba=".55 .52 .48 1"/>'
                 for bx in self.boxes for (x, z, hx, hz, top) in bx]
        xml = xml.replace('size="60 60 0.1" zaxis="0 1 0"', 'size="200 200 0.1" zaxis="0 1 0"')
        return xml.replace('<worldbody>', '<worldbody>\n' + '\n'.join(geoms), 1)

    def ground(self, tile, x, z):
        """The ground's height under world points (x, z: [n, P]) for envs on these tiles ([n])."""
        b = self.tb[tile][:, None]                                    # [n, 1, B, 5]
        xx, zz = x[..., None], z[..., None]
        inside = (xx >= b[..., 0]) & (xx <= b[..., 1]) & (zz >= b[..., 2]) & (zz <= b[..., 3])
        return torch.where(inside, b[..., 4], torch.zeros_like(b[..., 4])).amax(-1)

"""Record pose clips for the GPU gym (gym/js/clips.js) for every weapon class, in parallel Node processes.

    python -m bodygym.clips [--episodes 2000] [--parts 4]
writes runs/clips/<class>.bin and .json.
"""
import argparse
import json
import os
import subprocess
from concurrent.futures import ThreadPoolExecutor

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
GYM = os.path.normpath(os.path.join(HERE, '..'))
CLIPS = os.path.join(GYM, 'runs', 'clips')
CLASSES = ['pistol', 'smg', 'rifle', 'lmg', 'shotgun', 'unarmed']


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--episodes', type=int, default=2000)
    ap.add_argument('--parts', type=int, default=4)
    ap.add_argument('--seed', type=int, default=1)
    a = ap.parse_args()
    os.makedirs(CLIPS, exist_ok=True)
    per = a.episodes // a.parts
    jobs = [(c, p) for c in CLASSES for p in range(a.parts)]

    def run(job):
        c, p = job
        out = os.path.join(CLIPS, f'{c}.part{p}.bin')
        subprocess.run(['node', os.path.join(GYM, 'js', 'clips.js'), c, str(per), str(a.seed * 1000 + CLASSES.index(c) * 100 + p), out], check=True)
        return out

    with ThreadPoolExecutor(max_workers=os.cpu_count() or 8) as ex:
        list(ex.map(run, jobs))
    for c in CLASSES:
        parts = [os.path.join(CLIPS, f'{c}.part{p}.bin') for p in range(a.parts)]
        meta = json.load(open(parts[0].replace('.bin', '.json')))
        data = np.concatenate([np.fromfile(f, dtype=np.float32) for f in parts])
        data.tofile(os.path.join(CLIPS, f'{c}.bin'))
        meta['episodes'] = per * a.parts
        json.dump(meta, open(os.path.join(CLIPS, f'{c}.json'), 'w'))
        for f in parts:
            os.remove(f); os.remove(f.replace('.bin', '.json'))
        print(c, meta['episodes'], 'episodes', data.nbytes // 2**20, 'MB')


if __name__ == '__main__':
    main()

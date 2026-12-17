"""The models in use, from models/ (in git, by LFS) to the places the tools and trainers are told of (runs/<name>/latest.pt, not in git), with
their measurements: after a clone, everything to go on training from.
    python -m bodygym.walkmodels            (from gym/; a file there already is left as it is, and told of when it is another)
    python -m bodygym.walkmodels --check    (also: each one loaded on the CPU, its stage and inputs told; needs the built game no more than the rest)
    python -m bodygym.walkmodels --keep     (the other way: runs/ to models/, before a commit)"""
import argparse, filecmp, glob, os, shutil, sys

GYM = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
# the run: (its file in models/, what it is)
USED = {'run9': ('run9', 'the gait expert (stage 37)'), 'armed8b': ('armed8', 'the armed expert: aim, shots, cover (38)'), 'reach19': ('reach19', "the armed's reaching expert (39)"),
        'reach8': ('reach8', "the unarmed's reaching expert (31)"), 'student2': ('student2', 'the student of the four, tuned: the one in the game (41)'), 'getup14': ('getup14', 'getting up (20)')}


def place(src, dst):
    if os.path.exists(dst): return 'there already' if filecmp.cmp(src, dst, shallow=False) else 'LEFT: another file is there'
    os.makedirs(os.path.dirname(dst), exist_ok=True); shutil.copyfile(src, dst); return 'copied'


if __name__ == '__main__':
    ap = argparse.ArgumentParser(); ap.add_argument('--check', action='store_true'); ap.add_argument('--keep', action='store_true'); a = ap.parse_args()
    bad = False
    for run, (file, what) in USED.items():
        m, r = os.path.join(GYM, 'models', file + '.pt'), os.path.join(GYM, 'runs', run, 'latest.pt'); src, dst = (r, m) if a.keep else (m, r)
        if not os.path.exists(src): print(f'{run}: no {os.path.relpath(src, GYM)}'); bad = True; continue
        with open(src, 'rb') as f: head = f.read(40)
        if head.startswith(b'version https://git-lfs'): print(f'{run}: {file}.pt is an LFS pointer, not the model: git lfs install, then git lfs pull'); bad = True; continue
        say = place(src, dst); bad |= say.startswith('LEFT')
        mt, rt = os.path.join(GYM, 'models', 'tests', run), os.path.join(GYM, 'runs', run, 'tests'); ts = sorted(glob.glob(os.path.join(rt if a.keep else mt, '*.json')))
        for t in ts:
            d = os.path.join(mt if a.keep else rt, os.path.basename(t)); os.makedirs(os.path.dirname(d), exist_ok=True)
            if a.keep or not os.path.exists(d): shutil.copyfile(t, d)  # (measured anew: the newer ones kept)
        if a.check and not a.keep:
            from bodygym.walksetup import load
            p = load(dst, 'cpu'); say += f', loads: stage {p.stage}, {p.obs} inputs, {p.s["act"]} actions'
        print(f'runs/{run}: {what}: {say}; {len(ts)} suites\' results')
    sys.exit(bad)

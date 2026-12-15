"""A checkpoint written again as other stages' (for the tools that make their env from the checkpoint's stage: a student, saved as
stage 41, measured as the gait's 37, the armed's 38, the reach's 39).
    python -m bodygym.asstage runs/student1/latest.pt 37 38 39   (writes runs/student1_as37/latest.pt, ...)"""
import os, sys
import torch
p = sys.argv[1]; s = torch.load(p, map_location='cpu', weights_only=False); d = os.path.dirname(p)
for st in sys.argv[2:]:
    os.makedirs(f'{d}_as{st}', exist_ok=True); torch.save(dict(s, stage=int(st)), f'{d}_as{st}/latest.pt'); print(f'{d}_as{st}/latest.pt')

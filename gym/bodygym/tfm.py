"""A causal Transformer for the controller's actor: attention over the last decisions (js/bodypolicy.js tfm forward).

The observation (bodygym/mjgpu.py _observe) is the present (its head) and the last HIST decisions' snapshots, oldest first.
Each snapshot is a token, and the present is the last, so a causal mask lets every token see only the ones before it. The
present's output, normed, is the action. Pre-norm blocks (attention, then a GELU feed-forward), learned positions.
"""
import base64

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F


class Block(nn.Module):
    def __init__(self, d, heads, ff):
        super().__init__()
        self.heads = heads
        self.ln1, self.qkv, self.proj = nn.LayerNorm(d), nn.Linear(d, 3 * d), nn.Linear(d, d)
        self.ln2, self.f1, self.f2 = nn.LayerNorm(d), nn.Linear(d, ff), nn.Linear(ff, d)

    def forward(self, t):
        B, T, d = t.shape
        q, k, v = self.qkv(self.ln1(t)).view(B, T, 3, self.heads, d // self.heads).permute(2, 0, 3, 1, 4)
        a = F.scaled_dot_product_attention(q, k, v, is_causal=True).transpose(1, 2).reshape(B, T, d)
        t = t + self.proj(a)
        return t + self.f2(F.gelu(self.f1(self.ln2(t)), approximate='tanh'))


class TfmActor(nn.Module):
    def __init__(self, obs, act, snap, hist, d=128, layers=3, heads=4, ff=256):
        super().__init__()
        self.snap, self.hist, self.head = snap, hist, obs - hist * snap
        self.emb_c, self.emb_h = nn.Linear(self.head, d), nn.Linear(snap, d)
        self.pos = nn.Parameter(torch.randn(hist + 1, d) * 0.02)
        self.blocks = nn.ModuleList(Block(d, heads, ff) for _ in range(layers))
        self.lnf, self.out = nn.LayerNorm(d), nn.Linear(d, act)
        with torch.no_grad(): self.out.weight.mul_(0.01); self.out.bias.zero_()

    def __iter__(self):  # (the trainer rescales "the last layer" of the actor by iterating it)
        return iter([self.out])

    def forward(self, x):
        B = x.shape[0]
        t = torch.cat([self.emb_h(x[:, self.head:].reshape(B, self.hist, self.snap)), self.emb_c(x[:, :self.head])[:, None]], 1) + self.pos
        for b in self.blocks: t = b(t)
        return self.out(self.lnf(t[:, -1]))

    def export(self):
        enc = lambda a: base64.b64encode(np.ascontiguousarray(a.detach().cpu().numpy(), np.float32).tobytes()).decode()
        lin = lambda m: {'W': enc(m.weight), 'b': enc(m.bias)}
        ln = lambda m: {'w': enc(m.weight), 'b': enc(m.bias)}
        return {'d': self.pos.shape[1], 'heads': self.blocks[0].heads, 'ff': self.blocks[0].f1.out_features, 'head': self.head, 'snap': self.snap,
                'hist': self.hist, 'act': self.out.out_features, 'emb_c': lin(self.emb_c), 'emb_h': lin(self.emb_h), 'pos': enc(self.pos),
                'blocks': [{'ln1': ln(b.ln1), 'qkv': lin(b.qkv), 'proj': lin(b.proj), 'ln2': ln(b.ln2), 'f1': lin(b.f1), 'f2': lin(b.f2)} for b in self.blocks],
                'lnf': ln(self.lnf), 'out': lin(self.out)}

'use strict';
// The learned body controller (trained in gym/: see gym/README.md). It doesn't replace the muscles of js/rig.ts
// powerStep, it adjusts them: every other physics step (30 times a second) a small network looks at the body and
// moves each joint's target a little off the animated pose and eases off groups of muscles, so the body balances,
// holds the gun on target and brings it back down after each shot as well as its strength allows. It can't make
// a body stronger: the targets move only so far (less the weaker they are) and no muscle pulls harder than the
// hand-tuned one. Tactics (cover, surrender, when to shoot) are still the host's.
//
// Off unless the page is opened with ?bodypolicy (or BodyPolicy.enable()), and only once its weights
// (assets/bodypolicy.json) have loaded; otherwise suspects use the hand-tuned muscles alone. A body on the learned
// controller is held physically (rig.physAim) and carries the weight of its gear and gun (rig.load).
//
// Shared with the gym: observe() and apply() are exactly what the network was trained on.
import { Body } from './body.js';

export const BodyPolicy = (() => {
  const T = THREE, N = 16, ACT = N * 3 + 4;
  // muscle groups the network can ease off: legs, trunk and head, left arm, right arm
  const GROUP = [0, 0, 0, 1, 2, 3, 1, 1, 2, 3, 2, 3, 0, 0, 0, 0];
  const OBS = 46 + 48 + 48 + 14 + 4 + 4 + 2 + 1 + 16 + 4 + 3 + ACT; // (see observe)
  const offMax = (str: number) => 0.06 + 0.06 * str; // how far (m, at scale 1) a target can move off the pose
  const clip = (v: number) => (v < -1 ? -1 : v > 1 ? 1 : v);
  const _v = new T.Vector3(), _w = new T.Vector3();

  // What the network sees, in the body's own frame (its yaw; x right, y up, z back), as it was at the end of the
  // last frame (rig.pol, js/rig.ts keepState), lengths in body heights (scale 1):
  //   the joints relative to the pelvis, and the pelvis's height; every joint's velocity; how far each is from the
  //   animated pose; the gun (bore, muzzle, the target from the muzzle, how far off it is, its kick, the time since
  //   the last shot); strength and effort; the weapon and the gear; the scale; what's touching something; what the
  //   animation is doing (crouch, lean, aim, speed); which way is up for the trunk; and its own last action.
  function observe(rig: Rig, out?: Float32Array) {
    const o = out || new Float32Array(OBS), rd = rig.rd, k = rig.pol, P = rd.P, Q = rd.prev, Tp = rd.Tprev!, s = 1 / rig.scale;
    const c = Math.cos(k.yaw), sn = Math.sin(k.yaw);
    // world -> body frame: the inverse of the yaw
    const loc = (x: number, y: number, z: number, j: number) => { o[j] = (x * c - z * sn) * s; o[j + 1] = y * s; o[j + 2] = (x * sn + z * c) * s; };
    let j = 0;
    for (let i = 1; i < N; i++, j += 3) loc(P[i].x - P[0].x, P[i].y - P[0].y, P[i].z - P[0].z, j);
    o[j++] = P[0].y * s;
    const iv = 1 / (Body.STEP * 4); // (velocities in m/s, quartered)
    for (let i = 0; i < N; i++, j += 3) loc((P[i].x - Q[i].x) * iv, (P[i].y - Q[i].y) * iv, (P[i].z - Q[i].z) * iv, j);
    for (let i = 0; i < N; i++, j += 3) loc(Tp[i].x - P[i].x, Tp[i].y - P[i].y, Tp[i].z - P[i].z, j);
    // the gun
    if (k.gun) {
      loc(k.bore.x, k.bore.y, k.bore.z, j); j += 3; o[j - 3] *= rig.scale; o[j - 2] *= rig.scale; o[j - 1] *= rig.scale;
      loc(k.muzzle.x - P[0].x, k.muzzle.y - P[0].y, k.muzzle.z - P[0].z, j); j += 3;
      if (k.has) {
        _v.subVectors(k.aimAt, k.muzzle); const d = _v.length() || 1; _v.multiplyScalar(1 / d);
        loc(_v.x, _v.y, _v.z, j); o[j] *= rig.scale; o[j + 1] *= rig.scale; o[j + 2] *= rig.scale; j += 3;
        o[j++] = Math.min(d, 30) / 10;
        const e = aimError(k); o[j++] = e.yaw; o[j++] = e.pitch;
      } else { for (let i = 0; i < 6; i++) o[j++] = 0; }
    } else { for (let i = 0; i < 12; i++) o[j++] = 0; }
    o[j++] = k.kick * 5; o[j++] = Math.min(k.shotT, 2);
    o[j++] = k.str; o[j++] = k.m; o[j++] = k.braceW; o[j++] = k.gunAimW;
    const w = rig.wpn || {}, L = rig.load || {};
    o[j++] = (w.recoil || 0) / 5; o[j++] = (L.gun || 0) / 8; o[j++] = rig.gunInfo && rig.gunInfo.pistol ? 1 : 0; o[j++] = k.gun ? 1 : 0;
    o[j++] = (L.vest || 0) / 16; o[j++] = (L.helmet || 0) / 3;
    o[j++] = rig.scale;
    const cm = Body.contacts(rd);
    for (let i = 0; i < N; i++) o[j++] = (cm >> i) & 1;
    o[j++] = k.crouch; o[j++] = k.lean; o[j++] = k.aimW; o[j++] = Math.min(k.speed, 6) / 3;
    const f = Body.torsoFrame(P); loc(f.y.x, f.y.y, f.y.z, j); o[j] *= rig.scale; o[j + 1] *= rig.scale; o[j + 2] *= rig.scale; j += 3;
    const a = rig.act;
    for (let i = 0; i < ACT; i++) o[j++] = a ? a[i] : 0;
    return o;
  }
  // how far the bore is off the target: { yaw, pitch } (radians, the target's direction in the gun's frame:
  // right and up of the bore), and the angle between them
  function aimError(k: any) {
    const b = k.bore, d = _w.subVectors(k.aimAt, k.muzzle).normalize();
    // the gun's frame: bore, its level right, and up
    const rx = -b.z, rz = b.x, rl = Math.hypot(rx, rz) || 1, r = _v.set(rx / rl, 0, rz / rl);
    const yaw = Math.atan2(d.dot(r), d.dot(b)), upx = r.y * b.z - r.z * b.y, upy = r.z * b.x - r.x * b.z, upz = r.x * b.y - r.y * b.x;
    const pitch = Math.atan2(d.x * upx + d.y * upy + d.z * upz, d.dot(b));
    return { yaw, pitch, angle: Math.acos(Math.max(-1, Math.min(1, b.dot(d)))) };
  }
  // An action (ACT numbers, each -1..1) applied to one step's muscles (rd.drive): each joint's target moved by up
  // to offMax in the body's frame, and each muscle group eased off to as little as 0.4 of the hand-tuned pull (an
  // action of 0 or more: the hand-tuned pull itself). All zeros is exactly the hand-tuned controller.
  function apply(rig: Rig, rd: Ragdoll, D: any, a: Float32Array) {
    const yaw = rig.root.rotation.y, c = Math.cos(yaw), sn = Math.sin(yaw), m = offMax(rig.pol ? rig.pol.str : 1) * rig.scale;
    for (let i = 0; i < N; i++) {
      const x = clip(a[i * 3]) * m, y = clip(a[i * 3 + 1]) * m, z = clip(a[i * 3 + 2]) * m;
      D.T[i].x += x * c + z * sn; D.T[i].y += y; D.T[i].z += -x * sn + z * c;
    }
    const kpI = D.kpI ? D.kpI.slice() : new Array(N).fill(1);
    for (let i = 0; i < N; i++) kpI[i] *= Math.min(1, 1 + 0.6 * clip(a[N * 3 + GROUP[i]]));
    D.kpI = kpI;
  }

  // ---------------------------------------------------------------- the network
  // { obs: { mean, std } (Float32Array OBS each), layers: [{ W (out x in, row-major), b, act: 'tanh' | null }] }
  let net: any = null, on = false, want = false;
  try { want = typeof location !== 'undefined' && new URLSearchParams(location.search).has('bodypolicy'); } catch (e) { /* ignore */ }
  const f32 = (b64: string) => { const s = atob(b64), u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return new Float32Array(u.buffer); };
  function fromJSON(j: any): any {
    if (j.tfm) return tfmFromJSON(j);
    const layers = j.layers.map((l: any) => ({ W: f32(l.W), b: f32(l.b), n: l.out, m: l.in, act: l.act || null }));
    return { mean: f32(j.obs.mean), std: f32(j.obs.std), clip: j.obs.clip || 10, layers, h: layers.map((l: any) => new Float32Array(l.n)), x: new Float32Array(layers[0].m), meta: j.meta || {} };
  }
  // A causal Transformer over the last decisions (gym/bodygym/tfm.py): the history's snapshots and the present are tokens
  // (the present last), pre-norm blocks of attention and a GELU feed-forward; only the present's output is wanted, so the
  // last block works out its queries and everything after only for it.
  function tfmFromJSON(j: any) {
    const t = j.tfm, lin = (o: any) => ({ W: f32(o.W), b: f32(o.b) }), ln = (o: any) => ({ w: f32(o.w), b: f32(o.b) });
    const d = t.d, T = t.hist + 1, nt: any = {
      tfm: true, mean: f32(j.obs.mean), std: f32(j.obs.std), clip: j.obs.clip || 10, meta: j.meta || {}, d, T, heads: t.heads, ff: t.ff, head: t.head, snap: t.snap, hist: t.hist, act: t.act,
      emb_c: lin(t.emb_c), emb_h: lin(t.emb_h), pos: f32(t.pos), lnf: ln(t.lnf), out: lin(t.out),
      blocks: t.blocks.map((b: any) => ({ ln1: ln(b.ln1), qkv: lin(b.qkv), proj: lin(b.proj), ln2: ln(b.ln2), f1: lin(b.f1), f2: lin(b.f2) })),
    };
    nt.x = new Float32Array(nt.mean.length); nt.t = new Float32Array(T * d); nt.y = new Float32Array(T * d); nt.qkv = new Float32Array(T * 3 * d);
    nt.att = new Float32Array(T * d); nt.sc = new Float32Array(T); nt.hf = new Float32Array(t.ff); nt.z = new Float32Array(d);
    return nt;
  }
  function layerNorm(x: Float32Array, xo: number, p: any, out: Float32Array, oo: number, d: number) {
    let m = 0; for (let i = 0; i < d; i++) m += x[xo + i]; m /= d;
    let v = 0; for (let i = 0; i < d; i++) { const e = x[xo + i] - m; v += e * e; } v /= d;
    const s = 1 / Math.sqrt(v + 1e-5);
    for (let i = 0; i < d; i++) out[oo + i] = (x[xo + i] - m) * s * p.w[i] + p.b[i];
  }
  // out[oo + r] = b[r] + W[r] . x[xo..xo + m] for the rows r0 up to r1
  function rows(p: any, m: number, r0: number, r1: number, x: Float32Array, xo: number, out: Float32Array, oo: number) {
    const W = p.W, b = p.b;
    for (let r = r0; r < r1; r++) { let acc = b[r]; const row = r * m; for (let q = 0; q < m; q++) acc += W[row + q] * x[xo + q]; out[oo + r] = acc; }
  }
  const gelu = (v: number) => 0.5 * v * (1 + Math.tanh(0.7978845608028654 * (v + 0.044715 * v * v * v)));
  function forwardTfm(nt: any, out?: Float32Array | null) {
    const { d, T, heads, ff, head, snap, hist, x, t, y, qkv, att, sc, hf, z } = nt, dh = d / heads, isq = 1 / Math.sqrt(dh);
    for (let i = 0; i < hist; i++) { rows(nt.emb_h, snap, 0, d, x, head + i * snap, t, i * d); }
    rows(nt.emb_c, head, 0, d, x, 0, t, hist * d);
    for (let i = 0; i < T * d; i++) t[i] += nt.pos[i];
    for (let li = 0; li < nt.blocks.length; li++) {
      const B = nt.blocks[li], lastBlock = li === nt.blocks.length - 1, q0 = lastBlock ? T - 1 : 0;
      for (let i = 0; i < T; i++) {
        layerNorm(t, i * d, B.ln1, y, i * d, d);
        rows(B.qkv, d, i >= q0 ? 0 : d, 3 * d, y, i * d, qkv, i * 3 * d); // (a token that asks nothing needs only its keys and values)
      }
      for (let qi = q0; qi < T; qi++) {
        for (let h = 0; h < heads; h++) {
          let mx = -Infinity;
          for (let k = 0; k <= qi; k++) {
            let s = 0; const qo = qi * 3 * d + h * dh, ko = k * 3 * d + d + h * dh;
            for (let e = 0; e < dh; e++) s += qkv[qo + e] * qkv[ko + e];
            s *= isq; sc[k] = s; if (s > mx) mx = s;
          }
          let sum = 0; for (let k = 0; k <= qi; k++) { sc[k] = Math.exp(sc[k] - mx); sum += sc[k]; }
          for (let e = 0; e < dh; e++) {
            let a = 0; for (let k = 0; k <= qi; k++) a += sc[k] * qkv[k * 3 * d + 2 * d + h * dh + e];
            att[qi * d + h * dh + e] = a / sum;
          }
        }
        rows(B.proj, d, 0, d, att, qi * d, z, 0);
        for (let i = 0; i < d; i++) t[qi * d + i] += z[i];
        layerNorm(t, qi * d, B.ln2, y, qi * d, d);
        rows(B.f1, d, 0, ff, y, qi * d, hf, 0);
        for (let i = 0; i < ff; i++) hf[i] = gelu(hf[i]);
        rows(B.f2, ff, 0, d, hf, 0, z, 0);
        for (let i = 0; i < d; i++) t[qi * d + i] += z[i];
      }
    }
    layerNorm(t, hist * d, nt.lnf, y, 0, d);
    const a = out || new Float32Array(nt.act);
    for (let r = 0; r < nt.act; r++) { let acc = nt.out.b[r]; const row = r * d; for (let q = 0; q < d; q++) acc += nt.out.W[row + q] * y[q]; a[r] = clip(acc); }
    return a;
  }
  // the network's action for an observation (the mean of the trained policy: no exploration noise)
  function forward(nt: any, obs: Float32Array, out?: Float32Array | null) {
    let x = nt.x;
    for (let i = 0; i < nt.mean.length; i++) { const v = (obs[i] - nt.mean[i]) / nt.std[i]; x[i] = v < -nt.clip ? -nt.clip : v > nt.clip ? nt.clip : v; }
    if (nt.tfm) return forwardTfm(nt, out);
    for (let li = 0; li < nt.layers.length; li++) {
      const l = nt.layers[li], h = nt.h[li], W = l.W;
      for (let r = 0; r < l.n; r++) {
        let acc = l.b[r];
        const row = r * l.m;
        for (let q = 0; q < l.m; q++) acc += W[row + q] * x[q];
        h[r] = l.act === 'tanh' ? Math.tanh(acc) : acc;
      }
      x = h;
    }
    const n = nt.layers[nt.layers.length - 1].n, a = out || new Float32Array(n); // (any network: this body's or the MuJoCo body's)
    for (let i = 0; i < n; i++) a[i] = clip(x[i]);
    return a;
  }
  const obsBuf = new Float32Array(OBS);
  // rig.ctl for a body on the learned controller: a new action every other step, from the frame before
  function control(rig: Rig, rd: Ragdoll, D: any) {
    if (!net || !rig.pol) return;
    if (!rig.act || rd.n! % 2 === 0) rig.act = forward(net, observe(rig, obsBuf), rig.act && rig.act.length === ACT ? rig.act : null);
    apply(rig, rd, D, rig.act);
  }
  // put a suspect's body on the learned controller (or back): weapon and gear as data ({ recoil },
  // { vest, helmet, gun } kg)
  function attach(rig: Rig, wpn: any, load: any) {
    if (!on || !net) { detach(rig); return false; }
    rig.ctl = control; rig.physAim = true; rig.wpn = wpn; rig.load = load;
    return true;
  }
  function detach(rig: Rig) { if (rig.ctl === control) { rig.ctl = null; rig.physAim = false; rig.load = null; rig.act = null; } }
  function load(url = 'assets/bodypolicy.json'): Promise<boolean> {
    return fetch(url).then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status))))).then((j) => { net = fromJSON(j); on = true; console.log('[bodypolicy] loaded', net.meta); return true; })
      .catch((e: any) => { console.warn('[bodypolicy] not loaded, using the hand-tuned muscles:', e.message); on = false; return false; });
  }
  if (want && typeof fetch !== 'undefined') load();
  return {
    N, ACT, OBS, GROUP, offMax, observe, aimError, apply, forward, fromJSON, control, attach, detach, load,
    get on() { return on && !!net; },
    enable(url?: string) { return load(url); }, disable() { on = false; },
    setNet(j: any) { net = fromJSON(j); on = true; },
  };
})();

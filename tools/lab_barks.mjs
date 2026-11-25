// A combat-lab fight's soundtrack, heard as one of its fighters hears it: what everyone says (js/barks.ts, in the synthesized voice,
// js/voice.ts) and their shots, each where it was said or fired from (louder near, duller and quieter far, panned by where it is
// against the way the listener faces), the listener's own voice close and centred, their side's radio calls in their earpiece
// (Voice.radio). And the subtitles: who said what, when. tools/lab_film.mjs makes these for its film; on its own:
//   node tools/lab_barks.mjs <recording.json> [--follow <id>|sec|pir] [--out dir]     (a recording from tools/combat_lab.mjs --out, or
//                                                                                       the lab's Shift+F7): <out>/barks.wav, barks.srt
// Run tsc first (it reads dist/js/voice.js and barks.js).
import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
import { Voice } from '../dist/js/voice.js';
import { Barks } from '../dist/js/barks.js';
const SR = 48000;

// the listener: an id, or the first of a side's ('sec': anyone not a pirate)
export function pickFollow(rec, want = 'sec') {
  const ids = Object.keys(rec.ents);
  if (/^\d+$/.test(String(want))) return +want;
  const m = ids.find((id) => (want === 'pir') === (rec.ents[id].wear === 'pirate'));
  return m != null ? +m : +ids[0];
}
// where someone was at t (between the recording's frames), and which way they faced
function tracker(rec) {
  const C = rec.cols, iId = C.indexOf('id'), iX = C.indexOf('x'), iZ = C.indexOf('z'), iY = C.indexOf('y'), iYaw = C.indexOf('yaw'), F = rec.frames;
  const at = (t) => { let lo = 0, hi = F.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (F[m][0] <= t) lo = m; else hi = m - 1; } return lo; };
  const last = new Map();
  return (id, t) => {
    const i = at(t), a = F[i], b = F[Math.min(F.length - 1, i + 1)], ra = a[1].find((r) => r[iId] === id), rb = b[1].find((r) => r[iId] === id);
    if (!ra) return last.get(id) || null;
    const u = rb && b[0] > a[0] ? Math.max(0, Math.min(1, (t - a[0]) / (b[0] - a[0]))) : 0, r2 = rb || ra;
    const p = { x: ra[iX] + (r2[iX] - ra[iX]) * u, z: ra[iZ] + (r2[iZ] - ra[iZ]) * u, y: ra[iY], yaw: ra[iYaw] };
    last.set(id, p); return p;
  };
}
// a shot, as heard: a crack of noise and a low thump (a stand-in: the game's own gunshots are js/gunshot-synth.ts's)
function shotSound(seed) {
  let a = seed | 0 || 1; const rnd = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const n = Math.round(0.18 * SR), x = new Float32Array(n); let lp = 0;
  for (let i = 0; i < n; i++) { const t = i / SR, nz = rnd() * 2 - 1; lp += (nz - lp) * 0.35; x[i] = (nz * 0.6 + lp * 0.8) * Math.exp(-t / 0.025) + Math.sin(2 * Math.PI * 70 * t) * Math.exp(-t / 0.05) * 0.7; }
  return x;
}
// the mix: [left, right], seconds of video long; t2v(sim seconds) -> video seconds
export function soundtrack(rec, o = {}) {
  // follow: an id, or who from when ([[fight time, id], ...]: the camera handing over when they go down)
  const tl = Array.isArray(o.follow) ? o.follow : [[-1, o.follow != null ? o.follow : pickFollow(rec)]], follow = tl[0][1];
  const fol = (t) => { let id = tl[0][1]; for (const [t0, i] of tl) if (t >= t0) id = i; return id; };
  const t2v = o.t2v || ((t) => t), barks = Barks.fromRec(rec, o.seed || 1);
  const end = o.dur || t2v(rec.sum.t + 4), N = Math.ceil(end * SR) + SR, L = new Float32Array(N), R = new Float32Array(N), pos = tracker(rec);
  const me = rec.ents[follow], myFac = Barks.facOf(me ? me.wear : 'civil');
  const place = (x, at, src, t, gain, own) => {
    const l = pos(fol(t), t); let g = gain, pan = 0, cut = 1;
    if (!own && l && src) {
      const dx = src.x - l.x, dz = src.z - l.z, d = Math.hypot(dx, dz) + 0.3, rx = Math.cos(l.yaw), rz = -Math.sin(l.yaw), fx = -Math.sin(l.yaw), fz = -Math.cos(l.yaw);
      const side = (dx * rx + dz * rz) / d, front = (dx * fx + dz * fz) / d;
      g *= 1 / (1 + d * 0.09); pan = side * 0.85; cut = Math.max(0.12, 1 / (1 + d * 0.05)) * (front < -0.2 ? 0.7 : 1); // (behind you: a little duller)
    }
    const gl = g * Math.cos((pan + 1) * Math.PI / 4), gr = g * Math.sin((pan + 1) * Math.PI / 4), k = Math.min(1, cut * 1.2);
    let y = 0; const s0 = Math.round(at * SR);
    for (let i = 0; i < x.length && s0 + i < N; i++) { if (s0 + i < 0) continue; y += (x[i] - y) * k; L[s0 + i] += y * gl; R[s0 + i] += y * gr; }
  };
  // the shots
  let k = 0;
  for (const [t, kind, d] of rec.events) {
    if (kind !== 'fire' || !d) continue;
    const src = d.f ? { x: d.f[0], z: d.f[2] } : pos(d.e, t); place(shotSound(++k), t2v(t), src, t, 0.32, d.e === fol(t));
  }
  // what they say
  const cache = new Map(), subs = [];
  const say = (b, radio) => { const v = b.vox || Barks.voiceOf(b.e, b.fac, b.loud), key = b.kind + '|' + b.ph + '|' + b.e + '|' + b.loud + '|' + radio; if (!cache.has(key)) { const r = Voice.render(b.ph, v); cache.set(key, radio ? Voice.radio(r.samples, r.sr, { seed: b.e }) : r.samples); } return cache.get(key); };
  for (const b of barks) {
    const own = b.e === fol(b.t), src = pos(b.e, b.t), l = pos(fol(b.t), b.t), d = src && l ? Math.hypot(src.x - l.x, src.z - l.z) : 0, at = t2v(b.t);
    const ally = rec.ents[b.e] && me && rec.ents[b.e].side === me.side;
    const shout = (b.loud ? 1 : 0.7) * (b.vox && b.vox.loud != null ? b.vox.loud : 1); // (the terse ones said, not shouted; a moan's quiet)
    if (b.radio && ally && !own && myFac === 'sec') { place(say(b, true), at, null, b.t, 0.42, true); if (d < 20) place(say(b, false), at + 0.03, src, b.t, 0.8 * shout, false); }
    else place(say(b, false), at, src, b.t, (own ? 0.85 : 0.95) * shout, own);
    const en = rec.ents[b.e], who = `${en ? en.doc.replace(/\s*\d+$/, '') : '?'} ${b.e}${own ? ' (followed)' : ''}`;
    subs.push({ a: at, b: at + 0.3 + b.ph.split(/\s+/).length * 0.06, text: `${who}${b.radio && ally && !own && myFac === 'sec' ? ' (radio)' : ''}: ${b.text}`, fac: b.fac });
  }
  // a limiter's worth: the loudest moment to 0.95
  let pk = 0; for (let i = 0; i < N; i++) pk = Math.max(pk, Math.abs(L[i]), Math.abs(R[i]));
  const kk = pk > 0 ? 0.95 / pk : 1; for (let i = 0; i < N; i++) { L[i] *= kk; R[i] *= kk; }
  return { L, R, barks, subs, follow };
}
export function wavStereo(file, L, R) {
  const n = L.length, b = Buffer.alloc(44 + n * 4), s = (o, t) => b.write(t, o, 'ascii');
  s(0, 'RIFF'); b.writeUInt32LE(36 + n * 4, 4); s(8, 'WAVEfmt '); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22);
  b.writeUInt32LE(SR, 24); b.writeUInt32LE(SR * 4, 28); b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34); s(36, 'data'); b.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) { b.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(L[i] * 32767))), 44 + i * 4); b.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(R[i] * 32767))), 46 + i * 4); }
  fs.writeFileSync(file, b);
}
export function srt(file, subs) {
  // (overlapping lines stacked: each its own cue; the player shows them together)
  const ts = (v) => { const ms = Math.max(0, Math.round(v * 1000)), h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60; return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`; };
  fs.writeFileSync(file, subs.map((q, i) => `${i + 1}\n${ts(q.a)} --> ${ts(Math.max(q.b, q.a + 1.2))}\n${q.text}\n`).join('\n'));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2), arg = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);
  const j = JSON.parse(fs.readFileSync(argv[0], 'utf8')), rec = j.runs ? j.runs[j.runs.length - 1] : j, out = arg('--out', 'scratch/barks');
  fs.mkdirSync(out, { recursive: true });
  const r = soundtrack(rec, { follow: pickFollow(rec, arg('--follow', 'sec')) });
  wavStereo(path.join(out, 'barks.wav'), r.L, r.R); srt(path.join(out, 'barks.srt'), r.subs);
  console.log(`following ${r.follow} (${rec.ents[r.follow].doc}): ${r.barks.length} barks; ${path.join(out, 'barks.wav')}`);
  for (const s of r.subs) console.log(s.a.toFixed(1).padStart(6), s.text);
}

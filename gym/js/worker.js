'use strict';
// A gym worker: E bodies (gym/js/env.js: the particle body; or gym/js/mjenv.js, the MuJoCo body, with cfg.body 'mj'),
// stepped together, talking to Python (gym/bodygym/vec.py) over stdin and stdout in binary. Every message is
// [u32 kind][u32 bytes][payload], little-endian:
//   kind 1 config  payload: JSON { cfg (the env's DEFAULT_CFG overrides), seed }     reply: [u32 E][u32 OBS][u32 ACT]
//   kind 2 reset   payload: none                                                     reply: obs  (E x OBS float32)
//   kind 3 step    payload: actions (E x ACT float32)                                reply: obs, then per body
//                  [reward, terminated, truncated, done-episode stats x STATS] (float32); a finished body starts
//                  its next episode at once and the obs is its first
//   kind 9 quit
// (stdout carries nothing else: log to stderr)
const { Env } = require('./env.js');
// cfg.body 'mj': the MuJoCo body (the WebAssembly build, the real rig) instead of the particle body
let MjEnv = null;
const sizes = () => (MjEnv ? G.MjPolicy.sizes() : { OBS: G.BodyPolicy.OBS, ACT: G.BodyPolicy.ACT });
const STATS = ['tier', 'str0', 'ret', 'len', 'err', 'on', 'rec', 'shots', 'fell', 'impact', 'effort', 'kg', 'lag', 'shot_err', 'hit', 'throw'];
const E = Math.max(1, parseInt(process.argv[2] || '16', 10));
let envs = [], seed = 1, epSeed = 0;

const out = (buf) => { const h = Buffer.alloc(4); h.writeUInt32LE(buf.length, 0); process.stdout.write(Buffer.concat([h, buf])); };
const f32buf = (a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength);
async function configure(j) {
  seed = j.seed || 1;
  await require('./load.js').guns(); // (the guns' grips and muzzles, the game's)
  if (j.cfg && j.cfg.body === 'mj' && !MjEnv) { const m = require('./mjenv.js'); await m.loadMujoco(); MjEnv = m.MjEnv; envs = []; }
  const Kind = MjEnv || Env;
  if (envs.length !== E) envs = Array.from({ length: E }, (_, i) => new Kind(seed * 1000 + i));
  for (const e of envs) Object.assign(e.cfg, j.cfg || {});
  const z = sizes(), r = Buffer.alloc(12); r.writeUInt32LE(E, 0); r.writeUInt32LE(z.OBS, 4); r.writeUInt32LE(z.ACT, 8); out(r);
}
const nextSeed = () => (seed * 7919 + 104729 * ++epSeed) >>> 0;
function reset() {
  const { OBS } = sizes(), o = new Float32Array(E * OBS);
  envs.forEach((e, i) => o.set(e.reset(nextSeed()), i * OBS));
  out(f32buf(o));
}
function step(acts) {
  const { OBS, ACT } = sizes(), o = new Float32Array(E * OBS), x = new Float32Array(E * (3 + STATS.length));
  const a = new Float32Array(ACT);
  envs.forEach((e, i) => {
    for (let k = 0; k < ACT; k++) a[k] = acts[i * ACT + k];
    const s = e.step(a), j = i * (3 + STATS.length);
    x[j] = s.r; x[j + 1] = s.term ? 1 : 0; x[j + 2] = s.trunc ? 1 : 0;
    if (s.term || s.trunc) {
      const m = e.summary();
      STATS.forEach((k, q) => { x[j + 3 + q] = m[k]; });
      e.reset(nextSeed());
    } else for (let q = 0; q < STATS.length; q++) x[j + 3 + q] = NaN;
    o.set(e.obs, i * OBS);
  });
  out(Buffer.concat([f32buf(o), f32buf(x)]));
}

// ---- reading messages off stdin, one at a time and in order (configuring may load MuJoCo first)
let pending = Buffer.alloc(0), busy = Promise.resolve();
process.stdin.on('data', (chunk) => {
  pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
  while (pending.length >= 8) {
    const kind = pending.readUInt32LE(0), n = pending.readUInt32LE(4);
    if (pending.length < 8 + n) break;
    const body = Buffer.from(pending.subarray(8, 8 + n));
    pending = pending.subarray(8 + n);
    busy = busy.then(async () => {
      if (kind === 1) await configure(JSON.parse(body.toString('utf8')));
      else if (kind === 2) reset();
      else if (kind === 3) step(new Float32Array(body.buffer.slice(body.byteOffset, body.byteOffset + n)));
      else if (kind === 9) process.exit(0);
    }).catch((err) => { process.stderr.write(`[worker] ${err.stack}\n`); process.exit(1); });
  }
});
process.stdin.on('end', () => busy.then(() => process.exit(0)));
module.exports = { STATS };

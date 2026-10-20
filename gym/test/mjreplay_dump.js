'use strict';
// For gym/test/mjreplay.py: one episode on the real build (gym/js/mjenv.js: the game's rig and the WebAssembly MuJoCo),
// driven by a trained controller (its mjpolicy.json), recorded so the GPU gym can replay exactly the same thing: the
// starting state, the person (gear, limbs, gun), and per controller step the animation as a pose-clip frame (the layout
// of gym/js/clips.js), the action, and where the body went. No hits, shoves or boxes, so nothing random is left.
//   node gym/test/mjreplay_dump.js <mjpolicy.json> [seed] [steps] > replay.json
const fs = require('fs');
const { MjEnv, loadMujoco } = require('../js/mjenv.js');
const { ANIM } = require('../js/clips.js');
(async () => {
  await loadMujoco();
  const [wfile, seedS, stepsS] = process.argv.slice(2);
  const P = G.MjPolicy, BP = G.BodyPolicy, M = G.MjSuspect;
  const wj = JSON.parse(fs.readFileSync(wfile, 'utf8')), net = BP.fromJSON(wj);
  const env = new MjEnv(1);
  Object.assign(env.cfg, { hits: 0, shoves: 0, boxes: 0, tiers: [1, 0, 0, 0], limb_p: 0, gear_p: 1, legoff: (wj.meta && wj.meta.legOff) || 0.35 });
  let obs = env.reset(parseInt(seedS || '5', 10));
  env.cool = 1e9; // (no shots: their timing would depend on the aim, and the replay would drift)
  // (one weapon for the replay: the GPU gym's rifle class model is built from this rig's gun)
  const rig = env.rig, sim = rig.mjSim, d = sim.data;
  const frame = () => {
    const t = sim.target, f = [];
    for (const [j, i] of ANIM) { if (j.type === 'ball') { for (let c = 0; c < 4; c++) f.push(t[i * 4 + c]); } else f.push(t[i * 4]); }
    const h = sim.hipsAt, q = sim.hipsQ, k = rig.pol;
    f.push(h.x, h.y, h.z, q.w, q.x, q.y, q.z, rig.root.position.x, rig.root.position.z, rig.root.rotation.y);
    f.push(k.has ? k.aimAt.x : 0, k.has ? k.aimAt.y : 0, k.has ? k.aimAt.z : 0, k.has ? 1 : 0, rig.gunAimW || 0, rig.braceW || 0);
    f.push(rig.crouchW, rig.lean, Math.hypot(rig.vel.x, rig.vel.z), env.str, Math.sin(rig.phase), Math.cos(rig.phase), 0); // (pose: none)
    return f;
  };
  const out = { gun: sim.gun, wpn: env.w, load: rig.load, limbs: rig.limbs, scale: rig.scale, qpos0: Array.from(d.qpos), qvel0: Array.from(d.qvel), frames: [frame()], acts: [], pelvis: [], obs0: Array.from(obs) };
  const N = parseInt(stepsS || '150', 10);
  for (let s = 0; s < N; s++) {
    const a = BP.forward(net, obs);
    const r = env.step(a);
    obs = r.obs;
    out.acts.push(Array.from(a)); (out.obs = out.obs || []).push(Array.from(obs));
    out.frames.push(frame());
    out.pelvis.push([d.xpos[sim.id.pelvis * 3], d.xpos[sim.id.pelvis * 3 + 1], d.xpos[sim.id.pelvis * 3 + 2], d.xpos[sim.id.neck * 3 + 1]]);
    if (r.term) { out.ended = s; break; }
  }
  process.stdout.write(JSON.stringify(out));
})();

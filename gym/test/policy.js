'use strict';
// The game's side of the learned controller (js/bodypolicy.js attach / control), with a network that outputs all
// zeros: the body must move exactly as the hand-tuned one held physically with the same load (an all-zero action is
// the hand-tuned controller). And the network's forward pass must run on the observation the gym trains on.
const { context, guns } = require('../js/load.js');
const zeroNet = (G) => {
  const b64 = (n) => Buffer.from(new Float32Array(n).buffer).toString('base64');
  const one = Buffer.from(new Float32Array(G.BodyPolicy.OBS).fill(1).buffer).toString('base64');
  return { obs: { mean: b64(G.BodyPolicy.OBS), std: one, clip: 10 }, layers: [{ in: G.BodyPolicy.OBS, out: 8, W: b64(G.BodyPolicy.OBS * 8), b: b64(8), act: 'tanh' }, { in: 8, out: G.BodyPolicy.ACT, W: b64(8 * G.BodyPolicy.ACT), b: b64(G.BodyPolicy.ACT) }] };
};
function run(usePolicy) {
  const ctx = context({ seed: 3 }), G = ctx.G, T = ctx.THREE;
  const rig = G.Rig.create({ style: 'suspect', seed: 9, dressed: true }); rig.powered = true; rig.setGun('ak');
  const load = { vest: 11, helmet: 1.8, gun: 3.3 };
  if (usePolicy) { G.BodyPolicy.setNet(zeroNet(G)); if (!G.BodyPolicy.attach(rig, { recoil: 1.8 }, load)) throw new Error('not attached'); }
  else { rig.physAim = true; rig.load = load; rig.wpn = { recoil: 1.8 }; }
  const out = [];
  for (let f = 0; f < 240; f++) {
    if (f % 12 === 0 && f > 30) rig.recoil(6);
    rig.update(1 / 60, { pos: new T.Vector3(0, 0, -f * 0.004), yaw: 0.2, pitch: 0.05, alert: true, str: 0.5, aimAt: new T.Vector3(-2, 1.2, -9) });
    for (const p of rig.rd.P) out.push(p.x, p.y, p.z);
  }
  return out;
}
guns().then(() => {
const a = run(false), b = run(true);
let d = 0;
for (let i = 0; i < a.length; i++) d = Math.max(d, Math.abs(a[i] - b[i]));
console.log(`zero network vs hand-tuned (physical aim, loaded): max diff ${d.toExponential(2)}`, d < 1e-12 ? 'ok' : 'FAIL');
process.exit(d < 1e-12 ? 0 : 1);
});

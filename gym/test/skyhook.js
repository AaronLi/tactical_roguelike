'use strict';
// Does the body stand on its legs, or hang from its muscles? The muscles (js/body.js step, rd.drive) pull every joint
// toward where the animation puts it in the world, so they can hold the body up with nothing under it: the floor
// isn't needed. The check: the same pose, standing on the floor and lifted 0.5 m into the air. A body held up by its
// legs falls to the floor; one held by world-space targets hovers, feet in the air.
//   node gym/test/skyhook.js        (prints what it finds; exit 1 while the body can hover)
const { load, guns } = require('../js/load.js');
load();
guns().then(() => {
const T = THREE;
function run(str, lift) {
  const rig = G.Rig.create({ style: 'suspect', seed: 3, dressed: true }); rig.powered = true; rig.setGun('ak');
  const p = { pos: new T.Vector3(0, lift, 0), yaw: 0, pitch: 0, alert: true, str, aimAt: new T.Vector3(0, 1.2 + lift, -10) };
  let touching = 0;
  for (let i = 0; i < 240; i++) { rig.update(1 / 60, p); if (i >= 120 && G.Body.contacts(rig.rd)) touching++; }
  const P = rig.rd.P;
  return { pelvis: P[0].y, feet: Math.min(P[14].y - rig.rd.r[14], P[15].y - rig.rd.r[15]), touching: touching / 120 };
}
let hovers = false;
for (const s of [1, 0.6, 0.45, 0.35]) {
  const a = run(s, 0), b = run(s, 0.5);
  if (b.feet > 0.2) hovers = true;
  console.log(`strength ${s}: on the floor, pelvis ${a.pelvis.toFixed(2)} m, feet ${(a.feet * 100).toFixed(0)} cm up, touching ${(a.touching * 100).toFixed(0)}% of the time` +
    ` | lifted 0.5 m: pelvis ${b.pelvis.toFixed(2)} m, feet ${(b.feet * 100).toFixed(0)} cm up${b.feet > 0.2 ? '  <- hovering' : ''}`);
}
console.log(hovers ? 'the body is held up by its muscles\' world-space targets, not its legs' : 'the body stands on its legs');
process.exit(hovers ? 1 : 0);
});

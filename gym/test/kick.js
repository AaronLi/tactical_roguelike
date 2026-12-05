'use strict';
// One shot's muzzle rise and recovery (deg above the settled aim, over time), formula aim against physical aim
const { load, guns } = require('../js/load.js');
load();
guns().then(() => {
const T = THREE;
function run(str, phys, gun, deg) {
  const r = G.Rig.create({ style: 'suspect', seed: 5, dressed: true }); r.powered = true; r.setGun(gun); r.physAim = phys;
  const p = { pos: new T.Vector3(), yaw: 0, pitch: 0, alert: true, str, crouch: str < 0.4, aimAt: new T.Vector3(0, 1.2, -10) };
  for (let i = 0; i < 150; i++) r.update(1 / 60, p);
  const base = G.BodyPolicy.aimError(r.pol).pitch;
  r.recoil(deg);
  const out = [];
  let peak = 0, back = null;
  for (let i = 0; i < 60; i++) {
    r.update(1 / 60, p);
    const d = (base - G.BodyPolicy.aimError(r.pol).pitch) * 57.3;
    peak = Math.max(peak, d); if (back == null && i > 2 && d < 2.5) back = (i + 1) / 60;
    if (i % 6 === 5) out.push(d.toFixed(1));
  }
  return `peak ${peak.toFixed(1)} back<2.5deg ${back == null ? '>1s' : back.toFixed(2) + 's'}  [${out.join(' ')}]`;
}
for (const [str, gun, rec] of [[1, 'ak', 1.8], [0.6, 'ak', 1.8], [0.45, 'ak', 1.8], [0.35, 'usp', 2], [1, 'pump', 4]]) {
  const deg = rec * 3 * (str < 0.4 ? 1.6 : 1) * (1 + 0.6 * (1 - str));
  console.log(`str ${str} ${gun} kick ${deg.toFixed(1)}`);
  console.log('  formula ', run(str, false, gun, deg));
  console.log('  physical', run(str, true, gun, deg));
}
});

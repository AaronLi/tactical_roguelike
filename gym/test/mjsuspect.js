'use strict';
// The MuJoCo body (js/mjsuspect.js) on the real rig and its animation, with the hand-tuned motors only (no learned
// controller): how closely it holds the animated pose (the retargeting both ways), its aim, and what it does lifted,
// shoved, weak, or with a broken leg. Uses the same WebAssembly build as the browser.
//   node gym/test/mjsuspect.js
const { loadMujoco } = require('../js/load.js');
(async () => {
  await loadMujoco();
  const T = THREE, M = G.MjSuspect;
  function run(o = {}) {
    const rig = G.Rig.create({ style: 'suspect', seed: 3, dressed: true }); rig.powered = true; rig.setGun(o.gun || 'ak');
    rig.mj = true; rig.assist = o.assist || 0; rig.follow = o.follow == null ? 1 : o.follow; rig.limbs = o.limbs || null;
    rig.load = { vest: 0, helmet: 0, gun: G.Gunsmith.fromCode(o.gun || 'ak').weight };
    const str = o.str == null ? 1 : o.str, lift = o.lift || 0;
    const p = { pos: new T.Vector3(0, 0, 0), yaw: 0.4, pitch: 0.05, alert: true, str, crouch: !!o.crouch || str < 0.4, aimAt: new T.Vector3(-3, 1.2, -10) };
    let err = 0, n = 0, low = 9, dev = 0, dn = 0, ms = 0;
    for (let i = 0; i < 300; i++) {
      if (o.walk) p.pos.z -= 0.9 / 60;
      if (o.shove && i === 150 && rig.mjSim) M.hit(rig, rig.mjSim, new T.Vector3(1, 0, 0), o.shove);
      if (o.shots && i > 60 && i % 12 === 0) rig.recoil(5.4);
      // the animated pose (before the body poses the bones), to compare with
      const t0 = performance.now();
      rig.update(1 / 60, p);
      ms += performance.now() - t0;
      if (i === 0 && lift && rig.mjSim) { rig.mjSim.data.qpos[1] += lift; M.mj.mj_forward(rig.mjSim.model, rig.mjSim.data); }
      const sim = rig.mjSim, d = sim.data;
      low = Math.min(low, d.xpos[sim.id.neck * 3 + 1]);
      if (i > 120 && rig.pol && rig.pol.has) { err += G.BodyPolicy.aimError(rig.pol).angle * 57.3; n++; }
      // retargeting: each motor's angle against its target (the animation's)
      if (i > 120) for (let j = 0; j < M.JOINTS.length; j++) { const J = M.JOINTS[j]; if (/hand|foot/.test(J.bone)) continue; if (J.type === "ball") { const c = d.qpos, t = sim.target, dot = Math.abs(c[J.qa] * t[j * 4] + c[J.qa + 1] * t[j * 4 + 1] + c[J.qa + 2] * t[j * 4 + 2] + c[J.qa + 3] * t[j * 4 + 3]); dev += 2 * Math.acos(Math.min(1, dot)); } else dev += Math.abs(d.qpos[J.qa] - sim.target[j * 4]); dn++; }
    }
    const sim = rig.mjSim, d = sim.data;
    return `hips ${d.xpos[sim.id.pelvis * 3 + 1].toFixed(2)} m  neck ${d.xpos[sim.id.neck * 3 + 1].toFixed(2)} m (lowest ${low.toFixed(2)})  pose off by ${(dev / Math.max(1, dn) * 57.3).toFixed(1)}° (mean)  aim ${(err / Math.max(1, n)).toFixed(1)}°  ${(ms / 300).toFixed(2)} ms/frame`;
  }
  const rows = [
    ['standing, aiming (AK)', {}],
    ['standing, shooting (AK, 5.4° kicks)', { shots: true }],
    ['pistol', { gun: 'g19' }],
    ['lifted 0.5 m', { lift: 0.5 }],
    ['lifted 0.5 m, with the assist', { lift: 0.5, assist: 1 }],
    ['shoved (a hit)', { shove: 1 }],
    ['shoved hard (x4)', { shove: 4 }],
    ['walking 0.9 m/s', { walk: true }],
    ['walking 0.9 m/s, with the assist', { walk: true, assist: 1 }],
    ['crouched', { crouch: true }],
    ['crouched, with the assist', { crouch: true, assist: 1 }],
    ['strength 0.5', { str: 0.5 }],
    ['strength 0.35 (crouched, one-handed)', { str: 0.35 }],
    ['strength 0.2', { str: 0.2 }],
    ['broken left shin', { limbs: { shinL: 0.15 } }],
  ];
  for (const [name, o] of rows) console.log(name.padEnd(38), run(o));
})();

'use strict';
// For gym/test/mjparity.py: a MuJoCo suspect (the WebAssembly build) mid-action, its state dumped with the observation
// js/mjpolicy.js makes of it, so the GPU gym's observation can be checked against it.
// (unarmed: no gun, hands up then behind the back)
//   node gym/test/mjparity_dump.js [unarmed] > states.json
const { loadMujoco } = require('../js/load.js');
(async () => {
  await loadMujoco();
  const T = THREE, M = G.MjSuspect, P = G.MjPolicy, unarmed = process.argv[2] === 'unarmed';
  const out = { gun: null, states: [] };
  const rig = G.Rig.create({ style: 'suspect', seed: 5, dressed: true }); rig.powered = true; if (!unarmed) rig.setGun('ak'); rig.mj = true;
  rig.load = { vest: 8, helmet: 1.4, gun: unarmed ? 0 : 3.3 }; rig.wpn = { recoil: unarmed ? 0 : 1.8 }; rig.limbs = { shinL: 0.6, farmR: 0.8 }; rig.assist = 0.5;
  const rnd = G.U.rng(9);
  rig.ctl = () => Float32Array.from({ length: P.sizes().ACT }, () => (rnd() - 0.5) * 0.6);
  const p = unarmed ? { pos: new T.Vector3(), yaw: 0.6, pitch: 0, alert: false, str: 0.7, lean: 0, aimAt: null, pose: 'surrender' }
    : { pos: new T.Vector3(), yaw: 0.6, pitch: 0.05, alert: true, str: 0.7, lean: 0.3, aimAt: new T.Vector3(-4, 1.2, -9) };
  for (let f = 0; f < 120; f++) {
    p.pos.z -= 0.4 / 60; p.yaw += 0.003;
    if (f === 50 && !unarmed) rig.recoil(5);
    if (f === 60 && unarmed) p.pose = 'behind';
    rig.update(1 / 60, p);
    if (f % 20 !== 19) continue;
    const s = rig.mjSim, d = s.data;
    if (!out.gun) out.gun = s.gun;
    out.states.push({
      qpos: Array.from(d.qpos), qvel: Array.from(d.qvel), target: Array.from(s.target), act: Array.from(s.act || []),
      hips: [s.hipsAt.x, s.hipsAt.y, s.hipsAt.z, s.hipsQ.w, s.hipsQ.x, s.hipsQ.y, s.hipsQ.z], yaw: rig.root.rotation.y,
      aim: p.aimAt ? [p.aimAt.x, p.aimAt.y, p.aimAt.z] : [0, 0, 0], has: p.aimAt ? 1 : 0, str: rig.pol.str, shotT: rig.pol.shotT, gunAimW: rig.gunAimW, braceW: rig.braceW,
      cmd: [rig.crouchW, rig.lean, Math.hypot(rig.vel.x, rig.vel.z)], two: d.eq_active && d.eq_active.length ? d.eq_active[0] : 0, limbs: P.LIMBS.map((l) => (rig.limbs[l] == null ? 1 : rig.limbs[l])),
      kg: rig.load.gun, recoil: rig.wpn.recoil, vest: rig.load.vest, helmet: rig.load.helmet, assist: rig.assist,
      hist: (s.hist || []).map((h) => Array.from(h)), phase: [Math.sin(rig.phase), Math.cos(rig.phase)],
      obs: Array.from(P.observe(rig, s)),
      trail: (() => { const tr = s.trail, now = tr[tr.length - 1]; let th = null; for (const e of tr) if (now.t - e.t >= 1 / 30 - 1e-6) th = e; return { now: [now.x, now.z, now.y, now.h.x, now.h.y, now.h.z], then: [th.x, th.z, th.y, th.h.x, th.h.y, th.h.z] }; })(),
    });
  }
  process.stdout.write(JSON.stringify(out));
})();

'use strict';
// Pose clips for the GPU gym: the real rig's animation (js/rig.js, as the game runs it, with the MuJoCo body's extras:
// rig.mjAnimate) played through randomised episodes, recorded at the controller's 30 Hz as the MuJoCo body's joint
// targets (js/mjsuspect.js animated) and what goes with them. The animation doesn't depend on the body's state (it's
// the host's commands, posed), so the GPU can play these back instead of running Three.js. Episodes as gym/js/env.js
// draws them: every strength tier (some bleeding out across them), walking, crouching, leaning, a target that moves.
// Half are pose episodes, standing in place: one pose held throughout (standing, kneeling, peeking either way, peeking
// low), or a new one every 1 to 2.5 s (the transitions between them); some of those just stand and kneel in turn.
//   node gym/js/clips.js <class> <episodes> <seed> <out.bin>      (gym/bodygym/clips.py runs these in parallel)
// Per class (a weapon standing in for its kind) the gun's place in the hand is written alongside (<out>.json).
// A frame is FRAME floats: see LAYOUT.
const fs = require('fs');
const { load } = require('./load.js');
load();
const T = THREE, U = G.U, M = G.MjSuspect;
const CLASSES = { pistol: 'g19', smg: 'mp5', rifle: 'ak', lmg: 'pkm', shotgun: 'pump', unarmed: null };
// the rig's poses (js/rig.js update's p.pose), as a frame records them
const POSE_IDS = [null, 'surrender', 'behind', 'handsup', 'cower'];
// the joints the animation sets (not the wrists and ankles: those depend on the body), in order
const ANIM = M.JOINTS.map((j, i) => [j, i]).filter(([j]) => M.BONE_OF[j.bone]);
const LAYOUT = [['q', ANIM.reduce((a, [j]) => a + (j.type === 'ball' ? 4 : 1), 0)], ['hips', 7], ['root', 3], ['aim', 4], ['gunAimW', 1], ['braceW', 1], ['cmd', 3], ['str', 1], ['phase', 2], ['pose', 1]];
const FRAME = LAYOUT.reduce((a, [, n]) => a + n, 0);
const STEPS = 186, WARM = 30;
// [crouch, lean, pose]: standing, kneeling, peeking left and right, peeking low left and right; unarmed (civilians,
// suspects who've given up or put the gun away): standing, kneeling, hands up standing and kneeling, hands behind the
// back, cowering
const POSES = [[0, 0, null], [1, 0, null], [0, -1, null], [0, 1, null], [1, -1, null], [1, 1, null]];
const POSES_UNARMED = [[0, 0, null], [1, 0, null], [0, 0, 'surrender'], [0, 0, 'behind'], [1, 0, 'handsup'], [1, 0, 'cower']];

function episode(rng, wpn, out, off) {
  const R = rng, rf = (a, b) => a + (b - a) * R();
  const armed = !!wpn;
  const rig = G.Rig.create({ style: armed ? (R() < 0.2 ? 'armored' : 'suspect') : R() < 0.5 ? 'civ' : 'suspect', seed: Math.floor(R() * 1e6), dressed: true });
  if (armed) rig.setGun(wpn);
  // strength: a tier, some bleeding across them
  const tier = Math.floor(R() * 4), lo = [0.7, 0.4, 0.3, 0][tier], hi = [1, 0.7, 0.4, 0.3][tier];
  const bleed = R() < 0.3 ? rf(0.02, 0.1) : 0;
  let str = Math.min(1, rf(lo, hi) + bleed * 3);
  const pos = new T.Vector3(), tgt = new T.Vector3(), tvel = new T.Vector3();
  let yaw = rf(-Math.PI, Math.PI);
  const ty = yaw + rf(-0.3, 0.3), td = rf(3, 18);
  tgt.set(-Math.sin(ty) * td, 0, -Math.cos(ty) * td);
  const tmove = R() < 0.4, tcrouch = R() < 0.25;
  let walk = R() < 0.25 ? new T.Vector3(rf(-1, 1), 0, rf(-1, 1)).normalize().multiplyScalar(rf(0.3, armed ? 1.3 : 1.6)) : null;
  let crouch = R() < 0.3, leanT = R() < 0.25 ? (R() < 0.5 ? -1 : 1) * rf(0.5, 1) : 0, lean = 0, cmdT = rf(1, 3), alert = R() < 0.92;
  const poseEp = R() < 0.5, poseSeq = poseEp && R() < 0.5, drill = poseSeq && R() < 0.4; // (drill: standing and kneeling in turn)
  let pose = null;
  const setPose = () => {
    if (drill) { crouch = !crouch; leanT = 0; pose = null; return; }
    const P = armed ? POSES : POSES_UNARMED, [c, l, ps] = P[Math.floor(R() * P.length)]; crouch = !!c; leanT = l * rf(0.6, 1); pose = ps;
  };
  if (!armed) { leanT = 0; alert = false; } // (no gun to aim, no corner to peek round)
  if (poseEp) { walk = null; setPose(); }
  const t = new Float64Array(M.JOINTS.length * 4);
  const dt = 1 / 60;
  for (let f = 0; f < (WARM + STEPS) * 2; f++) {
    const live = f >= WARM * 2;
    if (live && bleed) str = Math.max(0, str - bleed * dt);
    if (tmove && live) { if (R() < dt * 0.7) tvel.set(rf(-1, 1), 0, rf(-1, 1)).multiplyScalar(rf(0, 3)); tgt.addScaledVector(tvel, dt); const d = Math.hypot(tgt.x - pos.x, tgt.z - pos.z); if (d < 2.5 || d > 25) tvel.negate(); }
    const tx = tgt.x - pos.x, tz = tgt.z - pos.z;
    yaw += U.angDiff(yaw, Math.atan2(-tx, -tz)) * Math.min(1, dt * 5);
    if (live && poseEp && (cmdT -= dt) <= 0) { cmdT = rf(1, 2.5); if (poseSeq) setPose(); }
    else if (live && !poseEp && (cmdT -= dt) <= 0) { cmdT = rf(1, 3); if (R() < 0.3) crouch = R() < 0.3; if (armed && R() < 0.3) leanT = R() < 0.25 ? (R() < 0.5 ? -1 : 1) * rf(0.5, 1) : 0; if (walk && R() < 0.4) walk.applyAxisAngle(new T.Vector3(0, 1, 0), rf(-2, 2)); if (armed && R() < 0.1) alert = !alert; }
    lean += (leanT - lean) * Math.min(1, dt * 8);
    if (walk && live && str >= 0.3) pos.addScaledVector(walk, dt * (str < 0.6 ? 0.4 + 0.6 * U.clamp(str / 0.6, 0, 1) : 1));
    const th = tcrouch ? 0.75 : 1.2, aimAt = alert ? new T.Vector3(tgt.x, th, tgt.z) : null;
    const pitch = Math.atan2(th - 1.4, Math.max(1, Math.hypot(tx, tz)));
    rig.update(dt, { pos: pos.clone(), yaw, pitch, crouch: crouch || str < 0.4, alert, lean: str < 0.4 ? 0 : lean, str: null, aimAt, pose });
    rig.mjAnimate(dt, str, aimAt);
    if (!live || f % 2 === 1) continue;
    // a frame: the animated targets, the hips' world pose, the host's root, the target, the weights, the commands
    M.animated(rig, t);
    let o = off + ((f >> 1) - WARM) * FRAME;
    for (const [j, i] of ANIM) { if (j.type === 'ball') { for (let c = 0; c < 4; c++) out[o++] = t[i * 4 + c]; } else out[o++] = t[i * 4]; }
    rig.root.updateMatrixWorld(true);
    const hp = rig.hips.getWorldPosition(new T.Vector3()), hq = rig.hips.getWorldQuaternion(new T.Quaternion());
    out[o++] = hp.x; out[o++] = hp.y; out[o++] = hp.z; out[o++] = hq.w; out[o++] = hq.x; out[o++] = hq.y; out[o++] = hq.z;
    out[o++] = pos.x; out[o++] = pos.z; out[o++] = yaw;
    out[o++] = aimAt ? aimAt.x : 0; out[o++] = aimAt ? aimAt.y : 0; out[o++] = aimAt ? aimAt.z : 0; out[o++] = aimAt ? 1 : 0;
    out[o++] = rig.gunAimW || 0; out[o++] = rig.braceW || 0;
    out[o++] = rig.crouchW; out[o++] = rig.lean; out[o++] = Math.hypot(rig.vel.x, rig.vel.z);
    out[o++] = str;
    out[o++] = Math.sin(rig.phase); out[o++] = Math.cos(rig.phase); // (where the walk is in its cycle)
    out[o++] = POSE_IDS.indexOf(pose);
  }
  return rig;
}

if (require.main === module) require('./load.js').guns().then(() => {
  const [cls, n, seed, file] = process.argv.slice(2);
  const wpn = CLASSES[cls], N = parseInt(n, 10), rng = U.rng(parseInt(seed, 10));
  const out = new Float32Array(N * STEPS * FRAME);
  let rig = null;
  for (let e = 0; e < N; e++) rig = episode(rng, wpn, out, e * STEPS * FRAME);
  fs.writeFileSync(file, Buffer.from(out.buffer));
  // the gun in the hand (from a standing, aiming rig with this weapon); none for the unarmed
  let meta = { gun: null, kg: 0, recoil: 0, rpm: 1, auto: false };
  if (wpn) {
    const r = G.Rig.create({ style: 'suspect', seed: 1, dressed: true }); r.setGun(wpn);
    for (let i = 0; i < 30; i++) { r.update(1 / 60, { pos: new T.Vector3(), yaw: 0, pitch: 0, alert: true, aimAt: new T.Vector3(0, 1.2, -10) }); r.mjAnimate(1 / 60, 1, new T.Vector3(0, 1.2, -10)); }
    const w = G.WEAPONS[wpn], d = G.Gunsmith.fromCode(wpn);
    meta = { gun: M.gunInHand(r), kg: d.weight, recoil: w.recoil, rpm: w.rpm, auto: w.rpm >= 500 && !/PST|SG|SNP|DMR/.test(w.cls) };
  }
  fs.writeFileSync(file.replace(/\.bin$/, '.json'), JSON.stringify({ cls, wpn, episodes: N, steps: STEPS, frame: FRAME, layout: LAYOUT, ...meta, joints: ANIM.map(([j]) => j.name) }));
  void rig;
});
module.exports = { CLASSES, LAYOUT, FRAME, STEPS, ANIM, POSE_IDS };

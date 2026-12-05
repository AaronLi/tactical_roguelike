'use strict';
// The learned controller for the MuJoCo body (js/mjsuspect.ts; trained in gym/: see gym/README.md). Every 1/30 s it
// looks at the body and moves each joint's target off the animated pose (a ball joint's by a turn of up to OFF
// radians, a hinge's by up to OFF), and stiffens or relaxes four muscle groups (0.5x to 2x the spring). It can't make a
// body stronger: every joint's torque stays within what strength and limb damage leave it.
//
// observe() is the spec the GPU gym (gym/bodygym/mjgpu.py) implements in torch; gym/test/mjparity.py checks that the
// two agree. Everything is in the body's yaw frame (the host's facing: x right, y up, z back) or a body's own frame:
//   pelvis height; which way is up in the pelvis's frame; the pelvis's velocity (yaw frame) and spin (its frame)
//   every joint: a ball's quaternion (w >= 0), a hinge's angle; every joint's speed
//   how far each joint is from its target (a ball: the turn still to go, as a rotation vector; a hinge: the angle)
//   where the animation has the hips, from the pelvis (yaw frame), and the turn from the pelvis to it (pelvis frame)
//   hands, feet and head from the pelvis (yaw frame); which feet are down
//   the gun: bore and the way to the target (yaw frame), distance, aim error (yaw, pitch), time since the last shot
//   strength, the ten limbs' health, the gun (kg, recoil, pistol), armour (vest, helmet), the helper, two hands on the
//   gun, aim weight, brace weight; the animation's crouch, lean and speed; its own last action; and where the host is
//   taking them: their velocity and turning rate, and the animated hips' velocity, over the last 1/30 s; where the
//   animated walk is in its cycle (sine, cosine); and the last three decisions' snapshots (joint angles, which way is
//   up for the pelvis, its spin, the action), oldest first (at the start: the present, three times)
import { BodyPolicy } from './bodypolicy.js';
import { MjSuspect } from './mjsuspect.js';

export const MjPolicy = (() => {
  const T = THREE;
  const M = () => MjSuspect;
  let HIST = 3; // decisions remembered (a controller's weights may say more: meta.hist)
  const histOf = (j: any) => (j && j.meta && j.meta.hist) || 3;
  const LIMBS = ['thighL', 'shinL', 'thighR', 'shinR', 'uarmL', 'farmL', 'uarmR', 'farmR', 'trunk', 'neck'];
  const _q = new T.Quaternion(), _q2 = new T.Quaternion(), _qc = new T.Quaternion(), _qt = new T.Quaternion(), _v = new T.Vector3();
  const quatAt = (a: ArrayLike<number>, i: number, out: THREE.Quaternion) => out.set(a[i * 4 + 1], a[i * 4 + 2], a[i * 4 + 3], a[i * 4]);
  function sizes() {
    const J = M().JOINTS, nb = J.filter((j: any) => j.type === 'ball').length, nh = J.length - nb, nv = M().NA;
    return { nb, nh, nv, OBS: 1 + 3 + 3 + 3 + (nb * 4 + nh) + nv + nv + 6 + 15 + 2 + 10 + 20 + 3 + (nv + 4) + 6 + 2 + HIST * (nb * 4 + nh + 3 + 3 + nv + 4), SNAP: nb * 4 + nh + 3 + 3 + nv + 4, ACT: nv + 4 };
  }
  // the turn from quaternion a to b (both THREE), as a rotation vector in a's frame, into out
  function turn(a: THREE.Quaternion, b: THREE.Quaternion, out: THREE.Vector3) {
    const e = _q2.copy(a).invert().multiply(b);
    if (e.w < 0) { e.x = -e.x; e.y = -e.y; e.z = -e.z; e.w = -e.w; }
    const sn = Math.hypot(e.x, e.y, e.z), k = sn > 1e-9 ? 2 * Math.atan2(sn, e.w) / sn : 2;
    return out.set(e.x * k, e.y * k, e.z * k);
  }
  function observe(rig: Rig, sim: any, out?: Float32Array) {
    const { OBS, ACT } = sizes(), o = out || new Float32Array(OBS), d = sim.data, J = M().JOINTS, id = sim.id;
    if (o.length < OBS) throw new Error('observe: buffer too small');
    const yaw = rig.root.rotation.y, c = Math.cos(yaw), s = Math.sin(yaw);
    let k = 0;
    // world -> yaw frame (the inverse of turning by yaw about y)
    const yawv = (x: number, y: number, z: number) => { o[k++] = x * c - z * s; o[k++] = y; o[k++] = x * s + z * c; };
    const P = id.pelvis, px = d.xpos[P * 3], py = d.xpos[P * 3 + 1], pz = d.xpos[P * 3 + 2];
    const pq = quatAt(d.xquat, P, new T.Quaternion());
    o[k++] = py;
    _v.set(0, 1, 0).applyQuaternion(_q.copy(pq).invert()); o[k++] = _v.x; o[k++] = _v.y; o[k++] = _v.z;
    yawv(d.qvel[0], d.qvel[1], d.qvel[2]);
    o[k++] = d.qvel[3]; o[k++] = d.qvel[4]; o[k++] = d.qvel[5];
    for (const j of J) {
      if (j.type === 'ball') { const sg = d.qpos[j.qa] < 0 ? -1 : 1; for (let i = 0; i < 4; i++) o[k++] = d.qpos[j.qa + i] * sg; }
      else o[k++] = d.qpos[j.qa];
    }
    for (const j of J) for (let i = 0; i < j.nv; i++) o[k++] = d.qvel[j.da + i];
    J.forEach((j: any, i: number) => {
      const t = sim.target;
      if (j.type === 'ball') {
        turn(_qc.set(d.qpos[j.qa + 1], d.qpos[j.qa + 2], d.qpos[j.qa + 3], d.qpos[j.qa]), _qt.set(t[i * 4 + 1], t[i * 4 + 2], t[i * 4 + 3], t[i * 4]), _v);
        o[k++] = _v.x; o[k++] = _v.y; o[k++] = _v.z;
      } else o[k++] = t[i * 4] - d.qpos[j.qa];
    });
    // the animation's hips
    const ha = sim.hipsAt, hq = sim.hipsQ;
    yawv(ha.x - px, ha.y - py, ha.z - pz);
    turn(pq, hq, _v); o[k++] = _v.x; o[k++] = _v.y; o[k++] = _v.z;
    for (const b of ['handL', 'handR', 'footL', 'footR', 'neck']) { const i = id[b]; yawv(d.xpos[i * 3] - px, d.xpos[i * 3 + 1] - py, d.xpos[i * 3 + 2] - pz); }
    o[k++] = d.xpos[id.footL * 3 + 1] < 0.08 ? 1 : 0; o[k++] = d.xpos[id.footR * 3 + 1] < 0.08 ? 1 : 0;
    // the gun
    const pol = rig.pol;
    if (pol && pol.gun && pol.has) {
      yawv(pol.bore.x, pol.bore.y, pol.bore.z);
      _v.subVectors(pol.aimAt, pol.muzzle); const dist = _v.length() || 1; _v.multiplyScalar(1 / dist);
      yawv(_v.x, _v.y, _v.z);
      o[k++] = Math.min(dist, 30) / 10;
      const e = BodyPolicy.aimError(pol); o[k++] = e.yaw; o[k++] = e.pitch;
      o[k++] = Math.min(pol.shotT, 2);
    } else { for (let i = 0; i < 10; i++) o[k++] = 0; }
    // the person
    const L = rig.limbs || {}, ld = rig.load || {}, w = rig.wpn || {};
    o[k++] = pol ? pol.str : 1;
    for (const l of LIMBS) o[k++] = L[l] == null ? 1 : L[l];
    o[k++] = (ld.gun || 0) / 8; o[k++] = (w.recoil || 0) / 5; o[k++] = sim.gun && sim.gun.pistol ? 1 : 0;
    o[k++] = (ld.vest || 0) / 16; o[k++] = (ld.helmet || 0) / 3;
    o[k++] = rig.assist || 0; o[k++] = d.eq_active && d.eq_active.length ? d.eq_active[0] : 0;
    o[k++] = rig.gunAimW || 0; o[k++] = rig.braceW || 0;
    o[k++] = rig.crouchW; o[k++] = rig.lean; o[k++] = Math.min(Math.hypot(rig.vel.x, rig.vel.z), 6) / 3;
    const a = sim.act;
    for (let i = 0; i < ACT; i++) o[k++] = a ? a[i] : 0;
    // where the host is taking them (over the last 1/30 s: the trail's entry nearest that long ago)
    const tr = sim.trail || [], now = tr[tr.length - 1];
    let then: any = null;
    for (const e of tr) if (now && now.t - e.t >= 1 / 30 - 1e-6) then = e;
    if (now && then) {
      const h = now.t - then.t, vx = (now.x - then.x) / h, vz = (now.z - then.z) / h;
      o[k++] = (vx * c - vz * s) / 3; o[k++] = (vx * s + vz * c) / 3;
      o[k++] = Math.atan2(Math.sin(now.y - then.y), Math.cos(now.y - then.y)) / h;
      yawv((now.h.x - then.h.x) / h / 3, (now.h.y - then.h.y) / h / 3, (now.h.z - then.h.z) / h / 3);
    } else { for (let i = 0; i < 6; i++) o[k++] = 0; }
    o[k++] = Math.sin(rig.phase); o[k++] = Math.cos(rig.phase);
    // the last decisions: this one's snapshot (joint angles, up, spin, action) joins the history after it's read
    const { SNAP } = sizes(), nq = SNAP - 3 - 3 - ACT, snap = new Float32Array(SNAP);
    snap.set(o.subarray(10, 10 + nq), 0); snap.set(o.subarray(1, 4), nq); snap.set(o.subarray(7, 10), nq + 3); snap.set(o.subarray(k - 8 - ACT, k - 8), nq + 6);
    const hist: Float32Array[] = sim.hist || (sim.hist = []);
    while (hist.length < HIST) hist.push(snap.slice());
    while (hist.length > HIST) hist.shift();
    for (const h of hist) { o.set(h, k); k += SNAP; }
    hist.push(snap); hist.shift();
    if (k !== OBS) throw new Error(`observe: ${k} != ${OBS}`);
    return o;
  }
  // ---- the network: the same format and forward pass as the particle body's (js/bodypolicy.ts)
  let net: any = null, on = false;
  let obsBuf: Float32Array | null = null;
  function control(rig: Rig, sim: any) {
    if (!net) return null;
    if (!obsBuf || obsBuf.length !== sizes().OBS) obsBuf = new Float32Array(sizes().OBS);
    return BodyPolicy.forward(net, observe(rig, sim, obsBuf), sim.act && sim.act.length === sizes().ACT ? sim.act : new Float32Array(sizes().ACT));
  }
  function attach(rig: Rig) { rig.mj = true; rig.ctl = control; rig.physAim = false; }
  function detach(rig: Rig) { if (rig.ctl === control) rig.ctl = null; rig.mj = false; if (rig.mjSim) { M().dispose(rig.mjSim); rig.mjSim = null; } }
  // In the game: ?bodypolicy=mj loads MuJoCo (the same WebAssembly build the gym uses, pinned) and the weights
  const MJ_URL = 'https://cdn.jsdelivr.net/npm/@mujoco/mujoco@3.15.0/mujoco.js';
  let want = false;
  try { want = typeof location !== 'undefined' && new URLSearchParams(location.search).get('bodypolicy') === 'mj'; } catch (e) { /* ignore */ }
  if (want && typeof fetch !== 'undefined') {
    import(/* @vite-ignore */ MJ_URL).then((m: any) => M().load(m.default)).then(() => load()).then((ok: boolean) => console.log('[mjpolicy]', ok ? 'MuJoCo body on' : 'weights missing: suspects keep the hand-tuned body'))
      .catch((e: any) => console.warn('[mjpolicy] MuJoCo not loaded:', e.message));
  }
  function load(url = 'assets/mjpolicy.json'): Promise<boolean> {
    return fetch(url).then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status))))).then((j) => { HIST = histOf(j); net = BodyPolicy.fromJSON(j); M().setOffsets(M().offsetsOf(j.meta)); M().setRate(j.meta && j.meta.rate, j.meta && j.meta.filt); on = true; return true; })
      .catch((e: any) => { console.warn('[mjpolicy] not loaded:', e.message); return false; });
  }
  const api = { get HIST() { return HIST; }, sizes, observe, turn, control, attach, detach, load, LIMBS, setNet(j: any) { HIST = histOf(j); net = BodyPolicy.fromJSON(j); M().setOffsets(M().offsetsOf(j.meta)); M().setRate(j.meta && j.meta.rate, j.meta && j.meta.filt); on = true; }, get on() { return on && !!net && !!MjSuspect.mj; } };
  return api;
})();

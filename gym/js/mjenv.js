'use strict';
// The MuJoCo body's gym on the real thing: the game's rig and animation, the MuJoCo WebAssembly build the browser runs
// (js/mjsuspect.js), the game's observation (js/mjpolicy.js), real contacts with the floor and a room's boxes. Slower
// than the GPU gym (bodygym/mjgpu.py), and exactly the game: the GPU-trained controller is fine-tuned here.
// Episodes are drawn as gym/js/clips.js draws the GPU's (strength tiers, bleeding, walking, crouching, leaning, a
// moving target), with limb damage, armour and guns as bodygym/mjgpu.py samples them, and the same reward.
// Each step is 1/30 s: two 60 fps frames, eight physics steps, the action held across them.
const { load, loadMujoco } = require('./load.js');
load();
const T = THREE, U = G.U, M = () => G.MjSuspect, P = () => G.MjPolicy;
const CLASSES = { pistol: ['g19', 'usp', 'm1911'], smg: ['mp5', 'uzi', 'mac10'], rifle: ['ak', 'm4', 'scar'], lmg: ['pkm', 'm249'], shotgun: ['pump', 'saiga'] };
const LIMBS = ['thighL', 'shinL', 'thighR', 'shinR', 'uarmL', 'farmL', 'uarmR', 'farmR', 'trunk', 'neck'];
const DEFAULT_CFG = { assist: 0, follow: 0, limb_p: 0.35, gear_p: 0.5, hits: 0.4, shoves: 0.12, shove_k: 6, tiers: [1, 1, 1, 1], boxes: 0.3, len: 6 };

class MjEnv {
  constructor(seed = 1) { this.rng = U.rng(seed); this.cfg = Object.assign({}, DEFAULT_CFG); this.act = new Float32Array(P().sizes().ACT); this.obs = new Float32Array(P().sizes().OBS); }
  r() { return this.rng(); }
  rf(a, b) { return a + (b - a) * this.rng(); }
  pick(a) { return a[Math.floor(this.rng() * a.length)]; }
  reset(seed) {
    if (seed != null) this.rng = U.rng(seed);
    const c = this.cfg, R = () => this.r();
    if (this.rig && this.rig.mjSim) M().dispose(this.rig.mjSim);
    M().setOffsets(c.off || (c.legoff ? { thigh: c.legoff, shin: c.legoff } : null)); // (how far the controller may move each joint: bodygym/mjgpu.py cfg off)
    M().setRate(30, c.filt || 0); // (one decision a step, a frame: this env runs at 30 Hz only)
    // strength by tier (some bleeding across them)
    const tw = c.tiers, tot = tw.reduce((a, b) => a + b, 0);
    let x = R() * tot, tier = 0;
    while (tier < 3 && x > tw[tier]) { x -= tw[tier]; tier++; }
    this.tier = tier;
    this.bleed = R() < 0.3 ? this.rf(0.02, 0.1) : 0;
    this.str = Math.min(1, this.rf([0.7, 0.4, 0.3, 0][tier], [1, 0.7, 0.4, 0.3][tier]) + this.bleed * 3);
    // the gun, the armour, the limbs
    const cls = this.pick(Object.keys(CLASSES)), wpn = this.pick(CLASSES[cls]), w = G.WEAPONS[wpn], d = G.Gunsmith.fromCode(wpn);
    this.w = { id: wpn, recoil: w.recoil * this.rf(0.7, 1.3), rpm: w.rpm || 300, auto: (w.rpm || 0) >= 500 && !/PST|SG|SNP|DMR/.test(w.cls) };
    const geared = R() < c.gear_p;
    const load = { vest: geared ? this.pick([0, 2.5, 8, 11, 16]) : 0, helmet: geared ? this.pick([0, 1.4, 1.8, 2.6]) : 0, gun: d.weight * this.rf(0.85, 1.25) };
    const limbs = {};
    if (R() < c.limb_p) for (let i = 0; i < 2; i++) if (R() < 0.6) { const l = LIMBS[this.pickW([3, 3, 3, 3, 1.5, 1.5, 1.5, 1.5, 0.7, 0.3])]; limbs[l] = Math.min(limbs[l] == null ? 1 : limbs[l], this.rf(0.05, 0.8)); }
    const rig = this.rig = G.Rig.create({ style: R() < 0.2 ? 'armored' : 'suspect', seed: Math.floor(R() * 1e6), dressed: true });
    rig.powered = true; rig.setGun(wpn); rig.mj = true;
    rig.load = load; rig.wpn = { recoil: this.w.recoil }; rig.limbs = limbs; rig.follow = c.follow;
    rig.assist = c.assist * (R() < 0.25 ? R() : 1);
    rig.ctl = () => this.act;
    // the room: sometimes a wall and a table to fall against
    this.room = R() < c.boxes ? this.makeRoom() : null;
    this.useWorld();
    // the scene: as gym/js/clips.js
    this.pos = new T.Vector3(); this.yaw = this.rf(-Math.PI, Math.PI);
    const ty = this.yaw + this.rf(-0.3, 0.3), td = this.rf(3, 18);
    this.tgt = new T.Vector3(-Math.sin(ty) * td, 0, -Math.cos(ty) * td); this.tvel = new T.Vector3();
    this.tmove = R() < 0.4; this.tcrouch = R() < 0.25;
    this.walk = R() < 0.25 ? new T.Vector3(this.rf(-1, 1), 0, this.rf(-1, 1)).normalize().multiplyScalar(this.rf(0.3, 1.3)) : null;
    this.crouch = R() < 0.3; this.leanT = R() < 0.25 ? (R() < 0.5 ? -1 : 1) * this.rf(0.5, 1) : 0; this.lean = 0; this.cmdT = this.rf(1, 3); this.alert = R() < 0.92;
    this.kick = 0; this.onWait = 0; this.cool = this.rf(0.2, 0.6); this.burst = 0; this.t = 0; this.steps = 0;
    this.m = { ret: 0, errs: 0, errn: 0, on: 0, shots: 0, recs: 0, recn: 0, recopen: -1, fell: 0, impact: 0, helped: 0, lag: 0, sherr: 0, shhit: 0, thrs: 0, thrn: 0, thropen: -1, thrbase: 0, thrpk: 0 };
    this.shotE = null;
    this.act.fill(0); this.prevA = new Float32Array(this.act.length);
    // settle at the pose (a few frames, the animation running)
    for (let i = 0; i < 30; i++) this.frame(true);
    rig.mjSim.act = null; rig.mjSim.cmd = null; rig.mjSim.helped = 0;
    P().observe(rig, rig.mjSim, this.obs);
    return this.obs;
  }
  pickW(w) { let x = this.r() * w.reduce((a, b) => a + b, 0), i = 0; while (i < w.length - 1 && x > w[i]) { x -= w[i]; i++; } return i; }
  makeRoom() {
    const boxes = [], side = this.pick([[1, 0], [-1, 0], [0, 1]]), d = this.rf(0.6, 1.5);
    boxes.push({ cx: side[0] * (d + 0.1), cz: side[1] * (d + 0.1), hx: side[0] ? 0.1 : 3, hz: side[0] ? 3 : 0.1, y0: 0, h: 2.6 });
    const a = this.rf(0, Math.PI * 2), bd = this.rf(0.6, 1.2);
    if (this.r() < 0.7) boxes.push({ cx: Math.cos(a) * bd, cz: Math.sin(a) * bd, hx: this.rf(0.25, 0.6), hz: this.rf(0.25, 0.4), y0: 0, h: this.pick([0.45, 0.75, 0.9, 1.05]) });
    return boxes;
  }
  useWorld() {
    const room = this.room;
    G.Game = room ? { map: { W: 1 } } : null;
    G.Level = room ? { TS: 20, boxesAt: (m, tx, tz) => ((tx === 0 || tx === -1) && (tz === 0 || tz === -1) ? room : null) } : null;
  }
  // one 60 fps frame
  frame(warm) {
    const dt = 1 / 60, R = () => this.r(), rig = this.rig, c = this.cfg;
    this.useWorld();
    this.t += dt;
    if (!warm && this.bleed) this.str = Math.max(0, this.str - this.bleed * dt);
    const str = this.str, mm = U.clamp(str / 0.6, 0, 1);
    if (this.tmove && !warm) { if (R() < dt * 0.7) this.tvel.set(this.rf(-1, 1), 0, this.rf(-1, 1)).multiplyScalar(this.rf(0, 3)); this.tgt.addScaledVector(this.tvel, dt); const dd = Math.hypot(this.tgt.x - this.pos.x, this.tgt.z - this.pos.z); if (dd < 2.5 || dd > 25) this.tvel.negate(); }
    const tx = this.tgt.x - this.pos.x, tz = this.tgt.z - this.pos.z;
    this.yaw += U.angDiff(this.yaw, Math.atan2(-tx, -tz)) * Math.min(1, dt * 5);
    if (!warm && (this.cmdT -= dt) <= 0) { this.cmdT = this.rf(1, 3); if (R() < 0.3) this.crouch = R() < 0.3; if (R() < 0.3) this.leanT = R() < 0.25 ? (R() < 0.5 ? -1 : 1) * this.rf(0.5, 1) : 0; if (this.walk && R() < 0.4) this.walk.applyAxisAngle(new T.Vector3(0, 1, 0), this.rf(-2, 2)); if (R() < 0.1) this.alert = !this.alert; }
    this.lean += (this.leanT - this.lean) * Math.min(1, dt * 8);
    if (this.walk && !warm && str >= 0.3) this.pos.addScaledVector(this.walk, dt * (str < 0.6 ? 0.4 + 0.6 * mm : 1));
    const th = this.tcrouch ? 0.75 : 1.2, aimAt = this.alert ? new T.Vector3(this.tgt.x, th, this.tgt.z) : null;
    const pitch = Math.atan2(th - 1.4, Math.max(1, Math.hypot(tx, tz)));
    rig.update(dt, { pos: this.pos.clone(), yaw: this.yaw, pitch, crouch: this.crouch || str < 0.4, alert: this.alert, lean: str < 0.4 ? 0 : this.lean, str, aimAt });
    if (warm) return;
    // hits and shoves; the host's firing
    const sim = rig.mjSim;
    if (R() < dt * c.hits || R() < dt * c.shoves) {
      const a = this.yaw + (R() < 0.5 ? -1 : 1) * (0.3 + 0.6 * R()), shove = R() < c.shoves / (c.hits + c.shoves);
      M().hit(rig, sim, new T.Vector3(Math.sin(a), 0, Math.cos(a)), shove ? c.shove_k * R() : 1);
    }
    const kb = (str >= 0.4 ? 7 : 4) * (0.4 + 0.6 * mm);
    this.kick *= Math.exp(-kb * dt); this.cool -= dt;
    const k = rig.pol;
    let err = 180;
    if (k && k.gun && k.has) err = G.BodyPolicy.aimError(k).angle * 180 / Math.PI;
    const facing = Math.abs(U.angDiff(this.yaw, Math.atan2(-tx, -tz))) < 0.16;
    const on = facing && this.kick < 2.5 && err < 6 + (1 - mm) * 45 * 1.1 && !!aimAt;
    this.onWait = on ? 0 : this.onWait + dt;
    if (this.cool <= 0 && (on || this.onWait > 0.8) && rig.gunAimW > 0.3 && aimAt) {
      const deg = this.w.recoil * 3 * (str < 0.4 ? 1.6 : 1) * (1 + 0.6 * (1 - str));
      // where this shot goes: its error as the round leaves, and whether that's on a torso (0.5 m wide) at this range
      const dist = Math.max(0.5, k.aimAt.distanceTo(k.muzzle));
      this.m.sherr += err; if (err < Math.atan2(0.25, dist) * 180 / Math.PI) this.m.shhit++;
      this.shotE = err;
      rig.recoil(deg); this.kick += deg; this.onWait = 0; this.m.shots++;
      if (this.m.recopen < 0) this.m.recopen = 0;
      const gap = 60 / this.w.rpm;
      if (this.w.auto && (this.burst = this.burst > 0 ? this.burst - 1 : Math.floor(this.rf(2, 8))) > 0) this.cool = gap; else { this.cool = Math.max(gap, this.rf(0.25, 0.9)); this.burst = 0; }
    }
    this.err = err;
  }
  step(action) {
    if (action) for (let i = 0; i < this.act.length; i++) this.act[i] = Math.max(-1, Math.min(1, action[i]));
    const rig = this.rig, sim = rig.mjSim;
    sim.helped = 0; this.shotE = null;
    let impact = 0;
    for (let f = 0; f < 2; f++) {
      this.frame(false);
      const d = sim.data;
      for (const b of ['neck', 'chest']) if (d.xpos[sim.id[b] * 3 + 1] < 0.35) impact = Math.max(impact, -d.qvel[1]);
    }
    this.steps++;
    const d = sim.data, id = sim.id, str = this.str, k = rig.pol, act = this.act;
    // the reward (as bodygym/mjgpu.py _reward)
    let r = 0;
    const engaged = k && k.gun && k.has && rig.gunAimW > 0.5, e = this.err;
    if (engaged) { r += Math.exp(-((e / 3) ** 2)) + 0.5 * Math.exp(-((e / 15) ** 2)) - 0.6 * Math.min(e, 180) / 180; this.m.errs += e; this.m.errn++; if (e < 4) this.m.on++; }
    let err = 0, ne = 0;
    M().JOINTS.forEach((j, i) => {
      if (/hand|foot/.test(j.bone)) return;
      const t = sim.target;
      if (j.type === 'ball') { const q = new T.Quaternion(d.qpos[j.qa + 1], d.qpos[j.qa + 2], d.qpos[j.qa + 3], d.qpos[j.qa]); err += P().turn(q, new T.Quaternion(t[i * 4 + 1], t[i * 4 + 2], t[i * 4 + 3], t[i * 4]), new T.Vector3()).length(); }
      else err += Math.abs(t[i * 4] - d.qpos[j.qa]);
      ne++;
    });
    err /= ne;
    r += 0.3 * Math.exp(-((err / 0.3) ** 2));
    const pq = new T.Quaternion(d.xquat[id.pelvis * 4 + 1], d.xquat[id.pelvis * 4 + 2], d.xquat[id.pelvis * 4 + 3], d.xquat[id.pelvis * 4]);
    const dh = d.xpos[id.pelvis * 3 + 1] - sim.hipsAt.y, dq = P().turn(pq, sim.hipsQ, new T.Vector3()).length();
    r += 0.3 * Math.exp(-((dh / 0.1) ** 2)) * Math.exp(-((dq / 0.3) ** 2));
    // keeping up with where the host has them, on its own feet
    const lag = Math.hypot(d.xpos[id.pelvis * 3] - sim.hipsAt.x, d.xpos[id.pelvis * 3 + 2] - sim.hipsAt.z), lost = lag > 1.5;
    r += 0.4 * Math.exp(-((lag / 0.25) ** 2));
    if (lost) r -= 5;
    this.m.lag += lag;
    const wup = U.clamp((str - 0.25) / 0.15, 0, 1), up = new T.Vector3(0, 1, 0).applyQuaternion(pq).y;
    r += 0.2 * wup * up + 0.1 * wup;
    const L = rig.limbs || {}, legs = Math.min(...['thighL', 'shinL', 'thighR', 'shinR'].map((l) => (L[l] == null ? 1 : L[l])));
    const fell = wup > 0.5 && d.xpos[id.neck * 3 + 1] < 0.75 && legs >= 0.3;
    if (fell) { r -= 10 * wup; this.m.fell = 1; }
    r -= (1 - wup) * 0.5 * Math.max(0, impact - 1.5) ** 2;
    // (no helper penalty: fine-tuning runs without the training-wheel assist; the follow helper is the host's authority)
    let a2 = 0, da2 = 0;
    for (let i = 0; i < act.length; i++) { a2 += act[i] ** 2; da2 += (act[i] - this.prevA[i]) ** 2; }
    r -= 0.02 * a2 / act.length + 0.1 * da2 / act.length;
    this.prevA.set(act);
    // each shot: where it went (as bodygym/mjgpu.py), and how far it throws the aim over the next 0.3 s
    const fired = this.shotE != null, m = this.m;
    if (fired) r += Math.exp(-((this.shotE / 2) ** 2));
    if (m.thropen >= 0) {
      if (engaged) m.thrpk = Math.max(m.thrpk, e - m.thrbase); // (while still aiming)
      m.thropen += 1 / 30;
      if (m.thropen >= 0.3 - 1e-9 || fired) { m.thrs += m.thrpk; m.thrn++; m.thropen = -1; m.thrpk = 0; }
    }
    if (fired) { m.thropen = 1 / 30; m.thrbase = this.shotE; m.thrpk = engaged ? Math.max(0, e - this.shotE) : 0; }
    this.m.impact = Math.max(this.m.impact, impact); this.m.ret += r;
    if (this.m.recopen >= 0) { this.m.recopen += 1 / 30; if (engaged && (e < 4 || this.m.recopen > 1)) { this.m.recs += Math.min(1, this.m.recopen); this.m.recn++; this.m.recopen = -1; } }
    const bad = !Number.isFinite(d.qpos[0]) || Math.abs(d.qpos[1]) > 50;
    if (bad) r = -10;
    const term = fell || bad || lost, trunc = !term && this.steps >= 185;
    P().observe(rig, sim, this.obs);
    return { obs: this.obs, r, term, trunc };
  }
  summary() {
    const m = this.m;
    return { tier: this.tier, str0: this.str, ret: m.ret, len: this.steps, err: m.errn ? m.errs / m.errn : NaN, on: m.errn ? m.on / m.errn : NaN,
      rec: m.recn ? m.recs / m.recn : NaN, shots: m.shots,
      shot_err: m.shots ? m.sherr / m.shots : NaN, hit: m.shots ? m.shhit / m.shots : NaN, throw: m.thrn ? m.thrs / m.thrn : NaN, fell: m.fell, impact: m.impact, effort: 0, kg: this.rig.load.gun, lag: this.steps ? m.lag / this.steps : NaN };
  }
}
module.exports = { MjEnv, loadMujoco, DEFAULT_CFG };

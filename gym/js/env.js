'use strict';
// One training episode's world, headless: a suspect's body (the game's own rig and physics: js/rig.js, js/body.js),
// held up by the hand-tuned muscles plus the learned controller's adjustments (js/bodypolicy.js apply), on a flat
// floor with optional walls and a box, fighting a target that moves. The firing is the host's own rule (js/server.js
// onTarget, kickOf, kickBack): they shoot when facing it, the last kick has settled and the bore is on, or snap a
// shot off after 0.8 s; each shot kicks. Hits and near misses shove them about.
//
// Each step is 1/30 s: two frames of the game at 60 fps, the action held across both (as the game's controller
// does). The observation is G.BodyPolicy.observe, exactly as the game builds it.
require('./load.js').load();
const T = THREE, B = G.Body, BP = G.BodyPolicy, U = G.U, D2R = Math.PI / 180;
const COLLAPSE = 0.3, TWO_HAND = 0.4, FRAME = 1 / 60;

// strength tiers: [name, lo, hi]. Strong; weakening (sagging, two hands still); one-handed (the off hand props them
// up); collapsed (down, shooting from the floor)
const TIERS = [['strong', 0.7, 1], ['weak', 0.4, 0.7], ['onehand', 0.3, 0.4], ['collapsed', 0.0, 0.3]];
// every gun a suspect carries (js/data.js G.ENEMY_GEAR), and what armour weighs
const WEAPONS = [...new Set(Object.values(G.ENEMY_GEAR.weapons).flat(2).concat(G.ENEMY_GEAR.fixed ? [] : []))].filter((id) => G.WEAPONS[id]);
const VESTS = ['none', 'soft', 'steel', 'ceramic', 'assault'], HELMETS = ['nohelm', 'ach', 'riflehelm', 'visor'];
const KG = B.GEAR_KG;
const wInfo = new Map();
function weapon(id) {
  if (!wInfo.has(id)) { const w = G.WEAPONS[id], d = G.Gunsmith.fromCode(id); wInfo.set(id, { id, recoil: w.recoil, rpm: w.rpm || 300, kg: d ? d.weight : 3, auto: !!(w.auto || (G.AUTO_ONLY && G.AUTO_ONLY.has && G.AUTO_ONLY.has(id)) || w.rpm >= 500 && !/PST|SG|SNP|DMR|BOW|GL/.test(w.cls)) }); }
  return wInfo.get(id);
}

// The curriculum's knobs (gym/python sets them as training goes): what episodes look like
const DEFAULT_CFG = {
  tiers: [1, 1, 1, 1],      // how often each strength tier comes up (relative)
  weapons: null,            // ids to draw from (null: all)
  heavy: 1,                 // 0..1: how much of the weight range (guns, armour) is in play
  gear: 0.5,                // chance of armour
  move: 0.3,                // chance the target moves (strafes, closes, backs off)
  walk: 0.2,                // chance they walk while fighting
  crouch: 0.3, lean: 0.25,  // chance of crouching / leaning out (as from cover)
  hits: 0.4, sup: 0.6,      // hits per second; near misses per second
  bleed: 0.3,               // chance strength drains during the episode (crossing tiers, collapsing)
  boxes: 0.3,               // chance of a wall and a box to lean or fall on
  len: 6,                   // seconds
  ctl: 'policy',            // 'policy' (actions applied), 'hand' (hand-tuned, held physically), 'formula' (as the game is today)
};

class Env {
  constructor(seed = 1) { this.rng = U.rng(seed); this.cfg = Object.assign({}, DEFAULT_CFG); this.obs = new Float32Array(BP.OBS); this.act = new Float32Array(BP.ACT); this.room = null; }
  r() { return this.rng(); }
  rf(a, b) { return a + (b - a) * this.rng(); }
  pick(a) { return a[Math.floor(this.rng() * a.length)]; }
  // ---------------------------------------------------------------- a new episode
  reset(seed) {
    if (seed != null) this.rng = U.rng(seed);
    const c = this.cfg, R = () => this.r();
    // strength: a tier by the curriculum's weights, then uniform within it
    const tw = c.tiers, tot = tw.reduce((a, b) => a + b, 0);
    let x = R() * tot, tier = 0;
    while (tier < 3 && x > tw[tier]) { x -= tw[tier]; tier++; }
    this.tier = tier;
    this.str = this.rf(TIERS[tier][1], TIERS[tier][2]);
    this.bleed = R() < c.bleed ? this.rf(0.02, 0.1) : 0; // strength lost per second
    if (this.bleed) this.str = Math.min(1, this.str + this.bleed * c.len * 0.5); // (start a little above the tier, cross into it)
    this.str0 = this.str;
    // weapon and gear: heavier ones as the curriculum allows
    const ids = c.weapons || WEAPONS;
    let w = weapon(this.pick(ids));
    for (let i = 0; i < 4 && w.kg > 3 + 6 * c.heavy; i++) w = weapon(this.pick(ids));
    this.w = w;
    const armour = R() < c.gear;
    const vi = armour ? Math.min(VESTS.length - 1, Math.floor(R() * (1 + 4 * c.heavy))) : 0, hi = armour ? Math.min(HELMETS.length - 1, Math.floor(R() * (1 + 3 * c.heavy))) : 0;
    this.load = { vest: KG[VESTS[vi]], helmet: KG[HELMETS[hi]], gun: w.kg };
    // the body
    this.scale = this.rf(0.95, 1.08);
    const rig = this.rig = G.Rig.create({ style: R() < 0.2 ? 'armored' : 'suspect', scale: this.scale, seed: Math.floor(R() * 1e6), dressed: true });
    rig.powered = true; rig.setGun(w.id);
    this.wpn = { recoil: w.recoil };
    if (c.ctl !== 'formula') { rig.physAim = true; rig.load = this.load; rig.wpn = this.wpn; }
    rig.ctl = c.ctl === 'policy' ? (rg, rd, D) => BP.apply(rg, rd, D, this.act) : null;
    this.act.fill(0); rig.act = this.act;
    // the room: a wall behind or beside them and a box (a table, a counter) in reach, sometimes
    B.world.rand = () => this.r();
    this.room = R() < c.boxes ? this.makeRoom() : null;
    // where they are and what they're fighting
    this.pos = new T.Vector3(0, 0, 0);
    this.yaw = this.rf(-Math.PI, Math.PI);
    const ty = this.yaw + this.rf(-0.3, 0.3), td = this.rf(3, 18);
    this.tgt = new T.Vector3(this.pos.x - Math.sin(ty) * td, 0, this.pos.z - Math.cos(ty) * td);
    this.tvel = new T.Vector3();
    this.tmove = R() < c.move; this.tcrouch = R() < 0.25;
    this.walk = R() < c.walk ? new T.Vector3(this.rf(-1, 1), 0, this.rf(-1, 1)).normalize().multiplyScalar(this.rf(0.3, 1.3)) : null;
    this.crouch = R() < c.crouch; this.leanT = R() < c.lean ? this.pick([-1, 1]) * this.rf(0.5, 1) : 0; this.lean = 0;
    this.cmdT = this.rf(1, 3);
    // the host's side of firing
    this.kick = 0; this.onWait = 0; this.cool = this.rf(0.2, 0.6); this.burst = 0;
    this.t = 0; this.steps = 0;
    // metrics
    this.m = { ret: 0, errSum: 0, errN: 0, onN: 0, shots: 0, recSum: 0, recN: 0, recOpen: -1, fell: 0, impact: 0, effort: 0 };
    // settle on the pose first (the hand-tuned muscles), as a suspect who's been standing there
    const ctl = rig.ctl; rig.ctl = null;
    for (let i = 0; i < 30; i++) this.frame(true);
    rig.ctl = ctl;
    BP.observe(rig, this.obs);
    return this.obs;
  }
  makeRoom() {
    const R = () => this.r(), boxes = [];
    // a wall 0.6-1.5 m off to one side or behind, and a table or counter within an arm's reach or two
    const side = this.pick([[1, 0], [-1, 0], [0, 1]]), d = this.rf(0.6, 1.5);
    boxes.push({ cx: side[0] * (d + 0.1), cz: side[1] * (d + 0.1), hx: side[0] ? 0.1 : 3, hz: side[0] ? 3 : 0.1, y0: 0, h: 2.6 });
    const a = this.rf(0, Math.PI * 2), bd = this.rf(0.5, 1.1), h = this.pick([0.45, 0.75, 0.9, 1.05]);
    boxes.push({ cx: Math.cos(a) * bd, cz: Math.sin(a) * bd, hx: this.rf(0.25, 0.6), hz: this.rf(0.25, 0.4), y0: 0, h });
    if (R() < 0.3) boxes.pop();
    return boxes;
  }
  // the gym's level: whatever boxes this episode has (one tile, as big as the room)
  useWorld() {
    const room = this.room;
    G.Game = room ? { map: {} } : null;
    G.Level = room ? { TS: 20, boxesAt: (m, tx, tz) => (tx === 0 || tx === -1) && (tz === 0 || tz === -1) ? room : null } : null;
    B.world.rand = () => this.r();
  }
  // ---------------------------------------------------------------- one frame of the game (1/60 s)
  frame(warm) {
    const c = this.cfg, rig = this.rig, dt = FRAME, R = () => this.r();
    this.useWorld();
    this.t += dt;
    if (!warm && this.bleed) this.str = Math.max(0, this.str - this.bleed * dt);
    const str = this.str, mm = U.clamp(str / 0.6, 0, 1);
    // the target: still, or strafing / closing / backing off; crouching sometimes
    if (this.tmove && !warm) {
      if (R() < dt * 0.7) this.tvel.set(this.rf(-1, 1), 0, this.rf(-1, 1)).multiplyScalar(this.rf(0, 3));
      this.tgt.addScaledVector(this.tvel, dt);
      const d = Math.hypot(this.tgt.x - this.pos.x, this.tgt.z - this.pos.z);
      if (d < 2.5 || d > 25) this.tvel.negate();
      if (R() < dt * 0.2) this.tcrouch = !this.tcrouch;
    }
    // what the host would have them do: face the target, crouch / lean / walk as commanded (slowed when weak)
    const tx = this.tgt.x - this.pos.x, tz = this.tgt.z - this.pos.z;
    this.yaw += U.angDiff(this.yaw, Math.atan2(-tx, -tz)) * Math.min(1, dt * 5);
    if (!warm && (this.cmdT -= dt) <= 0) {
      this.cmdT = this.rf(1, 3);
      if (R() < 0.3) this.crouch = R() < c.crouch;
      if (R() < 0.3) this.leanT = R() < c.lean ? this.pick([-1, 1]) * this.rf(0.5, 1) : 0;
      if (this.walk && R() < 0.4) this.walk.applyAxisAngle(new T.Vector3(0, 1, 0), this.rf(-2, 2));
    }
    this.lean += (this.leanT - this.lean) * Math.min(1, dt * 8);
    if (this.walk && !warm && str >= COLLAPSE) {
      this.pos.addScaledVector(this.walk, dt * (str < 0.6 ? 0.4 + mm * 0.6 : 1));
      if (this.room) for (const b of this.room) { // (they don't walk through the furniture)
        const dx = this.pos.x - b.cx, dz = this.pos.z - b.cz, px = b.hx + 0.35 - Math.abs(dx), pz = b.hz + 0.35 - Math.abs(dz);
        if (px > 0 && pz > 0) { if (px < pz) this.pos.x += Math.sign(dx || 1) * px; else this.pos.z += Math.sign(dz || 1) * pz; this.walk.negate(); }
      }
    }
    const scale = this.scale, th = this.tcrouch ? 0.75 : 1.2;
    const pitch = Math.atan2(this.tgt.y + 1.2 - 1.4 * scale, Math.max(1, Math.hypot(tx, tz)));
    const aimAt = new T.Vector3(this.tgt.x, this.tgt.y + th, this.tgt.z);
    rig.update(dt, { pos: this.pos.clone(), yaw: this.yaw, pitch, crouch: this.crouch || str < TWO_HAND, alert: true, lean: str < TWO_HAND ? 0 : this.lean, str, aimAt });
    if (warm) return;
    // disturbances: hits (a round through the upper body) and near misses (a flinch and a small shove)
    if (R() < dt * c.hits) { const a = this.rf(-0.6, 0.6) + Math.atan2(tx, tz), d = new T.Vector3(-Math.sin(a), 0, -Math.cos(a)); rig.hit(d); } // (d: the way the round travels, from the target to them)
    if (R() < dt * c.sup) { rig.startle(); const k = this.rf(0.002, 0.008); for (const i of [6, 7]) rig.rd.prev[i].x += this.rf(-k, k), rig.rd.prev[i].z += this.rf(-k, k); }
    // the host's firing (js/server.js onTarget): facing, the last kick settled and (as on the host's screen) the
    // bore on the target, allowing for the sag the formula expects; or a snap shot once kept waiting 0.8 s
    const kb = (str >= TWO_HAND ? 7 : 4) * (0.4 + 0.6 * mm);
    this.kick *= Math.exp(-kb * dt);
    this.cool -= dt;
    const k = rig.pol, sag = (1 - mm) * 45;
    let err = 180;
    if (k && k.gun && k.has) err = BP.aimError(k).angle / D2R;
    const facing = Math.abs(U.angDiff(this.yaw, Math.atan2(-tx, -tz))) < 0.16;
    const on = facing && this.kick < 2.5 && err < 6 + sag * 1.1;
    this.onWait = on ? 0 : this.onWait + dt;
    if (this.cool <= 0 && (on || this.onWait > 0.8) && rig.gun) this.fire(str);
    this.err = err;
  }
  fire(str) {
    const w = this.w, deg = w.recoil * 3 * (str < TWO_HAND ? 1.6 : 1) * (1 + 0.6 * (1 - str));
    this.rig.recoil(deg); this.kick += deg; this.onWait = 0;
    this.m.shots++;
    if (this.m.recOpen < 0) this.m.recOpen = 0; // (timing how long until the gun's back on)
    // a burst for automatics, single aimed shots otherwise, then a pause
    const gap = 60 / w.rpm;
    if (w.auto && (this.burst = this.burst > 0 ? this.burst - 1 : Math.floor(this.rf(2, 8))) > 0) this.cool = gap;
    else { this.cool = Math.max(gap, this.rf(0.25, 0.9)); this.burst = 0; }
  }
  // ---------------------------------------------------------------- one step (1/30 s): the action, two frames
  step(action) {
    if (action) for (let i = 0; i < BP.ACT; i++) this.act[i] = action[i] < -1 ? -1 : action[i] > 1 ? 1 : action[i];
    const rig = this.rig, prevA = this.prevA || (this.prevA = new Float32Array(BP.ACT));
    let r = 0, impact = 0;

    for (let f = 0; f < 2; f++) {
      this.frame(false);
      const P = rig.rd.P, Q = rig.rd.prev;
      // how hard the head and chest land (m/s down at contact): a controlled collapse goes down, it doesn't drop
      for (const i of [7, 3, 6]) if (P[i].y <= rig.rd.r[i] + 0.03) impact = Math.max(impact, -(P[i].y - Q[i].y) / FRAME);
    }
    this.steps++;
    const P = rig.rd.P, Tp = rig.rd.Tprev, str = this.str, s = this.scale, k = rig.pol;
    const engaged = k && k.gun && k.has && k.gunAimW > 0.5;
    // aim: the bore on the target, as close as this body can get it (sharp near zero, with a slope from far off)
    if (engaged) {
      const e = this.err;
      r += Math.exp(-((e / 3) ** 2)) + 0.5 * Math.exp(-((e / 15) ** 2)) - 0.3 * Math.min(e, 60) / 60;
      this.m.errSum += e; this.m.errN++; if (e < 4) this.m.onN++;
      if (this.m.recOpen >= 0) { this.m.recOpen += 2 * FRAME; if (e < 4 || this.m.recOpen > 1) { this.m.recSum += Math.min(1, this.m.recOpen); this.m.recN++; this.m.recOpen = -1; } }
    }
    // the pose: following the animation (crouching, leaning, standing as the host has them), upright while they
    // have the strength
    let d2 = 0;
    for (let i = 0; i < 16; i++) d2 += P[i].distanceToSquared(Tp[i]);
    r += 0.3 * Math.exp(-(d2 / 16) / ((0.1 * s) ** 2));
    const up = B.torsoFrame(P).y.y;
    let term = false;
    if (str >= COLLAPSE + 0.02) {
      r += 0.2 * Math.max(0, up);
      if (P[7].y < 0.75 * s || P[0].y < 0.3 * s) { term = true; r -= 10; this.m.fell = 1; } // fell
    } else if (impact > 1.5) r -= 0.5 * (impact - 1.5) ** 2; // a hard landing
    this.m.impact = Math.max(this.m.impact, impact);
    // effort and smoothness: no more than it takes, no jitter
    let a2 = 0, da2 = 0;
    for (let i = 0; i < BP.ACT; i++) { a2 += this.act[i] ** 2; da2 += (this.act[i] - prevA[i]) ** 2; }
    r -= 0.05 * a2 / BP.ACT + 0.1 * da2 / BP.ACT;
    this.m.effort += a2 / BP.ACT;
    prevA.set(this.act);
    this.m.ret += r;
    const trunc = !term && this.t >= this.cfg.len + 0.5;
    BP.observe(rig, this.obs);
    return { obs: this.obs, r, term, trunc };
  }
  // what an episode came to (when it ends)
  summary() {
    const m = this.m;
    return { tier: this.tier, str0: this.str0, ret: m.ret, len: this.steps, err: m.errN ? m.errSum / m.errN : NaN, on: m.errN ? m.onN / m.errN : NaN,
      rec: m.recN ? m.recSum / m.recN : NaN, shots: m.shots, fell: m.fell, impact: m.impact, effort: this.steps ? m.effort / this.steps : 0, kg: this.load.gun + this.load.vest + this.load.helmet };
  }
}
module.exports = { Env, TIERS, WEAPONS, DEFAULT_CFG, weapon };

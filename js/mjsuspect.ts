'use strict';
// A suspect's body simulated in MuJoCo (js/mjbody.ts), driving their rig (js/rig.ts). The learned controller's body:
// nothing holds it up but its joints pushing against the floor, the furniture and each other. Shared by the game and
// the gym's Node runner; needs THREE (maths only) and a loaded MuJoCo module (MjSuspect.load).
//
// Each frame (step):
//   - the animation's pose (the rig's bones, as rig.update has just posed them) is read as each joint's target: a
//     ball joint's is its bone's local quaternion, a hinge's its bone's angle about x. The feet are held flat to the
//     floor, and the right wrist turns the gun the last few degrees onto the target, as far as it can.
//   - the motors' torque limits are set by strength and limb damage (rig.limbs), the gun's weight is on the hand,
//     armour on the chest and head, and the off hand holds the forend while they're two-handed.
//   - a controller (rig.ctl: the learned one) can move each joint's target and stiffen or relax muscle groups.
//   - helpers, applied to the hips: training wheels only, off in the game (rig.follow, rig.assist: 0). `follow`
//     moves the body sideways and turns it toward the host's position and facing; `assist` holds it up and upright.
//     Training eases both to nothing: the controller walks the body where the host has the suspect, on its own feet.
//     Even in training they act only while standing (a foot planted, the hips up, the trunk upright).
//   - shots (recoil) and hits are impulses on the gun and the chest.
//   - it steps in fixed 1/240 s steps (4 a frame at 60 fps, 8 per controller decision at 30 Hz), then poses the rig's
//     bones and the gun from the bodies.
import { MjBody } from './mjbody.js';
import { Rig as RigMod } from './rig.js';
import { ReplayEnv } from './replayenv.js';
import { World } from './world.js';

export const MjSuspect = (() => {
  const T = THREE, MB = MjBody;
  const STEP = 1 / 240, D2R = Math.PI / 180;
  let mj: any = null;
  const JOINTS = MB.joints();
  // where each joint's angle and speed sit in MuJoCo's arrays (after the free root's 7 and 6), and its share of the
  // controller's action (a ball 3: a turn of its target, as a rotation vector; a hinge 1)
  { let qa = 7, da = 6, aa = 0; for (const j of JOINTS) { j.qa = qa; j.da = da; j.aa = aa; qa += j.nq; da += j.nv; aa += j.nv; } }
  const NA = JOINTS.reduce((a, j) => a + j.nv, 0); // (33: then 4 muscle-group stiffnesses)
  // per joint: the rig bone it reads its target from (the wrists and ankles have none: worked out below)
  const BONE_OF: Partial<Record<string, (r: Rig) => THREE.Object3D>> = { spine: (r) => r.spine, chest: (r) => r.chest, neck: (r) => r.neck, uarmL: (r) => r.armL.up, farmL: (r) => r.armL.lo, uarmR: (r) => r.armR.up, farmR: (r) => r.armR.lo,
    thighL: (r) => r.legL.th, shinL: (r) => r.legL.sh, thighR: (r) => r.legR.th, shinR: (r) => r.legR.sh };
  // the rig's bones to pose from the bodies (body name -> bone)
  const POSE: [string, (r: Rig) => THREE.Object3D][] = [['pelvis', (r) => r.hips], ['spine', (r) => r.spine], ['chest', (r) => r.chest], ['neck', (r) => r.neck], ['uarmL', (r) => r.armL.up], ['farmL', (r) => r.armL.lo],
    ['uarmR', (r) => r.armR.up], ['farmR', (r) => r.armR.lo], ['thighL', (r) => r.legL.th], ['shinL', (r) => r.legL.sh], ['thighR', (r) => r.legR.th], ['shinR', (r) => r.legR.sh]];
  // muscle groups (for the controller's stiffness): legs, trunk and neck, left arm, right arm
  const GROUP = JOINTS.map((j: any) => (/thigh|shin|foot/.test(j.bone) ? 0 : /spine|chest|neck/.test(j.bone) ? 1 : j.side === 'L' ? 2 : 3));
  // limb damage: which segment's health a joint's motor depends on (rig.limbs)
  const LIMB = JOINTS.map((j: any) => (({ thighL: 'thighL', shinL: 'shinL', footL: 'shinL', thighR: 'thighR', shinR: 'shinR', footR: 'shinR', uarmL: 'uarmL', farmL: 'farmL', handL: 'farmL',
    uarmR: 'uarmR', farmR: 'farmR', handR: 'farmR', spine: 'trunk', chest: 'trunk', neck: 'neck' } as Record<string, string>)[j.bone]));
  const _q = new T.Quaternion(), _q2 = new T.Quaternion(), _e = new T.Euler(), _v = new T.Vector3(), _w = new T.Vector3(), _m = new T.Matrix4(), _m2 = new T.Matrix4();
  const _p = new T.Vector3(), _s = new T.Vector3();
  const quatAt = (a: ArrayLike<number>, i: number, out: THREE.Quaternion) => out.set(a[i * 4 + 1], a[i * 4 + 2], a[i * 4 + 3], a[i * 4]); // (MuJoCo w x y z -> THREE)
  const vecAt = (a: ArrayLike<number>, i: number, out: THREE.Vector3) => out.set(a[i * 3], a[i * 3 + 1], a[i * 3 + 2]);

  // The rig's elbow turns the forearm about its own length as well as bending it (the hand turned to what it holds); the
  // body's elbow only bends. The rig's forearm rotation split as Ry(a) Rx(b) Ry(c), about its length, across, about its
  // length again (the forearm along -y): a goes to the upper arm (turning it about its own length puts the bend in the
  // same plane), b is the elbow's hinge, c the forearm's roll, which the body hasn't got (given back when the bones are
  // posed from it). The elbow and the wrist are where the rig has them either way. (A rig whose forearm only bends: a = c = 0.)
  const _ea = new T.Quaternion(), _eb = new T.Quaternion(), _ey = new T.Vector3(0, 1, 0), _ex = new T.Vector3(1, 0, 0);
  function elbowSplit(lo: THREE.Quaternion) {
    const d = _w.set(0, -1, 0).applyQuaternion(lo); // (the forearm's direction in the upper arm's frame)
    const b = -Math.acos(Math.max(-1, Math.min(1, -d.y))), sb = Math.sin(b);
    const a = Math.abs(sb) > 1e-4 ? Math.atan2(-d.x / sb, -d.z / sb) : 0;
    _ea.setFromAxisAngle(_ey, a).multiply(_eb.setFromAxisAngle(_ex, b)).invert().multiply(lo); // Ry(c), what's left
    const c = 2 * Math.atan2(_ea.y, _ea.w);
    return { a, b, c };
  }
  const ARM_OF: Record<string, 'armL' | 'armR'> = { uarmL: 'armL', uarmR: 'armR', farmL: 'armL', farmR: 'armR' };
  // The rig's hand turns at its wrist (rig.armX.wr) to what it holds, and the gun is held in it; the body's wrist is two
  // hinges, across (x) then sideways (z). The rig's wrist, from the forearm without its roll (elbowSplit c), split as
  // Rx(x) Rz(z) Ry(y): x and z are the hinges' angles, y the hand's turn about its own length, which the body hasn't got
  // (the gun's place in the body's hand allows for it: gunInHand; given back when the bones are posed: pose).
  const _wq = new T.Quaternion(), _we = new T.Euler();
  function wristSplit(arm: { lo: THREE.Object3D; wr?: THREE.Object3D }) {
    if (!arm.wr) return { x: 0, z: 0, y: 0 };
    _wq.setFromAxisAngle(_ey, elbowSplit(arm.lo.quaternion).c).multiply(arm.wr.quaternion);
    _we.setFromQuaternion(_wq, 'XZY');
    return { x: _we.x, z: _we.z, y: _we.y };
  }
  // the gun as it sits in the right hand (where the animation's arms hold it): its pose in the hand's frame, its
  // forend and muzzle in its own, from the rig's animated pose right now (call after rig.update's animation).
  function gunInHand(rig: Rig) {
    const g = rig.gun, gi = rig.gunInfo;
    if (!g || !gi || rig.slung) return null;
    rig.root.updateMatrixWorld(true);
    // the body's hand: the rig's (its wrist's frame, at the forearm's end) without the turn about its length the body hasn't got
    const arm = rig.armR, hand = arm.wr ? _m.copy(arm.wr.matrixWorld).multiply(_m2.makeRotationY(-wristSplit(arm).y))
      : _m.copy(arm.lo.matrixWorld).multiply(_m2.makeTranslation(0, -MB.FARM, 0));
    const rel = _m2.copy(hand).invert().multiply(g.matrixWorld);
    rel.decompose(_p, _q, _s);
    const sc = _s.x, mz = gi.muzzles && gi.muzzles[0];
    // the off hand's hold on it: where the rig puts it (its gunHold: the forend, a foregrip), and the point of the hand that goes there
    const sh = rig.gunHold && rig.gunHold.support, at = sh ? sh.at : _v.set(gi.support[2] - 0.01, gi.support[1], -gi.support[0]);
    const turnL = rig.armL.wr ? wristSplit(rig.armL).y : 0; // (first: it uses the scratch vectors)
    const hp = sh && RigMod.HAND && RigMod.HAND[sh.hold] && rig.armL.wr ? new T.Vector3().copy(RigMod.HAND[sh.hold]).applyAxisAngle(_ey, -turnL) : null;
    return { pos: [_p.x, _p.y, _p.z], quat: [_q.w, _q.x, _q.y, _q.z], kg: rig.load && rig.load.gun != null ? rig.load.gun : 3, pistol: !!gi.pistol,
      support: [at.x * sc, at.y * sc, at.z * sc], palm: hp ? [hp.x, hp.y, hp.z] : null, muzzle: mz ? [mz[2] * sc, mz[1] * sc, -mz[0] * sc] : [0, 0, -0.4 * sc] };
  }
  // a simulated body for this rig, built from where it's standing (the level's boxes around it) and its gun
  function create(rig: Rig, o: any = {}) {
    const gun = gunInHand(rig), boxes = o.boxes || nearBoxes(rig.root.position, 14), map: any = ReplayEnv.Game && ReplayEnv.Game.map;
    const floorY = o.floorY != null ? o.floorY : map && map.world && !o.boxes ? -50 : 0; // (a level's floors are among its solids)
    const model = mj.MjModel.from_xml_string(MB.xml({ scale: rig.scale, timestep: STEP, gun, boxes, floorY }));
    const data = new mj.MjData(model);
    const names = MB.BODIES(!!gun), id: Record<string, number> = Object.fromEntries(names.map((n, i) => [n, i]));
    const sim: any = { model, data, id, gun, nb: names.length, acc: 0,
      target: new Float64Array(JOINTS.length * 4), act: null, fmax: new Float64Array(JOINTS.length), stiff: new Float64Array(JOINTS.length).fill(1), lock: new Uint8Array(JOINTS.length), kicks: [], at: rig.root.position.clone(), helped: 0, n: 0, mass: 0 };
    for (let i = 1; i < model.nbody; i++) sim.mass += model.body_mass[i];
    try { sim.palmL = mj.mj_name2id(model, mj.mjtObj.mjOBJ_SITE.value, 'palmL'); } catch (e) { sim.palmL = -1; }
    reset(rig, sim);
    return sim;
  }
  // What the rig's animation moves that the body's joints can't: its shoulders rolled forward to reach (rig.armX.up's place on
  // the shoulder), and the gun's place in the hand and the off hand's hold on it (gunInHand: the hand's turn about its own
  // length, which the body's wrist hasn't got, changes it). They're put into the model as the animation has them, each step:
  // the body's arms start from where the rig's do, and the gun lies in its hand as the rig's does.
  function follow(rig: Rig, sim: any) {
    const m = sim.model, s = rig.scale, bp = m.body_pos, bq = m.body_quat;
    for (const [b, arm] of [['uarmL', rig.armL], ['uarmR', rig.armR]] as [string, any][]) {
      const i = sim.id[b]; if (i == null) continue;
      bp[i * 3] = (arm.sh.position.x + arm.up.position.x) * s; bp[i * 3 + 1] = (arm.sh.position.y + arm.up.position.y) * s; bp[i * 3 + 2] = (arm.sh.position.z + arm.up.position.z) * s;
    }
    if (!sim.gun || sim.id.gun == null) return;
    const g = gunInHand(rig);
    if (!g) return;
    const i = sim.id.gun;
    bp[i * 3] = g.pos[0]; bp[i * 3 + 1] = g.pos[1]; bp[i * 3 + 2] = g.pos[2];
    bq[i * 4] = g.quat[0]; bq[i * 4 + 1] = g.quat[1]; bq[i * 4 + 2] = g.quat[2]; bq[i * 4 + 3] = g.quat[3];
    if (g.palm && sim.palmL >= 0) { const sp = m.site_pos; sp[sim.palmL * 3] = g.palm[0] * s; sp[sim.palmL * 3 + 1] = g.palm[1] * s; sp[sim.palmL * 3 + 2] = g.palm[2] * s; }
  }
  // The level's solids around p (within r m across, and from 2.5 m below to 3 m above), as boxes ({ cx, cz, hx, hz, y0, h }):
  // what stops a person (js/world.ts: a solid that's move), floors and steps among them, so the model's own floor is put out of
  // the way (floorY). A sloped solid (a hull) is left out: its box would be a block. Runs of equal boxes along x merged (walls are
  // built a cell at a time), so the model stays small.
  function nearBoxes(p: THREE.Vector3, r: number) {
    const map: any = ReplayEnv.Game && ReplayEnv.Game.map, out: any[] = [];
    if (!map || !map.world) return out;
    World.query(map.world, [p.x - r, p.y - 2.5, p.z - r], [p.x + r, p.y + 3, p.z + r], (sd: any) => {
      if (!sd.move || sd.hull) return;
      out.push({ cx: (sd.min[0] + sd.max[0]) / 2, cz: (sd.min[2] + sd.max[2]) / 2, hx: (sd.max[0] - sd.min[0]) / 2, hz: (sd.max[2] - sd.min[2]) / 2, y0: sd.min[1], h: sd.max[1] });
    });
    out.sort((a, b) => a.cz - b.cz || a.y0 - b.y0 || a.cx - b.cx);
    const merged: any[] = [];
    for (const b of out) {
      const q = merged[merged.length - 1];
      if (q && q.cz === b.cz && q.hz === b.hz && q.y0 === b.y0 && q.h === b.h && Math.abs(q.cx + q.hx - (b.cx - b.hx)) < 1e-6) { const x0 = q.cx - q.hx, x1 = b.cx + b.hx; q.cx = (x0 + x1) / 2; q.hx = (x1 - x0) / 2; }
      else merged.push(Object.assign({}, b));
    }
    return merged;
  }
  // put the body where the animation is, still
  function reset(rig: Rig, sim: any) {
    sim.cmd = null; // (the filter starts again from the next action)
    const { model, data } = sim;
    rig.root.updateMatrixWorld(true);
    follow(rig, sim);
    targets(rig, sim, null);
    rig.hips.getWorldPosition(_p); rig.hips.getWorldQuaternion(_q);
    const qp = data.qpos;
    qp[0] = _p.x; qp[1] = _p.y; qp[2] = _p.z; qp[3] = _q.w; qp[4] = _q.x; qp[5] = _q.y; qp[6] = _q.z;
    for (let i = 0; i < JOINTS.length; i++) { const j = JOINTS[i]; for (let c = 0; c < j.nq; c++) qp[j.qa + c] = sim.target[i * 4 + c]; }
    data.qvel.fill(0);
    mj.mj_forward(model, data);
    sim.acc = 0;
  }
  // the animation's pose as joint targets (sim.target: per joint 4 numbers, a ball's quaternion w x y z or a hinge's
  // angle first); the ankles hold the feet flat, the wrist aims
  // The animated pose, as joint targets (the part that doesn't depend on the body: the gym records it as pose clips):
  // into t (per joint 4 numbers: a ball's quaternion w x y z, or a hinge's angle first; wrists and ankles left alone)
  function animated(rig: Rig, t: Float64Array) {
    for (let i = 0; i < JOINTS.length; i++) {
      const j = JOINTS[i], bone = BONE_OF[j.bone], o = i * 4;
      if (!bone) continue;
      const arm = ARM_OF[j.bone], el = arm ? elbowSplit(rig[arm].lo.quaternion) : null;
      if (j.type === 'ball') { const q = el ? _q.copy(bone(rig).quaternion).multiply(_q2.setFromAxisAngle(_ey, el.a)) : bone(rig).quaternion; t[o] = q.w; t[o + 1] = q.x; t[o + 2] = q.y; t[o + 3] = q.z; continue; }
      if (el) { t[o] = Math.max(j.lo * D2R, Math.min(j.hi * D2R, el.b)); continue; }
      _e.setFromQuaternion(bone(rig).quaternion, 'XYZ'); t[o] = Math.max(j.lo * D2R, Math.min(j.hi * D2R, (_e as any)[j.axis]));
    }
    return t;
  }
  function targets(rig: Rig, sim: any, aimAt: THREE.Vector3 | null) {
    const t = sim.target, d = sim.data;
    animated(rig, t);
    for (let i = 0; i < JOINTS.length; i++) {
      const j = JOINTS[i], bone = BONE_OF[j.bone], o = i * 4;
      if (bone) continue;
      if (j.bone.startsWith('foot')) {
        // flat on the floor: the foot's orientation is the root's yaw, whatever the shin is doing
        quatAt(d.xquat, sim.id['shin' + j.side], _q).invert().multiply(_q2.setFromAxisAngle(_v.set(0, 1, 0), rig.root.rotation.y));
        _e.setFromQuaternion(_q, 'XYZ'); t[o] = (_e as any)[j.axis];
      } else { const w = wristSplit(j.side === 'L' ? rig.armL : rig.armR); t[o] = j.axis === 'x' ? w.x : j.axis === 'z' ? w.z : 0; } // (a wrist: as the animation turns it, or aiming, below)
      t[o] = Math.max(j.lo * D2R, Math.min(j.hi * D2R, t[o]));
    }
    // a broken leg (shin or thigh under 0.3) can't take weight: the knee gives (its target bends and the controller can't
    // straighten it); a broken arm just hangs (its motors are as weak as it is: muscles)
    const L = rig.limbs;
    for (const sd of ['L', 'R']) {
      const kn = KNEE[sd], broken = L && Math.min(L['shin' + sd] == null ? 1 : L['shin' + sd], L['thigh' + sd] == null ? 1 : L['thigh' + sd]) < 0.3;
      sim.lock[kn] = broken ? 1 : 0;
      if (broken) t[kn * 4] = Math.min(t[kn * 4], -1.1);
    }
    // the gun hand: turn the gun onto the target, within the wrist's reach
    if (aimAt && sim.gun && rig.gunAimW! > 0.05) {
      const ix = WRIST_X, iz = ix + 1, gb = sim.id.gun, hb = sim.id.handR, qp = d.qpos;
      const bore = _v.set(0, 0, -1).applyQuaternion(quatAt(d.xquat, gb, _q)), mz = vecAt(d.xpos, gb, _w);
      const want = _p.subVectors(aimAt, mz).normalize();
      quatAt(d.xquat, hb, _q2).invert();
      const b2 = bore.applyQuaternion(_q2), w2 = want.applyQuaternion(_q2);
      const pitch = Math.atan2(b2.y * w2.z - b2.z * w2.y, b2.y * w2.y + b2.z * w2.z), yaw = Math.atan2(b2.x * w2.y - b2.y * w2.x, b2.x * w2.x + b2.y * w2.y);
      const jx = JOINTS[ix], jz = JOINTS[iz];
      t[ix * 4] = Math.max(jx.lo * D2R, Math.min(jx.hi * D2R, qp[jx.qa] + pitch * rig.gunAimW!));
      t[iz * 4] = Math.max(jz.lo * D2R, Math.min(jz.hi * D2R, qp[jz.qa] + yaw * rig.gunAimW!));
    }
  }
  const WRIST_X = JOINTS.findIndex((j) => j.name === 'handR_x'), KNEE: Record<string, number> = { L: JOINTS.findIndex((j) => j.name === 'shinL_x'), R: JOINTS.findIndex((j) => j.name === 'shinR_x') };
  // How much of their torque strength leaves them, by muscle group: not a straight line to nothing. Legs and trunk
  // are about full from 0.6, 59% at 0.4, 37% at 0.3 (struggling to stay up: the game's collapse point) and too weak
  // to stand below 0.2; arms keep more (65% at 0.35: a pistol can still come up). The GPU gym has the same curve.
  const smooth = (a: number, b: number, x: number) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  function strengthOf(str: number, group: number) { return group >= 2 ? 0.3 + 0.7 * smooth(0.1, 0.6, str) : 0.15 + 0.85 * smooth(0.15, 0.6, str); }
  // what the person can do: every joint's torque limit by strength and limb damage; the controller's stiffness (it can
  // stiffen or relax a muscle group's spring, 0.5x to 2x, within the torque it has); the joints' damping (MuJoCo's own, so the
  // integrator takes it implicitly: done by hand, between the light pelvis and the stiff hips, it shakes itself apart)
  function muscles(rig: Rig, sim: any, str: number) {
    const L = rig.limbs || {}, act = sim.cmd, dd = sim.model.dof_damping;
    for (let i = 0; i < JOINTS.length; i++) {
      const j = JOINTS[i], hv = L[LIMB[i]], h = hv == null ? 1 : Math.max(0.02, hv < 0.3 ? hv * 0.5 : hv);
      sim.fmax[i] = j.f * strengthOf(str, GROUP[i]) * h;
      sim.stiff[i] = act ? Math.pow(2, Math.max(-1, Math.min(1, act[NA + GROUP[i]]))) : 1;
      for (let c = 0; c < j.nv; c++) dd[j.da + c] = j.kv; // (the same whatever the stiffness: the GPU gym can't vary it per body)
    }
  }
  // the joints' motors (each step): a torque toward the target (moved by the controller's action), plus what it takes
  // to hold the body as it is against gravity (MuJoCo's bias forces from the last step), within the torque the joint
  // has: a weak arm can't hold a heavy gun up. (Damping: the joint's own; see muscles.)
  const _qt = new T.Quaternion(), _qc = new T.Quaternion(), _rv = new T.Vector3(), _qa = new T.Quaternion();
  function motors(sim: any) {
    const d = sim.data, qp = d.qpos, qf = d.qfrc_applied, qb = d.qfrc_bias, act = sim.cmd, t = sim.target;
    for (let i = 0; i < JOINTS.length; i++) {
      const j = JOINTS[i], cap = sim.fmax[i], kp = j.kp * sim.stiff[i];
      if (j.type === 'hinge') {
        const want = t[i * 4] + (act && !sim.lock[i] ? Math.max(-1, Math.min(1, act[j.aa])) * OFFJ[i] : 0);
        const tq = kp * (Math.max(j.lo * D2R, Math.min(j.hi * D2R, want)) - qp[j.qa]) + qb[j.da];
        qf[j.da] = Math.max(-cap, Math.min(cap, tq));
        continue;
      }
      _qt.set(t[i * 4 + 1], t[i * 4 + 2], t[i * 4 + 3], t[i * 4]);
      if (act) {
        _rv.set(act[j.aa], act[j.aa + 1], act[j.aa + 2]).clampScalar(-1, 1).multiplyScalar(OFFJ[i]);
        const a = _rv.length();
        if (a > 1e-9) _qt.multiply(_qa.setFromAxisAngle(_rv.multiplyScalar(1 / a), a));
      }
      _qc.set(qp[j.qa + 1], qp[j.qa + 2], qp[j.qa + 3], qp[j.qa]);
      const e = _qc.invert().multiply(_qt); // (the turn still to go, in the joint's own frame)
      if (e.w < 0) { e.x = -e.x; e.y = -e.y; e.z = -e.z; e.w = -e.w; }
      const sn = Math.hypot(e.x, e.y, e.z), ang = 2 * Math.atan2(sn, e.w), k = sn > 1e-9 ? ang / sn : 2;
      let tx = kp * e.x * k + qb[j.da], ty = kp * e.y * k + qb[j.da + 1], tz = kp * e.z * k + qb[j.da + 2];
      const tl = Math.hypot(tx, ty, tz);
      if (tl > cap) { tx *= cap / tl; ty *= cap / tl; tz *= cap / tl; }
      qf[j.da] = tx; qf[j.da + 1] = ty; qf[j.da + 2] = tz;
    }
  }
  // how often the controller decides (every EVERY steps: 8, 30 Hz; 4, 60 Hz) and how its actions are smoothed into the
  // muscles' commands (a low-pass filter, time constant FILT s; 0: none), as its weights say (meta.rate, meta.filt: the
  // GPU gym's --rate and --filt). The controller sees its own last action, sim.act; the muscles get sim.cmd.
  let EVERY = 8, FILT = 0;
  function setRate(rate?: number, filt?: number) { EVERY = rate === 60 ? 4 : 8; FILT = filt && filt > 0 ? filt : 0; }
  function command(sim: any) {
    const a = sim.act, cl = (v: number) => (v < -1 ? -1 : v > 1 ? 1 : v);
    if (!a) { sim.cmd = null; return; }
    if (!sim.cmd || sim.cmd.length !== a.length) { sim.cmd = Float32Array.from(a, cl); return; } // (from the first action)
    const al = FILT > 0 ? Math.exp(-EVERY * STEP / FILT) : 0;
    for (let i = 0; i < a.length; i++) sim.cmd[i] = al * sim.cmd[i] + (1 - al) * cl(a[i]);
  }
  const OFF = 0.35; // how far (rad) the controller can move a joint's target off the animation's
  // (a joint may go further, for a controller trained to step or to reach: its weights say how far for each kind of
  // joint, meta.off, { thigh: rad, shin, spine, chest, neck, uarm, farm, hand, foot }; meta.legOff for the legs alone
  // from the first of them; the GPU gym's cfg off. 0.35 for every joint a controller doesn't say)
  const OFFJ = new Float64Array(JOINTS.length).fill(OFF);
  function setOffsets(o: any) {
    for (let i = 0; i < JOINTS.length; i++) { const v = o && o[JOINTS[i].bone.replace(/[LR]$/, '')]; OFFJ[i] = v > 0 ? v : OFF; }
  }
  function offsetsOf(meta: any) {
    if (!meta) return null;
    return meta.off || (meta.legOff ? { thigh: meta.legOff, shin: meta.legOff } : null);
  }
  // One frame: dt of the game's time. aimAt: what they're aiming at (or null); str: strength 0..1.
  function step(rig: Rig, sim: any, dt: number, str: number, aimAt: THREE.Vector3 | null, o: any = {}) {
    const { model, data } = sim;
    if (!rig.hips) return;
    // the host teleported them (the animation's hips jumped over 1.5 m in a frame): start again at the pose. (Never
    // because the body fell behind the animation: a body that's down stays down.)
    rig.hips.getWorldPosition(_p);
    if (sim.lastHips && sim.lastHips.distanceTo(_p) > 1.5 * rig.scale) { reset(rig, sim); sim.resets = (sim.resets || 0) + 1; }
    sim.lastHips = (sim.lastHips || new T.Vector3()).copy(_p);
    const hipsAt = _p.clone(), hipsQ = rig.hips.getWorldQuaternion(new T.Quaternion());
    sim.hipsAt = hipsAt; sim.hipsQ = hipsQ; // (the animation's hips: the helpers pull toward them, the controller sees them)
    // where the host has had them lately (the controller sees how they're moving and turning: js/mjpolicy.js)
    sim.clock = (sim.clock || 0) + dt;
    (sim.trail || (sim.trail = [])).push({ t: sim.clock, h: hipsAt.clone(), x: rig.root.position.x, z: rig.root.position.z, y: rig.root.rotation.y });
    if (sim.trail.length > 8) sim.trail.shift();
    rig.root.updateMatrixWorld(true);
    follow(rig, sim);
    targets(rig, sim, aimAt);
    muscles(rig, sim, str);
    // two hands on the gun: the off hand on the forend, while they have the strength (or never, with a pistol)
    const eqa = data.eq_active;
    if (sim.gun && eqa && eqa.length) eqa[0] = !sim.gun.pistol && (rig.braceW || 0) < 0.5 && !(rig.limbs && Math.min(rig.limbs.uarmL == null ? 1 : rig.limbs.uarmL, rig.limbs.farmL == null ? 1 : rig.limbs.farmL) < 0.3) ? 1 : 0;
    sim.grounded = standing(sim); // (once a frame: the bindings copy the contact list on every look)
    sim.acc = Math.min(sim.acc + dt, 0.1);
    while (sim.acc >= STEP - 1e-9) {
      sim.acc -= STEP;
      // the controller: a new action every 8 steps (30 Hz) or 4 (60 Hz), filtered into the muscles' commands
      if (rig.ctl && sim.n % EVERY === 0) { sim.act = rig.ctl(rig, sim) || sim.act; command(sim); }
      motors(sim);
      helpers(rig, sim, hipsAt, hipsQ, o);
      // shots and hits: impulses for one step
      for (const kq of sim.kicks) { const b = kq.body * 6; for (let i = 0; i < 6; i++) data.xfrc_applied[b + i] += kq.w[i]; }
      mj.mj_step(model, data);
      for (const kq of sim.kicks) { const b = kq.body * 6; for (let i = 0; i < 6; i++) data.xfrc_applied[b + i] -= kq.w[i]; }
      sim.kicks.length = 0;
      sim.n++;
    }
    mj.mj_kinematics(model, data); // (after a step the bodies' places are from before it: brought up to date, for the bones and the controller)
    pose(rig, sim);
  }
  // the helpers on the hips (see the top): sideways follow, and the training-wheel support. And the armour's weight:
  // the vest on the chest, the helmet on the head (the gun's is in the model).
  function helpers(rig: Rig, sim: any, at: THREE.Vector3, q: THREE.Quaternion, o: any) {
    const { data, id } = sim, xf = data.xfrc_applied, b = id.pelvis * 6, M = sim.mass, g = 9.81, L = rig.load || {};
    xf[b] = xf[b + 1] = xf[b + 2] = xf[b + 3] = xf[b + 4] = xf[b + 5] = 0;
    xf[id.chest * 6 + 1] = -(L.vest || 0) * g; xf[id.neck * 6 + 1] = -(L.helmet || 0) * g;
    if (!sim.grounded) return;
    const follow = o.follow == null ? (rig.follow || 0) : o.follow, assist = o.assist == null ? (rig.assist || 0) : o.assist; // (both training wheels: 0 in the game)
    const px = data.xpos[id.pelvis * 3], py = data.xpos[id.pelvis * 3 + 1], pz = data.xpos[id.pelvis * 3 + 2];
    const v = data.qvel; // (root: linear velocity in the world frame, then angular in the body's)
    let used = 0;
    if (follow > 0) { // sideways, as far as friction lets stepping push (about 0.6 g)
      let fx = (at.x - px) * 900 - v[0] * 160, fz = (at.z - pz) * 900 - v[2] * 160;
      const cap = 0.6 * M * g * follow, l = Math.hypot(fx, fz);
      if (l > cap) { fx *= cap / l; fz *= cap / l; }
      xf[b] += fx; xf[b + 2] += fz; used += l / (M * g);
      if (py < 0.5) sim.downHelp = (sim.downHelp || 0) + Math.min(l, cap) * STEP; // (diagnostic: should stay 0: no push on a body that's down)
      // and turning on the spot (stepping round, too): a twist about the vertical toward the facing the host gave them
      quatAt(data.xquat, id.pelvis, _q2);
      const f1 = _v.set(0, 0, -1).applyQuaternion(_q2), f2 = _w.set(0, 0, -1).applyQuaternion(q);
      let dy = Math.atan2(-f2.x, -f2.z) - Math.atan2(-f1.x, -f1.z);
      dy = Math.atan2(Math.sin(dy), Math.cos(dy));
      const wy = _p.set(v[3], v[4], v[5]).applyQuaternion(_q2).y;
      xf[b + 4] += Math.max(-180, Math.min(180, dy * 700 - wy * 90)) * follow;
    }
    if (assist > 0) { // up to the animated height, and upright, within a share of their weight
      let fy = (at.y - py) * 2500 - v[1] * 300;
      fy = Math.max(-0.5 * M * g * assist, Math.min(1.2 * M * g * assist, fy));
      xf[b + 1] += fy;
      // upright: the hips turned toward the animation's, as a torque
      quatAt(data.xquat, id.pelvis, _q2);
      const e = _q.copy(q).multiply(_q2.invert()); if (e.w < 0) { e.x = -e.x; e.y = -e.y; e.z = -e.z; e.w = -e.w; }
      const ang = 2 * Math.acos(Math.min(1, e.w)), sn = Math.sqrt(Math.max(1e-12, 1 - e.w * e.w));
      const k = 900 * assist, kd = 90 * assist, cap = 400 * assist;
      let tx = (e.x / sn) * ang * k, ty = (e.y / sn) * ang * k, tz = (e.z / sn) * ang * k;
      quatAt(data.xquat, id.pelvis, _q2); _w.set(v[3], v[4], v[5]).applyQuaternion(_q2); // (angular velocity in the world frame)
      tx -= _w.x * kd; ty -= _w.y * kd; tz -= _w.z * kd;
      const tl = Math.hypot(tx, ty, tz); if (tl > cap) { tx *= cap / tl; ty *= cap / tl; tz *= cap / tl; }
      xf[b + 3] += tx; xf[b + 4] += ty; xf[b + 5] += tz;
      used += Math.abs(fy) / (M * g) + tl / 400;
    }
    sim.helped += used * STEP;
  }
  // are they standing: a foot planted on something (the floor or a box), the hips up, the trunk upright? (the only
  // time the helpers act: they stand in for stepping, and nobody steps lying down)
  function standing(sim: any) {
    const { data, model, id } = sim, n = data.ncon;
    if (!n || data.xpos[id.pelvis * 3 + 1] < 0.5) return false;
    quatAt(data.xquat, id.pelvis, _q);
    if (_v.set(0, 1, 0).applyQuaternion(_q).y < 0.5) return false;
    const want = new Set([id.footL, id.footR]);
    const cs = data.contact;
    let hit = false;
    for (let i = 0; i < n && !hit; i++) { const c = cs.get(i); if (want.has(model.geom_bodyid[c.geom1]) || want.has(model.geom_bodyid[c.geom2])) hit = true; c.delete && c.delete(); }
    cs.delete && cs.delete();
    return hit;
  }
  // the rig's bones from the bodies; the gun from the gun body
  function pose(rig: Rig, sim: any) {
    const { data, id } = sim;
    rig.root.updateMatrixWorld(true);
    const roll = { farmL: elbowSplit(rig.armL.lo.quaternion).c, farmR: elbowSplit(rig.armR.lo.quaternion).c } as Record<string, number>; // (the animation's, given back)
    const turn = { L: wristSplit(rig.armL).y, R: wristSplit(rig.armR).y } as Record<string, number>;
    for (const [name, bone] of POSE) {
      const bn = bone(rig), b = id[name];
      quatAt(data.xquat, b, _q);
      if (name === 'pelvis') { vecAt(data.xpos, b, _p); bn.parent!.worldToLocal(_p); bn.position.copy(_p); }
      bn.parent!.getWorldQuaternion(_q2).invert();
      bn.quaternion.copy(_q2.multiply(_q));
      if (roll[name]) bn.quaternion.multiply(_q2.setFromAxisAngle(_ey, roll[name]));
      bn.updateMatrixWorld(true);
    }
    // the hands: as the body's are, with the turn about their length it hasn't got
    for (const sd of ['L', 'R']) {
      const wr = (sd === 'L' ? rig.armL : rig.armR).wr;
      if (!wr || id['hand' + sd] == null) continue;
      quatAt(data.xquat, id['hand' + sd], _q).multiply(_q2.setFromAxisAngle(_ey, turn[sd]));
      wr.parent!.getWorldQuaternion(_q2).invert();
      wr.quaternion.copy(_q2.multiply(_q)); wr.updateMatrixWorld(true);
    }
    rig.head.quaternion.identity(); rig.head.updateMatrixWorld(true);
    const g = rig.gun;
    if (g && sim.gun && !rig.slung) {
      quatAt(data.xquat, id.gun, _q); vecAt(data.xpos, id.gun, _p);
      _m.compose(_p, _q, _s.setScalar(rig.scale));
      _m2.copy(g.parent!.matrixWorld).invert().multiply(_m).decompose(g.position, g.quaternion, g.scale);
      g.updateMatrixWorld(true);
    }
  }
  // a shot: the gun kicks up and back (deg: the host's kickOf), for one step
  function recoil(rig: Rig, sim: any, deg: number) {
    if (!sim.gun) return;
    const { data, id } = sim, gb = id.gun;
    quatAt(data.xquat, gb, _q);
    const back = _v.set(0, 0, 1).applyQuaternion(_q), side = _w.set(1, 0, 0).applyQuaternion(_q);
    const J = deg * 0.9, F = J / STEP / 40, Tq = deg * 0.12 / STEP / 40; // (an impulse over one step: N and N m)
    sim.kicks.push({ body: gb, w: [back.x * F, back.y * F, back.z * F, side.x * Tq, side.y * Tq, side.z * Tq] });
  }
  // a hit: a shove to the chest the way the round travelled (dir, world)
  function hit(rig: Rig, sim: any, dir: THREE.Vector3, k = 1) {
    const F = 22 * k / STEP / 4;
    sim.kicks.push({ body: sim.id.chest, w: [dir.x * F, dir.y * F * 0.3, dir.z * F, 0, 0, 0] });
  }
  function dispose(sim: any) { try { sim.data.delete(); sim.model.delete(); } catch (e) { /* ignore */ } }
  async function load(loader: () => Promise<any>) {
    if (mj) return mj;
    mj = await loader();
    return mj;
  }
  const api = { strengthOf, load, create, reset, step, recoil, hit, pose, dispose, gunInHand, nearBoxes, animated, BONE_OF, JOINTS, GROUP, OFF, setOffsets, offsetsOf, setRate, STEP, NA, ACT: NA + 4, get mj() { return mj; }, set mj(v: any) { mj = v; } };
  return api;
})();

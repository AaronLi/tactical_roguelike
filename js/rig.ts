'use strict';
import { Callsigns } from './callsigns.js';
import { EntShadows } from './entshadows.js';
import { SHIELDS } from './data.js';
import { Gear } from './gear.js';
import { GunModels } from './gunmodels.js';
import { Headgear } from './headgear.js';
import { Humans } from './humans.js';
import { Level } from './level.js';
import { LevelView } from './levelview.js';
import { Gunsmith } from './parts.js';
import { ReplayEnv } from './replayenv.js';
import { Sim } from './sim.js';
import { SpaceData } from './spacedata.js';
import { Stickers } from './stickers.js';
import { U as G_U } from './util.js';
import { VMAnim } from './vmanim.js';
import { World } from './world.js';
import { GunRig } from './gunrig.js';
// (ReplayEnv.Footsteps is read, not imported, and its guards mean it: the export worker does not load it, and its figures stride and step without it)
export const Rig = (() => {
  const T = THREE;
  const UP = new T.Vector3(0, 1, 0);
  const _a = new T.Vector3(), _b = new T.Vector3(), _c = new T.Vector3(), _d = new T.Vector3(), _e = new T.Vector3();
  const _q = new T.Quaternion(), _q2 = new T.Quaternion(), _m = new T.Matrix4();

  // limb proportions (metres at scale 1)
  const THIGH = 0.44, SHIN = 0.44, UARM = 0.29, FARM = 0.27;
  const HIP_H = 0.95, CROUCH_H = 0.58;

  let debug = false;
  try { debug = new URLSearchParams(location.search).has('hitboxes'); } catch (e) { /* ignore */ }

  // A world matrix read fresh: o's own chain brought up to date (its ancestors and it, as localToWorld does), not its subtree. What
  // the solve reads off the scene graph partway through a pose; the renderer brings every matrix up to date before drawing.
  // Worked out only when something's changed: each object keeps (WC) what its world matrix was made from (its position, turn and scale,
  // or its matrix when it sets its own; and its parent's world matrix's version), and is made again (as three makes it: updateMatrix,
  // then parent's world times its own) only when that's different, its version then a new one. So a chain read twenty times in a pose
  // is worked out once, and read the rest of the time by comparing ten numbers an object. The same numbers as three's own refresh.
  type WC = { v: number; pv: number; l: Float64Array };
  let WVER = 1;
  function wc(o: THREE.Object3D): number {
    const p = o.parent, pv = p ? wc(p) : 0, oo = o as THREE.Object3D & { __wc?: WC };
    let c = oo.__wc, same = !!c && c.pv === pv;
    const auto = o.matrixAutoUpdate;
    if (same) {
      const l = c!.l;
      if (auto) { const a = o.position, q = o.quaternion, sc = o.scale; same = l[0] === a.x && l[1] === a.y && l[2] === a.z && l[3] === q.x && l[4] === q.y && l[5] === q.z && l[6] === q.w && l[7] === sc.x && l[8] === sc.y && l[9] === sc.z; }
      else { const e = o.matrix.elements; for (let i = 0; i < 16; i++) if (l[i] !== e[i]) { same = false; break; } }
    }
    if (same) return c!.v;
    if (auto) o.updateMatrix();
    if (o.matrixWorldAutoUpdate) { if (p) o.matrixWorld.multiplyMatrices(p.matrixWorld, o.matrix); else o.matrixWorld.copy(o.matrix); }
    if (!c) c = oo.__wc = { v: 0, pv: 0, l: new Float64Array(16) };
    const l = c.l;
    if (auto) { const a = o.position, q = o.quaternion, sc = o.scale; l[0] = a.x; l[1] = a.y; l[2] = a.z; l[3] = q.x; l[4] = q.y; l[5] = q.z; l[6] = q.w; l[7] = sc.x; l[8] = sc.y; l[9] = sc.z; }
    else l.set(o.matrix.elements);
    c.pv = pv; c.v = ++WVER;
    return c.v;
  }
  const wf = (o: THREE.Object3D) => { wc(o); return o.matrixWorld; };
  const w2l = (o: THREE.Object3D, v: THREE.Vector3) => { wc(o); return o.worldToLocal(v); };
  const _wp = new T.Vector3(), _ws = new T.Vector3();
  const wpos = (o: THREE.Object3D, v: THREE.Vector3) => { wc(o); return v.setFromMatrixPosition(o.matrixWorld); };
  const wquat = (o: THREE.Object3D, q: THREE.Quaternion) => { wc(o); o.matrixWorld.decompose(_wp, q, _ws); return q; };
  const l2w = (o: THREE.Object3D, v: THREE.Vector3) => { wc(o); return v.applyMatrix4(o.matrixWorld); };
  // Rotate a bone (whose length runs down its local -Y) so it points from a to b in world space,
  // with its local X along `side` (keeps limb twist stable).
  function aimBone(bone: THREE.Object3D, a: THREE.Vector3, b: THREE.Vector3, side: THREE.Vector3) {
    const y = _d.subVectors(a, b).normalize();                 // bone's +Y points back toward its parent joint
    const z = _e.crossVectors(side, y).normalize();
    const x = _c.crossVectors(y, z);
    _m.makeBasis(x, y, z);
    _q.setFromRotationMatrix(_m);
    wquat(bone.parent!, _q2).invert();
    bone.quaternion.copy(_q2.multiply(_q));

  }
  // Several objects' world matrices brought up to date at once, each of them and each of their ancestors once, top down: what
  // o.localToWorld does for one (three's updateWorldMatrix(true, false): the same per-object update, up the chain from the scene)
  // without walking a shared chain again for every bone read off it. After it, v.applyMatrix4(o.matrixWorld) is l2w(o, v),
  // exactly. (a pose read at sixteen or twenty-two points: sample, ragdollInit, hitboxes)
  const _frOrder: THREE.Object3D[] = [], _frSeen = new Set<THREE.Object3D>(), _frChain: THREE.Object3D[] = [];
  function fresh(objs: THREE.Object3D[]) {
    _frOrder.length = 0; _frSeen.clear();
    for (const o of objs) {
      _frChain.length = 0;
      for (let n: THREE.Object3D | null = o; n && !_frSeen.has(n); n = n.parent) _frChain.push(n);
      for (let i = _frChain.length - 1; i >= 0; i--) { _frSeen.add(_frChain[i]); _frOrder.push(_frChain[i]); }
    }
    for (const n of _frOrder) wc(n);
  }
  const atW = (o: THREE.Object3D, x: number, y: number, z: number) => new T.Vector3(x, y, z).applyMatrix4(o.matrixWorld);
  // A body's skinned pieces (skin, hair, clothes, each piece of armour: some twenty) are culled together, by a sphere round the body:
  // CULL_R (times the body's scale) about the hips, as they are after the frame's pose, put on every piece each frame in its own
  // space (its parent's: the body, or the head). three tests it against each camera that draws them, the shadows' too, so a body
  // out of sight is drawn by none of them, and one whose shadow falls in sight still casts it. Standing, crouched, prone, on a
  // ladder, limp: nothing of a body is further than about a metre from its hips. (Before, never culled: every body every frame.)
  const CULL_R = 1.6, _cw = new T.Vector3(), _cl = new T.Vector3(), _ci = new T.Matrix4();
  function cullSphere(rig: Rig) {
    const h = rig.hips || rig.root;
    if (!h) return;
    fresh([h, ...(rig.body ? [rig.body] : []), ...(rig.head ? [rig.head] : [])]); // (update refreshes only what it reads: these, now)
    _cw.setFromMatrixPosition(h.matrixWorld);
    for (const par of [rig.body, rig.head]) {
      if (!par) continue;
      _cl.copy(_cw).applyMatrix4(_ci.copy(par.matrixWorld).invert());
      const r = (CULL_R * rig.scale) / (par.matrixWorld.getMaxScaleOnAxis() || 1);
      for (const m of par.children as THREE.Mesh[]) {
        if (!(m as THREE.SkinnedMesh).isSkinnedMesh || !m.userData.shared) continue;
        const sm = m as THREE.SkinnedMesh, sp = sm.boundingSphere || (sm.boundingSphere = new T.Sphere());
        sp.center.copy(_cl); sp.radius = r;
      }
    }
  }
  // Two-bone IK: place upper/lower so the end reaches `target`, bending toward `pole`.
  // (an arm's wrist goes straight with it: whatever turned the hand to something it held, gripHand, does so again after. An arm's
  // bones are turned so their x is the elbow's hinge the way a body's arm has it at rest, its inside to -z: an elbow bends the other way
  // to a knee, and with the other sign a body's upper arm and forearm would each be turned half round in its skin)
  function ik(upper: THREE.Object3D, lower: THREE.Object3D, l1: number, l2: number, target: THREE.Vector3, pole: THREE.Vector3) {
    if (lower.userData.wr) lower.userData.wr.quaternion.identity();
    const A = wpos(upper, _a);
    const D = _b.subVectors(target, A);
    const dist = G_U.clamp(D.length(), 0.01, (l1 + l2) * 0.999);
    const dir = D.normalize();
    const cosA = G_U.clamp((l1 * l1 + dist * dist - l2 * l2) / (2 * l1 * dist), -1, 1);
    const sinA = Math.sqrt(1 - cosA * cosA);
    const toPole = new T.Vector3().subVectors(pole, A);
    const bend = toPole.sub(dir.clone().multiplyScalar(toPole.dot(dir))).normalize();
    const elbow = A.clone().addScaledVector(dir, l1 * cosA).addScaledVector(bend, l1 * sinA);
    const end = A.clone().addScaledVector(dir, dist);
    const side = new T.Vector3().crossVectors(dir, bend).normalize();
    if (lower.userData.wr) side.negate();
    aimBone(upper, A, elbow, side);
    aimBone(lower, elbow, end, side);
  }

  function joint(parent: THREE.Object3D, x: number, y: number, z: number) { const j = new T.Group(); j.position.set(x, y, z); parent.add(j); return j; }

  // Clothing palettes. Suspects wear street clothes (a share in balaclavas); civilians wear brighter,
  // everyday clothes with faces and hair showing — telling the two apart is the job.
  const PAL = {
    hoodie: [0x2b2b2d, 0x3c4a5a, 0x5a3a2a, 0x2f4a3a, 0x5e5e60, 0x4a2f48, 0x1f2a3a],
    shirt: [0xd9d9d6, 0x9ec5e8, 0xe8c79e, 0xb84a4a, 0x6aa86a, 0xe0d050, 0xd88fb0, 0x8fa3d8],
    pants: [0x2b3550, 0x3a3a3c, 0x4a4030, 0x3b4a66, 0x6b5b45],
    skin: [0x8a6a52, 0xc89a78, 0x5a3e2c, 0xe0b896, 0xa47458],
    hair: [0x1c1612, 0x3b2a1a, 0x6b4a2a, 0xa08060, 0x2a2a2a],
  };

  // ---------------------------------------------------------------- an officer's kit, as worn
  // k: { helmet, face, carrier, plate, sh (shoulder armour), gr (pelvis armour), cp (pouches on the carrier), belt, lg (leg
  // armour), bp (on the belt), pack, ifak } (gear ids, or flags). Each piece the body's own, made on it in Blender (models/characters/kit_armour.py,
  // kit_head.py) and skinned to its bones; pouches laid on their surface; night vision, the pack and the IFAK built here in the head's,
  // the chest's and the hips' frames: x right, y up, -z the front.
  // An officer's own look (the main menu), and what they wear if they haven't picked; a look from anywhere (the network),
  // known options and colours only (js/sim.ts: the host's simulation cleans what it's told with the same)
  const OFFICER_LOOK = Sim.OFFICER_LOOK, LOOKS = Sim.LOOKS;
  const cleanLook = (l: Record<string, any>) => Sim.cleanLook(l);
  const KIT_COL = (d: any) => (!d ? 0x2e3236 : /Sable|Paragon/.test(d.brand || '') ? 0x5a5240 : /Kestrel|Vantage/.test(d.brand || '') ? 0x4d5639 : 0x2e3236);
  const kitMat = new Map();
  // a pouch's MOLLE footprint (columns, rows) and its boxes ([w, h, d, x, y, z, colour] in its frame: x across, y up, z out from the
  // surface it's on), with what's in it showing: magazines' tops out of a mag pouch, a med pouch's red tab, a dump pouch full or rolled
  const POUCH_DEF: Record<string, { mw: number; mh: number }> = { p: { mw: 1, mh: 1 }, r: { mw: 1, mh: 1 }, R: { mw: 1, mh: 2 }, T: { mw: 2, mh: 2 }, d: { mw: 2, mh: 1 }, m: { mw: 1, mh: 1 } };
  const MAG_C = 0x1b1c1e, shade = (c: number, k: number) => (Math.round(((c >> 16) & 255) * k) << 16) | (Math.round(((c >> 8) & 255) * k) << 8) | Math.round((c & 255) * k); // (a pouch a shade off its carrier)
  function pouchBoxes(code: string, n: number, c: number): number[][] {
    const out: number[][] = [], mag = (x: number, top: number, z: number, w = 0.056, d = 0.022) => out.push([w, 0.03, d, x, top + 0.012, z, MAG_C]);
    if (code === 'p') for (const [i, x] of [-0.019, 0.019].entries()) { out.push([0.034, 0.075, 0.03, x, 0.005, 0.015, c]); if (i < n) mag(x, 0.042, 0.015, 0.026, 0.017); else out.push([0.036, 0.018, 0.032, x, 0.04, 0.016, c]); }
    else if (code === 'R') { out.push([0.07, 0.17, 0.062, 0, -0.03, 0.031, c]); for (let i = 0; i < 2; i++) if (i < n) mag(0, 0.055, 0.016 + i * 0.03); if (!n) out.push([0.074, 0.025, 0.064, 0, 0.05, 0.032, c]); }
    else if (code === 'T') { out.push([0.15, 0.17, 0.045, 0, -0.03, 0.022, c]); for (let i = 0; i < 3; i++) if (i < n) mag(-0.048 + i * 0.048, 0.055, 0.022, 0.042); }
    else if (code === 'm') { out.push([0.075, 0.1, 0.055, 0, 0, 0.028, c]); out.push([0.03, 0.03, 0.004, 0, 0.012, 0.057, 0xa02a24]); }
    else if (code === 'd') { if (n) out.push([0.15, 0.1, 0.06, 0, -0.005, 0.03, c]); else out.push([0.15, 0.04, 0.03, 0, 0.03, 0.015, c]); }
    else { out.push([0.068, 0.105, 0.04, 0, 0, 0.02, c]); if (n) mag(0, 0.052, 0.02); else out.push([0.072, 0.025, 0.042, 0, 0.045, 0.021, c]); }
    return out;
  }
  // the outer surface of a piece of the body's own kit round the trunk at height y (its model's space: up y, the front +z), every
  // SURF_STEP degrees from behind round by the left (-180..180): rays from outside in, the first face met (null where it isn't there)
  const SURF_STEP = 1, surfCache = new WeakMap<THREE.BufferGeometry, Map<number, ({ p: THREE.Vector3; n: THREE.Vector3 } | null)[]>>(), _rc = new T.Raycaster();
  function surface(geo: THREE.BufferGeometry, y: number) {
    let m = surfCache.get(geo); if (!m) surfCache.set(geo, (m = new Map()));
    let pts = m.get(y);
    if (!pts) {
      const mesh = new T.Mesh(geo, new T.MeshBasicMaterial({ side: T.DoubleSide })); pts = [];
      for (let a = -180; a <= 180; a += SURF_STEP) {
        const r = (a * Math.PI) / 180, d = new T.Vector3(-Math.sin(r), 0, -Math.cos(r));
        _rc.set(new T.Vector3(Math.sin(r) * 0.8, y, Math.cos(r) * 0.8), d); _rc.far = 0.8;
        const h = _rc.intersectObject(mesh, false)[0];
        pts.push(h ? { p: h.point.clone(), n: d.clone().negate() } : null);
      }
      (mesh.material as THREE.Material).dispose(); m.set(y, pts);
    }
    return pts;
  }
  const MOLLE_Y: Record<string, number> = { pc: 1.225, heavy: 1.215, wrap: 1.105, recon: 1.285 }; // (the carriers' MOLLE: its top row's middle, model space: models/characters/kit_armour.py)
  const BELT_A = [78, 104, 130, 156, 180, -156, -130, -104]; // (a belt's columns round it: the right hip, round the back, to the left; the holster's at the left hip)
  const KM = (c: number, o?: Record<string, any>) => { const key = c + JSON.stringify(o || {}); if (!kitMat.has(key)) kitMat.set(key, new T.MeshLambertMaterial(Object.assign({ color: c }, o || {}))); return kitMat.get(key); };
  const PACK: Record<string, string> = { 'k.sling': 'sling', 'k.assault': 'assault', 'k.ruck': 'ruck' };
  // the body's own pack for what's worn (models/characters/kit_armour.py): clear of a plate carrier's back bag (c) or not
  const packMesh = (pd: any, cd: any) => 'kitpack' + (PACK[pd.id] || 'assault') + (cd && !cd.thin && cd.id !== 'c.recon' ? 'c' : '');
  // the name patch, high on the back (rig.callsign: { id: their animal, name }): on the backpack if they wear
  // one, else on the carrier, else on the shirt
  function backPatch(rig: Rig, k: any) {
    const cs = rig.callsign;
    if (!cs || !Callsigns) return;
    const D = (id: any) => (id && Gear && Gear.DEFS[id]) || null, cd = D(k && k.carrier), pd = D(k && k.pack);
    let y = 0.22, z = 0.128;
    const m = new T.Mesh(new T.PlaneGeometry(0.2, 0.05), new T.MeshLambertMaterial({ map: Callsigns.backTex(cs.id, cs.name) }));
    // on a pack: on its back face, near its top (where the body's own pack is: its outermost, model space y up, the back -z)
    const pp = pd && rig.hPart && rig.hPart[packMesh(pd, cd)], hb = pp && rig.hBone && rig.hBone('chest');
    if (pd) {
      if (!pp || !hb) return;
      const g = pp.geo; if (!g.boundingBox) g.computeBoundingBox();
      const bb = g.boundingBox!, v = new T.Vector3(0, bb.max.y - 0.06, bb.min.z - 0.003);
      rig.root.updateMatrixWorld(true); rig.chest.add(m); m.position.copy(rig.chest.worldToLocal(v.applyMatrix4(hb.inv).applyMatrix4(hb.b.matrixWorld)));
      rig.kitParts.push(m); return;
    }
    if (cd && cd.thin) z = 0.126;
    else if (cd && cd.id !== 'c.recon') { y = 0.2; z = ((cd.id === 'c.heavy' ? 0.3 : 0.27) + (k.plate ? 0.03 : 0)) / 2 + 0.003; }
    m.position.set(0, y, z);
    rig.chest.add(m); fitPart(rig, rig.chest, m); rig.kitParts.push(m);
  }
  // a callsign with "thicc" in it: a fuller seat to the trousers, behind the pelvis and under the belt and the kit at the back
  function setSeat(rig: Rig) {
    const on = !!(rig.callsign && /thicc/i.test(rig.callsign.name));
    if (!!rig.seat === on) return;
    if (rig.seat) { for (const m of rig.seat) { rig.hips.remove(m); m.geometry.dispose(); } rig.seat = null; return; }
    rig.seat = [-1, 1].map((x) => {
      const m = new T.Mesh(new T.SphereGeometry(0.1, 14, 10), rig.pantsM);
      m.position.set(x * 0.068, -0.075, 0.075); m.scale.set(1, 0.9, 1.1); rig.hips.add(m);
      return m;
    });
  }
  // Warm bodies, for a thermal channel (js/render.ts _heatPass): the body's and the kit's meshes on the heat layer too, drawn
  // warm there (not what's carried in the hands: a gun's as cold as the room). Every body there is: live (a mannequin's cold).
  const live = new Set<Rig>();
  function heatMark(o: THREE.Object3D, skip?: THREE.Object3D | null) {
    if (o === skip) return;
    if ((o as THREE.Mesh).isMesh) o.layers.enable(3); // (js/render.ts HEAT_LAYER: the video's worker has no R)
    for (const c of o.children) heatMark(c, skip);
  }
  // ---------------------------------------------------------------- the body (js/humans.ts), and the fit of what's worn on it
  // What's worn was made for the old figure of boxes and tubes: a chest 0.19 across (half) and 0.115 deep, hips 0.15 by 0.105.
  // A body's own measure (js/humandata.ts fit) over those is how much wider, and how much further forward and back, each thing
  // on the chest and the hips sits and is; on a limb, how much thicker.
  function fitOf(d: HumanDef) {
    const F = d.fit;
    return { cx: F.chest[0] / 0.19, cf: F.chest[1] / 0.125, cb: F.chest[2] / 0.125, hx: (0.65 * F.belt[0] + 0.35 * F.pelvis[0]) / 0.15, hf: F.belt[1] / 0.105, hb: F.belt[2] / 0.105, px: F.pelvis[0] / 0.16, pf: F.pelvis[1] / 0.1, pb: F.pelvis[2] / 0.1,
      // the anatomy's segments (js/ballistics.ts segs: the old figure's shapes) on this body: each scaled by k about its bone and moved by o.
      // The head's is lower and a little smaller (the old one's top was 0.236 over the neck's joint, a body's is 0.19); the trunk's are as
      // wide and deep as this body's, their middle where its is (a chest stands forward of the spine's line); a limb's as thick.
      seg: ((): Record<string, { k: number; o: number[] }> => {
        const mid = (a: number[]) => ({ k: 1, o: [0, 0, (a[2] - a[1]) / 2] }); // (the trunk's: only moved, to where this body's middle is: their shapes are its own, below)
        const head = { k: 0.94, o: [0, 0.19 - 0.236 * 0.94, -0.004] }, L = (k: number) => ({ k, o: [0, 0, 0] });
        return { cranium: head, jaw: head, neck: { k: 1, o: [0, 0, 0.012] }, chest: { k: 1, o: [0, -0.035, (F.chest[2] - F.chest[1]) / 2] }, abdomen: mid(F.belt), pelvis: mid(F.pelvis), // (the chest as much lower as a body's shoulders are)
          uarm: L(1.12 * F.arm), farm: L(1.05 * F.fore), thigh: L(1.12 * F.thigh), shin: L(1.07 * F.calf) };
      })(),
      // the trunk's segments in this body's own shape (js/ballistics.ts segs(rig)): half-widths bottom and top, depth over width, and how
      // much wider and deeper than the old figure's (0.19 by 0.115 at the chest, 0.15 by 0.105 at the waist) its organs are spread
      shape: ((): Record<string, { rx0: number; rx1: number; kz: number; wx: number; dz: number }> => {
        const D = (a: number[]) => (a[1] + a[2]) / 2, S = (a: number[], w0: number, d0: number, r0: number, r1: number) => ({ rx0: r0, rx1: r1, kz: D(a) / Math.max(r0, r1), wx: a[0] / w0, dz: D(a) / d0 });
        return { chest: S(F.chest, 0.19, 0.115, F.chest[0] * 0.94, F.chest[0]), abdomen: S(F.belt, 0.15, 0.105, F.belt[0], F.belt[0] * 0.97), pelvis: S(F.pelvis, 0.165, 0.105, F.pelvis[0] * 0.9, F.belt[0]) };
      })(),
      // the hit capsules' radii (hitboxes): head, chest, abdomen, upper arm, forearm, thigh, shin
      hbR: [0.12, F.chest[0] + 0.018, Math.max(F.belt[0], F.pelvis[0] * 0.9) + 0.005, 0.066 * F.arm, 0.055 * F.fore, 0.099 * F.thigh, 0.074 * F.calf],
      delt: 1.05 * F.delt, arm: 1.12 * F.arm, fore: 1.05 * F.fore, thx: 1.07 * F.thigh, thz: 1.18 * F.thigh, shx: 1.05 * F.calf, shz: 1.1 * F.calf, chestF: F.chest[1] };
  }
  // a thing on the chest, the hips or a limb, moved and stretched to the body's fit (a box, a tube: across and in depth; a
  // turned thing, or a group, is only moved)
  function fitPart(rig: Rig, parent: THREE.Object3D, m: THREE.Object3D) {
    const f = rig.fit; if (!f) return;
    let sx = 1, zf = 1, zb = 1;
    if (parent === rig.chest) { sx = f.cx; zf = f.cf; zb = f.cb; m.position.y -= 0.035; } // (and as much lower as a body's shoulders are)
    else if (parent === rig.spine) { sx = f.hx; zf = f.hf; zb = f.hb; } // (the belly: as the waist)
    else if (parent === rig.hips) { if (m.position.y < 0.03) { sx = f.px; zf = f.pf; zb = f.pb; } else { sx = f.hx; zf = f.hf; zb = f.hb; } } // (under the belt: the pelvis and the seat, fuller than the waist)
    else if (parent === rig.armL.sh || parent === rig.armR.sh) { sx = zf = zb = f.delt; m.position.y *= 0.7; }
    else if (parent === rig.armL.up || parent === rig.armR.up) sx = zf = zb = f.arm;
    else if (parent === rig.armL.lo || parent === rig.armR.lo) sx = zf = zb = f.fore;
    else if (parent === rig.legL.th || parent === rig.legR.th) { sx = f.thx; zf = zb = f.thz; }
    else if (parent === rig.legL.sh || parent === rig.legR.sh) { sx = f.shx; zf = zb = f.shz; }
    else return;
    const g = (z: number) => z * (z < 0 ? zf : zb), geo = (m as THREE.Mesh).geometry;
    m.position.x *= sx;
    if (!geo || m.rotation.x || m.rotation.y || m.rotation.z) { m.position.z = g(m.position.z); return; }
    if (!geo.boundingBox) geo.computeBoundingBox();
    const bb = geo.boundingBox!, lo = m.position.z + bb.min.z * m.scale.z, hi = m.position.z + bb.max.z * m.scale.z;
    m.scale.x *= sx;
    if (hi - lo > 1e-4) { const k = (g(hi) - g(lo)) / (hi - lo); m.position.z = g(lo) - bb.min.z * m.scale.z * k; m.scale.z *= k; } else m.position.z = g(m.position.z);
  }
  // The body put on: each bone of the model set in the joint it follows (rig.hJoint), where it is when that joint is at the
  // model's rest (rig.hRest: the joints as made, the arms 40 degrees out), so the skin goes wherever the animation takes the
  // joints. The model's file faces +z, y up: turned about to face the rig's -z. The old figure's own pieces (rig.prims) go.
  const TURN = new T.Matrix4().makeRotationY(Math.PI), ID4 = new T.Matrix4();
  // ---------------------------------------------------------------- the hands
  // A body's hand rides its wrist (arm.wr, at the forearm's end): in the wrist's frame the fingers run down -y from the knuckles, the palm
  // faces -x on the right hand (+x on the left) and the thumb is to -z. All in the right hand's terms here (the left's is its mirror in x).
  // The wrist turns the hand to what it holds (gripHand); its fingers' bones (three a finger, three for the thumb: js/humans.ts) close round
  // it as far as rig.curl says (poseFingers).
  const HAND_GRIP = new T.Vector3(-0.031, -0.092, -0.006); // the closed hand's hold: a grip's axis runs across the palm here, under the knuckles, a grip's half-width off the palm's face (-0.016)
  const HAND_PALM = new T.Vector3(-0.017, -0.062, -0.006); // the middle of the palm's face
  const CURL_REST = 0.2; // (a hand at rest: a little closed)
  const WRIST = new T.Vector3(); // (a hand turned about the wrist, where the arm put it)
  // How far each knuckle bends with the hand fully closed (rad, from the hand out): a finger's round a grip, the thumb's across it
  const BEND = { finger: [-1.2, -1.5, -0.9], thumb: [0.3, 0.6, 0.6] }; // (a finger closes about its bones' -x, the thumb about its +x: both toward the palm, on either hand)
  // The low ready (the gun lowered): where the grip goes (the chest's frame) and how far the muzzle's down and turned across the body to
  // the left (rad), a long gun's and a handgun's; where the elbows bend toward (the chest's frame); how far a wrist may bend before the
  // hand stops short of the hold (the right one turning the gun with it: gripHand). Found by a search for the pose that keeps the wrists within 40 degrees of straight, the forearms' turn and
  // the elbows where an arm has them, the muzzle 30 degrees down and the left hand on the forend, on an AK, an M4, an MP5, a pump, a bolt
  // rifle, a pistol and a revolver
  const LOW = { rifle: new T.Vector3(0.04, -0.18, -0.16), rifleTurn: [-0.85, 0.85], pistol: new T.Vector3(0.05, -0.25, -0.34), pistolTurn: [-0.55, 0.2],
    poleR: new T.Vector3(0.7, -0.5, 0.2), poleL: new T.Vector3(-0.4, -0.6, 0.3), wrist: 40 * Math.PI / 180 };
  const AIM_POLE_R = new T.Vector3(0.6, -0.2, 0.4), AIM_POLE_L = new T.Vector3(-0.6, -0.3, 0.2);
  // The fingers closed by rig.curl (the right hand's then the left's): each knuckle turned about its bone's x (BEND) from the bone's rest on the
  // hand (rig.fingers: each finger's bones, their rest in the wrist's frame and each one's on the one before)
  const _fx = new T.Matrix4(), _fm = new T.Matrix4();
  function poseFingers(rig: Rig) {
    for (const f of rig.fingers) {
      const c = rig.curl[f.hand], a = f.thumb ? BEND.thumb : BEND.finger;
      _fm.copy(f.rest[0]).multiply(_fx.makeRotationX(a[0] * c));
      for (let k = 0; k < 3; k++) {
        if (k) _fm.multiply(f.step[k]).multiply(_fx.makeRotationX(a[k] * c));
        f.bones[k].matrix.copy(_fm); f.bones[k].matrixWorldNeedsUpdate = true;
      }
    }
  }
  // An arm's hand on something held: the wrist put where the hand's point `H` (wrist frame, the right hand's terms) lands on `at`, the
  // palm facing `N` and the fingers running along `F` (world; F needn't be square to N), the elbow toward `pole`; the hand closed by
  // `curl`. w (0..1): how far the wrist turns to it (0: straight on the forearm, as the arm alone would have it).
  const _hq = new T.Quaternion(), _hq2 = new T.Quaternion(), _hm = new T.Matrix4(), _hx = new T.Vector3(), _hy = new T.Vector3(), _hz = new T.Vector3(), _hh = new T.Vector3(), _ht = new T.Vector3();
  // max: how far the wrist may bend (rad); past it the hand stays that far round from the forearm, and what it's turned off what was
  // asked (world) is returned, for what it holds to turn with it about the wrist (null: nothing)
  function gripHand(rig: Rig, arm: RigArm, at: THREE.Vector3, N: THREE.Vector3, F: THREE.Vector3, pole: THREE.Vector3, H: THREE.Vector3, curl: number, w = 1, max = Math.PI): THREE.Quaternion | null {
    const side = arm === rig.armR ? 1 : -1, s = rig.scale;
    _hx.copy(N).multiplyScalar(-side);
    _hy.copy(F).addScaledVector(_hx, -F.dot(_hx));
    if (_hy.lengthSq() < 1e-8) _hy.set(0, -1, 0).applyQuaternion(wquat(arm.lo, _hq2)).negate(); // (F along N: the fingers on along the forearm)
    _hy.normalize().negate();
    _hz.crossVectors(_hx, _hy);
    const Q = _hq.setFromRotationMatrix(_hm.makeBasis(_hx, _hy, _hz));
    const hp = _hh.set(H.x * side, H.y, H.z).multiplyScalar(s);
    for (let pass = 0; pass < (w < 1 ? 2 : 1); pass++) { // (part-way: once to find the forearm, again with the hand turned only that far from it)
      const q = pass ? wquat(arm.lo, _hq2).slerp(Q, w) : Q;
      ik(arm.up, arm.lo, UARM * s, FARM * s, _ht.copy(hp).applyQuaternion(q).negate().add(at), pole);
    }
    const q = w < 1 ? wquat(arm.lo, new T.Quaternion()).slerp(Q, w) : Q.clone();
    // the turn about the forearm's own length is the forearm's (it turns the hand palm-down or palm-up); the wrist only bends
    const rel = wquat(arm.lo, _hq2).invert().multiply(q), tw = new T.Quaternion(0, rel.y, 0, rel.w);
    if (tw.lengthSq() < 1e-8) tw.identity(); else tw.normalize();
    arm.lo.quaternion.multiply(tw);
    arm.wr.quaternion.copy(tw.clone().invert().multiply(rel));
    const bend = 2 * Math.acos(Math.min(1, Math.abs(arm.wr.quaternion.w)));
    let off: THREE.Quaternion | null = null;
    if (bend > max) {
      arm.wr.quaternion.slerp(_hI, 1 - max / bend);

      off = wquat(arm.wr, new T.Quaternion()).multiply(q.invert());
    }

    rig.curl[side > 0 ? 0 : 1] = curl;
    return off;
  }
  const _hI = new T.Quaternion();
  // a hand eased onto something by w (0..1): from where its palm is now to `on`, turned that far to it (gripHand, HAND_PALM)
  function palmTo(rig: Rig, arm: RigArm, on: THREE.Vector3, N: THREE.Vector3, F: THREE.Vector3, pole: THREE.Vector3, curl: number, w: number) {
    const cur = l2w(arm.wr, new T.Vector3(HAND_PALM.x * (arm === rig.armR ? 1 : -1), HAND_PALM.y, HAND_PALM.z));
    const c0 = rig.curl[arm === rig.armR ? 0 : 1];
    gripHand(rig, arm, cur.lerp(on, w), N, F, pole, HAND_PALM, c0 + (curl - c0) * w, w);
  }
  function attachHuman(rig: Rig) {
    const parts = rig.human && Humans.get(rig.human);
    if (!parts || rig.humanOn || !live.has(rig)) return;
    rig.humanOn = true;
    for (const m of rig.prims as THREE.Mesh[]) { if (m.parent) m.parent.remove(m); m.geometry.dispose(); }
    rig.prims = [];
    const bones = new Map<string, THREE.Bone>(), skels = new Map<THREE.Matrix4[], THREE.Skeleton>();
    const boneOf = (name: string, inv: THREE.Matrix4) => {
      let b = bones.get(name);
      if (!b) {
        const j = (rig.hJoint[name] || rig.hJoint[name.replace(/^(thumb|index|middle|ring|pinky)\d/, 'hand')] || rig.hips) as THREE.Object3D; // (a finger's bones ride the hand)
        b = new T.Bone(); b.matrixAutoUpdate = false;
        b.matrix.copy(rig.hRest.get(j)).invert().multiply(TURN).multiply(_m.copy(inv).invert());
        j.add(b); bones.set(name, b);
      }
      return b;
    };
    rig.hairMesh = null;
    const skin = (p: HumanPart, mat: THREE.Material) => {
      let sk = skels.get(p.inv);
      if (!sk) { sk = new T.Skeleton(p.bones.map((n: string, i: number) => boneOf(n, p.inv[i])), p.inv); skels.set(p.inv, sk); }
      const sm = new T.SkinnedMesh(p.geo, mat);
      sm.userData.shared = true; // (its geometry is every such body's: where it's drawn is the joints' affair, not its own place's. Culled by a sphere round the body, cullSphere)
      sm.bind(sk, ID4);
      return sm;
    };
    // the body armour made on this body (models/characters/kit_armour.py: kit*): not worn yet, each to be put on by setKit, skinned as the body is
    rig.hKit = {}; rig.hPart = {};
    for (const p of parts) if (p.mat.startsWith('kit')) { rig.hKit[p.mat] = (m: THREE.Material) => skin(p, m); rig.hPart[p.mat] = p; }
    // a bone of the body's, and its inverse bind (from the model space a piece is made in to the bone's): what a pouch is laid on
    // a cap or a bandana, on this body's own head (off under a helmet: setKit)
    rig.headWorn = [];
    const hw = rig.headWear;
    if (hw) for (const [k, c] of [['kitcap', hw.cap], ['kitbandana', hw.bandana]] as [string, number | null][]) if (c != null && rig.hKit[k]) { const m = rig.hKit[k](KM(c)); m.visible = !(rig.kit && rig.kit.helmet); rig.body.add(m); heatMark(m); rig.headWorn.push(m); }
    rig.hBone = (name: string) => { for (const p of parts) { const i = p.bones.indexOf(name); if (i >= 0) return { b: boneOf(name, p.inv[i]), inv: p.inv[i] }; } return null; };
    for (const p of parts) {
      if (p.mat.startsWith('kit')) continue;
      const mat = rig.hMat(p.mat, p.color);
      if (!mat) continue;
      const sm = skin(p, mat);
      (p.head ? rig.head : rig.body).add(sm);
      heatMark(sm);
      if (p.mat === 'hair') { rig.hairMesh = sm; sm.visible = !rig.hatOn; }
    }
    // each finger's bones, to be closed (poseFingers): the model's left hand is the rig's right
    for (const [S, hand] of [['L', 0], ['R', 1]] as [string, number][]) for (const f of ['thumb', 'index', 'middle', 'ring', 'pinky']) {
      const bs = [1, 2, 3].map((k) => bones.get(f + k + S));
      if (bs.some((b) => !b)) continue;
      const rest = bs.map((b) => b!.matrix.clone());
      rig.fingers.push({ hand, thumb: f === 'thumb', bones: bs as THREE.Bone[], rest, step: rest.map((m, k) => k ? rest[k - 1].clone().invert().multiply(m) : m) });
    }
    poseFingers(rig);
    if (rig.kit && rig.hKit.kitpc) { rig.kitKey = null; setKit(rig, rig.kit); } // (what's worn, again: on this body's own armour now)
  }
  function setKit(rig: Rig, k: any) {
    rig.nvWant = k && k.nd ? 1 : 0; // (night vision flipped down or up: animated in update, not a new model)
    const key = JSON.stringify(Object.assign({}, k || {}, { nd: 0 })) + (rig.callsign ? '|' + rig.callsign.id + '|' + rig.callsign.name : '');
    if (rig.kitKey === key) return;
    rig.kitKey = key; rig.kit = k;
    for (const m of rig.kitParts as THREE.Mesh[]) { if (m.parent) m.parent.remove(m); if (m.geometry && !m.userData.shared) m.geometry.dispose(); }
    rig.kitParts = []; kitHitboxes(rig); // (nothing worn to be struck, till it is)
    rig.nvPivot = null; rig.nvLit = [];
    backPatch(rig, k);
    if (!k) return;
    const D = (id: any) => (id && Gear && Gear.DEFS[id]) || null;
    let part: string | null = null; // (which piece of kit the parts being made are: the hangar shows each on its own)
    const add = (parent: THREE.Object3D, m: THREE.Object3D, x: number, y: number, z: number) => { m.position.set(x, y, z); m.userData.part = part; parent.add(m); fitPart(rig, parent, m); rig.kitParts.push(m); return m; };
    const Hd = rig.hat || rig.head; // (the head's things: on the hat, which is the head's fit)
    // a piece of the body's own armour (made on it in Blender, skinned to its bones), shown in colour c. Nothing's drawn until the body's
    // in (its file still loading): setKit runs again when it is (attachHuman)
    const HK = rig.hKit && rig.hKit.kitpc ? rig.hKit : null;
    // MOLLE: what's mounted on a carrier or a belt (k.cq, k.bq: [kind, column, row, things in it] each; without them, k.cp or k.bp rifle
    // pouches in a row), each pouch on the surface of the body's own carrier or belt where its column is: across the carrier's front from
    // the middle out (a column a 7.5 cm of it), round the belt from the right hip back and on round (BELT_A, clear of the holster's hip)
    const slots = (q: any, n: number, d: any): any[] => {
      if (q) return q;
      const iss = (d && d.pouches) || [];
      if (iss.length === (n || 0)) return iss.map(([pid, x, y]: any) => [({ 'q.pistol': 'p', 'q.rifle2': 'R', 'q.rifle3': 'T', 'q.dump': 'd', 'q.med': 'm' } as Record<string, string>)[pid] || 'r', x, y, 1]);
      const w = d && d.molle ? d.molle[0] : 4;
      return Array.from({ length: Math.min(n || 0, 8) }, (_, i) => ['r', i % w, Math.floor(i / w), 1]);
    };
    const molle = (mesh: string, bone: string, y0: number, list: any[], c: number, angles: number[] | null) => {
      const p = rig.hPart && rig.hPart[mesh], B = rig.hBone && rig.hBone(bone);
      if (!p || !B || !list.length) return;
      const pts = surface(p.geo, y0), at = (a: number) => { const i = Math.max(0, Math.min(pts.length - 2, Math.floor((a + 180) / SURF_STEP))), f = (a + 180) / SURF_STEP - i, A = pts[i], Bq = pts[i + 1]; return A && Bq ? { p: A.p.clone().lerp(Bq.p, f), n: A.n.clone().lerp(Bq.n, f).normalize() } : A || Bq; };
      // the angle round the trunk that's s along the surface from its front (the carrier's columns: by the distance across it)
      const arcAt = (s: number) => { let a = 0, d = 0; const dir = Math.sign(s); let prev = at(0); while (prev && Math.abs(a) < 170) { const nx = at(a + dir * 1); if (!nx) break; const step = nx.p.distanceTo(prev.p); if (d + step >= Math.abs(s)) return a + dir * ((Math.abs(s) - d) / Math.max(step, 1e-6)); d += step; a += dir; prev = nx; } return a; };
      const cols = list.reduce((w: number, e: any) => Math.max(w, e[1] + 1), 0), DEF = (c2: string) => POUCH_DEF[c2] || POUCH_DEF.r;
      const W = angles ? 0 : Math.max(cols, ...(list.map((e: any) => e[1] + DEF(e[0]).mw)));
      for (const [code, x, y, n] of list) {
        const D = DEF(code), cx = x + (D.mw - 1) / 2;
        const a = angles ? (D.mw > 1 ? (angles[Math.min(x, angles.length - 1)] + angles[Math.min(x + 1, angles.length - 1)]) / 2 : angles[Math.min(x, angles.length - 1)]) : arcAt((cx - (W - 1) / 2) * 0.075);
        const s = at(a);
        if (!s) continue;
        // the pouch's frame in the model's space: across (t), up, out from the surface (n); its top a little under the row's line
        const up = new T.Vector3(0, 1, 0), nn = s.n.clone(); nn.y = 0; nn.normalize(); const t = up.clone().cross(nn);
        const F = new T.Matrix4().makeBasis(t, up, nn).setPosition(s.p.clone().addScaledVector(up, -(y + (D.mh - 1) / 2) * 0.1 - (angles ? 0.045 : 0)));
        const L = B.inv.clone().multiply(F);
        for (const [w, h, d, bx, by, bz, col] of pouchBoxes(code, n || 0, c)) {
          const m = new T.Mesh(new T.BoxGeometry(w, h, d), KM(col)), M = L.clone().multiply(new T.Matrix4().makeTranslation(bx, by, bz));
          M.decompose(m.position, m.quaternion, m.scale); m.userData.part = part; B.b.add(m); rig.kitParts.push(m);
        }
      }
    };
    const own = (name: string, c: number, o?: Record<string, any>) => { const f = HK && HK[name]; if (!f) return null; const m = f(KM(c, o)); m.userData.part = part; rig.body.add(m); rig.kitParts.push(m); return m; };
    // the helmet: its cut and colour by model; rails and a night-vision mount on the modern ones
    const hd = D(k.helmet);
    part = 'helmet';
    rig.hatOn = !!hd || !rig.hairShown;
    for (const m of rig.headWorn || []) m.visible = !hd;
    if (rig.hairMesh) rig.hairMesh.visible = !rig.hatOn;
    const putHd = (m: THREE.Object3D) => add(Hd, m, m.position.x, m.position.y, m.position.z);
    // the body's own helmet (models/characters/kit_head.py: its shell, rails, shroud, loop panels...) with the chinstrap
    const HELM: Record<string, string> = { 'h.bump': 'bump', 'h.fast': 'fast', 'h.ach': 'ach', 'h.rifle': 'rifle' }, hk = hd && HK && HK['kithelm' + HELM[hd.id]] ? HELM[hd.id] : null;
    if (hd && hk) { own('kithelm' + hk, k.hc || Headgear.MODELS[hd.id].col); own('kitstrap', 0x18191a); }
    // on the helmet's mount: a mandible round the jaw, or a shield over the face
    const fd = D(k.face);
    part = 'face';
    if (fd && hd && hk) {
      if (fd.id === 'f.mandible') { own('kitmandible', k.hc ? shade(k.hc, 0.9) : 0x50575e); own('kitmandarms' + (Headgear.MODELS[hd.id].cut === 'high' ? 'high' : 'mid'), 0x3c4248); }
      else { const rifle = fd.id === 'f.rifle'; own(rifle ? 'kitshieldrifle' : 'kitshield', rifle ? 0x3e4e56 : 0x8aaaba, { transparent: true, opacity: rifle ? 0.72 : 0.38, depthWrite: false }); own('kitshieldframe', 0x1c1e20); }
    }
    // night vision on its shroud: down in front of the eyes or swung up (nvK: as far as it's got, kept through a rebuild)
    const nd = D(k.nv);
    part = 'nvg';
    if (nd && hk) {
      // (on the body's own helmet: hung from its mount, where the model has it (kitnv*), in the head's frame)
      let hinge: THREE.Vector3 | null = null;
      const ap = hk && rig.hPart && rig.hPart['kitnv' + hk], hb = ap && rig.hBone && rig.hBone('head');
      if (ap && hb) {
        const pa = ap.geo.getAttribute('position'), v = new T.Vector3(); for (let i = 0; i < pa.count; i++) v.add(new T.Vector3().fromBufferAttribute(pa, i)); v.divideScalar(pa.count);
        rig.root.updateMatrixWorld(true); hinge = Hd.worldToLocal(v.applyMatrix4(hb.inv).applyMatrix4(hb.b.matrixWorld));
      }
      const nv = Headgear.nvg(nd.id, hd.id, KM, putHd, hinge);
      rig.nvPivot = nv.pivot; rig.nvLit = nv.lit;
      if (rig.nvK == null) rig.nvK = rig.nvWant;
      nvPose(rig);
    }
    // the carrier: a soft vest, a slick plate carrier, a chest rig, or a full carrier with its pouches
    const cd = D(k.carrier), cc = k.cc || KIT_COL(cd); // (k.cc: the armour in one colour, js/loadout.ts COLOURS)
    part = 'carrier';
    if (cd && HK) {
      // the body's own: a soft vest, the full wrap, a plate carrier, the heavy armour or a chest rig; its plate's outline, its pouches; the heavy armour's
      // pads, groin flap and thigh panels unless something else is worn there
      const key = cd.thin ? 'soft' : cd.id === 'c.heavy' ? 'heavy' : cd.id === 'c.wrap' ? 'wrap' : cd.id === 'c.recon' ? 'recon' : 'pc', col = cd.thin ? k.cc || cd.col : cc;
      own('kit' + key, col);
      if (k.plate && !cd.thin) { part = 'plate'; own('kitplate' + key, col); part = 'carrier'; }
      if (key !== 'soft') molle('kit' + key, 'chest', MOLLE_Y[key], slots(k.cq, k.cp, cd), shade(cc, 0.8), null);
      if (key === 'heavy') { if (!k.sh) own('kitdelt', cc); if (!k.gr) { own('kitgflap', cc); own('kitgplate', 0x3d4044); } if (!k.lg) own('kitthigh', cc); }
    }
    // what's mounted on the carrier and belt, on the limbs they cover: pads and caps round the top of each arm, a panel or a
    // wrap at the hips, panels, wraps and guards down the legs (each where its protection is: js/ballistics.ts covers)
    const sd = D(k.sh);
    part = 'shoulder';
    if (sd && HK) {
      const c = k.cc || KIT_COL(sd);
      if (sd.id === 's.plate') own('kitshcap', 0x4a4438); else own('kitdelt', c);
      if (sd.id !== 's.deltoid') own('kitaxil', c);
    }
    const gd = D(k.gr);
    part = 'groin';
    if (gd && HK) {
      const c = k.cc || (KIT_COL(gd) === 0x2e3236 ? 0x34383c : KIT_COL(gd));
      if (gd.id === 'g.pelvis') own('kitpelvis', c); else own('kitgflap', c);
      if (gd.id === 'g.plate') own('kitgplate', 0x3d4044);
    }
    const ld = D(k.lg);
    part = 'legs';
    if (ld && HK) {
      const c = k.cc || (KIT_COL(ld) === 0x2e3236 ? 0x34383c : KIT_COL(ld));
      if (ld.id === 'l.thigh') own('kitthigh', c);
      if (ld.id === 'l.wrap' || ld.id === 'l.full') own('kitlegwrap', c);
      if (ld.id === 'l.shin' || ld.id === 'l.full') own('kitshin', 0x4a4f55);
    }
    // the belt and what's on it; the IFAK at the back
    const bd = D(k.belt);
    part = 'belt';
    if (bd && HK) {
      const bc = bd.id === 'b.war' ? 0x3b3528 : 0x232527;
      own(bd.id === 'b.duty' ? 'kitbelt' : 'kitbeltwide', bc);
      molle(bd.id === 'b.duty' ? 'kitbelt' : 'kitbeltwide', 'hips', 1.0, slots(k.bq, k.bp, bd), bd.id === 'b.war' ? 0x3b3528 : 0x2b2d2a, BELT_A);
    }
    part = 'ifak';
    if (k.ifak && HK) own(bd ? 'kitifakb' : 'kitifak', 0x7a2420);
    // the backpack, by size, and its shoulder straps (over a plate carrier's, or not)
    const pd = D(k.pack);
    part = 'pack';
    if (pd && HK) { const pm = packMesh(pd, cd); own(pm, KIT_COL(pd)); own('kitpackstrap' + (pm.endsWith('c') ? 'c' : ''), 0x23251f); }
    for (const m of rig.kitParts) heatMark(m);
    kitHitboxes(rig);
  }
  // the night vision as far down as it's got (nvK 1: down, the eyepieces lit once it's there)
  function nvPose(rig: Rig) {
    if (!rig.nvPivot) return;
    const k = rig.nvK || 0, e = k * k * (3 - 2 * k);
    rig.nvPivot.rotation.x = (1 - e) * Headgear.NV_UP;
    for (const m of rig.nvLit || []) m.visible = k > 0.97;
  }
  // A suspect's armour (ARMORS ids) as the gear an officer would wear: the same models for the same kit
  function armourKit(vest: string, helmet: string, armored: boolean, face?: any, ex?: any) {
    const V = ({ soft2: ['c.lite', 0, 0], soft: ['c.ghost', 0, 0], steel: ['c.patrol', 1, 2], ceramic: ['c.assault', 1, 3], assault: ['c.heavy', 1, 2] } as Record<string, (string | number)[]>)[vest] || (armored ? ['c.heavy', 1, 2] : null);
    const H = ({ ach: 'h.ach', riflehelm: 'h.rifle', visor: 'h.rifle' } as Record<string, string>)[helmet] || (armored ? 'h.rifle' : 0);
    const X = (kind: string) => (ex || []).find((id: string) => Gear.DEFS[id] && Gear.DEFS[id].kind === kind) || 0;
    return { helmet: H, face: helmet === 'visor' ? 'f.shield' : (H && face) || 0, carrier: V ? V[0] : 0, plate: V ? V[1] : 0, sh: X('shoulder'), gr: X('groin'), cp: V ? V[2] : 0, belt: armored ? 'b.battle' : 0, lg: X('legs'), bp: armored ? 2 : 0, pack: 0, ifak: 0 };
  }
  function create(o: any) {
    // whose body (js/humans.ts): its height is a scale of the whole figure, on top of the character's own
    const hid: string | null = Humans ? Humans.pick(o) : null, hdef = hid ? Humans.def(hid) : null;
    const s = (o.scale || 1) * (hdef ? hdef.scale : 1), style = o.style || 'tactical';
    let seed = (o.seed || Math.floor(Math.random() * 1e6)) >>> 0;
    const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const pick = (a: any[]) => a[Math.floor(rnd() * a.length)];
    const L = (c: number) => new T.MeshLambertMaterial({ color: c });
    // ---- what they're wearing: a look { top, topC, pants, pantsC, eyes, gloves }. Officers bring their own (the
    // main menu); everyone else is dressed for who they are.
    let headCover = null, hairM = null;
    const skin0 = o.mannequin || o.skinColor != null ? 0 : pick(PAL.skin);
    const skin = L(o.mannequin ? 0xa9afb5 : o.skinColor != null ? o.skinColor : hdef ? hdef.skin : skin0); // (a mannequin: plain grey, no face, no hair: see ReplayEnv.Hangar)
    let look;
    if (style === 'tactical') look = Object.assign({}, OFFICER_LOOK, o.look || {});
    // everyone else, from the same wardrobe, by who they are: enforcers in combat clothes and balaclavas,
    // suspects in hoodies mostly (sometimes a T-shirt or a combat shirt, gloves, shooting glasses), civilians in
    // everyday clothes (some in glasses)
    else if (style === 'armored') look = { top: 'combat', topC: pick([0x2e3136, 0x26282c, 0x3a3d40, 0x4d5639]), pants: 'combat', pantsC: pick([0x26282c, 0x2e3238, 0x3a3a3c]), eyes: rnd() < 0.4 ? 'goggles' : rnd() < 0.5 ? 'shooting' : 'none', gloves: 'tactical' };
    else if (style === 'suspect') {
      const tp = rnd();
      look = { top: tp < 0.55 ? 'hoodie' : tp < 0.75 ? 'tshirt' : tp < 0.9 ? 'longsleeve' : 'combat', topC: pick(PAL.hoodie), pants: pick(['jeans', 'jeans', 'cargo', 'combat']), pantsC: pick(PAL.pants),
        eyes: rnd() < 0.1 ? 'shooting' : rnd() < 0.08 ? 'glasses' : 'none', gloves: rnd() < 0.3 ? 'tactical' : rnd() < 0.15 ? 'fingerless' : rnd() < 0.1 ? 'leather' : 'none' };
    } else {
      const tp = rnd();
      look = { top: tp < 0.5 ? 'tshirt' : tp < 0.85 ? 'longsleeve' : 'hoodie', topC: pick(PAL.shirt), pants: pick(['jeans', 'jeans', 'cargo']), pantsC: pick(PAL.pants), eyes: rnd() < 0.15 ? 'glasses' : 'none', gloves: 'none' };
    }
    // Aboard a ship (docs/space.md) the crew wear what their ship's kind does (o.wear, or the ship being boarded: SpaceData.wearNow):
    //   navy    a crewman's dark blue coverall and cap; the guards' working uniform with a white belt; the squads' blue combat dress;
    //           an officer's white shirt, cap, gold shoulder boards and cuff rings
    //   pirate  a sleeveless vest, a T-shirt or an open jacket in faded colours, a bandana, a sash; whoever's with them in everyday clothes
    //   civil   a liner's people in everyday clothes, her guards in a security shirt and cap
    // ex: what goes with it (a cap, a bandana, a belt, a sash, boards, cuffs: made below, with the body)
    const wear: string | null = o.wear !== undefined ? o.wear : style === 'tactical' || o.vex || o.mannequin || !SpaceData || !SpaceData.wearNow ? null : SpaceData.wearNow(ReplayEnv.Game);
    const ex: Record<string, number | null> = {};
    if (wear) {
      const officer = !!(o.leader || o.boss), casual = () => { const tp = rnd(); return { top: tp < 0.35 ? 'tshirt' : tp < 0.6 ? 'longsleeve' : tp < 0.8 ? 'jacket' : 'hoodie', topC: pick(PAL.shirt), frontC: pick(PAL.shirt), pants: pick(['jeans', 'jeans', 'cargo', 'shorts']), pantsC: pick(PAL.pants), eyes: rnd() < 0.15 ? 'glasses' : 'none', gloves: 'none' }; };
      if (wear === 'navy') {
        if (officer && style !== 'armored') { look = { top: 'longsleeve', topC: 0xe6e6e0, pants: 'jeans', pantsC: 0x1b2438, eyes: 'none', gloves: 'none' }; ex.cap = 0xe6e6e0; ex.belt = 0x1b2438; }
        else if (style === 'civ') { look = { top: 'longsleeve', topC: 0x24304c, pants: 'cargo', pantsC: 0x24304c, eyes: rnd() < 0.12 ? 'glasses' : 'none', gloves: 'none' }; ex.cap = rnd() < 0.7 ? 0x1b2438 : null; }
        else if (style === 'armored') look = { top: 'combat', topC: 0x27324a, pants: 'combat', pantsC: 0x1f2738, eyes: rnd() < 0.5 ? 'shooting' : 'none', gloves: 'tactical' };
        else { look = { top: 'longsleeve', topC: 0x2b3a5e, pants: 'cargo', pantsC: 0x1f2a44, eyes: rnd() < 0.2 ? 'shooting' : 'none', gloves: rnd() < 0.4 ? 'tactical' : 'none' }; ex.cap = 0x1f2a44; ex.belt = 0xd8d8d0; }
        if (officer) { ex.boards = 0xc9a227; ex.cuffs = 0xc9a227; }
      } else if (wear === 'pirate' && style !== 'civ') {
        const PP = [0x7a2e22, 0x8a6a22, 0x2f5a5a, 0x1c1c1e, 0xb8ae98, 0x4a2f48], tp = rnd();
        look = { top: tp < 0.3 ? 'vest' : tp < 0.55 ? 'tshirt' : tp < 0.8 ? 'jacket' : 'longsleeve', topC: pick(PP), frontC: pick(PP), pants: pick(['cargo', 'cargo', 'jeans', 'shorts']), pantsC: pick([0x2a2622, 0x3d3528, 0x1c1c1e, 0x4a4030]),
          eyes: rnd() < 0.2 ? 'goggles' : 'none', gloves: rnd() < 0.5 ? 'fingerless' : 'none' };
        ex.bandana = rnd() < 0.5 ? pick([0x8a1f1a, 0x1c1c1e, 0x2f5a5a]) : null; ex.sash = rnd() < 0.6 || officer ? pick([0x8a1f1a, 0x8a6a22]) : null;
      } else if (wear === 'civil' && style !== 'civ') { look = { top: 'longsleeve', topC: 0x8fa3b8, pants: 'jeans', pantsC: 0x23272e, eyes: 'none', gloves: 'none' }; ex.cap = 0x23272e; ex.belt = 0x1c1c1e; }
      else look = casual();
      // the top tier of a faction (o.tier 3, js/doctrine.ts kitUp): their own look, the same across the team
      //   navy     a boarding team: slate-blue combat dress, shooting glasses, gloves, a headset under the helmet
      //   civil    a liner's response team: black combat dress, shooting glasses, gloves, a headset
      //   pirate   the crew's colours: a black jacket open over red, a red bandana and sash, goggles, fingerless gloves
      if (o.tier >= 3 && style !== 'civ') {
        if (wear === 'navy') { look = { top: 'combat', topC: 0x2c3a52, pants: 'combat', pantsC: 0x222b3b, eyes: 'shooting', gloves: 'tactical' }; ex.cap = null; ex.belt = null; o.headset = true; }
        else if (wear === 'civil') { look = { top: 'combat', topC: 0x1e2023, pants: 'combat', pantsC: 0x1a1b1e, eyes: 'shooting', gloves: 'tactical' }; ex.cap = null; ex.belt = null; o.headset = true; }
        else if (wear === 'pirate') { look = { top: 'jacket', topC: 0x1a1a1c, frontC: 0x8a1f1a, pants: 'cargo', pantsC: 0x2a2622, eyes: 'goggles', gloves: 'fingerless' }; ex.bandana = 0x8a1f1a; ex.sash = 0x8a1f1a; }
      }
    } else if (style === 'civ' && !o.look) { // (everyday clothes anywhere: sometimes a jacket open over a shirt, sometimes shorts)
      if (rnd() < 0.2) { look.top = 'jacket'; look.frontC = pick(PAL.shirt); look.topC = pick(PAL.hoodie); }
      if (rnd() < 0.15) look.pants = 'shorts';
    }
    const top = L(look.topC), bottom = L(look.pantsC);
    // a combat shirt: a light body (it's worn under armour) with the sleeves in its colour
    const torsoM = look.top === 'combat' ? L(new T.Color(look.topC).lerp(new T.Color(0xb8b0a0), 0.4).getHex()) : top;
    if (style === 'tactical') hairM = o.mannequin ? null : L(pick(PAL.hair));
    else if (style === 'armored') headCover = L(0x161616);
    else if (style === 'suspect') { if (rnd() < 0.6) headCover = L(0x151515); else hairM = L(pick(PAL.hair)); }
    else hairM = L(pick(PAL.hair));
    if (wear) { headCover = null; if (!hairM) hairM = L(pick(PAL.hair)); } // (a crew show their faces)
    const gloveM = ({ tactical: L(0x1c1d1f), leather: L(0x5e3e24), fingerless: L(0x1c1d1f) } as Record<string, THREE.MeshLambertMaterial>)[look.gloves] || null;
    // (a civilian's shoes: white trainers, brown leather dress shoes, black everyday shoes; heard so too: js/footsteps.ts feetOf)
    const shoeC: number | null = style === 'civ' && wear !== 'navy' ? pick([0xeeeeee, 0x3a2a1a, 0x222222]) : null;
    const shoe: FsSole | null = shoeC == null ? null : shoeC === 0xeeeeee ? 'sneaker' : shoeC === 0x3a2a1a ? 'dress' : 'shoe';
    const bootM = L(shoeC ?? 0x1e1f21);
    const dark = L(0x141414);
    const mats = [top, bottom, skin];
    const tieMat = L(0xe6e6e0); // white zip tie, easy to spot on a body
    // (M_: a thing worn or carried, fitted to the body once the rig's made; B_: a piece of the old figure itself, which goes when the body's put on)
    const fits: [THREE.Object3D, THREE.Object3D][] = [], prims: THREE.Mesh[] = [];
    const M_ = (geo: THREE.BufferGeometry, m: THREE.Material, x = 0, y = 0, z = 0, parent?: THREE.Object3D) => { const me = new T.Mesh(geo, m); me.position.set(x, y, z); if (parent) { parent.add(me); fits.push([parent, me]); } return me; };
    const B_ = (geo: THREE.BufferGeometry, m: THREE.Material, x = 0, y = 0, z = 0, parent?: THREE.Object3D) => { const me = M_(geo, m, x, y, z, parent); if (parent) fits.pop(); prims.push(me); return me; };
    const cyl = (rt: number, rb: number, h: number, m?: any, seg = 12) => new T.CylinderGeometry(rt, rb, h, seg);

    // ---- the body: a tapered chest and waist, sloping shoulders, a rounded head with a face
    const root = new T.Group();
    const body = joint(root, 0, 0, 0);
    body.scale.setScalar(s);
    const hips = joint(body, 0, HIP_H, 0);
    const pelvis = B_(cyl(0.155, 0.14, 0.2), bottom, 0, 0, 0, hips); pelvis.scale.z = 0.7;
    const spine = joint(hips, 0, 0.08, 0);
    const abdomen = B_(cyl(0.145, 0.152, 0.17), torsoM, 0, 0.1, 0, spine); abdomen.scale.z = 0.7;
    const chest = joint(spine, 0, 0.19, 0);
    const torso = B_(cyl(0.2, 0.152, 0.33, 14), torsoM, 0, 0.14, 0, chest); torso.scale.z = 0.62;
    const traps = B_(cyl(0.075, 0.19, 0.07, 14), torsoM, 0, 0.34, 0, chest); traps.scale.z = 0.6; // neck down to the shoulders
    if (look.top === 'hoodie') { const hood = M_(new T.SphereGeometry(0.11, 12, 8), top, 0, 0.31, 0.1, chest); hood.scale.set(1.25, 0.55, 0.75); } // the hood, down
    const neck = joint(chest, 0, 0.3, 0);
    const faceM = headCover || skin;
    B_(cyl(0.048, 0.056, 0.1, 10), faceM, 0, 0.02, 0, neck);
    const head = joint(neck, 0, 0.06, 0);
    // the hat: where everything worn on the head goes. On the old figure it's the head itself; on a body it's set to that head's
    // fit (lower, and narrower: the old cranium's middle was 0.13 up and 0.092 across, a body's eyes are 0.079 up and its skull 0.077)
    const hat = joint(head, 0, 0, 0);
    if (hdef) { hat.position.set(0, 0.079 - 0.135 * 1.06, -0.004); hat.scale.set(0.837 * hdef.fit.head_w, 1.06, 1.03); }
    // the head: cranium, jaw, nose, ears; the same shape whatever's on it (it sits inside every helmet)
    const cranium = B_(new T.SphereGeometry(0.1, 18, 14), faceM, 0, 0.13, 0, head); cranium.scale.set(0.92, 1.06, 1.0);
    const jaw = B_(new T.SphereGeometry(0.075, 14, 10), faceM, 0, 0.065, -0.018, head); jaw.scale.set(1.0, 0.95, 1.05);
    B_(new T.BoxGeometry(0.022, 0.038, 0.03), faceM, 0, 0.105, -0.1, head); // nose
    for (const x of [-1, 1]) { const ear = B_(new T.SphereGeometry(0.026, 8, 6), faceM, x * 0.091, 0.12, 0.005, head); ear.scale.set(0.45, 1, 0.75); }
    if (headCover) { // balaclava: the eyes show through a slot
      B_(new T.BoxGeometry(0.12, 0.034, 0.012), skin, 0, 0.136, -0.094, head);
      for (const x of [-0.033, 0.033]) B_(new T.BoxGeometry(0.02, 0.012, 0.006), dark, x, 0.136, -0.1, head);
    } else if (!o.mannequin) {
      for (const x of [-0.033, 0.033]) { B_(new T.BoxGeometry(0.022, 0.013, 0.008), dark, x, 0.135, -0.097, head); B_(new T.BoxGeometry(0.03, 0.007, 0.01), hairM || dark, x, 0.152, -0.097, head); } // eyes, brows
      B_(new T.BoxGeometry(0.04, 0.006, 0.006), L(0x5a3a32), 0, 0.055, -0.096, head); // mouth
    }
    let hairMesh = null;
    if (hairM) { hairMesh = B_(new T.SphereGeometry(0.104, 16, 10, 0, Math.PI * 2, 0, Math.PI * 0.46), hairM, 0, 0.134, 0.006, head); hairMesh.scale.set(0.94, 1.06, 1.02); }
    // eyewear
    if (look.eyes === 'glasses') {
      const fr = dark, lens = L(0x9ab4c4); lens.transparent = true; lens.opacity = 0.35;
      for (const x of [-0.034, 0.034]) { M_(new T.BoxGeometry(0.034, 0.024, 0.004), lens, x, 0.136, -0.107, hat); M_(new T.BoxGeometry(0.036, 0.004, 0.005), fr, x, 0.149, -0.107, hat); }
      M_(new T.BoxGeometry(0.018, 0.004, 0.005), fr, 0, 0.142, -0.107, hat);
      for (const x of [-1, 1]) M_(new T.BoxGeometry(0.004, 0.004, 0.1), fr, x * 0.088, 0.142, -0.06, hat);
    } else if (look.eyes === 'shooting') { // wraparound shooting glasses
      const lens = L(0x1a1d22); lens.transparent = true; lens.opacity = 0.85;
      M_(new T.BoxGeometry(0.13, 0.03, 0.008), lens, 0, 0.137, -0.105, hat);
      for (const x of [-1, 1]) M_(new T.BoxGeometry(0.005, 0.012, 0.1), dark, x * 0.088, 0.142, -0.06, hat);
    } else if (look.eyes === 'goggles') { // a frame, a tinted lens and a strap round the head
      M_(new T.BoxGeometry(0.14, 0.052, 0.03), L(0x2a2c2e), 0, 0.137, -0.098, hat);
      const lens = L(0x5a6a50); lens.transparent = true; lens.opacity = 0.8;
      M_(new T.BoxGeometry(0.12, 0.036, 0.006), lens, 0, 0.137, -0.115, hat);
      const strap = M_(new T.TorusGeometry(0.1, 0.007, 4, 28), dark, 0, 0.14, 0.004, hat); strap.rotation.x = Math.PI / 2; strap.scale.set(0.95, 1.04, 1);
    }
    if (o.vex) { // Vex, as his portrait has him: a dark hood, a black visor with two orange eyes, a grey respirator, a gold strap
      const hoodM = new T.MeshLambertMaterial({ color: 0x1d1c18, side: T.DoubleSide });
      const hood = M_(new T.SphereGeometry(0.128, 18, 12, 5.58, 4.54, 0, Math.PI * 0.66), hoodM, 0, 0.125, 0.012, hat); hood.scale.set(0.98, 1.04, 1.06); // (open at the front)
      const cowl = M_(new T.CylinderGeometry(0.115, 0.215, 0.17, 16, 1, true), hoodM, 0, 0.3, 0.02, chest); cowl.scale.z = 0.8; // (over the shoulders)
      M_(new T.BoxGeometry(0.19, 0.052, 0.05), L(0x101010), 0, 0.137, -0.088, hat); // the visor
      const glow = new T.MeshBasicMaterial({ color: 0xff9a2e }), pupil = new T.MeshBasicMaterial({ color: 0xfff3c4 });
      for (const x of [-0.04, 0.04]) {
        const e = M_(new T.CylinderGeometry(0.0185, 0.0185, 0.008, 14), glow, x, 0.137, -0.116, hat); e.rotation.x = Math.PI / 2;
        const p = M_(new T.CylinderGeometry(0.0085, 0.0085, 0.009, 10), pupil, x, 0.137, -0.1205, hat); p.rotation.x = Math.PI / 2;
      }
      const mask = M_(new T.BoxGeometry(0.125, 0.07, 0.05), L(0x3b3b36), 0, 0.055, -0.083, hat); mask.rotation.x = 0.12; // the respirator
      for (const x of [-0.03, 0, 0.03]) { const v = M_(new T.CylinderGeometry(0.0075, 0.0075, 0.006, 8), L(0x1b1b19), x, 0.05, -0.1105, hat); v.rotation.x = Math.PI / 2; }
      const strap = M_(new T.BoxGeometry(0.045, 0.34, 0.012), L(0xc9a227), -0.1, 0.12, -0.151, chest); strap.rotation.z = -0.5; // gold, across the chest
    }
    // a cap or a bandana: the body's own (models/characters/kit_head.py), put on with it (attachHuman)
    let capC: number | null = null;
    if (style === 'suspect' && !headCover && rnd() < 0.5) { if (hairMesh) hairMesh.scale.y *= 0.9; capC = pick(PAL.hoodie); } // a baseball cap

    // a leader's radio kit (o.leader): a headset over the head (a band, an ear cup on the left with a boom mic curving to the mouth, a foam cup
    // on the right), and a radio set on the chest harness with its antenna up by the shoulder, a push-to-talk lead to the headset
    if (o.leader || o.headset) { // (o.headset: a top-tier team's, without the set on the chest)
      const hs = L(0x1c1d1f), cup = L(0x2c2f33), led = new T.MeshBasicMaterial({ color: 0x57e06b });
      const band = M_(new T.TorusGeometry(0.108, 0.006, 5, 24, Math.PI), hs, 0, 0.14, 0.005, hat); band.scale.set(1, 1.02, 1.0); // (over the top of the head, ear to ear)
      for (const x of [-1, 1]) M_(cyl(0.032, 0.032, 0.026, 12), x < 0 ? cup : hs, x * 0.106, 0.12, 0.005, hat).rotation.z = Math.PI / 2;
      const boom = M_(new T.TorusGeometry(0.06, 0.0035, 4, 10, Math.PI * 0.6), hs, -0.09, 0.085, -0.055, hat); boom.rotation.set(0, 0.6, -Math.PI / 2 - 0.5);
      M_(new T.SphereGeometry(0.011, 6, 5), cup, -0.045, 0.062, -0.1, hat);
      if (o.leader) {
      M_(new T.BoxGeometry(0.075, 0.125, 0.04), cup, -0.15, 0.1, -0.175, chest); // the set
      M_(new T.BoxGeometry(0.05, 0.03, 0.006), L(0x4a5a46), -0.15, 0.13, -0.197, chest); // its little screen
      M_(new T.BoxGeometry(0.008, 0.008, 0.005), led, -0.128, 0.083, -0.197, chest); // a pilot light
      M_(cyl(0.005, 0.006, 0.2, 5), hs, -0.17, 0.27, -0.165, chest); // the antenna, up past the collar
      const lead = M_(cyl(0.0035, 0.0035, 0.2, 4), hs, -0.17, 0.2, -0.13, chest); lead.rotation.z = 0.18;
      }
    }

    // what goes with a ship's clothes (ex): a cap, a bandana tied at the back, a belt or a sash, an officer's boards
    if (ex.cap != null) capC = ex.cap;
    if (ex.belt != null) M_(new T.BoxGeometry(0.33, 0.045, 0.235), L(ex.belt), 0, 0.075, 0, hips);
    if (ex.sash != null) { const sm = L(ex.sash); M_(new T.BoxGeometry(0.335, 0.075, 0.24), sm, 0, 0.07, 0, hips); M_(new T.BoxGeometry(0.05, 0.17, 0.018), sm, 0.12, -0.03, -0.112, hips); }
    if (ex.boards != null) for (const x of [-1, 1]) M_(new T.BoxGeometry(0.05, 0.012, 0.085), L(ex.boards), x * 0.165, 0.3, 0, chest);
    // ---- arms: tapered, with elbows; sleeves (short for a T-shirt), and hands with fingers and a thumb
    const longSleeves = look.top !== 'tshirt' && look.top !== 'vest';
    const handM = gloveM || skin, fingerM = look.gloves === 'fingerless' ? skin : handM;
    const mkArm = (side: number) => {
      const sh = joint(chest, side * 0.2, 0.225, 0); // (the middle of the shoulder, not its top: where the body's own joint is)
      B_(new T.SphereGeometry(0.066, 10, 8), top, 0, 0, 0, sh);
      const up = joint(sh, 0, 0, 0);
      if (longSleeves) B_(cyl(0.056, 0.047, UARM, 10), top, 0, -UARM / 2, 0, up);
      else { B_(cyl(0.06, 0.056, UARM * 0.45, 10), top, 0, -UARM * 0.22, 0, up); B_(cyl(0.05, 0.045, UARM * 0.7, 10), skin, 0, -UARM * 0.62, 0, up); }
      if (style === 'tactical' && side < 0 && o.animal && Callsigns) { // their animal's patch on the shoulder
        const p = new T.Mesh(new T.PlaneGeometry(0.058, 0.058), new T.MeshLambertMaterial({ map: Callsigns.armTex(o.animal) }));
        p.position.set(side * 0.06, -0.085, 0); p.rotation.y = side * Math.PI / 2; up.add(p);
      } else if (style === 'tactical' && side < 0 && o.color != null) M_(cyl(0.059, 0.059, 0.03, 12), L(o.color), 0, -0.08, 0, up); // the squad armband
      const lo = joint(up, 0, -UARM, 0);
      B_(new T.SphereGeometry(0.047, 10, 8), longSleeves ? top : skin, 0, 0, 0, lo); // elbow
      B_(cyl(0.046, 0.036, FARM, 10), longSleeves ? top : skin, 0, -FARM / 2, 0, lo);
      const wr = joint(lo, 0, -FARM, 0); // the wrist: the hand turns on it to what it holds (gripHand)
      B_(new T.BoxGeometry(0.068, 0.08, 0.035), handM, 0, -0.035, 0, wr); // palm
      const fing = B_(new T.BoxGeometry(0.066, 0.045, 0.03), fingerM, 0, -0.095, -0.006, wr); fing.rotation.x = 0.25;
      const thumb = B_(new T.BoxGeometry(0.022, 0.045, 0.024), fingerM, side * -0.036, -0.045, -0.02, wr); thumb.rotation.z = side * 0.35;
      if (ex.cuffs != null) for (const y of [0.035, 0.055]) M_(cyl(0.034, 0.033, 0.009, 12), L(ex.cuffs), 0, -FARM + y, 0, lo); // (an officer's rings)
      const tie = new T.Mesh(new T.TorusGeometry(0.04, 0.011, 5, 12), tieMat); tie.rotation.x = Math.PI / 2; tie.position.y = -FARM + 0.025; tie.visible = false; lo.add(tie);
      lo.userData.wr = wr;
      return { sh, up, lo, wr, tie };
    };
    const armL = mkArm(-1), armR = mkArm(1);
    // ---- legs: tapered thighs and shins, knees; cargo pockets or knee pads; boots (shoes for civilians)
    const mkLeg = (side: number) => {
      const th = joint(hips, side * 0.1, -0.03, 0);
      B_(cyl(0.088, 0.064, THIGH, 12), bottom, 0, -THIGH / 2, 0, th);
      if (look.pants === 'cargo') M_(new T.BoxGeometry(0.035, 0.12, 0.1), bottom, side * 0.08, -THIGH * 0.5, 0, th); // the cargo pocket
      const sh = joint(th, 0, -THIGH, 0);
      B_(new T.SphereGeometry(0.064, 10, 8), bottom, 0, 0, 0, sh); // knee
      if (look.pants === 'combat') M_(new T.BoxGeometry(0.09, 0.1, 0.03), dark, 0, -0.03, -0.06, sh); // knee pad
      B_(cyl(0.061, 0.046, SHIN, 10), bottom, 0, -SHIN / 2, 0, sh);
      if (style !== 'civ') B_(cyl(0.054, 0.058, 0.13, 10), bootM, 0, -SHIN + 0.03, 0, sh); // the boot's upper
      B_(new T.BoxGeometry(0.1, 0.07, 0.25), bootM, 0, -SHIN - 0.01, -0.05, sh);
      return { th, sh };
    };
    const legL = mkLeg(-1), legR = mkLeg(1);

    const gunMount = joint(chest, 0.12, 0.27, -0.16), shieldMount = joint(chest, -0.06, 0.13, -0.42);
    // where a weapon rides when it isn't in the hands: rifles slung across the back, pistols holstered at the hip
    // muzzle up and over one shoulder, diagonally across the back (Y before X so the tilt applies)
    const slingMount = joint(chest, 0.14, -0.22, 0.17); slingMount.rotation.set(Math.PI / 2, 0.6, 0);
    const hipMount = joint(hips, 0.2, 0.02, -0.02); hipMount.rotation.set(-Math.PI / 2, 0, 0);

    const rig = {
      human: hid, humanOn: false, fit: hdef ? fitOf(hdef) : null, hat, prims, wear,
      headWear: { cap: ex.bandana != null ? null : capC, bandana: ex.bandana ?? null }, hairShown: !!hairM && ex.bandana == null && !(ex.cap != null && hdef && /hightop|topbun|full/.test(hdef.hairStyle)), hatOn: !hairM || ex.bandana != null || !!(ex.cap != null && hdef && /hightop|topbun|full/.test(hdef.hairStyle)), // (hair that a cap or a bandana can't go over isn't shown under one)
      hairMesh, look, pantsM: bottom, seat: null, kitParts: [], kitKey: null, kit: null, callsign: o.animal ? { id: o.animal, name: o.callName || '' } : null, atakAlways: !!o.animal,
      root, body, hips, spine, chest, neck, head, armL, armR, legL, legR, gunMount, shieldMount, slingMount, hipMount, slung: false, mats, scale: s, style, shoe,
      gun: null, gunInfo: null, gunKey: null,
      phase: rnd() * 10, vel: new T.Vector3(), lastPos: null,
      crouchW: 0, aimW: 0, lean: 0, kick: 0, flinch: new T.Vector3(), throwT: -1,
      state: 'alive', deadT: 0, fallX: 1, fallZ: 0, downW: 0,
      hb: null, dbg: null, curl: [CURL_REST, CURL_REST], fingers: [],
    } as unknown as Rig;
    EntShadows.track(rig); // (their shadow from the lamps)
    for (const [par, m] of fits) fitPart(rig, par, m);
    for (const m of [slingMount, hipMount]) fitPart(rig, m.parent!, m);
    if (hid) {
      // which joint each of the body's bones follows (the model's R is the side its +x was: the rig's left, turned about), and
      // each joint where it is at the model's rest: as made, the arms 40 degrees out from the sides
      rig.hJoint = { hips, spine, chest, neck, head, eyeR: head, eyeL: head, clavicleR: chest, clavicleL: chest,
        upperarmR: armL.up, forearmR: armL.lo, handR: armL.wr, upperarmL: armR.up, forearmL: armR.lo, handL: armR.wr,
        thighR: legL.th, shinR: legL.sh, footR: legL.sh, thighL: legR.th, shinL: legR.sh, footL: legR.sh };
      armL.up.rotation.z = -40 * D2R; armR.up.rotation.z = 40 * D2R;
      rig.hRest = new Map();
      for (const j of new Set(Object.values(rig.hJoint) as THREE.Object3D[])) {
        const m = new T.Matrix4();
        for (let n: THREE.Object3D = j; n !== body; n = n.parent!) { n.updateMatrix(); m.premultiply(n.matrix); }
        rig.hRest.set(j, m);
      }
      armL.up.rotation.z = armR.up.rotation.z = 0;
      // what each of the body's materials is, by what's worn (null: not there at all)
      const bare = !!o.mannequin, covered = !!headCover || bare;
      rig.hMat = (name: string, color: number): THREE.Material | null => {
        switch (name) {
          case 'shirt': return torsoM; case 'upsleeve': return look.top === 'vest' ? skin : top; case 'sleeve': return longSleeves ? top : skin;
          case 'front': return look.top === 'jacket' ? L(look.frontC != null ? look.frontC : 0xd9d9d6) : torsoM; case 'lowleg': return look.pants === 'shorts' ? skin : bottom;
          case 'trousers': return bottom; case 'boots': return bootM; case 'neck': case 'skin': return faceM;
          case 'hand': return handM; case 'finger': return fingerM; case 'eyeskin': return skin;
          case 'lip': case 'stubble': return covered ? faceM : L(color);
          case 'brow': return covered ? null : L(color);
          case 'hair': return bare || headCover ? null : L(color);
          case 'eye': case 'iris': return bare ? null : L(color);
        }
        return skin;
      };
    }
    rig.setGun = (code: any, skin: any) => setGun(rig, code, skin); // (skin: its stickers, js/stickers.ts)
    rig.setShield = (id: string | null) => setShield(rig, id);
    rig.dropShield = () => dropShield(rig);
    rig.update = (dt: number, p: any) => { const q = rig.pend; rig.pend = null; update(rig, q ? q.dt + dt : dt, p); cullSphere(rig); }; // (and the time it was deferred: defer)
    // (someone who can't be seen, posed less often: their time and the latest of what they're doing kept, and posed all at once the next
    // update, or the moment anything asks where their body is: catchUp, from hitboxes, raycast, bodyAt, zipPoint. js/views.ts)
    rig.defer = (dt: number, p: any) => { if (rig.pend) { rig.pend.dt += dt; rig.pend.p = p; } else rig.pend = { dt, p }; };
    rig.hitboxes = () => hitboxes(rig);
    // a shot: the animation's kick, and on a powered body the gun's muzzle rise (deg, from the host's kickOf)
    // and a shove back through the arms and shoulders along the bore
    rig.recoil = (deg: number) => {
      rig.kick = Math.min(1, rig.kick + 0.6);
      if (!deg || !rig.powered || !rig.rd || rig.state === 'dead') return;
      rig.gunKick = (rig.gunKick || 0) + deg * D2R;
      const g = rig.gun, rd = rig.rd;
      if (!g) return;
      const back = new T.Vector3(0, 0, 1).transformDirection(wf(g)), k = Math.min(0.03, deg * 0.0018);
      for (const [i, f] of [[11, 1], [10, 0.8], [9, 0.7], [8, 0.5], [5, 0.45], [4, 0.3], [3, 0.25], [7, 0.15]]) rd.prev[i].addScaledVector(back, -k * f);
    };
    // mv: its momentum, kg m/s (a rifle round's about 4)
    rig.hit = (dir: any, mv = 4) => { // dir: world-space direction the bullet travelled
      const inv = rig.root.quaternion.clone().invert();
      const l = dir.clone().applyQuaternion(inv);
      rig.flinch.set(l.z * 0.35, l.x * 0.35, 1); // a flinch away from it (no colour flash)
      // a powered body takes it physically: the upper body's knocked the way the round went, by its momentum, in the next
      // physics step (everything that lands in one step is one shove: a shell's pellets aren't twenty)
      const rd = rig.rd;
      if (!rig.powered || !rd || rig.state === 'dead') return;
      rig.hitDir = dir.clone().setY(0).normalize();
      rd.push = (rd.push || new T.Vector3()).addScaledVector(dir, mv);
      rd.asleep = false; rd.still = 0;
    };
    // let go of the weapon: it falls and stays on the floor
    rig.dropGun = () => {
      if (!rig.gun) return;
      const g = rig.gun;
      wpos(g, _a); wquat(g, _q);
      if (g.parent) g.parent.remove(g);
      rig.slung = false; rig.swap = null; rig.slingWant = null; // (dropped: no longer anyone's to sling)
      if (rig.dropped && rig.dropped.g.parent) rig.dropped.g.parent.remove(rig.dropped.g);
      root.parent && root.parent.add(g);
      g.position.copy(_a); g.quaternion.copy(_q); g.scale.setScalar(s);
      rig.dropped = { g, vy: 1.5, spin: (Math.random() - 0.5) * 6 };
      rig.gun = null; rig.gunInfo = null; rig.gunKey = null;
    };
    // Down for good (alive, bleeding out): limp, the same ragdoll as the dead, carrying on from however the body was
    // moving (its powered ragdoll, if it had one), no muscles pulling it toward a pose to snap back to.
    rig.goLimp = () => {
      if (rig.limp || rig.state === 'dead') return;
      rig.limp = true; rig.deadT = 0; relaxHands(rig);
      if (rig.rd) { rig.rd.drive = null; rig.rd.asleep = false; rig.rd.still = 0; } else ragdollInit(rig, null);
      // they go over the way they were last hit, or forward over their knees
      rig.rd.topple = rig.hitDir ? rig.hitDir.clone() : new T.Vector3(-Math.sin(rig.root.rotation.y), 0, -Math.cos(rig.root.rotation.y));
    };
    rig.die = (dir: any) => {
      if (rig.state === 'dead') return;
      rig.state = 'dead'; rig.deadT = 0; relaxHands(rig);
      ragdollInit(rig, dir);
      if (dir) {
        const l = dir.clone().applyQuaternion(rig.root.quaternion.clone().invert());
        // fall the way the killing shot pushed: +z travel (from the front) -> fall backward
        if (Math.abs(l.x) > Math.abs(l.z)) { rig.fallX = 0; rig.fallZ = -Math.sign(l.x); } else { rig.fallX = Math.sign(l.z) || 1; rig.fallZ = 0; }
      } else { rig.fallX = Math.random() < 0.6 ? 1 : -1; rig.fallZ = 0; }
      rig.dropGun();
    };
    // a throw: an enemy's (the gun still in the other hand), or an officer's from the grenade they're holding
    // (str 0 underhand, 1-2 overhand)
    rig.throwNade = (str?: number) => { rig.throwT = 0; rig.throwHand = str != null; rig.throwStr = str; };
    rig.setKit = (k: any) => setKit(rig, k);
    rig.setCallsign = (id: string, name: string) => { rig.callsign = id ? { id, name: name || '' } : null; setKit(rig, rig.kit); setSeat(rig); };
    setKit(rig, null); // (the back patch, before any kit)
    setSeat(rig);
    heatMark(rig.root, rig.gun); // (warm: js/render.ts _heatPass)
    rig.cold = !!o.mannequin; live.add(rig);
    if (hid) { if (Humans.get(hid)) attachHuman(rig); else Humans.ensure(hid).then(() => attachHuman(rig)); }
    // put the weapon away (true) or bring it to the hands (false)
    // anim: the hand carries it there (slingSwap) rather than it jumping; and it isn't taken back up while the ATAK's still out
    // (the phone's folded away first: rig.slingWant waits for it)
    rig.holster = (on: boolean, anim?: boolean) => {
      if (!anim) { rig.slingWant = null; if (rig.swap) endSwap(rig); }
      if (!rig.gun) return;
      if (rig.swap) { if (rig.swap.on !== on) rig.slingWant = on; return; } // (one move at a time: the other after it)
      if (rig.slung === on) { rig.slingWant = null; return; }
      if (anim && !on && (rig.atakW || 0) > 0.02) { rig.slingWant = on; return; }
      rig.slingWant = null;
      if (anim && rig.state === 'alive') { startSwap(rig, on); return; }
      rig.slung = on;
      if (rig.gunBaseOf === rig.gun) gunHome(rig); // (off the hand it was following)
      (on ? (rig.gunInfo && rig.gunInfo.pistol ? rig.hipMount : rig.slingMount) : rig.gunMount).add(rig.gun);
    };
    // zip-tie the wrists (living arrests and secured bodies)
    rig.zip = (on: boolean, instant: boolean) => {
      if (on && !rig.zipped && (rig.state === 'dead' || rig.limp)) rollFaceDown(rig, instant);
      rig.zipped = on; rig.armL.tie.visible = rig.armR.tie.visible = on;
    };
    // An officer securing this body: t is their progress (0..1), or -1 once nobody is. They turn it onto its
    // front over the first 40%, then draw the wrists behind the back; the tie goes on at the end.
    rig.secure = (t: number) => {
      const rd = rig.rd;
      if (!rd || rig.zipped) return;
      if (t < 0) {
        if (!rd.handled) return;
        rd.keepPin = rd.handled.t > 0.9 ? 2 : 0; // finished: hold the wrists until the host confirms the tie
        if (rd.roll && rd.roll.driven) rd.roll = null; // let go part-way: it flops back under gravity
        rd.handled = null; rd.asleep = false; rd.still = 0; rd.calm = 0.6;
        return;
      }
      if (!rd.handled) { rd.handled = { t: 0 }; rd.roll = planRoll(rig); if (rd.roll) rd.roll.driven = true; }
      rd.handled.t = t;
      rd.asleep = false;
      if (rd.roll && rd.roll.driven) {
        rd.roll.t = G_U.smooth(0.03, 0.4, t);
        if (rd.roll.t >= 1) { rd.roll = null; rd.calm = 0.8; rd.still = 0; } // on its front: physics again, wrists next
      }
    };
    // a body that was already lying there when we arrived: let it fall and come to rest at once
    rig.settle = (sec = 3) => {
      for (let t = 0; t < sec; t += STEP) { rig.deadT += STEP; if (rig.rd) ragdollStep(rig, STEP); }
      if (rig.rd) ragdollPose(rig);
    };
    rig.startle = () => { rig.flinch.set(0.7, 0, 1); }; // a jolt backward
    // (its geometry is its own, each piece made for it: thrown away with it, or every body that's ever left the scene
    // stays on the graphics card. The materials are shared between bodies, so they stay.)
    rig.dispose = () => {
      if (rig.dropped && rig.dropped.g.parent) rig.dropped.g.parent.remove(rig.dropped.g);
      if (rig.dbg) rig.dbg.forEach((m: THREE.Object3D) => m.parent && m.parent.remove(m));
      for (const o of [rig.root, rig.dropped && rig.dropped.g]) if (o) o.traverse((c: any) => { if (c.geometry && !c.userData.shared) c.geometry.dispose(); }); // (not a body's: every such body's)
      live.delete(rig);
    };
    return rig;
  }

  // A handheld ballistic shield (js/data.ts SHIELDS): its face (a slab its own size and thickness, black), a rubber edge, the viewport
  // if it has one, and behind it the handle the left hand closes round and the strap over the forearm. Its frame: x across, y up, the
  // face toward -z; userData.shield its def (js/player.ts shieldHit tests a round against the slab in this frame).
  const _shF = new T.Vector3(), _shQ = new T.Quaternion();
  const SHM = { face: new T.MeshStandardMaterial({ color: 0x1b1d20, roughness: 0.85, metalness: 0.05 }), trim: new T.MeshStandardMaterial({ color: 0x0b0b0c, roughness: 0.95 }), port: new T.MeshStandardMaterial({ color: 0x8aa6b8, roughness: 0.05, metalness: 0.2, transparent: true, opacity: 0.45 }) };
  function setShield(rig: Rig, id: string | null) {
    if (rig.shield) { rig.shield.removeFromParent(); rig.shield = null; }
    const d = id ? SHIELDS[id] : null; if (!d) return;
    const g = new T.Group(), e = 0.012, box = (w: number, h: number, z: number, m: THREE.Material, x: number, y: number, zz: number) => { const o = new T.Mesh(new T.BoxGeometry(w, h, z), m); o.position.set(x, y, zz); o.castShadow = true; o.receiveShadow = true; g.add(o); return o; };
    box(d.w, d.h, d.th, SHM.face, 0, 0, 0);
    box(d.w + e * 2, e * 2, d.th + 0.008, SHM.trim, 0, d.h / 2, 0); box(d.w + e * 2, e * 2, d.th + 0.008, SHM.trim, 0, -d.h / 2, 0);
    box(e * 2, d.h, d.th + 0.008, SHM.trim, -d.w / 2, 0, 0); box(e * 2, d.h, d.th + 0.008, SHM.trim, d.w / 2, 0, 0);
    if (d.port) box(d.port.w, d.port.h, d.th + 0.004, SHM.port, 0, d.h / 2 - d.port.down, 0);
    box(0.03, 0.14, 0.03, SHM.trim, 0.04, -0.03, d.th / 2 + 0.05); // (the handle)
    box(0.03, 0.03, 0.05, SHM.trim, 0.04, 0.05, d.th / 2 + 0.025); box(0.03, 0.03, 0.05, SHM.trim, 0.04, -0.11, d.th / 2 + 0.025);
    box(0.12, 0.045, 0.01, SHM.trim, -0.1, 0.06, d.th / 2 + 0.01); // (the forearm strap)
    g.userData.shield = d;
    rig.shield = g; rig.shieldMount!.add(g); rig.shieldW = 0;
  }
  // let go of (surrendered, down): it's left lying face down at their feet, in the world; null if they had none
  function dropShield(rig: Rig) {
    const g = rig.shield; if (!g) return null;
    rig.shield = null; rig.shieldDropped = g; g.updateMatrixWorld(true);
    const d = g.userData.shield as ShieldDef, wp = wpos(g, new T.Vector3()), f = new T.Vector3(0, 0, -1).transformDirection(wf(g)), map = ReplayEnv.Game && ReplayEnv.Game.map;
    const fy = map ? Level.groundAt(map, wp.x, wp.z, 0.05, wp.y, 1.6) : 0;
    g.removeFromParent();
    g.position.set(wp.x + f.x * 0.2, fy + d.th / 2 + 0.006, wp.z + f.z * 0.2); g.rotation.set(-Math.PI / 2, Math.atan2(-f.x, -f.z), 0, 'YXZ');
    return g;
  }
  // code: a build code (or a plain weapon id for its factory build)
  function setGun(rig: Rig, code: any, skin: any) {
    const key = code ? code + (skin && skin.length ? '#' + Stickers.key(skin) : '') : null;
    if (rig.gunKey === key) return;
    if (rig.gun && rig.gun.parent) rig.gun.parent.remove(rig.gun);
    if (rig.gun) rig.gun.traverse((o: any) => { if (o.userData.sticker) o.geometry.dispose(); }); // (its stickers' own: the model's shared)
    rig.slung = false; rig.swap = null; rig.slingWant = null; // (a new gun starts in the hands: whatever the old one was doing is over)
    rig.gunKey = key;
    const def = code ? Gunsmith.fromCode(code) : null;
    if (!def) { rig.gun = null; rig.gunInfo = null; return; }
    rig.gun = GunModels.world(def, skin);
    rig.gunInfo = rig.gun.userData.info;
    rig.gunHold = GunRig.holds(def, rig.gunInfo!); // (how each hand takes it: js/gunrig.ts holds)
    rig.gunMount.add(rig.gun);
  }

  // Prone (an officer lying down to shoot), as the rig draws it: how far the chest is propped up on the elbows (rad),
  // the head lifted, turned and rolled down onto the stock; the gun drawn in toward the middle (chest frame: x across,
  // up off the ground, forward); the feet (body frame: across, along the body, off the ground: the right one drawn up
  // and out, the left straight back), and where the elbows bend toward (rig frame: across, height, ahead: -z)
  const PRONE = { prop: 0.2, neck: 1.05, turn: 0, roll: 0, gunX: 0.07, gunUp: 0.09, gunFwd: 0.22,
    footR: [0.42, 0.42, 0.08], footL: [-0.26, 0.04, 0.04], elbowX: 0.32, elbowY: -0.4, elbowZ: -2.05 };
  // p: { pos (Vector3 ground position), yaw, pitch, crouch, alert, lean, state: 'alive'|'down', moving override }
  // The ATAK: a phone in a rugged case on a fold-down chest mount. A mount plate sits on the front of the carrier; the
  // case is hinged at its bottom edge and lies flat on the chest (screen in) when stowed, folding out and down until the
  // screen faces up at the face. Built in code (a dark case, a bright map screen, a small glow so it reads at a distance).
  // Returns the hinge (rotation.x: 0 stowed, ATAK_OPEN open); the phone is userData.phone, the glow userData.glow.
  const ATAK_OPEN = -1.3;
  function makeAtak(rig: Rig): THREE.Group {
    const W = 0.16, H = 0.08, D = 0.016; // (landscape: the hinge runs along a long edge)
    const mount = new T.Group();
    mount.position.set(0, 0.17, -0.19); // mid-chest; its depth set against the front of what's worn there as it comes out (chestFront)
    const plate = new T.Mesh(new T.BoxGeometry(W + 0.02, 0.05, 0.008), new T.MeshLambertMaterial({ color: 0x2b2e2a }));
    plate.position.set(0, -0.015, 0.006);
    const hinge = new T.Group(); // (its x axis is the hinge line, along the phone's bottom edge)
    const knuckle = new T.Mesh(new T.CylinderGeometry(0.007, 0.007, W + 0.012, 8), new T.MeshLambertMaterial({ color: 0x1a1c1e }));
    knuckle.rotation.z = Math.PI / 2;
    const phone = new T.Group(); phone.position.set(0, H / 2 + 0.004, -D / 2); // stowed: upright on the chest, its back outward
    const caseM = new T.MeshLambertMaterial({ color: 0x1d2024 });
    const body = new T.Mesh(new T.BoxGeometry(W, H, D), caseM);
    const bump = new T.Mesh(new T.BoxGeometry(0.012, H + 0.006, D + 0.004), caseM); // the case's bumpers, at either end
    const bump2 = bump.clone(); bump.position.x = W / 2 - 0.006; bump2.position.x = -W / 2 + 0.006;
    // the screen faces +z: into the chest when stowed, up at the face when open
    const scr = new T.Mesh(new T.PlaneGeometry(W - 0.024, H - 0.01), new T.MeshBasicMaterial({ color: 0x66e6c8 }));
    scr.position.z = D / 2 + 0.0005;
    const grid = new T.Mesh(new T.PlaneGeometry(W - 0.04, H - 0.025), new T.MeshBasicMaterial({ color: 0xd8fff2, wireframe: true, transparent: true, opacity: 0.35 }));
    grid.position.z = D / 2 + 0.0012;
    const glow = new T.Mesh(new T.PlaneGeometry(W * 1.35, H * 1.7), new T.MeshBasicMaterial({ color: 0x66e6c8, transparent: true, opacity: 0.3, blending: T.AdditiveBlending, depthWrite: false, side: T.DoubleSide }));
    glow.position.z = D / 2 + 0.02;
    phone.add(body, bump, bump2, scr, grid, glow);
    hinge.add(knuckle, phone); mount.add(plate, hinge);
    hinge.userData.glow = glow; hinge.userData.phone = phone; hinge.userData.mount = mount; hinge.userData.H = H; hinge.userData.W = W;
    rig.chest.add(mount); mount.visible = false;
    return hinge;
  }
  // How far forward the front of the chest is at the ATAK's mount (chest-local z, forward negative): the frontmost surface of
  // whatever's worn there (the torso, a vest, a carrier, its plate and pouches), across the mount's width at its height. The mount's
  // plate goes flat against it, so the phone sits on the chest whatever's on it (a slick carrier's plate, a soft vest, a shirt).
  function chestFront(rig: Rig, y0: number, y1: number, hw: number) {
    // (rays from in front straight back at the chest across where the plate goes: it rests on the frontmost thing any of them meets)
    const meshes: THREE.Object3D[] = [], mt = rig.atak && rig.atak.userData.mount;
    rig.chest.traverse((o: THREE.Object3D) => { if ((o as THREE.Mesh).isMesh && o.visible) meshes.push(o); });
    // (not the phone itself, and not what's held out in front of the chest or hung off it: the arms, the gun in the hands or slung,
    // a grenade in the hand. Only what's worn on the chest: the shirt, a vest, a carrier and its plate and pouches)
    const skip = new Set<THREE.Object3D>();
    for (const r of [mt, rig.armL && rig.armL.sh, rig.armR && rig.armR.sh, rig.gunMount, rig.slingMount, rig.hipMount, rig.gun, rig.neck]) if (r) r.traverse((o: THREE.Object3D) => skip.add(o));
    const list = meshes.filter((o) => !skip.has(o)), rc = new T.Raycaster(), o = new T.Vector3(), d = new T.Vector3();
    let z = rig.fit ? -rig.fit.chestF : Infinity; // (a body's own chest isn't a mesh on the chest joint: its measure)
    for (const x of [-hw, -hw / 2, 0, hw / 2, hw]) for (const y of [y0, (y0 + y1) / 2, y1]) {
      o.set(x, y, -0.6); l2w(rig.chest, o); d.set(x, y, 0); l2w(rig.chest, d); d.sub(o); const len = d.length(); d.divideScalar(len);
      rc.set(o, d); rc.far = len + 0.3;
      const h = rc.intersectObjects(list, false)[0];
      if (h) { const q = w2l(rig.chest, h.point.clone()); if (q.z < z) z = q.z; } // (a flat plate rests on whatever stands furthest out)
    }
    return Number.isFinite(z) ? z : -0.12;
  }
  // A rider's swing (rig.zipSw): a pendulum hung from the trolley's handle (about a metre down to where they weigh), pushed back by
  // being speeded up, forward by being slowed, and leant back a little by the speed itself (the wind); v is how fast they're going
  // along the line (m/s). Their own view (js/player.ts) runs the same, from their own motion.
  function zipSwing(sw: ZipSwing, v: number, dt: number) {
    if (!(dt > 0)) return;
    const f = sw.v + (v - sw.v) * Math.min(1, dt * 3); sw.a = (f - sw.v) / dt; sw.v = f; // (their speed as the trolley picks it up: over a third of a second or so, not all at once)
    for (let left = Math.min(dt, 0.25); left > 1e-6; left -= 0.02) {
      const h = Math.min(left, 0.02);
      sw.w += (-9.5 * (sw.th + 0.011 * sw.v) - 1.5 * sw.w - 0.3 * sw.a) * h; sw.th = G_U.clamp(sw.th + sw.w * h, -0.7, 0.7);
    }
  }
  function update(rig: Rig, dt: number, p: any) {
    const U = G_U, s = rig.scale;
    const root = rig.root;
    // velocity in the rig's local frame (for stepping)
    if (!rig.lastPos) rig.lastPos = p.pos.clone();
    const dv = _a.subVectors(p.pos, rig.lastPos!);
    rig.lastPos!.copy(p.pos);
    if (dt > 0) rig.vel.lerp(dv.multiplyScalar(1 / dt), Math.min(1, dt * 10));
    // A body lying still: its ragdoll asleep and its last step taken, so the pose it was drawn in is the pose it would be given
    // again (ragdollPose: between the last two steps, which are the same points). Where it was and turned as it was, nothing's
    // posed again (half a living body's cost a frame, a cleared ship's twenty-five of them about 2-3 ms). What moves it wakes it
    // first (rd.asleep false: a push, being handled or rolled, going limp) or moves its root, and it's posed as before.
    if (rig.frozen) {
      const rd = rig.rd, yaw = p.climb ? p.climb.yaw : p.zip ? rig.zipYaw : p.yaw;
      if ((rig.state === 'dead' || rig.limp) && rd && rd.asleep && !rd.roll && !rd.handled && root.position.equals(p.pos) && root.rotation.y === yaw && (rig.nvK || 0) === (rig.nvWant || 0)) { rig.deadT += dt; return; }
      rig.frozen = false;
    }
    root.position.copy(p.pos);
    // (on a zipline: facing the way they're carried, as they've been moving; lifted straight up onto it, the way they faced)
    if (p.zip) { if (rig.zipYaw == null) rig.zipYaw = p.yaw; if (Math.hypot(rig.vel.x, rig.vel.z) > 1.5) rig.zipYaw = Math.atan2(-rig.vel.x, -rig.vel.z); } else rig.zipYaw = null;
    root.rotation.set(0, p.climb ? p.climb.yaw : p.zip ? rig.zipYaw : p.yaw, 0); // (on a ladder: facing it, wherever they're looking. Level: her tilt, aboard a ship lying tilted, is put on last)
    if (rig.state !== 'dead' && !rig.limp) gunHome(rig); // (before the hands reach for it: the right hand may have turned it, below)
    // night vision flipping down or up (a third of a second, as the wearer's own: js/player.ts nvFlip)
    if (rig.nvPivot && rig.nvK !== rig.nvWant) { const w = rig.nvWant || 0; rig.nvK = (rig.nvK || 0) + Math.sign(w - (rig.nvK || 0)) * Math.min(Math.abs(w - (rig.nvK || 0)), dt / 0.32); nvPose(rig); }
    // a crossbow: its bolt's on the rail while it's loaded (a reload lays it there at 0.72, cocking the string at 0.3)
    if (rig.gun && rig.gun.userData.xb) {
      const ld = p.loaded == null ? rig.xbLoaded !== false : !!p.loaded, rl = p.reload == null ? -1 : p.reload;
      rig.xbLoaded = ld;
      GunRig.setLoaded(rig.gun, ld || rl >= 0.72, ld || rl >= 0.3);
    }

    if (rig.state === 'dead' || rig.limp) { animateDeath(rig, dt); drawDebug(rig); rig.frozen = canFreeze(rig); return; }

    const sy = Math.sin(p.yaw), cy = Math.cos(p.yaw);
    const vx = rig.vel.x, vz = rig.vel.z;
    const localRight = vx * cy - vz * sy;          // +x in rig space
    const localFwd = -(vx * sy + vz * cy);         // forward (-z) in rig space
    const speed = p.zip || p.climb ? 0 : Math.hypot(vx, vz) / s; // (carried, not walking)
    const moving = speed > 0.25 ? 1 : speed / 0.25;

    const posed = p.pose === 'handsup' || p.pose === 'cuffed' || p.pose === 'cower' || p.pose === 'takedown';
    // restrained suspects lie face down; during a takedown they're pushed over as it progresses
    const tk = p.pose === 'takedown' ? p.tk || 0 : 0;
    const proneT = p.pose === 'cuffed' ? 1 : p.pose === 'takedown' ? U.smooth(0.05, 0.42, tk) : 0;
    rig.proneW = (rig.proneW || 0) + (proneT - (rig.proneW || 0)) * Math.min(1, dt * (p.pose === 'takedown' ? 14 : 5));
    // prone, to shoot (an officer, p.prone): on their front, propped on the elbows, head up, the gun level in front;
    // the body lies out ahead of the feet, so it's slid back to keep the head over where they're looking from
    rig.proneS = (rig.proneS || 0) + ((p.prone && !posed && p.state !== 'down' ? 1 : 0) - (rig.proneS || 0)) * Math.min(1, dt * 4);
    const lie = Math.max(rig.proneW, rig.proneS);
    if (rig.proneS > 0.001) { root.position.x += Math.sin(p.yaw) * 1.45 * s * rig.proneS; root.position.z += Math.cos(p.yaw) * 1.45 * s * rig.proneS; }
    // a flashbang's dazzle (p.blind: 1 blind and deaf, 2 coming round): dazeW is any of it (the sway, the weapon hanging),
    // blindW only the blind part (hands to the eyes, head down and away); each eased, so it comes on and goes off smoothly
    rig.blindT = (rig.blindT || 0) + dt;
    rig.dazeW = (rig.dazeW || 0) + ((p.blind && !posed ? 1 : 0) - (rig.dazeW || 0)) * Math.min(1, dt * (p.blind ? 7 : 3));
    rig.blindW = (rig.blindW || 0) + ((p.blind === 1 && !posed ? 1 : 0) - (rig.blindW || 0)) * Math.min(1, dt * (p.blind === 1 ? 9 : 3));
    const dz = rig.dazeW, bw = rig.blindW, bt = rig.blindT, ph = rig.phase; // (rig.phase: this one's own start, so two stagger out of step)
    const sway = dz * (0.4 + 0.6 * bw);
    if (dz > 0.002) root.rotation.y += Math.sin(bt * 0.55 + ph) * 0.3 * sway; // (turning on the spot, not facing anyone)
    const crouchTo = p.crouch || posed ? 1 - lie : Math.max(0, Math.min(1, 0.42 * bw + 0.14 * dz)); // (hunched over, knees soft)
    rig.crouchW += (crouchTo - rig.crouchW) * Math.min(1, dt * (crouchTo < rig.crouchW && p.rise || 9)); // (rise: a suspect comes up out of cover slower than they duck)
    rig.downW += ((p.state === 'down' ? 1 : 0) - rig.downW) * Math.min(1, dt * 5);
    rig.aimW += (((p.zip ? p.aim : p.alert) && !posed && !p.blind && !rig.slung ? 1 : 0) - rig.aimW) * Math.min(1, dt * 6); // (on a zipline the gun hangs low in the one hand till they aim or fire)
    rig.lean += ((p.lean || 0) - rig.lean) * Math.min(1, dt * 8);
    rig.kick = Math.max(0, rig.kick - dt * 7);
    rig.flinch.z = Math.max(0, rig.flinch.z - dt * 5);
    if (rig.throwT >= 0) { rig.throwT += dt; if (rig.throwT > 0.9) rig.throwT = -1; }

    // gait: one full cycle = two steps, at a walker's cadence for the speed (js/footsteps.ts: longer and quicker strides as it rises)
    const stride = ReplayEnv.Footsteps ? ReplayEnv.Footsteps.stride(speed * s, rig.crouchW) / s : U.lerp(1.1, 1.8, U.clamp(speed / 6, 0, 1)) * (1 - rig.crouchW * 0.35);
    const ph0 = rig.phase;
    rig.phase += (speed * dt / stride) * Math.PI * 2;
    // a foot comes down where its lift (below) runs out: the left at phase π/2, the right at 3π/2 (js/footsteps.ts)
    if (p.feet && moving > 0.6 && !p.zip && !p.climb && p.state !== 'down' && rig.proneS < 0.3 && !posed && ReplayEnv.Footsteps
      && Math.floor((rig.phase - Math.PI / 2) / Math.PI) > Math.floor((ph0 - Math.PI / 2) / Math.PI)) ReplayEnv.Footsteps.rigStep(rig, p, speed * s);
    const bob = Math.abs(Math.sin(rig.phase)) * 0.035 * moving;

    // body: hips height, lean, downed pose
    const hipH = U.lerp(HIP_H, CROUCH_H, rig.crouchW) - bob + 0.02 * moving;
    rig.body.rotation.set(-Math.PI / 2 * 0.96 * lie, 0, 0); // tips forward about the feet
    rig.body.position.set(0, 0.12 * lie, 0);
    // on a zipline: the whole body swings from the left hand on the trolley's handle (a pendulum, zipSwing), a little more as it
    // speeds up and stops, with a slow small sway of its own, and hangs a hand's width off the line so the arm goes straight up
    if (p.zip) {
      const sw = rig.zipSw || (rig.zipSw = { th: 0, w: 0, v: 0, a: 0 }), L = Level, h = L.ZIP_HANG - L.ZIP_BAR;
      rig.zipT = (rig.zipT || 0) + dt;
      zipSwing(sw, -(rig.vel.x * Math.sin(rig.zipYaw!) + rig.vel.z * Math.cos(rig.zipYaw!)), dt); // (along the way they face)
      const th = sw.th + 0.03 * Math.sin(rig.zipT * 1.9 + rig.phase);
      rig.body.rotation.x = th; rig.body.rotation.z = 0.04 * Math.sin(rig.zipT * 1.3 + rig.phase * 2); // (turned about their hand: the feet carry the swing)
      rig.body.position.set(0.09, h * (1 - Math.cos(th)), -h * Math.sin(th));
    } else rig.zipSw = undefined;
    rig.hips.position.set(rig.lean * 0.14, U.lerp(hipH, 0.17, rig.downW), U.lerp(0, 0.06, rig.crouchW));
    rig.hips.rotation.set(0, Math.sin(rig.phase) * 0.12 * moving, 0);
    const fl = rig.flinch.z;
    rig.spine.rotation.set(-localFwd * 0.025 - rig.crouchW * 0.4 + rig.downW * 0.35 + fl * rig.flinch.x * 0.6, -rig.hips.rotation.y, -rig.lean * 0.28 + fl * rig.flinch.y * -0.6);
    const pitch = U.clamp(p.pitch || 0, -1.2, 1.2) * rig.aimW;
    rig.chest.rotation.set(pitch * 0.75 + rig.crouchW * 0.32 - rig.downW * 0.25 + rig.kick * 0.08 + rig.proneS * PRONE.prop, 0, -rig.lean * 0.25); // (prone: up on the elbows, a little)
    rig.neck.rotation.set(pitch * 0.25 - fl * rig.flinch.x * 0.3 - rig.proneW * 0.5 + rig.proneS * PRONE.neck, rig.proneW * 0.9 + rig.proneS * PRONE.turn, rig.lean * 0.3 + rig.proneS * PRONE.roll); // cheek to the floor (cuffed); head up, cheek down on the stock (prone)
    rig.head.rotation.set(0, 0, 0);
    if (dz > 0.002) {
      // staggering: the weight rocking from side to side and back and forth, the torso following it a beat behind
      const sx = Math.sin(bt * 2.1 + ph) + 0.5 * Math.sin(bt * 3.7 + ph * 2);
      rig.hips.position.x += sx * 0.045 * sway; rig.hips.position.z += Math.sin(bt * 1.6 + ph * 3) * 0.03 * sway;
      rig.spine.rotation.z += -sx * 0.1 * sway; rig.spine.rotation.x += (0.12 * bw + 0.03 * Math.sin(bt * 1.3 + ph)) * dz;
      // the head: down and turned away from the light while blind, rolling round slowly and never settling on anything
      rig.neck.rotation.x += 0.4 * bw; rig.neck.rotation.y += 0.22 * bw + 0.3 * Math.sin(bt * 0.8 + ph) * sway;
      rig.head.rotation.y += 0.4 * Math.sin(bt * 1.9 + ph * 2) * sway;
      rig.head.rotation.x += 0.22 * Math.sin(bt * 1.4 + ph * 4) * sway;
      rig.head.rotation.z += 0.12 * Math.sin(bt * 1.1 + ph) * sway;
      // coming round: blinking and shaking the head clear in quick bursts every second or two
      const burst = Math.pow(Math.max(0, Math.sin(bt * 3.3 + ph)), 6), shk = burst * (1 - bw) * dz;
      rig.head.rotation.y += Math.sin(bt * 24) * 0.17 * shk; rig.head.rotation.x += Math.sin(bt * 19 + 1) * 0.07 * shk;
    }

    // gun: shouldered when alert, low-ready otherwise; pistols held out in front
    const gi = rig.gunInfo;
    const pistol = gi && gi.pistol;
    const mount = rig.gunMount;
    const lowTurn = pistol ? LOW.pistolTurn : LOW.rifleTurn;
    mount.rotation.set(U.lerp(lowTurn[0], 0, rig.aimW) + rig.kick * 0.12 + rig.proneS * (Math.PI / 2 * 0.96 - PRONE.prop), U.lerp(lowTurn[1], 0, rig.aimW), 0); // (prone: back up level, off the chest lying flat)
    if (pistol) mount.position.set(0.02, 0.27, -0.46);
    else mount.position.set(0.12, 0.28 - (gi ? gi.sy * 0.6 : 0), -0.21 + rig.kick * 0.04); // (well out in front, the support arm bent)
    // a bullpup's grip (and so its butt) is well forward of a rifle's: back with it, so the butt's in the shoulder
    const pup = gi && !pistol ? Math.max(0, gi.grip[0] - 0.05) : 0;
    if (pup) { mount.position.z += pup * rig.aimW * (1 - rig.proneS); mount.position.y -= pup * rig.proneS; }
    // lowered, the gun's where the arms hold one with the wrists near straight (LOW): its grip low in front of the belly, the muzzle
    // down 30 to 40 degrees, a long gun's stock back against the chest
    if (rig.gun && gi && rig.aimW < 0.999) {
      rig.gun.updateMatrix();
      const low = (pistol ? LOW.pistol : LOW.rifle).clone().sub(new T.Vector3(gi.grip[2], gi.grip[1], -gi.grip[0]).applyMatrix4(rig.gun.matrix).applyQuaternion(mount.quaternion));
      if (!pistol) low.z += rig.kick * 0.04;
      mount.position.lerp(low, 1 - rig.aimW);
    }
    if (rig.proneS > 0.001) { mount.position.x += (PRONE.gunX - mount.position.x) * rig.proneS; mount.position.z += PRONE.gunUp * rig.proneS; mount.position.y += PRONE.gunFwd * rig.proneS; } // (in under the cheek, up off the ground)
    if (p.zip) { // one-handed: the gun out low at the right hip's side, a long one laid over the forearm, up to level as they aim
      const k = 1 - rig.aimW;
      if (!pistol) { mount.position.x += 0.04 * k; mount.position.y -= 0.07 * k; mount.position.z += 0.06 * k; mount.rotation.x += 0.45 * k; mount.rotation.y = 0.12 * k; }
      else { mount.position.y -= 0.05 * k; mount.rotation.x -= 0.2 * k; }
    }
    if (dz > 0.002) { mount.rotation.x -= 0.75 * dz; mount.position.y -= 0.1 * dz; mount.position.z += 0.06 * dz; } // (the weapon lowered, hanging from the hand: it can't be aimed)
    if (rig.throwT >= 0 && !rig.throwHand) mount.rotation.x -= 0.6 * Math.sin(Math.PI * Math.min(1, rig.throwT / 0.9));
    // a reload: the gun canted toward the support hand; inspecting it: rolled over and turned to look along it
    const rl = p.reload != null && p.reload >= 0 ? p.reload : -1, ins = p.inspect != null && p.inspect >= 0 ? p.inspect : -1;
    if (rl >= 0) { const k = Math.sin(Math.PI * Math.min(1, rl)); mount.rotation.z += 0.5 * k; mount.rotation.x += 0.12 * k; mount.position.y -= 0.03 * k; }
    if (p.rack != null && p.rack >= 0) { const k = Math.sin(Math.PI * Math.min(1, p.rack)); mount.rotation.z += 0.3 * k; mount.rotation.x += 0.08 * k; mount.position.z += 0.03 * k; } // (a manual action worked by hand: bolt, pump, lever: the gun canted to the hand on it and drawn back a little)
    if (ins >= 0) { const k = U.smooth(0, 0.15, ins) * (1 - U.smooth(0.85, 1, ins)); mount.rotation.z -= 1.0 * k; mount.rotation.y += 0.55 * k; mount.position.y += 0.05 * k; mount.position.z += 0.06 * k; }
    // a shield: up when they're alert (shieldUp: even reloading), square in front of them, the viewport at the eyes (one with none, its top at them: they look over
    // it); otherwise down at the left side, turned out. A pistol up with it is held one-handed out past its right edge.
    if (rig.shield) {
      const d = rig.shield.userData.shield as ShieldDef, up = (p.shieldUp ?? p.alert) && !p.pose ? 1 : 0, sm = rig.shieldMount!;
      rig.shieldW = U.lerp(rig.shieldW || 0, up, Math.min(1, dt * 5));
      const w = rig.shieldW, cw = rig.crouchW || 0;
      // (square to where they face, not to the chest: kneeling turns and bends the chest, the shield stays to the front)
      wc(rig.chest); wc(root);
      const cf = _shF.set(0, 0, -1).transformDirection(wf(rig.chest)).applyQuaternion(_shQ.copy(wquat(root, _shQ)).invert());
      const relYaw = Math.atan2(-cf.x, -cf.z), relPitch = Math.asin(U.clamp(cf.y, -1, 1));
      if (d.port) { // (the viewport at the eyes, held square; the pistol out past its right edge)
        const yUp = 0.42 + d.port.down - d.h / 2 - 0.06 * cw; // (crouched: down to the floor with them, the legs behind it)
        sm.position.set(U.lerp(-0.3, -0.06, w), U.lerp(-0.3, yUp, w), U.lerp(-0.1, -0.42, w));
        sm.rotation.set(U.lerp(0.12, 0, w), U.lerp(1.25, 0.06, w), U.lerp(0.06, 0, w));
        if (pistol) mount.position.x = U.lerp(mount.position.x, -0.06 + d.w / 2 + 0.07, w * rig.aimW);
      } else { // (no window: held lower and tilted back, its top edge under the sights as a rest, the pistol laid across it and aimed over it; it
        // covers the body from the chin down, the head looks over it)
        const TILT = 0.3, top = 0.22 - 0.04 * cw, yUp = top - (d.h / 2) * Math.cos(TILT), zTop = -0.42 + (d.h / 2) * Math.sin(TILT);
        sm.position.set(U.lerp(-0.3, -0.03, w), U.lerp(-0.3, yUp, w), U.lerp(-0.1, -0.42, w));
        sm.rotation.set(U.lerp(0.12, TILT, w), U.lerp(1.25, 0, w), U.lerp(0.06, 0, w));
        if (pistol) { const k = w * rig.aimW; mount.position.x = U.lerp(mount.position.x, -0.03, k); mount.position.y = U.lerp(mount.position.y, top + 0.08, k); mount.position.z = U.lerp(mount.position.z, zTop - 0.1, k); }
      }
      sm.rotation.y -= relYaw * w; sm.rotation.x -= relPitch * w;
      { const th = -relYaw * w, c = Math.cos(th), sn = Math.sin(th), px = sm.position.x, pz = sm.position.z; sm.position.x = px * c + pz * sn; sm.position.z = -px * sn + pz * c; } // (and where it's held: out in front of them)
    }


    // legs: feet planted on a stepping cycle along the travel direction
    const dirLen = Math.hypot(localRight, localFwd) || 1;
    const dX = localRight / dirLen, dZ = -localFwd / dirLen;    // rig-local travel direction (z = back)
    const stepLen = Math.min(stride * 0.27, 0.42) * moving;
    for (const [leg, side] of [[rig.legL, -1], [rig.legR, 1]] as [RigLeg, number][]) {
      const ph = rig.phase + (side > 0 ? Math.PI : 0);
      const swing = Math.sin(ph), lift = Math.max(0, Math.cos(ph)) * 0.13 * moving * (1 - rig.crouchW * 0.5);
      let fx = side * U.lerp(0.11, 0.16, rig.crouchW) + dX * swing * stepLen + rig.lean * 0.05;
      let fz = dZ * swing * stepLen + rig.crouchW * (side > 0 ? 0.42 : -0.32);
      if (rig.downW > 0.5) { fz = -0.75; fx = side * 0.16; }
      let fy = 0.06 + lift;
      if (dz > 0.002) { const w = bt * 2.1 + (side > 0 ? Math.PI : 0); fz += Math.sin(w) * 0.07 * sway; fx += Math.sin(w * 0.5) * 0.03 * sway; fy += Math.max(0, Math.cos(w)) * 0.035 * sway; } // (shuffling, feet barely leaving the floor)
      let legPole = null;
      if (rig.proneS > 0.01) { // prone: legs spread, toes down; the right knee drawn up and out to the side
        const k = rig.proneS, [px, py, pz] = side > 0 ? PRONE.footR : PRONE.footL;
        fx = U.lerp(fx, px, k); fy = U.lerp(fy, py, k); fz = U.lerp(fz, pz, k);
        legPole = l2w(rig.body, _d.set(side * 1.2, side > 0 ? 0.9 : 0.6, 0.12)).clone();
      }
      if (p.act && p.act.kind === 'kick' && side > 0) { const k = G_U.kickFoot(p.act.t); fx = 0.1; fy = k.y; fz = k.z; } // right leg kicks
      const target = l2w(rig.body, _c.set(fx, fy, fz)).clone();
      const pole = l2w(rig.body, _d.set(fx, 0.6, -1.2)).clone();
      if (legPole) pole.lerp(legPole, U.smooth(0.3, 0.9, rig.proneS)); // (the knees turn out once the body's most of the way down, not as it starts)
      ik(leg.th, leg.sh, THIGH * s, SHIN * s, target, pole);
    }

    // arms: hands on the gun's grip and support points; right arm can override to throw
    const shL = rig.armL.up, shHome = shL.userData.home || (shL.userData.home = shL.position.clone());
    shL.position.copy(shHome); // (the left shoulder, unless it's reaching: below)
    rig.curl[0] = rig.curl[1] = p.pose === 'handsup' ? 0.05 : p.pose === 'cuffed' || (p.pose === 'takedown' && tk > 0.5) ? 0.4 : CURL_REST; // (open hands up; loosely closed behind the back)
    if (posed) {
      // hands up / hands behind the back / hands over the head
      for (const [arm, side] of [[rig.armL, -1], [rig.armR, 1]] as [RigArm, number][]) {
        let tgt, pole;
        const behind = p.pose === 'cuffed' || (p.pose === 'takedown' && tk > 0.5);
        if (p.pose === 'takedown' && tk < 0.42) { // shoved forward: hands come down to break the fall
          const up = l2w(rig.head, new T.Vector3(side * 0.22, 0.34, -0.04)), out = l2w(rig.chest, new T.Vector3(side * 0.3, 0.1, -0.5));
          tgt = up.lerp(out, U.smooth(0.05, 0.35, tk)); pole = l2w(rig.chest, new T.Vector3(side * 0.9, 0.2, 0.1));
        } else if (p.pose === 'takedown' && !behind) { // flat on the floor, arms out, waiting to be pulled back
          tgt = l2w(rig.chest, new T.Vector3(side * 0.55, 0.1, -0.1)); pole = l2w(rig.chest, new T.Vector3(side * 0.9, 0.4, 0.3));
        } else if (behind) { tgt = l2w(rig.hips, new T.Vector3(side * 0.04, 0.06, 0.22)); pole = l2w(rig.chest, new T.Vector3(side * 0.7, -0.2, 0.2)); }
        else if (p.pose === 'handsup') { tgt = l2w(rig.head, new T.Vector3(side * 0.22, 0.34, -0.04)); pole = l2w(rig.chest, new T.Vector3(side * 0.9, 0.2, 0.1)); }
        else if (p.pose === 'cower') { tgt = l2w(rig.head, new T.Vector3(side * 0.08, 0.24, 0.02)); pole = l2w(rig.chest, new T.Vector3(side * 0.6, 0.2, -0.7)); }
        else { tgt = l2w(rig.hips, new T.Vector3(side * 0.04, 0.06, 0.22)); pole = l2w(rig.chest, new T.Vector3(side * 0.7, -0.2, 0.2)); }
        // and the hands turned with it (the wrists where they were: the tie's on them): palms out behind the back, the fingers down; up
        // to the front; flat on the head; out ahead to break the fall, then flat on the floor
        const D = (o: THREE.Object3D, x: number, y: number, z: number) => new T.Vector3(x, y, z).transformDirection(wf(o));
        const N = behind ? D(rig.hips, 0, 0, 1) : p.pose === 'handsup' ? D(rig.chest, 0, 0, -1) : p.pose === 'cower' ? D(rig.head, 0, -1, 0) : p.pose === 'takedown' && tk < 0.42 ? D(rig.chest, 0, -0.7, -0.7) : D(rig.chest, 0, 0, -1);
        const F = behind ? D(rig.hips, side * 0.3, -1, 0) : p.pose === 'handsup' ? D(rig.chest, 0, 1, 0) : p.pose === 'cower' ? D(rig.head, -side * 0.5, 0, -0.85) : p.pose === 'takedown' && tk < 0.42 ? D(rig.chest, side * 0.3, 0, -1) : D(rig.chest, side, 0.3, 0);
        gripHand(rig, arm, tgt, N, F, pole, WRIST, rig.curl[side > 0 ? 0 : 1]);
      }
    } else if (rig.gun && gi && !rig.slung) {
      // held out in front: a long gun's forend can be past where the left arm reaches; it comes back along itself
      // till the support hand's on it
      if (!gi.pistol && !p.zip) { // (one-handed on a zipline: the left's on the trolley)

        const S = l2w(rig.gun, _a.copy(rig.gunHold!.support.at)), P = wpos(rig.armL.up, _b);
        const f = _c.set(0, 0, -1).transformDirection(wf(rig.gun)), D = _d.subVectors(S, P), R = (UARM + FARM) * s * 0.98;
        // first the shoulder rolls forward toward it (as reaching does), up to 7 cm; then the gun comes back
        const far = D.length() - R;
        if (far > 0) {
          P.addScaledVector(D, Math.min(0.07 * s, far) / D.length()); shL.position.copy(w2l(shL.parent!, _e.copy(P)));
          D.subVectors(S, P);
        }
        const df = D.dot(f), over = D.lengthSq() - R * R;
        if (over > 0) {
          const back = df - Math.sqrt(Math.max(0, df * df - over));
          if (back > 0) rig.gunMount.position.addScaledVector(_e.set(0, 0, 1).applyQuaternion(rig.gunMount.quaternion), back / s);
        }
      }

      const grip = l2w(rig.gun, new T.Vector3(gi.grip[2], gi.grip[1], -gi.grip[0]));
      let rTarget = grip;
      if (rig.throwT >= 0) {
        const t = rig.throwT / 0.9;
        const wind = t < 0.45 ? t / 0.45 : 1 - (t - 0.45) / 0.55;
        rTarget = l2w(rig.chest, new T.Vector3(0.28, U.lerp(0.3, 0.55, wind), U.lerp(-0.45, 0.25, wind)));
      }
      // the elbows: out and down beside you standing; prone, planted on the ground ahead of the shoulders
      const elbow = (side: any, stand: any) => { const q = l2w(rig.chest, stand); if (rig.proneS! > 0.01) q.lerp(l2w(rig.root, new T.Vector3(side * PRONE.elbowX, PRONE.elbowY, PRONE.elbowZ)), rig.proneS!); return q; };
      // the hands, each turned to the gun (gripHand): the right closed round the grip, the palm on its right side, the fingers round its
      // front and the hand along the bore (a raked grip runs back across the palm, as it does in a hand); the left under the forend, the
      // palm up and to the right and the fingers round its far side, reaching forward a little, or closed round a foregrip, or on a pistol
      // over the right hand on the grip's left side. Off the gun (a throw, a reload) the wrist comes straight again.
      const gm = wf(rig.gun), HD = rig.gunHold!, D = (u: THREE.Vector3) => u.clone().transformDirection(gm); // (the hands' frames on this gun, in the world)
      const poleR = elbow(1, LOW.poleR.clone().lerp(AIM_POLE_R, rig.aimW)), poleL = elbow(-1, LOW.poleL.clone().lerp(AIM_POLE_L, rig.aimW)); // (lowered: the elbows back by the ribs)
      if (rig.throwT >= 0) { ik(rig.armR.up, rig.armR.lo, UARM * s, FARM * s, rTarget, poleR); rig.curl[0] = 0.6; }
      else {
        // (a powered body going weak holds it as the old figure did, the wrist straight on the grip: its simulated arm sags from there, and
        // the gun with it, rather than folding up with the hand cocked back to the grip: powerStep)
        const wk = rig.powered && p.str != null ? 1 - U.clamp((p.str - 0.4) / 0.35, 0, 1) : 0;
        const off = gripHand(rig, rig.armR, rTarget, D(HD.grip.palm), D(HD.grip.fingers), poleR, wk ? HAND_GRIP.clone().multiplyScalar(1 - wk) : HAND_GRIP, 1, 1 - wk, U.lerp(LOW.wrist, Math.PI, rig.aimW));
        if (off) { // (lowered, past what a wrist bends: the gun turns with the hand, about the wrist)
          const wp = wpos(rig.armR.wr, new T.Vector3()), g = rig.gun, M = new T.Matrix4();
          M.makeTranslation(-wp.x, -wp.y, -wp.z).premultiply(new T.Matrix4().makeRotationFromQuaternion(off)).premultiply(new T.Matrix4().makeTranslation(wp.x, wp.y, wp.z)).multiply(wf(g));
          M.premultiply(new T.Matrix4().copy(wf(g.parent!)).invert()).decompose(g.position, g.quaternion, g.scale);

        }
      }
      const supp = l2w(rig.gun, HD.support.at.clone());
      // the support hand in a reload: to the magazine, down to a pouch on the belt, back up with the new one,
      // seating it; in a magazine check: the magazine out and up in front of the chest
      const well = l2w(rig.gun, new T.Vector3(gi.grip[2], gi.grip[1] - 0.07, -(gi.grip[0] + 0.09)));
      let sp = supp;
      // (an MP5's slap reload, js/vmanim.ts slapState: the hand on the handle as it is drawn back and turned up, the magazine change (a run through the magazine's own path, from SLAP.mag0
      // to SLAP.mag1), then the slap that sends it home; the handle's own node moves with it)
      const hd = rig.gun.userData.handle as THREE.Object3D | undefined, hi = gi && gi.handle && gi.handle.lock ? gi.handle : null;
      let ru = rl, sh: { on: THREE.Vector3; k: number } | null = null;
      if (hd && hi) {
        const SL = VMAnim.SLAP, st = rl >= 0 ? VMAnim.slapState(rl) : { back: 0, lock: 0, hand: 0 }, home = rig.gun.userData.handleHome as THREE.Vector3;
        hd.position.copy(home); hd.position.z += st.back * hi.travel; hd.rotation.z = -hi.lock! * st.lock;
        if (rl >= 0) {
          ru = U.clamp((rl - SL.mag0) / (SL.mag1 - SL.mag0), 0, 1);
          const g0 = hi.grab || [hi.f, hi.y, hi.x], c = hi.y, dx = g0[2], dy = g0[1] - c, a = -hi.lock! * st.lock; // (the grab point turned about the tube's axis, as js/vmanim.ts slapGrab)
          const onH = l2w(rig.gun, new T.Vector3(dx * Math.cos(a) - dy * Math.sin(a), dy * Math.cos(a) + dx * Math.sin(a) + c, -g0[0] + st.back * hi.travel));
          sh = { on: onH, k: st.hand };
        }
      }
      if (rl >= 0) {
        const pouch = l2w(rig.hips, new T.Vector3(-0.2, 0.06, -0.12)), L2 = (a: THREE.Vector3, b: THREE.Vector3, u: number) => a.clone().lerp(b, U.smooth(0, 1, u));
        sp = ru < 0.15 ? L2(supp, well, ru / 0.15) : ru < 0.35 ? L2(well, pouch, (ru - 0.15) / 0.2) : ru < 0.6 ? L2(pouch, well, (ru - 0.35) / 0.25) : ru < 0.82 ? well : L2(well, supp, (ru - 0.82) / 0.18);
        if (sh) sp = L2(sp, sh.on, sh.k);
      } else if (p.magChk != null && p.magChk >= 0) sp = well.clone().lerp(l2w(rig.chest, new T.Vector3(-0.04, 0.32, -0.4)), U.smooth(0.25, 1, p.magChk));
      const wL = 1 - U.smooth(0.02, 0.08, sp.distanceTo(supp) / s);
      if (wL < 0.01) { ik(rig.armL.up, rig.armL.lo, UARM * s, FARM * s, sp, poleL); rig.curl[1] = 0.4; }
      else { // (closed round a foregrip, over the firing hand on a pistol, the palm under a forend: GunRig.holds)
        const k = HD.support.kind, c = k === 'pistol' ? U.lerp(0.55, 0.9, wL) : k === 'fg' ? U.lerp(0.4, 1, wL) : U.lerp(0.4, 0.75, wL);
        gripHand(rig, rig.armL, sp, D(HD.support.palm), D(HD.support.fingers), poleL, HD.support.hold === 'closed' ? HAND_GRIP : HAND_PALM, c, wL, U.lerp(LOW.wrist, Math.PI, rig.aimW));
      }
      // the magazine: in the support hand from when it comes out to when the new one's seated (or while it's
      // checked), otherwise on the gun
      const mg = rig.gun.userData.mag;
      if (mg) {
        const inHand = (ru >= 0.15 && ru < 0.8) || (p.magChk != null && p.magChk >= 0.12);
        if (inHand) {
          const hp = l2w(rig.armL.wr, new T.Vector3(0.04, -0.07, -0.01)); // (in the palm)
          mg.position.copy(w2l(rig.gun, hp));
          rig.curl[1] = 0.6; // (closed round it)
        } else mg.position.copy(rig.gun.userData.magHome);
        mg.visible = !p.nomag || inHand; // (a gun with its magazine out has none on it)
      }
      // the bolt catch (part_catch, js/vmanim.ts CATCH_LOCK): up while the gun is held open on an empty magazine, down once it's loaded (the thumb's press is the last of the reload)
      const bcg = rig.gun.userData.catch as THREE.Object3D | undefined;
      if (bcg) bcg.rotation.x = (p.loaded != null && !p.loaded ? 1 : 0) * 0.14;
      // the bipod's legs: down when they've put it down (a quarter of a second either way)
      if (rig.gun.userData.bipod) { rig.bipodK = U.clamp((rig.bipodK || 0) + (p.bipod ? 1 : -1) * dt * 4, 0, 1); GunRig.bipodPose(rig.gun.userData.bipod, rig.bipodK); }
    } else {
      // unarmed: arms swing opposite the legs
      for (const [arm, side] of [[rig.armL, -1], [rig.armR, 1]] as [RigArm, number][]) {
        arm.up.quaternion.identity(); arm.lo.quaternion.identity();
        arm.up.rotation.set(Math.sin(rig.phase + (side > 0 ? 0 : Math.PI)) * 0.55 * moving, 0, side * 0.15); // (out enough that a body's hands pass its hips)
        arm.lo.rotation.set(0.25 + 0.35 * moving, 0, 0); // elbows bend forward (the rig faces -z)
      }
    }
    // a grenade in the hand (an officer's: the weapon slung): held in front, drawn back (high overhand, low
    // underhand) with the other arm out ahead, then thrown and followed through
    const handThrow = rig.throwT >= 0 && rig.throwHand;
    if ((p.hold || handThrow) && !posed) {
      const h = p.hold || {}, under = (handThrow ? rig.throwStr : h.str) === 0, C = (x: number, y: number, z: number) => l2w(rig.chest, new T.Vector3(x, y, z));
      let rh;
      if (handThrow) {
        const t = Math.min(1, rig.throwT / 0.6), a = under ? [C(0.3, -0.32, 0.22), C(0.2, 0.06, -0.55), C(0.2, -0.18, -0.38)] : [C(0.3, 0.5, 0.16), C(0.22, 0.42, -0.6), C(0.2, 0.02, -0.42)];
        rh = t < 0.35 ? a[0].lerp(a[1], U.smooth(0, 0.35, t)) : a[1].lerp(a[2], U.smooth(0.35, 1, t));
      } else rh = h.cock ? (under ? C(0.3, -0.32, 0.22) : C(0.3, 0.5, 0.16)) : C(0.2, 0.12, -0.34);
      ik(rig.armR.up, rig.armR.lo, UARM * s, FARM * s, rh, C(0.7, -0.2, 0.3));
      const lh = h.cock || handThrow ? C(-0.24, 0.3, -0.46) : C(-0.18, 0.04, -0.3);
      ik(rig.armL.up, rig.armL.lo, UARM * s, FARM * s, lh, C(-0.7, -0.3, 0.2));
      rig.curl[0] = handThrow ? 0.3 : 0.7; rig.curl[1] = 0.15; // (round the grenade; the other hand open, out ahead)
    }
    // the grenade itself, in their right hand until it's thrown
    if (p.hold || rig.handNade) {
      if (!rig.handNade) {
        rig.handNade = { frag: new T.Mesh(new T.SphereGeometry(0.04, 10, 8), new T.MeshLambertMaterial({ color: 0x3a4a2a })), flash: new T.Mesh(new T.CylinderGeometry(0.027, 0.027, 0.1, 10), new T.MeshLambertMaterial({ color: 0x7d8388 })), tb: ReplayEnv.Views ? ReplayEnv.Views.tbMesh(0.033, 0.115) : new T.Mesh(new T.CylinderGeometry(0.033, 0.033, 0.115, 10), new T.MeshLambertMaterial({ color: 0x4c5634 })), sticky: ReplayEnv.Views ? ReplayEnv.Views.stickyMesh(0.042) : new T.Mesh(new T.SphereGeometry(0.042, 10, 8), new T.MeshLambertMaterial({ color: 0x9a8558 })) }; // (the video's worker has no js/views.ts)
        for (const m of Object.values(rig.handNade)) { m.position.set(-0.05, -0.075, -0.005); rig.armR.wr.add(m); } // (in the palm)
      }
      for (const [k, m] of Object.entries(rig.handNade)) m.visible = !!p.hold && p.hold.kind === k && !handThrow && !posed;
    }
    // looking at the ATAK (a menu is open: p.atak): the left hand pulls the phone down off its chest mount (it folds out on
    // its hinge until the screen faces up at the face); both hands hold its ends, a thumb working the screen; the head tips
    // down to it. The weapon's slung by hand first (the caller holsters it: slingSwap) and taken back up once it's folded away.
    // Eased in and out; the fold follows the left hand.
    // the weapon going to or from the sling by hand (rig.holster(on, true): slingSwap); one asked for while the ATAK's out waits for it
    // to be folded away
    if (rig.swap) swapStep(rig, dt);
    else if (rig.slingWant != null && (rig.slingWant || (rig.atakW || 0) <= 0.02)) rig.holster(rig.slingWant, true);
    // (the phone comes out once the hands are free: the weapon slung first, if there is one)
    const atakOk = !rig.swap && (!rig.gun || rig.slung);
    rig.atakW = (rig.atakW || 0) + ((p.atak && atakOk && !posed && !p.act && p.state === 'alive' ? 1 : 0) - (rig.atakW || 0)) * Math.min(1, dt * 5);
    // An officer's ATAK is always on their chest, folded flat (screen in) when it isn't being looked at (rig.atakAlways: a rig with a
    // callsign). Seated on the front of what's worn (chestFront), again whenever the kit changes.
    if (rig.atakAlways || rig.atakW > 0.01) {
      if (!rig.atak) rig.atak = makeAtak(rig);
      const mt = rig.atak.userData.mount as THREE.Object3D;
      if (!mt.visible || mt.userData.kit !== rig.kitKey) {

        mt.position.z = chestFront(rig, mt.position.y - 0.04, mt.position.y + 0.1, (rig.atak.userData.W as number) / 2) - 0.01; // (the plate's back on it)
        mt.userData.kit = rig.kitKey; mt.visible = true;
      }
    }
    if (rig.atakW > 0.01) {
      const k = U.smooth(0, 1, rig.atakW), hg = rig.atak!, ph = hg.userData.phone as THREE.Object3D, H = hg.userData.H as number, W = hg.userData.W as number;
      hg.rotation.x = ATAK_OPEN * U.smooth(0.15, 0.85, k); // (the hand reaches it first, then folds it out)
      rig.neck.rotation.x -= 0.55 * k; // head down to the screen
      const gl = hg.userData.glow as THREE.Mesh; if (gl) (gl.material as THREE.MeshBasicMaterial).opacity = (0.22 + 0.06 * Math.sin(performance.now() / 400)) * U.smooth(0.5, 1, k);

      const tap = Math.max(0, Math.sin(performance.now() / 170)) * 0.008 * k; // (a thumb taps at the map)
      const hand = (arm: RigArm, on: THREE.Vector3, pole: THREE.Vector3, w: number) => {
        const cur = l2w(arm.lo, new T.Vector3(0, -FARM, 0));
        ik(arm.up, arm.lo, UARM * s, FARM * s, cur.lerp(on, w), pole);
      };
      // landscape, held by its two ends like a phone (the left pulls it down; the right comes in a beat later, its thumb tapping)
      hand(rig.armL, l2w(ph, new T.Vector3(-W / 2 - 0.04, H * 0.45, -0.025)), l2w(rig.chest, new T.Vector3(-0.62, -0.25, -0.1)), k);
      hand(rig.armR, l2w(ph, new T.Vector3(W / 2 + 0.04, H * 0.45, -0.025 + tap)), l2w(rig.chest, new T.Vector3(0.62, -0.25, -0.1)), U.smooth(0.3, 1, k));
    } else if (rig.atak) {
      if (rig.atakAlways) { rig.atak.rotation.x = 0; const gl = rig.atak.userData.glow as THREE.Mesh; if (gl) (gl.material as THREE.MeshBasicMaterial).opacity = 0; } // (folded away on the chest)
      else (rig.atak.userData.mount as THREE.Object3D).visible = false;
    }
    // blinded (p.blind 1): a hand pressed over the eyes, the forearm across the face; with a weapon the other hand keeps it hanging
    // low, with none both hands go to the eyes
    if (bw > 0.01) {

      // (the palm flat on the eyes, the fingers across the face and up a little; the other hand's over it. Where the face is: rig.hat)
      const k = U.smooth(0, 1, bw), gw = Math.sin(bt * 2.6 + ph), hd = (x: number, y: number, z: number) => new T.Vector3(x, y, z).transformDirection(wf(rig.head));
      palmTo(rig, rig.armL, l2w(rig.hat, new T.Vector3(-0.005, 0.14, -0.117)), hd(0, 0, 1), hd(1, 0.35, 0), l2w(rig.chest, new T.Vector3(-0.55, 0.1, -0.7)), 0.15, k);
      if (!(rig.gun && rig.gunInfo && !rig.slung)) palmTo(rig, rig.armR, l2w(rig.hat, new T.Vector3(0.01, 0.125 + 0.01 * gw, -0.135)), hd(0, 0, 1), hd(-1, 0.35, 0), l2w(rig.chest, new T.Vector3(0.55, 0.1, -0.7)), 0.15, k);
    }
    // on the radio (p.radio): the left hand goes up to the headset's ear cup and stays there (the gun hand keeps the weapon), the head tilted to it
    rig.radioW = (rig.radioW || 0) + ((p.radio && !posed && !p.blind ? 1 : 0) - (rig.radioW || 0)) * Math.min(1, dt * 7);
    if (rig.radioW > 0.01) {

      const k = U.smooth(0, 1, rig.radioW), hd = (x: number, y: number, z: number) => new T.Vector3(x, y, z).transformDirection(wf(rig.head));
      palmTo(rig, rig.armL, l2w(rig.hat, new T.Vector3(-0.128, 0.12, 0)), hd(1, 0, 0), hd(0, 1, 0.25), l2w(rig.chest, new T.Vector3(-0.8, -0.1, -0.1)), 0.3, k); // (the palm on the cup)
      rig.head.rotation.z -= 0.12 * k;
    }
    // door actions: one hand reaches for the handle / door edge (players use the right hand with the
    // weapon put away; an enemy with a gun in hand uses his free left hand)
    if (p.act && (p.act.kind === 'open' || p.act.kind === 'close')) {
      const h = p.act.kind === 'open' ? G_U.openHand(p.act.t) : G_U.closeHand(p.act.t);
      const left = p.act.hand === 'L', arm = left ? rig.armL : rig.armR, sx = left ? -1 : 1;
      const tgt = l2w(rig.body, new T.Vector3(h.x * sx, h.y, h.z));
      ik(arm.up, arm.lo, UARM * s, FARM * s, tgt, l2w(rig.chest, new T.Vector3(sx * 0.7, -0.3, 0.2)));
    }
    // zip-tying: kneel over them, shove them down, then both hands at their wrists
    if (p.act && p.act.kind === 'zip') {
      const t = p.act.t, S = U.smooth, reach = p.act.pull ? 1 : S(0, 0.14, t), spread = t < 0.45 ? 0.12 : 0.06;
      for (const [arm, side] of [[rig.armL, -1], [rig.armR, 1]] as [RigArm, number][]) {
        // on the person (their back, then their wrists) when we know where they are
        const on = p.act.pt ? w2l(rig.body, p.act.pt.clone()).add(new T.Vector3(side * spread, 0.03, 0)) : new T.Vector3(side * 0.08, 0.32, -0.58);
        const local = new T.Vector3(side * 0.25, 0.85, -0.15).lerp(on, reach);
        ik(arm.up, arm.lo, UARM * s, FARM * s, l2w(rig.body, local), l2w(rig.chest, new T.Vector3(side * 0.7, -0.3, 0.2)));
      }
    }
    // bagging evidence: pick it up off the floor, hold the envelope, set it down
    if (p.act && p.act.kind === 'bag') {
      const { reach, lift, envUp: env, down } = U.bagPhases(p.act.t);
      const rh = new T.Vector3(0.25, 0.8, -0.1).lerp(new T.Vector3(0.12, 0.1, -0.5), reach).lerp(new T.Vector3(0.05, 0.62, -0.42), lift).lerp(new T.Vector3(0.1, 0.1, -0.5), down);
      const lh = new T.Vector3(-0.25, 0.8, -0.1).lerp(new T.Vector3(-0.08, 0.6, -0.4), env).lerp(new T.Vector3(-0.08, 0.1, -0.5), down);
      ik(rig.armR.up, rig.armR.lo, UARM * s, FARM * s, l2w(rig.body, rh), l2w(rig.chest, new T.Vector3(0.7, -0.3, 0.2)));
      ik(rig.armL.up, rig.armL.lo, UARM * s, FARM * s, l2w(rig.body, lh), l2w(rig.chest, new T.Vector3(-0.7, -0.3, 0.2)));
    }
    // on a ladder (p.climb: the ladder, one of a level's crest.ladders): hands and feet on its rungs, where Level.ladderGrip has them
    // for how high their feet are; the hips held off it a little and sat down into the lower foot (so it reaches its rung),
    // the knees and elbows out from it
    if (p.climb) {
      const l = p.climb, y = p.pos.y, at = (k: any) => new T.Vector3(...Level.ladderGrip(l, y, k));
      rig.hips.position.z += 0.06; rig.hips.position.y -= 0.17; rig.spine.rotation.x -= 0.08;

      for (const [leg, side, k] of [[rig.legL, -1, 'fL'], [rig.legR, 1, 'fR']] as [RigLeg, number, string][]) ik(leg.th, leg.sh, THIGH * s, SHIN * s, at(k), new T.Vector3(l.x - 0.6, y + 0.7, l.z - side * 0.25));
      const fwd = new T.Vector3(0, 0, -1).transformDirection(wf(root)); // (closed round the rung: the palm to the ladder, the fingers up and over)
      for (const [arm, side, k] of [[rig.armL, -1, 'hL'], [rig.armR, 1, 'hR']] as [RigArm, number, string][]) gripHand(rig, arm, at(k), fwd, UP, new T.Vector3(l.x + 0.5, y + 1.0, l.z - side * 0.7), HAND_GRIP, 1);
    }
    // on a zipline (p.zip): hanging by the left hand from the handle of a trolley on the line (LevelView.zipKit, the cable ZIP_HANG over
    // their feet), the right hand with the gun (above); the body swings under it (above), the legs together, a little bent, the feet
    // kicked up and trailing the swing
    if (p.zip) {
      const L = Level;
      if (!rig.zipKit) { rig.zipKit = LevelView.zipKit(); root.add(rig.zipKit); }
      rig.zipKit.visible = true; rig.zipKit.position.set(0, L.ZIP_HANG, 0);

      gripHand(rig, rig.armL, l2w(root, new T.Vector3(0, L.ZIP_HANG - L.ZIP_BAR, 0)), new T.Vector3(0, 0, -1).transformDirection(wf(root)), UP, l2w(rig.chest, new T.Vector3(-0.55, 0.15, 0.1)), HAND_GRIP, 1); // (closed round the handle, the palm forward)
      const lag = U.clamp(-(rig.zipSw ? rig.zipSw.th : 0), 0, 0.6); // (the feet trail more the further back the swing)
      for (const [leg, side] of [[rig.legL, -1], [rig.legR, 1]] as [RigLeg, number][]) ik(leg.th, leg.sh, THIGH * s, SHIN * s, l2w(rig.body, new T.Vector3(side * 0.07, 0.2 + lag * 0.15, -0.08 - side * 0.02)), l2w(rig.body, new T.Vector3(side * 0.1, 0.6, -0.9)));
    } else if (rig.zipKit) { rig.zipKit.visible = false; rig.zipT = 0; }
    if (rig.shield && !p.zip) { // (the left hand closed round the shield's handle, the elbow out and down)

      const sw = wf(rig.shield), d = rig.shield.userData.shield as ShieldDef;
      gripHand(rig, rig.armL, l2w(rig.shield, new T.Vector3(0.04, -0.03, d.th / 2 + 0.05)), new T.Vector3(1, 0, 0).transformDirection(sw), new T.Vector3(0, 0, -1).transformDirection(sw), l2w(rig.chest, new T.Vector3(-0.5, -0.2, 0.05)), HAND_GRIP, 1);
    }
    if (rig.powered && p.str != null) powerStep(rig, dt, p.str, p.aimAt);
    else if (rig.powered) rig.rd = null!; // (far off: animated only; the body starts again from the pose when near)
    if (rig.dropped) dropGun(rig, dt);
    // aboard a ship lying tilted (a breach nose up or down): standing square to her decks, turned with her about their feet (js/level.ts tiltQ)
    if (rig.state !== 'dead' && !rig.limp && !p.zip && !p.climb && ReplayEnv.Game && ReplayEnv.Game.map) { const tq = Level.tiltQ(ReplayEnv.Game.map, p.pos.x, p.pos.y, p.pos.z); if (tq) root.quaternion.premultiply(tq); }
    poseFingers(rig);
    drawDebug(rig);
  }
  // gone limp or dead: the wrists straight and the hands half open
  function relaxHands(rig: Rig) {
    for (const a of [rig.armL, rig.armR]) a.wr.quaternion.identity();
    rig.curl[0] = rig.curl[1] = 0.35; poseFingers(rig);
  }

  // ---------------------------------------------------------------- the powered body
  // A living body is physically simulated: the ragdoll's particles and joints (below), each pulled toward where
  // the animation has put that joint by "muscles": a spring to the pose and a damper to its motion, as strong
  // as the person is (str 0..1, from the host: what blood loss has left them). Strong, they move as animated
  // but with weight: a hit jolts them, they sway as they stop. Weakening, gravity starts to win: the knees
  // buckle, they sag and stagger, and the legs strain to push back up in efforts that come and go and fade.
  // Below the collapse point they go down (forward, the way a body folds) and can't get up. Dead, the muscles
  // are gone and it's simply the ragdoll.
  // (the host's thresholds: js/server.ts)
  const COLLAPSE = 0.3, TWO_HAND = 0.4;
  const KPI_BRACE = [1, 1, 1, 1, 6, 1, 1, 1, 6, 1, 8, 1, 1, 1, 1, 1]; // left shoulder, elbow, hand
  const _gb = new T.Vector3();
  function sample(rig: Rig) { // the animated pose, at the ragdoll's particles (0 pelvis ... 15 right foot)
    const { hips, chest, neck, head, armL, armR, legL, legR } = rig;
    fresh([hips, legL.th, legR.th, chest, armL.up, armR.up, neck, head, armL.lo, armR.lo, legL.sh, legR.sh]);
    const w = (o: THREE.Object3D, x = 0, y = 0, z = 0) => atW(o, x, y, z);
    return [w(hips), w(legL.th), w(legR.th), w(chest, 0, 0.14, 0), w(armL.up), w(armR.up), w(neck), w(head, 0, 0.1, 0),
      w(armL.lo), w(armR.lo), w(armL.lo, 0, -FARM, 0), w(armR.lo, 0, -FARM, 0), w(legL.sh), w(legR.sh), w(legL.sh, 0, -SHIN, 0), w(legR.sh, 0, -SHIN, 0)];
  }
  const _gm = new T.Matrix4(), _gl = new T.Matrix4(), _gp = new T.Vector3(), _gq = new T.Quaternion(), _gs = new T.Vector3();
  // the gun back in its own place on the mount (where the animation's hands go for it); powerStep then moves it
  // with the simulated hand. Done first thing each frame, or the arms would chase where the hand took it last
  // frame (and the hand, the gun: round and round).
  // Slinging or unslinging the weapon by hand (rig.holster(on, true)): the right hand takes it from where it is to where it goes
  // (reaching back for it first, unslinging), over SWAP_T seconds, lifted a little on the way (a long gun swung up over the shoulder to the back, a pistol down to the hip),
  // the arm following its grip. While it moves it's parented where it rests when slung (so nothing else poses it), and it's
  // only put in the hands at the end. rig.swap: { on: slinging, t, Rs: its start pose in the chest's frame, base: its resting pose }.
  const SWAP_T = 0.55;
  function startSwap(rig: Rig, on: boolean) {
    const g = rig.gun!;
    if (rig.gunBaseOf === g) gunHome(rig); else { rig.gunBaseOf = g; rig.gunBase = { p: g.position.clone(), q: g.quaternion.clone(), s: g.scale.clone() }; }

    const Rs = new T.Matrix4().copy(wf(rig.chest)).invert().multiply(wf(g));
    const sl = rig.gunInfo && rig.gunInfo.pistol ? rig.hipMount : rig.slingMount;
    rig.slung = true; sl.add(g); // (in transit: posed here by swapStep, nothing else)
    rig.swap = { on, t: 0, Rs };
  }
  function endSwap(rig: Rig) {
    const sw = rig.swap!, g = rig.gun; rig.swap = null;
    if (!g) return;
    g.position.copy(rig.gunBase!.p); g.quaternion.copy(rig.gunBase!.q); g.scale.copy(rig.gunBase!.s);
    if (!sw.on) { rig.slung = false; rig.gunMount.add(g); }
  }
  function swapStep(rig: Rig, dt: number) {
    const sw = rig.swap!, g = rig.gun!, gi = rig.gunInfo;
    sw.t += dt;
    // (unslinging, the hand reaches back to it first, REACH of the time, then brings it round; slinging, it's in the hand already)
    const f = Math.min(1, sw.t / SWAP_T), REACH = 0.3, u = G_U.smooth(0, 1, sw.on ? f : Math.max(0, (f - REACH) / (1 - REACH)));

    const B = new T.Matrix4().compose(rig.gunBase!.p, rig.gunBase!.q, rig.gunBase!.s);
    const sl = g.parent!, hand = new T.Matrix4().multiplyMatrices(wf(rig.gunMount), B), rest = new T.Matrix4().multiplyMatrices(wf(sl), B);
    // slinging: from where it was in the hands (in the chest's frame, so it moves with them) to its place on the sling; unslinging: back
    const A = sw.on ? new T.Matrix4().multiplyMatrices(wf(rig.chest), sw.Rs) : rest, to = sw.on ? rest : hand;
    const p0 = new T.Vector3(), q0 = new T.Quaternion(), s0 = new T.Vector3(), p1 = new T.Vector3(), q1 = new T.Quaternion(), s1 = new T.Vector3();
    A.decompose(p0, q0, s0); to.decompose(p1, q1, s1);
    const up = new T.Vector3(0, 1, 0).transformDirection(wf(rig.chest)), out = new T.Vector3(0, 0, -1).transformDirection(wf(rig.chest));
    const pos = p0.lerp(p1, u).addScaledVector(up, Math.sin(Math.PI * u) * (gi && gi.pistol ? 0.05 : 0.16) * rig.scale).addScaledVector(out, Math.sin(Math.PI * u) * 0.08 * rig.scale);
    const W = new T.Matrix4().compose(pos, q0.slerp(q1, u), s0.lerp(s1, u));
    const L = new T.Matrix4().copy(wf(sl)).invert().multiply(W);
    L.decompose(g.position, g.quaternion, g.scale);
    // the right hand on its grip all the way (letting go over the last bit when it's slung)
    if (gi && gi.grip) {
      const grip = l2w(g, new T.Vector3(gi.grip[2], gi.grip[1], -gi.grip[0])), arm = rig.armR;
      const w = sw.on ? 1 - G_U.smooth(0.8, 1, f) : G_U.smooth(0, REACH, f), cur = l2w(arm.wr, HAND_GRIP.clone());
      const gm = wf(g), H = rig.gunHold!.grip;
      if (w > 0.01) gripHand(rig, arm, cur.lerp(grip, w), H.palm.clone().transformDirection(gm), H.fingers.clone().transformDirection(gm), l2w(rig.chest, new T.Vector3(0.7, -0.3, 0.1)), HAND_GRIP, G_U.lerp(CURL_REST, 1, w), w);
    }
    if (sw.t >= SWAP_T) endSwap(rig);
  }
  function gunHome(rig: Rig) {
    const g = rig.gun;
    if (!g) return;
    if (rig.gunBaseOf !== g) { rig.gunBaseOf = g; rig.gunBase = { p: g.position.clone(), q: g.quaternion.clone(), s: g.scale.clone() }; }
    g.position.copy(rig.gunBase!.p); g.quaternion.copy(rig.gunBase!.q); g.scale.copy(rig.gunBase!.s);
  }
  function powerStep(rig: Rig, dt: number, str: number, aimAt: THREE.Vector3 | null) {
    // the gun in their hands goes where the (simulated) right hand goes, not where the chest mount is: its pose
    // and the forearm's as animated, so it can be moved with the forearm afterwards (gun base: its own place on
    // the mount, put back each frame before anything moves it)
    // (it was put back on its mount at the start of the frame, before the arms reached for it: gunHome)
    const g = rig.gun && !rig.slung && rig.gun.parent === rig.gunMount ? rig.gun : null;

    const loAnim = g ? wf(rig.armR.lo).clone() : null, gunAnim = g ? wf(g).clone() : null;
    const Tg = sample(rig);
    // The off hand. With the strength to (str >= TWO_HAND, as on the host: it steadies their aim), it's on
    // the gun's forend where the arms are holding it now. Without, it goes to the floor beside them and props
    // them up, the elbow locked.
    const yaw = rig.root.rotation.y, fx = -Math.sin(yaw), fz = -Math.cos(yaw), rx = Math.cos(yaw), rz = -Math.sin(yaw);
    rig.braceW = (rig.braceW || 0) + ((str < TWO_HAND ? 1 : 0) - (rig.braceW || 0)) * Math.min(1, dt * 4);
    if (rig.braceW > 0.02) {
      // on the floor beside them if it can reach (down there, or folded over), else leaning on the knee
      const P0 = rig.rd && rig.rd.P, sh = P0 ? P0[4] : Tg[4], kn = P0 ? P0[12] : Tg[12], reach = rig.rd && rig.rd.armL ? rig.rd.armL : 0.56 * rig.scale;
      _gb.set(Tg[0].x - rx * 0.3 * rig.scale + fx * 0.12, rig.root.position.y + 0.04, Tg[0].z - rz * 0.3 * rig.scale + fz * 0.12);
      if (_gb.distanceTo(sh) > reach * 0.98) _gb.set(kn.x + fx * 0.03, kn.y + 0.07 * rig.scale, kn.z + fz * 0.03);
      Tg[10].lerp(_gb, rig.braceW);
    }
    else if (g && rig.gunSupport && rig.gunAimW! > 0.05) Tg[10].lerp(rig.gunSupport, rig.gunAimW!);
    let rd = rig.rd;
    if (!rd || rd.P[0].distanceTo(Tg[0]) > 1.2 * rig.scale) { // first time near, or they've jumped (a snap): start at the pose, still
      ragdollInit(rig, null); rd = rig.rd;
      rd.P.forEach((p, i) => p.copy(Tg[i])); rd.prev = Tg.map((p) => p.clone()); rd.Tprev = Tg.map((p) => p.clone());
      rd.rigid = RIGID.map(([a, b]) => [a, b, Tg[a].distanceTo(Tg[b])]); rd.min = MIN.map(([a, b, f]) => [a, b, Tg[a].distanceTo(Tg[b]) * f]);
    }
    if (rig.effPh == null) rig.effPh = Math.random() * 6.3;
    if (rd.armL == null) { const len = (a: number, b: number) => rd.rigid.find((r: number[]) => r[0] === a && r[1] === b)![2]; rd.armL = len(4, 8) + len(8, 10); } // (the left arm, straight)
    rig.effT = (rig.effT || 0) + dt;
    // weak, the legs strain: efforts to stand that come and go (and fade with the strength behind them)
    const m = str >= 0.6 ? str : str * (0.7 + 0.7 * Math.max(0, Math.sin(rig.effT * 2.4 + rig.effPh)));
    const fwd = new T.Vector3(-Math.sin(rig.root.rotation.y), 0, -Math.cos(rig.root.rotation.y));
    // unsteady: the body the muscles are trying to hold drifts about over the feet (a stagger, a sway), more the
    // weaker they are
    const sway = G_U.clamp((0.75 - str) / 0.55, 0, 1);
    if (sway > 0) {
      const t = rig.effT, a = 0.13 * sway * rig.scale, sx = Math.sin(t * 1.3 + rig.effPh) + 0.5 * Math.sin(t * 2.9 + rig.effPh * 2), sz = Math.cos(t * 0.9 + rig.effPh * 3) + 0.5 * Math.sin(t * 2.3);
      for (const [i, k] of [[0, 0.4], [1, 0.4], [2, 0.4], [3, 0.9], [4, 0.9], [5, 0.9], [6, 1], [7, 1.1], [8, 0.9], [9, 0.9], [10, 0.9], [11, 0.9]]) { Tg[i].x += sx * a * k; Tg[i].z += sz * a * k; }
    }
    const steps = stepsFor(rd, dt);
    for (let s = 0; s < steps; s++) {
      const f = (s + 1) / steps;
      rd.drive = {
        T: Tg.map((t, i) => rd.Tprev![i].clone().lerp(t, f)), Tv: Tg.map((t, i) => t.clone().sub(rd.Tprev![i]).multiplyScalar(1 / steps)),
        kp: 0.4 * Math.pow(m, 1.6), kv: Math.min(0.9, 0.9 * Math.pow(m, 1.6)), // spring to the pose, damper to its motion
        trem: str < 0.5 ? (0.5 - str) * 0.006 : 0, // trembling legs
        fall: str < COLLAPSE ? fwd : null, // going down: folding forward over the knees
        // the bracing arm: held straight and firm (it takes little strength to lean on a locked arm)
        kpI: rig.braceW > 0.02 ? KPI_BRACE.map((k) => 1 + (k - 1) * rig.braceW!) : null,
        brace: rig.braceW > 0.3 ? rd.armL * 0.93 : 0,
        self: m < 0.45, // (strong, the muscles keep the limbs apart; weak, they can tangle, so check)
      };
      rd.asleep = false; rd.still = 0;
      ragdollStep(rig, STEP);
    }
    rd.drive = null;
    if (steps) rd.Tprev = Tg;
    const twA = [rig.armL, rig.armR].map((a) => wquat(a.lo, new T.Quaternion())); // (each forearm's turn about its length, as animated)
    ragdollPose(rig);
    // the simulation has the forearms' bends but not their turn about their own length (a hand turned to the grip it holds: gripHand); given back
    [rig.armL, rig.armR].forEach((a, i) => {
      const d = wquat(a.lo, _q).invert().multiply(twA[i]), tw = _q2.set(0, d.y, 0, d.w);
      if (tw.lengthSq() > 1e-8) { a.lo.quaternion.multiply(tw.normalize()); }
    });
    // the gun moves with the right forearm: by exactly what the forearm moved from its animated pose (none at
    // full strength; weak, it sags and swings with the hand; down, it hangs from it)
    if (g) {
      _gm.copy(wf(rig.armR.lo)).multiply(_gl.copy(loAnim!).invert()).multiply(gunAnim!); // the gun's world pose now
      _gl.copy(wf(g.parent!)).invert().multiply(_gm).decompose(_gp, _gq, _gs);
      g.position.copy(_gp); g.quaternion.copy(_gq); g.scale.copy(_gs);

      // Aiming: the arms hold the gun on what they're shooting at, as hard as they still can. Strong, it's
      // dead on; weakening, it's held toward you but sags; down on the floor it's half raised. (Only for a
      // target roughly in front of them: one off to the side, they're still turning to it.)
      let aw = 0;
      if (aimAt) {
        const tx = aimAt.x - rig.root.position.x, tz = aimAt.z - rig.root.position.z, tl = Math.hypot(tx, tz) || 1;
        const facing = G_U.clamp(((tx * -Math.sin(rig.root.rotation.y) + tz * -Math.cos(rig.root.rotation.y)) / tl - 0.5) / 0.3, 0, 1);
        aw = facing;
      }
      const sag = (1 - G_U.clamp(str / 0.6, 0, 1)) * 45 * D2R; // how far off it's left: as much as the arms can't hold
      rig.gunAimW = (rig.gunAimW || 0) + (aw - (rig.gunAimW || 0)) * Math.min(1, dt * 6);
      if (rig.gunAimW > 0.01 && aimAt) {
        const gi = rig.gunInfo, grip = l2w(g, _ga.set(gi!.grip[2], gi!.grip[1], -gi!.grip[0]));
        const f = _gf.set(0, 0, -1).transformDirection(wf(g)), want = _gw.subVectors(aimAt, grip).normalize();
        const off = Math.acos(G_U.clamp(f.dot(want), -1, 1)), turn = Math.max(0, off - sag) * rig.gunAimW;
        _gq.setFromUnitVectors(f, want); if (off > 1e-4) _gq.slerp(_gI, 1 - turn / off);
        // turn the gun about the grip: its world pose = T(grip) R T(-grip) pose
        _gm.makeTranslation(-grip.x, -grip.y, -grip.z).premultiply(_gl.makeRotationFromQuaternion(_gq)).premultiply(_gr.makeTranslation(grip.x, grip.y, grip.z)).multiply(wf(g));
        _gl.copy(wf(g.parent!)).invert().multiply(_gm).decompose(_gp, _gq, _gs);
        g.position.copy(_gp); g.quaternion.copy(_gq); g.scale.copy(_gs);

      }
      // Held in a hand, the right way up: it can roll at most 25 degrees off level about its bore (a forearm
      // twisting in the simulation doesn't turn it over)
      {
        const gi = rig.gunInfo, grip = l2w(g, _ga.set(gi!.grip[2], gi!.grip[1], -gi!.grip[0]));
        const b = _gf.set(0, 0, -1).transformDirection(wf(g)), up = _gw.set(0, 1, 0).transformDirection(wf(g));
        const lv = _gb.set(0, 1, 0).addScaledVector(b, -b.y);
        if (lv.lengthSq() > 0.01) {
          lv.normalize();
          const roll = Math.atan2(_gc.crossVectors(up, lv).dot(b), up.dot(lv)), lim = 25 * D2R;
          if (Math.abs(roll) > lim) {
            _gq.setFromAxisAngle(b, roll - Math.sign(roll) * lim);
            _gm.makeTranslation(-grip.x, -grip.y, -grip.z).premultiply(_gl.makeRotationFromQuaternion(_gq)).premultiply(_gr.makeTranslation(grip.x, grip.y, grip.z)).multiply(wf(g));
            _gl.copy(wf(g.parent!)).invert().multiply(_gm).decompose(_gp, _gq, _gs);
            g.position.copy(_gp); g.quaternion.copy(_gq); g.scale.copy(_gs);

          }
        }
      }
      // the last shots' kick: the muzzle up, about the grip, coming back as fast as the arms can bring it
      if (rig.gunKick! > 1e-4) {
        const gi = rig.gunInfo, grip = l2w(g, _ga.set(gi!.grip[2], gi!.grip[1], -gi!.grip[0]));
        const ax = _gf.set(1, 0, 0).transformDirection(wf(g));
        _gq.setFromAxisAngle(ax, rig.gunKick!);
        _gm.makeTranslation(-grip.x, -grip.y, -grip.z).premultiply(_gl.makeRotationFromQuaternion(_gq)).premultiply(_gr.makeTranslation(grip.x, grip.y, grip.z)).multiply(wf(g));
        _gl.copy(wf(g.parent!)).invert().multiply(_gm).decompose(_gp, _gq, _gs);
        g.position.copy(_gp); g.quaternion.copy(_gq); g.scale.copy(_gs);

        rig.gunKick! *= Math.exp(-(str >= TWO_HAND ? 7 : 4) * (0.4 + 0.6 * G_U.clamp(str / 0.6, 0, 1)) * dt); // (as js/server.ts kickBack)
      }
      // and never through the floor (down on the ground, the hand rests on it instead)
      if (str < 0.4) {
        const low = _gbox.setFromObject(g).min.y;
        const fl = rig.root.position.y + 0.01; // (the floor they're on)
        if (low < fl) { _gp.set(0, fl - low, 0); wquat(g.parent!, _gq).invert(); g.position.add(_gp.applyQuaternion(_gq).divideScalar(g.parent!.getWorldScale(_gs).x)); }
      }
      // where the support hand should be on it (next frame, the left hand reaches for it there)
      const gi = rig.gunInfo;
      rig.gunSupport = gi && !gi.pistol && rig.gunHold ? l2w(g, (rig.gunSupport || new T.Vector3()).copy(rig.gunHold.support.at)) : null;
    } else rig.gunSupport = null;
  }
  const _gbox = new T.Box3(), _gc = new T.Vector3(), _ga = new T.Vector3(), _gf = new T.Vector3(), _gw = new T.Vector3(), _gI = new T.Quaternion(), _gr = new T.Matrix4();

  // ---------------------------------------------------------------- ragdoll
  // On death the skeleton goes limp: Verlet particles at the joints, held together by distance constraints,
  // fall under gravity onto the floor and the level's boxes (walls, doors, furniture), and the bones are
  // posed from the particles every frame. Secured bodies are rolled face down with the wrists behind the back.
  //   0 pelvis 1 hipL 2 hipR 3 chest 4 shL 5 shR 6 neck 7 head 8 elL 9 elR 10 haL 11 haR 12 knL 13 knR 14 ftL 15 ftR
  const RAD = [0.13, 0.08, 0.08, 0.14, 0.07, 0.07, 0.06, 0.12, 0.05, 0.05, 0.05, 0.05, 0.06, 0.06, 0.05, 0.05];
  const RIGID = [[0, 1], [0, 2], [1, 2], [3, 4], [3, 5], [4, 5], [3, 6], [4, 6], [5, 6], [0, 3], [1, 4], [2, 5], [6, 7], [3, 7],
    [4, 8], [8, 10], [5, 9], [9, 11], [1, 12], [12, 14], [2, 13], [13, 15]];
  // [a, b, fraction of rest length they can't get closer than]: stops the spine, neck and limbs folding flat
  const MIN = [[1, 5, 0.85], [2, 4, 0.85], [0, 6, 0.92], [4, 7, 0.9], [5, 7, 0.9], [4, 10, 0.45], [5, 11, 0.45], [1, 14, 0.6], [2, 15, 0.6], [0, 7, 0.9]];
  const GRAV = 9.8;
  // The physics runs on its own clock, whatever the frame rate: everything below is per step of STEP seconds, and a frame takes
  // as many as its time comes to (at most MAX_STEPS, so a stall doesn't pile up), the rest carried over. What's drawn is
  // between the last two steps (ragdollPose), so it's smooth at any rate.
  const STEP = 1 / 60, MAX_STEPS = 4;
  function stepsFor(rd: Ragdoll, dt: number) {
    rd.acc = (rd.acc || 0) + dt;
    const n = Math.min(MAX_STEPS, Math.floor(rd.acc / STEP + 1e-9));
    rd.acc = Math.min(rd.acc - n * STEP, STEP);
    return n;
  }
  // A dead body's going over: the pull on the upper body (m/s²), fading out over this long (s), and the feet take the other way
  // (they're what it pivots on: it's a push against the floor, not a wind)
  const TOPPLE_A = 9, TOPPLE_T = 0.6, TIP_A = 7, TIP_T = 2.5, TIP_STALL = 0.006;
  // What the solver may do to a body with nothing driving it, each step (m): a contact can only push a joint so far (PUSH, a
  // pass), and the corrections can only add so much speed to a joint (V_GAIN) or take it past V_MAX (about what a long fall comes to). A correction's a change in position, and to Verlet that's speed: without these, a joint
  // pushed out of a desk throws the body that's hanging from it.
  const PUSH = 0.015, V_GAIN = 0.03, V_MAX = 0.14, HOP_MAX = 0.16;
  // ...but a joint that's inside a wall, centre and all, is a body that's half through it: that comes out a good deal faster
  // (PUSH_IN a pass; the speed it adds is still capped, above). A wall also holds what slides along it back (WALL_FRIC of the
  // sideways speed lost on each contact), and a body being turned over (roll) is moved out of one outright (ROLL_PUSH).
  const PUSH_IN = 0.06, WALL_FRIC = 0.3, ROLL_PUSH = 1, ROLL_SLIDE = 0.03;
  // Joints aren't free: each has a range, the body has a twist limit, limbs are capsules that can't pass
  // through the torso or each other, and every joint has some friction (relative motion across a bone is
  // damped), so a limb swings and stops rather than spinning loose.
  //   cones: [joint, child, axis (in the torso frame: x right, y up the spine, z out of the back), half-angle]
  const D2R = Math.PI / 180;
  const CONES: any[] = [
    // hips: centred down and 45 deg forward, 70 deg either way (flex to ~115, extend to ~25 behind)
    [1, 12, [-0.15, -Math.cos(45 * D2R), -Math.sin(45 * D2R)], 70], [2, 13, [0.15, -Math.cos(45 * D2R), -Math.sin(45 * D2R)], 70],
    // shoulders: wide, centred down, out and a little forward
    [4, 8, [-0.55, -0.7, -0.3], 105], [5, 9, [0.55, -0.7, -0.3], 105],
  ];
  // capsules [a, b, radius] by name, and the pairs that mustn't overlap ([x, y, ignore near the root of x])
  const CAPS: Record<string, number[]> = { B1: [0, 3, 0.13], B2: [3, 6, 0.11], HD: [7, 7, 0.11], UL: [4, 8, 0.05], UR: [5, 9, 0.05], FL: [8, 10, 0.045], FR: [9, 11, 0.045],
    TL: [1, 12, 0.07], TR: [2, 13, 0.07], SL: [12, 14, 0.055], SR: [13, 15, 0.055] };
  const SELF: (string | number)[][] = [['FL', 'B1'], ['FR', 'B1'], ['FL', 'B2'], ['FR', 'B2'], ['FL', 'FR'], ['FL', 'TL'], ['FL', 'TR'], ['FR', 'TL'], ['FR', 'TR'],
    ['FL', 'UR'], ['FR', 'UL'], ['UL', 'B1', 0.35], ['UR', 'B1', 0.35], ['UL', 'UR', 0.3], ['SL', 'SR'], ['SL', 'TR'], ['SR', 'TL'], ['TL', 'TR', 0.3],
    ['SL', 'B1'], ['SR', 'B1'], ['TL', 'SR'], ['FL', 'SL'], ['FL', 'SR'], ['FR', 'SL'], ['FR', 'SR'], ['FL', 'HD'], ['FR', 'HD'], ['SL', 'HD'], ['SR', 'HD'],
    ['UL', 'TL', 0.3], ['UR', 'TR', 0.3], ['UL', 'TR'], ['UR', 'TL']];
  const _s1 = new T.Vector3(), _s2 = new T.Vector3(), _sr = new T.Vector3(), _c1 = new T.Vector3(), _c2 = new T.Vector3(), _n = new T.Vector3();
  // closest points between segments p1-q1 and p2-q2: [s, t] along each
  function closest(p1: THREE.Vector3, q1: THREE.Vector3, p2: THREE.Vector3, q2: THREE.Vector3) {
    _s1.subVectors(q1, p1); _s2.subVectors(q2, p2); _sr.subVectors(p1, p2);
    const a = _s1.dot(_s1), e = _s2.dot(_s2), f = _s2.dot(_sr), c = _s1.dot(_sr), b = _s1.dot(_s2), den = a * e - b * b;
    if (a < 1e-9 && e < 1e-9) return [0, 0];
    if (a < 1e-9) return [0, G_U.clamp(f / e, 0, 1)];
    if (e < 1e-9) return [G_U.clamp(-c / a, 0, 1), 0];
    let s = den > 1e-9 ? G_U.clamp((b * f - c * e) / den, 0, 1) : 0, t = (b * s + f) / e;
    if (t < 0) { t = 0; s = G_U.clamp(-c / a, 0, 1); } else if (t > 1) { t = 1; s = G_U.clamp((b - c) / a, 0, 1); }
    return [s, t];
  }
  // Push two capsules apart, splitting the correction over each one's ends by where they touch (equal and
  // opposite, so the body as a whole isn't shoved), at most a couple of centimetres a pass.
  function separate(P: THREE.Vector3[], A: number[], B: number[], skip: number | undefined, sc: number) {
    const [s, t] = closest(P[A[0]], P[A[1]], P[B[0]], P[B[1]]);
    if (skip && s < skip) return;
    _c1.copy(P[A[0]]).lerp(P[A[1]], s); _c2.copy(P[B[0]]).lerp(P[B[1]], t);
    _n.subVectors(_c1, _c2);
    const d = _n.length(), pen = (A[2] + B[2]) * sc - d;
    if (pen <= 0 || d < 1e-6) return;
    _n.multiplyScalar(Math.min(pen, 0.02) * 0.5 / d);
    const wa = 1 / ((1 - s) * (1 - s) + s * s), wb = 1 / ((1 - t) * (1 - t) + t * t);
    const mv = (i: number, f: number) => P[i].addScaledVector(_n, f);
    if (A[0] === A[1]) mv(A[0], 1); else { mv(A[0], (1 - s) * wa); mv(A[1], s * wa); }
    if (B[0] === B[1]) mv(B[0], -1); else { mv(B[0], -(1 - t) * wb); mv(B[1], -t * wb); }
  }
  // Keep P[b] within `max` of `axis` as seen from P[a]. The correction is shared: the limb moves toward the
  // range and the joint the other way by as much (so it can't add momentum and send the body skating off),
  // and it's capped per pass (a limb far outside its range comes back over a few steps, not in one jerk).
  const CONE_STEP = 0.025;
  function cone(P: THREE.Vector3[], a: number, b: number, axis: THREE.Vector3, max: number, k = 0.6) {
    _a.subVectors(P[b], P[a]);
    const len = _a.length();
    if (len < 1e-6) return;
    const cos = _a.dot(axis) / len, cmax = Math.cos(max);
    if (cos >= cmax) return;
    _b.copy(_a).addScaledVector(axis, -_a.dot(axis));
    if (_b.lengthSq() < 1e-9) _b.set(axis.y, -axis.x, 0); // straight opposite: pick any side
    _b.normalize().multiplyScalar(Math.sin(max) * len).addScaledVector(axis, cmax * len).add(P[a]);
    _b.sub(P[b]).multiplyScalar(k);
    const l = _b.length();
    if (l > CONE_STEP) _b.multiplyScalar(CONE_STEP / l);
    _b.multiplyScalar(0.5);
    P[b].add(_b); P[a].sub(_b);
  }
  const _ay = new T.Vector3(), _t1 = new T.Vector3(), _t2 = new T.Vector3(), _t3 = new T.Vector3();
  function ragdollInit(rig: Rig, dir: THREE.Vector3 | null) {
    const { root, hips, chest, neck, head, armL, armR, legL, legR } = rig;

    fresh([hips, legL.th, legR.th, chest, armL.up, armR.up, neck, head, armL.lo, armR.lo, legL.sh, legR.sh]); // (and the root's own ancestors, as localToWorld would)
    const w = (o: THREE.Object3D, x = 0, y = 0, z = 0) => atW(o, x, y, z);
    const P = [w(hips), w(legL.th), w(legR.th), w(chest, 0, 0.14, 0), w(armL.up), w(armR.up), w(neck), w(head, 0, 0.1, 0),
      w(armL.lo), w(armR.lo), w(armL.lo, 0, -FARM, 0), w(armR.lo, 0, -FARM, 0), w(legL.sh), w(legR.sh), w(legL.sh, 0, -SHIN, 0), w(legR.sh, 0, -SHIN, 0)];
    const s = rig.scale, dt = 1 / 60;
    // initial motion: whatever the body was doing, plus the shot shoving the upper body
    const v = rig.vel.clone().setY(0);
    const push = dir ? dir.clone().setY(0).normalize() : new T.Vector3(Math.random() - 0.5, 0, Math.random() - 0.5).normalize();
    const kick = [1, 0.4, 0.4, 2.2, 2, 2, 2.4, 2.6, 1.6, 1.6, 1.4, 1.4, -0.4, -0.4, -0.6, -0.6];
    const prev = P.map((p, i) => p.clone().sub(v.clone().multiplyScalar(0.6).addScaledVector(push, kick[i] * (0.3 + Math.random() * 0.15)).multiplyScalar(dt)));
    // knees give first: a nudge forward and down so the legs fold instead of toppling like a plank
    const fwd = new T.Vector3(-Math.sin(root.rotation.y), 0, -Math.cos(root.rotation.y));
    for (const k of [12, 13]) { prev[k].addScaledVector(fwd, -0.02); prev[k].y += 0.01; }
    const rest = (a: number, b: number) => P[a].distanceTo(P[b]);
    rig.rd = {
      P, prev, r: RAD.map((r) => r * s), still: 0, asleep: false, roll: null, on: new Uint8Array(P.length), sp: new Float32Array(P.length), // (on: what's resting on something; sp: its speed before the solver)
      rigid: RIGID.map(([a, b]) => [a, b, rest(a, b)]),
      topple: push.clone(), // the way the upper body goes over (the way the shot was travelling)
      min: MIN.map(([a, b, f]) => [a, b, rest(a, b) * f]),
    };
    rig.body.rotation.set(0, 0, 0); rig.body.position.set(0, 0, 0);
    // A body that was against a wall when it went limp (an arm out to it, the gun up, a lean): out of the wall before the first
    // step, not shoved out over the next few (it would take the rest of the body with it)
    const rd0 = rig.rd; gather(rd0);
    if (rd0.near && rd0.near.length) for (let pass = 0; pass < 4; pass++) for (let i = 0; i < P.length; i++) collide(rd0, i, true);
  }
  function relax(P: THREE.Vector3[], a: number, b: number, d: number, onlyMin: boolean) {
    const pa = P[a], pb = P[b];
    _a.subVectors(pb, pa);
    const len = _a.length() || 1e-6;
    if (onlyMin && len >= d) return;
    const k = ((len - d) / len) * 0.5;
    pa.addScaledVector(_a, k); pb.addScaledVector(_a, -k);
  }
  // Contacts are inelastic: pushing a joint out of the floor or a box also cancels its velocity into it, so
  // bodies land with a dead weight instead of springing back up. A joint pushed up off something is resting on it (rd.on).
  // The level's solids around a body, gathered once a step: a body's sixteen joints are each tested six or ten times a step,
  // and every one of those goes through this short list instead of the world's grid.
  function gather(rd: Ragdoll) {
    const map: any = ReplayEnv.Game && ReplayEnv.Game.map;
    if (!map || !map.world) { rd.near = null; return; }
    let x0 = 1e9, y0 = 1e9, z0 = 1e9, x1 = -1e9, y1 = -1e9, z1 = -1e9;
    for (const p of rd.P) { if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x; if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y; if (p.z < z0) z0 = p.z; if (p.z > z1) z1 = p.z; }
    const m = 0.5, list: any[] = rd.near || [];
    list.length = 0;
    World.query(map.world, [x0 - m, y0 - m, z0 - m], [x1 + m, y1 + m, z1 + m], (s: any) => { if (s.move) list.push(s); });
    rd.near = list;
  }
  // roll: a body being turned over by hand, out of a wall at once (not PUSH a pass)
  function collide(rd: Ragdoll, i: number, roll = false) {
    const p = rd.P[i], q = rd.prev[i], r = rd.r[i], L = Level, map: any = ReplayEnv.Game && ReplayEnv.Game.map;
    if (map && map.world) { // out of whatever solid it's in (the world's: any floor, a step, a sofa), the shallowest way
      if (!rd.near) gather(rd);
      const list = rd.near!, qx = q.x, qz = q.z; // (where it was: which face of a wall it came in by)
      for (let k = 0; k < list.length; k++) {
        const s = list[k];
        if (p.x + r <= s.min[0] || p.x - r >= s.max[0] || p.y + r <= s.min[1] || p.y - r >= s.max[1] || p.z + r <= s.min[2] || p.z - r >= s.max[2]) continue;
        const xl = p.x + r - s.min[0], xh = s.max[0] - (p.x - r), yl = p.y + r - s.min[1], yh = s.max[1] - (p.y - r), zl = p.z + r - s.min[2], zh = s.max[2] - (p.z - r);
        const ox = Math.min(xl, xh), oy = Math.min(yl, yh), oz = Math.min(zl, zh);
        if (ox <= 0 || oy <= 0 || oz <= 0) continue;
        // resting on top of it wins for anything low (bodies can end up across a sofa, or down a flight of stairs)
        if (yh <= yl && (yh < ox && yh < oz || s.max[1] - s.min[1] < 1.4 && yh < 0.5)) { p.y += Math.min(yh, roll ? ROLL_PUSH : PUSH); q.y = Math.max(q.y, p.y); rd.on[i] = 1; }
        else if (oy < ox && oy < oz) { p.y -= Math.min(yl, roll ? ROLL_PUSH : PUSH); q.y = Math.min(q.y, p.y); }
        else {
          // a wall (walls are built in cells, so there are seams along them: the shallowest way out can be along it, into the next cell).
          // It went in by one face, so it comes back out of it: the axis it was clear of before, if only one.
          const ex = qx + r <= s.min[0] || qx - r >= s.max[0], ez = qz + r <= s.min[2] || qz - r >= s.max[2];
          const alongX = ex !== ez ? ex : ox < oz;
          const cap = roll ? ROLL_PUSH : p.x > s.min[0] && p.x < s.max[0] && p.z > s.min[2] && p.z < s.max[2] ? PUSH_IN : PUSH; // (its centre in the wall: faster)
          if (alongX) {
            const left = ex ? qx < s.min[0] : xl < xh;
            p.x += left ? -Math.min(xl, cap) : Math.min(xh, cap); q.x = p.x; q.z += (p.z - q.z) * WALL_FRIC;
          } else {
            const back = ez ? qz < s.min[2] : zl < zh;
            p.z += back ? -Math.min(zl, cap) : Math.min(zh, cap); q.z = p.z; q.x += (p.x - q.x) * WALL_FRIC;
          }
        }
      }
      // rolling ground (js/world.ts terrainAt: its blocks are for rays): up out of it to lie on it as it lies
      const tr = map.world.terrain;
      if (tr) { const g = World.terrainUnder(tr, p.x, p.z) + r; if (p.y < g) { p.y = g; if (q.y < g) q.y = g; rd.on[i] = 1; } }
      return;
    }
    if (p.y < r) { p.y = r; if (q.y < r) q.y = r; rd.on[i] = 1; }
    if (!map) return;
    const tx = Math.floor(p.x / L.TS), tz = Math.floor(p.z / L.TS);
    for (let oz = -1; oz <= 1; oz++) for (let ox = -1; ox <= 1; ox++) for (const b of L.boxesAt(map, tx + ox, tz + oz)) {
      if (p.y - r > b.h || p.y + r < b.y0) continue;
      const dx = p.x - b.cx, dz = p.z - b.cz, px = b.hx + r - Math.abs(dx), pz = b.hz + r - Math.abs(dz);
      if (px <= 0 || pz <= 0) continue;
      const up = b.h + r - p.y; // or rest on top of it (bodies can end up across a sofa)
      if (b.h < 1.4 && up < px && up < pz) { p.y += up; q.y = Math.max(q.y, p.y); }
      else if (px < pz) { p.x += Math.sign(dx || 1) * px; q.x = p.x; } else { p.z += Math.sign(dz || 1) * pz; q.z = p.z; }
    }
  }
  // torso frame from the particles: x to the right, y up the spine, z out of the back
  function torsoFrame(P: THREE.Vector3[]) {
    const x = new T.Vector3().subVectors(P[5], P[4]).normalize(), y = new T.Vector3().subVectors(P[6], P[0]).normalize();
    const z = new T.Vector3().crossVectors(x, y).normalize();
    return { x, y: new T.Vector3().crossVectors(z, x), z };
  }
  function ragdollStep(rig: Rig, dt: number) {
    const rd = rig.rd, P = rd.P, prev = rd.prev;
    if (!rd.Pold) rd.Pold = P.map((p) => p.clone()); else rd.Pold.forEach((o: THREE.Vector3, i: number) => o.copy(P[i])); // (where it was: what's drawn is between this and P)
    if (rd.roll) { // rolling the body face down to secure it
      const ro = rd.roll;
      if (!ro.driven) ro.t = Math.min(1, ro.t + dt / 0.5);
      const q = new T.Quaternion().setFromAxisAngle(ro.axis, ro.angle * G_U.smooth(0, 1, ro.t));
      let sink = 0;
      const sh = ro.shift || (ro.shift = new T.Vector3());
      P.forEach((p, i) => { p.copy(ro.base[i]).sub(ro.pivot).applyQuaternion(q).add(ro.pivot).add(sh); sink = Math.max(sink, ro.ground + rd.r[i] - p.y); });
      const up = Math.max(0, sink) + ro.lift * Math.sin(Math.PI * ro.t); // nothing passes through the floor
      P.forEach((p, i) => { p.y += up; });
      // ...nor through a wall: what the turn sweeps into is pushed out of (nothing about it is physical, but it can't be
      // seen to go through), and the whole body slides away from the wall as it goes (sh), a little each step, so it isn't
      // left squashed against it
      gather(rd);
      if (rd.near && rd.near.length) {
        const was = ro.was || (ro.was = P.map(() => new T.Vector3()));
        P.forEach((p, i) => was[i].copy(p));
        for (let pass = 0; pass < 3; pass++) for (let i = 0; i < P.length; i++) collide(rd, i, true);
        let dx = 0, dz = 0;
        P.forEach((p, i) => { const ex = p.x - was[i].x, ez = p.z - was[i].z; if (Math.abs(ex) > Math.abs(dx)) dx = ex; if (Math.abs(ez) > Math.abs(dz)) dz = ez; });
        sh.x += G_U.clamp(dx, -ROLL_SLIDE, ROLL_SLIDE); sh.z += G_U.clamp(dz, -ROLL_SLIDE, ROLL_SLIDE);
      }
      P.forEach((p, i) => { prev[i].copy(p); });
      if (ro.t >= 1 && !ro.driven) { rd.roll = null; rd.asleep = false; rd.still = 0; rd.calm = 0.8; rd.pinT = 0; }
      return;
    }
    if (rd.asleep) return;
    gather(rd);
    const h = dt, h2 = h * h;
    // the shots that landed since the last step: the upper body's knocked the way they went, less the less there is of them.
    // Limp, there's no muscle behind it either, and not much to shove
    if (rd.push) {
      const J = rd.push.length(), f = Math.min(1.5, Math.sqrt(J / 4)) * (rd.drive ? 1 : 0.4);
      if (J > 1e-6) { rd.push.multiplyScalar(1 / J); for (const [i, k] of [[3, 0.055], [4, 0.045], [5, 0.045], [6, 0.05], [7, 0.055], [0, 0.02]]) prev[i].addScaledVector(rd.push, -k * f * (0.8 + Math.random() * 0.4)); }
      rd.push = null;
    }
    // A clean fall: while the spine is still upright, the chest, shoulders and head are pulled over the way
    // the body's going, so it ends up lying down rather than balanced on its knees or sitting up.
    const upright = _a.subVectors(P[6], P[0]).normalize().y;
    if (upright > 0.3 && rig.deadT < TOPPLE_T && rd.topple && !rd.handled && !rig.zipped && !rd.drive && (rd.on[14] || rd.on[15])) {
      const acc = TOPPLE_A * upright * (1 - rig.deadT / TOPPLE_T) * h2;
      for (const i of [3, 4, 5, 6, 7]) P[i].addScaledVector(rd.topple, acc);
      for (const i of [14, 15]) P[i].addScaledVector(rd.topple, -acc * 2.5);
    }
    // Come to a stop sitting up, or propped on its knees: nothing's holding it there, so it goes on over the way it was going.
    // The knees and feet take the other way: it turns it over, and can't drive it anywhere.
    if (upright > 0.45 && !rd.drive && rig.deadT >= TOPPLE_T && rig.deadT < TIP_T && !rd.handled && !rig.zipped && !rd.roll && rd.topple && rd.sp[3] < TIP_STALL && rd.sp[6] < TIP_STALL && (rd.on[0] || rd.on[1] || rd.on[2] || rd.on[12] || rd.on[13])) {
      const acc = TIP_A * h2;
      for (const i of [3, 4, 5, 6, 7]) P[i].addScaledVector(rd.topple, acc);
      for (const i of [12, 13, 14, 15]) P[i].addScaledVector(rd.topple, -acc * 1.25);
    }
    const down = upright < 0.5; // lying, more or less
    for (let i = 0; i < P.length; i++) {
      const p = P[i], q = prev[i];
      let k = rd.calm! > 0 ? 0.85 : rig.deadT > 2.5 ? 0.8 : 0.975; // damping (heavier while settling after being moved, and once it's been down a while)
      if (down && rd.on[i]) k = Math.min(k, 0.88); // down on the floor: it stops, it doesn't bounce about
      const vx = (p.x - q.x) * k, vy = (p.y - q.y) * k, vz = (p.z - q.z) * k;
      q.copy(p);
      p.x += vx; p.y += vy - GRAV * h2; p.z += vz;
    }
    // a living body's muscles (powerStep): toward the animated pose, at its speed
    const D = rd.drive;
    if (D) {
      for (let i = 0; i < P.length; i++) {
        const p = P[i], q = prev[i], t = D.T[i], tv = D.Tv[i], ki = D.kpI ? D.kpI[i] : 1, kp = Math.min(0.5, D.kp * ki), kv = Math.min(0.9, D.kv * ki);
        let vx = p.x - q.x, vy = p.y - q.y, vz = p.z - q.z;
        vx += (tv.x - vx) * kv; vy += (tv.y - vy) * kv; vz += (tv.z - vz) * kv;
        p.x += (t.x - p.x) * kp; p.y += (t.y - p.y) * kp; p.z += (t.z - p.z) * kp;
        q.set(p.x - vx, p.y - vy, p.z - vz);
      }
      if (D.trem) for (const i of [0, 12, 13]) { P[i].x += (Math.random() - 0.5) * D.trem; P[i].z += (Math.random() - 0.5) * D.trem; }
      if (D.fall && _a.subVectors(P[6], P[0]).normalize().y > 0.25) for (const i of [3, 4, 5, 6, 7]) P[i].addScaledVector(D.fall, 3 * h2);
    }
    // joint friction: across each bone, some of the relative motion is lost every step
    for (const [a, b] of rd.rigid) {
      const pa = P[a], pb = P[b], qa = prev[a], qb = prev[b];
      _c.subVectors(pa, qa); _d.subVectors(pb, qb); // this step's motion
      _e.addVectors(_c, _d).multiplyScalar(0.5);
      const f = 0.2; // stiff enough that limbs follow the body down instead of flailing
      qa.copy(pa).sub(_c.lerp(_e, f)); qb.copy(pb).sub(_d.lerp(_e, f));
    }
    for (let i = 0; i < P.length; i++) rd.sp[i] = P[i].distanceTo(prev[i]);
    rd.on.fill(0);
    // secured: wrists pulled together at the small of the back
    let wrist = null;
    if (rd.calm! > 0) rd.calm! -= h;
    rd.pinT = (rd.pinT || 0) + h;
    rd.keepPin = Math.max(0, (rd.keepPin || 0) - h);
    let pin = 0; // wrists drawn together over a moment, not snapped
    if (rig.zipped) pin = 0.5 * Math.min(1, rd.pinT / 0.6);
    else if (rd.handled && !rd.roll) pin = 0.5 * G_U.smooth(0.42, 0.62, rd.handled.t); // pulled behind the back
    else if (rd.keepPin > 0) pin = 0.5; // tie done, waiting for the host to confirm it
    if (pin > 0) { const f = torsoFrame(P); wrist = P[0].clone().addScaledVector(f.z, 0.16 * rig.scale).addScaledVector(f.y, 0.12 * rig.scale); }
    const iters = D ? 4 : 8, self = !D || D.self; // (a strong living body: fewer passes, no tangling to check)
    for (let it = 0; it < iters; it++) {
      for (const [a, b, d] of rd.rigid) relax(P, a, b, d, false);
      for (const [a, b, d] of rd.min) relax(P, a, b, d, true);
      if (D && D.brace) relax(P, 4, 10, D.brace, true); // a locked arm holds the shoulder off the hand on the floor
      // hinges: knees bend forward, elbows bend back
      const f = torsoFrame(P);
      for (const [hp, kn, ft] of [[1, 12, 14], [2, 13, 15]]) {
        const off = _a.subVectors(P[kn], _b.addVectors(P[hp], P[ft]).multiplyScalar(0.5)).dot(f.z);
        if (off > 0) P[kn].addScaledVector(f.z, -off);
      }
      for (const [sh, el, ha] of [[4, 8, 10], [5, 9, 11]]) {
        const off = _a.subVectors(P[el], _b.addVectors(P[sh], P[ha]).multiplyScalar(0.5)).dot(f.z);
        if (off < 0) P[el].addScaledVector(f.z, -off);
      }
      // ball joints within their range (hips, shoulders), in the torso's frame
      for (const [j, c, ax, deg] of CONES) {
        _ay.set(0, 0, 0).addScaledVector(f.x, ax[0]).addScaledVector(f.y, ax[1]).addScaledVector(f.z, ax[2]).normalize();
        cone(P, j, c, _ay, deg * D2R);
      }
      // the spine bends so far (neck on chest 35 deg, head on neck 45 deg)
      _ay.subVectors(P[3], P[0]).normalize(); cone(P, 3, 6, _ay, 35 * D2R);
      _ay.subVectors(P[6], P[3]).normalize(); cone(P, 6, 7, _ay, 45 * D2R);
      // and twists so far: the shoulders turn at most 45 deg on the hips
      {
        const up = f.y;
        _a.subVectors(P[2], P[1]).addScaledVector(up, -_a.dot(up));
        _b.subVectors(P[5], P[4]); _b.addScaledVector(up, -_b.dot(up));
        const la = _a.length(), lb = _b.length();
        if (la > 1e-4 && lb > 1e-4) {
          const tw = Math.atan2(_c.crossVectors(_a, _b).dot(up), _a.dot(_b)), lim = 45 * D2R;
          if (Math.abs(tw) > lim) {
            // turn the shoulders and the hips half the excess each, about the spine
            const ex = (Math.abs(tw) - lim) * Math.sign(tw) * 0.5, mid = _d.addVectors(P[0], P[3]).multiplyScalar(0.5);
            const qs = _q2.setFromAxisAngle(up, -ex);
            for (const i of [4, 5]) P[i].sub(mid).applyQuaternion(qs).add(mid);
            qs.setFromAxisAngle(up, ex);
            for (const i of [1, 2]) P[i].sub(mid).applyQuaternion(qs).add(mid);
          }
        }
      }
      // limbs don't pass through the body or each other
      if (self) for (const [x, y, skip] of SELF) separate(P, CAPS[x], CAPS[y], skip as number, rig.scale);
      if (wrist) for (const [k, sd] of [[10, -1], [11, 1]]) P[k].lerp(_a.copy(wrist).addScaledVector(f.x, sd * 0.035 * rig.scale), pin);
      for (let i = 0; i < P.length; i++) collide(rd, i);
    }
    // a last pass of body-on-body, then the floor, so neither is left the loser
    for (let it = 0; it < 2; it++) { if (self) for (const [x, y, skip] of SELF) separate(P, CAPS[x], CAPS[y], skip as number, rig.scale); for (let i = 0; i < P.length; i++) collide(rd, i); }
    // the solver keeps a body together, it doesn't throw it: how far a joint can go in a step, and what its corrections left
    // in the speed, capped (a joint caught out of place comes back over a few steps, not in one)
    if (!D) for (let i = 0; i < P.length; i++) {
      _a.subVectors(P[i], rd.Pold[i]);
      const m = _a.length();
      if (m > HOP_MAX) P[i].copy(rd.Pold[i]).addScaledVector(_a, HOP_MAX / m);
      _a.subVectors(P[i], prev[i]);
      const l = _a.length(), lim = Math.min(V_MAX, rd.sp[i] + V_GAIN);
      if (l > lim) prev[i].copy(P[i]).addScaledVector(_a, -lim / l);
    }
    // friction against whatever it's lying on; sleep once everything has come to rest
    let moved = 0;
    for (let i = 0; i < P.length; i++) {
      const p = P[i], q = prev[i];
      if (rd.on[i]) { q.x += (p.x - q.x) * 0.5; q.z += (p.z - q.z) * 0.5; } // heavy: drags, doesn't skate
      moved = Math.max(moved, p.distanceToSquared(q));
    }
    rd.still = moved < 4e-6 && (down || rig.deadT > 3) ? rd.still + 1 : 0;
    if (rd.still > 30 || (rig.deadT > (down ? 4.5 : 8) && !(rd.calm! > 0) && !rd.handled && !rd.keepPin && !rig.zipped)) rd.asleep = true; // a body that's been down a while lies still
    // secured: once the wrists are drawn in (the pin's whole at 0.6 s) and the roll's settled (calm), it lies as it was tied, not
    // pulled about by the pin against the joints for good (a tied body seldom comes to the stillness above)
    else if (rig.zipped && rd.pinT! > 1 && !(rd.calm! > 0) && !rd.handled && !rd.keepPin && !rd.roll) rd.asleep = true;
  }
  function setWorldQ(bone: THREE.Object3D, q: THREE.Quaternion) { wquat(bone.parent!, _q2).invert(); bone.quaternion.copy(_q2.multiply(q)); }
  function frameQ(xv: THREE.Vector3, yv: THREE.Vector3) {
    const x = xv.clone().normalize(), z = new T.Vector3().crossVectors(x, yv).normalize(), y = new T.Vector3().crossVectors(z, x);
    _m.makeBasis(x, y, z); return new T.Quaternion().setFromRotationMatrix(_m);
  }
  function ragdollPose(rig: Rig) {
    const rd = rig.rd, f = (rd.acc || 0) / STEP, { body, hips, spine, chest, neck, head } = rig;
    let P = rd.P;
    if (rd.Pold) { P = rd.R || (rd.R = rd.P.map((p) => p.clone())); P.forEach((p, i) => p.copy(rd.Pold![i]).lerp(rd.P[i], f)); } // (between the last two steps)

    hips.position.copy(w2l(body, P[0].clone()));

    const across = new T.Vector3().subVectors(P[2], P[1]);
    setWorldQ(hips, frameQ(across, new T.Vector3().subVectors(P[3], P[0])));
    spine.quaternion.identity();
    const shoulders = new T.Vector3().subVectors(P[5], P[4]);
    setWorldQ(chest, frameQ(shoulders, new T.Vector3().subVectors(P[6], P[3])));
    setWorldQ(neck, frameQ(shoulders, new T.Vector3().subVectors(P[7], P[6])));
    head.quaternion.identity();
    // A limb's roll about its own length: its hinge (knee, elbow) axis comes from the bend when it's bent,
    // turned to agree with the torso's left-right; nearly straight (no bend to go by) it's the torso's; and it
    // can't twist more than 50 deg away from that either way. (Without this a straight limb spins freely.)
    const ref = torsoFrame(P).x, TW = 50 * D2R;
    const sideFor = (dir: THREE.Vector3, bend: THREE.Vector3, w: number) => {
      const r = _t1.copy(ref).addScaledVector(dir, -ref.dot(dir));
      if (r.lengthSq() < 1e-6) r.set(dir.y, -dir.x, 0);
      r.normalize();
      const s = _t2.copy(bend).addScaledVector(dir, -bend.dot(dir));
      if (s.lengthSq() < 1e-8 || w <= 0) return r.clone();
      s.normalize();
      if (s.dot(r) < 0) s.negate();
      s.lerp(r, 1 - w).normalize();
      const ang = Math.atan2(_t3.crossVectors(r, s).dot(dir), r.dot(s));
      if (Math.abs(ang) <= TW) return s.clone();
      return r.clone().applyAxisAngle(dir, Math.sign(ang) * TW);
    };
    const limb = (up: THREE.Object3D, lo: THREE.Object3D, j: number, e: number) => {
      const a = wpos(up, new T.Vector3());
      const u = new T.Vector3().subVectors(P[j], a), l = new T.Vector3().subVectors(P[e], P[j]);
      const bend = new T.Vector3().crossVectors(u, l), sinB = bend.length() / Math.max(1e-6, u.length() * l.length());
      const w = G_U.smooth(0.08, 0.3, sinB); // how much there is to go on
      aimBone(up, a, P[j], sideFor(u.normalize(), bend, w));
      const lp = wpos(lo, new T.Vector3()); // where the lower bone actually starts once the upper is placed
      aimBone(lo, lp, P[e], sideFor(l.subVectors(P[e], lp).normalize(), bend, w));
    };
    limb(rig.armL.up, rig.armL.lo, 8, 10); limb(rig.armR.up, rig.armR.lo, 9, 11);
    limb(rig.legL.th, rig.legL.sh, 12, 14); limb(rig.legR.th, rig.legR.sh, 13, 15);

  }
  // (still enough that its next frames would pose it the same: above, update)
  function canFreeze(rig: Rig) {
    const rd = rig.rd, d = rig.dropped;
    if (!rd || !rd.asleep || rd.roll || rd.handled || !rd.Pold || (rig.nvK || 0) !== (rig.nvWant || 0)) return false; // (goggles flipping: none is null or 0)
    if (d && (d.floor == null || d.g.position.y > d.floor)) return false; // (its gun still falling)
    for (let i = 0; i < rd.P.length; i++) if (!rd.Pold[i].equals(rd.P[i])) return false;
    return true;
  }
  function animateDeath(rig: Rig, dt: number) {
    rig.deadT += dt;
    if (!rig.rd) ragdollInit(rig, null);
    for (let n = stepsFor(rig.rd, dt); n > 0; n--) ragdollStep(rig, STEP);
    ragdollPose(rig);
    if (rig.dropped) dropGun(rig, dt);
  }
  // roll a body onto its front to zip-tie it (instant when it was secured before we saw it)
  // the turn that puts a body onto its front, about the line from hips to neck (null if it's already face down)
  function planRoll(rig: Rig) {
    const rd = rig.rd, P = rd.P, f = torsoFrame(P);
    const axis = new T.Vector3().subVectors(P[6], P[0]).setY(0);
    if (axis.lengthSq() < 1e-4) return null;
    axis.normalize();
    const zp = f.z.clone().addScaledVector(axis, -axis.dot(f.z)), up = UP.clone().addScaledVector(axis, -axis.dot(UP));
    const angle = Math.atan2(axis.dot(new T.Vector3().crossVectors(zp, up)), zp.dot(up));
    if (Math.abs(angle) < 0.6) return null; // already face down enough
    return { axis, angle, pivot: P[0].clone(), base: P.map((p) => p.clone()), t: 0, lift: 0.15 * rig.scale, ground: Math.min(...P.map((p, i) => p.y - rd.r[i])) }; // (ground: what it's lying on)
  }
  function rollFaceDown(rig: Rig, instant: boolean) {
    const rd = rig.rd; if (!rd) return;
    const handled = !!rd.handled || rd.keepPin! > 0; // an officer already turned it over and held the wrists
    rd.handled = null; rd.keepPin = 0;
    rd.asleep = false; rd.still = 0; rd.calm = 0.8; rd.pinT = handled ? 1 : 0;
    if (rd.roll && rd.roll.driven) { rd.roll.driven = false; return; } // finish the turn that's under way
    const ro = planRoll(rig);
    if (!ro) return;
    ro.t = instant ? 1 : 0;
    rd.roll = ro;
    if (instant) ragdollStep(rig, 0);
  }
  function dropGun(rig: Rig, dt: number) {
    const d = rig.dropped, g = d!.g, map = ReplayEnv.Game && ReplayEnv.Game.map;
    if (d!.floor == null) d!.floor = (map ? Level.groundAt(map, g.position.x, g.position.z, 0.05, g.position.y, 0.05) : 0) + 0.05; // (the floor it falls to: upstairs or down)
    if (g.position.y <= d!.floor) return;
    d!.vy -= 12 * dt;
    g.position.y = Math.max(d!.floor, g.position.y + d!.vy * dt);
    g.rotation.z += d!.spin * dt;
    if (g.position.y <= d!.floor) g.rotation.z = Math.PI / 2;
  }

  // ---------------------------------------------------------------- hitboxes
  // Zones: head, chest (heart, lungs), abdomen (liver, gut, spine), upper arm, forearm, thigh, shin. These capsules
  // are what a round is checked against first; what it does inside is worked out on the body's real shape, organ by
  // organ (js/ballistics.ts).
  // What's worn stands out past the body (a helmet's shell, a face piece, a carrier and its plate and pouches): a round that strikes
  // only the kit still strikes the one wearing it. The pieces themselves are tested (raycast: their triangles, as they're posed), a
  // hit on the head's things the head's, on the carrier's the chest's or the abdomen's (whichever's nearer). Put on: kept here (a
  // pack and night vision aren't armour: not counted).
  function kitHitboxes(rig: Rig) {
    if (rig.dbgKit) { for (const m of rig.dbgKit) m.removeFromParent(); rig.dbgKit = null; } // (F9's, made again for what's on now)
    rig.hitKit = rig.kitParts.filter((m: any) => m.isMesh && ['helmet', 'face', 'carrier', 'plate'].includes(m.userData.part)) as THREE.Mesh[];
  }
  const kitRay = new T.Raycaster();
  // the nearest hit on what's worn, along ro + rd t up to maxT: { t, zone, b (that zone's capsule) } or null
  function kitHit(rig: Rig, ro: THREE.Vector3, rd: THREE.Vector3, maxT: number, h: any[]) {
    if (!rig.hitKit || !rig.hitKit.length || !rig.root.visible) return null;
    kitRay.set(ro, rd); kitRay.far = maxT;
    const now = performance.now();
    let best: THREE.Intersection | null = null;
    for (const m of rig.hitKit as any[]) {
      if (!m.parent || !m.visible) continue;
      if (m.isSkinnedMesh && !(now - (m.userData.bsT || 0) < 40)) { m.boundingSphere = null; m.boundingBox = null; m.userData.bsT = now; } // (where it is as it's posed now)
      const hit = kitRay.intersectObject(m, false)[0];
      if (hit && (!best || hit.distance < best.distance)) best = hit;
    }
    if (!best) return null;
    const part = best.object.userData.part, p = best.point, near = (b: any) => { const s = new T.Line3(b.a, b.b), q = new T.Vector3(); s.closestPointToPoint(p, true, q); return p.distanceTo(q); };
    const b = part === 'helmet' || part === 'face' ? h[0] : near(h[1]) <= near(h[2]) ? h[1] : h[2];
    return { t: best.distance, zone: b.zone as string, b };
  }
  // a rig that's been deferred (rig.defer), posed now: before anything reads where its body is
  function catchUp(rig: Rig) { const q = rig.pend; if (!q) return; rig.pend = null; update(rig, q.dt, q.p); cullSphere(rig); }
  function hitboxes(rig: Rig) {
    catchUp(rig);
    if (!rig.hb) {
      const mk = (zone: string, r: number, side?: string) => ({ zone, r, side, a: new T.Vector3(), b: new T.Vector3() });
      rig.hb = [mk('head', 0.135), mk('chest', 0.19), mk('abdomen', 0.16), mk('uarm', 0.06, 'L'), mk('farm', 0.055, 'L'), mk('uarm', 0.06, 'R'), mk('farm', 0.055, 'R'),
        mk('thigh', 0.09, 'L'), mk('shin', 0.07, 'L'), mk('thigh', 0.09, 'R'), mk('shin', 0.07, 'R')];
    }
    const s = rig.scale, h = rig.hb;
    fresh([rig.head, rig.chest, rig.hips, rig.spine, rig.armL.up, rig.armL.lo, rig.armR.up, rig.armR.lo, rig.legL.th, rig.legL.sh, rig.legR.th, rig.legR.sh]);
    const W = (o: THREE.Object3D, x: number, y: number, z: number, out: THREE.Vector3) => out.set(x, y, z).applyMatrix4(o.matrixWorld);
    const R = rig.fit && rig.fit.hbR; // (a body's own: js/humans.ts)
    if (R) { h[0].r = R[0]; h[1].r = R[1]; h[2].r = R[2]; for (const i of [3, 5]) { h[i].r = R[3]; h[i + 1].r = R[4]; } for (const i of [7, 9]) { h[i].r = R[5]; h[i + 1].r = R[6]; } }

    if (R) W(rig.head, 0, 0.075, -0.004, h[0].a); else W(rig.head, 0, 0.1, -0.01, h[0].a);
    h[0].b.copy(h[0].a);                                                       // head (sphere)
    W(rig.chest, 0, 0.05, 0, h[1].a); W(rig.chest, 0, 0.135, 0, h[1].b);        // chest (its rounded top stops at the chin)
    W(rig.hips, 0, 0.0, 0, h[2].a); W(rig.spine, 0, 0.16, 0, h[2].b);           // abdomen / pelvis
    let i = 3;
    for (const arm of [rig.armL, rig.armR]) {
      W(arm.up, 0, 0, 0, h[i].a); W(arm.up, 0, -UARM, 0, h[i].b); i++;
      W(arm.lo, 0, 0, 0, h[i].a); W(arm.lo, 0, -FARM - 0.04, 0, h[i].b); i++;
    }
    for (const leg of [rig.legL, rig.legR]) {
      W(leg.th, 0, 0, 0, h[i].a); W(leg.th, 0, -THIGH, 0, h[i].b); i++;
      W(leg.sh, 0, 0, 0, h[i].a); W(leg.sh, 0, -SHIN - 0.03, 0, h[i].b); i++;
    }
    for (const b of h) b.rs = b.r * s;
    return h;
  }
  // Ray vs capsule (segment a-b, radius r); returns distance along the unit ray or -1.
  function rayCapsule(ro: THREE.Vector3, rd: THREE.Vector3, pa: THREE.Vector3, pb: THREE.Vector3, r: number) {
    const bax = pb.x - pa.x, bay = pb.y - pa.y, baz = pb.z - pa.z;
    const oax = ro.x - pa.x, oay = ro.y - pa.y, oaz = ro.z - pa.z;
    const baba = bax * bax + bay * bay + baz * baz;
    const bard = bax * rd.x + bay * rd.y + baz * rd.z;
    const baoa = bax * oax + bay * oay + baz * oaz;
    const rdoa = rd.x * oax + rd.y * oay + rd.z * oaz;
    const oaoa = oax * oax + oay * oay + oaz * oaz;
    if (baba > 1e-9) {
      const a = baba - bard * bard, b = baba * rdoa - baoa * bard, c = baba * oaoa - baoa * baoa - r * r * baba;
      const hh = b * b - a * c;
      if (hh >= 0 && a > 1e-9) {
        const t = (-b - Math.sqrt(hh)) / a, y = baoa + t * bard;
        if (y > 0 && y < baba) return t >= 0 ? t : -1;
      }
    }
    // end caps
    let best = -1;
    for (const p of [pa, pb]) {
      const ox = ro.x - p.x, oy = ro.y - p.y, oz = ro.z - p.z;
      const b = rd.x * ox + rd.y * oy + rd.z * oz, c = ox * ox + oy * oy + oz * oz - r * r, hh = b * b - c;
      if (hh > 0) { const t = -b - Math.sqrt(hh); if (t >= 0 && (best < 0 || t < best)) best = t; }
    }
    return best;
  }
  // Closest distance between the ray's line and the segment pa-pb: how near the round's path comes to the
  // middle of that body part.
  function rayAxisDist(ro: THREE.Vector3, rd: THREE.Vector3, pa: THREE.Vector3, pb: THREE.Vector3) {
    const vx = pb.x - pa.x, vy = pb.y - pa.y, vz = pb.z - pa.z, wx = ro.x - pa.x, wy = ro.y - pa.y, wz = ro.z - pa.z;
    const b = rd.x * vx + rd.y * vy + rd.z * vz, c = vx * vx + vy * vy + vz * vz, d = rd.x * wx + rd.y * wy + rd.z * wz, e = vx * wx + vy * wy + vz * wz;
    const D = c - b * b;
    let tc = c > 1e-9 ? (D > 1e-9 ? (e - b * d) / D : e / c) : 0;
    tc = Math.max(0, Math.min(1, tc));
    const sc = tc * b - d;
    return Math.hypot(wx + sc * rd.x - tc * vx, wy + sc * rd.y - tc * vy, wz + sc * rd.z - tc * vz);
  }
  // Nearest hit on a rig: { t, zone, c } or null. c: 0 when the round goes through the middle of the part,
  // 1 when it only grazes it.
  // up: where it struck, from -1 (bottom of the part) to 1 (top): a helmet only covers the top of the head.
  // A round that goes through an arm carries on into whatever's behind it: `behind` is the next part it hits
  // (an arm held across the chest doesn't stop a round reaching the chest).
  function raycast(rig: any, ro: THREE.Vector3, rd: THREE.Vector3, maxT: number) {
    const hits: { t: number; zone: string; b: any; behind?: any }[] = [], H = hitboxes(rig);
    for (const b of H) {
      const t = rayCapsule(ro, rd, b.a, b.b, b.rs);
      if (t >= 0 && t < maxT) hits.push({ t, zone: b.zone, b });
    }
    const kh = kitHit(rig, ro, rd, maxT, H); if (kh) hits.push(kh); // (what's worn: struck before the body under it)
    if (!hits.length) return null;
    hits.sort((p, q) => p.t - q.t);
    const fin = (h: any) => { h.c = Math.min(1, rayAxisDist(ro, rd, h.b.a, h.b.b) / h.b.rs); h.up = (ro.y + rd.y * h.t - h.b.a.y) / h.b.rs; h.side = h.b.side; delete h.b; return h; };
    const best = hits[0];
    if (best.zone === 'uarm' || best.zone === 'farm') { const nx = hits.find((h) => h.zone !== 'uarm' && h.zone !== 'farm'); if (nx) best.behind = fin(nx); }
    return fin(best);
  }

  // ---------------------------------------------------------------- debug view (?hitboxes or F9)
  const dbgMat: any = { head: new T.MeshBasicMaterial({ color: 0xff3030, wireframe: true }), chest: new T.MeshBasicMaterial({ color: 0xff8030, wireframe: true }), abdomen: new T.MeshBasicMaterial({ color: 0xffd030, wireframe: true }) };
  dbgMat.uarm = dbgMat.farm = new T.MeshBasicMaterial({ color: 0x30ff60, wireframe: true });
  dbgMat.thigh = dbgMat.shin = new T.MeshBasicMaterial({ color: 0x30a0ff, wireframe: true });
  function drawDebug(rig: Rig) {
    if (!debug) { if (rig.dbg) rig.dbg.forEach((m: THREE.Object3D) => (m.visible = false)); if (rig.dbgKit) rig.dbgKit.forEach((m) => (m.visible = false)); return; }
    const h = hitboxes(rig);
    const parent = rig.root.parent;
    if (!parent) return;
    // bones are rigid, so each capsule is built once at its exact radius and length
    if (!rig.dbg) rig.dbg = h.map((b: any) => { const m = new T.Mesh(new T.CapsuleGeometry(b.rs, Math.max(0.001, b.a.distanceTo(b.b)), 3, 8), dbgMat[b.zone]); parent.add(m); return m; });
    if (!rig.dbgKit && rig.hitKit && rig.hitKit.length) rig.dbgKit = (rig.hitKit as any[]).map((k) => {
      const zone = k.userData.part === 'helmet' || k.userData.part === 'face' ? 'head' : 'chest';
      const w: any = k.isSkinnedMesh ? new T.SkinnedMesh(k.geometry, dbgMat[zone]) : new T.Mesh(k.geometry, dbgMat[zone]);
      if (k.isSkinnedMesh) w.bind(k.skeleton, k.bindMatrix); else { w.position.copy(k.position); w.quaternion.copy(k.quaternion); w.scale.copy(k.scale); }
      w.userData.shared = true; w.frustumCulled = false; w.renderOrder = 5; k.parent.add(w); return w;
    });
    for (const w of rig.dbgKit || []) w.visible = rig.state !== 'dead';
    h.forEach((b: any, i: any) => {
      const m = rig.dbg![i];
      m.visible = rig.state !== 'dead';
      m.position.addVectors(b.a, b.b).multiplyScalar(0.5);
      if (b.a.distanceToSquared(b.b) > 1e-8) m.quaternion.setFromUnitVectors(UP, _a.subVectors(b.b, b.a).normalize());
    });
  }

  // where an officer's hands are on someone being restrained: between the shoulder blades while they're shoved down,
  // then at the wrists (a body: a hand on the shoulder to turn it over, then at the wrists)
  function zipPoint(rig: Rig, t: number, living: boolean) {
    catchUp(rig);

    const wr = wpos(rig.armL.tie, new THREE.Vector3()).add(wpos(rig.armR.tie, new THREE.Vector3())).multiplyScalar(0.5);
    if (!living) return l2w(rig.chest, new THREE.Vector3(0, 0.22, 0)).lerp(wr, G_U.smooth(0.38, 0.6, t));
    return l2w(rig.chest, new THREE.Vector3(0, 0.16, 0.14)).lerp(wr, G_U.smooth(0.42, 0.56, t));
  }
  // where someone lying (dead, or down for good) is: their ragdoll's hips, wherever it came to rest
  function bodyAt(rig: Rig) { catchUp(rig); return (rig.hips || rig.root).getWorldPosition(new THREE.Vector3()); }
  // What your own arms are in first person (js/vmanim.ts): your body (o as create takes it: your callsign and name) and the colours of
  // its arm's materials as create dresses an officer in that look: the sleeves the top's (bare arms in a T-shirt, bare upper arms in a
  // vest), the hands and fingers gloved if the look has gloves (a fingerless glove's fingers bare).
  function armLook(o: any) {
    const hid = Humans.pick(o), hdef = Humans.def(hid), look = Object.assign({}, OFFICER_LOOK, o.look || {});
    const skin = hdef ? hdef.skin : 0xc4a490, glove = ({ tactical: 0x1c1d1f, leather: 0x5e3e24, fingerless: 0x1c1d1f } as Record<string, number>)[look.gloves as string];
    const long = look.top !== 'tshirt' && look.top !== 'vest', hand = glove != null ? glove : skin, top = look.topC as number;
    return { human: hid, col: { upsleeve: look.top === 'vest' ? skin : top, sleeve: long ? top : skin, hand, finger: look.gloves === 'fingerless' ? skin : hand } as Record<string, number>, gloved: glove != null };
  }
  return {
    create, live, armLook, zipSwing, raycast, rayCapsule, OFFICER_LOOK, LOOKS, cleanLook, armourKit, zipPoint, bodyAt,
    get debug() { return debug; },
    toggleDebug() { debug = !debug; return debug; },
  };
})();

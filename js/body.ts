// The body's physics: Verlet particles at the joints, held together by the bones and the joints' ranges, colliding with the
// level's solids, and (alive) pulled toward the animated pose by muscles. The game's rigs (js/rig.ts: the dead, the limp and the
// powered living) and the training gym's headless runner (gym/) both step bodies with this, so a body trained in the gym moves
// exactly as it will in the game. No DOM and no renderer: three's vector maths only.
//   0 pelvis 1 hipL 2 hipR 3 chest 4 shL 5 shR 6 neck 7 head 8 elL 9 elR 10 haL 11 haR 12 knL 13 knR 14 ftL 15 ftR
// A body's state is a Ragdoll (js/types/rig.d.ts): the particles now and a step ago (Verlet), their radii, the bones' lengths and
// the closest some joints may come, and optionally im (what it carries: loadOf, below). step() advances it one step; who is what it
// needs of the person ({ scale, deadT, zipped }: the rig itself).
'use strict';
import { Level } from './level.js';
import { ReplayEnv } from './replayenv.js';
import { U } from './util.js';
import { World } from './world.js';

interface BodyWho { scale: number; deadT: number; zipped?: boolean }

export const Body = (() => {
  const T = THREE;
  const _a = new T.Vector3(), _b = new T.Vector3(), _c = new T.Vector3(), _d = new T.Vector3(), _e = new T.Vector3();
  const _q2 = new T.Quaternion();
  const N = 16;

  // ---------------------------------------------------------------- the world the body collides with
  // map(): the level whose solids it meets (the game's by default; the gym puts its own room here: { world: a js/world.ts world });
  // rand(): its randomness (a shot's shove, trembling legs), Math.random by default (the gym seeds its own)
  const world = {
    map: (): any => ReplayEnv.Game && ReplayEnv.Game.map,
    rand: () => Math.random(),
  };

  // ---------------------------------------------------------------- what they carry
  // The unloaded body is what the muscles were tuned on (an 80 kg person, its weight spread over the joints as below). Gear and the
  // gun add to the joints that carry them: a vest on the chest and shoulders, a helmet on the head, the gun in the hands. A joint
  // carrying more takes less of each correction (it's heavier to move: im), and the muscles that hold it are slowed by the load on
  // the whole chain they hold up (dm: the arm for the gun, the trunk for the vest and the helmet, the legs for all of it), so a loaded
  // body sags and a heavy gun drags the arms down. Nothing carried (rd.im null): the body as tuned.
  const MASS = [11, 8, 8, 16, 3.5, 3.5, 2.5, 5, 1.8, 1.8, 0.6, 0.6, 4.5, 4.5, 1.5, 1.5]; // kg per joint (about 75 kg; the rest is in the bones)
  const GEAR_KG: Record<string, number> = { none: 0, soft: 2.5, steel: 11, ceramic: 8, assault: 16, nohelm: 0, ach: 1.4, riflehelm: 1.8, visor: 2.6 };
  const CHAINS = [[0, 1, 2, 12, 13, 14, 15], [3, 6, 7], [4, 8, 10], [5, 9, 11]]; // legs, trunk, left arm, right arm
  const sum = (ix: number[]) => ix.reduce((a, i) => a + MASS[i], 0);
  const BASE = [sum(MASS.map((m, i) => i)), sum([3, 4, 5, 6, 7, 8, 9, 10, 11]), sum(CHAINS[2]), sum(CHAINS[3])]; // what each chain holds up
  // load: { vest (kg), helmet (kg), gun (kg), twoHand (0..1: how much of the gun the off hand takes) } -> { im, dm }, or null for nothing
  function loadOf(load: { vest?: number; helmet?: number; gun?: number; twoHand?: number } | null): BodyLoad | null {
    if (!load) return null;
    const add = new Array(N).fill(0), v = load.vest || 0, h = load.helmet || 0, g = load.gun || 0, two = U.clamp(load.twoHand == null ? 1 : load.twoHand, 0, 1);
    add[3] += v * 0.6; add[4] += v * 0.15; add[5] += v * 0.15; add[6] += v * 0.1;
    add[7] += h;
    add[11] += g * (1 - 0.45 * two); add[10] += g * 0.45 * two;
    let any = false;
    const im = new Float64Array(N), dm = new Float64Array(N);
    for (let i = 0; i < N; i++) { im[i] = MASS[i] / (MASS[i] + add[i]); if (add[i] > 0) any = true; }
    if (!any) return null;
    const tot = add.reduce((a, b) => a + b, 0), held = [tot, tot - add[0] - add[1] - add[2], add[4] + add[8] + add[10], add[5] + add[9] + add[11]];
    CHAINS.forEach((ix, c) => { for (const i of ix) dm[i] = BASE[c] / (BASE[c] + held[c]); });
    return { im, dm };
  }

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
    if (a < 1e-9) return [0, U.clamp(f / e, 0, 1)];
    if (e < 1e-9) return [U.clamp(-c / a, 0, 1), 0];
    let s = den > 1e-9 ? U.clamp((b * f - c * e) / den, 0, 1) : 0, t = (b * s + f) / e;
    if (t < 0) { t = 0; s = U.clamp(-c / a, 0, 1); } else if (t > 1) { t = 1; s = U.clamp((b - c) / a, 0, 1); }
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
  const _ay = new T.Vector3();
  // hold P[a] and P[b] at distance d (or no closer than d), each moving by its share (half each, unloaded; im: a loaded joint less)
  function relax(P: THREE.Vector3[], a: number, b: number, d: number, onlyMin: boolean, im?: Float64Array | null) {
    const pa = P[a], pb = P[b];
    _a.subVectors(pb, pa);
    const len = _a.length() || 1e-6;
    if (onlyMin && len >= d) return;
    const k = ((len - d) / len) * 0.5;
    if (im) { const s = im[a] + im[b]; pa.addScaledVector(_a, k * 2 * im[a] / s); pb.addScaledVector(_a, -k * 2 * im[b] / s); return; }
    pa.addScaledVector(_a, k); pb.addScaledVector(_a, -k);
  }
  // Contacts are inelastic: pushing a joint out of the floor or a box also cancels its velocity into it, so
  // bodies land with a dead weight instead of springing back up. A joint pushed up off something is resting on it (rd.on).
  // The level's solids around a body, gathered once a step: a body's sixteen joints are each tested six or ten times a step,
  // and every one of those goes through this short list instead of the world's grid.
  function gather(rd: Ragdoll) {
    const map: any = world.map();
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
    const p = rd.P[i], q = rd.prev[i], r = rd.r[i], L = Level, map: any = world.map();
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
  function step(rd: Ragdoll, dt: number, who: BodyWho) {
    const P = rd.P, prev = rd.prev;
    if (!rd.Pold) rd.Pold = P.map((p) => p.clone()); else rd.Pold.forEach((o: THREE.Vector3, i: number) => o.copy(P[i])); // (where it was: what's drawn is between this and P)
    if (rd.roll) { // rolling the body face down to secure it
      const ro = rd.roll;
      if (!ro.driven) ro.t = Math.min(1, ro.t + dt / 0.5);
      const q = new T.Quaternion().setFromAxisAngle(ro.axis, ro.angle * U.smooth(0, 1, ro.t));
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
        sh.x += U.clamp(dx, -ROLL_SLIDE, ROLL_SLIDE); sh.z += U.clamp(dz, -ROLL_SLIDE, ROLL_SLIDE);
      }
      P.forEach((p, i) => { prev[i].copy(p); });
      if (ro.t >= 1 && !ro.driven) { rd.roll = null; rd.asleep = false; rd.still = 0; rd.calm = 0.8; rd.pinT = 0; }
      return;
    }
    if (rd.asleep) return;
    gather(rd);
    const h = dt, h2 = h * h, im = rd.im ? rd.im.im : null, dm = rd.im ? rd.im.dm : null;
    // the shots that landed since the last step: the upper body's knocked the way they went, less the less there is of them.
    // Limp, there's no muscle behind it either, and not much to shove
    if (rd.push) {
      const J = rd.push.length(), f = Math.min(1.5, Math.sqrt(J / 4)) * (rd.drive ? 1 : 0.4);
      if (J > 1e-6) { rd.push.multiplyScalar(1 / J); for (const [i, k] of [[3, 0.055], [4, 0.045], [5, 0.045], [6, 0.05], [7, 0.055], [0, 0.02]]) prev[i].addScaledVector(rd.push, -k * f * (0.8 + world.rand() * 0.4)); }
      rd.push = null;
    }
    // A clean fall: while the spine is still upright, the chest, shoulders and head are pulled over the way
    // the body's going, so it ends up lying down rather than balanced on its knees or sitting up.
    const upright = _a.subVectors(P[6], P[0]).normalize().y;
    if (upright > 0.3 && who.deadT < TOPPLE_T && rd.topple && !rd.handled && !who.zipped && !rd.drive && (rd.on[14] || rd.on[15])) {
      const acc = TOPPLE_A * upright * (1 - who.deadT / TOPPLE_T) * h2;
      for (const i of [3, 4, 5, 6, 7]) P[i].addScaledVector(rd.topple, acc);
      for (const i of [14, 15]) P[i].addScaledVector(rd.topple, -acc * 2.5);
    }
    // Come to a stop sitting up, or propped on its knees: nothing's holding it there, so it goes on over the way it was going.
    // The knees and feet take the other way: it turns it over, and can't drive it anywhere.
    if (upright > 0.45 && !rd.drive && who.deadT >= TOPPLE_T && who.deadT < TIP_T && !rd.handled && !who.zipped && !rd.roll && rd.topple && rd.sp[3] < TIP_STALL && rd.sp[6] < TIP_STALL && (rd.on[0] || rd.on[1] || rd.on[2] || rd.on[12] || rd.on[13])) {
      const acc = TIP_A * h2;
      for (const i of [3, 4, 5, 6, 7]) P[i].addScaledVector(rd.topple, acc);
      for (const i of [12, 13, 14, 15]) P[i].addScaledVector(rd.topple, -acc * 1.25);
    }
    const down = upright < 0.5; // lying, more or less
    for (let i = 0; i < P.length; i++) {
      const p = P[i], q = prev[i];
      let k = rd.calm! > 0 ? 0.85 : who.deadT > 2.5 ? 0.8 : 0.975; // damping (heavier while settling after being moved, and once it's been down a while)
      if (down && rd.on[i]) k = Math.min(k, 0.88); // down on the floor: it stops, it doesn't bounce about
      const vx = (p.x - q.x) * k, vy = (p.y - q.y) * k, vz = (p.z - q.z) * k;
      q.copy(p);
      p.x += vx; p.y += vy - GRAV * h2; p.z += vz;
    }
    // a living body's muscles (powerStep): toward the animated pose, at its speed
    const D = rd.drive;
    if (D) {
      for (let i = 0; i < P.length; i++) {
        const p = P[i], q = prev[i], t = D.T[i], tv = D.Tv[i], ki = (D.kpI ? D.kpI[i] : 1) * (dm ? dm[i] : 1), kp = Math.min(0.5, D.kp * ki), kv = Math.min(0.9, D.kv * ki);
        let vx = p.x - q.x, vy = p.y - q.y, vz = p.z - q.z;
        vx += (tv.x - vx) * kv; vy += (tv.y - vy) * kv; vz += (tv.z - vz) * kv;
        p.x += (t.x - p.x) * kp; p.y += (t.y - p.y) * kp; p.z += (t.z - p.z) * kp;
        q.set(p.x - vx, p.y - vy, p.z - vz);
      }
      if (D.trem) for (const i of [0, 12, 13]) { P[i].x += (world.rand() - 0.5) * D.trem; P[i].z += (world.rand() - 0.5) * D.trem; }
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
    if (who.zipped) pin = 0.5 * Math.min(1, rd.pinT / 0.6);
    else if (rd.handled && !rd.roll) pin = 0.5 * U.smooth(0.42, 0.62, rd.handled.t); // pulled behind the back
    else if (rd.keepPin > 0) pin = 0.5; // tie done, waiting for the host to confirm it
    if (pin > 0) { const f = torsoFrame(P); wrist = P[0].clone().addScaledVector(f.z, 0.16 * who.scale).addScaledVector(f.y, 0.12 * who.scale); }
    const iters = D ? 4 : 8, self = !D || D.self; // (a strong living body: fewer passes, no tangling to check)
    for (let it = 0; it < iters; it++) {
      for (const [a, b, d] of rd.rigid) relax(P, a, b, d, false, im);
      for (const [a, b, d] of rd.min) relax(P, a, b, d, true, im);
      if (D && D.brace) relax(P, 4, 10, D.brace, true, im); // a locked arm holds the shoulder off the hand on the floor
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
      if (self) for (const [x, y, skip] of SELF) separate(P, CAPS[x], CAPS[y], skip as number, who.scale);
      if (wrist) for (const [k, sd] of [[10, -1], [11, 1]]) P[k].lerp(_a.copy(wrist).addScaledVector(f.x, sd * 0.035 * who.scale), pin);
      for (let i = 0; i < P.length; i++) collide(rd, i);
    }
    // a last pass of body-on-body, then the floor, so neither is left the loser
    for (let it = 0; it < 2; it++) { if (self) for (const [x, y, skip] of SELF) separate(P, CAPS[x], CAPS[y], skip as number, who.scale); for (let i = 0; i < P.length; i++) collide(rd, i); }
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
    rd.still = moved < 4e-6 && (down || who.deadT > 3) ? rd.still + 1 : 0;
    if (rd.still > 30 || (who.deadT > (down ? 4.5 : 8) && !(rd.calm! > 0) && !rd.handled && !rd.keepPin && !who.zipped)) rd.asleep = true; // a body that's been down a while lies still
    // secured: once the wrists are drawn in (the pin's whole at 0.6 s) and the roll's settled (calm), it lies as it was tied, not
    // pulled about by the pin against the joints for good (a tied body seldom comes to the stillness above)
    else if (who.zipped && rd.pinT! > 1 && !(rd.calm! > 0) && !rd.handled && !rd.keepPin && !rd.roll) rd.asleep = true;
  }

  // which joints are resting on something after the last step (the floor, a step, a box's top): a bit mask, joint i at bit i
  function contacts(rd: Ragdoll) {
    let m = 0;
    for (let i = 0; i < N; i++) if (rd.on[i]) m |= 1 << i;
    return m;
  }
  // a body's state, standing still at the particles P (Vector3s: taken, not copied), as the rig's ragdollInit makes one for a
  // body near the player (the gym's)
  function make(P: THREE.Vector3[], scale = 1): Ragdoll {
    const rest = (a: number, b: number) => P[a].distanceTo(P[b]);
    return {
      P, prev: P.map((p) => p.clone()), r: RAD.map((r) => r * scale), still: 0, asleep: false, roll: null, on: new Uint8Array(N), sp: new Float32Array(N),
      rigid: RIGID.map(([a, b]) => [a, b, rest(a, b)]), min: MIN.map(([a, b, f]) => [a, b, rest(a, b) * f]), topple: null!,
    };
  }

  return { N, RAD, RIGID, MIN, GRAV, D2R, CONES, CAPS, SELF, STEP, MAX_STEPS, MASS, GEAR_KG, world, loadOf, stepsFor, gather, collide, relax, torsoFrame, closest, separate, cone, step, contacts, make };
})();

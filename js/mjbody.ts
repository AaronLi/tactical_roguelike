'use strict';
// A suspect's body for MuJoCo: rigid bodies, joints and joint motors (the learned controller's body; see gym/README.md).
// It mirrors the rig's bones one to one (js/rig.js: hips, spine, chest, neck and head, the arms' upper and lower
// bones, the legs' thighs and shins), at the same offsets and with the same rest orientation, in the game's own frame
// (y up, forward -z: MuJoCo is told gravity points down y). So nothing needs converting: a body's world orientation
// is its bone's, and a bone's local rotation is its joint's: the shoulders, hips, spine, chest and neck are ball
// joints whose angle is the bone's local quaternion as it is; the elbows and knees are hinges about the bone's x, bending
// the way the rig's IK bends them (negative). It adds what the rig doesn't have: hands on wrists (the gun hand aims the
// last few degrees), and feet with a heel and a toe.
//
// Nothing holds it up but its joints' torques pushing against what it stands on: the hips hang on a free joint with no
// motor. Every joint is pulled toward a target (from the animated pose; the learned controller adjusts it) and holds
// itself up against gravity, up to a torque limit set by how strong the person is (js/mjsuspect.js: the torque is
// applied to the joint directly; its damping is the joint's own, which MuJoCo integrates implicitly).
// The gun is a body fixed in the right hand where the animation holds it; the left hand holds its forend through a
// connect constraint, switched on while they hold it two-handed.
// Shared by the game and the gym (Node: import('./dist/js/mjbody.js'), after tsc).
export const MjBody = (() => {
  const THIGH = 0.44, SHIN = 0.44, UARM = 0.29, FARM = 0.27, HIP_H = 0.95;
  // per bone: its hinges [axis, range (deg) for the right side or the middle], the motors' kp (N m/rad), kv and torque
  // limit (N m) at full strength. Left-side ranges are mirrored for the y (twist) and z (out to the side) hinges.
  // per bone: its joint (a ball: [range (deg)]; or hinges: [axis, [lo, hi] (deg) on the right or in the middle]) and the
  // motors at full strength [kp (N m/rad), kv, torque limit (N m)]: one for a ball (about any axis), one per hinge.
  // Left-side hinge ranges about y and z are mirrored.
  const BONES: Record<string, any> = {
    spine: { ball: 45, m: [[900, 60, 300]] },
    chest: { ball: 50, m: [[600, 40, 200]] },
    neck: { ball: 75, m: [[120, 8, 40]] },
    uarm: { ball: 175, m: [[180, 10, 90]] },
    farm: { j: [['x', [-160, 5]]], m: [[140, 8, 70]] },
    hand: { j: [['x', [-60, 60]], ['z', [-30, 30]]], m: [[30, 1.5, 12], [30, 1.5, 12]] },
    thigh: { ball: 125, m: [[1000, 60, 320]] },
    shin: { j: [['x', [-150, 0]]], m: [[1000, 60, 320]] },
    foot: { j: [['x', [-45, 45]], ['z', [-20, 20]]], m: [[600, 30, 200], [300, 20, 100]] },
  };
  // the order of the bones (and so of the joints and motors): the trunk, then left and right arms, then legs
  const ORDER = [['spine', ''], ['chest', ''], ['neck', ''], ['uarm', 'L'], ['farm', 'L'], ['hand', 'L'], ['uarm', 'R'], ['farm', 'R'], ['hand', 'R'],
    ['thigh', 'L'], ['shin', 'L'], ['foot', 'L'], ['thigh', 'R'], ['shin', 'R'], ['foot', 'R']];
  const KG: Record<string, number> = { pelvis: 11, spine: 6, chest: 14, neck: 5, uarm: 2.2, farm: 1.3, hand: 0.5, thigh: 8, shin: 4, foot: 1.2 };
  // The walker (gym/WALK_DESIGN.md): the same body with human-scale torque limits (a 70 kg adult: weak arms and neck)
  // and a two-part foot, a heel and a forefoot on a toe hinge with no motor (a weak spring). Pass it to xml() and
  // joints(): with neither option, both give exactly the suspect's body as before.
  const WALKER: any = {
    toes: true,
    legs: true,
    // (the forearm set half a turn round the upper arm's length: with the shoulder unturned the elbow then bends the hand
    // forward, as a person's does. The rig, and the suspect's body, bend it back and reach forward by rolling the shoulder
    // half a turn, which left the walker's upper arms turned 140-165 degrees to hold a gun and its free forearms bent
    // behind it. The forearm's and hand's frames are the rig's as before when the upper arm's is the rig's turned back
    // half a turn about y: the walker's shoulder = the rig's shoulder x Ry(-180 degrees).)
    armRoll: true,
    // (a rifle in the right hand where the game's rifle animations hold it (gym/runs/clips/rifle.json), its forend for the
    // left hand; the gym sets each walker's gun mass, none for the unarmed, and switches the two-hand hold)
    gun: { pos: [-0.00077, -0.03015, 0.08494], quat: [0.2394, 0.1814, 0.29961, 0.90555], kg: 3, support: [-0.01, -0.028, -0.39], muzzle: [0, 0, -0.65] },
    // (and a pistol in the same hand where the game's pistol animations hold it (gym/runs/clips/pistol.json), its support
    // point for the left hand (the two-handed hold: the gym switches it); each walker carries one or the other or neither)
    pistol: { pos: [-0.02051, -0.01172, 0.05645], quat: [0.286, 0.05397, 0.49277, 0.82004], kg: 1, support: [-0.032, -0.065, -0.03], muzzle: [0, 0.009, -0.17] },
    bones: {
      spine: { m: [[330, 25, 100]] }, chest: { m: [[330, 25, 100]] }, neck: { m: [[70, 5, 20]] },
      uarm: { m: [[200, 10, 60]] }, farm: { m: [[130, 6, 40]] }, hand: { m: [[30, 1.5, 12], [30, 1.5, 12]] },
      thigh: { m: [[500, 35, 150]] }, shin: { m: [[500, 35, 150]] }, foot: { m: [[400, 20, 120], [200, 10, 60]] },
    },
  };
  // (the walker with a person's hip: three hinges in place of the ball, which was free 125 degrees any way. Forward 120
  // degrees and back 30 (x), out to the side 45 and in 20 (z), turned 35 either way (y); a motor each. With the ball, a
  // get-up model put its thighs 56 degrees out to the side in the median get-up, past 110 in one of ten, the two up to 178
  // apart, and turned the body on them as on an axle. The get-up model's body (the gym's stage 13); the walker's own is
  // WALKER until it is trained on this one.)
  // (and a person's ankle: the toes up 20 degrees, not 45 (the foot and the shin a little under a right angle), pointed 45
  // as before. With 45 up, walk24 walked with the ankle past 20 degrees 70-80% of the time and crouched at 37-47; getup7
  // rose with it past 20 half the time.)
  const WALKER_HIP: any = { ...WALKER, bones: { ...WALKER.bones, thigh: { ball: 0, j: [['x', [-30, 120]], ['z', [-20, 45]], ['y', [-35, 35]]], m: [[500, 35, 150], [400, 30, 120], [200, 15, 60]] },
    foot: { j: [['x', [-45, 20]], ['z', [-20, 20]]], m: [[400, 20, 120], [200, 10, 60]] } } };
  // (legs: the left and right legs touch: thigh, shin and foot each against the other side's; without it they pass
  // through each other, and a walker turning or side-stepping crossed them 5-14 cm deep)
  // the toe: its hinge [lo, hi] (deg; up is positive), spring (N m/rad) and damping; where it bends (the ball of the
  // foot, m forward of the ankle) and the forefoot's share of the foot's mass
  const TOE = { lo: -10, hi: 50, k: 8, d: 0.3, at: 0.1, kg: 0.25 };
  // every joint, in order: { name, bone, side, type ('ball' | 'hinge'), axis, lo, hi (deg; a ball: range), kp, kv, f,
  // nq, nv (its share of MuJoCo's positions and velocities) }. o (optional): { bones (motor overrides by bone, as
  // WALKER.bones), toes (adds each foot's passive toe hinge after the foot's joints: passive: true, no motor) }
  function joints(o: any = {}) {
    const out: any[] = [];
    for (const [b, sd] of ORDER) {
      const B = o.bones && o.bones[b] ? { ...BONES[b], ...o.bones[b] } : BONES[b];
      if (B.ball) { const [kp, kv, f] = B.m[0]; out.push({ name: `${b}${sd}`, bone: b + sd, side: sd, type: 'ball', range: B.ball, kp, kv, f, nq: 4, nv: 3 }); continue; }
      B.j.forEach(([ax, [lo, hi]]: [string, number[]], i: number) => {
        if (sd === 'L' && ax !== 'x') [lo, hi] = [-hi, -lo];
        const [kp, kv, f] = B.m[i];
        out.push({ name: `${b}${sd}_${ax}`, bone: b + sd, side: sd, type: 'hinge', axis: ax, lo, hi, kp, kv, f, nq: 1, nv: 1 });
      });
      if (o.toes && b === 'foot') out.push({ name: `toe${sd}_x`, bone: 'toe' + sd, side: sd, type: 'hinge', axis: 'x', lo: TOE.lo, hi: TOE.hi, kp: 0, kv: 0, f: 0, nq: 1, nv: 1, passive: true });
    }
    return out;
  }
  const AX: Record<string, string> = { x: '1 0 0', y: '0 1 0', z: '0 0 1' };
  // o: { scale, timestep, bones, toes (as joints(), WALKER has both), floorY (the floor plane's height: 0; a level whose own floors are among
  //      its boxes puts it out of the way), boxes (the level's boxes near them: { cx, cz, hx, hz, y0, h }), gun: { pos, quat (in the
  //      right hand's frame, w x y z), kg, support (the forend, in the gun's frame), palm (the point of the left hand that holds
  //      it, in the hand's frame: none, 3.5 cm down it), muzzle }, pistol (a second gun in the right hand: { pos, quat, kg, support (for the left hand: a second two-hand hold, with a gun), muzzle }), legs (contacts between the left and right legs), armRoll (the forearm half a turn round the upper arm's length: WALKER) }
  function xml(o: any = {}) {
    const s = o.scale || 1, n = (v: number) => +(v * s).toFixed(4), v3 = (x: number, y: number, z: number) => `${n(x)} ${n(y)} ${n(z)}`, f4 = (a: number[]) => a.map((v: number) => +v.toFixed(5)).join(' ');
    const J = joints(o), jn = (b: string, sd: string) => J.filter((j) => j.bone === b + sd).map((j) => (j.type === 'ball' ? `<joint name="${j.name}" type="ball" range="0 ${j.range}"/>` : `<joint name="${j.name}" axis="${AX[j.axis]}" range="${j.lo} ${j.hi}"/>`)).join('');
    const g = o.gun;
    const gun = g ? `<body name="gun" pos="${f4(g.pos)}" quat="${f4(g.quat)}">
                <geom type="box" size="0.02 0.04 0.2" pos="0 0 -0.12" mass="${g.kg || 3}" contype="0" conaffinity="0"/>
                <site name="support" pos="${f4(g.support || [0, 0, -0.3])}"/>
                <site name="muzzle" pos="${f4(g.muzzle || [0, 0, -0.5])}"/>
              </body>` : '';
    const pi = o.pistol;
    const pistol = pi ? `<body name="pistol" pos="${f4(pi.pos)}" quat="${f4(pi.quat)}">
                <geom type="box" size="0.015 0.03 0.09" pos="0 0.01 -0.07" mass="${pi.kg || 1}" contype="0" conaffinity="0"/>
${pi.support ? `
                <site name="psupport" pos="${f4(pi.support)}"/>` : ''}
                <site name="pmuzzle" pos="${f4(pi.muzzle || [0, 0, -0.17])}"/>
              </body>` : '';
    const arm = (sd: string) => {
      const sx = sd === 'L' ? -1 : 1;
      // (the shoulder where the rig's is, js/rig.ts mkArm; rolled forward as the rig's arm reaches: js/mjsuspect.ts follow)
      return `<body name="uarm${sd}" pos="${v3(sx * 0.2, 0.225, 0)}">${jn('uarm', sd)}
          <geom type="capsule" fromto="0 0 0 0 ${n(-UARM)} 0" size="${n(0.05)}" mass="${KG.uarm}"/>
          <body name="farm${sd}" pos="0 ${n(-UARM)} 0"${o.armRoll ? ' quat="0 0 1 0"' : ''}>${jn('farm', sd)}
            <geom type="capsule" fromto="0 0 0 0 ${n(-FARM)} 0" size="${n(0.042)}" mass="${KG.farm}"/>
            <body name="hand${sd}" pos="0 ${n(-FARM)} 0">${jn('hand', sd)}
              <geom type="box" pos="0 ${n(-0.05)} 0" size="${n(0.034)} ${n(0.05)} ${n(0.018)}" mass="${KG.hand}"/>
              <site name="palm${sd}" pos="${sd === 'L' && g && g.palm ? v3(g.palm[0], g.palm[1], g.palm[2]) : `0 ${n(-0.035)} 0`}"/>
              ${sd === 'R' ? gun + pistol : ''}
            </body>
          </body>
        </body>`;
    };
    // the two-part foot (o.toes): the same outline as the one-box sole (0.07 m behind the ankle to 0.17 m in front,
    // forward -z; 0.035 m below it), split at the ball of the foot (TOE.at), with a rounded heel so a heel strike rolls
    // (no contact margin: MuJoCo Warp has no box-on-box contact with one, and the walker's terrain is boxes: gym/mujoco/warp_terrain.py)
    const SOLE = 'friction="1.0 0.02 0.002"';
    const toes = (sd: string) => {
      const rear = KG.foot - TOE.kg, back = 0.04, front = TOE.at;
      return `<geom name="heel${sd}" type="capsule" fromto="${v3(-0.035, 0, back)} ${v3(0.035, 0, back)}" size="${n(0.035)}" mass="${+(rear * 0.4).toFixed(3)}" ${SOLE}/>
              <geom name="sole${sd}" type="box" pos="${v3(0, -0.005, (back - front) / 2)}" size="${v3(0.05, 0.03, (back + front) / 2)}" mass="${+(rear * 0.6).toFixed(3)}" ${SOLE}/>
              <body name="toe${sd}" pos="${v3(0, 0, -front)}">${jn('toe', sd).replace('/>', ` stiffness="${TOE.k}" damping="${TOE.d}"/>`)}
                <geom name="fore${sd}" type="box" pos="${v3(0, -0.005, -0.035)}" size="${v3(0.05, 0.03, 0.035)}" mass="${TOE.kg}" ${SOLE}/>
              </body>`;
    };
    const leg = (sd: string) => {
      const sx = sd === 'L' ? -1 : 1;
      return `<body name="thigh${sd}" pos="${v3(sx * 0.1, -0.03, 0)}">${jn('thigh', sd)}
          <geom${o.legs ? ` name="gthigh${sd}"` : ''} type="capsule" fromto="0 0 0 0 ${n(-THIGH)} 0" size="${n(0.07)}" mass="${KG.thigh}"/>
          <body name="shin${sd}" pos="0 ${n(-THIGH)} 0">${jn('shin', sd)}
            <geom${o.legs ? ` name="gshin${sd}"` : ''} type="capsule" fromto="0 0 0 0 ${n(-SHIN + 0.08)} 0" size="${n(0.052)}" mass="${KG.shin}"/>
            <body name="foot${sd}" pos="0 ${n(-SHIN)} 0">${jn('foot', sd)}
              ${o.toes ? toes(sd) : `<geom name="sole${sd}" type="box" pos="${v3(0, -0.005, -0.05)}" size="${v3(0.05, 0.03, 0.12)}" mass="${KG.foot}" friction="1.0 0.02 0.002" margin="0.004" gap="0.002"/>`}
            </body>
          </body>
        </body>`;
    };
    // (the level's boxes, as the game has them: x and z centre and half-size, from y0 up to h)
    const boxes = (o.boxes || []).map((b: any, i: number) => `<geom name="box${i}" type="box" pos="${b.cx} ${(b.y0 + b.h) / 2} ${b.cz}" size="${b.hx} ${(b.h - b.y0) / 2} ${b.hz}" contype="1" conaffinity="2"/>`);
    // (o.legs: each left leg part against each right one it can reach: thigh, shin, and the foot's heel, sole and forefoot)
    const parts = ['gthigh', 'gshin', ...(o.toes ? ['heel', 'sole', 'fore'] : ['sole'])];
    const reach = (a: string, b: string) => !(a === 'gthigh' && !b.startsWith('g')) && !(b === 'gthigh' && !a.startsWith('g'));
    const pairs = o.legs ? parts.flatMap((a) => parts.filter((b) => reach(a, b)).map((b) => `<pair geom1="${a}L" geom2="${b}R"/>`)) : [];
    return `<mujoco model="suspect">
  <compiler angle="degree" autolimits="true"/>
  <option timestep="${o.timestep || 0.004}" integrator="implicitfast" gravity="0 -9.81 0"/>
  <default><joint damping="1" armature="0.02"/><geom condim="3" friction="0.9 0.02 0.002" solref="0.008 1" contype="2" conaffinity="1"/></default>
  <worldbody>
    <geom name="floor" type="plane" size="60 60 0.1" zaxis="0 1 0"${o.floorY ? ` pos="0 ${o.floorY} 0"` : ''} contype="1" conaffinity="2"/>
    ${boxes.join('\n    ')}
    <body name="pelvis" pos="0 ${n(HIP_H)} 0"><freejoint name="root"/>
      <geom type="capsule" fromto="${v3(-0.1, 0, 0)} ${v3(0.1, 0, 0)}" size="${n(0.1)}" mass="${KG.pelvis}"/>
      <body name="spine" pos="0 ${n(0.08)} 0">${jn('spine', '')}
        <geom type="capsule" fromto="0 0 0 0 ${n(0.17)} 0" size="${n(0.12)}" mass="${KG.spine}"/>
        <body name="chest" pos="0 ${n(0.19)} 0">${jn('chest', '')}
          <geom type="capsule" fromto="0 ${n(0.06)} 0 0 ${n(0.24)} 0" size="${n(0.15)}" mass="${KG.chest}"/>
          <body name="neck" pos="0 ${n(0.30)} 0">${jn('neck', '')}
            <geom type="sphere" pos="0 ${n(0.19)} 0" size="${n(0.11)}" mass="${KG.neck}"/>
          </body>
          ${arm('L')}
          ${arm('R')}
        </body>
      </body>
      ${leg('L')}
      ${leg('R')}
    </body>
  </worldbody>
  ${g ? `<equality><connect name="twohand" site1="palmL" site2="support" active="false" solref="0.02 1"/>${pi && pi.support ? '<connect name="twohandp" site1="palmL" site2="psupport" active="false" solref="0.02 1"/>' : ''}</equality>` : ''}
  ${pairs.length ? `<contact>${pairs.join('')}</contact>` : ''}
</mujoco>`;
  }
  // the bodies in the order MuJoCo numbers them (world 0, then depth-first as written)
  const BODIES = (gun?: boolean, toes?: boolean, pistol?: boolean) => ['world', 'pelvis', 'spine', 'chest', 'neck', 'uarmL', 'farmL', 'handL', 'uarmR', 'farmR', 'handR', ...(gun ? ['gun'] : []), ...(pistol ? ['pistol'] : []),
    'thighL', 'shinL', 'footL', ...(toes ? ['toeL'] : []), 'thighR', 'shinR', 'footR', ...(toes ? ['toeR'] : [])];
  const api = { xml, joints, BODIES, ORDER, BONES, KG, THIGH, SHIN, UARM, FARM, HIP_H, WALKER, WALKER_HIP, TOE };
  return api;
})();

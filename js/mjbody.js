'use strict';
// A suspect's body for MuJoCo (rigid bodies, joints and joint torques: the learned controller's body, replacing
// the particle body of js/body.js; see gym/README.md). Built from the rig's own proportions (js/rig.js: thigh and
// shin 0.44 m, upper arm 0.29, forearm 0.27, hips at 0.95), about 70 kg, with feet that have a heel and a toe. Nothing
// holds it up but its joints' torques pushing against what it stands on: the pelvis hangs on a free joint with no
// motor. Each joint has a motor that pulls toward a target angle (position actuators: the targets come from the
// animated pose; the learned controller adjusts them), as strong as the person is.
//
// MuJoCo is z-up: its (x, y, z) is the game's (x, -z, y) (x right, y forward, z up). Joints are hinges, three to a
// ball joint (x pitch, y roll, z yaw, in that order down the chain), so every one has its own motor.
// Shared by the game (G.MjBody) and the gym's Node runner (require).
(function (root) {
  // limb proportions (as js/rig.js)
  const THIGH = 0.44, SHIN = 0.44, UARM = 0.29, FARM = 0.27, HIP_H = 0.95;
  // [name, axis, range (deg), kp (N m / rad), kv, max torque (N m)]: the joints, with their motors at full strength
  const J = {
    abd: [['abd_x', '1 0 0', [-30, 45], 900, 60, 300], ['abd_y', '0 1 0', [-25, 25], 700, 50, 250], ['abd_z', '0 0 1', [-35, 35], 500, 40, 200]],
    chest: [['chest_x', '1 0 0', [-15, 25], 600, 40, 200], ['chest_y', '0 1 0', [-15, 15], 500, 30, 150], ['chest_z', '0 0 1', [-20, 20], 400, 30, 150]],
    neck: [['neck_x', '1 0 0', [-45, 45], 120, 8, 40], ['neck_y', '0 1 0', [-30, 30], 100, 6, 30], ['neck_z', '0 0 1', [-60, 60], 80, 6, 30]],
    shoulder: [['x', '1 0 0', [-60, 170], 180, 10, 90], ['y', '0 1 0', [-90, 20], 160, 10, 80], ['z', '0 0 1', [-80, 80], 120, 8, 60]],
    elbow: [['x', '1 0 0', [0, 150], 140, 8, 70]],
    wrist: [['x', '1 0 0', [-60, 60], 30, 1.5, 12], ['z', '0 0 1', [-25, 25], 30, 1.5, 12]],
    hip: [['x', '1 0 0', [-25, 115], 1000, 60, 320], ['y', '0 1 0', [-40, 30], 800, 50, 280], ['z', '0 0 1', [-40, 40], 400, 30, 150]],
    knee: [['x', '1 0 0', [-150, 0], 1000, 60, 320]],
    ankle: [['x', '1 0 0', [-45, 30], 600, 30, 200], ['y', '0 1 0', [-20, 20], 300, 20, 100]],
  };
  // (collisions: the body's parts against the world (the floor, the level's boxes), not each other yet: contype 2 /
  // conaffinity 1 on the body, the other way round on the world)
  // masses (kg): about 70 in all
  const KG = { pelvis: 11, abdomen: 6, chest: 14, head: 5, uarm: 2.2, farm: 1.3, hand: 0.5, thigh: 8, shin: 4, foot: 1.2 };

  function xml(o = {}) {
    const s = o.scale || 1, n = (v) => (v * s).toFixed(4), ts = o.timestep || 0.004;
    const joints = (list, side) => list.map(([nm, ax, rg]) => {
      // mirror the roll and yaw ranges for the left side
      let [lo, hi] = rg;
      if (side === 'L' && !ax.startsWith('1')) [lo, hi] = [-hi, -lo];
      return `<joint name="${side ? `${nm}${side}` : nm}" axis="${ax}" range="${lo} ${hi}"/>`;
    }).join('');
    const arm = (side) => {
      const sx = side === 'L' ? -1 : 1, P = (nm) => (side ? nm : '');
      return `<body name="uarm${side}" pos="${n(sx * 0.2)} 0 ${n(0.26)}">${joints(J.shoulder.map(([a, ...r]) => ['sh_' + a, ...r]), side)}
          <geom type="capsule" fromto="0 0 0 0 0 ${n(-UARM)}" size="${n(0.05)}" mass="${KG.uarm}"/>
          <body name="farm${side}" pos="0 0 ${n(-UARM)}">${joints(J.elbow.map(([a, ...r]) => ['el_' + a, ...r]), side)}
            <geom type="capsule" fromto="0 0 0 0 0 ${n(-FARM)}" size="${n(0.042)}" mass="${KG.farm}"/>
            <body name="hand${side}" pos="0 0 ${n(-FARM)}">${joints(J.wrist.map(([a, ...r]) => ['wr_' + a, ...r]), side)}
              <geom type="box" pos="0 0 ${n(-0.05)}" size="${n(0.034)} ${n(0.018)} ${n(0.05)}" mass="${KG.hand}"/>
              <site name="grip${side}" pos="0 0 ${n(-0.05)}"/>
            </body>
          </body>
        </body>`;
      void P;
    };
    const leg = (side) => {
      const sx = side === 'L' ? -1 : 1;
      return `<body name="thigh${side}" pos="${n(sx * 0.1)} 0 ${n(-0.03)}">${joints(J.hip.map(([a, ...r]) => ['hip_' + a, ...r]), side)}
          <geom type="capsule" fromto="0 0 0 0 0 ${n(-THIGH)}" size="${n(0.07)}" mass="${KG.thigh}"/>
          <body name="shin${side}" pos="0 0 ${n(-THIGH)}">${joints(J.knee.map(([a, ...r]) => ['kn_' + a, ...r]), side)}
            <geom type="capsule" fromto="0 0 0 0 0 ${n(-SHIN + 0.08)}" size="${n(0.052)}" mass="${KG.shin}"/>
            <body name="foot${side}" pos="0 0 ${n(-SHIN)}">${joints(J.ankle.map(([a, ...r]) => ['an_' + a, ...r]), side)}
              <geom name="sole${side}" type="box" pos="0 ${n(0.05)} ${n(-0.005)}" size="${n(0.05)} ${n(0.12)} ${n(0.03)}" mass="${KG.foot}" friction="1.0 0.02 0.002" margin="0.004" gap="0.002"/>
            </body>
          </body>
        </body>`;
    };
    // motors: one per joint, in the order the joints are listed
    const motors = [];
    const add = (list, side, prefix) => list.forEach(([nm, , , kp, kv, f]) => motors.push(`<position name="m_${prefix}${nm}${side}" joint="${prefix}${nm}${side}" kp="${kp}" kv="${kv}" forcerange="${-f} ${f}" ctrlrange="-3.2 3.2"/>`));
    add(J.abd, '', ''); add(J.chest, '', ''); add(J.neck, '', '');
    for (const sd of ['L', 'R']) { add(J.shoulder, sd, 'sh_'); add(J.elbow, sd, 'el_'); add(J.wrist, sd, 'wr_'); }
    for (const sd of ['L', 'R']) { add(J.hip, sd, 'hip_'); add(J.knee, sd, 'kn_'); add(J.ankle, sd, 'an_'); }
    return `<mujoco model="suspect">
  <compiler angle="degree" autolimits="true"/>
  <option timestep="${ts}" integrator="implicitfast" gravity="0 0 -9.81"/>
  <default><joint damping="${o.damping == null ? 1 : o.damping}" armature="0.02" limited="true"/><geom condim="3" friction="0.9 0.02 0.002" solref="0.008 1" contype="2" conaffinity="1"/></default>
  <worldbody>
    <geom name="floor" type="plane" size="40 40 0.1" contype="1" conaffinity="2"/>
    ${(o.boxes || []).map((b, i) => `<geom name="box${i}" type="box" pos="${b.cx} ${-b.cz} ${b.y0 + (b.h - b.y0) / 2}" size="${b.hx} ${b.hz} ${(b.h - b.y0) / 2}" contype="1" conaffinity="2"/>`).join('\n    ')}
    <body name="pelvis" pos="0 0 ${n(HIP_H)}"><freejoint name="root"/>
      <geom type="capsule" fromto="${n(-0.1)} 0 0 ${n(0.1)} 0 0" size="${n(0.1)}" mass="${KG.pelvis}"/>
      <body name="abdomen" pos="0 0 ${n(0.08)}">${joints(J.abd)}
        <geom type="capsule" fromto="0 0 0 0 0 ${n(0.17)}" size="${n(0.12)}" mass="${KG.abdomen}"/>
        <body name="chest" pos="0 0 ${n(0.19)}">${joints(J.chest)}
          <geom type="capsule" fromto="0 0 ${n(0.06)} 0 0 ${n(0.24)}" size="${n(0.15)}" mass="${KG.chest}"/>
          <body name="head" pos="0 0 ${n(0.30)}">${joints(J.neck)}
            <geom type="sphere" pos="0 0 ${n(0.19)}" size="${n(0.11)}" mass="${KG.head}"/>
          </body>
          ${arm('L')}
          ${arm('R')}
        </body>
      </body>
      ${leg('L')}
      ${leg('R')}
    </body>
  </worldbody>
  <contact><exclude body1="pelvis" body2="abdomen"/><exclude body1="abdomen" body2="chest"/><exclude body1="pelvis" body2="thighL"/><exclude body1="pelvis" body2="thighR"/><exclude body1="chest" body2="uarmL"/><exclude body1="chest" body2="uarmR"/><exclude body1="chest" body2="head"/></contact>
  <actuator>
    ${motors.join('\n    ')}
  </actuator>
</mujoco>`;
  }
  // every motor's name, kp, kv and torque limit, in actuator order (to scale them with strength at run time)
  function motors() {
    const out = [], add = (list, side, prefix) => list.forEach(([nm, , , kp, kv, f]) => out.push({ name: `m_${prefix}${nm}${side}`, joint: `${prefix}${nm}${side}`, kp, kv, f }));
    add(J.abd, '', ''); add(J.chest, '', ''); add(J.neck, '', '');
    for (const sd of ['L', 'R']) { add(J.shoulder, sd, 'sh_'); add(J.elbow, sd, 'el_'); add(J.wrist, sd, 'wr_'); }
    for (const sd of ['L', 'R']) { add(J.hip, sd, 'hip_'); add(J.knee, sd, 'kn_'); add(J.ankle, sd, 'an_'); }
    return out;
  }
  const api = { xml, motors, J, KG, THIGH, SHIN, UARM, FARM, HIP_H };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else if (root.G) root.G.MjBody = api;
})(typeof window !== 'undefined' ? window : globalThis);

'use strict';
// Parity: the body as the game simulated it before the physics moved into js/body.js (the rig.js of the first
// commit, 15b922d) against the working tree, in two sandboxes with the same seeded Math.random. Every particle and
// the gun's world matrix, every frame, across a spread of strengths, weapons, hits, recoil, a death and a box to
// fall on. At frame times that are whole 1/60 s steps (60 and 30 fps) they must agree to rounding.
//   node gym/test/parity.js [baselineRef]
const { execSync } = require('child_process');
const { context, ROOT } = require('../js/load.js');
const ref = process.argv[2] || '15b922d';
const base = execSync(`git show ${ref}:js/rig.js`, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 });
// the baseline has no body.js / bodypolicy.js: leave them out of it
const A = () => context({ seed: 1, src: { 'js/rig.js': base, 'js/body.js': '', 'js/bodypolicy.js': '' } });
const B = () => context({ seed: 1 });

const SCEN = [
  { name: 'strong AK, recoil, a hit', str: 1, gun: 'ak', n: 300, kick: 9, hit: 100 },
  { name: 'half strength, walking', str: 0.5, gun: 'mp5', n: 300, walk: 0.8, kick: 15 },
  { name: 'one-handed brace, pistol', str: 0.35, gun: 'usp', n: 300, kick: 20 },
  { name: 'collapsed, shotgun', str: 0.2, gun: 'pump', n: 360, kick: 40 },
  { name: 'crouched, leaning', str: 0.8, gun: 'm4', n: 240, crouch: true, lean: 0.8, kick: 12 },
  { name: 'killed mid-burst', str: 0.9, gun: 'ak', n: 300, kick: 8, die: 80 },
  { name: 'collapsing onto a table', str: 0.22, gun: 'g19', n: 360, box: true },
  { name: 'strong at 30 fps', str: 1, gun: 'scar', n: 150, dt: 1 / 30, kick: 6, hit: 50 },
  { name: 'weak at 30 fps', str: 0.45, gun: 'pkm', n: 150, dt: 1 / 30, kick: 5 },
];
function run(ctx, sc) {
  const T = ctx.THREE, G = ctx.G;
  ctx.reseed(7);
  if (sc.box) { G.Game = { map: {} }; G.Level = { TS: 2, boxesAt: (m, tx, tz) => (tx === 0 && tz === -1 ? [{ cx: 0, cz: -0.75, hx: 0.6, hz: 0.4, y0: 0, h: 0.75 }] : []) }; }
  else { G.Game = null; G.Level = null; }
  const rig = G.Rig.create({ style: 'suspect', seed: 11, dressed: true });
  rig.powered = true; rig.setGun(sc.gun);
  const out = [], dt = sc.dt || 1 / 60, pos = new T.Vector3();
  for (let f = 0; f < sc.n; f++) {
    if (sc.walk) pos.z -= sc.walk * dt;
    if (sc.kick && f % sc.kick === 0 && f > 20 && !(sc.die && f >= sc.die)) rig.recoil(5 * (1 + 0.6 * (1 - sc.str)));
    if (sc.hit === f) rig.hit(new T.Vector3(0.3, 0, 1).normalize());
    if (sc.die === f) rig.die(new T.Vector3(0, 0, 1));
    rig.update(dt, { pos: pos.clone(), yaw: 0.3, pitch: 0.05, crouch: !!sc.crouch || sc.str < 0.4, alert: true, lean: sc.lean || 0, str: sc.str, aimAt: new T.Vector3(-3, 1.2, -10) });
    const fr = [];
    if (rig.rd) for (const p of rig.rd.P) fr.push(p.x, p.y, p.z);
    if (rig.gun) { rig.gun.updateMatrixWorld(true); fr.push(...rig.gun.matrixWorld.elements); }
    out.push(fr);
  }
  return out;
}
let bad = 0;
for (const sc of SCEN) {
  const a = run(A(), sc), b = run(B(), sc);
  let worst = 0, at = -1;
  for (let f = 0; f < a.length; f++) {
    if (a[f].length !== b[f].length) { worst = Infinity; at = f; break; }
    for (let i = 0; i < a[f].length; i++) { const d = Math.abs(a[f][i] - b[f][i]); if (d > worst) { worst = d; at = f; } }
  }
  const ok = worst < 1e-9;
  if (!ok) bad++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${sc.name.padEnd(28)} max diff ${worst.toExponential(2)}${ok ? '' : ` (frame ${at})`}`);
}
process.exit(bad ? 1 : 0);

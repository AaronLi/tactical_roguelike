'use strict';
// The standing test suite: a MuJoCo controller (its mjpolicy.json) on the real build (the game's rig and animation,
// the WebAssembly MuJoCo), through a fixed set of tests with no aiming or shooting, the same every time so checkpoints
// compare. Armed (an AK, steel plates and helmet) and unarmed, at full strength and at 60%:
//   - holds: standing, and kneeling, for 20 s
//   - changes: kneel and stand in turn, 2 s each, six times
//   - pushes: one shove into the chest from in front, behind, left or right, from 5.5 to 110 N s, standing and kneeling
// A fall: the head below 0.75 m. Prints a table (and --json writes the results).
//   node gym/test/standsuite.js <mjpolicy.json> [--parts 8] [--json out.json] [--md out.md] [--unarmed (only those)]
const fs = require('fs'), path = require('path'), { spawn } = require('child_process');
const argv = process.argv.slice(2), opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const WFILE = argv[0], PART = opt('--part', null);

const HOLD = 20, DT = 1 / 60, SETTLE = 0.5, IMP = 5.5; // (N s per unit of MjSuspect.hit's k)
const DIRS = { front: [0, 0, 1], behind: [0, 0, -1], left: [1, 0, 0], right: [-1, 0, 0] }; // (the way they're pushed; they face -z)
function tests() {
  const out = [];
  for (const armed of argv.includes('--unarmed') ? [false] : [true, false]) {
    for (const str of [1, 0.6]) {
      for (const kneel of [false, true]) out.push({ kind: 'hold', armed, str, kneel, len: HOLD });
      out.push({ kind: 'changes', armed, str, len: 1 + 6 * 4, kneels: Array.from({ length: 12 }, (_, i) => [1 + i * 2, i % 2 === 0]) });
    }
    for (const kneel of [false, true]) for (const dir of Object.keys(DIRS)) for (const k of kneel ? [2, 4, 6, 8, 12, 16, 20] : [1, 2, 3, 4, 6, 8, 12, 16, 20]) out.push({ kind: 'push', armed, str: 1, kneel, dir, k, at: 1.5, len: 4.5 });
  }
  return out.map((t, i) => Object.assign(t, { i }));
}

async function runPart(part, n) {
  const { loadMujoco } = require('../js/load.js');
  await loadMujoco();
  const T = THREE, M = G.MjSuspect, P = G.MjPolicy, KG = G.Body.GEAR_KG;
  P.setNet(JSON.parse(fs.readFileSync(WFILE, 'utf8')));
  const res = [];
  for (const t of tests().filter((x) => x.i % n === part)) {
    const rig = G.Rig.create({ style: t.armed ? 'suspect' : 'civ', seed: 100 + t.i, dressed: true });
    rig.powered = true;
    if (t.armed) rig.setGun('ak');
    const d = t.armed ? G.Gunsmith.fromCode('ak') : null;
    P.attach(rig);
    rig.assist = 0; rig.follow = 0; rig.limbs = null;
    rig.load = { vest: t.armed ? KG.steel || 8 : 0, helmet: t.armed ? KG.ach || 1.4 : 0, gun: d ? d.weight : 0 };
    rig.wpn = { recoil: 0 };
    const pos = new T.Vector3();
    // (the animation first, a second of it, so the body is built in the pose the test starts in)
    const crouch0 = !!(t.kneel || (t.kneels && t.kneels.some(([ts, kn]) => ts <= 0 && kn)) || t.str < 0.4);
    for (let f = 0; f < 60; f++) rig.update(DT, { pos, yaw: 0, pitch: 0, crouch: crouch0, alert: false, lean: 0, str: null, aimAt: null });
    let fallT = null, maxDrift = 0, pushed = false, t0 = 0;
    for (let f = 0; f * DT < t.len + SETTLE; f++) {
      const tt = f * DT - SETTLE; // (the test's own clock, after settling)
      let crouch = !!t.kneel;
      if (t.kneels) for (const [ts, kn] of t.kneels) if (tt >= ts) crouch = kn;
      rig.update(DT, { pos, yaw: 0, pitch: 0, crouch: crouch || t.str < 0.4, alert: false, lean: 0, str: t.str, aimAt: null });
      const sim = rig.mjSim;
      if (!sim) continue;
      if (t.kind === 'push' && !pushed && tt >= t.at) { M.hit(rig, sim, new T.Vector3(...DIRS[t.dir]), t.k); pushed = true; }
      if (tt < 0) continue;
      const dd = sim.data, id = sim.id;
      maxDrift = Math.max(maxDrift, Math.hypot(dd.xpos[id.pelvis * 3], dd.xpos[id.pelvis * 3 + 2]));
      if (dd.xpos[id.neck * 3 + 1] < 0.75) { fallT = tt; break; }
      t0 = tt;
    }
    P.detach(rig); rig.dispose && rig.dispose();
    res.push(Object.assign({}, t, { kneels: undefined, fell: fallT != null, fallT, drift: +maxDrift.toFixed(3), upFor: +(fallT != null ? fallT : t0).toFixed(2) }));
  }
  return res;
}

function table(R) {
  const L = [], who = (a, s) => `${a ? 'armed' : 'unarmed'} ${Math.round(s * 100)}%`;
  L.push('| test | ' + ['armed 100%', 'armed 60%', 'unarmed 100%', 'unarmed 60%'].join(' | ') + ' |', '|---|---|---|---|---|');
  const cell = (rs) => rs.length ? (rs.every((r) => !r.fell) ? `ok (drift ${Math.max(...rs.map((r) => r.drift)).toFixed(2)} m)` : `fell at ${rs.find((r) => r.fell).fallT.toFixed(1)} s`) : '-';
  for (const [nm, f] of [['hold standing 20 s', (r) => r.kind === 'hold' && !r.kneel], ['hold kneeling 20 s', (r) => r.kind === 'hold' && r.kneel], ['kneel and stand x6', (r) => r.kind === 'changes']]) {
    L.push(`| ${nm} | ` + [[true, 1], [true, 0.6], [false, 1], [false, 0.6]].map(([a, s]) => cell(R.filter((r) => f(r) && r.armed === a && r.str === s))).join(' | ') + ' |');
  }
  L.push('', '| hardest push survived (N s) | front | behind | left | right |', '|---|---|---|---|---|');
  for (const armed of [true, false]) for (const kneel of [false, true]) {
    if (!R.some((r) => r.kind === 'push' && r.armed === armed)) continue;
    const row = Object.keys(DIRS).map((dir) => {
      const rs = R.filter((r) => r.kind === 'push' && r.armed === armed && r.kneel === kneel && r.dir === dir).sort((a, b) => a.k - b.k);
      let best = 0;
      for (const r of rs) { if (r.fell) break; best = r.k; }
      return best ? `${(best * IMP).toFixed(0)}${best === rs[rs.length - 1].k ? '+' : ''}` : 'none';
    });
    L.push(`| ${armed ? 'armed' : 'unarmed'}, ${kneel ? 'kneeling' : 'standing'} | ${row.join(' | ')} |`);
  }
  const all = R.length, ok = R.filter((r) => !r.fell).length;
  L.push('', `${ok}/${all} tests passed.`);
  return L.join('\n');
}

(async () => {
  if (PART != null) { const [i, n] = PART.split('/').map(Number); process.stdout.write(JSON.stringify(await runPart(i, n))); return; }
  if (!WFILE) { console.error('usage: node gym/test/standsuite.js <mjpolicy.json> [--parts 8] [--json out.json] [--md out.md]'); process.exit(2); }
  const n = parseInt(opt('--parts', '8'), 10), t0 = Date.now();
  const parts = await Promise.all(Array.from({ length: n }, (_, i) => new Promise((ok, no) => {
    const p = spawn(process.execPath, [__filename, WFILE, '--part', `${i}/${n}`].concat(argv.includes('--unarmed') ? ['--unarmed'] : []), { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = ''; p.stdout.on('data', (d) => { out += d; });
    p.on('exit', (code) => (code === 0 ? ok(JSON.parse(out)) : no(new Error(`part ${i} exited ${code}`))));
  })));
  const R = parts.flat().sort((a, b) => a.i - b.i), md = table(R);
  console.log(md + `\n(${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  if (opt('--json')) fs.writeFileSync(opt('--json'), JSON.stringify(R, null, 1));
  if (opt('--md')) fs.writeFileSync(opt('--md'), `# Standing tests: ${path.basename(WFILE)}\n\n${md}\n`);
})();

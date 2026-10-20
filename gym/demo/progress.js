'use strict';
// Progress videos while a run trains: every few minutes, the run's latest exported weights (mjpolicy.json, written
// every few updates by bodygym/ppo_mj.py or bodygym/ppo.py --body mj) rendered as a short killhouse reel, headless
// (gym/demo/record.js --render), into gym/progress/<run>/<date>_<time>_u<update>.mp4. Skips a round when the weights
// haven't changed, and the standing tests (gym/test/standsuite.js) on the same weights, into <name>_tests.md. Runs
// until stopped (Ctrl+C, or end the process).
//   node gym/demo/progress.js [run] [--every 10] [--segs "2,3,4,5,6,8"] [--port 8093]
//   node gym/demo/progress.js <run> --once [--keep] [--cfg '<a stage's settings, JSON>']  (--cfg: the reel of that stage)
//   node gym/demo/progress.js <run> --once [--keep]    one video of the weights as they are now, then exit (the trainer,
//                                                        bodygym/ppo_mj.py, runs this at its checkpoints; --keep: the
//                                                        weights stay beside the video)
//   (run: a folder in gym/runs; default the newest one with mjpolicy.json)
const fs = require('fs'), path = require('path'), { spawn, spawnSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..', '..'), RUNS = path.join(ROOT, 'gym', 'runs');
const argv = process.argv.slice(2), opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const EVERY = parseFloat(opt('--every', '10')) * 60 * 1000;
// the learned MuJoCo reel (killhouse ?reel=mjl): full strength walking in, heavy gun and armour, weakened, one-handed,
// firing from cover, under fire
const SEGS = opt('--segs', '2,3,4,5,6,8'), UNARMED = argv.includes('--unarmed'), CFG = opt('--cfg', null), PORT = opt('--port', '8093'), ONCE = argv.includes('--once'), KEEP = argv.includes('--keep');
const FLAGS = ['--once', '--keep', '--unarmed'];
const named = argv.find((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--') && !FLAGS.includes(argv[i - 1])));

function newestRun() {
  if (named) return named;
  const runs = fs.readdirSync(RUNS).filter((d) => fs.existsSync(path.join(RUNS, d, 'mjpolicy.json')))
    .map((d) => ({ d, t: fs.statSync(path.join(RUNS, d, 'mjpolicy.json')).mtimeMs })).sort((a, b) => b.t - a.t);
  return runs.length ? runs[0].d : null;
}
const stamp = () => { const d = new Date(), p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`; };
let last = null, busy = false;
function round() {
  if (busy) return;
  const run = newestRun();
  if (!run) { console.log(`[progress] no run with weights yet`); if (ONCE) process.exit(1); return; }
  const src = path.join(RUNS, run, 'mjpolicy.json');
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(src, 'utf8')).meta || {}; } catch (e) { console.log('[progress] weights being written; next round'); if (ONCE) process.exit(1); return; }
  const key = `${run}:${meta.update}`;
  if (key === last) { console.log(`[progress] ${run} unchanged (update ${meta.update})`); return; }
  // a copy, so the render isn't reading a file the trainer is rewriting
  const out = path.join(ROOT, 'gym', 'progress', run);
  fs.mkdirSync(out, { recursive: true });
  const name = `${stamp()}_u${meta.update}`, snap = path.join(out, `${name}.json`);
  fs.copyFileSync(src, snap);
  busy = true;
  const rel = '/' + path.relative(ROOT, snap).split(path.sep).join('/');
  console.log(`[progress] ${run} update ${meta.update} (follow ${meta.follow == null ? '-' : meta.follow}, assist ${meta.assist}): rendering ${name}.mp4`);
  const p = spawn(process.execPath, [path.join(__dirname, 'record.js'), '--render', '--port', PORT, '--out', out, '--query', `${CFG ? `reel=stage&cfg=${encodeURIComponent(CFG)}${UNARMED ? '&unarmed=1' : ''}` : `reel=mjl&seg=${SEGS}`}&mjw=${rel}&name=${name}`], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  p.stdout.on('data', (d) => { log += d; for (const l of String(d).split('\n')) if (/segment|error|fail/.test(l)) console.log('  ' + l.trim()); });
  p.stderr.on('data', (d) => { log += d; });
  p.on('exit', (code) => {
    busy = false;
    // the standing tests on the same weights (gym/test/standsuite.js), their table beside the video
    const st = spawnSync(process.execPath, [path.join(ROOT, 'gym', 'test', 'standsuite.js'), snap, '--md', path.join(out, `${name}_tests.md`)].concat(UNARMED ? ['--unarmed'] : []), { cwd: ROOT, encoding: 'utf8' });
    const summ = (st.stdout || '').split('\n').find((l) => /tests passed/.test(l));
    console.log(`[progress] standing tests: ${summ || 'failed: ' + (st.stderr || '').split('\n')[0]}`);
    if (!KEEP) fs.rmSync(snap, { force: true });
    fs.writeFileSync(path.join(out, `${name}.txt`), log.split('\n').filter((l) => /\[page\] segment|policy|error/.test(l)).join('\n') + '\n');
    if (code === 0) last = key;
    console.log(`[progress] ${code === 0 ? 'done' : 'failed (' + code + ')'}: ${path.join(out, name + '.mp4')}`);
    if (ONCE) process.exit(code === 0 ? 0 : 1);
  });
}
if (ONCE) round();
else {
  console.log(`[progress] every ${EVERY / 60000} min, into gym/progress/<run>/`);
  round();
  setInterval(round, EVERY);
}

// The renderer's shader programs, recorded so the page can compile them in the background before they're asked for (js/precompile.ts):
// the browser's own compile of the largest takes seconds, and Bevy asks for each one's result the moment it's made, stopping the page.
// Runs the page headless on the GPU (tools/space_shot.mjs, `node serve.js` on --port) at each of a few starts, through the warm-up,
// recording every program linked (tools/bevy_programs/record.js), and writes them, each source once, to assets/shaders/bevy_programs.json.gz.
// Run it again when the renderer's shaders change (node tools/build_bevyrender.mjs first): a program no longer made is compiled for nothing,
// one not listed is compiled when it's asked for, as before.
//   node tools/bevy_programs.mjs [--port 8152]
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { execFileSync } from 'child_process';
const arg = (n) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : null; };
const port = arg('--port') || '8152';
const STARTS = ['play=warehouse&level=1&gun=m4', 'play=suburbs&level=2&gun=svd&parts=optic:op.pic.8', 'play=warehouse&level=2&gun=m4&parts=optic:op.th.0&night', 'hangar'];
const sources = [], index = new Map(), programs = [], seen = new Set();
const id = (s) => { if (!index.has(s)) { index.set(s, sources.length); sources.push(s); } return index.get(s); };
for (const q of STARTS) {
  const out = path.join(os.tmpdir(), `bevy_programs_${process.pid}.json`);
  try { fs.rmSync(out, { force: true }); } catch { /* none */ }
  try {
    execFileSync('node', ['tools/space_shot.mjs', `mute&${q}`, 'tools/bevy_programs/dump.mjs', '--port', port, '--gpu', '--init', 'tools/bevy_programs/record.js', '--out', path.join(os.tmpdir(), 'bevy_programs_shots')],
      { env: { ...process.env, OUT: out }, stdio: ['ignore', 'ignore', 'inherit'], timeout: 300000 });
  } catch (e) { console.error(q, 'failed:', e.message); continue; }
  if (!fs.existsSync(out)) { console.error(q, ': nothing recorded'); continue; }
  let n = 0;
  for (const [vs, fsrc, attrs] of JSON.parse(fs.readFileSync(out, 'utf8'))) {
    const p = [id(vs), id(fsrc), attrs], k = JSON.stringify(p);
    if (!seen.has(k)) { seen.add(k); programs.push(p); n++; }
  }
  console.log(q, ':', n, 'new programs');
  fs.rmSync(out, { force: true });
}
const dst = 'assets/shaders/bevy_programs.json.gz';
fs.mkdirSync(path.dirname(dst), { recursive: true });
const gz = zlib.gzipSync(JSON.stringify({ sources, programs }), { level: 9 });
fs.writeFileSync(dst, gz);
console.log(dst, ':', programs.length, 'programs,', sources.length, 'sources,', (gz.length / 1024).toFixed(0), 'KB');

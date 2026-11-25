// A film of a combat-lab fight (docs/combat-lab.md), spectated: the fight from its start to a few seconds after it's decided, the
// camera following the action (a slow drift round where the fighters are, under the court's ceiling), the lab's panel in the corner.
// Steps for tools/space_shot.mjs (a running `node serve.js`):
//   node tools/space_shot.mjs "mute&lab=elite" tools/lab_film.mjs --out <dir> --gpu
// FILM_MAX=<s>: the longest it runs (default 120). The picture is the page's own frames (the DevTools screencast, as
// tools/space_film.mjs takes them); ffmpeg makes <out>/<scenario>.mp4, no sound (a headless page plays none).
import fs from 'node:fs'; import path from 'node:path'; import { spawnSync } from 'node:child_process';
export default async ({ ev, sleep, log, send, on, out }) => {
  const wait = async (js, secs = 60) => { for (let i = 0; i < secs * 10; i++) { if (await ev(js)) return true; await sleep(100); } log('  (gave up waiting for ' + js.slice(0, 60) + ')'); return false; };
  if (!(await wait(`!!(window.__lab && window.__lab.on && window.__lab.on.room)`))) return;
  const sc = await ev(`window.__lab.on.sc`), err = await ev(`window.__lab.on.err || null`);
  if (err) { log('lab: ' + err); return; }
  await sleep(1500);
  // the picture only: the game's HUD hidden (the lab's panel kept)
  await ev(`(() => { const hide = () => { const keep = document.getElementById('labPanel'); for (const el of document.body.querySelectorAll('*')) { if (el.tagName === 'CANVAS' || el.querySelector('canvas') || (keep && (el === keep || keep.contains(el) || el.contains(keep)))) { if (el.querySelector && el.querySelector('canvas') || el.tagName === 'CANVAS') el.style.visibility = 'visible'; continue; } if (el.closest('canvas')) continue; el.style.visibility = 'hidden'; } if (keep) keep.style.visibility = 'visible'; }; hide(); setInterval(hide, 300); return true; })()`);
  // the director, in the page: each frame, the camera drifts round the fight (the nearest two of opposite sides), as far off it as
  // takes them both in (5-11 m), 3.2 m up (under the upper deck), looking down at them, held inside the court; where a wall or the stair's between, round to an
  // angle that isn't (Level.los), eased there
  await ev(`(() => {
    const T = THREE, D = window.__dir = { c: null, a: 0.9, t0: performance.now(), cam: null };
    const L = G.Level, room = (x, y, z) => [[0.8, 0], [-0.8, 0], [0, 0.8], [0, -0.8]].every(([u, w]) => L.los(G.Game.map, x, y, z, x + u, y, z + w)); // (open round it: not in a pillar, nor hard by a wall)
    const clear = (x, y, z, c) => room(x, y, z) && L.los(G.Game.map, x, y, z, c.x, c.y + 0.6, c.z) && L.los(G.Game.map, x, y, z, c.x, c.y - 0.3, c.z);
    const step = () => {
      requestAnimationFrame(step);
      const on = window.__lab.on, R = on && on.room; if (!R) return;
      const TS = R.TS, [rx, rz, rw, rh] = R.rm, fy = R.fy || 0, x0 = rx * TS + 1, z0 = rz * TS + 1, x1 = (rx + rw) * TS - 1, z1 = (rz + rh) * TS - 1;
      // (the fight: the nearest two of opposite sides (pirates against anyone else), and the distance to take them in)
      const up = []; for (const v of G.Views.enemies.values()) { if (!v.alive || v.down || !v.pos || (v.def && v.def.civ)) continue; if (v.pos.x < x0 - 2 || v.pos.x > x1 + 2 || v.pos.z < z0 - 2 || v.pos.z > z1 + 2) continue; up.push(v); }
      let best = null, bd = 1e9; for (const a of up) for (const b of up) { if ((a.def.wear === 'pirate') === (b.def.wear === 'pirate')) continue; const d = a.pos.distanceTo(b.pos); if (d < bd) { bd = d; best = [a, b]; } }
      const tgt = best ? best[0].pos.clone().add(best[1].pos).multiplyScalar(0.5).setY(fy + 1) : up.length ? up.reduce((s, v) => s.add(v.pos), new T.Vector3()).multiplyScalar(1 / up.length).setY(fy + 1) : new T.Vector3((x0 + x1) / 2, fy + 1, (z0 + z1) / 2);
      D.span = (D.span || 8) + ((best ? Math.min(11, Math.max(5, bd * 0.5 + 2.5)) : 9) - (D.span || 8)) * 0.02;
      D.c = D.c ? D.c.lerp(tgt, 0.03) : tgt.clone(); // (eased: no jolts when someone goes down)
      const t = (performance.now() - D.t0) / 1000, rad = D.span + Math.sin(t * 0.13) * 1.5, cy = fy + 3.2; // (under the upper deck's floor: above it, the camera's in the slab)
      D.a += 0.001; // (the slow drift round)
      const at = (a) => { const x = Math.min(x1, Math.max(x0, D.c.x + Math.cos(a) * rad)), z = Math.min(z1, Math.max(z0, D.c.z + Math.sin(a) * rad)); return new T.Vector3(x, cy, z); };
      if (!clear(at(D.a).x, cy, at(D.a).z, D.c)) { for (let k = 1; k <= 24; k++) { const a = D.a + (k % 2 ? 1 : -1) * Math.ceil(k / 2) * 0.26; const p = at(a); if (clear(p.x, cy, p.z, D.c)) { D.a = a; break; } } }
      const want = at(D.a); D.cam = D.cam ? D.cam.lerp(want, 0.05) : want.clone();
      const cx = D.cam.x, cz = D.cam.z, dx = D.c.x - cx, dz = D.c.z - cz, dd = Math.hypot(dx, dz) || 1;
      window.__lab.cam(cx, cy, cz, Math.atan2(-dx, -dz), Math.atan2(D.c.y - cy, dd));
    };
    step();
  })()`);
  // from the start of a fight: the scenario again, as F6 would, with the camera already on it
  await ev(`(window.__prevOn = window.__lab.on, window.__lab.start(), true)`);
  await wait(`!!(window.__lab.on && window.__lab.on !== window.__prevOn && !window.__lab.last)`, 20);
  const frames = [], dir = path.join(out, 'f-' + sc); fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  on('Page.screencastFrame', (p) => { const f = path.join(dir, String(frames.length).padStart(5, '0') + '.jpg'); fs.writeFileSync(f, Buffer.from(p.data, 'base64')); frames.push({ f, t: p.metadata.timestamp }); send('Page.screencastFrameAck', { sessionId: p.sessionId }); });
  await send('Page.startScreencast', { format: 'jpeg', quality: 88, everyNthFrame: 1 });
  const max = +(process.env.FILM_MAX || 120), t0 = Date.now();
  let endAt = null;
  while ((Date.now() - t0) / 1000 < max) { await sleep(250); if (endAt == null && (await ev(`!!window.__lab.last`))) endAt = Date.now(); if (endAt != null && Date.now() - endAt > 4000) break; }
  await send('Page.stopScreencast'); await sleep(300);
  const last = await ev(`window.__lab.last ? { name: window.__lab.last.name, why: window.__lab.last.why, t: window.__lab.last.sum.t } : null`);
  if (frames.length < 2) { log('no frames'); return; }
  log(`${sc}: ${frames.length} frames over ${(frames[frames.length - 1].t - frames[0].t).toFixed(1)} s; ` + (last ? `${last.name || 'nobody'} (${last.why}, ${last.t} s)` : 'not over'));
  const list = path.join(dir, 'frames.txt');
  const fwd = (f) => f.split(path.sep).join('/');
  fs.writeFileSync(list, frames.map((q, i) => `file '${fwd(q.f)}'\nduration ${(i + 1 < frames.length ? Math.max(0.005, frames[i + 1].t - q.t) : 0.04).toFixed(4)}`).join('\n') + `\nfile '${fwd(frames[frames.length - 1].f)}'\n`);
  const mp4 = path.join(out, sc + '.mp4');
  const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-vf', 'fps=30,format=yuv420p', '-c:v', 'libx264', '-crf', '21', '-an', mp4], { encoding: 'utf8' });
  log(r.status === 0 ? 'film ' + mp4 + ' (' + (fs.statSync(mp4).size / 1e6).toFixed(1) + ' MB)' : 'ffmpeg failed: ' + (r.stderr || r.error));
  fs.rmSync(dir, { recursive: true, force: true });
};

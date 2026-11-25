// A film of a combat-lab fight (docs/combat-lab.md), spectated: the fight from its start to a few seconds after it's decided, the lab's
// panel in the corner, and its sound: what everyone says (js/barks.ts, in the synthesized voice) and their shots, heard as the one the
// camera follows hears them (tools/lab_barks.mjs), with subtitles of who said what.
// Steps for tools/space_shot.mjs (a running `node serve.js`):
//   node tools/space_shot.mjs "mute&lab=skirmish" tools/lab_film.mjs --out <dir> --gpu
// FOLLOW=sec (the default: the first of security's) | pir (the first pirate) | <id> | off (no one: the camera drifts round the
// nearest two of opposite sides, as it did, and the sound is heard from there). FILM_MAX=<s>: the longest it runs (default 120).
// The picture is the page's own frames (the DevTools screencast, as tools/space_film.mjs takes them); ffmpeg makes <out>/<scenario>.mp4.
import fs from 'node:fs'; import path from 'node:path'; import { spawnSync } from 'node:child_process';
import { soundtrack, wavStereo, srt } from './lab_barks.mjs';
export default async ({ ev, sleep, log, send, on, out }) => {
  const wait = async (js, secs = 60) => { for (let i = 0; i < secs * 10; i++) { if (await ev(js)) return true; await sleep(100); } log('  (gave up waiting for ' + js.slice(0, 60) + ')'); return false; };
  if (!(await wait(`!!(window.__lab && window.__lab.on && window.__lab.on.room)`))) return;
  const sc = await ev(`window.__lab.on.sc`), err = await ev(`window.__lab.on.err || null`);
  if (err) { log('lab: ' + err); return; }
  const FOLLOW = process.env.FOLLOW || 'sec';
  await sleep(1500);
  // the picture only: the game's HUD hidden (the lab's panel kept)
  await ev(`(() => { const hide = () => { const keep = document.getElementById('labPanel'); for (const el of document.body.querySelectorAll('*')) { if (el.tagName === 'CANVAS' || el.querySelector('canvas') || (keep && (el === keep || keep.contains(el) || el.contains(keep)))) { if (el.querySelector && el.querySelector('canvas') || el.tagName === 'CANVAS') el.style.visibility = 'visible'; continue; } if (el.closest('canvas')) continue; el.style.visibility = 'hidden'; } if (keep) keep.style.visibility = 'visible'; }; hide(); setInterval(hide, 300); return true; })()`);
  // The director, in the page. Following someone (D.fid): over their shoulder, 3.6 m behind and a little right, 2.4 m up (under the
  // upper deck), looking past them the way they face; nearer when a wall's in the way; when they're down, rising slowly over them.
  // Following no one: drifting round the fight (the nearest two of opposite sides), as far off as takes them both in, held inside the
  // court; where a wall or the stair's between, round to an angle that isn't (Level.los). Eased, both.
  await ev(`(() => {
    const T = THREE, D = window.__dir = { c: null, a: 0.9, t0: performance.now(), cam: null, fid: null, look: null, rise: 0, goneAt: null, log: [] };
    const L = G.Level, room = (x, y, z) => [[0.8, 0], [-0.8, 0], [0, 0.8], [0, -0.8]].every(([u, w]) => L.los(G.Game.map, x, y, z, x + u, y, z + w)); // (open round it: not in a pillar, nor hard by a wall)
    const clear = (x, y, z, c) => room(x, y, z) && L.los(G.Game.map, x, y, z, c.x, c.y + 0.6, c.z) && L.los(G.Game.map, x, y, z, c.x, c.y - 0.3, c.z);
    const step = () => {
      requestAnimationFrame(step);
      const on = window.__lab.on, R = on && on.room; if (!R) return;
      const TS = R.TS, [rx, rz, rw, rh] = R.rm, fy = R.fy || 0, x0 = rx * TS + 1, z0 = rz * TS + 1, x1 = (rx + rw) * TS - 1, z1 = (rz + rh) * TS - 1;
      let fv = null; if (D.fid != null) for (const [k, v] of G.Views.enemies) if (String(k) === String(D.fid)) fv = v;
      // (down or dead 3 s: over to the nearest of theirs still up, and the sound with them: logged, when on the wall's clock)
      if (fv && fv.pos && (!fv.alive || fv.down)) { const now = performance.now(); if (D.goneAt == null) D.goneAt = now; else if (now - D.goneAt > 3000) { let nb = null, nd = 1e9; for (const [k, v] of G.Views.enemies) { if (!v.alive || v.down || !v.pos || !v.def || (v.def.wear === 'pirate') !== (fv.def.wear === 'pirate')) continue; const d = v.pos.distanceTo(fv.pos); if (d < nd) { nd = d; nb = k; } } if (nb != null) { D.fid = nb; D.goneAt = null; D.rise = 0; D.log.push([Date.now() / 1000, nb]); } } } else D.goneAt = null;
      if (fv && fv.pos) {
        const yaw = fv.yaw || 0, fx = -Math.sin(yaw), fz = -Math.cos(yaw), rxv = Math.cos(yaw), rzv = -Math.sin(yaw), p = fv.pos, gone = !fv.alive || fv.down;
        D.rise = gone ? Math.min(1, D.rise + 0.004) : Math.max(0, D.rise - 0.02);
        const tgt = new T.Vector3(p.x, fy + 1.3, p.z);
        let want = null;
        for (const back of [3.6, 2.8, 2.0, 1.4]) { const x = p.x - fx * back + rxv * 0.7, z = p.z - fz * back + rzv * 0.7, y = fy + 2.4 + D.rise * 0.6; if (clear(x, y, z, tgt)) { want = new T.Vector3(x, y, z); break; } }
        if (!want) want = new T.Vector3(p.x - fx * 1.2, fy + 2.5, p.z - fz * 1.2);
        D.cam = D.cam ? D.cam.lerp(want, 0.06) : want.clone();
        const look = gone ? tgt.clone().setY(fy + 0.4) : new T.Vector3(p.x + fx * 4, fy + 1.1, p.z + fz * 4);
        D.look = D.look ? D.look.lerp(look, 0.08) : look.clone();
        const dx = D.look.x - D.cam.x, dz = D.look.z - D.cam.z, dd = Math.hypot(dx, dz) || 1;
        window.__lab.cam(D.cam.x, D.cam.y, D.cam.z, Math.atan2(-dx, -dz), Math.atan2(D.look.y - D.cam.y, dd));
        return;
      }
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
  // the fight's clock against the wall's (the sound's put where the picture is): each time the lab's tick reports the fight's time
  // (each second), the wall time it came; and the new fight's start
  await ev(`(window.__sync = [], window.__syncAt = null, window.__syncOn = window.__lab.on, setInterval(() => { const o = window.__lab.on; if (o !== window.__syncOn) { window.__syncOn = o; window.__sync.push([Date.now() / 1000, 0]); } else if (o && o.at != null && o.at !== window.__syncAt) { window.__syncAt = o.at; window.__sync.push([Date.now() / 1000, o.at]); } }, 10), true)`);
  // from the start of a fight: the scenario again, as F6 would, with the camera already on it
  await ev(`(window.__prevOn = window.__lab.on, window.__lab.start(), true)`);
  await wait(`!!(window.__lab.on && window.__lab.on !== window.__prevOn && !window.__lab.last)`, 20);
  // who's followed: an id, or the first of a side's (the views are the fight's: the lab's people)
  const fid = FOLLOW === 'off' ? null : await ev(`(() => { const want = ${JSON.stringify(FOLLOW)}; let pick = null; for (const [k, v] of G.Views.enemies) { if (!v.alive || !v.def) continue; if (/^\\d+$/.test(want) ? String(k) === want : (want === 'pir') === (v.def.wear === 'pirate')) { pick = k; break; } } window.__dir.fid = pick; window.__dir.log = [[Date.now() / 1000, pick]]; return pick; })()`);
  if (FOLLOW !== 'off') log(fid == null ? `nobody to follow (${FOLLOW}): the fight instead` : `following ${fid}`);
  const frames = [], dir = path.join(out, 'f-' + sc); fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  on('Page.screencastFrame', (p) => { const f = path.join(dir, String(frames.length).padStart(5, '0') + '.jpg'); fs.writeFileSync(f, Buffer.from(p.data, 'base64')); frames.push({ f, t: p.metadata.timestamp, rx: Date.now() / 1000 }); send('Page.screencastFrameAck', { sessionId: p.sessionId }); });
  await send('Page.startScreencast', { format: 'jpeg', quality: 88, everyNthFrame: 1 });
  const max = +(process.env.FILM_MAX || 120), t0 = Date.now();
  let endAt = null;
  while ((Date.now() - t0) / 1000 < max) { await sleep(250); if (endAt == null && (await ev(`!!window.__lab.last`))) endAt = Date.now(); if (endAt != null && Date.now() - endAt > 4000) break; }
  await send('Page.stopScreencast'); await sleep(300);
  const last = await ev(`window.__lab.last ? { name: window.__lab.last.name, why: window.__lab.last.why, t: window.__lab.last.sum.t } : null`);
  if (frames.length < 2) { log('no frames'); return; }
  log(`${sc}: ${frames.length} frames over ${(frames[frames.length - 1].t - frames[0].t).toFixed(1)} s; ` + (last ? `${last.name || 'nobody'} (${last.why}, ${last.t} s)` : 'not over'));
  // (the frames' own times, where they're the wall's; else when they came)
  const own = Math.abs(frames[0].t - frames[0].rx) < 2; if (!own) for (const q of frames) q.t = q.rx;
  const list = path.join(dir, 'frames.txt');
  const fwd = (f) => path.resolve(f).split(path.sep).join('/'); // (absolute: ffmpeg runs in the frames' folder, for the subtitles)
  fs.writeFileSync(list, frames.map((q, i) => `file '${fwd(q.f)}'\nduration ${(i + 1 < frames.length ? Math.max(0.005, frames[i + 1].t - q.t) : 0.04).toFixed(4)}`).join('\n') + `\nfile '${fwd(frames[frames.length - 1].f)}'\n`);
  // the sound: the fight's recording (what was said is worked out from it), its clock put on the video's
  const dump = await ev(`window.__lab.dump(false)`, 30000), rec = dump && dump.runs ? dump.runs[dump.runs.length - 1] : null;
  const sync = (await ev(`window.__sync`)) || [], v0 = frames[0].t, vEnd = frames[frames.length - 1].t - v0;
  let a = 0, b = 1; // wall = a + b * fight time (fitted to the ticks after the start)
  { const p = sync.filter((q) => q[1] > 0); if (p.length >= 2) { const n = p.length, mx = p.reduce((s, q) => s + q[1], 0) / n, my = p.reduce((s, q) => s + q[0], 0) / n; let sxy = 0, sxx = 0; for (const q of p) { sxy += (q[1] - mx) * (q[0] - my); sxx += (q[1] - mx) ** 2; } b = sxx > 0 ? sxy / sxx : 1; a = my - b * mx; } else if (sync.length) a = sync[sync.length - 1][0]; }
  const mp4 = path.join(out, sc + '.mp4'), args = ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', path.resolve(list)]; // (every path absolute: ffmpeg runs in the frames' folder)
  let vf = 'fps=30,format=yuv420p';
  if (rec) {
    const hand = fid != null ? ((await ev(`window.__dir.log`)) || []).map(([w, id], i) => [i === 0 ? -1 : (w - a) / b, +id]) : null; // (who's followed from when, on the fight's clock)
    const s = soundtrack(rec, { follow: hand && hand.length ? hand : undefined, t2v: (t) => a + b * t - v0, dur: vEnd });
    if (hand && hand.length > 1) log('followed: ' + hand.map(([t, id]) => `${id} from ${Math.max(0, t).toFixed(1)} s`).join(', '));
    wavStereo(path.join(dir, 'sound.wav'), s.L, s.R); srt(path.join(dir, 'subs.srt'), s.subs);
    args.push('-i', path.resolve(dir, 'sound.wav'));
    vf += `,subtitles=subs.srt:force_style='FontName=Arial,FontSize=13,Alignment=1,MarginL=18,MarginV=22,Outline=1,Shadow=0'`;
    log(`sound: ${s.barks.length} barks, the fight's clock ${b.toFixed(3)}x the wall's (${sync.length} ticks)` + (fid != null && rec.ents[fid] ? `; heard as ${rec.ents[fid].doc} ${fid}` : ''));
    fs.writeFileSync(path.join(out, sc + '-barks.txt'), s.subs.map((q) => `${q.a.toFixed(1).padStart(6)}  ${q.text}`).join('\n') + '\n');
  } else log('no recording: a silent film');
  args.push('-vf', vf, '-c:v', 'libx264', '-crf', '21');
  if (rec) args.push('-c:a', 'aac', '-b:a', '160k', '-shortest'); else args.push('-an');
  args.push(path.resolve(mp4));
  const r = spawnSync('ffmpeg', args, { encoding: 'utf8', cwd: dir });
  log(r.status === 0 ? 'film ' + mp4 + ' (' + (fs.statSync(mp4).size / 1e6).toFixed(1) + ' MB)' : 'ffmpeg failed: ' + (r.stderr || r.error));
  if (r.status === 0) fs.rmSync(dir, { recursive: true, force: true });
};

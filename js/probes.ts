'use strict';
import { Level } from './level.js';
import { LightGrid } from './lightgrid.js';
import { BevyView } from './bevyview.js';
// Reflections: what a room looks like, reflected in its floor, its metal, its glass. Each room is photographed once (a cube of six
// pictures from its middle at head height, the level only: no one in it), prefiltered for rough surfaces, and the room you're in is
// what the lit materials reflect, the direction projected onto the room's box (so a lamp's reflection in the floor lies where the
// lamp is, not off at infinity), only for what it reflects (the light grid gives what lights a surface: the environment's own light
// would be counted twice) and fading out past the room's walls (a room seen through a door reflects little: it isn't this room).
// The module takes the pictures (wasm/bevyrender/src/probe.rs): a face a frame from its probe camera, packed into the room's tile of
// its atlas (11: KEEP fits; the 12th is the studio's, src/probe.rs STUDIO) the frame the last is taken; the room's box, tile and
// strength go with the grid's numbers (BevyView.env).
//   level(map)                   a new level: the probes cleared
//   frame(at, levelRoot)         each frame, before it's drawn: the room at `at` (the eye); its picture taken if it isn't yet, a face
//                                a frame, then its neighbours' as the time's spare
//   clear()                      the level's gone
// ?refl=k in the URL scales how much (0 off).
export const Probes = (() => {
  const T = THREE, KEEP = 10, FADE = 0.35; // (probes kept, least recently used let go; seconds to fade one in)
  const K0 = (() => { const q = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('refl') : null; return q != null && Number.isFinite(+q) ? +q : 1; })();
  interface Box { r: number; min: THREE.Vector3; max: THREE.Vector3; c: THREE.Vector3; fl: number }
  interface Probe { box: Box; used: number; tile?: number; ready?: boolean }
  let map: LvMap | null = null, boxes: Box[] = [], probes = new Map<number, Probe>();
  const ms = { n: 0 }; // (how many taken: the stats)
  let job: { box: Box; face: number } | null = null, cur: Probe | null = null, k = 0, last = 0;
  const U = LightGrid.U as any;
  const tiles = (): number => { const used = new Set<number>(); for (const p of probes.values()) if (p.tile !== undefined) used.add(p.tile); for (let t = 0; t < 11; t++) if (!used.has(t)) return t; return -1; };

  function level(m: LvMap) {
    clear();
    if (!K0) return;
    map = m;
    const L = Level, TS = L.TS, fls = (m as any).floors || [m];
    boxes = (m.rooms || []).filter((rm) => !rm.out && rm.w > 0 && rm.h > 0).map((rm, i) => {
      const fl = rm.fl || 0, y0 = (fls[fl] && fls[fl].fy) || 0, y1 = y0 + L.WALL_H;
      const min = new T.Vector3(rm.x * TS, y0, rm.z * TS), max = new T.Vector3((rm.x + rm.w) * TS, y1, (rm.z + rm.h) * TS);
      return { r: i, min, max, c: new T.Vector3((min.x + max.x) / 2, y0 + 1.6, (min.z + max.z) / 2), fl };
    });
    if (!boxes.length) map = null;
  }

  // the room at p (on its floor): the smallest that holds it (a corridor running into a room's edge), else none
  function boxAt(p: THREE.Vector3) {
    let best: Box | null = null, ba = Infinity;
    const fl = map!.floors ? Level.floorAt(map!, p.x, p.y - 1.5, p.z) : 0;
    for (const b of boxes) {
      if (b.fl !== fl || p.x < b.min.x || p.x > b.max.x || p.z < b.min.z || p.z > b.max.z) continue;
      const a = (b.max.x - b.min.x) * (b.max.z - b.min.z); if (a < ba) { ba = a; best = b; }
    }
    return best;
  }

  // a face of the job's cube: the module's probe camera asked for it this frame; after the last, the room's picture is in its tile
  function face() {
    const jb = job!;
    let p = probes.get(jb.box.r);
    if (!p) { p = { box: jb.box, used: last }; probes.set(jb.box.r, p); }
    if (p.tile === undefined) { const t = tiles(); if (t < 0) { job = null; return; } p.tile = t; }
    BevyView.probe = [p.tile, jb.face, jb.box.c.x, jb.box.c.y, jb.box.c.z];
    if (++jb.face < 6) return;
    p.ready = true; ms.n++; job = null;
    if (probes.size > KEEP) { // (the least recently used let go)
      let old: Probe | null = null; for (const q of probes.values()) if (q !== cur && q !== p && (!old || q.used < old.used)) old = q;
      if (old) probes.delete(old.box.r);
    }
  }

  function frame(at: THREE.Vector3, levelRoot: THREE.Object3D) {
    if (!map) return;
    const now = performance.now() / 1000, dt = Math.min(0.1, last ? now - last : 0); last = now;
    const b = boxAt(at), p = b ? probes.get(b.r) : null;
    // the room's own picture, if it isn't taken; else the nearest of the others on its floor not yet taken (within 20 m, while fewer than KEEP are kept)
    if (!job) {
      if (b && !(p && p.ready)) job = { box: b, face: 0 };
      else {
        let nb: Box | null = null, nd = probes.size < KEEP - 2 ? 20 : 0; // (ahead only while there's room: one let go to take another would go round for ever)
        for (const q of boxes) { if (probes.has(q.r) || (b && q.fl !== b.fl)) continue; const d = q.c.distanceTo(at); if (d < nd) { nd = d; nb = q; } }
        if (nb) job = { box: nb, face: 0 };
      }
    }
    BevyView.probe = null; BevyView.levelRoot = levelRoot;
    if (job) face();
    const want = b ? probes.get(b.r) : null, ready = want && want.ready ? want : null;
    if (ready !== cur) { k = Math.max(0, k - dt / FADE * 2); if (k <= 0 || !cur) { cur = ready; k = 0; } } // (the old one fades out, then the new one in)
    else if (cur) k = Math.min(1, k + dt / FADE);
    if (cur) cur.used = now;
    const c = cur && cur.box;
    BevyView.env = c ? [c.min.x, c.min.y, c.min.z, k * K0, c.max.x, c.max.y, c.max.z, cur!.tile!, c.c.x, c.c.y, c.c.z, U.lgEnvR.value] : null;
    if (!cur) k = 0;
  }

  function clear() {
    probes.clear(); boxes = []; map = null; job = null; cur = null; k = 0;
    BevyView.probe = null; BevyView.env = null;
  }
  return { level, frame, clear, get stats() { return { boxes: boxes.length, probes: probes.size, cur: cur ? cur.box.r : -1, k, job: job ? job.box.r + ':' + job.face : null, ms }; } };
})();

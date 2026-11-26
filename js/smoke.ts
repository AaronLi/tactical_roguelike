'use strict';
import { Level } from './level.js';
import { U as G_U } from './util.js';
// Smoke grenades' clouds, on every machine alike (the host's simulation for its suspects' sight, each screen for its picture: js/smokefx.ts).
// A cloud spreads along the floor from where the grenade went off, cell by cell: a cell takes smoke from a neighbour that has it, SPREAD m/s
// on from it (walls and shut doors stop it, open doorways let it through: js/level.ts blastFill finds where it can go, nearest first). It
// pours out over GROW seconds (quickest at first: EASE) to CELLS cells of floor (about 65 m²), floor to ceiling (H m); held HOLD seconds,
// then thinning out over FADE. Where it can go is looked at again every REFILL seconds: a door opened into it, and it works its way on out
// through the doorway from the cells by it (none of it jumps: every cell's smoke came from a neighbour's), as thick as there's smoke for (the
// CELLS' worth spread over all it's reached, never thinner than MIN). A door shut on it holds it back. Each cell's smoke comes up over RISE s.
//   add(map, x, y, z, t)   a cloud from (x, y, z) at time t (each machine its own clock: the host's this.clock, a screen's seconds)
//   step(t)                the clouds to time t: done ones let go, where they can go looked at again
//   density(x, y, z)       0 (clear) .. 1 (thick) and a little more where two overlap
//   vis(a.., b..)          how much of b shows from a (1 clear, 0 nothing): exp(-K * the smoke along the way); looking into it from outside
//                          it, OUT_K times as thick as from within it (from within, you're used to it, and nothing's lit behind it to show
//                          up against: someone in it sees a little farther through it than someone looking in at them)
//   clear()                the level's gone
// SEE: under this, someone isn't seen at all (js/server.ts perception). With K 1.45 and OUT_K 1.3: from inside, about 1.3 m of thick smoke
// hides someone; from outside, looking into it, about 1 m.
// (makeSmoke: a set of clouds of its own. Smoke is the simulation's (js/server.ts); a screen's are js/smokefx.ts's own, so with the
// simulation on the page (no worker) the two don't share clouds, each on its own clock)
export const makeSmoke = () => {
  const C = { FUSE: 1.4, CELLS: 150, GROW: 6, EASE: 1.6, SPREAD: 2.2, RISE: 0.8, MIN: 0.45, HOLD: 40, FADE: 14, H: 2.9, REFILL: 0.25, K: 1.45, OUT_K: 1.3, SEE: 0.15, STEP: 0.35, IN: 0.4, LOOK: 2.5 };
  interface Cloud {
    id: number; map: LvMap; x: number; y: number; z: number; t0: number; at: number; f: number; fy: number;
    arr: Float32Array; from: Int32Array; cells: number[]; box: number[]; ver: number; dMax: number;
  }
  let clouds: Cloud[] = [], now = 0, nid = 1;
  const TS = () => Level.TS;
  // how many cells' worth it's poured out by now (an easing out over GROW)
  const out = (c: Cloud) => { const a = G_U.clamp((now - c.t0) / C.GROW, 0, 1); return Math.max(1, Math.round(C.CELLS * (1 - (1 - a) ** C.EASE))); };
  // where it can go: the open floor round it nearest first (LOOK times its cells' worth of it, at most), each cell taking its smoke from the
  // neighbour that has it soonest (SPREAD m/s on from it), while what it's reached (and is reaching) is fewer than it's poured out
  function refill(c: Cloud) {
    const L = Level, ts = TS(), W = c.map.W, fl = L.blastFill(c.map, c.x, c.y, c.z, Math.round(C.CELLS * C.LOOK));
    if (!c.cells.length && fl.n) { c.f = fl.f; c.fy = L.floorMap(c.map, fl.f).fy || 0; const i = fl.order[0]; c.arr[i] = c.t0; c.from[i] = i; c.cells.push(i); }
    if (fl.f !== c.f) { c.at = now; return; }
    // (once it's all out, somewhere it couldn't get to before and no further off than it had reached (a door opened by it) lets it on a while
    // yet, thinner; not on past where it had got to anywhere else)
    const want = out(c), more = c.cells.length >= C.CELLS ? Math.round(C.CELLS * 0.6) : 0;
    let n = c.cells.length;
    for (let k = 0; k < fl.n && n < want + more; k++) {
      const i = fl.order[k]; if (c.arr[i] < Infinity) continue;
      if (n >= want && fl.d[k] > c.dMax) break;
      const tx = i % W, tz = (i / W) | 0;
      let best = Infinity, bj = -1;
      for (let oz = -1; oz <= 1; oz++) for (let ox = -1; ox <= 1; ox++) {
        if (!ox && !oz) continue;
        const nx = tx + ox, nz = tz + oz; if (nx < 0 || nz < 0 || nx >= W || nz >= c.map.H) continue;
        const j = nz * W + nx, a = c.arr[j]; if (!(a < Infinity)) continue;
        if (ox && oz && !(c.arr[tz * W + nx] < Infinity || c.arr[nz * W + tx] < Infinity)) continue; // (never across a corner)
        const t = a + Math.hypot(ox, oz) * ts / C.SPREAD; if (t < best) { best = t; bj = j; }
      }
      if (bj < 0) continue; // (nothing next to it has any yet: a later look)
      c.arr[i] = Math.max(best, now); c.from[i] = bj; c.cells.push(i); n++; if (n <= want) c.dMax = Math.max(c.dMax, fl.d[k]);
    }
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const i of c.cells) { const tx = i % W, tz = (i / W) | 0; x0 = Math.min(x0, tx); x1 = Math.max(x1, tx); z0 = Math.min(z0, tz); z1 = Math.max(z1, tz); }
    c.box = [x0 * ts, (x1 + 1) * ts, z0 * ts, (z1 + 1) * ts]; c.at = now; c.ver++;
  }
  function add(map: LvMap, x: number, y: number, z: number, t: number) {
    now = Math.max(now, t);
    if (clouds.length && clouds[0].map !== map) clouds = []; // (another level: the last one's gone)
    const N = map.W * map.H, c: Cloud = { id: nid++, map, x, y, z, t0: t, at: t, f: 0, fy: 0, arr: new Float32Array(N).fill(Infinity), from: new Int32Array(N).fill(-1), cells: [], box: [0, 0, 0, 0], ver: 0, dMax: 0 };
    refill(c); clouds.push(c);
    return c.id;
  }
  const life = (c: Cloud) => G_U.clamp(1 - (now - c.t0 - C.GROW - C.HOLD) / C.FADE, 0, 1);
  // its smoke's thickness where it's reached (its cells' worth over all it's reached), and in cell i now
  const thick = (c: Cloud) => G_U.clamp(C.CELLS / Math.max(1, c.cells.length), C.MIN, 1) * life(c);
  const cellK = (c: Cloud, i: number, th = thick(c)) => { const a = c.arr[i]; return a <= now ? th * Math.min(1, (now - a) / C.RISE + 0.15) : 0; };
  function step(t: number) {
    now = t;
    clouds = clouds.filter((c) => now - c.t0 < C.GROW + C.HOLD + C.FADE);
    for (const c of clouds) if (now - c.at >= C.REFILL) refill(c);
  }
  function density(x: number, y: number, z: number) {
    if (!clouds.length) return 0;
    const ts = TS(); let s = 0;
    for (const c of clouds) {
      if (y < c.fy - 0.2 || y > c.fy + C.H || x < c.box[0] || x > c.box[1] || z < c.box[2] || z > c.box[3]) continue;
      const W = c.map.W, tx = Math.floor(x / ts), tz = Math.floor(z / ts);
      if (tx < 0 || tz < 0 || tx >= W || tz >= c.map.H) continue;
      s += cellK(c, tz * W + tx);
    }
    return Math.min(1.5, s);
  }
  // the smoke along a to b (thickness times metres)
  function along(ax: number, ay: number, az: number, bx: number, by: number, bz: number) {
    let any = false;
    for (const c of clouds) if (!(Math.max(ax, bx) < c.box[0] || Math.min(ax, bx) > c.box[1] || Math.max(az, bz) < c.box[2] || Math.min(az, bz) > c.box[3] || Math.max(ay, by) < c.fy - 0.2 || Math.min(ay, by) > c.fy + C.H)) { any = true; break; }
    if (!any) return 0;
    const dx = bx - ax, dy = by - ay, dz = bz - az, len = Math.hypot(dx, dy, dz), n = Math.max(1, Math.ceil(len / C.STEP)), h = len / n;
    let s = 0;
    for (let i = 0; i < n; i++) { const u = (i + 0.5) / n; s += density(ax + dx * u, ay + dy * u, az + dz * u) * h; }
    return s;
  }
  function vis(ax: number, ay: number, az: number, bx: number, by: number, bz: number) {
    if (!clouds.length) return 1;
    const s = along(ax, ay, az, bx, by, bz); if (s <= 0) return 1;
    return Math.exp(-C.K * s * (density(ax, ay, az) > C.IN ? 1 : C.OUT_K));
  }
  function clear() { clouds = []; }
  // (for the picture, js/smokefx.ts: each cloud's cells, when each was reached and from which neighbour, as they are now)
  interface View { id: number; ver: number; map: LvMap; fy: number; x: number; y: number; z: number; age: number; life: number; cells: number[]; arr: Float32Array; from: Int32Array; k: (i: number) => number; now: number }
  function each(fn: (c: View) => void) {
    for (const c of clouds) { const th = thick(c); fn({ id: c.id, ver: c.ver, map: c.map, fy: c.fy, x: c.x, y: c.y, z: c.z, age: now - c.t0, life: life(c), cells: c.cells, arr: c.arr, from: c.from, k: (i: number) => cellK(c, i, th), now }); }
  }
  return { C, add, step, density, along, vis, clear, each, get count() { return clouds.length; } };
};
export const Smoke = makeSmoke();

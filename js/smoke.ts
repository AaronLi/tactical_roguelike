'use strict';
import { Level } from './level.js';
import { U as G_U } from './util.js';
// Smoke grenades' clouds, on every machine alike (the host's simulation for its suspects' sight, each screen for its picture: js/smokefx.ts).
// A cloud fills the space round where the grenade went off as a thermobaric's fireball does (js/level.ts blastFill: along the floor, walls and
// shut doors stopping it, open doorways and the rooms past them letting it on), nearest first, CELLS cells of floor at most (about 65 m²):
// poured out over GROW seconds (quickest at first, then slowing: EASE), held HOLD seconds, then thinning out over FADE. Its edge is soft (EDGE m).
// It's floor to ceiling (H m over the floor it's on). The fill's taken again every REFILL seconds from where it went off, so a door opened
// into it lets it on through, and one shut on it holds it back.
//   add(map, x, y, z, t)   a cloud from (x, y, z) at time t (each machine its own clock: the host's this.clock, a screen's seconds)
//   step(t)                the clouds to time t: done ones let go, the fills taken again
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
  const C = { FUSE: 1.4, CELLS: 150, GROW: 6, EASE: 1.6, HOLD: 40, FADE: 14, EDGE: 1.2, H: 2.9, REFILL: 0.5, K: 1.45, OUT_K: 1.3, SEE: 0.15, STEP: 0.35, IN: 0.4 };
  interface Cloud {
    id: number; map: LvMap; x: number; y: number; z: number; t0: number; at: number;
    f: number; fy: number; n: number; order: Int32Array | null; d: Float32Array | null; idx: Int32Array | null; box: number[]; ver: number;
  }
  let clouds: Cloud[] = [], now = 0, nid = 1;
  function refill(c: Cloud) {
    const L = Level, TS = L.TS, W = c.map.W, fl = L.blastFill(c.map, c.x, c.y, c.z, C.CELLS);
    c.f = fl.f; c.fy = L.floorMap(c.map, fl.f).fy || 0; c.n = fl.n; c.order = fl.order; c.d = fl.d; c.at = now; c.ver++;
    const idx = c.idx && c.idx.length === W * c.map.H ? c.idx.fill(-1) : new Int32Array(W * c.map.H).fill(-1);
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let k = 0; k < fl.n; k++) { const i = fl.order[k], tx = i % W, tz = (i / W) | 0; idx[i] = k; x0 = Math.min(x0, tx); x1 = Math.max(x1, tx); z0 = Math.min(z0, tz); z1 = Math.max(z1, tz); }
    c.idx = idx; c.box = [x0 * TS, (x1 + 1) * TS, z0 * TS, (z1 + 1) * TS];
  }
  function add(map: LvMap, x: number, y: number, z: number, t: number) {
    now = Math.max(now, t);
    if (clouds.length && clouds[0].map !== map) clouds = []; // (another level: the last one's gone)
    const c: Cloud = { id: nid++, map, x, y, z, t0: t, at: t, f: 0, fy: 0, n: 0, order: null, d: null, idx: null, box: [0, 0, 0, 0], ver: 0 };
    refill(c); clouds.push(c);
    return c.id;
  }
  const age = (c: Cloud) => now - c.t0;
  // how many of its cells it's reached (quick at first: an easing out over GROW)
  function reach(c: Cloud) { const a = G_U.clamp(age(c) / C.GROW, 0, 1); return Math.min(c.n, Math.max(1, Math.round(c.n * (1 - (1 - a) ** C.EASE)))); }
  // when it reached its k-th cell (s from going off: reach's inverse)
  const reachedAt = (k: number, n: number) => C.GROW * (1 - (1 - Math.min(1, (k + 1) / Math.max(1, n))) ** (1 / C.EASE));
  const life = (c: Cloud) => G_U.clamp(1 - (age(c) - C.GROW - C.HOLD) / C.FADE, 0, 1);
  // the smoke in the k-th cell of its fill (soft at its edge as it is now)
  function cellK(c: Cloud, k: number, N = reach(c)) {
    if (k < 0 || k >= N) return 0;
    const edge = c.d![N - 1];
    return G_U.clamp((edge - c.d![k]) / C.EDGE + 0.2, 0.2, 1) * life(c);
  }
  function step(t: number) {
    now = t;
    clouds = clouds.filter((c) => age(c) < C.GROW + C.HOLD + C.FADE);
    for (const c of clouds) if (now - c.at >= C.REFILL) refill(c);
  }
  function density(x: number, y: number, z: number) {
    if (!clouds.length) return 0;
    const TS = Level.TS; let s = 0;
    for (const c of clouds) {
      if (y < c.fy - 0.2 || y > c.fy + C.H || x < c.box[0] || x > c.box[1] || z < c.box[2] || z > c.box[3]) continue;
      const W = c.map.W, tx = Math.floor(x / TS), tz = Math.floor(z / TS);
      if (tx < 0 || tz < 0 || tx >= W || tz >= c.map.H) continue;
      s += cellK(c, c.idx![tz * W + tx]);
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
  // (for the picture, js/smokefx.ts: each cloud's cells as they are now)
  function each(fn: (c: { id: number; ver: number; map: LvMap; fy: number; n: number; order: Int32Array; reach: number; k: (k: number) => number; life: number; age: number; x: number; y: number; z: number; at: (k: number) => number }) => void) {
    for (const c of clouds) { const N = reach(c); fn({ id: c.id, ver: c.ver, map: c.map, fy: c.fy, n: c.n, order: c.order!, reach: N, k: (k: number) => cellK(c, k, N), life: life(c), age: age(c), x: c.x, y: c.y, z: c.z, at: (k: number) => reachedAt(k, c.n) }); }
  }
  return { C, add, step, density, along, vis, clear, each, get count() { return clouds.length; } };
};
export const Smoke = makeSmoke();

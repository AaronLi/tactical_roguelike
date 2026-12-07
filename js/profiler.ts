'use strict';
import { BevyView } from './bevyview.js';
import { Casings } from './casings.js';
import { GunAudio } from './gunaudio.js';
import { HUD } from './hud.js';
import { Level } from './level.js';
import { LightGrid } from './lightgrid.js';
import { Server } from './server.js';
import { ServerHost } from './serverhost.js';
import { Views } from './views.js';
import { World } from './world.js';
import { R as G_R } from './render.js';
import { Hangar } from './hangar.js';
import { InvUI } from './invui.js';
import { Net } from './net.js';
import { ServerLink } from './serverlink.js';
import { Game } from './game.js';
import { Me } from './player.js';
// The profiler: where each frame's time goes, kept for the last stretch of play and saved from the pause menu (Esc,
// "Save performance profile") as a JSON file.
//
// It wraps the game's main pieces of work (the loop's own steps, the host's AI, the renderer, the network handlers,
// the world's ray casts) in timers, adds up each one's time over a frame, and writes the frame into a ring: the last
// CAP frames, in typed arrays set aside at the start, so it costs the same memory after an hour as after a minute.
// Besides the ring it keeps a few things that only ever hold so much: the worst frames seen this level (SPIKES of
// them, each with its breakdown), totals per piece of work, a histogram of frame times, and how often each kind of
// network message came and what handling it took (the first MSG_TYPES kinds).
//
// Times are inclusive (Me.update includes Me.move, which is listed too); "frame" is the time from one animation frame
// to the next (what you feel: it includes the GPU and the browser), "cpu" is the time spent in the game's loop.
export const Prof = (() => {
  interface Spike { t: number; frame: number; cpu: number; walk: number; module: number; uploads: number; heap: number; parts: Record<string, { ms: number; n: number }> }
  const CAP = 3600, MAX_SEC = 96, SPIKES = 40, MSG_TYPES = 64, SPIKE_MS = 33;
  // (walk, module, uploads: the renderer's, js/bevyview.ts ms: the scene walked into its operations, the module's frame (its wasm, the GPU's
  // commands issued), meshes and textures sent; items: what it draws)
  const FIX = ['t', 'frame', 'cpu', 'walk', 'module', 'uploads', 'items', 'heap', 'rounds', 'enemies'];
  const NF = FIX.length;
  const ring = new Float32Array(CAP * (NF + MAX_SEC * 2)), stride = NF + MAX_SEC * 2;
  const names: string[] = [], idx = new Map<string, number>(), acc = new Float64Array(MAX_SEC), cnt = new Uint32Array(MAX_SEC);
  const tot = new Float64Array(MAX_SEC), totN = new Float64Array(MAX_SEC), max = new Float64Array(MAX_SEC);
  const hist = new Uint32Array(26), HIST_STEP = 4; // frame times by 4 ms (the last: 100 ms and over)
  const msgs = new Map<string, { n: number; ms: number; max: number }>();
  let head = 0, filled = 0, frames = 0, t0 = performance.now(), lastFrame = 0, loopStart = 0, heap = 0, spikes: Spike[] = [], since = new Date().toISOString(), on = true;

  function sec(name: string) {
    let i = idx.get(name);
    if (i == null) { if (names.length >= MAX_SEC) return -1; i = names.length; names.push(name); idx.set(name, i); }
    return i;
  }
  // obj[fn] timed as `label` (each call's time added to the frame's)
  function wrap(obj: any, fn: string, label?: string) {
    if (!obj || typeof obj[fn] !== 'function' || obj[fn].__prof) return;
    const f = obj[fn], i = sec(label || fn);
    if (i < 0) return;
    const w = function (this: any) {
      if (!on) return f.apply(this, arguments);
      const a = performance.now();
      try { return f.apply(this, arguments); } finally { acc[i] += performance.now() - a; cnt[i]++; }
    };
    w.__prof = true;
    obj[fn] = w;
  }
  // a network message handled: by its kind (t)
  function wrapMsg(obj: any, fn: string, side: string) {
    if (!obj || typeof obj[fn] !== 'function') return;
    const f = obj[fn], i = sec(side + ': messages');
    obj[fn] = function (this: any, m: any) {
      if (!on) return f.apply(this, arguments);
      const a = performance.now();
      try { return f.apply(this, arguments); } finally {
        const d = performance.now() - a, k = side + ':' + (m && typeof m.t === 'string' ? m.t.slice(0, 16) : '?');
        acc[i] += d; cnt[i]++;
        let q = msgs.get(k);
        if (!q && msgs.size < MSG_TYPES) msgs.set(k, (q = { n: 0, ms: 0, max: 0 }));
        if (q) { q.n++; q.ms += d; if (d > q.max) q.max = d; }
      }
    };
  }

  function frameBegin() { loopStart = performance.now(); BevyView.ms.uploads = 0; }
  // ---- timing from inside the game's own code, for what's not a method that can be wrapped (js/space.ts's steps):
  //   let t = Prof.t(); step(); t = Prof.lap('space: step', t); next(); t = Prof.lap('space: next', t);
  // (off: t() is 0 and lap does nothing but hand back 0). add(label, ms, n): ms and a count straight in.
  const t = () => (on ? performance.now() : 0);
  function lap(label: string, t0: number) { if (!on || !t0) return 0; const now = performance.now(), i = sec(label); if (i >= 0) { acc[i] += now - t0; cnt[i]++; } return now; }
  function add(label: string, ms: number, n = 1) { if (!on) return; const i = sec(label); if (i >= 0) { acc[i] += ms; cnt[i] += n; } }
  function frameEnd() {
    const now = performance.now(), frame = lastFrame ? loopStart - lastFrame : 0, cpu = now - loopStart;
    lastFrame = loopStart;
    if (!on) { acc.fill(0); cnt.fill(0); return; }
    frames++;
    if ((frames & 31) === 0 && performance.memory) heap = performance.memory.usedJSHeapSize / 1048576; // (Chrome only)
    const B = BevyView, o = head * stride;
    const fix = [(loopStart - t0) / 1000, frame, cpu, B.ms.walk, B.ms.frame, B.ms.uploads, B._items.size, heap, Me && Me.rounds ? Me.rounds.length : 0, Views && Views.enemies ? Views.enemies.size : 0];
    for (let k = 0; k < NF; k++) ring[o + k] = fix[k];
    for (let i = 0; i < names.length; i++) {
      ring[o + NF + i * 2] = acc[i]; ring[o + NF + i * 2 + 1] = cnt[i];
      tot[i] += acc[i]; totN[i] += cnt[i]; if (acc[i] > max[i]) max[i] = acc[i];
    }
    if (frame > 0) hist[Math.min(hist.length - 1, Math.floor(frame / HIST_STEP))]++;
    // the worst frames, each with what took the time in it
    if (frame > SPIKE_MS && frames > 3) { // (a level's first frames included: its shaders compiling are a hitch you feel)
      if (spikes.length < SPIKES || frame > spikes[spikes.length - 1].frame) {
        const parts: Spike['parts'] = {};
        for (let i = 0; i < names.length; i++) if (acc[i] > 0.05) parts[names[i]] = { ms: r2(acc[i]), n: cnt[i] };
        spikes.push({ t: r2(fix[0]), frame: r2(frame), cpu: r2(cpu), walk: r2(fix[3]), module: r2(fix[4]), uploads: r2(fix[5]), heap: r2(heap), parts });
        spikes.sort((a, b) => b.frame - a.frame);
        if (spikes.length > SPIKES) spikes.length = SPIKES;
      }
    }
    head = (head + 1) % CAP; if (filled < CAP) filled++;
    acc.fill(0); cnt.fill(0);
  }
  const r2 = (v: number) => Math.round(v * 100) / 100;

  // ---------------------------------------------------------------- a summary, and the file
  function series(k: number) { const out = new Float32Array(filled); for (let j = 0; j < filled; j++) out[j] = ring[((head - filled + j + CAP) % CAP) * stride + k]; return out; }
  function stats(a: Float32Array) {
    if (!a.length) return { avg: 0, p50: 0, p95: 0, p99: 0, max: 0 };
    const s = Float32Array.from(a).sort(), q = (p: number) => r2(s[Math.min(s.length - 1, Math.floor(p * s.length))]);
    let sum = 0; for (const v of a) sum += v;
    return { avg: r2(sum / a.length), p50: q(0.5), p95: q(0.95), p99: q(0.99), max: r2(s[s.length - 1]) };
  }
  function summary() {
    const frame = series(1), cpu = series(2), sections: Record<string, any> = {};
    names.forEach((n, i) => { const s = stats(series(NF + i * 2)), c = series(NF + i * 2 + 1); let calls = 0; for (const v of c) calls += v; sections[n] = Object.assign(s, { callsPerFrame: r2(calls / Math.max(1, filled)), sessionAvg: r2(tot[i] / Math.max(1, frames)), sessionMax: r2(max[i]) }); });
    const order = Object.keys(sections).sort((a, b) => sections[b].avg - sections[a].avg);
    return { frames: filled, seconds: filled ? r2(series(0)[filled - 1] - series(0)[0]) : 0, frame: stats(frame), cpu: stats(cpu), sections: Object.fromEntries(order.map((k) => [k, sections[k]])) };
  }
  function context() {
    const g: any = Game || {}, m = g.map;
    return {
      saved: new Date().toISOString(), recordingSince: since, userAgent: navigator.userAgent, screen: [innerWidth, innerHeight, devicePixelRatio],
      level: g.level, phase: g.phase, hub: !!g.hub, host: !!(Net && Net.isHost), players: g.roster ? Object.keys(g.roster).length : 1,
      map: m ? { theme: m.theme && m.theme.name, W: m.W, H: m.H, floors: m.NF || 1, solids: m.world ? m.world.solids.filter(Boolean).length : 0, lights: (m.lights || []).length, props: m.props ? m.props.size : 0, windows: (m.windows || []).length, doors: (m.doors || []).length } : null,
      enemies: Views && Views.enemies ? Views.enemies.size : 0, scene: G_R && G_R.scene ? countObjects(G_R.scene) : 0,
      renderer: { module: BevyView.webgpu ? 'WebGPU' : 'WebGL2', items: BevyView._items.size, skipped: Object.entries(BevyView.skipped || {}).sort((a, b) => b[1] - a[1]).slice(0, 40) },
      heapMB: performance.memory ? r2(performance.memory.usedJSHeapSize / 1048576) : null,
      settings: g.settings || null,
      serverThread: ServerLink ? { mode: ServerLink.mode, lastSecond: ServerLink.prof } : null, // (where the host's simulation runs, and its ticks' time there)
    };
  }
  function countObjects(o: THREE.Object3D) { let n = 0; o.traverse(() => n++); return n; }
  function report() {
    const cols = FIX.concat(names.flatMap((n) => [n + ' ms', n + ' calls']));
    const rows: number[][] = [];
    for (let j = 0; j < filled; j++) { const o = ((head - filled + j + CAP) % CAP) * stride, row: number[] = []; for (let k = 0; k < NF + names.length * 2; k++) row.push(r2(ring[o + k])); rows.push(row); }
    const histo: Record<string, number> = {}; hist.forEach((n, i) => { if (n) histo[i === hist.length - 1 ? `${i * HIST_STEP}+ ms` : `${i * HIST_STEP}-${(i + 1) * HIST_STEP} ms`] = n; });
    const net = Object.fromEntries([...msgs].sort((a, b) => b[1].ms - a[1].ms).map(([k, q]) => [k, { n: q.n, ms: r2(q.ms), avg: r2(q.ms / q.n), max: r2(q.max) }]));
    return { about: 'Breach Protocol performance profile: summary (the last frames in the ring), the worst frames this level, the frame-time histogram and network handling since recording began, then every frame in the ring (columns, rows).', context: context(), summary: summary(), spikes, histogram: histo, network: net, columns: cols, frames: rows };
  }
  function save() {
    const blob = new Blob([JSON.stringify(report())], { type: 'application/json' }), a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = `breach-profile-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  // a line for the pause menu: what the last stretch looked like
  function line() {
    if (!filled) return 'Profiler: nothing recorded yet';
    const sm = summary(), f = sm.frame, s = sm.sections, top = Object.keys(s).filter((k) => !/: messages$/.test(k)).slice(0, 3).map((k) => `${k} ${s[k].avg} ms`).join(' · ');
    return `Last ${Math.round(sm.seconds)} s: ${f.avg} ms a frame (95%: ${f.p95}, worst ${f.max}) · ${top}`;
  }
  // a new level: the worst frames start over (they'd be another level's), and the totals with them
  function reset() { spikes = []; tot.fill(0); totN.fill(0); max.fill(0); hist.fill(0); msgs.clear(); frames = 0; since = new Date().toISOString(); }

  // ---------------------------------------------------------------- what's timed
  function install() {
    const Gm = Game;
    const loop = Gm.loop;
    Gm.loop = function () { frameBegin(); try { return loop.apply(this, arguments as any); } finally { frameEnd(); } };
    wrap(ServerHost, 'tick', 'host: server tick'); // (on the page only when the simulation runs there: ?serverthread=0, js/serverlink.ts)
    wrap(Gm, 'updateDoors', 'doors');
    wrap(Me, 'update', 'Me.update'); wrap(Me, 'move', 'Me.move'); wrap(Me, 'weaponUpdate', 'Me.weapon'); wrap(Me, 'interact', 'Me.interact');
    wrap(Me, 'updateCamera', 'Me.camera'); wrap(Me, 'stepRounds', 'Me.rounds'); wrap(Me, 'sendState', 'Me.sendState'); wrap(Me, 'spectate', 'Me.spectate'); wrap(Me, 'flushHits', 'Me.flushHits');
    wrap(Views, 'update', 'Views.update');
    wrap(Hangar, 'update', 'Hangar.update');
    wrap(InvUI, 'update', 'InvUI.update'); wrap(InvUI, 'tick', 'InvUI.tick');
    wrap(GunAudio, 'updateListener', 'audio listener');
    wrap(G_R, 'update', 'R.update (effects)'); wrap(G_R, 'render', 'R.render');
    wrap(HUD, 'update', 'HUD.update');
    wrap(LightGrid, 'flush', 'LightGrid.flush');
    wrap(Casings, 'update', 'Casings.update');
    // the host's AI and the world (inside the server tick, and inside other things: their own lines; the AI's only when it runs on the page)
    wrap(Server, 'update', 'host: update'); wrap(Server, 'think', 'host: enemy AI'); wrap(Server, 'footsteps', 'host: footsteps'); wrap(Server, 'snapshot', 'host: snapshot');
    wrap(Level, 'flow', 'pathfinding (flow)'); wrap(Level, 'los', 'line of sight');
    wrap(World, 'raycast', 'World.raycast'); wrap(World, 'resolve', 'World.resolve'); wrap(World, 'query', 'World.query');
    wrapMsg(Gm, 'onMsg', 'client'); wrapMsg(Server, 'handle', 'host');
  }

  return { install, save, report, summary, line, reset, wrap, sec, t, lap, add, get on() { return on; }, set on(v) { on = !!v; } };
})();

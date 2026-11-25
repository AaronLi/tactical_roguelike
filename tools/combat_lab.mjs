// The combat lab (docs/combat-lab.md, js/combatlab.ts) in node, as tools/defend_sim.mjs runs the simulation: a scenario fought over and
// over in a liner's promenade court with no browser and nobody playing, each fight in a simulation of its own (nothing carried from
// one to the next: the glass whole again, a fresh roll of the dice), and a table of how each side did. Faction against faction only
// (a fight against you needs your screen to fly their rounds at you: ?lab in the browser).
//   node tools/combat_lab.mjs [scenario] [--runs 10] [--seed 9] [--level 3] [--set a=6,ta=rusher,rb=push] [--out dir] [--quiet]
//   node tools/combat_lab.mjs --list
// --out writes each fight's recording (lab-<scenario>-<n>.json: open it in lab.html) and the table (summary.json). Run tsc first.
import { runScripts } from './vm_game.mjs'; // (first: it starts node again with what the ES modules need)
import fs from 'node:fs'; import vm from 'node:vm'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
import * as THREE_NS from 'three';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), DIST = path.join(ROOT, 'dist/js/');
const argv = process.argv.slice(2), arg = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);
const DT = 1 / 30;
function mulberry(a) { return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

async function load(rndSeed) {
  const ctx2d = new Proxy({}, { get: (t, k) => (k in t ? t[k] : () => ({ addColorStop() {} })), set: (t, k, v) => { t[k] = v; return true; } });
  const document = { createElement: () => ({ width: 1, height: 1, getContext: () => ctx2d, style: {} }), body: { prepend() {}, append() {}, appendChild() {} }, addEventListener() {} };
  const M = Object.create(Math); M.random = mulberry(rndSeed);
  const timers = []; let now = 0, tid = 1;
  const setTimeout = (fn, ms = 0) => { const id = tid++; timers.push({ id, at: now + ms / 1000, fn }); return id; };
  const clearTimeout = (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); };
  const clock = { now: () => now * 1000 };
  const ctx = { console, Math: M, JSON, Set, Map, WeakMap, WeakSet, Object, Array, Number, String, Boolean, Uint8Array, Uint8ClampedArray, Int8Array, Int16Array, Int32Array, Uint16Array, Uint32Array, Float32Array, Float64Array, ArrayBuffer, DataView, Infinity, NaN, isFinite, parseInt, parseFloat, Error, TypeError, RangeError, Symbol, Date, Proxy, Reflect, Promise, BigInt,
    performance: clock, THREE: { ...THREE_NS }, document, location: { search: '' }, URLSearchParams, addEventListener() {}, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, structuredClone, queueMicrotask, TextEncoder, TextDecoder, atob, btoa };
  ctx.window = ctx; ctx.self = ctx; ctx.globalThis = ctx; ctx.G = {};
  vm.createContext(ctx);
  await runScripts(ctx, DIST, ['serverhost'], { what: 'tools/combat_lab.mjs does' });
  const advance = (dt) => { now += dt; for (;;) { timers.sort((a, b) => a.at - b.at || a.id - b.id); const t = timers[0]; if (!t || t.at > now) break; timers.shift(); t.fn(); } };
  return { G: ctx.G, advance };
}

// one fight: the ship built, docked, the scenario put in, stepped till it's over (and the few seconds after it the recording keeps)
async function fight(sc, o, k, seed, level) {
  const { G, advance } = await load(1000 + k * 7919), S = G.Server, ME = 'p1';
  let ended = null, on = null;
  S.net.broadcast = (m) => { if (m && m.t === 'labEnd') ended = m; };
  S.net.sendTo = (_, m) => { if (m && m.t === 'labOn') on = m; };
  S.net.myId = ME; S.reset(); S.flyHere = true; // (no screen here: NPCs' rounds at each other are flown in the simulation, js/server.ts flyRound)
  S.handle({ t: 'hello', name: 'Lab', prefs: [], look: {} }, ME);
  S.handle({ t: 'startRun', dbg: {} }, ME);
  for (let i = 0; i < 200 && S.phase !== 'shop'; i++) { S.update(0.05); advance(0.05); }
  S.handle({ t: 'dbgMs', ms: { kind: 'board', size: 'large', obj: 'artifact', diff: level, seed, th: G.SpaceData.TH0 + 3 } }, ME);
  for (let i = 0; i < 400 && S.phase !== 'level'; i++) { S.update(0.05); advance(0.05); }
  for (let i = 0; i < 120 && S.phase !== 'level'; i++) advance(0.05);
  if (S.phase !== 'level') throw new Error('no level');
  S.handle({ t: 'lab', sc, o }, ME);
  if (!on || on.err) throw new Error('lab: ' + (on ? on.err : 'no answer'));
  const t0 = performance.now(); let steps = 0;
  while (G.CombatLab.run && steps < 400 / DT) { S.update(DT); advance(DT); steps++; } // (the player's never put in: nobody's after them)
  const rec = G.CombatLab.dump(S, 'last');
  return { on, ended, rec, ms: performance.now() - t0, steps };
}

if (argv.includes('--list')) {
  const { G } = await load(1);
  for (const [k, v] of Object.entries(G.CombatLab.SCENARIOS)) console.log(`${k.padEnd(10)} ${v.pv != null && v.pv >= 0 ? '(you)  ' : '       '}${v.desc}`);
  process.exit(0);
}
const sc = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'skirmish', N = +arg('--runs', 10), seed = +arg('--seed', 9), level = +arg('--level', 3), out = arg('--out', null), quiet = argv.includes('--quiet');
const o = Object.fromEntries((arg('--set', '') || '').split(',').filter(Boolean).map((kv) => { const [a, b] = kv.split('='); return [a, b === undefined ? 1 : b]; }));
if (out) fs.mkdirSync(out, { recursive: true });
const rows = [], pct = (v) => (v == null ? '  -  ' : (Math.round(v * 100) + '%').padStart(5));
for (let k = 0; k < N; k++) {
  const r = await fight(sc, o, k, seed, level), S = r.rec.runs[0].sum;
  rows.push(S);
  if (out) fs.writeFileSync(path.join(out, `lab-${sc}-${k}.json`), JSON.stringify(r.rec));
  if (!quiet) console.log(`#${String(k).padStart(2)}  ${(S.winner == null ? 'no one' : S.sides[S.winner].name).padEnd(9)} ${S.why.padEnd(9)} ${String(S.t).padStart(6)}s  ` + S.sides.map((s) => `${s.name} ${s.left}/${s.n} up, ${s.shots} shots ${pct(s.acc)} hit, ${s.kills} kills, react ${s.react ?? '-'}s, cover ${pct(s.coverK)}`).join('  |  ') + `   (${(r.ms / 1000).toFixed(1)}s)`);
}
// the table: each side's wins, and its means over the fights
const names = rows[0].sides.map((s) => s.name), mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
console.log(`\n${sc}: ${N} fights, seed ${seed}, level ${level}${Object.keys(o).length ? ', ' + JSON.stringify(o) : ''}`);
console.log('side        wins  left   shots  acc    dmg   outs  react  cover  pinned mvfire closed nearest');
const tbl = names.map((nm, i) => {
  const ss = rows.map((r) => r.sides[i]), w = rows.filter((r) => r.winner === i).length;
  const t = { name: nm, wins: w, left: mean(ss.map((s) => s.left / Math.max(1, s.n))), shots: mean(ss.map((s) => s.shots)), acc: mean(ss.filter((s) => s.acc != null).map((s) => s.acc)), dmg: mean(ss.map((s) => s.dmg)), kills: mean(ss.map((s) => s.kills)), react: mean(ss.filter((s) => s.react != null).map((s) => s.react)), cover: mean(ss.map((s) => s.coverK)), pin: mean(ss.map((s) => s.pinK || 0)), mv: mean(ss.filter((s) => s.mvK != null).map((s) => s.mvK)), closed: mean(ss.filter((s) => s.closed != null).map((s) => s.closed)), nearest: mean(ss.filter((s) => s.nearest != null).map((s) => s.nearest)) };
  console.log(`${nm.padEnd(11)} ${String(w).padStart(4)}  ${pct(t.left)}  ${t.shots.toFixed(0).padStart(5)}  ${pct(t.acc)}  ${t.dmg.toFixed(0).padStart(5)}  ${t.kills.toFixed(1).padStart(4)}  ${t.react == null ? '  -  ' : (t.react.toFixed(2) + 's').padStart(5)}  ${pct(t.cover)}  ${pct(t.pin)}  ${pct(t.mv)}  ${t.closed == null ? '   -' : t.closed.toFixed(1).padStart(5)}m ${t.nearest == null ? '   -' : t.nearest.toFixed(1).padStart(5)}m`);
  const sk = {}; for (const s of ss) for (const [k, n] of Object.entries(s.sk || {})) sk[k] = (sk[k] || 0) + n;
  t.sk = Object.fromEntries(Object.entries(sk).map(([k, n]) => [k, +(n / ss.length).toFixed(1)]));
  if (Object.keys(t.sk).length) console.log(`${''.padEnd(11)} skills a fight: ${Object.entries(t.sk).map(([k, n]) => `${k} ${n}`).join(', ')}`);
  return t;
});
const draws = rows.filter((r) => r.winner == null).length, dur = mean(rows.map((r) => r.t));
console.log(`draws ${draws}, mean length ${dur.toFixed(1)}s`);
if (out) fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify({ sc, N, seed, level, o, sides: tbl, draws, dur, fights: rows }, null, 1));

'use strict';
// Loads the game's own scripts into Node, the way index.html does in the browser: one shared scope with THREE
// and G. Only the files the body needs (data, weapon builds and models, the body physics, the rig, the learned
// controller); nothing here renders, so meshes are built but never drawn.
//   load()          the game's scripts into Node's own global scope (the gym's workers)
//   context(o)      a separate, sandboxed copy (o.src: { 'js/rig.js': source } to swap a file, o.seed: a seeded
//                   Math.random), so two versions can run side by side (test/parity.js)
const fs = require('fs'), path = require('path'), vm = require('vm');
const ROOT = path.resolve(__dirname, '..', '..');
const FILES = ['js/util.js', 'js/data.js', 'js/parts.js', 'js/gear.js', 'js/gunmodels.js', 'js/body.js', 'js/rig.js', 'js/bodypolicy.js', 'js/mjbody.js', 'js/mjsuspect.js', 'js/mjpolicy.js'];
const THREE = require('three');

// what the scripts expect of a browser: an address bar (the rig reads ?hitboxes) and canvases (gun models only
// make them for viewmodel reticles)
function shim(g) {
  g.window = g;
  g.THREE = THREE;
  if (!g.atob) g.atob = globalThis.atob;
  if (!g.location) g.location = { search: '' };
  if (!g.document) g.document = { createElement: () => ({ getContext: () => null, width: 0, height: 0 }) };
}
const read = (f, src) => (src && src[f] != null ? src[f] : fs.existsSync(path.join(ROOT, f)) ? fs.readFileSync(path.join(ROOT, f), 'utf8') : null);

let loaded = false;
function load(o = {}) {
  if (loaded) return global.G;
  shim(global);
  for (const f of o.files || FILES) { const s = read(f, o.src); if (s != null) vm.runInThisContext(s, { filename: path.join(ROOT, f) }); }
  loaded = true;
  return global.G;
}
// mulberry32, as G.U.rng
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function context(o = {}) {
  const sb = { console, setTimeout, clearTimeout };
  vm.createContext(sb);
  shim(sb);
  if (o.seed != null) { const r = rng(o.seed); vm.runInContext('Math', sb).random = r; sb.reseed = (s) => { const q = rng(s); vm.runInContext('Math', sb).random = q; }; }
  for (const f of o.files || FILES) { const s = read(f, o.src); if (s != null) vm.runInContext(s, sb, { filename: path.join(ROOT, f) }); }
  return sb;
}
// the MuJoCo module (the same WebAssembly build the browser runs), loaded into G.MjSuspect
async function loadMujoco() {
  load();
  const { default: loader } = await import('@mujoco/mujoco');
  return G.MjSuspect.load(loader);
}
module.exports = { load, loadMujoco, context, rng, ROOT, FILES };

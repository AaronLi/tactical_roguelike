'use strict';
// Loads the game's own modules into Node: the compiled ones (dist/js, `npx tsc -p .` at the root), required as they are
// (node's require of an ES module), into one shared G on the global scope, with THREE, as the page's console has them
// (js/debugglobals.ts). Only the files the body needs (data, weapon builds, the body physics, the rig, the learned
// controllers) and what they import; nothing here renders, so the rig's bodies are built but never drawn (its skeleton is
// js/humandata.ts's, as in the game; the baked meshes it would skin on it aren't loaded).
//   load()          the game's modules, once (the gym's workers, the tests): returns G
//   context(o)      the same G with a seeded Math.random (o.seed) and reseed(s), for a test that wants its runs repeatable
//   guns()          (async) every platform's gun index (assets/models/parts/<id>/index.json): a gun's grip, forend and muzzle
//                   are the game's from then on (before, a stand-in's). The meshes aren't loaded (a gun has its info, no model).
//   loadMujoco()    the MuJoCo module (the same WebAssembly build the browser runs), into G.MjSuspect; guns() as well
// The level a body meets is ReplayEnv.Game.map (js/body.ts Body.world.map): the gym's rooms are put there (room()).
const path = require('path'), fs = require('fs');
const ROOT = path.resolve(__dirname, '..', '..');
const DIST = path.join(ROOT, 'dist', 'js');
const MODULES = ['util', 'data', 'parts', 'gear', 'glb', 'world', 'replayenv', 'body', 'rig', 'bodypolicy', 'mjbody', 'mjsuspect', 'mjpolicy'];

// what the modules expect of a browser at load (the rig's imports reach the page's: its listeners, storage, media queries)
function shim(g) {
  const noop = () => {}, el = () => ({ getContext: () => null, width: 0, height: 0, style: {}, classList: { add: noop, remove: noop, toggle: noop, contains: () => false }, addEventListener: noop, removeEventListener: noop, appendChild: noop, setAttribute: noop });
  g.window = g; g.self = g;
  if (!g.location) g.location = { search: '', hash: '', href: 'http://localhost/', origin: 'http://localhost', pathname: '/' };
  if (!g.document) g.document = { createElement: el, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener: noop, removeEventListener: noop, body: el(), documentElement: el() };
  if (!g.addEventListener) { g.addEventListener = noop; g.removeEventListener = noop; }
  Object.defineProperty(g, 'localStorage', { value: { getItem: () => null, setItem: noop, removeItem: noop }, configurable: true, writable: true }); // (node's own wants a file)
  // the model bundle (js/modelbundles.ts): its files read from assets/ as they are (the gun indexes are all the gym reads)
  if (!g.RTBundles) {
    const file = (p) => path.join(ROOT, String(p).replace(/\?.*$/, ''));
    const getFile = (p) => fs.promises.readFile(file(p)).then((b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
    g.RTBundles = { Bundles: { bundleOf: () => null, getFile, getJson: (p) => fs.promises.readFile(file(p), 'utf8').then(JSON.parse, () => null) }, AudioBundle: undefined };
  }
  if (!g.matchMedia) g.matchMedia = () => ({ matches: false, addEventListener: noop, addListener: noop });
  if (!g.requestAnimationFrame) g.requestAnimationFrame = noop;
  if (g.innerWidth == null) { g.innerWidth = 1280; g.innerHeight = 720; g.devicePixelRatio = 1; }
}
// quiet: node's note that dist/js has no package type (it parses them as modules), and the page's notes about what it can't load here
function quiet() {
  const ls = process.listeners('warning'); process.removeAllListeners('warning');
  process.on('warning', (w) => { if (w.code === 'MODULE_TYPELESS_PACKAGE_JSON' || w.code === 'THREE_CJS_DEPRECATED') return; for (const l of ls) l(w); });
  for (const k of ['log', 'warn']) { const f = console[k]; console[k] = (...a) => { const s = typeof a[0] === 'string' ? a[0] : ''; if (s.startsWith('net: no compression') || s.startsWith('[humans]') || s.startsWith('[gun models]')) return; f.apply(console, a); }; }
}

let G = null;
function load() {
  if (G) return G;
  if (!fs.existsSync(path.join(DIST, 'rig.js'))) throw new Error(`gym/js/load.js: ${path.join(DIST, 'rig.js')} missing: build the game first (npx tsc -p . at ${ROOT})`);
  quiet(); shim(global);
  global.THREE = { ...require(path.join(ROOT, 'node_modules', 'three', 'build', 'three.module.js')) }; // (a copy: the game's util adds to it)
  G = {};
  for (const n of MODULES) Object.assign(G, require(path.join(DIST, n + '.js')));
  global.G = G;
  return G;
}
// mulberry32, as G.U.rng
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function context(o = {}) {
  load();
  const reseed = (s) => { Math.random = rng(s); };
  if (o.seed != null) reseed(o.seed);
  return { G, THREE: global.THREE, reseed };
}
// A room for the body to meet (js/world.ts solids): the floor, and boxes { cx, cz, hx, hz, y0, h } standing on it; null: the
// open floor (js/body.ts: y = 0 with no level). Put where the body looks for its level until the next room() call.
const MAX_ROOMS = 64, rooms = new Map();
function room(boxes) {
  load();
  if (!boxes || !boxes.length) { G.ReplayEnv.Game = null; return null; }
  let map = rooms.get(boxes);
  if (!map) {
    const W = G.World, w = W.create();
    W.add(w, W.box(-200, -0.5, -200, 200, 0, 200, { kind: 'floor' }));
    for (const b of boxes) W.add(w, W.box(b.cx - b.hx, b.y0 || 0, b.cz - b.hz, b.cx + b.hx, b.h, b.cz + b.hz, { kind: 'prop' }));
    map = { world: w, W: 1, H: 1 };
    if (rooms.size >= MAX_ROOMS) rooms.delete(rooms.keys().next().value);
    rooms.set(boxes, map);
  }
  G.ReplayEnv.Game = { map };
  return map;
}
let gunsP = null;
function guns() {
  load();
  return gunsP || (gunsP = (async () => {
    const dir = path.join(ROOT, 'assets', 'models', 'parts');
    const ids = fs.existsSync(dir) ? fs.readdirSync(dir).filter((id) => G.WEAPONS[id] && fs.existsSync(path.join(dir, id, 'index.json'))) : [];
    if (!ids.length) console.warn(`gym/js/load.js: no gun indexes under ${dir} (copy the game's assets/models): guns are stand-ins`);
    await Promise.all(ids.map((id) => G.Models.loadIndex(id)));
    return ids.length;
  })());
}
async function loadMujoco() {
  load(); await guns();
  const { default: loader } = await import('@mujoco/mujoco');
  return G.MjSuspect.load(loader);
}
module.exports = { load, guns, loadMujoco, context, room, rng, ROOT, DIST, MODULES };

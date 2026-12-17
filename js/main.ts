// The page's entry file (index.html loads this one module, after js/modelbundles.js, which stays a classic script so the model download
// starts before anything else is fetched, and PeerJS from the CDN): everything the page's script tags used to load, in the tags' order. A file
// runs when it is first imported, depth first, so one that imports another later in this list has it run first; what must hold is that a file
// that reads another while it loads comes after it, and tools/deps.mjs checks that against the real order (npm run deps:check), reading this
// file for the page's roots. Files nothing imports (residents and gunshot-synth register themselves and export nothing) are why they are all named.
// js/threeboot.ts first: three.js (its module build) on the global THREE, which the files read as they load.
// js/precompile.ts before it: the renderer's shader programs set compiling in the background from the start (it reads nothing else)
import './precompile.js';
import './threeboot.js';
import './util.js';
import './medical.js';
import './materials.js';
import './zip.js';
import './data.js';
import './spacedata.js';
import './shipgen.js';
import './callsigns.js';
import './arsenal.js';
import './loadout.js';
import './parts.js';
import './gear.js';
import './sim.js';
import './world.js';
import './ballistics.js';
import './audio.js';
import './leveldesc.js';
import './level.js';
import './furnspec.js';
import './furniture.js';
import './homes.js';
import './residents.js';
import './furnmesh.js';
import './gunshot-synth.js';
import './gunaudio.js';
import './footsteps.js';
import './acoustics.js';
import './ambience.js';
import './handling.js';
import './lightgrid.js';
import './levelview.js';
import './wind.js';
import './render.js';
import './scars.js';
import './damage.js';
import './glare.js';
import './shotlog.js';
import './stickers.js';
import './bolts.js';
import './gunmaterials.js';
import './gunmodels.js';
import './glb.js';
import './gunrig.js';
import './viewmodel.js';
import './vmanim.js';
import './prep.js';
import './humandata.js';
import './humans.js';
import './headgear.js';
import './rig.js';
import './net.js';
import './recorder.js';
import './server.js';
import './spaceserver.js';
import './serverhost.js';
import './serverlink.js';
import './player.js';
import './views.js';
import './casings.js';
import './icons.js';
import './hud.js';
import './shop.js';
import './shopui.js';
import './invui.js';
import './gunsmith.js';
import './zeroing.js';
import './route.js';
import './loot.js';
import './course.js';
import './range.js';
import './highlights.js';
import './menushow.js';
import './hangar.js';
import './landing.js';
import './shipmodel.js';
import './spaceui.js';
import './space.js';
import './cloudconfig.js';
import './career.js';
import './cloud.js';
import './gamepad.js';
import './touch.js';
import './game.js';
import { Prof } from './profiler.js';
import './demo.js';
import './debugstart.js';
import './debugglobals.js';
import { AcWasm } from './acousticswasm.js';
import { AoWasm } from './gunaowasm.js';
// the profiler wraps the game's main pieces of work once they all exist (it did it as it loaded, as the last file but two)
Prof.install();
// the acoustic ray tracer's WebAssembly module (js/acousticswasm.ts, docs/wasm.md): fetched without anything waiting for it; the JavaScript tracer works till it's there
AcWasm.start();
// a gun's ambient occlusion's (js/gunaowasm.ts, docs/wasm.md): the same, the JavaScript in js/gunao.ts till it's there
AoWasm.start();

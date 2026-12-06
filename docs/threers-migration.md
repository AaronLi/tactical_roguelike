# Migrating the renderer from three.js to threers: a plan

**Outcome (2026-12-06): not pursued.** The Bevy route (drawing through Bevy's renderer in wasm) replaces it, if that works. The trial code (`?gfx=threers`, js/gfxboot.ts) was dropped; the findings below stay as the record. The seams phase 1 called for were built anyway (js/gfx.ts, js/framesteps.ts, js/matkind.ts) and serve the Bevy route as well.

[threers](https://github.com/eugenehp/threers) is a Rust/wgpu renderer compiled to wasm, with a JavaScript shim that copies the
`THREE.*` API. It draws through WebGPU, or WebGL2 behind a build flag. This plan says what moving the game onto it would take,
in phases. Each phase ends at a gate where the work either continues or stops for good.

## Where we start

- **One entry point.** three.js comes in once, from js/threeboot.ts: `import * as THREE_NS from '…three@0.186.1/+esm'`, put on
  `globalThis.THREE`. Every other module uses that global (69 files use `THREE.`). Swapping the global is the natural seam.
- **What we use, counted from the source:**

  | Area | Uses |
  |---|---|
  | Math | Vector3 1001, Quaternion 93, Matrix4 38 |
  | Scene graph | Object3D 334, Mesh 172, Group 98 |
  | Geometry | BufferGeometry 109, BufferAttribute 100 |
  | Shaders | ShaderMaterial 31 (8 files), `onBeforeCompile` 14 (6 files), ShaderChunk 3 |
  | Render targets | WebGLRenderTarget 34, DepthTexture with depth-stencil 2, stencil ops |
  | Batching | InstancedMesh 11, BatchedMesh 9 |
  | Skinning | SkinnedMesh 5, Skeleton 4, Bone 4 (our own animation code, js/rig.ts; no AnimationMixer) |
  | Other | CanvasTexture 38, PMREMGenerator, CubeCamera, CustomToneMapping |
  | Loaders | GLTFLoader with the meshopt decoder (js/glb.ts, fed from the RTB2 bundles) |

- **Hand-written GLSL.** About 240 lines carry it, mostly in js/render.ts (the light grid injected into the standard
  materials), lightgrid.ts, viewmodel.ts, gpuao.ts, furnmesh.ts and glb.ts.
- **Calls straight into WebGL.** js/profiler.ts uses GPU timer queries, js/gpuao.ts calls `getContext().finish()`, and the
  profiler reads `renderer.info`.
- **The host simulation.** It runs on a worker (js/serverworker.ts) and uses THREE math: server, spaceserver, spacesim,
  svbattle, radar, sim, level. The sim goldens depend on that math producing the same numbers.
- **Node tools.** 35 tools in tools/ use three under Node: the bakers, the sims, the golden checks.

## What threers offers, from its repo (version 0.1.3, 2026-12-02)

| Need | threers | Source |
|---|---|---|
| Custom shaders | **WGSL only.** `ShaderMaterial` exists; no GLSL input found | README, docs/materials.md |
| `onBeforeCompile` | **None found** | |
| Math classes | Plain JS, three.js **r165**'s own code, no wasm call per use | shim header |
| Render targets | WebRenderTarget, a cube target, `readRenderTargetPixels`; MRT and depth-stencil unknown | docs/webgl.md, shim |
| InstancedMesh | Unclear: the shim reads `isInstancedMesh` | |
| BatchedMesh | **None found** | |
| Skinning | SkinnedMesh in the Rust core, AnimationMixer in JS | docs/animation.md |
| Raycaster, Box3, Frustum, DataTexture, CubeTexture, PMREM | Yes | |
| Workers and OffscreenCanvas | Yes | Cargo.toml |
| glTF | Its own loader, in Rust; meshopt support unknown | README |
| Size (theirs) | mini + WebGL2: 0.785 MiB brotli; full: about 1.6 MB brotli (an older figure) | Cargo.toml, docs/deploying.md |
| Maturity | 0.1.x, one author, 42 stars, wgpu patched locally and unpublished | |

Gaps that block us: **no GLSL and no `onBeforeCompile`** (our lighting is built on them), **no BatchedMesh**, and unknowns on
render-target formats, meshopt and how much each scene-graph change costs.

## Phases

### 0. Spike (2–3 days): measure, don't port

1. Add `?gfx=threers` to js/threeboot.ts so the global comes from `@threers/threers` after `await initThreers()`.
   Without the flag, nothing changes.
2. Run the simplest page first, a model viewer or ?gun. Then a level with every custom shader turned off: a debug switch that
   puts a plain MeshStandardMaterial in place of each ShaderMaterial and skips the `onBeforeCompile` patches.
3. Write down:
   - what throws;
   - which API differences between r165 and r186 we hit;
   - the frame time on a busy level against three.js;
   - the cost of updating about 300 moving objects a frame, since each change to a transform may have to cross into wasm;
   - whether the glTF route takes our meshopt-compressed parts;
   - the download size.

**Gate.** Stop if any of these is true:
- frame time is worse than three.js with the shaders off;
- per-object updates cross into wasm at a measurable cost;
- glTF with meshopt doesn't load and can't be fed through our own decoder.

Every later phase costs weeks, so it only makes sense to start them on a clear win.

### 1. Separate the renderer (about 1 week; worth doing either way)

- Put a small `Gfx` module between the game and the renderer: timer queries, finishing a frame, frame stats, making render
  targets, reading pixels back. profiler.ts and gpuao.ts call it instead of WebGL.
- Move the host simulation's math off the global: an import of three's math only, or our own module. The worker then never
  loads a renderer, and the sim goldens stay byte-identical whatever draws the screen. Re-run the goldens: they must match.
- The Node tools stay on three's npm package. Bakers and sims don't draw, and the bakers' output (glTF) doesn't depend on the
  renderer.

This phase also helps the Bevy rewrite: the same seam is where a Bevy-drawn screen would plug in.

### 2. Shaders (3–6 weeks: the bulk of the work)

1. List every ShaderMaterial and `onBeforeCompile` patch: what it does, its uniforms, its attributes.
2. Choose, per shader:
   - **(a)** port it to a WGSL ShaderMaterial;
   - **(b)** replace it with a stock threers material feature;
   - **(c)** for the `onBeforeCompile` patches to the standard material (the light grid, wind, viewmodel lighting): either
     get a material hook added upstream, or rewrite those materials as whole WGSL materials, which means owning PBR shading
     ourselves.

   The light grid is the key item. It touches nearly every surface in a level, so do it first. If it can't be done well, stop.
3. Keep both versions while porting, GLSL for three.js and WGSL for threers, so the flag still works. Compare screenshots
   shader by shader (tools/space_shot.mjs, a fixed camera, a pixel difference against three.js).

**Gate:** the light grid on threers looks the same as on three.js and costs no more per frame.

### 3. Render targets and GPU passes (1–2 weeks)

- Port GPU AO (gpuao.ts), the optical tracker's picture and the F8 view (space.ts: render to a target, read it back), the
  hangar TVs and highlights, CubeCamera and PMREM, and the stencil uses.
- Settle the formats: half-float, depth-stencil with a 24-bit depth, float.
- Wherever we read pixels back to the CPU, change it to a non-blocking readback. WebGPU is asynchronous, and their notes say
  a blocking `readRenderTargetPixels` used to hang the page.

### 4. Instancing, batching, skinning (1–2 weeks)

- BatchedMesh (9 sites): change to InstancedMesh per part, or to merged geometry. Check how many draw calls a level makes.
- Skinning: rig.ts poses the bones itself. Check that setting bone matrices from JS each frame is cheap with about 20 rigs on
  screen.
- CanvasTexture (38 uses: labels, screens, icons): check that updating one doesn't upload the whole texture each frame.

### 5. Colour and look (about 1 week)

threers does its colour conversion in the shader, because Chrome's WebGPU canvas is BGRA. Our CustomToneMapping, sRGB
handling and fog need matching against three.js across every level theme and the space scenes.

### 6. Rollout

1. Both renderers behind the flag. Let players opt in from the settings menu.
2. Make threers the default only once it has matched three.js for a release and runs faster or looks better. Keep three.js as
   the fallback for browsers without WebGPU, unless threers' WebGL2 build passes the same checks.
3. Remove three.js from the client last. The Node tools keep it.

## Size, risk, recommendation

- **Effort:** about 8–14 weeks after the spike, mostly the shader port.
- **Main risks:**
  - It's a 0.1.x library from one author that would carry every frame we draw.
  - It builds against a patched wgpu that isn't published.
  - Our lighting depends on a hook it lacks.
  - Its math is r165's, so there will be small API drifts.
- **Possible gains:** WebGPU, and some features three.js lacks. Nothing that blocks us today needs either.

**Recommendation: do phase 0, then phase 1, and decide there.** Phase 1 pays off whatever happens, including for the Bevy
rewrite. Start phases 2 onward only if the spike shows a real gain in performance or looks, and the light grid can be ported.

## Phase 0 findings (2026-12-06)

**Getting threers at all.**
- The npm package (`@threers/threers` 0.0.12, 2026-11-10) ships without its wasm (`pkg/` is missing), so it can't load.
- The repo's current version, 0.1.3, isn't on npm, and its GitHub releases have no files attached.
- It was built from source (`VARIANT=full WASM_OPT=0 web/build.sh`, Rust 1.100, about 5 minutes). The wasm is 8.1 MB raw
  and 2.2 MB brotli, before `wasm-opt`. The JS shim is 0.8 MB.

**How it was wired in** (removed since).
- `?gfx=threers` on the dev server: serve.js gives the page js/gfxboot.ts as its entry. That module waits for the wasm,
  puts the shim on `THREE`, then loads the game and fires `load` again for the listeners that missed it.
- Without the flag nothing changes.
- The build is copied into scratch/threers/ (not in the repo).
- tools/space_shot.mjs takes `--webgpu`.

**How far the game gets.** It boots under threers, shows the menu, starts a run and builds part of a level. It stops at the
light probes. Each of the following needed a stand-in in js/gfxboot.ts first, and each is a gap:

| Gap | Where it bites |
|---|---|
| A renderer can only be made asynchronously (`await WebGLRenderer.create`); `new` throws | render.ts init, game.ts's appearance preview, gun icons (only the first renderer is real in the trial) |
| No `ShaderChunk` | util.ts's light falloff, render.ts's tone curve (both silently skipped) |
| `onBeforeCompile` gets placeholder text instead of shader code, and errors are swallowed | every GLSL patch does nothing: the light grid, wind, viewmodel lighting |
| The renderer has no `info`, `compile`, `capabilities`, `initTexture`, `getContext`, `state` or `getCurrentViewport` | profiler, GPU AO, reversed depth, shader warm-up |
| Buffer attributes have no `setX…setXYZW`, `setUsage`, `getComponent` or update ranges | smoke, decals, anything that writes vertices |
| Materials have no `defines`, `clone`, `copy`, stencil or blend fields, or event methods | levelview.ts, every `.clone()` of a material |
| Textures have no `dispose` or `clone` | clearing a level |
| `PMREMGenerator.fromCubemap` takes only its own cube texture, not a cube render target's | light probes (where it stops) |
| BatchedMesh has r165's API: no `addInstance`, `deleteInstance`, `setGeometryAt` or `optimize` | the 9 BatchedMesh sites |
| Its glTF loader rejects our quantized positions ("positions are not normalised int16") | the baked hangar, probably the baked guns |

Math (Vector3, Quaternion, Euler, Color, Raycaster) and the Object3D tree match three almost exactly. Everything that touches
the GPU is a much thinner layer than three's.

**What this means.** "Existing three.js code runs with an import change" holds for small scenes built from stock parts, not
for this game. Reaching a first frame needs real ports, not stand-ins: the probes (or turning them off), material `clone`,
texture lifetimes, the attribute API, glTF quantization. Making it *look* right still needs all of phase 2 (WGSL for every
shader).

**Not done yet:** frame-time and per-object-update measurements, held until the GPU is free.

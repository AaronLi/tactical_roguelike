# The game drawn by Bevy

The game stays in TypeScript, and three.js stays its picture of the world: the scene graph, geometry and materials as data. Only
the drawing moves. Bevy's renderer, compiled to WebAssembly (`wasm/bevyrender`), draws the frame into the page's canvas. Every
frame, `js/bevyview.ts` walks three's scenes the way three's renderer would (what's visible, in the camera's layers) and sends the
module only what changed. It's the only renderer: three's WebGLRenderer isn't made anywhere (since 2026-12-07; before, `?gfx=bevy`
chose it).

## The pieces

| File | What |
|---|---|
| `wasm/bevyrender/` | The crate: Bevy 0.20 as a library, with no window system (winit) and no runner. The page's canvas is the primary window's surface (`CanvasPlugin`, a `WebCanvas` raw handle; a worker's `OffscreenCanvas` a `WebOffscreenCanvas` one). `Host::poll` finishes starting the renderer, which is asynchronous in a page. `Host::frame` applies the frame's operations, then runs one `app.update()`, which draws. Bevy's `TransformPlugin` is left out: three's world matrices go straight into `GlobalTransform`, so the scene graph's word is final. |
| `js/bevyview.ts` | The bridge (`BevyView`): ids for three's objects, uploads of meshes, textures and materials, and the frame's operation stream. |
| `js/gfx.ts` | Every canvas's view: the main one the module's own, the others views of their own (below). A view's `r` (`GfxR`) is its size and pixel ratio, as a renderer's were, and its `render`. |
| `js/render.ts` `drawFrame` | The frame: the level, then the hands over it. |
| `tools/build_bevyrender.mjs` | `cargo build` for wasm32, then `wasm-bindgen --target web`, into `assets/wasm/bevyrender/` (not in the repo). `--web` makes the small build (lto, opt-level s), which is slow to build. Needs wasm-bindgen-cli 0.2.130. Not a step of `npm run build` (it needs Rust): the game won't draw without its output. |

## What's sent

- **Meshes** are per geometry and slot. A slot is a group, the draw range, or a batched mesh's piece: a range of the index, with its
  vertices gathered and renumbered. Attributes are unpacked to floats (interleaved and normalized ones included). Colours are
  sent only for a material with `vertexColors`, tangents only with a normal map (generated in Rust with mikktspace). A mesh is
  sent again when an attribute's version moves; one that has been rewritten isn't culled, since its bounds go stale.
- **Textures** are RGBA8 pixels read off the image (a canvas, a bitmap or an `<img>` drawn into an OffscreenCanvas; a byte data
  texture as it is), flipped for `flipY`, and mipmapped in Rust. They're sent again when the texture's version moves.
- **Materials:** standard, physical, Lambert, Phong and basic become Bevy's `StandardMaterial`: colour, opacity, emissive,
  roughness and metalness (Phong's from its shininess), alpha mode (blend, mask, add), sides, unlit, fog, polygon offset as
  depth bias, the colour, emissive, roughness, normal and occlusion maps, and the map's UV transform. A material is sent when
  any of these numbers changes.
- **Items:** one per thing drawn (a mesh, each group of a multi-material mesh, each instance of an instanced or batched mesh).
  Each carries its mesh, material, layer, shadow flags, bounds and world matrix. Matrices are sent only when they change. What
  wasn't drawn in a frame is hidden, and after 600 frames unseen it's dropped.
- **Lights:** point, spot and directional, every frame. Candela becomes lumens (× 4π); directional lux is the same in both.
  Ambient and hemisphere lights are summed (the hemisphere's sky and ground averaged) and divided by π into the camera's ambient,
  since Bevy multiplies ambient by the albedo directly and three goes through Lambert's 1/π.
- **Cameras:** the level's (layer 0) and the hands' (layer 1, drawn over it with its own depth). Each sends its world matrix,
  vertical field of view (with zoom), aspect, near and far, the background colour, the fog (linear or exp²) and the ambient light.
  Exposure is set to 1 (ev100 = −log₂ 1.2) so three's light units carry over unchanged. Tone mapping is none for now; MSAA is 4×.
  Three's `setViewOffset` goes with it as Bevy's `SubCameraView` (the menu's guns, off to the left: js/menushow.ts, drawn through
  js/render.ts `drawScene`, a scene of its own on the main view with the grid's light off).
- **The drawing a pass is** (`BevyView.setCtx`): which reflection the lit materials take (the room's on the level's drawing; the
  studio's where the scene has an `environment`, as the hands', the gunsmith's and the icons' have; or none) and whether the
  grid's light is off (a view that isn't the frame's, as three's `LightGrid.on(false)`). It's the lit material's fourth vec4
  (`env`): another drawing's a material of its own.
- **Skins:** a skinned mesh's skin is its inverse bind poses (each bone's inverse × the mesh's bind matrix), sent once, and its
  bones are Bevy joint entities whose world matrices are sent when they move. three's skinned position is
  `M · B⁻¹ · Σ w (bone · boneInverse · B) · p` and Bevy's is `Σ w (joint · inverseBind) · p`, so a joint is `M · B⁻¹ · bone`. In three's
  attached mode (B⁻¹ kept as M's inverse) that's the bone itself, so every mesh on a skeleton shares its bones' joints. Skinned
  items aren't culled.
- **Hooks:** an object's `onBeforeRender` (js/framesteps.ts `perView`: a gun's level of detail, the reticle's size) is called as
  it's walked.
- **Clip planes:** a material's `clippingPlanes` (one, as the game uses them: the gun's parts cut at a sight's glass) is sent in
  view space with the item (`p[32..35]`, from the camera's inverse for that pass). The light-grid material's `clip` discards
  what's on its far side.

## The passes over the frame

Each pass is a Bevy `FullscreenMaterial` (a component on a camera while the pass is on; `src/*.wesl`). The cameras draw in HDR
(`Hdr`, half float), so the over-bright survives until the tone curve.

| Pass | Camera | As three's |
|---|---|---|
| Fisheye (`fish.wesl`) | the level's | js/postfx.ts fishSetup: the barrel, `0.3 × fk`, eased in as fishBegin does |
| Blur, across then down (`blur_h.wesl`, `blur_v.wesl`) | the hands' (the whole frame); focused, the level's | _blurPasses: 13 taps; three's are 1.5 texels apart at half size, these 3 pixels apart at full |
| Tone curve (`tone.wesl`) | the hands', last | js/tone.ts bpTone, once over the frame (three applies it in each material's shader) |

With MSAA, the hands' camera starts from the multisampled texture, so a pass on the level's camera is kept only by the MSAA
write-back, which copies the level's finished frame back in before the hands draw. That's in `bevy_post_process`: the crate turns
the feature on for it alone (`PostProcessPlugin` is left out of the default plugins; `MsaaWritebackPlugin` is added by itself).
Without it the fisheye and the outlines were lost under MSAA.

**The focused layer** (`R.focusBlur`: the sensor station's hologram, js/space.ts) is drawn sharp over the blurred room. Three draws
layer 6 after the blur, over everything. Here the blur moves to the level's camera (OP_POST's fifth number), and the hands' camera
draws layer 6 with the hands (a pass with `into: 1` and a layer mask, js/bevyview.ts `draw`). So the hands stay sharp too, and
they and the hologram share one depth buffer.

## The evidence outlines

Three draws them over the level with the stencil (js/views.ts `outlineMats`, js/render.ts `drawWorld`). The silhouette marks the
stencil, and three bands pushed out along the smoothed normals (2.2, 5 and 9 px, opacity 1, 0.42 and 0.16) each draw where the stencil is
still below theirs. They're tested against a depth of only the walls, floors and doors (layer 1), and skipped under night vision.
`src/outline.rs`:

- **The outline camera.** Order −4, into an image at the frame's size, layer 6, from the level camera's place. It draws the layer-1
  meshes as depth (`OUT_MAT`, black), then the shells (`ShMat`'s outline program, `src/sh.wesl`: three's vertex push, three's `res`). Each
  band's opacity goes in its colour's channel (r yellow, g the blue halo, b the silhouette), blended by `max`, so each pixel keeps
  the innermost band's opacity, as the stencil had it.
- **The pass on the level's camera.** `Outline`, before the fisheye and the tone curve: `src/outlinecomp.wesl` lays the bands over
  the frame in their colour and leaves the silhouettes alone.
- **Display space.** Three's target holds the picture as shown (toned in each material, then sRGB), and the bands blend into
  that. The pass does the same: it tones and encodes the frame, mixes the band in, decodes, and undoes the tone's shoulder.
  Blended in linear light instead, the faint bands came out about 2.5 times as strong.
- **From the page.** js/bevyview.ts `drawOutline`, while `R.hasGlow` and no goggles: the layer-1 meshes and the layer-2 shells
  (their material's `userData.bevyOutline`) as items on layer 6. `OP_OUTLINE` carries on/off, `res`, and the yellow's pulse and
  the blue's.

Against three (scratch/bevy/ref `*_outline_*`): the same widths to the pixel, and the same strengths up to the pulse. Three's edges
are antialiased; these aren't (the image has no MSAA).

## Night vision and thermal

`src/nv.rs` (`NvPlugin`) and `src/nv.wesl`, `src/nvdist.wesl`, `src/sh.wesl`'s heat program: js/nightvision.ts's passes, from the numbers
`NV.bevy` sends each frame (`OP_NV`: the `Nv` uniform, in order after an on/off). It's not a `FullscreenMaterial`: it's one system
with its own targets, run on the hands' camera before the blur and the tone curve.

| Step | Where | As three's |
|---|---|---|
| The level's distance (`fs_dist`), half size | the level's camera, once it's drawn (`NvLevel`: its near plane and lens) | `nvDistMaterial`, from Bevy's reversed infinite depth (depth = near / z) |
| The heat picture | a third camera (order −1, layer 3, into an image at half size): the warm bodies' meshes and the hot spots, each a twin item in a heat `ShMat`, skinned or not (js/bevyview.ts `drawHeat`) | `_heatPass`'s warm layer and spots |
| Heat and distance together (`fs_vm`) | the hands' camera | the room's temperature (0.16; the sky 0), a body's heat where it's no farther than the level there (walls stop it), the gun in your hands over both (near, `NV_VM_D`) |
| The frame halved seven times | the hands' | the frame's mipmaps: each level is a texture of its own, since WebGL2 can't sample one mip of a texture that's being drawn into (Bevy's bloom does the same) |
| The gain (1×1, two kept) and the halos (1/16) | the hands' | `nvGainMaterial`, `nvHaloMaterial` |
| The tubes' picture, then copied onto the frame (two kept, for the afterglow) | the hands' | `nvMaterial`; linear out, the tone pass after it |

The goggles' IR illuminator is a spotlight on the level (three's `lgNv` term, `diffuse × w × cone / (1 + r²)`, is a three light of
`w·π`). MSAA is off while the goggles are down: the distance reads the depth, which WebGL2 can't sample multisampled (three's
tubes went without MSAA too). The depths are read by comparisons, halving the range twenty times: naga gives GLSL a depth texture
only as a shadow sampler, and a plain read of it doesn't compile (or, as a float texture, reads 0 on SwiftShader).

A thermal sight (`src/thermal.rs`, `src/thermal.wesl`, js/render.ts `_renderPip`'s thermal branch): the scope camera draws the
level as usual, and while its sight is thermal (`OP_SCOPE`'s 22nd number) it has a `ThScope`. A pass on it, after the level is
drawn, writes over its picture what `_heatPass` would: heat (r) and distance (g: 1 / (1 + d)). The level is cold, worked out from
its depth: each pixel's place, and its facing from neighbours two texels away (the nearer side, so no slope across an edge).
That gives `_heatMat`'s 0.16, ± 0.04 by how the surface faces up, plus its mottle. The bodies and hot spots come from a heat
camera of the scope's own (order −5, layer 3, 512², the scope's transform and lens), where they're no farther than the level
there. The scope camera's depth is made bindable for it (MSAA is off on it). The sight's screen is `ShMat`'s thermal program,
fed the scope's picture (`SCOPE_TEX`) and the readout's canvas. It's drawn every frame, where three draws every other frame.

Not ported: the heat pass every other frame (it's every frame), a reflex sight's window and a scope's lens in the distance
picture (the whole gun is near), the room's slow mottle and the faces' tilt in the heat (it's flat).

## Pictures from other cameras

| Picture | How |
|---|---|
| A scope's (js/render.ts `_renderPip`) | `src/scope.rs`: a camera of the module's (order −2) into a 512² image while the scope's looked through (`OP_SCOPE`: from `_renderPip`'s camera, the level camera's fog stretched by the power, its ambient and background). The lens's ShaderMaterial is ported (`ShMat`'s pip program in `src/sh.wesl`: js/bevyview.ts `pipMat` sends its uniforms; the material is marked `userData.bevy = 'pip'`). A thermal sight's is heat: see above. |
| A screen's feed (js/render.ts `drawView`: js/space.ts the door camera's) | A camera of the module's (order −3) into an image the size of the target, registered as the target's texture's id (`view_target`, made as soon as the view's first asked for, so the materials showing it find it); `OP_VIEW` places it the frames it's asked for, and it's off the others (its picture kept). The materials that show a view put their items on layer 5, which the level's camera sees and the views' don't (a screen in its own picture would be read and drawn into at once). The image's top row is first, a target's bottom: such a material's v is flipped. |

`levelBefore`/`levelAfter` go round the draw (js/proxydraw.ts brings the batches that draw what moves up to date there: without it a
ship's doors weren't drawn). The page's canvas (`R.canvas`) is the module's: js/interiorcull.ts judges what's seen by its size. A `BatchedMesh`'s pieces'
own colours (`setColorAt`) are materials of their own, one per colour, and so are an `InstancedMesh`'s (`instanceColor`: the
hangar's rockwork). `flatShading` is a mesh of its own, unindexed, each face's normal its vertices'.

## Views of their own (js/gfx.ts, `OP_STUDIO`)

The canvases other than the game's (the gunsmith's gun, the menu's turning figure, the guns' icons) are drawn by the module too.
WebGL2 can't share one device across canvases, so each view is a camera of the module's (its slot: layer 20 + it, order −20 − it)
into an image of the canvas's size (sRGB, 4× MSAA, clear where nothing's drawn), read back to the page (Bevy's `Readback`) and put
on the canvas, a 2D one, a frame or so later.

- js/gfx.ts makes such a view; its `r` stands in for a renderer (its size, pixel ratio and `render`).
- `render` walks the scene at once into the next frame's operations, with its lights and its camera (`OP_STUDIO`: the slot, the
  size, orthographic or not, the matrix, the lens, the background, the ambient). The next frame is the game's own; when none
  comes within 60 ms (between levels, under a veil) one is drawn for the views alone, which hides nothing else.
- The icons (js/icons.ts `gunShot`) can't wait in a draw call: a gun's asked for and left empty, like one whose packs aren't in,
  drawn in its turn (one at a time, its model kept till its picture's back), and `'gunicons'` goes out when it's in.
- The picture's lit as three's: the grid's light off, and the studio's reflection where the scene has an environment.

Against three (scratch/bevy/ref: `icon_cmp.png`, `bevy_gunsmith.png`, `look_cmp.png`): the same; Bevy's a touch darker, its
hemisphere light an ambient (the sky's and the ground's averaged).

Two more kinds of view use the same slots (`OP_STUDIO`'s kind):

- **A texture** (`BevyView.studioTex`: the highlights' TV, js/highlights.ts). The camera draws HDR into an image registered as the
  render target's texture's id, as a screen's feed is; nothing's read back. The TV's ShaderMaterial is ported (`tv` in
  `src/sh.wesl`: the picture toned, the overlay, the scanlines and the vignette, un-toned). Three's pass through the TV's own
  picture isn't needed.
- **The level from another camera, read back** (`BevyView.studioLevel`: js/space.ts's optical views, `camDraw`). It's on layer 0
  with the level's fog and tone, its picture read back as a canvas's is.

The course's spectator screens (js/course.ts) are screen feeds (`R.drawView`).

## The rooms' reflections (`src/probe.rs`, `src/probe.wesl`)

js/probes.ts decides as it does for three: which room you're in, which picture to take next, the fade between rooms, and which
pictures to let go of. Under Bevy it doesn't draw. It asks the module for a face a frame (`OP_PROBE`: the atlas tile, the face,
the room's middle), and sends the room's reflection with the grid's numbers (the state image's row 2, texels 6–8: the box, the
strength, the tile, where it was taken from, and `lgEnvR`).

- **The probe camera** (order −6, 90°, 0.0501–80 m, exposure 1) draws one face a frame into one of six 128² images. It sees layer
  7: the level's own meshes (js/bevyview.ts flags 8: what's under the level's root or `inLevel`) and its lights, with the level
  camera's fog, ambient and background. Its near plane is a hair off three's 0.05, so the light grid's shader doesn't take it for
  the level's camera: no people's shadows, and no reflection in its own picture.
- **The pack** runs the frame the last face is taken, on the level's camera before anything's drawn:
  - the faces are packed into an octahedral map (256²);
  - it's blurred a level at a time in direction space, so there are no seams where the map folds. Each level's width is three's
    PMREM's: a texel of a cube face half the level's size; the last is 0.35 rad, like three's extra blurs;
  - each level is put into the room's tile of the atlas (4 × 3 tiles, 6 levels, Rgba16Float). Each level is drawn into a texture
    of its own first, since WebGL2 can't read one level of a texture while drawing into another.
- **The lit materials** read it in src/lightgrid.wesl. This is three's `getIBLRadiance` as js/lightgrid.ts ENV has it: the
  direction is bent towards the normal by roughness⁴, projected onto the room's box, and faded past its walls and on rough
  surfaces. Three's mip for the roughness (`roughnessToMip`) becomes level 7 − mip, and the two levels round it are mixed. It
  gets the single scattering from the analytic DFG (three r186 reads a table), on standard materials, on the level's drawing
  only.

Against three (scratch/bevy/ref cmp_ball_z.png, mirror spheres in the warehouse): the same reflection, a touch softer.

**The studio** (js/render.ts `_envMap`: a dome from the ground's colour to the sky's, three white softboxes) has the atlas's last
tile (js/probes.ts gives the rooms the other eleven). It's worked out once in the shader (`probe.wesl studio`: the dome's colour
by height, the boxes by a ray from the middle), its sharpest level already as soft as three's PMREM of it (σ 0.04), and blurred
down the levels the same way. Under Bevy `_envMap` returns only a mark for `scene.environment`. A standard material in a scene with
one gets three's image-based light, unprojected: the reflection (single scattering) and the light off the roughest level by the
normal, as the multiple scattering and the diffuse (three's `computeMultiscattering`), times `envMapIntensity` and the scene's
`environmentIntensity`. The hands now have it too (scratch/bevy/ref `h_cmp.png`).

## Sprites, points and lines

`ShMat`'s fx program (`src/sh.wesl`) is one unlit material for three's `SpriteMaterial`, `PointsMaterial` and
`LineBasicMaterial`. It covers their colour, opacity, map (and its uv transform), vertex colours, fog and alpha test. Blending
(none, normal, or additive as three's SrcAlpha/One), depth test and depth write are the pipeline's key. js/bevyview.ts
`drawFx`, `fxMat` and `fxMesh` send them; their meshes come from `fx_mesh` (positions, uv, colours, plus a topology).

- **Sprites.** One shared quad (±0.5). The vertex shader is three's sprite shader: in view space, sized by the object's scale
  (times the distance without size attenuation), turned by `rotation`, offset by the object's `center`.
- **Points.** Four corners each, built on the page when the geometry changes, and pushed out on the screen as three's
  `gl_PointSize` sizes them. With attenuation that's a clip offset of size/2, whatever the lens; without it, `size` pixels. The map
  is read at three's (PointCoord.x, 1 − PointCoord.y).
- **Lines.** Line topology: segments as a list, a line as a strip, a loop as a strip closed. They're one pixel wide, as WebGL
  draws them.
- **The sky.** Three draws it first (a negative `renderOrder` with no depth test) and everything else over it. Here it goes on the
  far plane with the depth test on, so it shows only where nothing else is drawn: the sun's sprites and the stars.
- **Draw order.** Other uses of `renderOrder` aren't kept; Bevy sorts what's see-through by distance.

Against three (scratch/bevy/ref `*_fx_*`: sprites plain, additive, fixed-size and rotated, off-centre; points vertex-coloured,
fixed-size and textured; a strip, segments and a loop): the same, but for the order overlapping see-through points blend in. The
warehouse sky's clouds are points, and now draw.

## The light grid

Materials of the kinds `lit` and `litNoEnv` (js/matkind.ts) become `ExtendedMaterial<StandardMaterial, Lg>`
(`wasm/bevyrender/src/lightgrid.wesl`, a WESL port of js/lightgrid.ts's FS_PAINT and FS_BODY). It carries the grid's light from
the two slabs a surface is between, turned by the light's direction; the occlusion (baked or the floor plan's open share) on that
light and on the fill (`diffuse_occlusion`); the residents' paint (`LG_PAINT`); and the grime (`LG_GRIME`, standard materials only).
The grid is shared, not copied into each material. Each lit material's own uniform holds only its flags and its surface's
defines (two vec4s). The grid's numbers sit in row 2 of a shared 49×3 float state image, next to the people's capsules (rows 0
and 1), and the shader reads them with `textureLoad`. When a grid texture is sent again at the same size and format (a door opening
rewrites the light and direction every frame while it moves), it's written in place on the GPU (`LgWrites`, the `write_grid`
render system), so no material is rebuilt. Only a texture made again at another size (a new level) gives every lit material the
new image.

The rest of js/lightgrid.ts:

- **The lamps' highlight.** The cell's four lamps from `lgTop` each give three's GGX highlight.
- **The people's shadows.** Their capsules (js/entshadows.ts) go in the state image's first two rows, written in place when
  they change. They draw only on the level's pass: the hands'
  camera has its near plane 0.999 times the level's, and the shader tells the two apart by it.
- **A gun's own occlusion** (aOcc) goes in the vertex colour's alpha.
- **The material's defines** come in a second vec4 (`fx`):
  - small bumps (`LG_BUMP`, `LG_BUMP_D`: noise on the plane the surface faces, the normal tipped by screen derivatives, in world
    space);
  - a mark's relief turning the grid's light (`LG_NDIFF`);
  - the deck's roughness in its normal map's alpha (`LG_RGH_NA`).

The space kinds take the same material, told apart by `flags.w`:

- **pbrVertex** (a ship's merged meshes): roughness and metalness in the second UV's x (metal × 1024 + rough, as 1024ths), the
  glow in the first UV and the second's y (js/bevyview.ts upload).
- **rockLit** (asteroids): the fill ×0.06, no grid.

Wind cloth (js/wind.ts, moved on the CPU) has its geometry sent again each frame.

Not ported yet: the room's reflection (lgEnv*, the probes).

## The game's own shaders (`src/sh.rs`, `src/sh.wesl`)

`ShMat` is the one material for everything that isn't three's standard one (`StandardMaterial`, or `LgMat` with the light grid):
the ported ShaderMaterials below, and the fx (sprites, points, lines), a scope's lens, the heat picture's bodies and the outline's
shells, which `fx_material`, `pip_material` and `setup` make as programs of it. The program is in the pipeline's key as a shader def
(`SH_P<n>`), and `prog()` returns it as a constant, so each program compiles to a shader of its own. The vertex entry comes from
the layout: lines (`vertex_l`), heat (`vertex_h`, or `vertex_hs` for skinned bodies, with Bevy's skin bindings), an outline's shell
(`vertex_n`), or a mesh with or without colours (`vertex_c`, `vertex`). Blending adds a fifth mode, max, for the outline's bands.
Code bound only on some views stays behind its def (the fog: `@if(DISTANCE_FOG)`), since every program's code is in every
pipeline's module.

A ShaderMaterial tagged `userData.bevy = '<program>'` is drawn by it too. It has 16 vec4s of numbers (each
program's own, packed by js/bevyview.ts `SH_PROGS`), four textures, and a key for blending, depth, sides and vertex layout. The
programs:

| Program | Three's | Notes |
|---|---|---|
| window | js/furnmesh.ts, the city past a window | |
| reticle | js/viewmodel.ts, a red dot's | clipped to the sight's glass (`bevyMask`), capped at 0.95 before un-toning; drawn last (`depth_bias`) |
| cone | js/render.ts, a weapon light's beam | cut by its spotlight's shadow from Bevy's clustered lights (the light at the apex); additive in display space, converted assuming a 0.15 background |
| streaks, rush | js/shipmodel.ts, the warp's lines | on the far plane when `bevySky` |
| thermal | js/nightvision.ts `thermalMaterial`, a thermal sight's screen | the scope's heat picture (y flipped), the readout unflipped |

Three's ShaderMaterials aren't toned and Bevy tones once in a pass, so each program un-tones what it outputs. `un_tone` undoes
both halves of the tone curve: the shoulder and its mix towards grey. A colour too saturated to come through that mix at its
brightness (the thermal cross's full red) is dimmed to the brightest it can be while keeping its hue, instead of being toned to
white. Three's additive
blends happen in display space; these are converted back to linear.

Against three (scratch/bevy/ref): the window, the reticle, the beam's shadow cut and brightness, the warp streaks, the ship's
merged meshes, a flag waving, and a boarded ship's airlock (its deck and screens) all match.

Still different:

- See-through things (smoke) look thicker. Bevy blends in linear light, three in display space.
- The boarding airlock's ceiling glow.

Bevy 0.20's own shaders are WESL: an extension imports `bevy_pbr::render::…` and binds at `constants::MATERIAL_BIND_GROUP`.

## Not drawn yet (counted in `BevyView.skipped`)

- **ShaderMaterials not tagged for `sh.wesl`.** The skip label lists their uniforms.
- The highlights' video (js/exportworker.ts): the module on the worker's OffscreenCanvas, untested (the export's hidden: it stalls
  partway, js/highlights.ts VIDEO_EXPORT).
- The highlights' glow through the walls on a round's target (`s.thru`): three drew it as an override pass.
- Environment maps other than the rooms' reflections (a material's own `envMap`, `envMapIntensity`).
- `renderOrder` in general.

## The CPU's frame (2026-12-07)

What costs is per item, on both sides: js/bevyview.ts walks every one each frame, and Bevy, with no GPU preprocessing on WebGL2, checks,
culls and batches every entity on the CPU. So:

- **Merged instances.** An instanced mesh that held still since the last frame is merged (`bake`): its instances' copies of the geometry
  placed in the world and gathered in 16 m squares (and by colour, where it has `setColorAt`), a mesh and an item each. A level's
  floors, ceilings, fences and windows are thousands of instances in a handful of instanced meshes: Suburbs L2 went from 29k items to
  2.7k, the hangar from 66k to 2.4k. As soon as one moves (its matrices, colours, count, material, place) it's drawn instance by
  instance again, and merged again once it's still. `?nobake` turns it off, to compare.
- **No per-mesh metadata** (wasm/bevyrender/src/lib.rs `no_mesh_metadata`): Bevy keeps each mesh's bounds for decompressing it, on
  WebGL2 in a uniform buffer of its own, and makes three bind groups for each every frame; ours aren't compressed, so it's cleared and
  every mesh uses the fallback's.
- **The walk does each thing once:** a material's numbers once a pass, an item's record kept on its object, an unchanged instanced
  mesh only marked seen, a geometry's version summed once a frame.

Headless on an RTX 5080, frame p50 / p95: Warehouse L1 20.3 / 26.4 -> 8.4 / 10.0 ms; Suburbs L2 34.2 / 54.2 -> 9.4 / 15.8; the hangar
67.1 / 158 -> 13.4 / 19.7. What's left is Bevy's own work per entity and per frame, three's matrix updates (about 0.8 ms in Suburbs)
and the game's own code.

## What went with three's renderer (2026-12-07)

- The shaders built ahead under the loading screen (js/render.ts warmup, preload, the light pads, the shader guard): the calls stay
  (the veil's wait, a level made ahead) and return at once; the module builds its pipelines as they're first drawn.
- js/postfx.ts (the fisheye and the menus' blur: the module's passes) and js/gpuao.ts (the occlusion baked from the meshes, opt-in
  with `?gpuao=1`; the box bake is the one there is).
- js/nightvision.ts's passes and targets; js/probes.ts's PMREM cubes; three's scope picture, course screens and door feed.
- The profiler's draw-call hooks and GPU timer queries: its renderer columns are the module's (walk, its frame, uploads, items).
- The ShaderMaterials' GLSL still sits in their files, though nothing compiles it: `sh.wesl` draws them from their uniforms.

## First run (2026-12-06, headless, software rendering)

`?play=warehouse&level=1&nofoes&mute&gfx=bevy` (then the flag) draws the level and the gun: 12,633 items, 821 meshes, 316 materials, 51 textures.
Starting the renderer and the first uploads took about 0.6 s of the page's time. Frame times on software rendering mean nothing;
real measurements wait for the GPU to be free.

## The warm-up (2026-12-17)

On WebGL2 Bevy builds a pipeline the moment something first needs it, stopping the page (a tenth of a second to several seconds
while the driver translates it): the first chip off a wall, the first look through a scope. three's renderer had a warm-up under
the loading veil and it went with it; js/render.ts warmup/warmStep is its port. Under "Compiling shaders", once the level is
populated: every hidden thing shown and nothing culled, a sample kit added (warmKit: every catalogue gun material and a sticker,
in the world and in the hands, clipped; every officer kit and look, every suspect kind in its armour; the outlines; the scope's
lens, a reflex sight, the flash; sprites, points, lines; cases, a magazine, a loot box, a spatter, a hole's lining), then a frame
each: plain with the outlines and a weapon light's shadow, through a scope, a thermal sight, night vision, thermal night
vision, the menus' blur. `?nowarm` skips it; R.warmStats has its time and when each step began.

Measured headless on the RTX 5080 (fresh shader cache), the autopilot's run on Warehouse and Suburbs L2: without it a 230-250 ms
frame each (and a 7 s one seen once), with it none over 52 ms. The cost is the first frame: ~25 s on Warehouse, almost all of
it in the module building pipelines (17 s of it the level's own: without the sample kit), so the level is playable ~12 s
later than without (62.7 against 50.3 s). Chrome keeps compiled programs on disk, so a second visit should be quicker
(not measured). Fewer pipeline variants is the way to cut it.

### Fewer, cheaper shaders (2026-12-17)

What the warm-up waits for is a few programs, not many: a link is timed in `getProgramParameter(LINK_STATUS)`, where ANGLE
hands the GLSL to Direct3D's compiler, and an identical source links in ~8 ms the second time (ANGLE's cache, and the browser's
on disk, so a second visit's warm-up is ~3 s). Of ~40 programs a level, five lit ones took 16–18 s each. Stubbing parts of a
captured one out (scratch harness: compile it with a function's body replaced) put almost all of it in Bevy's shadow
sampling, which the lit shader carries whether a light casts a shadow or not:

- every camera has `ShadowFilteringMethod::Hardware2x2` (src/lib.rs `every_fog`): the default, Castaño's 13 taps, is unrolled
  per light kind. Only the weapon lights cast shadows here, at 512 square, and look the same;
- Bevy's `shadows.wesl` is replaced (src/shadows_lite.wesl, put in the embedded registry under its path before Bevy's plugins
  read it) with `fetch_directional_shadow` returning 1: no directional light casts a shadow in these scenes, and its cascades
  (two blended per pixel) were a third of the rest. A directional light given `castShadow` would now go unshadowed.

And fewer kinds of pipeline: every material is one type (the light-grid extension; a plain flag in `LgParams.vx.y` takes the
standard PBR path, `vx.x` the depth bias, applied in src/lgvert.wesl instead of as pipeline state), every camera has fog (one
that never starts where there was none), and meshes always carry UVs and colours (zeros, white) so the vertex layouts agree.
Warehouse: pipelines 108 -> 65; the warm-up 25 s -> 9 s, ready-to-play 62 s -> 26 s, all links 74 s -> 18 s.

What's left to merge is the sample count (MSAA 4 on the main view, 1 on the image cameras), the blend, cull and vertex
layouts: those are fixed per pipeline in WebGL2.

### Compiled in the background (2026-12-17)

The links themselves no longer stop the page. js/precompile.ts fetches a list of the renderer's programs at the page's start
(assets/shaders/bevy_programs.json.gz: each one's two sources and the attribute locations bound before its link, recorded by
`node tools/bevy_programs.mjs` from a few headless starts) and, once Bevy has made its WebGL2 context, links them all on that
context with KHR_parallel_shader_compile, polling for completion instead of waiting. Meanwhile BevyView draws nothing and the
warm-up waits, with the veil counting them. When Bevy then links the same program it's the browser's cache, ~2 ms. Found out on
the way:

- it has to be Bevy's own context: a context of our own, even with every extension turned on, compiled a copy that Bevy's links
  never found;
- a frame drawn while they compile asks for one of them and waits for its own compile (6 s), so nothing's drawn until they're done.

Warehouse from a fresh browser profile: ready to play 25 s -> 12.7 s, the warm-up 8.4 s -> 2.9 s (now only its frames), all of
Bevy's links 16 s -> 0.13 s, the page never stopped by one. Rerun tools/bevy_programs.mjs after changing the renderer's shaders:
a program missing from the list is compiled the old way, when it's asked for. ?noprecompile turns it off, to compare.

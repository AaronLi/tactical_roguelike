# The frame drawn by Bevy (`?gfx=bevy`)

The game stays in TypeScript, and three.js stays its picture of the world: the scene graph, geometry and materials as data. Only
the drawing moves. Bevy's renderer, compiled to WebAssembly (`wasm/bevyrender`), draws the frame into the page's canvas. Every
frame, `js/bevyview.ts` walks three's scenes the way three's renderer would (what's visible, in the camera's layers) and sends the
module only what changed. Without the flag nothing changes.

## The pieces

| File | What |
|---|---|
| `wasm/bevyrender/` | The crate: Bevy 0.20 as a library, with no window system (winit) and no runner. The page's canvas is the primary window's surface (`CanvasPlugin`, a `WebCanvas` raw handle). `Host::poll` finishes starting the renderer, which is asynchronous in a page. `Host::frame` applies the frame's operations, then runs one `app.update()`, which draws. Bevy's `TransformPlugin` is left out: three's world matrices go straight into `GlobalTransform`, so the scene graph's word is final. |
| `js/bevyview.ts` | The bridge (`BevyView`): ids for three's objects, uploads of meshes, textures and materials, and the frame's operation stream. |
| `js/gfx.ts` | Under the flag, the main view's canvas is Bevy's. three's renderer is still made, on a canvas that's never shown, for the other views and the passes Bevy doesn't do yet. |
| `js/render.ts` `drawBevy` | The frame under the flag: the level, then the hands over it. |
| `tools/build_bevyrender.mjs` | `cargo build` for wasm32, then `wasm-bindgen --target web`, into `assets/wasm/bevyrender/` (not in the repo). `--web` makes the small build (lto, opt-level s), which is slow to build. Needs wasm-bindgen-cli 0.2.130. Not a step of `npm run build`. |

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
- **Skins:** a skinned mesh's skin is its inverse bind poses (each bone's inverse × the mesh's bind matrix), sent once, and its
  bones are Bevy joint entities whose world matrices are sent when they move. three's skinned position is
  `M · B⁻¹ · Σ w (bone · boneInverse · B) · p` and Bevy's is `Σ w (joint · inverseBind) · p`, so a joint is `M · B⁻¹ · bone`. In three's
  attached mode (B⁻¹ kept as M's inverse) that's the bone itself, so every mesh on a skeleton shares its bones' joints. Skinned
  items aren't culled.
- **Hooks:** an object's `onBeforeRender` (js/framesteps.ts `perView`: a gun's level of detail, the reticle's size) is called as
  it's walked.

## The passes over the frame

Each pass is a Bevy `FullscreenMaterial` (a component on a camera while the pass is on; `src/*.wesl`). The cameras draw in HDR
(`Hdr`, half float), so the over-bright survives until the tone curve.

| Pass | Camera | As three's |
|---|---|---|
| Fisheye (`fish.wesl`) | the level's | js/postfx.ts fishSetup: the barrel, `0.3 × fk`, eased in as fishBegin does |
| Blur, across then down (`blur_h.wesl`, `blur_v.wesl`) | the hands' (the whole frame) | _blurPasses: 13 taps; three's are 1.5 texels apart at half size, these 3 pixels apart at full |
| Tone curve (`tone.wesl`) | the hands', last | js/tone.ts bpTone, once over the frame (three applies it in each material's shader) |

With MSAA, the hands' camera starts from the multisampled texture, so a pass on the level's camera is kept only by the MSAA
write-back, which copies the level's finished frame back in before the hands draw. That's in `bevy_post_process`: the crate turns
the feature on for it alone (`PostProcessPlugin` is left out of the default plugins; `MsaaWritebackPlugin` is added by itself).
Without it the fisheye and the outlines were lost under MSAA.

## The evidence outlines

Three draws them over the level with the stencil (js/views.ts `outlineMats`, js/render.ts `drawWorld`). The silhouette marks the
stencil, and three bands pushed out along the smoothed normals (2.2, 5 and 9 px, opacity 1, 0.42 and 0.16) each draw where the stencil is
still below theirs. They're tested against a depth of only the walls, floors and doors (layer 1), and skipped under night vision.
`src/outline.rs`:

- **The outline camera.** Order −4, into an image at the frame's size, layer 6, from the level camera's place. It draws the layer-1
  meshes as depth (`OUT_MAT`, black), then the shells in `OutlineMat` (`src/outline.wesl`: three's vertex push, three's `res`). Each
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

`src/nv.rs` (`NvPlugin`) and `src/nv.wesl`, `src/nvdist.wesl`, `src/heat.wesl`: js/nightvision.ts's passes, from the numbers
`NV.bevy` sends each frame (`OP_NV`: the `Nv` uniform, in order after an on/off). It's not a `FullscreenMaterial`: it's one system
with its own targets, run on the hands' camera before the blur and the tone curve.

| Step | Where | As three's |
|---|---|---|
| The level's distance (`fs_dist`), half size | the level's camera, once it's drawn (`NvLevel`: its near plane and lens) | `nvDistMaterial`, from Bevy's reversed infinite depth (depth = near / z) |
| The heat picture | a third camera (order −1, layer 3, into an image at half size): the warm bodies' meshes and the hot spots, each a twin item in `HeatMat` (js/bevyview.ts `drawHeat`) | `_heatPass`'s warm layer and spots |
| Heat and distance together (`fs_vm`) | the hands' camera | the room's temperature (0.16; the sky 0), a body's heat where it's no farther than the level there (walls stop it), the gun in your hands over both (near, `NV_VM_D`) |
| The frame halved seven times | the hands' | the frame's mipmaps: each level is a texture of its own, since WebGL2 can't sample one mip of a texture that's being drawn into (Bevy's bloom does the same) |
| The gain (1×1, two kept) and the halos (1/16) | the hands' | `nvGainMaterial`, `nvHaloMaterial` |
| The tubes' picture, then copied onto the frame (two kept, for the afterglow) | the hands' | `nvMaterial`; linear out, the tone pass after it |

The goggles' IR illuminator is a spotlight on the level (three's `lgNv` term, `diffuse × w × cone / (1 + r²)`, is a three light of
`w·π`). MSAA is off while the goggles are down: the distance reads the depth, which WebGL2 can't sample multisampled (three's
tubes went without MSAA too). The depths are read by comparisons, halving the range twenty times: naga gives GLSL a depth texture
only as a shadow sampler, and a plain read of it doesn't compile (or, as a float texture, reads 0 on SwiftShader).

Not ported: the heat pass every other frame (it's every frame), a reflex sight's window and a scope's lens in the distance
picture (the whole gun is near), the room's slow mottle and the faces' tilt in the heat (it's flat).

## Pictures from other cameras

| Picture | How |
|---|---|
| A scope's (js/render.ts `_renderPip`) | `src/scope.rs`: a camera of the module's (order −2) into a 512² image while the scope's looked through (`OP_SCOPE`: from `_renderPip`'s camera, the level camera's fog stretched by the power, its ambient and background). The lens's ShaderMaterial is ported (`src/pip.wesl`, `PipMat`: js/bevyview.ts `pipMat` sends its uniforms; the material is marked `userData.bevy = 'pip'`). Not yet: a thermal sight's screen. |
| A screen's feed (js/render.ts `drawView`: js/space.ts the door camera's) | A camera of the module's (order −3) into an image the size of the target, registered as the target's texture's id (`view_target`, made as soon as the view's first asked for, so the materials showing it find it); `OP_VIEW` places it the frames it's asked for, and it's off the others (its picture kept). The materials that show a view put their items on layer 5, which the level's camera sees and the views' don't (a screen in its own picture would be read and drawn into at once). The image's top row is first, a target's bottom: such a material's v is flipped. |

Two things the frame needs from three's path that aren't drawing: `levelBefore`/`levelAfter` round the draw (js/proxydraw.ts brings
the batches that draw what moves up to date there: without it a ship's doors weren't drawn), and the page's canvas for sizes
(`R.canvas`: three's own is one never shown, 150 px high; js/interiorcull.ts judged what's seen by it). A `BatchedMesh`'s pieces'
own colours (`setColorAt`) are materials of their own, one per colour.

## Sprites, points and lines

`src/fx.rs` and `src/fx.wesl` hold one unlit material, `FxMat`, for three's `SpriteMaterial`, `PointsMaterial` and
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
The grid's textures (light and direction as half floats, the paint, the occlusion) and its numbers are sent when they change;
every lit material is then given them again. A door opening rewrites the light textures every frame while it moves.

Not ported yet: the lamps' highlight and the people's shadows (lgTop, lgCap*), a gun's own
occlusion (aOcc), small bumps (LG_BUMP), a mark's relief (LG_NDIFF), the room's reflection (lgEnv*).

Bevy 0.20's own shaders are WESL: an extension imports `bevy_pbr::render::…` and binds at `constants::MATERIAL_BIND_GROUP`.

## Not drawn yet (counted in `BevyView.skipped`)

- **The game's own shaders.** These are three's ShaderMaterials (the sky, screens, the scope's picture, smoke and others) and the
  rest of the `onBeforeCompile` patches: wind, the space kinds (pbrVertex, rockLit), and the light grid's remaining parts (below).
- Render targets used as textures, environment maps, shadows of the people (js/entshadows.ts), the room's reflection (probes).
- The passes: the focused layer (sharp over the blur).

## First run (2026-12-06, headless, software rendering)

`?play=warehouse&level=1&nofoes&mute&gfx=bevy` draws the level and the gun: 12,633 items, 821 meshes, 316 materials, 51 textures.
Starting the renderer and the first uploads took about 0.6 s of the page's time. Frame times on software rendering mean nothing;
real measurements wait for the GPU to be free.

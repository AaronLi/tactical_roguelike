//! The game's frame drawn by Bevy's renderer (docs/bevy-render.md). The game stays in TypeScript and keeps three.js's scene
//! graph as its picture of the world; js/bevyview.ts walks that scene each frame and sends what changed here: meshes and
//! textures when they're new or rewritten, materials when they change, the objects' matrices, the lights, the cameras. This
//! module keeps a Bevy world in step with it and draws it into the page's canvas, one `frame` call per frame.
//!
//! Bevy runs as a library: no window system (winit) and no runner. The page gives the canvas; `poll` finishes starting the
//! renderer (asynchronous in a browser) and `frame` runs one update of the app, which draws.
//!
//! Matrices come as three's world matrices and go straight into `GlobalTransform` (Bevy's `TransformPlugin` is left out, so
//! nothing recomputes them): whatever three's scene graph says is where a thing is.

mod nv;
mod outline;
mod sh;
mod probe;
mod thermal;
use probe::{ProbeImages, ProbePack, ProbePlugin};
use bevy::render::gpu_readback::{Readback, ReadbackComplete};
use std::sync::atomic::{AtomicBool, Ordering};
use thermal::{ScopeHeatImage, ThScope, ThermalPlugin};
use sh::{ShKey, ShMat, ShPlugin, ShU, P_FX, P_HEAT, P_OUT, P_PIP};
use outline::{Outline, OutlineImage, OutlinePlugin};
use nv::{HeatImage, Nv, NvLevel, NvPlugin};
use bevy::camera::{ImageRenderTarget, RenderTarget, SubCameraView};
use bevy::render::render_resource::TextureUsages;
use std::collections::HashMap;
use std::ffi::c_void;
use std::ptr::NonNull;
use std::sync::{Arc, Mutex};

use bevy::app::PluginsState;
use bevy::asset::RenderAssetUsages;
use bevy::camera::primitives::Aabb;
use bevy::camera::visibility::{NoFrustumCulling, RenderLayers};
use bevy::camera::{ClearColorConfig, Exposure};
use bevy::camera::Hdr;
use bevy::core_pipeline::fullscreen_material::{fullscreen_material_system, FullscreenMaterial, FullscreenMaterialPlugin};
use bevy::core_pipeline::tonemapping::{tonemapping, Tonemapping};
use bevy::core_pipeline::Core3dSystems;
use bevy::ecs::schedule::ScheduleConfigs;
use bevy::ecs::system::BoxedSystem;
use bevy::render::extract_component::ExtractComponent;
use bevy::render::RenderApp;
use bevy::render::extract_resource::{ExtractResource, ExtractResourcePlugin};
use bevy::render::render_asset::RenderAssets;
use bevy::render::renderer::RenderQueue;
use bevy::render::texture::GpuImage;
use bevy::render::{Render, RenderSystems};
use bevy::render::render_resource::{Origin3d, TexelCopyBufferLayout, TexelCopyTextureInfo, TextureAspect};
use bevy::image::{ImageAddressMode, ImageFilterMode, ImageSampler, ImageSamplerDescriptor};
use bevy::light::{NotShadowCaster, NotShadowReceiver};
use bevy::math::Affine3A;
use bevy::mesh::skinning::{SkinnedMesh, SkinnedMeshInverseBindposes};
use bevy::mesh::{Indices, PrimitiveTopology, VertexAttributeValues};
use bevy::pbr::{DistanceFog, ExtendedMaterial, FogFalloff, MaterialExtension, MaterialPlugin};
use bevy::render::render_resource::{AsBindGroup, ShaderType};
use bevy::shader::ShaderRef;
use bevy::prelude::*;
use bevy::render::render_resource::{Extent3d, Face, TextureDimension, TextureFormat};
use bevy::render::settings::{Backends, RenderCreation, WgpuSettings};
use bevy::render::view::Msaa;
use bevy::render::RenderPlugin;
use bevy::transform::TransformPlugin;
use bevy::window::{ExitCondition, PrimaryWindow, RawHandleWrapper, RawHandleWrapperHolder, WindowResolution, WindowWrapper};
use raw_window_handle::{
    DisplayHandle, HandleError, HasDisplayHandle, HasWindowHandle, RawDisplayHandle, RawWindowHandle, WebCanvasWindowHandle, WebDisplayHandle, WebOffscreenCanvasWindowHandle,
    WindowHandle,
};
use wasm_bindgen::prelude::*;

// ---- the canvas as a window ----

/// The page's canvas, as the raw handle wgpu makes its surface from (a pointer to the canvas's `JsValue`, kept for good), or an
/// OffscreenCanvas (a worker's: the highlights video's, js/highlights.ts exportHere).
struct Canvas(NonNull<c_void>, bool);
// (one thread in a page: nothing else ever holds it)
unsafe impl Send for Canvas {}
unsafe impl Sync for Canvas {}
impl HasWindowHandle for Canvas {
    fn window_handle(&self) -> Result<WindowHandle<'_>, HandleError> {
        let h = if self.1 { RawWindowHandle::WebOffscreenCanvas(WebOffscreenCanvasWindowHandle::new(self.0)) } else { RawWindowHandle::WebCanvas(WebCanvasWindowHandle::new(self.0)) };
        Ok(unsafe { WindowHandle::borrow_raw(h) })
    }
}
impl HasDisplayHandle for Canvas {
    fn display_handle(&self) -> Result<DisplayHandle<'_>, HandleError> {
        Ok(unsafe { DisplayHandle::borrow_raw(RawDisplayHandle::Web(WebDisplayHandle::new())) })
    }
}

/// Puts the canvas's handle on the primary window, between the window plugin (which makes the window) and the render plugin
/// (which makes its surface from the handle).
struct CanvasPlugin(Mutex<Option<Canvas>>);
impl Plugin for CanvasPlugin {
    fn build(&self, app: &mut App) {
        let canvas = self.0.lock().unwrap().take().expect("the canvas, once");
        let wrapper = RawHandleWrapper::new(&WindowWrapper::new(canvas)).expect("a canvas handle");
        let world = app.world_mut();
        let e = world.query_filtered::<Entity, With<PrimaryWindow>>().single(world).expect("the primary window");
        world.entity_mut(e).insert((wrapper.clone(), RawHandleWrapperHolder(Arc::new(Mutex::new(Some(wrapper))))));
    }
}

// ---- the passes over the frame (src/*.wesl): each a component on a camera while it's on ----

macro_rules! post {
    ($t:ident, $file:literal) => {
        #[derive(Component, ExtractComponent, Clone, Copy, Default, ShaderType)]
        #[extract_app(RenderApp)]
        pub struct $t {
            p: Vec4,
        }
    };
}
post!(Fish, "fish.wesl");
post!(BlurH, "blur_h.wesl");
post!(BlurV, "blur_v.wesl");
post!(Tone, "tone.wesl");
// (in order on the camera they're on: the fisheye on the level's; the blur across, down, then the tone curve on the hands')
impl FullscreenMaterial for Fish {
    fn fragment_shader() -> ShaderRef {
        "embedded://bevyrender/fish.wesl".into()
    }
}
impl FullscreenMaterial for BlurH {
    fn fragment_shader() -> ShaderRef {
        "embedded://bevyrender/blur_h.wesl".into()
    }
}
impl FullscreenMaterial for BlurV {
    fn fragment_shader() -> ShaderRef {
        "embedded://bevyrender/blur_v.wesl".into()
    }
    fn schedule_configs(s: ScheduleConfigs<BoxedSystem>) -> ScheduleConfigs<BoxedSystem> {
        s.in_set(Core3dSystems::PostProcess).after(fullscreen_material_system::<BlurH>).before(tonemapping)
    }
}
impl FullscreenMaterial for Tone {
    fn fragment_shader() -> ShaderRef {
        "embedded://bevyrender/tone.wesl".into()
    }
    fn schedule_configs(s: ScheduleConfigs<BoxedSystem>) -> ScheduleConfigs<BoxedSystem> {
        s.in_set(Core3dSystems::PostProcess).after(fullscreen_material_system::<BlurV>).before(tonemapping)
    }
}

// ---- what the page sends ----

// The frame's stream of operations (js/bevyview.ts OP): each an opcode, then its numbers.
const OP_CAM: u32 = 1; // layer, world matrix (16), fov (deg, vertical), aspect, near, far, background (r g b, r < 0: none), fog (0 none, 1 linear, 2 exp², r g b, near or density, far), ambient (r g b), 0, the view's offset (three's setViewOffset: full width, height, x, y, width, height; 0 none)
const OP_ITEM: u32 = 2; // id, mesh, material, layer, flags (1 cast shadow, 2 receive shadow, 4 no culling), bounds (min xyz, max xyz), skin (0 none)
const OP_XFORM: u32 = 3; // id, world matrix (16)
const OP_VIS: u32 = 4; // id, visible
const OP_DROP: u32 = 5; // id
const OP_LIGHT: u32 = 6; // id, kind (1 point, 2 spot, 3 directional), layer, r g b, intensity, position xyz, direction xyz, distance, decay, angle, penumbra, shadow
const OP_LIGHT_DROP: u32 = 7; // id
const OP_JOINT: u32 = 8; // id, world matrix (16): a bone (js/bevyview.ts: three's bone's world matrix, as the skin's formula wants it)
const OP_JOINT_DROP: u32 = 9; // id
const OP_POST: u32 = 10; // the fisheye's strength (0 off), the frame's aspect, the blur's step across and down (uv; 0 off), the blur on the level's camera (1: a focused layer drawn sharp with the hands)
const HEAT_MAT: u32 = 15_000_000; // (the heat picture's materials, HEAT_MAT + 0..10: js/bevyview.ts)
const OP_VIEW: u32 = 13; // a view (js/render.ts drawView): the target's texture's id, its width, height, world matrix (16), fov, aspect, near, far
const OP_SCOPE: u32 = 12; // the scope's camera: on, world matrix (16), fov, near, far, the fog's stretch, thermal (its picture heat: src/thermal.rs) (the scope's camera, setup; its lens sh.wesl's pip program)
const OP_OUTLINE: u32 = 14; // the evidence outlines (src/outline.rs): on, three's res (x, y), the yellow's pulse, the blue's
const OUT_MAT: u32 = 15_000_100; // (the outline's materials, OUT_MAT + 0..=7: the walls' depth, the silhouette, the yellow bands, the blue: js/bevyview.ts)
const OP_PROBE: u32 = 15; // a room's reflection (src/probe.rs): the atlas tile (-1: none this frame), the face (0..5), where from (xyz)
const OP_STUDIO: u32 = 16; // a view of its own (js/bevyview.ts studio): its slot, width, height, orthographic (0/1), world matrix (16), its lens (fov, aspect, near, far; or half the width, half the height, near, far), background (r g b, r < 0 clear), ambient (r g b), its kind (Studio), the view's offset (6, as OP_CAM's), fog (6, as OP_CAM's)
const OP_NV: u32 = 11; // night vision (src/nv.rs Nv): on (0/1), then Nv's numbers in its order (44)

// ---- the light grid (js/lightgrid.ts; src/lightgrid.wesl): a standard material with the grid's light, every lit one ----

/// A lit material's own numbers: its flags (painted walls, grime, standard, kind) and its surface's defines (bumps, their depth,
/// the relief's turn, roughness in the normal map). The grid's own numbers are in the shared state image (LgState), not here.
#[derive(Clone, Copy, Default, Debug, PartialEq, Reflect, ShaderType)]
pub struct LgParams {
    flags: Vec4,
    fx: Vec4,
    clip: Vec4, // (a clipping plane in the view's frame: normal, constant; kept where it's positive; all 0 none)
    // (the drawing it's in, js/bevyview.ts ctx: the reflection (0 the room's, 1 the studio's, 2 none), the grid's light kept off (1: a
    // view that isn't the frame's, as three's LightGrid.on(false)), the studio's strength (envMapIntensity × the scene's))
    env: Vec4,
    // (the depth bias, done in the vertex shader (src/lgvert.wesl) so it's no pipeline of its own; plain (1): a material that isn't lit,
    // Bevy's own standard shading (src/lightgrid.wesl's first branch), so every material is this one kind)
    vx: Vec4,
}
#[derive(Asset, AsBindGroup, Reflect, Debug, Clone)]
pub struct Lg {
    #[uniform(100)]
    p: LgParams,
    #[texture(101)]
    #[sampler(102)]
    light: Handle<Image>,
    #[texture(103)]
    #[sampler(104)]
    dir: Handle<Image>,
    #[texture(105)]
    #[sampler(106)]
    paint: Handle<Image>,
    #[texture(107)]
    #[sampler(108)]
    ao: Handle<Image>,
    // the lamps (js/lightgrid.ts lgTop: each cell's four lamps by number, then the lamps), and the shared state (LgWrites: the people's capsules, the grid's numbers), read
    // texel by texel: the lamps' highlight and the people's shadows
    #[texture(109, sample_type = "float", filterable = false)]
    top: Handle<Image>,
    #[texture(110, sample_type = "float", filterable = false)]
    state: Handle<Image>,
    // the rooms' reflections (src/probe.rs: 4 × 3 tiles, 6 levels; which tile and the room's box in the state image)
    #[texture(111)]
    #[sampler(112)]
    env: Handle<Image>,
}

/// The grid as every lit material shares it, written in place on the GPU (write_grid), so no material's bind group is made again
/// when it changes: the state image (49 × 3 floats: the people's capsules' ends, rows 0 and 1 (a, its radius in w; b), column 48
/// how many (row 0) and the level's camera's near plane (row 1: the shader tells the level's drawing from the hands' by it, three's
/// lgLevel); row 2 the grid's numbers (grid, size, band, ao, misc, lamp: STATE_ROW's six texels)), and the grid's textures when
/// they're rewritten at the same size (a door opening: the light and direction every frame while it moves). Slots: 0..5 the
/// textures (light, direction, paint, occlusion, lamps), 5 the state.
#[derive(Clone)]
struct GridWrite {
    img: Handle<Image>,
    data: Arc<Vec<u8>>,
    w: u32,
    h: u32,
    bpp: u32,
    ver: u32,
}
#[derive(Resource, Clone, Default, ExtractResource)]
#[extract_app(RenderApp)]
struct LgWrites {
    w: [Option<GridWrite>; 6],
}
const CAPS_W: u32 = 49;
const STATE_H: u32 = 3;
const STATE_ROW: usize = 2;
/// Our meshes aren't compressed, so they need none of Bevy's per-mesh metadata (the AABB that decompresses positions). Bevy gives each
/// mesh that has it a uniform buffer of its own where there are no storage buffers (WebGL2), and then makes three bind groups for each
/// of those every frame (prepare_mesh_bind_groups): thousands a frame, about a sixth of the CPU in a level. With it cleared on the render
/// world's copy before the meshes are placed, every mesh draws with the fallback's one (the culling's bounds are the main world's).
fn no_mesh_metadata(mut ex: ResMut<bevy::render::render_asset::ExtractedAssets<bevy::render::mesh::RenderMesh>>, fb: Res<bevy::render::mesh::MeshMetadataFallbackMesh>) {
    let keep = fb.0.id();
    for (id, m) in ex.extracted.iter_mut() {
        if *id != keep {
            m.final_aabb = None;
        }
    }
}
/// A fog that never reaches anything: every camera has one (DistanceFog is a pipeline's shader def, so a camera with none would need
/// every material's pipelines again); a camera that has no fog has this (every_fog).
fn no_fog() -> DistanceFog {
    DistanceFog { color: Color::NONE, falloff: FogFalloff::Linear { start: 1.0e30, end: 2.0e30 }, ..default() }
}
fn every_fog(q: Query<Entity, (With<Camera3d>, Without<DistanceFog>)>, f: Query<Entity, (With<Camera3d>, Without<bevy::light::ShadowFilteringMethod>)>, mut cmd: Commands) {
    for e in &q {
        cmd.entity(e).insert(no_fog());
    }
    // (and the shadows read by the hardware's own 2×2 filter: Bevy's default (Castaño's 13 taps, per cascade) is most of a lit
    // shader's build on Windows (ANGLE's Direct3D compiler: ~15 of 17 s a program), for the weapon lights' shadows alone)
    for e in &f {
        cmd.entity(e).insert(bevy::light::ShadowFilteringMethod::Hardware2x2);
    }
}
fn write_grid(gw: Option<Res<LgWrites>>, images: Res<RenderAssets<GpuImage>>, queue: Res<RenderQueue>, mut last: Local<[u32; 6]>) {
    let Some(gw) = gw else { return };
    for (k, w) in gw.w.iter().enumerate() {
        let Some(w) = w else { continue };
        if w.ver == last[k] {
            continue;
        }
        let Some(gi) = images.get(w.img.id()) else { continue }; // (not on the GPU yet: the next frame)
        if gi.texture_descriptor.size.width != w.w || gi.texture_descriptor.size.height != w.h {
            continue; // (the image made again at another size since: it has its data)
        }
        queue.write_texture(
            TexelCopyTextureInfo { texture: &gi.texture, mip_level: 0, origin: Origin3d::ZERO, aspect: TextureAspect::All },
            &w.data,
            TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(w.w * w.bpp), rows_per_image: None },
            Extent3d { width: w.w, height: w.h, depth_or_array_layers: 1 },
        );
        last[k] = w.ver;
    }
}
impl MaterialExtension for Lg {
    fn vertex_shader() -> ShaderRef {
        "embedded://bevyrender/lgvert.wesl".into()
    }
    fn fragment_shader() -> ShaderRef {
        "embedded://bevyrender/lightgrid.wesl".into()
    }
}
type LgMat = ExtendedMaterial<StandardMaterial, Lg>;

/// A material as sent: three's standard material as Bevy's, or with the light grid.
#[derive(Clone)]
enum MatH {
    Std(Handle<StandardMaterial>),
    Lg(Handle<LgMat>, [Vec4; 5]),
    Sh(Handle<ShMat>), // (every other: src/sh.rs)
}

/// The grid's textures (light, direction, paint, occlusion, lamps), each one's size and format as made, and the state image and
/// its floats (LgWrites), the same for every lit material.
#[derive(Default)]
struct Grid {
    images: [Option<Handle<Image>>; 5],
    dims: [(u32, u32, u32); 5],
    state: Option<Handle<Image>>,
    st: Vec<f32>,
    vers: [u32; 6],
    writes: LgWrites,
}

#[derive(Default)]
struct Store {
    meshes: HashMap<u32, Handle<Mesh>>,
    mats: HashMap<u32, MatH>,
    grid: Grid,
    images: HashMap<u32, Handle<Image>>,
    items: HashMap<u32, Entity>,
    lights: HashMap<u32, (u32, Entity)>,
    joints: HashMap<u32, Entity>,
    skins: HashMap<u32, (Handle<SkinnedMeshInverseBindposes>, Vec<u32>)>,
    cams: Vec<Entity>, // (by layer: 0 the level, 1 the hands)
    heat_cam: Option<Entity>,
    scope_heat_cam: Option<Entity>, // (a thermal sight's: src/thermal.rs)
    probe_cam: Option<Entity>,      // (the rooms' reflections': src/probe.rs)
    probe: Option<ProbeImages>,
    heat_img: Handle<Image>,
    views: HashMap<u32, (Entity, Handle<Image>, bool)>, // (a view's camera, its image, asked for this frame)
    scope_cam: Option<Entity>,
    scope_img: Handle<Image>,
    white: Handle<Image>,
    want_nv: bool,
    msaa: Msaa, // (the sample count of every camera that can have one: Host::set_msaa; 4 unless the page asks, Msaa's default)
    out_cam: Option<Entity>,
    out_img: Handle<Image>,
    out_res: (f32, f32),
    studios: HashMap<u32, Studio>,
}
/// A view of its own (OP_STUDIO, studio_make): its camera into its image, its size, asked for this frame. Its kind: 0 a canvas's (a
/// scene on its layer, 20 + its slot, the picture as three's canvas has it, sRGB, read back to the page the frame it's drawn:
/// Readback on rb), 1 a texture's (the scene into an image the materials show, as three's render target has it: untoned light), 2
/// the level's for a canvas (layer 0, the level camera's fog and ambient, toned as the frame, read back).
struct Studio {
    cam: Entity,
    img: Handle<Image>,
    rb: Entity,
    size: (u32, u32),
    seen: bool,
}
/// The views' pictures as they come back (a frame or so after they're drawn): by the readback's entity, its slot; by slot, its bytes.
#[derive(Resource, Default)]
struct StudioPix {
    by_ent: HashMap<Entity, (u32, u32, u32)>, // (slot, width, height)
    out: HashMap<u32, Vec<u8>>,
    // (a slot's readbacks in order, by its readback's entity: how many started (a frame drawn with Readback on it), how many came
    // back, and which one is this request's (the next to start when it's asked): one from before it isn't its picture)
    started: HashMap<Entity, u32>,
    back: HashMap<Entity, u32>,
    want: HashMap<Entity, u32>,
}

#[wasm_bindgen]
pub struct Host {
    app: App,
    ready: bool,
    store: Store,
    size: (u32, u32),
}

/// A camera's sample count, and its depth readable while that's 1 (night vision's and a thermal sight's passes read it).
fn let_msaa(e: &mut EntityWorldMut, msaa: Msaa) {
    if e.get::<Msaa>() != Some(&msaa) {
        let du = if msaa == Msaa::Off { TextureUsages::RENDER_ATTACHMENT | TextureUsages::TEXTURE_BINDING } else { TextureUsages::RENDER_ATTACHMENT };
        e.insert((msaa, Camera3d { depth_texture_usages: du.into(), ..default() }));
    }
}

fn mat4(a: &[f32]) -> Mat4 {
    Mat4::from_cols_array(&<[f32; 16]>::try_from(&a[..16]).unwrap())
}
fn gt(a: &[f32]) -> GlobalTransform {
    GlobalTransform::from(Affine3A::from_mat4(mat4(a)))
}

#[wasm_bindgen]
impl Host {
    /// A renderer on the canvas (the page's, or an OffscreenCanvas in a worker), its drawing buffer w × h. Not ready to draw until
    /// `poll` says so.
    #[wasm_bindgen(constructor)]
    pub fn new(canvas: JsValue, w: u32, h: u32, webgpu: bool) -> Host {
        let off = canvas.is_instance_of::<web_sys::OffscreenCanvas>();
        let js: Box<JsValue> = Box::new(canvas);
        let ptr = NonNull::from(Box::leak(js)).cast::<c_void>();
        let mut app = App::new();
        app.add_plugins(
            DefaultPlugins
                .build()
                .disable::<TransformPlugin>()
                .disable::<bevy::post_process::PostProcessPlugin>() // (its MSAA writeback alone, below)
                .set(WindowPlugin {
                    primary_window: Some(Window { resolution: WindowResolution::new(w, h).with_scale_factor_override(1.0), ..default() }),
                    exit_condition: ExitCondition::DontExit,
                    close_when_requested: false,
                    ..default()
                })
                .set(RenderPlugin {
                    render_creation: RenderCreation::Automatic(Box::new(WgpuSettings {
                        backends: Some(if webgpu { Backends::BROWSER_WEBGPU } else { Backends::GL }),
                        ..default()
                    })),
                    ..default()
                })
                .add_after::<WindowPlugin>(CanvasPlugin(Mutex::new(Some(Canvas(ptr, off))))),
        );
        // (the hands' camera takes up the level's frame as the level's passes left it, multisampled or not: the writeback copies it back
        // into the multisampled texture the hands draw over; without it they drew over the level as it was before its outlines and fisheye)
        app.add_plugins(bevy::post_process::msaa_writeback::MsaaWritebackPlugin);
        // (Bevy's shadows module with the directional lights' left out, put in its place before it's read: src/shadows_lite.wesl)
        app.world().resource::<bevy::asset::io::embedded::EmbeddedAssetRegistry>().insert_asset(
            std::path::PathBuf::new(),
            std::path::Path::new("bevy_pbr/render/shadows.wesl"),
            include_bytes!("shadows_lite.wesl"),
        );
        app.add_plugins(MaterialPlugin::<LgMat>::default());
        app.add_plugins(ExtractResourcePlugin::<LgWrites>::default());
        app.add_systems(PostUpdate, every_fog);
        if let Some(ra) = app.get_sub_app_mut(RenderApp) {
            ra.add_systems(Render, write_grid.in_set(RenderSystems::PrepareResources));
            ra.add_systems(Render, no_mesh_metadata.in_set(RenderSystems::PrepareAssets).before(bevy::render::mesh::allocator::allocate_and_free_meshes));
        }
        app.add_plugins((
            FullscreenMaterialPlugin::<Fish>::default(),
            FullscreenMaterialPlugin::<BlurH>::default(),
            FullscreenMaterialPlugin::<BlurV>::default(),
            FullscreenMaterialPlugin::<Tone>::default(),
            NvPlugin,
            ThermalPlugin,
            ProbePlugin,
            OutlinePlugin,
            ShPlugin,
        ));
        bevy::asset::embedded_asset!(app, "fish.wesl");
        bevy::asset::embedded_asset!(app, "blur_h.wesl");
        bevy::asset::embedded_asset!(app, "blur_v.wesl");
        bevy::asset::embedded_asset!(app, "tone.wesl");
        bevy::asset::embedded_asset!(app, "lightgrid.wesl");
        bevy::asset::embedded_asset!(app, "lgvert.wesl");
        Host { app, ready: false, store: Store::default(), size: (w, h) }
    }

    /// True once the renderer has started (the GPU device is asynchronous in a page): call each frame until it is.
    pub fn poll(&mut self) -> bool {
        if self.ready {
            return true;
        }
        if self.app.plugins_state() == PluginsState::Ready {
            self.app.finish();
            self.app.cleanup();
            self.ready = true;
            self.setup();
        }
        self.ready
    }

    fn setup(&mut self) {
        let world = self.app.world_mut();
        // (a texture for a material's slot with none: white, clear)
        self.store.white = world.resource_mut::<Assets<Image>>().add(Image::new_fill(
            Extent3d { width: 1, height: 1, depth_or_array_layers: 1 },
            TextureDimension::D2,
            &[255, 255, 255, 0],
            TextureFormat::Rgba8Unorm,
            RenderAssetUsages::RENDER_WORLD,
        ));
        for layer in 0..2usize {
            let e = world
                .spawn((
                    Camera3d::default(), // (its depth readable while MSAA's off: night vision's distance reads it, src/nv.rs)
                    Camera {
                        order: layer as isize,
                        clear_color: if layer == 0 { ClearColorConfig::Custom(Color::BLACK) } else { ClearColorConfig::None },
                        ..default()
                    },
                    Projection::Perspective(PerspectiveProjection::default()),
                    self.store.msaa,
                    Hdr, // (the over-bright kept for the tone curve: a pass of its own, src/tone.wesl)
                    Tonemapping::None,
                    Exposure { ev100: -(1.2f32.log2()) }, // (exposure 1: three's lights' units as they are)
                    AmbientLight { color: Color::BLACK, brightness: 1.0, affects_lightmapped_meshes: true },
                    if layer == 0 { RenderLayers::from_layers(&[0, 5]) } else { RenderLayers::layer(layer) }, // (5: the screens showing a view, OP_VIEW)
                    GlobalTransform::IDENTITY,
                ))
                .id();
            if layer == 1 {
                world.entity_mut(e).insert(Tone { p: Vec4::ONE });
            }
            self.store.cams.push(e);
        }
        // the heat camera (night vision's thermal channel, src/nv.rs): the heat layer (3: the bodies and hot spots in their heat,
        // ShMat's heat program) into an image at half the size, from the level's camera's place; on while a thermal channel's down
        let (w, h) = self.size;
        let img = Image::new_target_texture(w.div_ceil(2).max(1), h.div_ceil(2).max(1), TextureFormat::Rgba16Float, None);
        let world = self.app.world_mut();
        let handle = world.resource_mut::<Assets<Image>>().add(img);
        let hc = world
            .spawn((
                Camera3d::default(),
                Camera { order: -1, is_active: false, clear_color: ClearColorConfig::Custom(Color::BLACK), ..default() },
                RenderTarget::Image(ImageRenderTarget { handle: handle.clone(), scale_factor: 1.0 }),
                Projection::Perspective(PerspectiveProjection::default()),
                Msaa::Off,
                Hdr,
                Tonemapping::None,
                RenderLayers::layer(3),
                GlobalTransform::IDENTITY,
            ))
            .id();
        world.insert_resource(HeatImage(handle.clone()));
        // (its materials: a tenth of warmth each, ids past the page's counter)
        for i in 0..=10u32 {
            let mut u = ShU::default();
            u.v[0].x = P_HEAT as f32;
            u.v[1].x = i as f32 / 10.0;
            let wh = self.store.white.clone();
            let m = ShMat { u, t0: wh.clone(), t1: wh.clone(), t2: wh.clone(), t3: wh, key: ShKey { prog: P_HEAT, depth_test: true, depth_write: true, ..default() }, bias: 0.0 };
            let m = world.resource_mut::<Assets<ShMat>>().add(m);
            self.store.mats.insert(HEAT_MAT + i, MatH::Sh(m));
        }
        self.store.heat_cam = Some(hc);
        // the scope's heat camera (a thermal sight: src/thermal.rs): the heat layer from the scope's place into an image the size of
        // the scope's, before the scope's camera, which lays it over the level's cold; on while the sight's thermal and looked through
        let simg_h = world.resource_mut::<Assets<Image>>().add(Image::new_target_texture(512, 512, TextureFormat::Rgba16Float, None));
        let shc = world
            .spawn((
                Camera3d::default(),
                Camera { order: -5, is_active: false, clear_color: ClearColorConfig::Custom(Color::BLACK), ..default() },
                RenderTarget::Image(ImageRenderTarget { handle: simg_h.clone(), scale_factor: 1.0 }),
                Projection::Perspective(PerspectiveProjection::default()),
                Msaa::Off,
                Hdr,
                Tonemapping::None,
                RenderLayers::layer(3),
                GlobalTransform::IDENTITY,
            ))
            .id();
        world.insert_resource(ScopeHeatImage(simg_h));
        self.store.scope_heat_cam = Some(shc);
        self.store.heat_img = handle;
        // the scope's camera: the level into an image for the lens, on while it's looked through (OP_SCOPE)
        let world = self.app.world_mut();
        let simg = world.resource_mut::<Assets<Image>>().add(Image::new_target_texture(512, 512, TextureFormat::Rgba16Float, None));
        let sc = world
            .spawn((
                Camera3d::default(), // (its depth read by a thermal sight's pass, src/thermal.rs, while MSAA's off then: Host::scope)
                Camera { order: -2, is_active: false, clear_color: ClearColorConfig::Custom(Color::BLACK), ..default() },
                RenderTarget::Image(ImageRenderTarget { handle: simg.clone(), scale_factor: 1.0 }),
                Projection::Perspective(PerspectiveProjection::default()),
                self.store.msaa, // (off while a thermal sight's up, whose pass reads its depth: Host::scope)
                Hdr,
                Tonemapping::None,
                Exposure { ev100: -(1.2f32.log2()) },
                RenderLayers::layer(0),
                GlobalTransform::IDENTITY,
            ))
            .id();
        self.store.scope_cam = Some(sc);
        // the probe camera (src/probe.rs, OP_PROBE): a face of a room's reflection a frame, the level alone (layer 7), from the room's
        // middle (three's CubeCamera: 0.05 to 80 m; a hair farther here, so the light grid's shader doesn't take it for the level's
        // camera and reflect the room in its own picture), at exposure 1 as the level's
        let face0 = self.probe_imgs().faces[0].clone();
        let world = self.app.world_mut();
        let pc = world
            .spawn((
                Camera3d::default(),
                Camera { order: -6, is_active: false, clear_color: ClearColorConfig::Custom(Color::BLACK), ..default() },
                RenderTarget::Image(ImageRenderTarget { handle: face0, scale_factor: 1.0 }),
                Projection::Perspective(PerspectiveProjection { fov: std::f32::consts::FRAC_PI_2, aspect_ratio: 1.0, near: 0.0501, far: 80.0, ..default() }),
                self.store.msaa, // (as every camera that draws the level: one set of pipelines, not one a sample count)
                Hdr,
                Tonemapping::None,
                Exposure { ev100: -(1.2f32.log2()) },
                RenderLayers::layer(7),
                GlobalTransform::IDENTITY,
            ))
            .id();
        self.store.probe_cam = Some(pc);
        let c0 = self.store.cams[0];
        world.entity_mut(c0).insert(ProbePack { tile: -1, studio: false });
        self.store.scope_img = simg;
        // the outline camera (src/outline.rs): the walls' depth and the outline's shells (layer 6) into an image at the frame's size,
        // from the level's camera's place; on while there's an outline (OP_OUTLINE), and the quad that lays it over the level
        let (w, h) = self.size;
        let world = self.app.world_mut();
        let mut oi = Image::new_target_texture(w.max(1), h.max(1), TextureFormat::Rgba16Float, None);
        oi.sampler = ImageSampler::nearest();
        let oimg = world.resource_mut::<Assets<Image>>().add(oi);
        let oc = world
            .spawn((
                Camera3d::default(),
                Camera { order: -4, is_active: false, clear_color: ClearColorConfig::Custom(Color::NONE), ..default() },
                RenderTarget::Image(ImageRenderTarget { handle: oimg.clone(), scale_factor: 1.0 }),
                Projection::Perspective(PerspectiveProjection::default()),
                Msaa::Off,
                Hdr,
                Tonemapping::None,
                RenderLayers::layer(6),
                GlobalTransform::IDENTITY,
            ))
            .id();
        let occ = world.resource_mut::<Assets<StandardMaterial>>().add(StandardMaterial { base_color: Color::NONE, unlit: true, fog_enabled: false, ..default() });
        self.store.mats.insert(OUT_MAT, MatH::Std(occ));
        // (OUT_MAT + 1: the silhouette, its channel b; + 2..4 the yellow's bands (r), + 5..7 the blue's (g): three's px and opacity)
        let bands = [(2.2, 1.0), (5.0, 0.42), (9.0, 0.16)];
        for k in 0..7u32 {
            let ((px, op), c) = if k == 0 { ((0.0, 1.0), Vec4::Z) } else { (bands[((k - 1) % 3) as usize], if k < 4 { Vec4::X } else { Vec4::Y }) };
            let mut u = ShU::default();
            u.v[0].x = P_OUT as f32;
            u.v[1] = Vec4::new(px, op, w as f32, h as f32);
            u.v[2] = c;
            let wh = self.store.white.clone();
            let m = ShMat { u, t0: wh.clone(), t1: wh.clone(), t2: wh.clone(), t3: wh, key: ShKey { prog: P_OUT, blend: 5, depth_test: true, depth_write: false, ..default() }, bias: 0.0 };
            let m = world.resource_mut::<Assets<ShMat>>().add(m);
            self.store.mats.insert(OUT_MAT + 1 + k, MatH::Sh(m));
        }
        world.insert_resource(OutlineImage(oimg.clone()));
        self.store.out_cam = Some(oc);
        self.store.out_img = oimg;
    }

    /// A scope's lens (src/sh.wesl's pip program): its numbers (a, eye, illum, poi: 16), and its reticle's and readout's textures (-1 none).
    pub fn pip_material(&mut self, id: u32, p: &[f32], maps: &[i32]) {
        let v = |o: usize| Vec4::new(p[o], p[o + 1], p[o + 2], p[o + 3]);
        let tex = |i: i32| if i < 0 { None } else { self.store.images.get(&(i as u32)).cloned() };
        let mut u = ShU::default();
        u.v[0].x = P_PIP as f32;
        for k in 0..4 {
            u.v[1 + k] = v(k * 4);
        }
        let wh = self.store.white.clone();
        let m = ShMat {
            u,
            t0: self.store.scope_img.clone(),
            t1: tex(maps[0]).unwrap_or(wh.clone()),
            t2: tex(maps[1]).unwrap_or(wh.clone()),
            t3: wh,
            key: ShKey { prog: P_PIP, depth_test: true, depth_write: true, ..default() },
            bias: 0.0,
        };
        self.put_sh(id, m);
    }

    /// A view's target (js/bevyview.ts view): an image of its size, standing for the target's texture (its id) in the materials that
    /// show it, and a camera of its own on the level into it (OP_VIEW moves it and turns it on). Made before those materials are sent.
    pub fn view_target(&mut self, id: u32, w: u32, h: u32) {
        let (w, h) = (w.max(1), h.max(1));
        let world = self.app.world_mut();
        if let Some((_, img, _)) = self.store.views.get(&id) {
            if let Some(mut im) = world.resource_mut::<Assets<Image>>().get_mut(img) {
                if im.width() != w || im.height() != h {
                    im.resize(Extent3d { width: w, height: h, depth_or_array_layers: 1 });
                }
            }
            return;
        }
        let img = world.resource_mut::<Assets<Image>>().add(Image::new_target_texture(w, h, TextureFormat::Rgba16Float, None));
        let e = world
            .spawn((
                Camera3d::default(),
                Camera { order: -3, is_active: false, clear_color: ClearColorConfig::Custom(Color::BLACK), ..default() },
                RenderTarget::Image(ImageRenderTarget { handle: img.clone(), scale_factor: 1.0 }),
                Projection::Perspective(PerspectiveProjection::default()),
                self.store.msaa,
                Hdr,
                Tonemapping::None,
                Exposure { ev100: -(1.2f32.log2()) },
                RenderLayers::layer(0),
                GlobalTransform::IDENTITY,
            ))
            .id();
        self.store.images.insert(id, img.clone());
        self.store.views.insert(id, (e, img, false));
    }

    /// A view of its own this frame (OP_STUDIO): its camera made the first time (on its layer, 20 + its slot, into an image of its size,
    /// sRGB as three's canvas has it, its edges smoothed as three's antialias), its image the size asked, where it is, its lens, its
    /// background (none: clear, the page under it) and its ambient; read back once drawn (studio_pixels).
    fn studio(&mut self, a: &[f32]) {
        let slot = a[0] as u32;
        let (w, h) = ((a[1] as u32).max(1), (a[2] as u32).max(1));
        let kind = a[30] as u32;
        self.studio_make(slot, kind, 0, w, h);
        let world = self.app.world_mut();
        let st = self.store.studios.get_mut(&slot).unwrap();
        if st.size != (w, h) {
            st.size = (w, h);
            if let Some(mut im) = world.resource_mut::<Assets<Image>>().get_mut(&st.img) {
                im.resize(Extent3d { width: w, height: h, depth_or_array_layers: 1 });
            }
        }
        st.seen = true;
        let proj = if a[3] > 0.5 {
            Projection::Orthographic(OrthographicProjection {
                near: a[22],
                far: a[23],
                scaling_mode: bevy::camera::ScalingMode::Fixed { width: a[20] * 2.0, height: a[21] * 2.0 },
                ..OrthographicProjection::default_3d()
            })
        } else {
            Projection::Perspective(PerspectiveProjection { fov: a[20].to_radians(), aspect_ratio: a[21], near: a[22], far: a[23], ..default() })
        };
        let clear = if a[24] < 0.0 { Color::NONE } else { Color::linear_rgb(a[24], a[25], a[26]) };
        let sub = if a[31] > 0.0 { Some(SubCameraView { full_size: UVec2::new(a[31] as u32, a[32] as u32), offset: Vec2::new(a[33], a[34]), size: UVec2::new(a[35] as u32, a[36] as u32) }) } else { None };
        let (cam, rb, img) = (st.cam, st.rb, st.img.clone());
        let mut ce = world.entity_mut(cam);
        ce.insert((gt(&a[4..20]), proj));
        if let Some(mut c) = ce.get_mut::<Camera>() {
            if c.sub_camera_view != sub {
                c.sub_camera_view = sub;
            }
        }
        if kind == 2 {
            self.follow_level(cam, 1.0);
        } else {
            ce.insert(AmbientLight { color: Color::linear_rgb(a[27], a[28], a[29]), brightness: 1.0, affects_lightmapped_meshes: true });
            if let Some(mut c) = ce.get_mut::<Camera>() {
                c.clear_color = ClearColorConfig::Custom(clear);
            }
            if a[37] != 0.0 {
                let falloff = if a[37] == 2.0 { FogFalloff::ExponentialSquared { density: a[41] } } else { FogFalloff::Linear { start: a[41], end: a[42] } };
                ce.insert(DistanceFog { color: Color::linear_rgb(a[38], a[39], a[40]), falloff, ..default() });
            } else {
                ce.insert(no_fog());
            }
        }
        if kind != 1 {
            let world = self.app.world_mut();
            world.entity_mut(rb).insert(Readback::texture(img));
            let mut px = world.resource_mut::<StudioPix>();
            px.by_ent.insert(rb, (slot, w, h));
            px.out.remove(&slot); // (a picture from before this one's not it)
            let next = px.started.get(&rb).copied().unwrap_or(0) + 1;
            px.want.insert(rb, next);
        }
    }

    /// A view of its own made (studio, OP_STUDIO): its camera and image, the first time its slot's drawn (a texture's (kind 1) sooner,
    /// so the materials that show it, sent before, find its image as the texture's id `tex`).
    pub fn studio_make(&mut self, slot: u32, kind: u32, tex: u32, w: u32, h: u32) {
        let (w, h) = (w.max(1), h.max(1));
        if let Some(st) = self.store.studios.get(&slot) {
            if kind == 1 && tex != 0 {
                self.store.images.insert(tex, st.img.clone());
            }
            return;
        }
        let world = self.app.world_mut();
        let mut im = Image::new_target_texture(w, h, if kind == 1 { TextureFormat::Rgba16Float } else { TextureFormat::Rgba8UnormSrgb }, None);
        im.texture_descriptor.usage |= TextureUsages::COPY_SRC;
        let img = world.resource_mut::<Assets<Image>>().add(im);
        let cam = world
            .spawn((
                Camera3d::default(),
                Camera { order: -20 - slot as isize, is_active: false, clear_color: ClearColorConfig::Custom(Color::NONE), ..default() },
                RenderTarget::Image(ImageRenderTarget { handle: img.clone(), scale_factor: 1.0 }),
                Projection::Perspective(PerspectiveProjection::default()),
                self.store.msaa,
                Tonemapping::None,
                Exposure { ev100: -(1.2f32.log2()) },
                AmbientLight { color: Color::BLACK, brightness: 1.0, affects_lightmapped_meshes: true },
                if kind == 2 { RenderLayers::layer(0) } else { RenderLayers::layer(20 + slot as usize) },
                GlobalTransform::IDENTITY,
            ))
            .id();
        if kind != 0 {
            world.entity_mut(cam).insert(Hdr); // (light as it is: a texture's untoned, the level's toned as the frame is)
        }
        if kind == 2 {
            world.entity_mut(cam).insert(Tone { p: Vec4::ONE });
        }
        let rb = world.spawn_empty().id();
        if !world.contains_resource::<StudioPix>() {
            world.init_resource::<StudioPix>();
            world.add_observer(|ev: On<ReadbackComplete>, mut px: ResMut<StudioPix>, mut cmd: Commands| {
                let Some(&(slot, w, h)) = px.by_ent.get(&ev.entity) else { return };
                let n = { let b = px.back.entry(ev.entity).or_insert(0); *b += 1; *b };
                if n < px.want.get(&ev.entity).copied().unwrap_or(0) { return; } // (one asked for before this request: the slot's last picture)
                // (one picture a request: Readback reads every frame it's on, and a later frame's would be whatever the slot drew
                // next (the next icon's gun, or a size that's not this one's): studio puts it back for the next)
                cmd.entity(ev.entity).remove::<Readback>();
                // (the rows as read: each padded to 256 bytes)
                let row = (w * 4) as usize;
                let stride = row.div_ceil(256) * 256;
                if ev.data.len() < stride * (h as usize - 1) + row {
                    return;
                }
                let mut out = Vec::with_capacity(row * h as usize);
                for y in 0..h as usize {
                    out.extend_from_slice(&ev.data[y * stride..y * stride + row]);
                }
                px.out.insert(slot, out);
            });
        }
        if kind == 1 && tex != 0 {
            self.store.images.insert(tex, img.clone());
        }
        self.store.studios.insert(slot, Studio { cam, img, rb, size: (w, h), seen: false });
    }

    /// A view of its own's picture, when one's come back since last asked (RGBA, sRGB, its rows top first), or nothing (empty).
    /// What the pipeline cache holds (a debug readout: docs/bevy-render.md's pipelines): one line a render pipeline, tab-separated:
    /// its label, its state, the samples, the cull, depth compare and write, the blend, the target format, the vertex buffers'
    /// attributes, and the shader defs (vertex's and fragment's together, sorted).
    pub fn pipeline_report(&mut self) -> String {
        use bevy::render::render_resource::{CachedPipelineState, PipelineCache, PipelineDescriptor};
        let Some(ra) = self.app.get_sub_app(RenderApp) else { return String::new() };
        let pc = ra.world().resource::<PipelineCache>();
        let mut out = String::new();
        for cp in pc.pipelines() {
            let PipelineDescriptor::RenderPipelineDescriptor(d) = &cp.descriptor else { continue };
            let st = match &cp.state { CachedPipelineState::Ok(_) => "ok", CachedPipelineState::Err(_) => "err", _ => "wait" };
            let mut defs: Vec<String> = d.vertex.shader_defs.iter().chain(d.fragment.iter().flat_map(|f| f.shader_defs.iter())).map(|v| format!("{v:?}")).collect();
            defs.sort(); defs.dedup();
            let attrs: Vec<String> = d.vertex.buffers.iter().map(|b| b.attributes.iter().map(|a| format!("{}", a.shader_location)).collect::<Vec<_>>().join(".")).collect();
            let tgt = d.fragment.as_ref().and_then(|f| f.targets.first().cloned().flatten());
            out.push_str(&format!("{}\t{}\t{}\t{:?}\t{:?}\t{:?}\t{:?}\t{}\t{}\n",
                d.label.as_deref().unwrap_or("?"), st, d.multisample.count, d.primitive.cull_mode,
                d.depth_stencil.as_ref().map(|z| (z.depth_compare, z.depth_write_enabled)), tgt.as_ref().and_then(|t| t.blend), tgt.map(|t| t.format),
                attrs.join("|"), defs.join(" ")));
            out.pop();
            let lay: Vec<String> = d.layout.iter().map(|l| format!("{}:{}", l.label, l.entries.len())).collect();
            out.push_str(&format!("\t{:?}\t{}\t{:?}\n", d.depth_stencil.as_ref().map(|z| (z.bias.constant, z.bias.slope_scale)), lay.join(","), d.vertex.shader));
        }
        out
    }

    pub fn studio_pixels(&mut self, slot: u32) -> Vec<u8> {
        self.app.world_mut().get_resource_mut::<StudioPix>().and_then(|mut p| p.out.remove(&slot)).unwrap_or_default()
    }

    /// A view's camera this frame (OP_VIEW): where it is, its lens; the level camera's fog and ambient.
    fn view(&mut self, a: &[f32]) {
        let id = a[0] as u32;
        let Some(v) = self.store.views.get_mut(&id) else { return };
        v.2 = true;
        let e = v.0;
        self.app.world_mut().entity_mut(e).insert((gt(&a[3..19]), Projection::Perspective(PerspectiveProjection { fov: a[19].to_radians(), aspect_ratio: a[20], near: a[21], far: a[22], ..default() })));
        self.follow_level(e, 1.0);
    }

    /// The evidence outlines this frame (OP_OUTLINE: src/outline.rs): the outline camera and the pass that lays its picture over the
    /// level (Outline, on the level's camera) on or off; three's res for the bands' push (their materials told when it changes); the yellow's pulse, the blue's.
    fn outline(&mut self, a: &[f32]) {
        let on = a[0] > 0.0;
        let world = self.app.world_mut();
        if let Some(oc) = self.store.out_cam {
            if let Some(mut cam) = world.entity_mut(oc).get_mut::<Camera>() {
                if cam.is_active != on { cam.is_active = on; }
            }
        }
        if !on {
            let c0 = self.store.cams[0];
            world.entity_mut(c0).remove::<Outline>();
            return;
        }
        if self.store.out_res != (a[1], a[2]) {
            self.store.out_res = (a[1], a[2]);
            let hs: Vec<Handle<ShMat>> = (1..8).filter_map(|k| if let Some(MatH::Sh(h)) = self.store.mats.get(&(OUT_MAT + k)) { Some(h.clone()) } else { None }).collect();
            let mut mats = world.resource_mut::<Assets<ShMat>>();
            for h in hs {
                if let Some(mut m) = mats.get_mut(h.id()) {
                    m.u.v[1].z = a[1];
                    m.u.v[1].w = a[2];
                }
            }
        }
        let c0 = self.store.cams[0];
        world.entity_mut(c0).insert(Outline { p: Vec4::new(a[3], a[4], 0.0, 0.0) });
    }

    /// A camera of the module's own takes the level camera's fog (its linear range stretched by k), ambient and background.
    fn follow_level(&mut self, e: Entity, k: f32) {
        let c0 = self.store.cams[0];
        let world = self.app.world_mut();
        let fog = world.get::<DistanceFog>(c0).cloned();
        let amb = world.get::<AmbientLight>(c0).cloned();
        let clear = world.get::<Camera>(c0).map(|c| c.clear_color.clone());
        let mut em = world.entity_mut(e);
        if let (Some(mut cam), Some(c)) = (em.get_mut::<Camera>(), clear) {
            cam.clear_color = c;
        }
        match fog {
            Some(mut f) => {
                if let FogFalloff::Linear { start, end } = &mut f.falloff {
                    *start *= k;
                    *end *= k;
                }
                em.insert(f);
            }
            None => {
                em.insert(no_fog());
            }
        }
        if let Some(amb) = amb {
            em.insert(amb);
        }
    }

    /// The sample count (1, 2 or 4: js/bevyview.ts, ?msaa=) of every camera that draws the level or a studio's scene, the same
    /// for all so their materials need one set of pipelines.
    pub fn set_msaa(&mut self, n: u32) {
        self.store.msaa = match n {
            0 | 1 => Msaa::Off,
            2 => Msaa::Sample2,
            _ => Msaa::Sample4,
        };
        let msaa = self.store.msaa;
        let mut cams: Vec<Entity> = self.store.views.values().map(|v| v.0).collect();
        cams.extend(self.store.probe_cam);
        cams.extend(self.store.scope_cam);
        cams.extend(self.store.studios.values().map(|st| st.cam));
        let world = self.app.world_mut();
        for c in cams {
            if let Ok(mut e) = world.get_entity_mut(c) {
                let_msaa(&mut e, msaa);
            }
        }
    }

    /// The scope's camera (OP_SCOPE): on, its world matrix, fov (deg), near, far, the fog's stretch.
    fn scope(&mut self, a: &[f32]) {
        let Some(sc) = self.store.scope_cam else { return };
        let on = a[0] > 0.0;
        let world = self.app.world_mut();
        let mut e = world.entity_mut(sc);
        if let Some(mut cam) = e.get_mut::<Camera>() {
            if cam.is_active != on {
                cam.is_active = on;
            }
        }
        // (a thermal sight: its picture heat, src/thermal.rs; the scope's heat camera on with it, from the same place)
        let thermal = on && a[21] > 0.5;
        let tf = gt(&a[1..17]);
        let proj = Projection::Perspective(PerspectiveProjection { fov: a[17].to_radians(), aspect_ratio: 1.0, near: a[18], far: a[19], ..default() });
        // (multisampled as the level's, but not while a thermal sight's up: its pass reads the depth, and a multisampled texture
        // that's sampled is one WebGL2 can't make, glow panics)
        let_msaa(&mut e, if thermal { Msaa::Off } else { self.store.msaa });
        if thermal {
            e.insert(ThScope { world: tf.to_matrix(), p: Vec4::new(a[18], (a[17].to_radians() * 0.5).tan(), 1.0 / 512.0, 1.0 / 512.0) });
        } else {
            e.remove::<ThScope>();
        }
        if let Some(shc) = self.store.scope_heat_cam {
            let mut h = world.entity_mut(shc);
            if let Some(mut cam) = h.get_mut::<Camera>() {
                if cam.is_active != thermal {
                    cam.is_active = thermal;
                }
            }
            if thermal {
                h.insert((tf, proj.clone()));
            }
        }
        if !on {
            return;
        }
        let mut e = world.entity_mut(sc);
        e.insert((tf, proj));
        self.follow_level(sc, a[20]);
    }


    /// The drawing buffer's size changed.
    pub fn resize(&mut self, w: u32, h: u32) {
        if self.size == (w, h) {
            return;
        }
        self.size = (w, h);
        let world = self.app.world_mut();
        if let Some(mut img) = world.resource_mut::<Assets<Image>>().get_mut(&self.store.heat_img) {
            img.resize(Extent3d { width: w.div_ceil(2).max(1), height: h.div_ceil(2).max(1), depth_or_array_layers: 1 });
        }
        if let Some(mut img) = world.resource_mut::<Assets<Image>>().get_mut(&self.store.out_img) {
            img.resize(Extent3d { width: w.max(1), height: h.max(1), depth_or_array_layers: 1 });
        }
        let mut q = world.query_filtered::<&mut Window, With<PrimaryWindow>>();
        if let Ok(mut win) = q.single_mut(world) {
            win.resolution.set_physical_resolution(w, h);
        }
    }

    /// A mesh (key: the page's, per geometry, group and the attributes it was asked with): triangles, positions and the rest as
    /// three has them, unpacked to floats. Again with the same key: replaced.
    #[allow(clippy::too_many_arguments)]
    pub fn mesh(
        &mut self,
        key: u32,
        pos: Vec<f32>,
        nrm: Option<Vec<f32>>,
        uv: Option<Vec<f32>>,
        uv1: Option<Vec<f32>>,
        col: Option<Vec<f32>>,
        idx: Option<Vec<u32>>,
        tangents: bool,
        joints: Option<Vec<f32>>,
        weights: Option<Vec<f32>>,
    ) {
        let v3 = |a: &[f32]| a.chunks_exact(3).map(|c| [c[0], c[1], c[2]]).collect::<Vec<[f32; 3]>>();
        let v2 = |a: &[f32]| a.chunks_exact(2).map(|c| [c[0], c[1]]).collect::<Vec<[f32; 2]>>();
        let mut m = Mesh::new(PrimitiveTopology::TriangleList, RenderAssetUsages::RENDER_WORLD);
        m.insert_attribute(Mesh::ATTRIBUTE_POSITION, v3(&pos));
        if let Some(i) = idx {
            m.insert_indices(Indices::U32(i));
        }
        match nrm {
            Some(n) => m.insert_attribute(Mesh::ATTRIBUTE_NORMAL, v3(&n)),
            None => m.compute_normals(),
        }
        // (every mesh with uvs and colours: none is zeros, white (the shading's the same), so meshes are one vertex layout, not four,
        // and the pipelines with them)
        let nv = pos.len() / 3;
        match uv {
            Some(u) => m.insert_attribute(Mesh::ATTRIBUTE_UV_0, v2(&u)),
            None => m.insert_attribute(Mesh::ATTRIBUTE_UV_0, vec![[0.0f32, 0.0]; nv]),
        }
        if let Some(u) = uv1 {
            m.insert_attribute(Mesh::ATTRIBUTE_UV_1, v2(&u));
        }
        match col {
            Some(c) => m.insert_attribute(Mesh::ATTRIBUTE_COLOR, c.chunks_exact(4).map(|c| [c[0], c[1], c[2], c[3]]).collect::<Vec<[f32; 4]>>()),
            None => m.insert_attribute(Mesh::ATTRIBUTE_COLOR, vec![[1.0f32; 4]; nv]),
        }
        if let (Some(j), Some(w)) = (joints, weights) {
            m.insert_attribute(Mesh::ATTRIBUTE_JOINT_INDEX, VertexAttributeValues::Uint16x4(j.chunks_exact(4).map(|c| [c[0] as u16, c[1] as u16, c[2] as u16, c[3] as u16]).collect()));
            m.insert_attribute(Mesh::ATTRIBUTE_JOINT_WEIGHT, w.chunks_exact(4).map(|c| [c[0], c[1], c[2], c[3]]).collect::<Vec<[f32; 4]>>());
        }
        if tangents && m.attribute(Mesh::ATTRIBUTE_UV_0).is_some() {
            if let Err(e) = m.generate_tangents() {
                warn!("mesh {key}: no tangents ({e})");
            }
        }
        let mut meshes = self.app.world_mut().resource_mut::<Assets<Mesh>>();
        match self.store.meshes.get(&key) {
            Some(h) => {
                let _ = meshes.insert(h.id(), m);
            }
            None => {
                let h = meshes.add(m);
                self.store.meshes.insert(key, h);
            }
        }
    }
    /// A sprite's, points' or lines' mesh (src/sh.wesl's fx program draws it): positions, uv (a point's corner), colours (RGBA), and the topology (0
    /// triangles, 1 line list, 2 line strip); every vertex has all three.
    pub fn fx_mesh(&mut self, key: u32, topo: u32, pos: Vec<f32>, uv: Vec<f32>, col: Vec<f32>, idx: Option<Vec<u32>>) {
        let t = match topo { 1 => PrimitiveTopology::LineList, 2 => PrimitiveTopology::LineStrip, _ => PrimitiveTopology::TriangleList };
        let mut m = Mesh::new(t, RenderAssetUsages::RENDER_WORLD);
        m.insert_attribute(Mesh::ATTRIBUTE_POSITION, pos.chunks_exact(3).map(|c| [c[0], c[1], c[2]]).collect::<Vec<[f32; 3]>>());
        m.insert_attribute(Mesh::ATTRIBUTE_UV_0, uv.chunks_exact(2).map(|c| [c[0], c[1]]).collect::<Vec<[f32; 2]>>());
        m.insert_attribute(Mesh::ATTRIBUTE_COLOR, col.chunks_exact(4).map(|c| [c[0], c[1], c[2], c[3]]).collect::<Vec<[f32; 4]>>());
        if let Some(i) = idx {
            m.insert_indices(Indices::U32(i));
        }
        let mut meshes = self.app.world_mut().resource_mut::<Assets<Mesh>>();
        match self.store.meshes.get(&key) {
            Some(h) => {
                let _ = meshes.insert(h.id(), m);
            }
            None => {
                let h = meshes.add(m);
                self.store.meshes.insert(key, h);
            }
        }
    }

    /// A sprite's, points' or lines' material (src/sh.wesl's fx program): its numbers (colour, a, b, the map's rows: 20), then the blending (0 none, 1 normal, 3
    /// additive), depth test, depth write, side; the map's texture id (-1 none).
    pub fn fx_material(&mut self, id: u32, p: &[f32], map: i32) {
        let v = |o: usize| Vec4::new(p[o], p[o + 1], p[o + 2], p[o + 3]);
        let key = ShKey { prog: P_FX, blend: p[20] as u8, depth_test: p[21] > 0.5, depth_write: p[22] > 0.5, side: p[23] as u8, vcol: false, lines: true };
        let map = if map < 0 { None } else { self.store.images.get(&(map as u32)).cloned() };
        let mut u = ShU::default();
        u.v[0].x = P_FX as f32;
        for k in 0..5 {
            u.v[1 + k] = v(k * 4);
        }
        let wh = self.store.white.clone();
        let m = ShMat { u, t0: map.unwrap_or(wh.clone()), t1: wh.clone(), t2: wh.clone(), t3: wh, key, bias: 0.0 };
        self.put_sh(id, m);
    }

    /// One of the game's own shaders, ported (src/sh.rs, src/sh.wesl): its 16 vec4s (v[0].x the program), its four textures (-1:
    /// none) and k: blend (0 none, 1 normal, 3 additive, 4 premultiplied), depth test, depth write, side, vertex colours, sort bias, lines (an fx_mesh).
    pub fn sh_material(&mut self, id: u32, p: &[f32], maps: &[i32], k: &[f32]) {
        let mut u = ShU::default();
        for i in 0..16 {
            u.v[i] = Vec4::new(p[i * 4], p[i * 4 + 1], p[i * 4 + 2], p[i * 4 + 3]);
        }
        let tex = |i: i32| if i == -3 { Some(self.store.scope_img.clone()) } else if i < 0 { None } else { self.store.images.get(&(i as u32)).cloned() }; // (-3: the scope camera's picture)
        let w = self.store.white.clone();
        let key = ShKey { prog: p[0] as u8, blend: k[0] as u8, depth_test: k[1] > 0.5, depth_write: k[2] > 0.5, side: k[3] as u8, vcol: k[4] > 0.5, lines: k[6] > 0.5 };
        let m = ShMat {
            u,
            t0: tex(maps[0]).unwrap_or(w.clone()),
            t1: tex(maps[1]).unwrap_or(w.clone()),
            t2: tex(maps[2]).unwrap_or(w.clone()),
            t3: tex(maps[3]).unwrap_or(w),
            key,
            bias: k[5],
        };
        self.put_sh(id, m);
    }
    /// A material of src/sh.rs's under the page's id: made, or the one there replaced.
    fn put_sh(&mut self, id: u32, m: ShMat) {
        let mut mats = self.app.world_mut().resource_mut::<Assets<ShMat>>();
        match self.store.mats.get(&id) {
            Some(MatH::Sh(h)) => {
                let _ = mats.insert(h.id(), m);
            }
            _ => {
                let h = mats.add(m);
                self.store.mats.insert(id, MatH::Sh(h));
            }
        }
    }

    pub fn drop_mesh(&mut self, key: u32) {
        self.store.meshes.remove(&key);
    }

    /// A texture: w × h RGBA8 rows (already the right way up), sRGB or not, wrap (0 repeat, 1 clamp, 2 mirror) and filter
    /// (0 nearest, 1 linear), mipmapped here if asked.
    #[allow(clippy::too_many_arguments)]
    pub fn texture(&mut self, id: u32, w: u32, h: u32, data: Vec<u8>, srgb: bool, wrap_s: u32, wrap_t: u32, mag: u32, min: u32, mips: bool) {
        let mut levels = 1u32;
        let mut all = data;
        if mips && w > 1 && h > 1 {
            let (mut lw, mut lh, mut off) = (w, h, 0usize);
            while lw > 1 || lh > 1 {
                let (nw, nh) = ((lw / 2).max(1), (lh / 2).max(1));
                let mut next = vec![0u8; (nw * nh * 4) as usize];
                for y in 0..nh {
                    for x in 0..nw {
                        for c in 0..4 {
                            let mut s = 0u32;
                            for (dx, dy) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
                                let sx = (x * 2 + dx).min(lw - 1);
                                let sy = (y * 2 + dy).min(lh - 1);
                                s += all[off + ((sy * lw + sx) * 4 + c) as usize] as u32;
                            }
                            next[((y * nw + x) * 4 + c) as usize] = ((s + 2) / 4) as u8;
                        }
                    }
                }
                off = all.len();
                all.extend_from_slice(&next);
                lw = nw;
                lh = nh;
                levels += 1;
            }
        }
        let fmt = if srgb { TextureFormat::Rgba8UnormSrgb } else { TextureFormat::Rgba8Unorm };
        let mut img = Image::new(Extent3d { width: w, height: h, depth_or_array_layers: 1 }, TextureDimension::D2, all, fmt, RenderAssetUsages::RENDER_WORLD);
        img.texture_descriptor.mip_level_count = levels;
        let wrap = |m: u32| match m {
            1 => ImageAddressMode::ClampToEdge,
            2 => ImageAddressMode::MirrorRepeat,
            _ => ImageAddressMode::Repeat,
        };
        let filt = |f: u32| if f == 0 { ImageFilterMode::Nearest } else { ImageFilterMode::Linear };
        img.sampler = ImageSampler::Descriptor(ImageSamplerDescriptor {
            address_mode_u: wrap(wrap_s),
            address_mode_v: wrap(wrap_t),
            mag_filter: filt(mag),
            min_filter: filt(min),
            mipmap_filter: if levels > 1 { filt(min) } else { ImageFilterMode::Nearest },
            anisotropy_clamp: if levels > 1 && min == 1 && mag == 1 { 4 } else { 1 },
            ..default()
        });
        let mut images = self.app.world_mut().resource_mut::<Assets<Image>>();
        match self.store.images.get(&id) {
            Some(hd) => {
                let _ = images.insert(hd.id(), img);
            }
            None => {
                let hd = images.add(img);
                self.store.images.insert(id, hd);
            }
        }
    }
    pub fn drop_texture(&mut self, id: u32) {
        self.store.images.remove(&id);
    }

    /// A material (js/bevyview.ts matParams): p = colour r g b, opacity, emissive r g b, roughness, metalness, alpha mode
    /// (0 opaque, 1 blend, 2 mask, 3 add), alpha cutoff, sides (0 front, 1 both, 2 back), unlit, fog, depth bias, normal map y
    /// flipped, uv transform (6: a b c d e f, three's 3×3 rows' first two), emissive's texture's and the rest's channel (uv1);
    /// maps: colour, emissive, roughness-metalness, normal, occlusion (texture ids, -1 none).
    pub fn material(&mut self, id: u32, p: &[f32], maps: &[i32]) {
        let lit = p.len() > 23 && p[23] != 0.0;
        let tex = |i: i32| if i < 0 { None } else { self.store.images.get(&(i as u32)).cloned() };
        let alpha = match p[9] as u32 {
            1 => AlphaMode::Blend,
            2 => AlphaMode::Mask(p[10]),
            3 => AlphaMode::Add,
            _ => AlphaMode::Opaque,
        };
        let sides = p[11] as u32;
        // (three's uv transform, a 3×3 in rows [a b c; d e f; 0 0 1], as Bevy's: columns (a d) (b e), translation (c f))
        let uvt = bevy::math::Affine2::from_cols_array(&[p[17], p[20], p[18], p[21], p[19], p[22]]);
        let m = StandardMaterial {
            base_color: Color::linear_rgba(p[0], p[1], p[2], p[3]),
            emissive: LinearRgba::rgb(p[4], p[5], p[6]),
            perceptual_roughness: p[7],
            metallic: p[8],
            alpha_mode: alpha,
            double_sided: sides == 1,
            cull_mode: match sides {
                1 => None,
                2 => Some(Face::Front),
                _ => Some(Face::Back),
            },
            unlit: p[12] != 0.0,
            fog_enabled: p[13] != 0.0,
            depth_bias: 0.0, // (in the vertex shader: LgParams vx)
            flip_normal_map_y: p[15] != 0.0,
            base_color_texture: tex(maps[0]),
            emissive_texture: tex(maps[1]),
            metallic_roughness_texture: tex(maps[2]),
            normal_map_texture: tex(maps[3]),
            occlusion_texture: tex(maps[4]),
            occlusion_channel: if p[16] != 0.0 { bevy::mesh::UvChannel::Uv1 } else { bevy::mesh::UvChannel::Uv0 },
            uv_transform: uvt,
            reflectance: 0.5,
            ..default()
        };
        // (every material the one kind, the light grid's, so each pass's pipelines are as few as can be: one that isn't lit is plain,
        // Bevy's standard shading in the same shader)
        let g = |i: usize| p.get(i).copied().unwrap_or(0.0);
        // (w: the kind: 0 lit, 1 pbrVertex, 2 rockLit; then bumps a metre, their depth, the relief's turn, the roughness in the normal map)
        let flags = if lit {
            [Vec4::new(p[24], p[25], p[26], g(27)), Vec4::new(g(28), g(29), g(30), g(31)), Vec4::new(g(32), g(33), g(34), g(35)), Vec4::new(g(36), g(37), g(38), g(39)), Vec4::new(p[14], 0.0, 0.0, 0.0)]
        } else {
            [Vec4::ZERO, Vec4::ZERO, Vec4::ZERO, Vec4::new(2.0, 1.0, 0.0, 0.0), Vec4::new(p[14], 1.0, 0.0, 0.0)]
        };
        let ext = self.lg_ext(flags);
        let world = self.app.world_mut();
        let mut mats = world.resource_mut::<Assets<LgMat>>();
        let lm = LgMat { base: m, extension: ext };
        match self.store.mats.get(&id) {
            Some(MatH::Lg(h, _)) => {
                let h = h.clone();
                let _ = mats.insert(h.id(), lm);
                self.store.mats.insert(id, MatH::Lg(h, flags));
            }
            _ => {
                let h = mats.add(lm);
                self.store.mats.insert(id, MatH::Lg(h, flags));
            }
        }
    }

    /// One of the grid's textures (0 light, 1 direction, 2 paint, 3 occlusion): w × h, its texels as bytes, format 0 RGBA8, 1 RGBA
    /// half float, 2 RGBA float; filtered linearly, clamped.
    pub fn grid_texture(&mut self, slot: u32, w: u32, h: u32, data: Vec<u8>, fmt: u32) {
        let format = match fmt {
            1 => TextureFormat::Rgba16Float,
            2 => TextureFormat::Rgba32Float,
            _ => TextureFormat::Rgba8Unorm,
        };
        let mut img = Image::new(Extent3d { width: w, height: h, depth_or_array_layers: 1 }, TextureDimension::D2, data, format, RenderAssetUsages::RENDER_WORLD);
        let filt = if fmt == 2 { ImageFilterMode::Nearest } else { ImageFilterMode::Linear };
        img.sampler = ImageSampler::Descriptor(ImageSamplerDescriptor {
            address_mode_u: ImageAddressMode::ClampToEdge,
            address_mode_v: ImageAddressMode::ClampToEdge,
            mag_filter: filt,
            min_filter: filt,
            ..default()
        });
        let slot = slot as usize;
        let bpp = match fmt { 1 => 8, 2 => 16, _ => 4 };
        // (the same size and format as it has: written in place, every material keeping it as it is; else made again, and every lit
        // material given it)
        let g = &mut self.store.grid;
        if let Some(hd) = g.images[slot].clone() {
            if g.dims[slot] == (w, h, fmt) {
                g.vers[slot] += 1;
                g.writes.w[slot] = Some(GridWrite { img: hd, data: Arc::new(img.data.unwrap_or_default()), w, h, bpp, ver: g.vers[slot] });
                let wr = g.writes.clone();
                self.app.world_mut().insert_resource(wr);
                return;
            }
        }
        g.dims[slot] = (w, h, fmt);
        g.writes.w[slot] = None;
        let world = self.app.world_mut();
        let mut images = world.resource_mut::<Assets<Image>>();
        match &self.store.grid.images[slot] {
            Some(hd) => {
                let _ = images.insert(hd.id(), img);
            }
            None => self.store.grid.images[slot] = Some(images.add(img)),
        }
        self.lg_refresh();
    }

    /// The grid's numbers (grid, size, band, ao, misc, lamp; the room's reflection: its box's min and the strength, max and the atlas
    /// tile (-1 none), where it was taken from and the rough surfaces' share left out: 36), into the state image's row 2.
    pub fn grid_params(&mut self, p: &[f32]) {
        self.grid_state(|st| st[STATE_ROW * CAPS_W as usize * 4..][..36].copy_from_slice(&p[..36]));
    }
    /// The people's capsules (49 × 2 texels of 4 floats, rows a then b), when they've changed.
    pub fn grid_caps(&mut self, p: &[f32]) {
        let n = (CAPS_W * 2 * 4) as usize;
        self.grid_state(|st| st[..n].copy_from_slice(&p[..n]));
    }
    /// The state image's floats changed by f, then written in place.
    fn grid_state(&mut self, f: impl FnOnce(&mut [f32])) {
        if self.store.grid.state.is_none() {
            let _ = self.lg_ext([Vec4::ZERO; 5]); // (the image made)
        }
        let g = &mut self.store.grid;
        f(&mut g.st);
        g.vers[5] += 1;
        let data: Vec<u8> = g.st.iter().flat_map(|f| f.to_le_bytes()).collect();
        g.writes.w[5] = Some(GridWrite { img: g.state.clone().unwrap(), data: Arc::new(data), w: CAPS_W, h: STATE_H, bpp: 16, ver: g.vers[5] });
        let wr = g.writes.clone();
        self.app.world_mut().insert_resource(wr);
    }
    pub fn drop_material(&mut self, id: u32) {
        self.store.mats.remove(&id);
    }

    /// The frame: the operations (OP_*), then one update of the app, which draws it.
    pub fn frame(&mut self, ops: &[f32]) {
        if !self.ready {
            return;
        }
        let mut i = 0usize;
        while i < ops.len() {
            let op = ops[i] as u32;
            i += 1;
            match op {
                OP_CAM => {
                    let a = &ops[i..i + 40];
                    i += 40;
                    self.camera(a);
                }
                OP_ITEM => {
                    let a = &ops[i..i + 12];
                    i += 12;
                    self.item(a);
                }
                OP_XFORM => {
                    let id = ops[i] as u32;
                    let t = gt(&ops[i + 1..i + 17]);
                    i += 17;
                    if let Some(&e) = self.store.items.get(&id) {
                        if let Ok(mut em) = self.app.world_mut().get_entity_mut(e) {
                            em.insert(t);
                        }
                    }
                }
                OP_VIS => {
                    let (id, v) = (ops[i] as u32, ops[i + 1] != 0.0);
                    i += 2;
                    if let Some(&e) = self.store.items.get(&id) {
                        if let Ok(mut em) = self.app.world_mut().get_entity_mut(e) {
                            em.insert(if v { Visibility::Inherited } else { Visibility::Hidden });
                        }
                    }
                }
                OP_DROP => {
                    let id = ops[i] as u32;
                    i += 1;
                    if let Some(e) = self.store.items.remove(&id) {
                        let _ = self.app.world_mut().despawn(e);
                    }
                }
                OP_LIGHT => {
                    let a = &ops[i..i + 18];
                    i += 18;
                    self.light(a);
                }
                OP_LIGHT_DROP => {
                    let id = ops[i] as u32;
                    i += 1;
                    if let Some((_, e)) = self.store.lights.remove(&id) {
                        let _ = self.app.world_mut().despawn(e);
                    }
                }
                OP_POST => {
                    let a = &ops[i..i + 5];
                    i += 5;
                    let (c0, c1) = (self.store.cams[0], self.store.cams[1]);
                    let world = self.app.world_mut();
                    let mut e0 = world.entity_mut(c0);
                    if a[0] > 0.0 { e0.insert(Fish { p: Vec4::new(a[0], a[1], 0.0, 0.0) }); } else { e0.remove::<Fish>(); }
                    // (the blur on the hands' camera, after them: the whole frame; or, focused, on the level's, the hands' camera then
                    // drawing the focused layer sharp over it)
                    let (on, off) = if a[4] > 0.5 { (c0, c1) } else { (c1, c0) };
                    world.entity_mut(off).remove::<(BlurH, BlurV)>();
                    let mut eb = world.entity_mut(on);
                    if a[2] > 0.0 {
                        eb.insert((BlurH { p: Vec4::new(a[2], 0.0, 0.0, 0.0) }, BlurV { p: Vec4::new(0.0, a[3], 0.0, 0.0) }));
                    } else {
                        eb.remove::<(BlurH, BlurV)>();
                    }
                }
                OP_NV => {
                    let a = &ops[i..i + 45];
                    i += 45;
                    let (c0, c1) = (self.store.cams[0], self.store.cams[1]);
                    self.store.want_nv = a[0] > 0.0;
                    let thermal = a[0] > 0.0 && a[25] > 0.5;
                    let world = self.app.world_mut();
                    if let Some(hc) = self.store.heat_cam {
                        if let Some(mut cam) = world.entity_mut(hc).get_mut::<Camera>() {
                            if cam.is_active != thermal { cam.is_active = thermal; }
                        }
                    }
                    let mut e0 = world.entity_mut(c0);
                    if a[0] > 0.0 { if !e0.contains::<NvLevel>() { e0.insert(NvLevel::default()); } } else { e0.remove::<NvLevel>(); }
                    let mut e = world.entity_mut(c1);
                    if a[0] > 0.0 {
                        let v = |o: usize| Vec4::new(a[o], a[o + 1], a[o + 2], a[o + 3]);
                        e.insert(Nv { tubes: [v(1), v(5), v(9), v(13)], a: v(17), b: v(21), c: v(25), d: v(29), phos: v(33), e: v(37), f: v(41) });
                    } else {
                        e.remove::<Nv>();
                    }
                }
                OP_VIEW => {
                    let a = &ops[i..i + 23];
                    i += 23;
                    self.view(a);
                }
                OP_OUTLINE => {
                    let a = &ops[i..i + 5];
                    i += 5;
                    self.outline(a);
                }
                OP_STUDIO => {
                    let a = &ops[i..i + 43];
                    i += 43;
                    self.studio(a);
                }
                OP_PROBE => {
                    let a = &ops[i..i + 5];
                    i += 5;
                    self.probe(a);
                }
                OP_SCOPE => {
                    let a = &ops[i..i + 22];
                    i += 22;
                    self.scope(a);
                }
                OP_JOINT => {
                    let id = ops[i] as u32;
                    let t = gt(&ops[i + 1..i + 17]);
                    i += 17;
                    let world = self.app.world_mut();
                    match self.store.joints.get(&id) {
                        Some(&e) if world.get_entity(e).is_ok() => {
                            world.entity_mut(e).insert(t);
                        }
                        _ => {
                            let e = world.spawn((t, Transform::default())).id();
                            self.store.joints.insert(id, e);
                        }
                    }
                }
                OP_JOINT_DROP => {
                    let id = ops[i] as u32;
                    i += 1;
                    if let Some(e) = self.store.joints.remove(&id) {
                        let _ = self.app.world_mut().despawn(e);
                    }
                }
                _ => {
                    warn!("bevyrender: unknown op {op} at {i}");
                    break;
                }
            }
        }
        // (the views of their own not drawn this frame: off, not read back)
        let world = self.app.world_mut();
        for st in self.store.studios.values_mut() {
            let mut ce = world.entity_mut(st.cam);
            if let Some(mut cam) = ce.get_mut::<Camera>() {
                if cam.is_active != st.seen {
                    cam.is_active = st.seen;
                }
            }
            if !st.seen {
                world.entity_mut(st.rb).remove::<Readback>();
            }
            st.seen = false;
        }
        // (the studio's reflection (src/probe.rs STUDIO), worked out the first frame no room's is being packed)
        let done = self.probe_imgs().studio_done.load(Ordering::Relaxed);
        if !done {
            let c0 = self.store.cams[0];
            let world = self.app.world_mut();
            if world.get::<ProbePack>(c0).is_none_or(|p| p.tile < 0) {
                world.entity_mut(c0).insert(ProbePack { tile: probe::STUDIO, studio: true });
            }
        }
        // (no MSAA through night vision: its distance reads the depth, which WebGL2 can't sample multisampled; three's tubes went
        // without it too)
        // (the views not asked for this frame: off, their pictures kept)
        let world = self.app.world_mut();
        for (_, (e, _, seen)) in self.store.views.iter_mut() {
            if let Some(mut cam) = world.entity_mut(*e).get_mut::<Camera>() {
                if cam.is_active != *seen {
                    cam.is_active = *seen;
                }
            }
            *seen = false;
        }
        // (and the depth readable only then: a multisampled texture that's sampled is one WebGL2 can't make, glow panics)
        let msaa = if self.store.want_nv { Msaa::Off } else { self.store.msaa };
        let world = self.app.world_mut();
        for &c in &self.store.cams {
            let_msaa(&mut world.entity_mut(c), msaa);
        }
        // (the views' readbacks that start this frame: those with Readback on them as it's drawn)
        let rbs: Vec<Entity> = self.store.studios.values().map(|st| st.rb).filter(|&rb| world.entity(rb).contains::<Readback>()).collect();
        if !rbs.is_empty() {
            let mut px = world.resource_mut::<StudioPix>();
            for rb in rbs { *px.started.entry(rb).or_insert(0) += 1; }
        }
        self.app.update();
    }

    /// A skin: its joints (ids of OP_JOINT's bones, in the skeleton's order) and each one's inverse bind pose (16 each).
    pub fn skin(&mut self, id: u32, ib: Vec<f32>, joints: Vec<u32>) {
        let mats: Vec<Mat4> = ib.chunks_exact(16).map(mat4).collect();
        let h = self.app.world_mut().resource_mut::<Assets<SkinnedMeshInverseBindposes>>().add(SkinnedMeshInverseBindposes::from(mats));
        self.store.skins.insert(id, (h, joints));
    }
    pub fn drop_skin(&mut self, id: u32) {
        self.store.skins.remove(&id);
    }

    /// How many of each thing it holds (for the page's stats).
    pub fn counts(&self) -> Vec<u32> {
        vec![self.store.items.len() as u32, self.store.meshes.len() as u32, self.store.mats.len() as u32, self.store.images.len() as u32, self.store.lights.len() as u32]
    }
}

impl Host {
    /// A lit material's grid part: the grid as it is now, this material's flags.
    fn lg_ext(&mut self, flags: [Vec4; 5]) -> Lg {
        let world = self.app.world_mut();
        let mut images = world.resource_mut::<Assets<Image>>();
        let g = &mut self.store.grid;
        if g.state.is_none() {
            let mut img = Image::new_fill(Extent3d { width: CAPS_W, height: STATE_H, depth_or_array_layers: 1 }, TextureDimension::D2, &[0u8; 16], TextureFormat::Rgba32Float, RenderAssetUsages::RENDER_WORLD);
            img.sampler = ImageSampler::nearest();
            g.state = Some(images.add(img));
            g.st = vec![0.0; (CAPS_W * STATE_H * 4) as usize];
        }
        for i in 0..5 {
            if g.images[i].is_none() {
                g.images[i] = Some(images.add(Image::new_fill(
                    Extent3d { width: 1, height: 1, depth_or_array_layers: 1 },
                    TextureDimension::D2,
                    &[0, 0, 0, 0],
                    TextureFormat::Rgba8Unorm,
                    RenderAssetUsages::RENDER_WORLD,
                )));
            }
        }
        let im = |i: usize| g.images[i].clone().unwrap();
        let lg = Lg { p: LgParams { flags: flags[0], fx: flags[1], clip: flags[2], env: flags[3], vx: flags[4] }, light: im(0), dir: im(1), paint: im(2), ao: im(3), top: im(4), state: g.state.clone().unwrap(), env: Handle::default() };
        Lg { env: self.probe_imgs().env, ..lg }
    }
    /// The probe camera's six face images and the reflections' atlas (src/probe.rs), made the first time they're asked for.
    fn probe_imgs(&mut self) -> ProbeImages {
        if let Some(p) = &self.store.probe {
            return p.clone();
        }
        let world = self.app.world_mut();
        let mut images = world.resource_mut::<Assets<Image>>();
        let faces = std::array::from_fn(|_| images.add(Image::new_target_texture(probe::FACE, probe::FACE, TextureFormat::Rgba16Float, None)));
        let mut env = Image::new_target_texture(probe::TILE * probe::COLS, probe::TILE * probe::ROWS, TextureFormat::Rgba16Float, None);
        env.texture_descriptor.mip_level_count = probe::LEVELS;
        env.data = None; // (made on the GPU, zeroed: its data would be every level's)
        env.sampler = ImageSampler::Descriptor(ImageSamplerDescriptor {
            mag_filter: ImageFilterMode::Linear,
            min_filter: ImageFilterMode::Linear,
            mipmap_filter: ImageFilterMode::Nearest,
            ..default()
        });
        let p = ProbeImages { faces, env: images.add(env), studio_done: Arc::new(AtomicBool::new(false)) };
        world.insert_resource(p.clone());
        self.store.probe = Some(p.clone());
        p
    }
    /// A room's reflection (OP_PROBE): the probe camera on this frame for a face of the room's picture, from its middle (the level
    /// alone: layer 7, its fog and ambient); the last face's frame, the level's camera packs them into the tile (src/probe.rs).
    fn probe(&mut self, a: &[f32]) {
        let Some(pc) = self.store.probe_cam else { return };
        let (tile, face) = (a[0] as i32, a[1].max(0.0) as u32);
        let faces = self.probe_imgs().faces;
        let c0 = self.store.cams[0];
        let world = self.app.world_mut();
        world.entity_mut(c0).insert(ProbePack { tile: if tile >= 0 && face == 5 { tile } else { -1 }, studio: false });
        let mut e = world.entity_mut(pc);
        if let Some(mut cam) = e.get_mut::<Camera>() {
            if cam.is_active != (tile >= 0) {
                cam.is_active = tile >= 0;
            }
        }
        if tile < 0 {
            return;
        }
        let (f, up) = probe::face_dir(face);
        let tf = Transform::from_translation(Vec3::new(a[2], a[3], a[4])).looking_to(f, up);
        e.insert((GlobalTransform::from(tf), RenderTarget::Image(ImageRenderTarget { handle: faces[face as usize].clone(), scale_factor: 1.0 })));
        self.follow_level(pc, 1.0);
    }
    /// Every lit material given the grid as it is now (a texture made again at another size or format).
    fn lg_refresh(&mut self) {
        let lits: Vec<(Handle<LgMat>, [Vec4; 5])> = self.store.mats.values().filter_map(|m| if let MatH::Lg(h, f) = m { Some((h.clone(), *f)) } else { None }).collect();
        if lits.is_empty() {
            return;
        }
        let exts: Vec<Lg> = lits.iter().map(|(_, f)| self.lg_ext(*f)).collect();
        let mut mats = self.app.world_mut().resource_mut::<Assets<LgMat>>();
        for ((h, _), e) in lits.iter().zip(exts) {
            if let Some(mut m) = mats.get_mut(h.id()) {
                m.extension = e;
            }
        }
    }
    fn camera(&mut self, a: &[f32]) {
        let layer = a[0] as usize;
        let Some(&e) = self.store.cams.get(layer) else { return };
        let world = self.app.world_mut();
        // (the hands' near plane a hair nearer: the light grid's shader tells their drawing from the level's by it, three's lgLevel:
        // src/lightgrid.wesl, the people's shadows only on the level)
        let near = if layer == 1 { a[19] * 0.999 } else { a[19] };
        let proj = Projection::Perspective(PerspectiveProjection { fov: a[17].to_radians(), aspect_ratio: a[18], near, far: a[20], ..default() });
        if layer == 0 {
            for c in [self.store.heat_cam, self.store.out_cam].into_iter().flatten() {
                world.entity_mut(c).insert((gt(&a[1..17]), proj.clone()));
            }
        }
        let mut em = world.entity_mut(e);
        em.insert(gt(&a[1..17]));
        em.insert(proj);
        // (three's setViewOffset: the menu's guns drawn off to the left, js/menushow.ts)
        let sub = if a[34] > 0.0 { Some(SubCameraView { full_size: UVec2::new(a[34] as u32, a[35] as u32), offset: Vec2::new(a[36], a[37]), size: UVec2::new(a[38] as u32, a[39] as u32) }) } else { None };
        if let Some(mut cam) = em.get_mut::<Camera>() {
            if cam.sub_camera_view != sub {
                cam.sub_camera_view = sub;
            }
        }
        if let Some(mut nl) = em.get_mut::<NvLevel>() {
            let ty = (a[17].to_radians() * 0.5).tan();
            nl.p = Vec4::new(a[19], ty * a[18], ty, 0.0);
        }
        if layer == 0 {
            let clear = if a[21] < 0.0 { ClearColorConfig::Custom(Color::BLACK) } else { ClearColorConfig::Custom(Color::linear_rgb(a[21], a[22], a[23])) };
            if let Some(mut cam) = em.get_mut::<Camera>() {
                cam.clear_color = clear;
            }
        }
        if a[24] != 0.0 {
            // (1: three's Fog, linear from near to far; 2: FogExp2, its density)
            let falloff = if a[24] == 2.0 { FogFalloff::ExponentialSquared { density: a[28] } } else { FogFalloff::Linear { start: a[28], end: a[29] } };
            em.insert(DistanceFog { color: Color::linear_rgb(a[25], a[26], a[27]), falloff, ..default() });
        } else {
            em.insert(no_fog());
        }
        em.insert(AmbientLight { color: Color::linear_rgb(a[30], a[31], a[32]), brightness: 1.0, affects_lightmapped_meshes: true });
        let _ = a[33];
    }

    fn item(&mut self, a: &[f32]) {
        let (id, mk, mi, layer, flags) = (a[0] as u32, a[1] as u32, a[2] as u32, a[3] as usize, a[4] as u32);
        let (Some(mesh), Some(mat)) = (self.store.meshes.get(&mk).cloned(), self.store.mats.get(&mi).cloned()) else {
            if let Some(e) = self.store.items.remove(&id) {
                let _ = self.app.world_mut().despawn(e);
            }
            return;
        };
        let world = self.app.world_mut();
        let e = match self.store.items.get(&id) {
            Some(&e) if world.get_entity(e).is_ok() => e,
            _ => {
                let e = world.spawn((Visibility::Inherited, GlobalTransform::IDENTITY)).id();
                self.store.items.insert(id, e);
                e
            }
        };
        let mut em = world.entity_mut(e);
        // (8: the level's own (js/probes.ts: what's under the level's root), seen by the probe camera too (layer 7))
        em.insert((Mesh3d(mesh), if layer == 0 && flags & 8 != 0 { RenderLayers::from_layers(&[0, 7]) } else { RenderLayers::layer(layer) }));
        em.remove::<(MeshMaterial3d<StandardMaterial>, MeshMaterial3d<LgMat>, MeshMaterial3d<ShMat>)>();
        match mat {
            MatH::Std(h) => { em.insert(MeshMaterial3d(h)); }
            MatH::Lg(h, _) => { em.insert(MeshMaterial3d(h)); }
            MatH::Sh(h) => { em.insert(MeshMaterial3d(h)); }
        }
        if flags & 1 == 0 { em.insert(NotShadowCaster); } else { em.remove::<NotShadowCaster>(); }
        if flags & 2 == 0 { em.insert(NotShadowReceiver); } else { em.remove::<NotShadowReceiver>(); }
        let skin = a[11] as u32;
        let sk = if skin != 0 { self.store.skins.get(&skin).cloned() } else { None };
        let joints: Option<Vec<Entity>> = sk.as_ref().and_then(|(_, js)| js.iter().map(|j| self.store.joints.get(j).copied()).collect());
        let mut em = world.entity_mut(e);
        match (sk, joints) {
            (Some((h, _)), Some(joints)) => {
                em.insert(SkinnedMesh { inverse_bindposes: h, joints });
            }
            _ => {
                em.remove::<SkinnedMesh>();
            }
        }
        if flags & 4 != 0 {
            em.insert(NoFrustumCulling);
        } else {
            em.remove::<NoFrustumCulling>();
            em.insert(Aabb::from_min_max(Vec3::new(a[5], a[6], a[7]), Vec3::new(a[8], a[9], a[10])));
        }
    }

    fn light(&mut self, a: &[f32]) {
        let (id, kind, layer) = (a[0] as u32, a[1] as u32, a[2] as usize);
        let color = Color::linear_rgb(a[3], a[4], a[5]);
        let intensity = a[6];
        let pos = Vec3::new(a[7], a[8], a[9]);
        let dir = Vec3::new(a[10], a[11], a[12]);
        let (dist, _decay, angle, penumbra, shadow) = (a[13], a[14], a[15], a[16], a[17] != 0.0);
        let range = if dist > 0.0 { dist } else { 1000.0 };
        let up = if dir.normalize_or_zero().y.abs() > 0.99 { Vec3::Z } else { Vec3::Y };
        let tf = GlobalTransform::from(Transform::from_translation(pos).looking_to(dir, up));
        let world = self.app.world_mut();
        let e = match self.store.lights.get(&id) {
            Some(&(k, e)) if k == kind && world.get_entity(e).is_ok() => e,
            old => {
                if let Some(&(_, e)) = old {
                    let _ = world.despawn(e);
                }
                let e = world.spawn((Visibility::Inherited, GlobalTransform::IDENTITY)).id();
                self.store.lights.insert(id, (kind, e));
                e
            }
        };
        let mut em = world.entity_mut(e);
        em.insert((tf, if layer == 0 { RenderLayers::from_layers(&[0, 7]) } else { RenderLayers::layer(layer) })); // (the level's lights light the probe camera's picture too)
        // (three's point and spot lights are in candela, Bevy's in lumens over the whole sphere: × 4π; directional: lux both)
        match kind {
            1 => {
                em.insert(PointLight { color, intensity: intensity * 4.0 * std::f32::consts::PI, range, radius: 0.0, shadow_maps_enabled: shadow, ..default() });
            }
            2 => {
                let outer = angle.min(std::f32::consts::FRAC_PI_2 - 0.001);
                em.insert(SpotLight {
                    color,
                    intensity: intensity * 4.0 * std::f32::consts::PI,
                    range,
                    radius: 0.0,
                    shadow_maps_enabled: shadow,
                    outer_angle: outer,
                    inner_angle: outer * (1.0 - penumbra.clamp(0.0, 1.0)),
                    ..default()
                });
            }
            _ => {
                em.insert(DirectionalLight { color, illuminance: intensity, shadow_maps_enabled: shadow, ..default() });
            }
        }
    }
}

#[wasm_bindgen(start)]
pub fn start() {
    std::panic::set_hook(Box::new(|info| web_sys::console::error_1(&format!("bevyrender: {info}").into())));
}

// A room's reflection (js/probes.ts): its picture taken once from its middle, a face a frame, by the probe camera (lib.rs, OP_PROBE:
// the level alone, layer 7), into six face images; the frame the last face is taken, this packs them into an octahedral map, blurs
// it a level at a time (each level's blur a rougher surface's: three's PMREM's), and puts each level in the room's tile of the env
// atlas (4 × 3 tiles of 256², 6 levels), which every lit material reads (src/lightgrid.wesl lg_env). It runs on the level's
// camera, before anything's drawn, so the room's picture is there the frame it's finished. (Each level is drawn into a texture
// of its own, then put in the atlas: WebGL2 can't read one level of a texture while drawing into another.)
// The last tile (STUDIO) is the studio's (js/render.ts _envMap: a dome lit from above, three softboxes), worked out once in the shader
// (probe.wesl studio), its sharpest level already as soft as three's PMREM of it (sigma 0.04): what the hands', the gunsmith's and
// the icons' standard materials reflect (src/lightgrid.wesl, LgParams env 1).
use bevy::asset::AssetServer;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use bevy::core_pipeline::{schedule::Core3d, Core3dSystems, FullscreenShader};
use bevy::prelude::*;
use bevy::render::extract_component::{ExtractComponent, ExtractComponentPlugin};
use bevy::render::extract_resource::{ExtractResource, ExtractResourcePlugin};
use bevy::render::render_asset::RenderAssets;
use bevy::render::render_resource::binding_types::{sampler, texture_2d, uniform_buffer};
use bevy::render::render_resource::*;
use bevy::render::renderer::{RenderContext, RenderDevice, ViewQuery};
use bevy::render::texture::GpuImage;
use bevy::render::{RenderApp, RenderStartup};

pub const TILE: u32 = 256;
pub const LEVELS: u32 = 6;
pub const COLS: u32 = 4;
pub const ROWS: u32 = 3;
pub const FACE: u32 = 128;
pub const STUDIO: i32 = 11; // (the studio's tile: js/probes.ts gives the rooms the others)
const STUDIO_SIGMA: f32 = 0.04;
const FMT: TextureFormat = TextureFormat::Rgba16Float;

/// On the level's camera: the tile whose room's last face was taken this frame (pack it), or -1.
#[derive(Component, ExtractComponent, Clone, Copy)]
#[extract_app(RenderApp)]
pub struct ProbePack {
    pub tile: i32,
    pub studio: bool, // (the studio's picture, worked out, not the faces')
}

/// The probe camera's six face images and the atlas (lib.rs).
#[derive(Resource, Clone, ExtractResource)]
#[extract_app(RenderApp)]
pub struct ProbeImages {
    pub faces: [Handle<Image>; 6],
    pub env: Handle<Image>,
    pub studio_done: Arc<AtomicBool>, // (set once the studio's tile is in)
}

/// A face's camera: looking along f, its up y but for the floor's and the ceiling's (src/probe.wesl face_f, the same).
pub fn face_dir(i: u32) -> (Vec3, Vec3) {
    let f = [Vec3::X, Vec3::NEG_X, Vec3::Y, Vec3::NEG_Y, Vec3::Z, Vec3::NEG_Z][i.min(5) as usize];
    (f, if f.y.abs() > 0.5 { Vec3::NEG_Z } else { Vec3::Y })
}

pub struct ProbePlugin;
impl Plugin for ProbePlugin {
    fn build(&self, app: &mut App) {
        app.add_plugins((ExtractComponentPlugin::<ProbePack>::default(), ExtractResourcePlugin::<ProbeImages>::default()));
        bevy::asset::embedded_asset!(app, "probe.wesl");
        let Some(ra) = app.get_sub_app_mut(RenderApp) else { return };
        ra.add_systems(RenderStartup, init_probe).add_systems(Core3d, probe_system.before(Core3dSystems::Prepass));
    }
}

#[derive(Resource)]
struct ProbePipes {
    pack_layout: BindGroupLayoutDescriptor,
    blur_layout: BindGroupLayoutDescriptor,
    samp: Sampler,
    pack: CachedRenderPipelineId,
    blur: CachedRenderPipelineId,
    put: CachedRenderPipelineId,
    studio: CachedRenderPipelineId,
    scratch: Vec<TextureView>, // (each level's own: 256², 128², ... 8²)
}

fn init_probe(mut commands: Commands, assets: Res<AssetServer>, fs: Res<FullscreenShader>, cache: Res<PipelineCache>, dev: Res<RenderDevice>) {
    let t = || texture_2d(TextureSampleType::Float { filterable: true });
    let pack_layout = BindGroupLayoutDescriptor::new("probe_pack_layout", &BindGroupLayoutEntries::sequential(ShaderStages::FRAGMENT, (t(), t(), t(), t(), t(), t(), sampler(SamplerBindingType::Filtering))));
    let blur_layout = BindGroupLayoutDescriptor::new(
        "probe_blur_layout",
        &BindGroupLayoutEntries::with_indices(ShaderStages::FRAGMENT, ((7, t()), (8, sampler(SamplerBindingType::Filtering)), (9, uniform_buffer::<Vec4>(false)))),
    );
    let shader: Handle<Shader> = assets.load("embedded://bevyrender/probe.wesl");
    let pipe = |entry: &'static str, layout: &BindGroupLayoutDescriptor| {
        cache.queue_render_pipeline(RenderPipelineDescriptor {
            label: Some(format!("probe_{entry}").into()),
            layout: vec![layout.clone()],
            vertex: fs.to_vertex_state(),
            fragment: Some(FragmentState {
                shader: shader.clone(),
                entry_point: Some(entry.into()),
                targets: vec![Some(ColorTargetState { format: FMT, blend: None, write_mask: ColorWrites::ALL })],
                ..default()
            }),
            ..default()
        })
    };
    let (pack, blur, put, studio) = (pipe("pack", &pack_layout), pipe("blur", &blur_layout), pipe("put", &blur_layout), pipe("studio", &pack_layout));
    let samp = dev.create_sampler(&SamplerDescriptor {
        address_mode_u: AddressMode::ClampToEdge,
        address_mode_v: AddressMode::ClampToEdge,
        mag_filter: FilterMode::Linear,
        min_filter: FilterMode::Linear,
        ..default()
    });
    let scratch = (0..LEVELS)
        .map(|l| {
            let s = TILE >> l;
            dev.create_texture(&TextureDescriptor {
                label: Some("probe_level"),
                size: Extent3d { width: s, height: s, depth_or_array_layers: 1 },
                mip_level_count: 1,
                sample_count: 1,
                dimension: TextureDimension::D2,
                format: FMT,
                usage: TextureUsages::RENDER_ATTACHMENT | TextureUsages::TEXTURE_BINDING,
                view_formats: &[],
            })
            .create_view(&TextureViewDescriptor::default())
        })
        .collect();
    commands.insert_resource(ProbePipes { pack_layout, blur_layout, samp, pack, blur, put, studio, scratch });
}

fn pass(ctx: &mut RenderContext, label: &'static str, pipe: &RenderPipeline, bg: &BindGroup, dst: &TextureView, vp: Option<(f32, f32, f32)>) {
    let mut rp = ctx.command_encoder().begin_render_pass(&RenderPassDescriptor {
        label: Some(label),
        color_attachments: &[Some(RenderPassColorAttachment {
            view: dst,
            depth_slice: None,
            resolve_target: None,
            ops: Operations { load: if vp.is_some() { LoadOp::Load } else { LoadOp::Clear(Default::default()) }, store: StoreOp::Store }, // (a tile: the others kept)
        })],
        depth_stencil_attachment: None,
        timestamp_writes: None,
        occlusion_query_set: None,
        multiview_mask: None,
    });
    rp.set_pipeline(pipe);
    rp.set_bind_group(0, bg, &[]);
    if let Some((x, y, s)) = vp {
        rp.set_viewport(x, y, s, s, 0.0, 1.0);
    }
    rp.draw(0..3, 0..1);
}

// a level's blur in all (radians): three's PMREM's, a texel or so of a cube's face of half its size, the two roughest wider (its
// extra blurs')
fn sigma(l: u32) -> f32 {
    match l {
        5 => 0.35,
        _ => 2.0 / (TILE >> l) as f32,
    }
}

fn f4(a: [f32; 4]) -> Vec<u8> {
    a.iter().flat_map(|f| f.to_le_bytes()).collect()
}

fn probe_system(view: ViewQuery<&ProbePack>, pipes: Option<Res<ProbePipes>>, imgs: Option<Res<ProbeImages>>, images: Res<RenderAssets<GpuImage>>, cache: Res<PipelineCache>, mut ctx: RenderContext) {
    let pk = view.into_inner();
    if pk.tile < 0 {
        return;
    }
    let (Some(pp), Some(imgs)) = (pipes, imgs) else { return };
    let (Some(pack), Some(blur), Some(put)) = (cache.get_render_pipeline(if pk.studio { pp.studio } else { pp.pack }), cache.get_render_pipeline(pp.blur), cache.get_render_pipeline(pp.put)) else { return };
    let mut fv: Vec<&TextureView> = Vec::with_capacity(6);
    for f in &imgs.faces {
        let Some(g) = images.get(f) else { return };
        fv.push(&g.texture_view);
    }
    let Some(env) = images.get(&imgs.env) else { return };
    let dev = ctx.render_device().clone();
    let bg = dev.create_bind_group("probe_pack", &cache.get_bind_group_layout(&pp.pack_layout), &BindGroupEntries::sequential((fv[0], fv[1], fv[2], fv[3], fv[4], fv[5], &pp.samp)));
    pass(&mut ctx, "probe_pack", pack, &bg, &pp.scratch[0], None);
    let tile = pk.tile as u32;
    let (cx, cy) = ((tile % COLS) as f32, (tile / COLS).min(ROWS - 1) as f32);
    let blay = cache.get_bind_group_layout(&pp.blur_layout);
    // (each level's blur on top of the one before's; the studio's sharpest already STUDIO_SIGMA, the levels finer than that as soft)
    let s0 = if pk.studio { STUDIO_SIGMA } else { 0.0 };
    let mut prev = sigma(0).max(s0);
    for l in 0..LEVELS {
        let s = (TILE >> l) as f32;
        if l > 0 {
            let want = sigma(l).max(s0);
            let inc = (want * want - prev * prev).max(0.0).sqrt();
            prev = want;
            let buf = dev.create_buffer_with_data(&BufferInitDescriptor { label: Some("probe_blur"), contents: &f4([s, inc, 0.0, 0.0]), usage: BufferUsages::UNIFORM });
            let bg = dev.create_bind_group("probe_blur", &blay, &BindGroupEntries::with_indices(((7, &pp.scratch[l as usize - 1]), (8, &pp.samp), (9, buf.as_entire_binding()))));
            pass(&mut ctx, "probe_blur", blur, &bg, &pp.scratch[l as usize], None);
        }
        let buf = dev.create_buffer_with_data(&BufferInitDescriptor { label: Some("probe_put"), contents: &f4([s, 0.0, 0.0, 0.0]), usage: BufferUsages::UNIFORM });
        let bg = dev.create_bind_group("probe_put", &blay, &BindGroupEntries::with_indices(((7, &pp.scratch[l as usize]), (8, &pp.samp), (9, buf.as_entire_binding()))));
        let dst = env.texture.create_view(&TextureViewDescriptor { base_mip_level: l, mip_level_count: Some(1), ..default() });
        pass(&mut ctx, "probe_put", put, &bg, &dst, Some((cx * s, cy * s, s)));
    }
    if pk.studio {
        imgs.studio_done.store(true, Ordering::Relaxed);
    }
}

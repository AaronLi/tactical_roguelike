// Night vision (js/nightvision.ts): the tubes' picture made from the frame, on the hands' camera once the gun's drawn over the
// level, before the menus' blur and the tone curve. Passes of its own (src/nv.wesl), in one system:
//   down   the frame halved, seven times (lv1..lv7: three's mipmaps; WebGL2 can't sample a single mip of a texture that's being
//          drawn into, so each level's a texture of its own, as Bevy's bloom does)
//   gain   the gain, 1x1, eased frame to frame from the last one (two, read one, write the other)
//   halo   the over-bright's glow and ring, at a sixteenth of the size
//   comp   the picture: the tubes' fields, the cathode, the gain, scintillation, the honeycomb, the soft edge, the afterglow (from
//          the last frame's picture: two, as the gain)
//   copy   that picture onto the frame
// Before them, the distance and heat at half the size (src/nvdist.wesl): the level's distance from its depth on the level's camera
// (NvLevel: nv_level_system), then on the hands' the bodies' heat from the heat camera's picture (src/heat.wesl: a camera of its own
// on the heat layer, lib.rs) and the gun in your hands over both (fs_vm): what's close is soft, and the thermal channel's edges.
use bevy::asset::AssetServer;
use bevy::core_pipeline::fullscreen_material::fullscreen_material_system;
use bevy::core_pipeline::tonemapping::tonemapping;
use bevy::core_pipeline::{schedule::Core3d, Core3dSystems, FullscreenShader};
use bevy::prelude::*;
use bevy::render::extract_resource::{ExtractResource, ExtractResourcePlugin};
use bevy::render::render_asset::RenderAssets;
use bevy::render::texture::GpuImage;
use bevy::render::view::ViewDepthStencilTexture;
use bevy::pbr::{Material, MaterialPlugin};
use bevy::shader::ShaderRef;
use bevy::render::extract_component::{ComponentUniforms, DynamicUniformIndex, ExtractComponent, ExtractComponentPlugin, UniformComponentPlugin};
use bevy::render::render_resource::binding_types::{sampler, texture_2d, texture_depth_2d, uniform_buffer};
use bevy::render::render_resource::*;
use bevy::render::renderer::{RenderContext, RenderDevice, ViewQuery};
use bevy::render::view::ViewTarget;
use bevy::render::{RenderApp, RenderStartup};

use crate::BlurH;

/// What the page says of the goggles (js/render.ts drawBevy): on the hands' camera while they're down.
#[derive(Component, ExtractComponent, Clone, Copy, Default, ShaderType)]
#[extract_app(RenderApp)]
pub struct Nv {
    pub tubes: [Vec4; 4], // each tube's field: degrees off straight ahead (x, y), degrees across
    pub a: Vec4,          // how many tubes, how far down (k), a flash's whiteout, the frame's number
    pub b: Vec4,          // the gain's most, its least, the grain, the rest of the view outside the tubes
    pub c: Vec4,          // thermal (0/1), persistence, dt (s), reset the gain (1)
    pub d: Vec4,          // the view's half-width and half-height at a metre (unzoomed), the screen's size (px)
    pub phos: Vec4,       // the phosphor's colour
    pub e: Vec4,          // the gain's target, its fall and rise (s), the heat picture's texel across
    pub f: Vec4,          // the heat picture's texel down, the lod bias
}

/// On the level's camera while the goggles are down: its near plane, its half-width and half-height at a metre.
#[derive(Component, ExtractComponent, Clone, Copy, Default, ShaderType)]
#[extract_app(RenderApp)]
pub struct NvLevel {
    pub p: Vec4,
}

/// The heat camera's picture (lib.rs).
#[derive(Resource, Clone, ExtractResource)]
#[extract_app(RenderApp)]
pub struct HeatImage(pub Handle<Image>);

/// The heat picture's material: how warm (x).
#[derive(Asset, AsBindGroup, TypePath, Clone)]
pub struct HeatMat {
    #[uniform(0)]
    pub h: Vec4,
}
impl Material for HeatMat {
    fn fragment_shader() -> ShaderRef {
        "embedded://bevyrender/heat.wesl".into()
    }
}

/// The level's distance (fs_dist's), kept for the hands' camera's passes.
#[derive(Resource, Default)]
struct NvShared {
    lvl: Option<((u32, u32), TextureView)>,
}

pub struct NvPlugin;
impl Plugin for NvPlugin {
    fn build(&self, app: &mut App) {
        app.add_plugins((
            ExtractComponentPlugin::<Nv>::default(),
            UniformComponentPlugin::<Nv>::default(),
            ExtractComponentPlugin::<NvLevel>::default(),
            UniformComponentPlugin::<NvLevel>::default(),
            ExtractResourcePlugin::<HeatImage>::default(),
            MaterialPlugin::<HeatMat>::default(),
        ));
        bevy::asset::embedded_asset!(app, "nv.wesl");
        bevy::asset::embedded_asset!(app, "nvdist.wesl");
        bevy::asset::embedded_asset!(app, "heat.wesl");
        let Some(ra) = app.get_sub_app_mut(RenderApp) else { return };
        ra.init_resource::<NvShared>().add_systems(RenderStartup, init_nv).add_systems(
            Core3d,
            (
                nv_level_system.in_set(Core3dSystems::PostProcess).before(tonemapping),
                nv_system.in_set(Core3dSystems::PostProcess).before(fullscreen_material_system::<BlurH>).before(tonemapping),
            ),
        );
    }
}

const LEVELS: usize = 7; // (lv1..lv7)
const FMT: TextureFormat = TextureFormat::Rgba16Float;

#[derive(Resource)]
struct NvPipes {
    layout: BindGroupLayoutDescriptor,
    samp: Sampler,
    near: Sampler, // (the depths read through it, by comparison: GLSL has a depth texture only as a shadow sampler (src/nvdist.wesl depth))
    copy: CachedRenderPipelineId,
    gain: CachedRenderPipelineId,
    halo: CachedRenderPipelineId,
    comp: CachedRenderPipelineId,
    dist_layout: BindGroupLayoutDescriptor,
    vm_layout: BindGroupLayoutDescriptor,
    dist: CachedRenderPipelineId,
    vm: CachedRenderPipelineId,
}

fn init_nv(mut commands: Commands, assets: Res<AssetServer>, fs: Res<FullscreenShader>, cache: Res<PipelineCache>, dev: Res<RenderDevice>) {
    let t = || texture_2d(TextureSampleType::Float { filterable: true });
    let layout = BindGroupLayoutDescriptor::new(
        "nv_layout",
        &BindGroupLayoutEntries::sequential(
            ShaderStages::FRAGMENT,
            (t(), t(), t(), t(), t(), t(), t(), t(), t(), t(), t(), t(), t(), sampler(SamplerBindingType::Filtering), uniform_buffer::<Nv>(true)),
        ),
    );
    let dist_layout = BindGroupLayoutDescriptor::new(
        "nv_dist_layout",
        &BindGroupLayoutEntries::with_indices(ShaderStages::FRAGMENT, ((0, texture_depth_2d()), (1, uniform_buffer::<NvLevel>(true)), (5, sampler(SamplerBindingType::Comparison)))),
    );
    let vm_layout = BindGroupLayoutDescriptor::new(
        "nv_vm_layout",
        &BindGroupLayoutEntries::with_indices(
            ShaderStages::FRAGMENT,
            ((2, texture_2d(TextureSampleType::Float { filterable: false })), (3, texture_depth_2d()), (4, texture_2d(TextureSampleType::Float { filterable: false })), (5, sampler(SamplerBindingType::Comparison))),
        ),
    );
    let shader: Handle<Shader> = assets.load("embedded://bevyrender/nv.wesl");
    let dshader: Handle<Shader> = assets.load("embedded://bevyrender/nvdist.wesl");
    let pipe = |entry: &'static str, layout: &BindGroupLayoutDescriptor, shader: &Handle<Shader>| {
        cache.queue_render_pipeline(RenderPipelineDescriptor {
            label: Some(format!("nv_{entry}").into()),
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
    let (copy, gain, halo, comp) = (pipe("fs_copy", &layout, &shader), pipe("fs_gain", &layout, &shader), pipe("fs_halo", &layout, &shader), pipe("fs_comp", &layout, &shader));
    let (dist, vm) = (pipe("fs_dist", &dist_layout, &dshader), pipe("fs_vm", &vm_layout, &dshader));
    let samp = dev.create_sampler(&SamplerDescriptor {
        address_mode_u: AddressMode::ClampToEdge,
        address_mode_v: AddressMode::ClampToEdge,
        mag_filter: FilterMode::Linear,
        min_filter: FilterMode::Linear,
        ..default()
    });
    let near = dev.create_sampler(&SamplerDescriptor { compare: Some(CompareFunction::LessEqual), ..default() });
    commands.insert_resource(NvPipes { layout, samp, near, copy, gain, halo, comp, dist_layout, vm_layout, dist, vm });
}

/// The targets, made at the frame's size (and again at a new one).
struct NvTex {
    size: (u32, u32),
    lv: Vec<TextureView>, // lv1..lv7
    gain: [TextureView; 2],
    halo: TextureView,
    out: [TextureView; 2],
    dist: TextureView,
    black: TextureView,
}

fn target(dev: &RenderDevice, w: u32, h: u32, label: &'static str) -> TextureView {
    dev.create_texture(&TextureDescriptor {
        label: Some(label),
        size: Extent3d { width: w.max(1), height: h.max(1), depth_or_array_layers: 1 },
        mip_level_count: 1,
        sample_count: 1,
        dimension: TextureDimension::D2,
        format: FMT,
        usage: TextureUsages::RENDER_ATTACHMENT | TextureUsages::TEXTURE_BINDING,
        view_formats: &[],
    })
    .create_view(&TextureViewDescriptor::default())
}

impl NvTex {
    fn new(dev: &RenderDevice, w: u32, h: u32) -> NvTex {
        NvTex {
            size: (w, h),
            lv: (1..=LEVELS).map(|i| target(dev, w >> i, h >> i, "nv_lv")).collect(),
            gain: [target(dev, 1, 1, "nv_gain"), target(dev, 1, 1, "nv_gain")],
            halo: target(dev, w.div_ceil(16), h.div_ceil(16), "nv_halo"),
            out: [target(dev, w, h, "nv_out"), target(dev, w, h, "nv_out")],
            dist: target(dev, w.div_ceil(2), h.div_ceil(2), "nv_dist"),
            black: target(dev, 1, 1, "nv_black"),
        }
    }
}

fn pass(ctx: &mut RenderContext, label: &'static str, pipe: &RenderPipeline, bg: &BindGroup, off: &[u32], dst: &TextureView) {
    let mut rp = ctx.command_encoder().begin_render_pass(&RenderPassDescriptor {
        label: Some(label),
        color_attachments: &[Some(RenderPassColorAttachment { view: dst, depth_slice: None, resolve_target: None, ops: Operations::default() })],
        depth_stencil_attachment: None,
        timestamp_writes: None,
        occlusion_query_set: None,
        multiview_mask: None,
    });
    rp.set_pipeline(pipe);
    rp.set_bind_group(0, bg, off);
    rp.draw(0..3, 0..1);
}

// the level's distance, from its depth, before the hands' camera clears it
fn nv_level_system(
    view: ViewQuery<(&ViewTarget, &ViewDepthStencilTexture, &DynamicUniformIndex<NvLevel>)>,
    pipes: Option<Res<NvPipes>>,
    cache: Res<PipelineCache>,
    uniforms: Res<ComponentUniforms<NvLevel>>,
    mut shared: ResMut<NvShared>,
    mut ctx: RenderContext,
) {
    let (vt, depth, idx) = view.into_inner();
    let Some(pipes) = pipes else { return };
    let (Some(uni), Some(pipe), Some(dv)) = (uniforms.uniforms().binding(), cache.get_render_pipeline(pipes.dist), depth.attachment.depth_stencil_views().depth_only_view()) else {
        return;
    };
    let mt = vt.main_texture();
    let sz = (mt.width().div_ceil(2), mt.height().div_ceil(2));
    if shared.lvl.as_ref().map(|l| l.0) != Some(sz) {
        shared.lvl = Some((sz, target(ctx.render_device(), sz.0, sz.1, "nv_lvl")));
    }
    let lvl = &shared.lvl.as_ref().unwrap().1;
    let bg = ctx.render_device().create_bind_group(
        "nv_dist_bind",
        &cache.get_bind_group_layout(&pipes.dist_layout),
        &BindGroupEntries::with_indices(((0, dv), (1, uni.clone()), (5, &pipes.near))),
    );
    pass(&mut ctx, "nv_dist", pipe, &bg, &[idx.index()], lvl);
}

fn nv_system(
    view: ViewQuery<(&ViewTarget, &Nv, &DynamicUniformIndex<Nv>, &ViewDepthStencilTexture)>,
    shared: Res<NvShared>,
    heat: Option<Res<HeatImage>>,
    images: Res<RenderAssets<GpuImage>>,
    pipes: Option<Res<NvPipes>>,
    cache: Res<PipelineCache>,
    uniforms: Res<ComponentUniforms<Nv>>,
    mut tex: Local<Option<NvTex>>,
    mut ctx: RenderContext,
) {
    let (vt, nv, idx, depth) = view.into_inner();
    let Some(pipes) = pipes else { return };
    let (Some(uni), Some(copy), Some(gain), Some(halo), Some(comp), Some(vm), Some(dv)) = (
        uniforms.uniforms().binding(),
        cache.get_render_pipeline(pipes.copy),
        cache.get_render_pipeline(pipes.gain),
        cache.get_render_pipeline(pipes.halo),
        cache.get_render_pipeline(pipes.comp),
        cache.get_render_pipeline(pipes.vm),
        depth.attachment.depth_stencil_views().depth_only_view(),
    ) else {
        return;
    };
    let mt = vt.main_texture();
    let (w, h) = (mt.width(), mt.height());
    if tex.as_ref().map(|t| t.size) != Some((w, h)) {
        *tex = Some(NvTex::new(ctx.render_device(), w, h));
    }
    let t = tex.as_ref().unwrap();
    let layout = cache.get_bind_group_layout(&pipes.layout);
    let off = idx.index();
    let pw = vt.post_process_write();
    let (src, dst) = (pw.source, pw.destination);
    let cur = (nv.a.w as u32 & 1) as usize;
    // (each pass's textures: those it reads in their slots, the black one in the rest; never the one it draws into)
    let bind = |ctx: &RenderContext, s: [Option<&TextureView>; 13]| {
        let b = &t.black;
        let v = s.map(|x| x.unwrap_or(b));
        ctx.render_device().create_bind_group(
            "nv_bind",
            &layout,
            &BindGroupEntries::sequential((v[0], v[1], v[2], v[3], v[4], v[5], v[6], v[7], v[8], v[9], v[10], v[11], v[12], &pipes.samp, uni.clone())),
        )
    };
    let none: [Option<&TextureView>; 13] = [None; 13];
    // the distance and heat: the level's, the bodies' over it where they're nearer, the gun in your hands over both
    let lvl = shared.lvl.as_ref().map(|l| &l.1).unwrap_or(&t.black);
    let hv = heat.as_ref().and_then(|h| images.get(&h.0)).map(|g| &g.texture_view).unwrap_or(&t.black);
    let bg = ctx.render_device().create_bind_group(
        "nv_vm_bind",
        &cache.get_bind_group_layout(&pipes.vm_layout),
        &BindGroupEntries::with_indices(((2, lvl), (3, dv), (4, hv), (5, &pipes.near))),
    );
    pass(&mut ctx, "nv_vm", vm, &bg, &[], &t.dist);
    // the frame halved, level by level
    for i in 0..LEVELS {
        let mut s = none;
        s[0] = Some(if i == 0 { src } else { &t.lv[i - 1] });
        let bg = bind(&ctx, s);
        pass(&mut ctx, "nv_down", copy, &bg, &[off], &t.lv[i]);
    }
    // the gain, eased from the last frame's
    let mut s = none;
    s[7] = Some(&t.lv[LEVELS - 1]);
    s[8] = Some(&t.gain[1 - cur]);
    let bg = bind(&ctx, s);
    pass(&mut ctx, "nv_gain", gain, &bg, &[off], &t.gain[cur]);
    // the halos
    let mut s = none;
    s[4] = Some(&t.lv[3]);
    s[5] = Some(&t.lv[4]);
    s[6] = Some(&t.lv[5]);
    s[8] = Some(&t.gain[cur]);
    let bg = bind(&ctx, s);
    pass(&mut ctx, "nv_halo", halo, &bg, &[off], &t.halo);
    // the picture, then onto the frame
    let mut s = none;
    s[0] = Some(src);
    for i in 1..7 {
        s[i] = Some(&t.lv[i - 1]);
    }
    s[8] = Some(&t.gain[cur]);
    s[9] = Some(&t.halo);
    s[10] = Some(&t.out[1 - cur]);
    s[12] = Some(&t.dist);
    let bg = bind(&ctx, s);
    pass(&mut ctx, "nv_comp", comp, &bg, &[off], &t.out[cur]);
    let mut s = none;
    s[0] = Some(&t.out[cur]);
    let bg = bind(&ctx, s);
    pass(&mut ctx, "nv_copy", copy, &bg, &[off], dst);
}

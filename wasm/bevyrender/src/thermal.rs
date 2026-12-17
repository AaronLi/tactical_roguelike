// A thermal sight's picture (js/render.ts _renderPip, js/nightvision.ts _heatPass): heat, not light, from the scope's place along its
// axis. The scope camera (lib.rs) draws the level as it always does, into its image; while the sight's thermal it has a ThScope, and
// this pass, after the level's drawn, writes over its frame what _heatPass would: the heat (r) and the distance (g: 1 / (1 + d)).
// The level cold, from its depth: each pixel's place and facing worked out from it (the depth there and a step across and down),
// _heatMat's 0.16, ± 0.04 by how it faces up, and its slow mottle; the bodies and hot spots warm from the scope's heat camera's
// picture (the heat layer: lib.rs, src/sh.wesl's heat program) where they're no farther than the level there (walls stop it).
// The sight's screen (src/sh.wesl's thermal program) shows it.
use bevy::asset::AssetServer;
use bevy::core_pipeline::tonemapping::tonemapping;
use bevy::core_pipeline::{schedule::Core3d, Core3dSystems, FullscreenShader};
use bevy::prelude::*;
use bevy::render::extract_component::{ComponentUniforms, DynamicUniformIndex, ExtractComponent, ExtractComponentPlugin, UniformComponentPlugin};
use bevy::render::extract_resource::{ExtractResource, ExtractResourcePlugin};
use bevy::render::render_asset::RenderAssets;
use bevy::render::render_resource::binding_types::{sampler, texture_2d, texture_depth_2d, uniform_buffer};
use bevy::render::render_resource::*;
use bevy::render::renderer::{RenderContext, RenderDevice, ViewQuery};
use bevy::render::texture::GpuImage;
use bevy::render::view::{ViewDepthStencilTexture, ViewTarget};
use bevy::render::{RenderApp, RenderStartup};

/// On the scope camera while its sight is thermal: where it is (its world matrix), its near plane and the tangent of half its
/// field (square), a texel across and down.
#[derive(Component, ExtractComponent, Clone, Copy, Default, ShaderType)]
#[extract_app(RenderApp)]
pub struct ThScope {
    pub world: Mat4,
    pub p: Vec4,
}

/// The scope's heat camera's picture (lib.rs).
#[derive(Resource, Clone, ExtractResource)]
#[extract_app(RenderApp)]
pub struct ScopeHeatImage(pub Handle<Image>);

pub struct ThermalPlugin;
impl Plugin for ThermalPlugin {
    fn build(&self, app: &mut App) {
        app.add_plugins((ExtractComponentPlugin::<ThScope>::default(), UniformComponentPlugin::<ThScope>::default(), ExtractResourcePlugin::<ScopeHeatImage>::default()));
        bevy::asset::embedded_asset!(app, "thermal.wesl");
        let Some(ra) = app.get_sub_app_mut(RenderApp) else { return };
        ra.add_systems(RenderStartup, init_th).add_systems(Core3d, th_system.in_set(Core3dSystems::PostProcess).before(tonemapping));
    }
}

#[derive(Resource)]
struct ThPipe {
    layout: BindGroupLayoutDescriptor,
    near: Sampler,
    pipe: CachedRenderPipelineId,
}

fn init_th(mut commands: Commands, assets: Res<AssetServer>, fs: Res<FullscreenShader>, cache: Res<PipelineCache>, dev: Res<RenderDevice>) {
    let layout = BindGroupLayoutDescriptor::new(
        "th_layout",
        &BindGroupLayoutEntries::sequential(
            ShaderStages::FRAGMENT,
            (texture_depth_2d(), sampler(SamplerBindingType::Comparison), texture_2d(TextureSampleType::Float { filterable: false }), uniform_buffer::<ThScope>(true)),
        ),
    );
    let shader: Handle<Shader> = assets.load("embedded://bevyrender/thermal.wesl");
    let pipe = cache.queue_render_pipeline(RenderPipelineDescriptor {
        label: Some("th_scope".into()),
        layout: vec![layout.clone()],
        vertex: fs.to_vertex_state(),
        fragment: Some(FragmentState {
            shader,
            targets: vec![Some(ColorTargetState { format: TextureFormat::Rgba16Float, blend: None, write_mask: ColorWrites::ALL })],
            ..default()
        }),
        ..default()
    });
    let near = dev.create_sampler(&SamplerDescriptor { compare: Some(CompareFunction::LessEqual), ..default() });
    commands.insert_resource(ThPipe { layout, near, pipe });
}

fn th_system(
    view: ViewQuery<(&ViewTarget, &ViewDepthStencilTexture, &DynamicUniformIndex<ThScope>)>,
    pipe: Option<Res<ThPipe>>,
    heat: Option<Res<ScopeHeatImage>>,
    images: Res<RenderAssets<GpuImage>>,
    cache: Res<PipelineCache>,
    uniforms: Res<ComponentUniforms<ThScope>>,
    mut ctx: RenderContext,
) {
    let (vt, depth, idx) = view.into_inner();
    // (the scope's camera multisampled: its depth can't be read; a frame as the sight's turned on or off, the camera's sample count
    // changing with it: lib.rs Host::scope)
    if vt.sampled_main_texture().is_some() { return; }
    let Some(pipe) = pipe else { return };
    let (Some(uni), Some(rp), Some(dv), Some(hv)) = (
        uniforms.uniforms().binding(),
        cache.get_render_pipeline(pipe.pipe),
        depth.attachment.depth_stencil_views().depth_only_view(),
        heat.as_ref().and_then(|h| images.get(&h.0)).map(|g| &g.texture_view),
    ) else {
        return;
    };
    let pw = vt.post_process_write();
    let bg = ctx.render_device().create_bind_group("th_bind", &cache.get_bind_group_layout(&pipe.layout), &BindGroupEntries::sequential((dv, &pipe.near, hv, uni.clone())));
    let mut pass = ctx.command_encoder().begin_render_pass(&RenderPassDescriptor {
        label: Some("th_scope"),
        color_attachments: &[Some(RenderPassColorAttachment { view: pw.destination, depth_slice: None, resolve_target: None, ops: Operations::default() })],
        depth_stencil_attachment: None,
        timestamp_writes: None,
        occlusion_query_set: None,
        multiview_mask: None,
    });
    pass.set_pipeline(rp);
    pass.set_bind_group(0, &bg, &[idx.index()]);
    pass.draw(0..3, 0..1);
}

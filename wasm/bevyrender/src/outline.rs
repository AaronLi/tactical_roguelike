// The evidence outlines (js/views.ts outlineMats, js/render.ts drawWorld): three draws them over the level with the stencil, the
// silhouette marking it and three bands pushed out round it each drawing where it's still below theirs, against a depth of only the
// walls, floors and doors. Here: the outline camera (lib.rs: from the level's camera's place, layer 6) draws the walls, floors and
// doors as depth (black: OCC_MAT) and the shells (OutlineMat) into an image, each band's opacity in its colour's channel, blended
// by the largest (so the innermost band's, as the stencil had it); then a pass on the level's camera (Outline), before its fisheye
// and the tone curve, lays that image's bands over the frame in their colour, not over the silhouettes (src/outlinecomp.wesl).
use bevy::asset::AssetServer;
use bevy::core_pipeline::fullscreen_material::fullscreen_material_system;
use bevy::core_pipeline::tonemapping::tonemapping;
use bevy::core_pipeline::{schedule::Core3d, Core3dSystems, FullscreenShader};
use bevy::mesh::MeshVertexBufferLayoutRef;
use bevy::pbr::{Material, MaterialPipeline, MaterialPipelineKey, MaterialPlugin};
use bevy::prelude::*;
use bevy::render::extract_component::{ComponentUniforms, DynamicUniformIndex, ExtractComponent, ExtractComponentPlugin, UniformComponentPlugin};
use bevy::render::extract_resource::{ExtractResource, ExtractResourcePlugin};
use bevy::render::render_asset::RenderAssets;
use bevy::render::render_resource::binding_types::{sampler, texture_2d, uniform_buffer};
use bevy::render::render_resource::*;
use bevy::render::renderer::{RenderContext, RenderDevice, ViewQuery};
use bevy::render::texture::GpuImage;
use bevy::render::view::ViewTarget;
use bevy::render::{RenderApp, RenderStartup};
use bevy::shader::ShaderRef;

use crate::Fish;

/// A shell: its push in pixels (x), its opacity (y), three's res (z, w); its channel (c).
#[derive(Asset, AsBindGroup, TypePath, Clone)]
pub struct OutlineMat {
    #[uniform(0)]
    pub u: OutlineU,
}
#[derive(Clone, Copy, Default, ShaderType)]
pub struct OutlineU {
    pub u: Vec4,
    pub c: Vec4,
}
impl Material for OutlineMat {
    fn vertex_shader() -> ShaderRef {
        "embedded://bevyrender/outline.wesl".into()
    }
    fn fragment_shader() -> ShaderRef {
        "embedded://bevyrender/outline.wesl".into()
    }
    fn alpha_mode(&self) -> AlphaMode {
        AlphaMode::Blend
    }
    fn specialize(_: &MaterialPipeline, d: &mut RenderPipelineDescriptor, layout: &MeshVertexBufferLayoutRef, _: MaterialPipelineKey<Self>) -> Result<(), SpecializedMeshPipelineError> {
        d.vertex.buffers = vec![layout.0.get_layout(&[Mesh::ATTRIBUTE_POSITION.at_shader_location(0), Mesh::ATTRIBUTE_NORMAL.at_shader_location(1)])?];
        let max = BlendComponent { src_factor: BlendFactor::One, dst_factor: BlendFactor::One, operation: BlendOperation::Max };
        if let Some(f) = d.fragment.as_mut() {
            for t in f.targets.iter_mut().flatten() {
                t.blend = Some(BlendState { color: max, alpha: max });
            }
        }
        d.primitive.cull_mode = Some(Face::Back);
        Ok(())
    }
}

/// On the level's camera while there's an outline: the yellow's pulse (x), the blue's (y).
#[derive(Component, ExtractComponent, Clone, Copy, Default, ShaderType)]
#[extract_app(RenderApp)]
pub struct Outline {
    pub p: Vec4,
}

/// The outline camera's picture (lib.rs).
#[derive(Resource, Clone, ExtractResource)]
#[extract_app(RenderApp)]
pub struct OutlineImage(pub Handle<Image>);

pub struct OutlinePlugin;
impl Plugin for OutlinePlugin {
    fn build(&self, app: &mut App) {
        app.add_plugins((
            ExtractComponentPlugin::<Outline>::default(),
            UniformComponentPlugin::<Outline>::default(),
            ExtractResourcePlugin::<OutlineImage>::default(),
            MaterialPlugin::<OutlineMat>::default(),
        ));
        bevy::asset::embedded_asset!(app, "outline.wesl");
        bevy::asset::embedded_asset!(app, "outlinecomp.wesl");
        let Some(ra) = app.get_sub_app_mut(RenderApp) else { return };
        ra.add_systems(RenderStartup, init_outline).add_systems(
            Core3d,
            outline_system.in_set(Core3dSystems::PostProcess).before(fullscreen_material_system::<Fish>).before(tonemapping),
        );
    }
}

#[derive(Resource)]
struct OutlinePipe {
    layout: BindGroupLayoutDescriptor,
    samp: Sampler,
    comp: CachedRenderPipelineId,
}

fn init_outline(mut commands: Commands, assets: Res<AssetServer>, fs: Res<FullscreenShader>, cache: Res<PipelineCache>, dev: Res<RenderDevice>) {
    let t = || texture_2d(TextureSampleType::Float { filterable: true });
    let layout = BindGroupLayoutDescriptor::new(
        "outline_layout",
        &BindGroupLayoutEntries::sequential(ShaderStages::FRAGMENT, (t(), t(), sampler(SamplerBindingType::Filtering), uniform_buffer::<Outline>(true))),
    );
    let shader: Handle<Shader> = assets.load("embedded://bevyrender/outlinecomp.wesl");
    let comp = cache.queue_render_pipeline(RenderPipelineDescriptor {
        label: Some("outline_comp".into()),
        layout: vec![layout.clone()],
        vertex: fs.to_vertex_state(),
        fragment: Some(FragmentState {
            shader,
            entry_point: Some("fs_comp".into()),
            targets: vec![Some(ColorTargetState { format: TextureFormat::Rgba16Float, blend: None, write_mask: ColorWrites::ALL })],
            ..default()
        }),
        ..default()
    });
    let samp = dev.create_sampler(&SamplerDescriptor { mag_filter: FilterMode::Nearest, min_filter: FilterMode::Nearest, ..default() });
    commands.insert_resource(OutlinePipe { layout, samp, comp });
}

fn outline_system(
    view: ViewQuery<(&ViewTarget, &DynamicUniformIndex<Outline>)>,
    img: Option<Res<OutlineImage>>,
    images: Res<RenderAssets<GpuImage>>,
    pipe: Option<Res<OutlinePipe>>,
    cache: Res<PipelineCache>,
    uniforms: Res<ComponentUniforms<Outline>>,
    mut ctx: RenderContext,
) {
    let (vt, idx) = view.into_inner();
    let (Some(pipe), Some(img)) = (pipe, img) else { return };
    let (Some(uni), Some(p), Some(gi)) = (uniforms.uniforms().binding(), cache.get_render_pipeline(pipe.comp), images.get(&img.0)) else {
        return;
    };
    let pw = vt.post_process_write();
    let bg = ctx.render_device().create_bind_group(
        "outline_bind",
        &cache.get_bind_group_layout(&pipe.layout),
        &BindGroupEntries::sequential((pw.source, &gi.texture_view, &pipe.samp, uni.clone())),
    );
    let mut rp = ctx.command_encoder().begin_render_pass(&RenderPassDescriptor {
        label: Some("outline_comp"),
        color_attachments: &[Some(RenderPassColorAttachment { view: pw.destination, depth_slice: None, resolve_target: None, ops: Operations::default() })],
        depth_stencil_attachment: None,
        timestamp_writes: None,
        occlusion_query_set: None,
        multiview_mask: None,
    });
    rp.set_pipeline(p);
    rp.set_bind_group(0, &bg, &[idx.index()]);
    rp.draw(0..3, 0..1);
}

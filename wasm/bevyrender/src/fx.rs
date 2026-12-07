// Three's sprites, points and lines (js/bevyview.ts drawFx): one unlit material for the three (src/fx.wesl), its blending (none,
// normal, additive: three's SrcAlpha/One), depth test and depth write as three's material has them (the pipeline's key). Their
// meshes are lib.rs fx_mesh's: positions, uv (a point's corner), colours, in line topology for lines.
use bevy::mesh::MeshVertexBufferLayoutRef;
use bevy::pbr::{Material, MaterialPipeline, MaterialPipelineKey, MaterialPlugin};
use bevy::prelude::*;
use bevy::render::render_resource::*;
use bevy::shader::ShaderRef;

#[derive(Clone, Copy, Default, ShaderType)]
pub struct FxU {
    pub col: Vec4,
    pub a: Vec4,
    pub b: Vec4,
    pub m0: Vec4,
    pub m1: Vec4,
}

/// blend: 0 none, 1 normal, 3 additive; side: 0 front, 1 double, 2 back
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct FxKey {
    pub blend: u8,
    pub depth_test: bool,
    pub depth_write: bool,
    pub side: u8,
}

#[derive(Asset, AsBindGroup, TypePath, Clone)]
#[bind_group_data(FxKey)]
pub struct FxMat {
    #[uniform(0)]
    pub u: FxU,
    #[texture(1)]
    #[sampler(2)]
    pub map: Handle<Image>,
    pub key: FxKey,
}
impl From<&FxMat> for FxKey {
    fn from(m: &FxMat) -> FxKey {
        m.key
    }
}
impl Material for FxMat {
    fn vertex_shader() -> ShaderRef {
        "embedded://bevyrender/fx.wesl".into()
    }
    fn fragment_shader() -> ShaderRef {
        "embedded://bevyrender/fx.wesl".into()
    }
    fn alpha_mode(&self) -> AlphaMode {
        if self.key.blend == 0 { AlphaMode::Opaque } else { AlphaMode::Blend }
    }
    fn specialize(_: &MaterialPipeline, d: &mut RenderPipelineDescriptor, layout: &MeshVertexBufferLayoutRef, key: MaterialPipelineKey<Self>) -> Result<(), SpecializedMeshPipelineError> {
        let k = key.bind_group_data;
        d.vertex.buffers = vec![layout.0.get_layout(&[
            Mesh::ATTRIBUTE_POSITION.at_shader_location(0),
            Mesh::ATTRIBUTE_UV_0.at_shader_location(1),
            Mesh::ATTRIBUTE_COLOR.at_shader_location(2),
        ])?];
        let blend = match k.blend {
            0 => None,
            3 => Some(BlendState {
                color: BlendComponent { src_factor: BlendFactor::SrcAlpha, dst_factor: BlendFactor::One, operation: BlendOperation::Add },
                alpha: BlendComponent { src_factor: BlendFactor::Zero, dst_factor: BlendFactor::One, operation: BlendOperation::Add },
            }),
            _ => Some(BlendState {
                color: BlendComponent { src_factor: BlendFactor::SrcAlpha, dst_factor: BlendFactor::OneMinusSrcAlpha, operation: BlendOperation::Add },
                alpha: BlendComponent { src_factor: BlendFactor::One, dst_factor: BlendFactor::OneMinusSrcAlpha, operation: BlendOperation::Add },
            }),
        };
        if let Some(f) = d.fragment.as_mut() {
            for t in f.targets.iter_mut().flatten() {
                t.blend = blend;
            }
        }
        d.primitive.cull_mode = match k.side { 1 => None, 2 => Some(Face::Front), _ => Some(Face::Back) };
        if let Some(ds) = d.depth_stencil.as_mut() {
            ds.depth_write_enabled = Some(k.depth_write);
            if !k.depth_test {
                ds.depth_compare = Some(CompareFunction::Always);
            }
        }
        Ok(())
    }
}

pub struct FxPlugin;
impl Plugin for FxPlugin {
    fn build(&self, app: &mut App) {
        app.add_plugins(MaterialPlugin::<FxMat>::default());
        bevy::asset::embedded_asset!(app, "fx.wesl");
    }
}

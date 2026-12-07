// The game's own three ShaderMaterials, ported (js/bevyview.ts shMat): one material for them all (src/sh.wesl), the program a
// number in its uniforms (each a function there, three's GLSL in WGSL), 16 vec4s of its numbers and four textures. Its blending
// (none, normal, additive, premultiplied), depth test and write and side are the pipeline's key; vcol: the mesh has colours (the
// vertex entry that reads them). bias: the transparent sort's (three's renderOrder, where it matters: the reticle over the gun).
use bevy::mesh::MeshVertexBufferLayoutRef;
use bevy::pbr::{Material, MaterialPipeline, MaterialPipelineKey, MaterialPlugin};
use bevy::prelude::*;
use bevy::render::render_resource::*;
use bevy::shader::ShaderRef;

#[derive(Clone, Copy, Default, ShaderType)]
pub struct ShU {
    pub v: [Vec4; 16],
}

/// blend: 0 none, 1 normal, 3 additive, 4 premultiplied (One, OneMinusSrcAlpha); side: 0 front, 1 double, 2 back
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct ShKey {
    pub blend: u8,
    pub depth_test: bool,
    pub depth_write: bool,
    pub side: u8,
    pub vcol: bool,
    pub lines: bool,
}

#[derive(Asset, AsBindGroup, TypePath, Clone)]
#[bind_group_data(ShKey)]
pub struct ShMat {
    #[uniform(0)]
    pub u: ShU,
    #[texture(1)]
    #[sampler(2)]
    pub t0: Handle<Image>,
    #[texture(3)]
    #[sampler(4)]
    pub t1: Handle<Image>,
    #[texture(5)]
    #[sampler(6)]
    pub t2: Handle<Image>,
    #[texture(7)]
    #[sampler(8)]
    pub t3: Handle<Image>,
    pub key: ShKey,
    pub bias: f32,
}
impl From<&ShMat> for ShKey {
    fn from(m: &ShMat) -> ShKey {
        m.key
    }
}
impl Material for ShMat {
    fn vertex_shader() -> ShaderRef {
        "embedded://bevyrender/sh.wesl".into()
    }
    fn fragment_shader() -> ShaderRef {
        "embedded://bevyrender/sh.wesl".into()
    }
    fn alpha_mode(&self) -> AlphaMode {
        if self.key.blend == 0 { AlphaMode::Opaque } else { AlphaMode::Blend }
    }
    fn depth_bias(&self) -> f32 {
        self.bias
    }
    fn specialize(_: &MaterialPipeline, d: &mut RenderPipelineDescriptor, layout: &MeshVertexBufferLayoutRef, key: MaterialPipelineKey<Self>) -> Result<(), SpecializedMeshPipelineError> {
        let k = key.bind_group_data;
        // (lines: lib.rs fx_mesh's (position, uv, colour; line topology), read by vertex_l; else a mesh's position, normal, uv and
        // perhaps colours. Three entry points in the file: one must be named)
        if k.lines {
            d.vertex.buffers = vec![layout.0.get_layout(&[
                Mesh::ATTRIBUTE_POSITION.at_shader_location(0),
                Mesh::ATTRIBUTE_UV_0.at_shader_location(1),
                Mesh::ATTRIBUTE_COLOR.at_shader_location(2),
            ])?];
            d.vertex.entry_point = Some("vertex_l".into());
        } else {
            let mut at = vec![
                Mesh::ATTRIBUTE_POSITION.at_shader_location(0),
                Mesh::ATTRIBUTE_NORMAL.at_shader_location(1),
                Mesh::ATTRIBUTE_UV_0.at_shader_location(2),
            ];
            if k.vcol {
                at.push(Mesh::ATTRIBUTE_COLOR.at_shader_location(3));
            }
            d.vertex.buffers = vec![layout.0.get_layout(&at)?];
            d.vertex.entry_point = Some(if k.vcol { "vertex_c" } else { "vertex" }.into());
        }
        let add = |s: BlendFactor, t: BlendFactor| BlendComponent { src_factor: s, dst_factor: t, operation: BlendOperation::Add };
        let blend = match k.blend {
            0 => None,
            3 => Some(BlendState { color: add(BlendFactor::SrcAlpha, BlendFactor::One), alpha: add(BlendFactor::Zero, BlendFactor::One) }),
            4 => Some(BlendState { color: add(BlendFactor::One, BlendFactor::OneMinusSrcAlpha), alpha: add(BlendFactor::One, BlendFactor::OneMinusSrcAlpha) }),
            _ => Some(BlendState { color: add(BlendFactor::SrcAlpha, BlendFactor::OneMinusSrcAlpha), alpha: add(BlendFactor::One, BlendFactor::OneMinusSrcAlpha) }),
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

pub struct ShPlugin;
impl Plugin for ShPlugin {
    fn build(&self, app: &mut App) {
        app.add_plugins(MaterialPlugin::<ShMat>::default());
        bevy::asset::embedded_asset!(app, "sh.wesl");
    }
}

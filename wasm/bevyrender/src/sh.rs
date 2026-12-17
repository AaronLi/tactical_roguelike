// Every material of the module's own that isn't three's standard one (src/sh.wesl): the game's ShaderMaterials, ported
// (js/bevyview.ts shMat), three's sprites, points and lines (fx_material), a scope's lens (pip_material), the heat picture's bodies
// (nv.rs) and the evidence outline's shells (outline.rs). 16 vec4s of numbers (v[0].x the program) and four textures. The program
// is in the pipeline's key too, a shader def (SH_P<n>), so each is its own small shader, not one with every program in it. The
// rest of the key: blending (none, normal, additive, premultiplied, max), depth test and write, side, vcol (the mesh has colours),
// lines (an fx_mesh: position, uv, colour). The vertex layout picks the entry. bias: the transparent sort's (three's renderOrder,
// where it matters: the reticle over the gun).
use bevy::mesh::MeshVertexBufferLayoutRef;
use bevy::pbr::{Material, MaterialPipeline, MaterialPipelineKey, MaterialPlugin};
use bevy::prelude::*;
use bevy::render::render_resource::*;
use bevy::shader::{ShaderDefVal, ShaderRef};

#[derive(Clone, Copy, Default, ShaderType)]
pub struct ShU {
    pub v: [Vec4; 16],
}

/// The programs (sh.wesl's): 1 window, 2 reticle, 3 cone, 4 streaks, 5 rush, 6 fx (sprites, points, lines), 7 a scope's lens,
/// 8 heat, 9 an outline's shell, 10 a thermal sight's screen, 11 the hangar's televisions.
pub const P_FX: u8 = 6;
pub const P_PIP: u8 = 7;
pub const P_HEAT: u8 = 8;
pub const P_OUT: u8 = 9;

/// blend: 0 none, 1 normal, 3 additive, 4 premultiplied (One, OneMinusSrcAlpha), 5 max (One, One: the outline's bands); side: 0
/// front, 1 double, 2 back
#[derive(Clone, Copy, PartialEq, Eq, Hash, Default)]
pub struct ShKey {
    pub prog: u8,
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
        // (its shadow (Bevy's prepass shader): the mesh's own layout as Bevy makes it, the faces culled as the material has them; the
        // layout below is this shader's, at its own locations, not the prepass's)
        if d.label.as_deref() == Some("prepass_pipeline") {
            d.primitive.cull_mode = match k.side { 1 => None, 2 => Some(Face::Front), _ => Some(Face::Back) };
            return Ok(());
        }
        for st in [Some(&mut d.vertex.shader_defs), d.fragment.as_mut().map(|f| &mut f.shader_defs)].into_iter().flatten() {
            st.push(ShaderDefVal::Bool(format!("SH_P{}", k.prog).into(), true));
        }
        // (lines: lib.rs fx_mesh's (position, uv, colour; line topology), read by vertex_l. Heat: the position alone, and a skinned
        // body's joints (vertex_h, vertex_hs: Bevy's mesh pipeline gives the skin's bindings and SKINNED). An outline's shell: the
        // position and normal (vertex_n). Else a mesh's position, normal, uv and perhaps colours. Entry points by the name)
        if k.prog == P_HEAT {
            let skinned = layout.0.contains(Mesh::ATTRIBUTE_JOINT_INDEX);
            let mut at = vec![Mesh::ATTRIBUTE_POSITION.at_shader_location(0)];
            if skinned {
                at.push(Mesh::ATTRIBUTE_JOINT_INDEX.at_shader_location(6));
                at.push(Mesh::ATTRIBUTE_JOINT_WEIGHT.at_shader_location(7));
            }
            d.vertex.buffers = vec![layout.0.get_layout(&at)?];
            d.vertex.entry_point = Some(if skinned { "vertex_hs" } else { "vertex_h" }.into());
        } else if k.prog == P_OUT {
            d.vertex.buffers = vec![layout.0.get_layout(&[Mesh::ATTRIBUTE_POSITION.at_shader_location(0), Mesh::ATTRIBUTE_NORMAL.at_shader_location(1)])?];
            d.vertex.entry_point = Some("vertex_n".into());
        } else if k.lines {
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
            5 => {
                let max = BlendComponent { src_factor: BlendFactor::One, dst_factor: BlendFactor::One, operation: BlendOperation::Max };
                Some(BlendState { color: max, alpha: max })
            }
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

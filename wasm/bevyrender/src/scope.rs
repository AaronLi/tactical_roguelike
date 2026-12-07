// A scope's picture (js/render.ts _renderPip): a camera of its own, from the scope's lens along its axis, the level into an image
// (512 square, three's pipRT), with the level camera's fog stretched by the power (scopeReach) and its ambient; and the lens's
// material (src/pip.wesl, js/viewmodel.ts PIP_FS) showing it with the reticle. The camera's on while you're bringing the gun up
// or looking through it (OP_SCOPE). Not yet: a thermal sight's screen (js/nightvision.ts thermalMaterial).
use bevy::pbr::{Material, MaterialPlugin};
use bevy::prelude::*;
use bevy::render::render_resource::{AsBindGroup, ShaderType};
use bevy::shader::ShaderRef;

#[derive(Clone, Copy, Default, Debug, ShaderType)]
pub struct PipU {
    pub a: Vec4,     // live, the reticle, the computer, a mil's share of the lens's radius
    pub eye: Vec4,   // the eye over the lens
    pub illum: Vec4, // the lit reticle's colour
    pub poi: Vec4,   // the point of impact's cell, and whether there's one
}

#[derive(Asset, AsBindGroup, TypePath, Clone)]
pub struct PipMat {
    #[uniform(0)]
    pub u: PipU,
    #[texture(1)]
    #[sampler(2)]
    pub map: Handle<Image>,
    #[texture(3)]
    #[sampler(4)]
    pub rmap: Handle<Image>,
    #[texture(5)]
    #[sampler(6)]
    pub dmap: Handle<Image>,
}
impl Material for PipMat {
    fn fragment_shader() -> ShaderRef {
        "embedded://bevyrender/pip.wesl".into()
    }
}

pub struct ScopePlugin;
impl Plugin for ScopePlugin {
    fn build(&self, app: &mut App) {
        app.add_plugins(MaterialPlugin::<PipMat>::default());
        bevy::asset::embedded_asset!(app, "pip.wesl");
    }
}

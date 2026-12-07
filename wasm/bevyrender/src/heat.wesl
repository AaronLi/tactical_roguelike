// The heat picture's material (js/nightvision.ts _heatMat): what's warm, drawn plain, its heat (r) and its distance (g: 1 / (1 + d)),
// for the heat camera (src/nv.rs), which sees only the heat layer: the living and the dead bodies, the hot spots
import bevy_pbr::render::{forward_io::VertexOutput, mesh_view_bindings::view};

struct Heat { h: vec4<f32> };
@group(constants::MATERIAL_BIND_GROUP) @binding(0) var<uniform> heat: Heat;

@fragment
fn fragment(in: VertexOutput) -> @location(0) vec4<f32> {
    let d = distance(in.world_position.xyz, view.world_position);
    return vec4(heat.h.x, 1.0 / (1.0 + d), 0.0, 1.0);
}

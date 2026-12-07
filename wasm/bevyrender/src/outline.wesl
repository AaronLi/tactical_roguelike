// The evidence outline's shells (js/views.ts outlineMats; src/outline.rs): drawn by the outline camera into an image, each a band
// pushed out along its smoothed normals by px pixels on the screen (three's res: the window's size), its opacity in its channel (r
// yellow, g the blue halo, b the silhouette), kept by the largest (blend max: three's stencil, each pixel the innermost band's).
import bevy_pbr::render::{mesh_functions, mesh_view_bindings::view, view_transformations::position_world_to_clip};

struct Ou { u: vec4<f32>, c: vec4<f32> }; // px, opacity, res (x, y); the channel
@group(constants::MATERIAL_BIND_GROUP) @binding(0) var<uniform> o: Ou;

struct V {
    @builtin(instance_index) ii: u32,
    @location(0) position: vec3<f32>,
    @location(1) normal: vec3<f32>,
};
struct Out { @builtin(position) pos: vec4<f32> };

@vertex
fn vertex(v: V) -> Out {
    let w = mesh_functions::get_world_from_local(v.ii);
    let wp = mesh_functions::mesh_position_local_to_world(w, vec4(v.position, 1.0));
    var clip = position_world_to_clip(wp.xyz);
    let wn = mesh_functions::mesh_normal_local_to_world(v.normal, v.ii);
    let vn = (view.view_from_world * vec4(wn, 0.0)).xyz;
    let d = (view.clip_from_view * vec4(normalize(vn), 0.0)).xy;
    let l = length(d);
    if (l > 1e-5 && o.u.x > 0.0) {
        clip = vec4(clip.xy + d / l * o.u.x * clip.w * 2.0 / o.u.zw, clip.zw);
    }
    return Out(clip);
}

@fragment
fn fragment() -> @location(0) vec4<f32> {
    return o.c * o.u.y;
}

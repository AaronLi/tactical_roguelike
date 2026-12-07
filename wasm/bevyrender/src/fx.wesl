// Three's SpriteMaterial, PointsMaterial and LineBasicMaterial (src/fx.rs FxMat), unlit as three's are:
//   lines   the mesh as it is (line topology: lib.rs fx_mesh)
//   sprite  three's sprite vertex shader: a quad (±0.5) about the object's origin, in view space, its size the object's scale
//           (times the distance without size attenuation), turned by the rotation, offset by the centre
//   points  each point four corners (uv: the corner, 0..1), pushed out on the screen as three's gl_PointSize would size it: size ×
//           (half the frame's height / depth) pixels with attenuation (the clip offset size/2, independent of the lens), size pixels
//           without; the map read at three's (PointCoord.x, 1 - PointCoord.y)
// colour × vertex colour × map, opacity; alpha test; three's fog. The sky's (flag 16: three draws it first, untested, and the rest
// over it) is put on the far plane, depth-tested: it shows only where nothing else is drawn.
import bevy_pbr::render::{mesh_functions, mesh_view_bindings::{view, fog}, view_transformations::position_world_to_clip};

struct Fx {
    col: vec4<f32>, // colour, opacity
    a: vec4<f32>,   // mode (0 lines, 1 sprite, 2 points), size, size attenuation (0/1), rotation
    b: vec4<f32>,   // centre (x, y), alpha test, flags (1 map, 2 vertex colours, 4 fog, 8 additive, 16 the sky's: on the far plane)
    m0: vec4<f32>,  // the map's uv transform, row 0
    m1: vec4<f32>,  // row 1
};
@group(constants::MATERIAL_BIND_GROUP) @binding(0) var<uniform> fx: Fx;
@group(constants::MATERIAL_BIND_GROUP) @binding(1) var map: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(2) var samp: sampler;

struct V {
    @builtin(instance_index) ii: u32,
    @location(0) position: vec3<f32>,
    @location(1) uv: vec2<f32>,
    @location(2) color: vec4<f32>,
};
struct Out {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) color: vec4<f32>,
    @location(2) world: vec3<f32>,
};

fn has(f: u32) -> bool { return (u32(fx.b.w) & f) != 0u; }

@vertex
fn vertex(v: V) -> Out {
    var o: Out;
    let w = mesh_functions::get_world_from_local(v.ii);
    let mode = i32(fx.a.x);
    o.uv = v.uv;
    o.color = v.color;
    if (mode == 1) {
        var mv = view.view_from_world * (w * vec4(0.0, 0.0, 0.0, 1.0));
        var scale = vec2(length(w[0].xyz), length(w[1].xyz));
        if (fx.a.z < 0.5) { scale *= -mv.z; }
        let al = (v.position.xy - (fx.b.xy - vec2(0.5))) * scale;
        let r = fx.a.w;
        mv = vec4(mv.xy + vec2(cos(r) * al.x - sin(r) * al.y, sin(r) * al.x + cos(r) * al.y), mv.zw);
        o.pos = view.clip_from_view * mv;
        o.world = (view.world_from_view * mv).xyz;
        if (has(16u)) { o.pos.z = 0.0; }
        return o;
    }
    let wp = mesh_functions::mesh_position_local_to_world(w, vec4(v.position, 1.0));
    o.world = wp.xyz;
    var clip = position_world_to_clip(wp.xyz);
    if (mode == 2) {
        let res = view.viewport.zw;
        let k = v.uv * 2.0 - 1.0;
        var half: vec2<f32>;
        if (fx.a.z > 0.5) { half = vec2(fx.a.y * 0.5 * res.y / res.x, fx.a.y * 0.5); }
        else { half = vec2(fx.a.y / res.x, fx.a.y / res.y) * clip.w; }
        clip = vec4(clip.xy + k * half, clip.zw);
    }
    o.pos = clip;
    if (has(16u)) { o.pos.z = 0.0; }
    return o;
}

@fragment
fn fragment(in: Out) -> @location(0) vec4<f32> {
    var c = fx.col;
    if (has(2u)) { c *= in.color; }
    if (has(1u)) {
        let uv = vec2(dot(fx.m0.xyz, vec3(in.uv, 1.0)), dot(fx.m1.xyz, vec3(in.uv, 1.0)));
        c *= textureSample(map, samp, uv);
    }
    if (fx.b.z > 0.0 && c.a < fx.b.z) { discard; }
    if (has(4u) && fog.mode != 0u) {
        let d = distance(in.world, view.world_position);
        var f = 0.0;
        if (fog.mode == 1u) { f = 1.0 - clamp((fog.be.y - d) / (fog.be.y - fog.be.x), 0.0, 1.0); }
        else if (fog.mode == 3u) { let x = d * fog.be.x; f = 1.0 - 1.0 / exp(x * x); }
        else if (fog.mode == 2u) { f = 1.0 - 1.0 / exp(d * fog.be.x); }
        c = vec4(mix(c.rgb, fog.base_color.rgb, f * fog.base_color.a), c.a);
    }
    return c;
}

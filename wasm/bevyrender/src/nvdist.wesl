// Night vision's distance and heat (src/nv.rs; js/nightvision.ts nvDistMaterial, _heatPass, _heatVm), at half the size:
//   fs_dist  on the level's camera, once it's drawn: the distance (g: 1 / (1 + d), 0 far off) from its depth (Bevy's reversed,
//            infinite: depth = near / z)
//   fs_vm    on the hands' camera: the heat (r) and the distance (g) together: the room's temperature, the warm bodies and hot
//            spots (the heat camera's picture, src/sh.wesl's heat program) where they're no farther than the level there (walls stop it), and
//            the gun in your hands over it all, near and at the room's temperature (where the hands' depth has anything)
// (the two passes' bindings kept apart: one module, two layouts)
import bevy_core_pipeline::fullscreen_vertex_shader::FullscreenVertexOutput;

struct NvLevel { p: vec4<f32> }; // near, the view's half-width and half-height at a metre
@group(0) @binding(0) var depth0: texture_depth_2d;
@group(0) @binding(1) var<uniform> lvl: NvLevel;
@group(0) @binding(2) var lvl_t: texture_2d<f32>;
@group(0) @binding(3) var depth1: texture_depth_2d;
@group(0) @binding(4) var heat_i: texture_2d<f32>;
@group(0) @binding(5) var near_s: sampler_comparison;

// a depth, read by comparisons (ref <= depth, nearest), halving the range each time: naga gives GLSL a depth texture only as a
// shadow sampler, which can't be read plainly; twenty steps are finer than the half-size picture needs
fn depth0_at(uv: vec2<f32>) -> f32 {
    var lo = 0.0;
    var hi = 1.0;
    for (var i = 0; i < 20; i++) {
        let mid = 0.5 * (lo + hi);
        if (textureSampleCompareLevel(depth0, near_s, uv, mid) > 0.5) { lo = mid; } else { hi = mid; }
    }
    return lo;
}

fn px(t: vec2<u32>, uv: vec2<f32>) -> vec2<i32> { return min(vec2<i32>(uv * vec2<f32>(t)), vec2<i32>(t) - 1); }

@fragment
fn fs_dist(in: FullscreenVertexOutput) -> @location(0) vec4<f32> {
    let d = depth0_at(in.uv);
    if (d <= 0.0) { return vec4(0.0, 0.0, 0.0, 1.0); }
    let z = lvl.p.x / d;
    let ndc = vec2(in.uv.x * 2.0 - 1.0, 1.0 - in.uv.y * 2.0);
    let dist = z * length(vec3(ndc * lvl.p.yz, 1.0));
    return vec4(0.0, 1.0 / (1.0 + dist), 0.0, 1.0);
}

@fragment
fn fs_vm(in: FullscreenVertexOutput) -> @location(0) vec4<f32> {
    var dq = textureLoad(lvl_t, px(textureDimensions(lvl_t), in.uv), 0).g;
    var h = select(0.0, 0.16, dq > 0.0); // (the room's temperature; the sky, nothing: cold)
    let b = textureLoad(heat_i, px(textureDimensions(heat_i), in.uv), 0);
    if (b.g > 0.0 && b.g >= dq * 0.985) { h = b.r; dq = max(dq, b.g); } // (no farther than the level there, to a percent or two)
    if (textureSampleCompareLevel(depth1, near_s, in.uv, 1e-7) > 0.5) { h = 0.16; dq = 1.0 / 2.1; } // (js/nightvision.ts NV_VM_D)
    return vec4(h, dq, 0.0, 1.0);
}

// A thermal sight's picture (src/thermal.rs): heat (r) and distance (g: 1 / (1 + d), 0 far off) as js/nightvision.ts _heatPass draws
// it, on the scope camera once the level's drawn: the level cold from its depth (each pixel's place and facing), the warm over it.
import bevy_core_pipeline::fullscreen_vertex_shader::FullscreenVertexOutput;

struct ThScope { world: mat4x4<f32>, p: vec4<f32> }; // its world matrix; near, tan(half its field), a texel across, down
@group(0) @binding(0) var depth: texture_depth_2d;
@group(0) @binding(1) var near_s: sampler_comparison;
@group(0) @binding(2) var heat: texture_2d<f32>;
@group(0) @binding(3) var<uniform> th: ThScope;

// a depth, read by comparisons, halving the range each time (src/nvdist.wesl's: naga gives GLSL a depth texture only as a shadow
// sampler); 24 steps, fine enough for the facing worked out from neighbours
fn depth_at(uv: vec2<f32>) -> f32 {
    var lo = 0.0;
    var hi = 1.0;
    for (var i = 0; i < 24; i++) {
        let mid = 0.5 * (lo + hi);
        if (textureSampleCompareLevel(depth, near_s, uv, mid) > 0.5) { lo = mid; } else { hi = mid; }
    }
    return lo;
}
// the view-space place at uv (Bevy's reversed, infinite depth: z = near / depth), or none
fn at(uv: vec2<f32>) -> vec4<f32> {
    let d = depth_at(uv);
    if (d <= 0.0) { return vec4(0.0); }
    let z = th.p.x / d;
    let ndc = vec2(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
    return vec4(ndc * th.p.y * z, -z, 1.0);
}

@fragment
fn fragment(in: FullscreenVertexOutput) -> @location(0) vec4<f32> {
    let v = at(in.uv);
    var h = 0.0;
    var dq = 0.0;
    if (v.w > 0.0) {
        // its facing, from the places two texels across and down (whichever side's nearer: no slope across an edge)
        let sx = th.p.z * 2.0;
        let sy = th.p.w * 2.0;
        let ax = at(in.uv + vec2(sx, 0.0));
        let bx = at(in.uv - vec2(sx, 0.0));
        let ay = at(in.uv + vec2(0.0, sy));
        let by = at(in.uv - vec2(0.0, sy));
        let dx = select(v.xyz - bx.xyz, ax.xyz - v.xyz, ax.w > 0.0 && (bx.w <= 0.0 || abs(ax.z - v.z) < abs(bx.z - v.z)));
        let dy = select(v.xyz - by.xyz, ay.xyz - v.xyz, ay.w > 0.0 && (by.w <= 0.0 || abs(ay.z - v.z) < abs(by.z - v.z)));
        var n = normalize(cross(dy, dx));
        if (dot(n, v.xyz) > 0.0) { n = -n; } // (facing the eye)
        let wn = normalize((th.world * vec4(n, 0.0)).xyz);
        let w = (th.world * vec4(v.xyz, 1.0)).xyz;
        // (js/nightvision.ts _heatMat's cold: the room's temperature, the floor's a touch warmer than the walls, a slow mottle)
        h = 0.16 + 0.04 * wn.y + 0.02 * sin(w.x * 1.7 + w.y * 0.9) * sin(w.z * 1.3 - w.y * 0.7);
        dq = 1.0 / (1.0 + length(v.xyz));
    }
    let t = vec2<i32>(textureDimensions(heat));
    let b = textureLoad(heat, min(vec2<i32>(in.uv * vec2<f32>(t)), t - 1), 0);
    if (b.g > 0.0 && b.g >= dq * 0.985) { h = b.r; dq = max(dq, b.g); } // (what's warm, no farther than the level there, to a percent or two)
    return vec4(h, dq, 0.0, 1.0);
}

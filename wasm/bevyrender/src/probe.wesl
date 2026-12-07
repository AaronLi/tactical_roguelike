// A room's reflection (src/probe.rs, js/probes.ts): its six faces as the probe camera took them, packed into an octahedral map,
// then blurred a level at a time for rougher surfaces, each level put into the room's tile of the atlas the lit materials read
// (src/lightgrid.wesl lg_env).
import bevy_core_pipeline::fullscreen_vertex_shader::FullscreenVertexOutput;

struct Pp { a: vec4<f32> }; // the level's size (texels), its blur (radians), the tile's corner x, y in the atlas level (texels)

// a direction to its place on the octahedral map (0..1; the +y half in the middle diamond) and back
fn oct_enc(d: vec3<f32>) -> vec2<f32> {
    var p = d.xz / (abs(d.x) + abs(d.y) + abs(d.z));
    if (d.y < 0.0) { p = (1.0 - abs(p.yx)) * select(vec2(-1.0), vec2(1.0), p >= vec2(0.0)); }
    return p * 0.5 + 0.5;
}
fn oct_dec(uv: vec2<f32>) -> vec3<f32> {
    let p = uv * 2.0 - 1.0;
    var n = vec3(p.x, 1.0 - abs(p.x) - abs(p.y), p.y);
    if (n.y < 0.0) { let q = (1.0 - abs(n.zx)) * select(vec2(-1.0), vec2(1.0), n.xz >= vec2(0.0)); n = vec3(q.x, n.y, q.y); }
    return normalize(n);
}
// a face's frame (src/probe.rs face_dir: a camera looking along f, its up y but for the floor's and the ceiling's)
fn face_f(i: i32) -> vec3<f32> {
    switch i {
        case 0: { return vec3(1.0, 0.0, 0.0); }
        case 1: { return vec3(-1.0, 0.0, 0.0); }
        case 2: { return vec3(0.0, 1.0, 0.0); }
        case 3: { return vec3(0.0, -1.0, 0.0); }
        case 4: { return vec3(0.0, 0.0, 1.0); }
        default: { return vec3(0.0, 0.0, -1.0); }
    }
}

@group(0) @binding(0) var f0: texture_2d<f32>;
@group(0) @binding(1) var f1: texture_2d<f32>;
@group(0) @binding(2) var f2: texture_2d<f32>;
@group(0) @binding(3) var f3: texture_2d<f32>;
@group(0) @binding(4) var f4: texture_2d<f32>;
@group(0) @binding(5) var f5: texture_2d<f32>;
@group(0) @binding(6) var fs: sampler;

// the sharpest level: each texel's direction looked up on the face it falls on
@fragment
fn pack(in: FullscreenVertexOutput) -> @location(0) vec4<f32> {
    let d = oct_dec(in.uv);
    let a = abs(d);
    var i = select(5, 4, d.z > 0.0);
    if (a.x >= a.y && a.x >= a.z) { i = select(1, 0, d.x > 0.0); } else if (a.y >= a.z) { i = select(3, 2, d.y > 0.0); }
    let f = face_f(i);
    let up = select(vec3(0.0, 1.0, 0.0), vec3(0.0, 0.0, -1.0), abs(f.y) > 0.5);
    let r = normalize(cross(f, up));
    let u = cross(r, f);
    let z = dot(d, f);
    let uv = vec2(0.5 + 0.5 * dot(d, r) / z, 0.5 - 0.5 * dot(d, u) / z);
    var c = vec4(0.0);
    switch i {
        case 0: { c = textureSampleLevel(f0, fs, uv, 0.0); }
        case 1: { c = textureSampleLevel(f1, fs, uv, 0.0); }
        case 2: { c = textureSampleLevel(f2, fs, uv, 0.0); }
        case 3: { c = textureSampleLevel(f3, fs, uv, 0.0); }
        case 4: { c = textureSampleLevel(f4, fs, uv, 0.0); }
        default: { c = textureSampleLevel(f5, fs, uv, 0.0); }
    }
    return vec4(max(c.rgb, vec3(0.0)), 1.0);
}

// The studio (js/render.ts _envMap, three's PMREM of it): a dome, its colour from the ground's to the sky's by height (its vertices'),
// and three white softboxes, seen from its middle; as soft as three's (sigma 0.04): each texel's direction's 5 × 5 round it.
fn s2l(c: vec3<f32>) -> vec3<f32> { return select(pow((c + 0.055) / 1.055, vec3(2.4)), c / 12.92, c <= vec3(0.04045)); }
fn box_hit(d: vec3<f32>, c: vec3<f32>, h: vec3<f32>) -> bool {
    let inv = 1.0 / select(d, vec3(1e-6), abs(d) < vec3(1e-6));
    let t0 = (c - h) * inv;
    let t1 = (c + h) * inv;
    let a = min(t0, t1);
    let b = max(t0, t1);
    return min(min(b.x, b.y), b.z) >= max(max(max(a.x, a.y), a.z), 0.0);
}
fn studio_c(d: vec3<f32>) -> vec3<f32> {
    if (box_hit(d, vec3(0.0, 8.0, 0.0), vec3(4.0, 0.1, 2.0)) || box_hit(d, vec3(6.0, 3.0, -4.0), vec3(0.1, 2.0, 1.5)) || box_hit(d, vec3(-7.0, 2.0, 3.0), vec3(0.1, 1.5, 1.5))) {
        return vec3(1.0);
    }
    return mix(s2l(vec3(28.0, 26.0, 23.0) / 255.0), s2l(vec3(139.0, 147.0, 156.0) / 255.0), clamp(d.y * 0.5 + 0.5, 0.0, 1.0));
}
@fragment
fn studio(in: FullscreenVertexOutput) -> @location(0) vec4<f32> {
    let d = oct_dec(in.uv);
    let t = normalize(cross(select(vec3(0.0, 1.0, 0.0), vec3(1.0, 0.0, 0.0), abs(d.y) > 0.9), d));
    let b = cross(d, t);
    var c = vec3(0.0);
    var w = 0.0;
    for (var j = -2; j <= 2; j++) {
        for (var i = -2; i <= 2; i++) {
            let o = vec2(f32(i), f32(j)) * 0.75;
            let k = exp(-0.5 * dot(o, o) / (0.75 * 0.75 * 1.5));
            c += studio_c(normalize(d + (t * o.x + b * o.y) * 0.04)) * k;
            w += k;
        }
    }
    return vec4(c / w, 1.0);
}

@group(0) @binding(7) var src: texture_2d<f32>; // (the blur's and the put's: bindings of their own, apart from the pack's)
@group(0) @binding(8) var src_s: sampler;
@group(0) @binding(9) var<uniform> pp: Pp;

// a level from the one before (twice its size): each texel's direction, the one before read round it on the sphere, 5 × 5 in a
// Gaussian of the blur's width (so no seams where the map folds)
@fragment
fn blur(in: FullscreenVertexOutput) -> @location(0) vec4<f32> {
    let d = oct_dec(in.uv);
    let t = normalize(cross(select(vec3(0.0, 1.0, 0.0), vec3(1.0, 0.0, 0.0), abs(d.y) > 0.9), d));
    let b = cross(d, t);
    let sg = pp.a.y;
    var c = vec3(0.0);
    var w = 0.0;
    for (var j = -2; j <= 2; j++) {
        for (var i = -2; i <= 2; i++) {
            let o = vec2(f32(i), f32(j)) * 0.75;
            let k = exp(-0.5 * dot(o, o) / (0.75 * 0.75 * 1.5));
            let dd = normalize(d + (t * o.x + b * o.y) * sg);
            c += textureSampleLevel(src, src_s, oct_enc(dd), 0.0).rgb * k;
            w += k;
        }
    }
    return vec4(c / w, 1.0);
}

// a level put into its tile of the atlas (the pass's viewport is the tile)
@fragment
fn put(in: FullscreenVertexOutput) -> @location(0) vec4<f32> {
    let s = i32(pp.a.x);
    return textureLoad(src, clamp(vec2<i32>(in.uv * pp.a.x), vec2(0), vec2(s - 1)), 0);
}

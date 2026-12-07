// The game's own three ShaderMaterials, ported (src/sh.rs ShMat; js/bevyview.ts shMat sends their numbers). sh.v[0].x is the
// program; each is three's shader in WGSL, its numbers in sh.v[1..]:
//   1 window   the night street out of a window (js/furnmesh.ts outsideMaterial): v1.x drop; t0 sky, t1 near (sampled as written)
//   2 reticle  a reflex sight's dot and ring (js/viewmodel.ts RETICLE_*): a quad of spanPx pixels about its point, and the sight's
//              glass (three's stencil mask) as a shape the view ray must pass through:
//              v1 pxPerTan, spanPx, dotMOA, ringMOA; v2 ticks, holo, t, nvDim; v3 colour; v4 core;
//              v5 the glass's centre, round; v6 its x axis (unit), half width; v7 its y axis, half height; v8 its normal
//   3 cone     a weapon light's beam in the air (js/render.ts tacLight): vertex colours, brightest face-on, cut by its light's shadow
//              (three: the light's shadow map, bound to it; here Bevy's own spot light at its apex, v1.xyz, found among the
//              fragment's cluster's, and its shadow: shadows::fetch_spot_shadow). Additive, untoned (small: as it is)
//   4 streaks  the drive's smear of the stars (js/shipmodel.ts stars: lm), lines: v1 f, k; v2.x tm; head in uv.x
//   5 rush     the motes going by her (rm): v1 f, k; v3 tr, R; v4.x mk; head in uv.x
//   (4 and 5 are the sky's, sh.v[0].y: three draws them first, untested, the rest over them; on the far plane here, tested.
//   Additive, untoned and unencoded in three (added to the picture as shown): decoded to light here, right over black space)
//   6 fx       three's sprites, points and lines (js/bevyview.ts drawFx), lines: v1 colour, opacity; v2 mode (0 lines, 1 sprite,
//              2 points), size, size attenuation, rotation; v3 centre (x, y), alpha test, flags (1 map, 2 vertex colours, 4 fog,
//              8 additive, 16 the sky's: on the far plane); v4, v5 the map's uv transform's rows; t0 the map
//   7 pip      a scope's lens (js/viewmodel.ts PIP_FS): v1 live, the reticle, the computer, a mil's share of the radius; v2 the eye;
//              v3 the lit reticle's colour; v4 the point of impact's cell, and whether; t0 the scope camera's picture, t1 the
//              reticle's, t2 the readout's
//   8 heat     the heat picture's bodies (js/nightvision.ts _heatMat, src/nv.rs): v1.x how warm; skinned or not
//   10 thermal a thermal sight's screen (js/nightvision.ts thermalMaterial): v1 live, zoom, palette, dim; v2.x pmil; t0 the scope
//              camera's picture, heat (src/thermal.rs), t1 the readout
//   11 tv      the hangar's televisions (js/highlights.ts mount): v1 live, time, screen (its lines: not the video's); t0 the picture (a view of its own's image, js/bevyview.ts
//              studioTex: untoned light, its top row first), t1 the graphics over it
//   9 outline  an evidence outline's shell (js/views.ts outlineMats, src/outline.rs): v1 its push (px), opacity, three's res; v2 its
//              channel; blended by the largest
// Three draws 1 to 5 untoned (no tonemapping_fragment in them); here the tone pass (src/tone.wesl) follows, so what they write is
// un-toned first (un_tone: what the tone curve turns into it). The program is the pipeline's too (sh.rs: SH_P<n>): prog() a
// constant in each, so only its own code is kept.
import bevy_pbr::render::{mesh_functions, mesh_view_bindings::{view, fog}, view_transformations::position_world_to_clip, skinning};
import bevy_pbr::render::{clustered_forward as clustering, shadows, mesh_view_bindings as vb, mesh_view_types::POINT_LIGHT_FLAGS_SHADOWS_ENABLED_BIT};

struct Sh { v: array<vec4<f32>, 16> };
@group(constants::MATERIAL_BIND_GROUP) @binding(0) var<uniform> sh: Sh;
@group(constants::MATERIAL_BIND_GROUP) @binding(1) var t0: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(2) var s0: sampler;
@group(constants::MATERIAL_BIND_GROUP) @binding(3) var t1: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(4) var s1: sampler;
@group(constants::MATERIAL_BIND_GROUP) @binding(5) var t2: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(6) var s2: sampler;
@group(constants::MATERIAL_BIND_GROUP) @binding(7) var t3: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(8) var s3: sampler;

const K: f32 = 0.76;
const D: f32 = 0.24;
// (src/tone.wesl bp_tone's inverse: the light that tones to c. Its shoulder takes a brightest channel m to f and mixes a part a of
// the way to grey f; both undone. A colour too saturated to come out of that mix as bright as it is (a red cross at full) is
// dimmed to the brightest it can be and keep its hue, rather than toned to white)
fn tone_m(f: f32) -> f32 { return D * D / max(1.0 - f, 1e-3) - D + K; }
fn tone_a(f: f32) -> f32 { return 1.0 - 1.0 / (0.15 * (tone_m(f) - f) + 1.0); }
fn un_tone(c0: vec3<f32>) -> vec3<f32> {
    let f0 = max(c0.r, max(c0.g, c0.b));
    if (f0 < K) { return c0; }
    var f = min(f0, 0.999);
    var c = c0 * (f / f0);
    let s = min(c.r, min(c.g, c.b)) / f;
    if (tone_a(f) > s) {
        var lo = K;
        var hi = f;
        for (var i = 0; i < 12; i++) {
            let mid = 0.5 * (lo + hi);
            if (tone_a(mid) > s) { hi = mid; } else { lo = mid; }
        }
        c *= lo / f;
        f = lo;
    }
    let a = tone_a(f);
    return (c - vec3(a * f)) / (1.0 - a) * (tone_m(f) / f);
}

fn dec(c: vec3<f32>) -> vec3<f32> {
    return select(pow((c + 0.055) / 1.055, vec3(2.4)), c / 12.92, c <= vec3(0.04045));
}
const E0: f32 = 0.15;

struct V {
    @builtin(instance_index) ii: u32,
    @location(0) position: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) uv: vec2<f32>,
};
struct VC {
    @builtin(instance_index) ii: u32,
    @location(0) position: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) uv: vec2<f32>,
    @location(3) color: vec4<f32>,
};
struct VL {
    @builtin(instance_index) ii: u32,
    @location(0) position: vec3<f32>,
    @location(1) uv: vec2<f32>,
    @location(2) color: vec4<f32>,
};
struct Out {
    @builtin(position) pos: vec4<f32>,
    @location(0) world: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) uv: vec2<f32>,
    @location(3) color: vec4<f32>,
    @location(4) p: vec2<f32>,  // the reticle's: its pixel offset from the point
    @location(5) mv: vec3<f32>, // the view-space position
};

fn prog() -> i32 {
    @if(SH_P1) { return 1; }
    @if(SH_P2) { return 2; }
    @if(SH_P3) { return 3; }
    @if(SH_P4) { return 4; }
    @if(SH_P5) { return 5; }
    @if(SH_P6) { return 6; }
    @if(SH_P7) { return 7; }
    @if(SH_P8) { return 8; }
    @if(SH_P9) { return 9; }
    @if(SH_P10) { return 10; }
    @if(SH_P11) { return 11; }
    return i32(sh.v[0].x);
}

fn vert(ii: u32, position: vec3<f32>, normal: vec3<f32>, uv: vec2<f32>, color: vec4<f32>) -> Out {
    var o: Out;
    let w = mesh_functions::get_world_from_local(ii);
    o.uv = uv;
    o.color = color;
    o.p = vec2(0.0);
    if (prog() == 2) {
        var mv = view.view_from_world * (w * vec4(0.0, 0.0, 0.0, 1.0));
        let span = sh.v[1].y;
        mv = vec4(mv.xy + position.xy * (span / max(sh.v[1].x, 1.0)) * -mv.z, mv.zw);
        o.p = position.xy * span;
        o.pos = view.clip_from_view * mv;
        o.world = (view.world_from_view * mv).xyz;
        o.mv = mv.xyz;
        o.normal = vec3(0.0, 0.0, 1.0);
        return o;
    }
    let wp = mesh_functions::mesh_position_local_to_world(w, vec4(position, 1.0));
    o.world = wp.xyz;
    o.normal = mesh_functions::mesh_normal_local_to_world(normal, ii); // (three's normalMatrix: right for a cone scaled out of round)
    o.pos = position_world_to_clip(wp.xyz);
    o.mv = (view.view_from_world * wp).xyz;
    return o;
}

fn hash3(p: vec3<f32>) -> f32 { return fract(sin(dot(p, vec3(12.9898, 78.233, 37.719))) * 43758.5453); }
fn gmod3(x: vec3<f32>, y: f32) -> vec3<f32> { return x - y * floor(x / y); }
// the drive's lines: where each end is (three's vertex shaders), and its colour
@vertex
fn vertex_l(v: VL) -> Out {
    var o: Out;
    let w = mesh_functions::get_world_from_local(v.ii);
    if (prog() == 6) { return fx_vertex(v, w); }
    let head = v.uv.x;
    let f = sh.v[1].xyz;
    let k = sh.v[1].w;
    var q: vec3<f32>;
    var c: vec3<f32>;
    if (prog() == 4) {
        let d = normalize(v.position);
        let tm = sh.v[2].x;
        let s = fract(hash3(v.position) + tm * (0.5 + 0.8 * hash3(v.position.yzx)));
        var e = d - f * dot(d, f);
        let le = length(e);
        e = select(normalize(cross(f, vec3(0.3, 1.0, 0.2))), e / le, le > 1e-4);
        let th = mix(0.02, 2.5, s * s);
        let a = select(max(0.0, th - k * (0.12 + 0.8 * s)), th, head > 0.5);
        q = (f * cos(a) + e * sin(a)) * 900.0;
        let fade = smoothstep(0.06, 0.45, th) * (1.0 - smoothstep(0.82, 1.0, s));
        c = v.color.rgb * mix(0.12, 1.25, head) * fade * min(1.0, k * 5.0);
    } else {
        let rr = sh.v[3].w;
        let p = gmod3(v.position - sh.v[3].xyz + rr, 2.0 * rr) - rr;
        let dd = length(p);
        q = select(p + f * (k * 260.0), p, head > 0.5);
        let fade = (1.0 - smoothstep(0.5 * rr, rr, dd)) * smoothstep(6.0, 40.0, dd);
        c = v.color.rgb * mix(0.0, 1.3, head) * fade * clamp(sh.v[4].x * 4.0 - 0.05, 0.0, 1.0);
    }
    let wp = mesh_functions::mesh_position_local_to_world(w, vec4(q, 1.0));
    o.world = wp.xyz;
    o.pos = position_world_to_clip(wp.xyz);
    if (sh.v[0].y > 0.5) { o.pos.z = 0.0; }
    o.mv = (view.view_from_world * wp).xyz;
    o.normal = vec3(0.0, 0.0, 1.0);
    o.uv = v.uv;
    o.color = vec4(c, 1.0);
    o.p = vec2(0.0);
    return o;
}

// ---------------------------------------------------------------- 6 fx's vertex
//   lines   the mesh as it is (line topology: lib.rs fx_mesh)
//   sprite  three's sprite vertex shader: a quad (±0.5) about the object's origin, in view space, its size the object's scale
//           (times the distance without size attenuation), turned by the rotation, offset by the centre
//   points  each point four corners (uv: the corner, 0..1), pushed out on the screen as three's gl_PointSize would size it: size ×
//           (half the frame's height / depth) pixels with attenuation (the clip offset size/2, independent of the lens), size pixels
//           without; the map read at three's (PointCoord.x, 1 - PointCoord.y)
fn fx_has(f: u32) -> bool { return (u32(sh.v[3].w) & f) != 0u; }
fn fx_vertex(v: VL, w: mat4x4<f32>) -> Out {
    var o: Out;
    let mode = i32(sh.v[2].x);
    o.uv = v.uv;
    o.color = v.color;
    o.normal = vec3(0.0, 0.0, 1.0);
    o.p = vec2(0.0);
    if (mode == 1) {
        var mv = view.view_from_world * (w * vec4(0.0, 0.0, 0.0, 1.0));
        var scale = vec2(length(w[0].xyz), length(w[1].xyz));
        if (sh.v[2].z < 0.5) { scale *= -mv.z; }
        let al = (v.position.xy - (sh.v[3].xy - vec2(0.5))) * scale;
        let r = sh.v[2].w;
        mv = vec4(mv.xy + vec2(cos(r) * al.x - sin(r) * al.y, sin(r) * al.x + cos(r) * al.y), mv.zw);
        o.pos = view.clip_from_view * mv;
        o.world = (view.world_from_view * mv).xyz;
        o.mv = mv.xyz;
        if (fx_has(16u)) { o.pos.z = 0.0; }
        return o;
    }
    let wp = mesh_functions::mesh_position_local_to_world(w, vec4(v.position, 1.0));
    o.world = wp.xyz;
    o.mv = (view.view_from_world * wp).xyz;
    var clip = position_world_to_clip(wp.xyz);
    if (mode == 2) {
        let res = view.viewport.zw;
        let k = v.uv * 2.0 - 1.0;
        var half: vec2<f32>;
        if (sh.v[2].z > 0.5) { half = vec2(sh.v[2].y * 0.5 * res.y / res.x, sh.v[2].y * 0.5); }
        else { half = vec2(sh.v[2].y / res.x, sh.v[2].y / res.y) * clip.w; }
        clip = vec4(clip.xy + k * half, clip.zw);
    }
    o.pos = clip;
    if (fx_has(16u)) { o.pos.z = 0.0; }
    return o;
}

// ---------------------------------------------------------------- 8 heat's and 9 an outline's vertices
struct VH {
    @builtin(instance_index) ii: u32,
    @location(0) position: vec3<f32>,
};
struct VHS {
    @builtin(instance_index) ii: u32,
    @location(0) position: vec3<f32>,
    @location(6) joints: vec4<u32>,
    @location(7) weights: vec4<f32>,
};
struct VN {
    @builtin(instance_index) ii: u32,
    @location(0) position: vec3<f32>,
    @location(1) normal: vec3<f32>,
};
fn at_world(w: mat4x4<f32>, position: vec3<f32>) -> Out {
    var o: Out;
    let wp = mesh_functions::mesh_position_local_to_world(w, vec4(position, 1.0));
    o.world = wp.xyz;
    o.pos = position_world_to_clip(wp.xyz);
    o.mv = (view.view_from_world * wp).xyz;
    o.normal = vec3(0.0, 0.0, 1.0);
    o.uv = vec2(0.0);
    o.color = vec4(1.0);
    o.p = vec2(0.0);
    return o;
}
@vertex
fn vertex_h(v: VH) -> Out { return at_world(mesh_functions::get_world_from_local(v.ii), v.position); }
@vertex
fn vertex_hs(v: VHS) -> Out {
    var w = mesh_functions::get_world_from_local(v.ii);
    @if(SKINNED) { w = skinning::skin_model(v.joints, v.weights, v.ii); }
    return at_world(w, v.position);
}
// an outline's shell: pushed out along its smoothed normals by px pixels on the screen (three's res: the window's size)
@vertex
fn vertex_n(v: VN) -> Out {
    var o = at_world(mesh_functions::get_world_from_local(v.ii), v.position);
    let wn = mesh_functions::mesh_normal_local_to_world(v.normal, v.ii);
    let vn = (view.view_from_world * vec4(wn, 0.0)).xyz;
    let d = (view.clip_from_view * vec4(normalize(vn), 0.0)).xy;
    let l = length(d);
    if (l > 1e-5 && sh.v[1].x > 0.0) {
        o.pos = vec4(o.pos.xy + d / l * sh.v[1].x * o.pos.w * 2.0 / sh.v[1].zw, o.pos.zw);
    }
    return o;
}

@vertex
fn vertex(v: V) -> Out { return vert(v.ii, v.position, v.normal, v.uv, vec4(1.0)); }
@vertex
fn vertex_c(v: VC) -> Out { return vert(v.ii, v.position, v.normal, v.uv, v.color); }

// ---------------------------------------------------------------- 1 window
fn hash_w(p: vec2<f32>) -> f32 { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
fn facade(h: vec3<f32>, r: vec3<f32>) -> vec3<f32> {
    let c = vec2(dot(h, r) / 2.6, h.y / 3.1);
    let f = fract(c);
    let id = floor(c);
    let win = step(0.18, f.x) * step(f.x, 0.82) * step(0.22, f.y) * step(f.y, 0.78);
    let lit = step(0.62, hash_w(id));
    let warm = hash_w(id + 7.0);
    let wall = vec3(0.035, 0.036, 0.04);
    let dark = vec3(0.02, 0.028, 0.04);
    let light = mix(vec3(1.0, 0.78, 0.5), vec3(0.7, 0.8, 1.0), step(0.8, warm)) * (0.45 + 0.3 * hash_w(id + 3.0));
    return mix(wall, mix(dark, light, lit), win);
}
fn ground(g: vec3<f32>, vw: vec3<f32>, o: vec3<f32>, r: vec3<f32>, t: f32) -> vec3<f32> {
    let u = dot(g, r);
    let s = dot(g - vw, o);
    let lu = (fract(u / 12.0 - 0.5) - 0.5) * 12.0;
    let pool = exp(-(lu * lu) / 10.0 - (s - 7.0) * (s - 7.0) / 6.0);
    let c = vec3(0.018, 0.022, 0.02) + vec3(0.32, 0.22, 0.12) * pool;
    return mix(c, vec3(0.03, 0.035, 0.05), smoothstep(12.0, 70.0, t));
}
fn window(in: Out) -> vec4<f32> {
    let vw = in.world;
    let vn = normalize(in.normal);
    let drop = sh.v[1].x;
    let d = normalize(vw - view.world_position);
    let o = -vn;
    let r = normalize(cross(vec3(0.0, 1.0, 0.0), o));
    let dn = max(dot(d, o), 0.02);
    let tn = 7.0 / dn;
    let tg = select(1e9, (-drop - vw.y) / d.y, d.y < -0.001);
    // (both pictures read here, in uniform control flow, and chosen from below)
    let suv = vec2(atan2(d.x, d.z) / 6.2831853 * 3.0, clamp(0.38 + asin(clamp(d.y, -1.0, 1.0)) / 1.4, 0.0, 0.999));
    let sky = textureSample(t0, s0, suv).rgb;
    let h = vw + d * tn;
    let nuv = vec2(dot(h, r) / 24.0, h.y / 8.0);
    let nr = select(vec4(0.0), textureSample(t1, s1, nuv), nuv.y >= 0.0 && nuv.y <= 1.0);
    var col: vec3<f32>;
    if (drop > 0.5) {
        let tf = 38.0 / dn;
        let hf = vw + d * tf;
        if (tf < tg && hf.y > -drop && hf.y < 4.0 + 6.0 * step(0.5, fract(dot(hf, r) / 60.0))) { col = facade(hf, r); }
        else if (tg < 1e8) { col = ground(vw + d * tg, vw, o, r, tg) * 1.6; }
        else { col = sky; }
    } else if (tg < tn) {
        col = ground(vw + d * tg, vw, o, r, tg);
    } else {
        let far = select(sky, ground(vw + d * tg, vw, o, r, tg), d.y < -0.001);
        col = mix(far, nr.rgb, nr.a);
    }
    let fres = pow(1.0 - abs(dot(d, vn)), 3.0);
    return vec4(un_tone(pow(max(col * 0.9 + vec3(0.02, 0.025, 0.035) + fres * 0.06, vec3(0.0)), vec3(2.2))), 1.0);
}

// ---------------------------------------------------------------- 2 reticle
const MOA: f32 = 2.908882086657216e-4; // (pi / 10800)
fn hash_r(p: vec2<f32>) -> f32 { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
fn reticle(in: Out) -> vec4<f32> {
    // the sight's glass: the ray from the eye through this pixel must pass through it (three: its stencil)
    let e = view.world_position;
    let d = normalize(in.world - e);
    let n = sh.v[8].xyz;
    let dd = dot(d, n);
    let c0 = sh.v[5].xyz;
    let t = select(-1.0, dot(c0 - e, n) / dd, abs(dd) > 1e-6);
    let q = e + d * t - c0;
    let lx = dot(q, sh.v[6].xyz) / sh.v[6].w;
    let ly = dot(q, sh.v[7].xyz) / sh.v[7].w;
    let inside = select(max(abs(lx), abs(ly)) <= 1.0, lx * lx + ly * ly <= 1.0, sh.v[5].w > 0.5);
    if (t <= 0.0 || !inside) { discard; }
    let ppt = sh.v[1].x;
    let dot_moa = sh.v[1].z;
    let ring_moa = sh.v[1].w;
    let moa_px = MOA * ppt;
    let r = length(in.p);
    let dr = max(dot_moa * moa_px * 0.5, 1.2);
    let body = 1.0 - smoothstep(dr - 0.5, dr + 0.5, r);
    let glow = exp(-max(r - dr, 0.0) / (dr * 1.8 + 1.6)) * 0.5;
    var a = max(body, glow);
    var occ = body;
    let hot = body;
    if (ring_moa > 0.0) {
        let rr = ring_moa * moa_px * 0.5;
        let hw = max(0.5 * moa_px * 0.5, 0.65);
        let dd2 = abs(r - rr);
        var line = 1.0 - smoothstep(hw - 0.5, hw + 0.5, dd2);
        if (sh.v[2].x > 0.5) {
            let qq = abs(in.p);
            let tk = (1.0 - smoothstep(hw - 0.5, hw + 0.5, min(qq.x, qq.y))) * step(rr * 0.74, r) * step(r, rr);
            line = max(line, tk);
        }
        var bloom = exp(-dd2 / 3.0) * 0.28;
        var s = 1.0;
        if (sh.v[2].y > 0.5) {
            let fc = in.pos.xy;
            let nn = hash_r(floor(fc * 0.75) + floor(sh.v[2].z * 9.0));
            s = 0.62 + 0.38 * nn;
            bloom *= 0.8 + 0.4 * hash_r(floor(fc * 0.5) + 7.0);
        }
        a = max(a, max(line * s, bloom));
        occ = max(occ, line * s);
    }
    let c = mix(sh.v[3].xyz, sh.v[4].xyz, hot) * 1.45 * sh.v[2].w * clamp(a, 0.0, 1.0);
    // (three's screen clips each channel at 1: a red dot stays red; the tone curve here greys what's past its shoulder, so the
    // colour is held under it: as bright as it shows without going white)
    return vec4(un_tone(min(c, vec3(0.95))), clamp(occ, 0.0, 1.0) * 0.9);
}

// ---------------------------------------------------------------- 3 cone
fn cone(in: Out) -> vec4<f32> {
    let apex = sh.v[1].xyz;
    let ci = clustering::view_fragment_cluster_index(in.pos.xy, in.mv.z, false);
    let rg = clustering::unpack_clusterable_object_index_ranges(ci);
    var lit = -1.0;
    for (var i = rg.first_spot_light_index_offset; i < rg.first_rect_light_index_offset; i = i + 1u) {
        let id = clustering::get_clusterable_object_id(i);
        if (distance(vb::clustered_lights.data[id].position_radius.xyz, apex) < 0.02) {
            lit = 1.0;
            if ((vb::clustered_lights.data[id].flags & POINT_LIGHT_FLAGS_SHADOWS_ENABLED_BIT) != 0u) {
                lit = shadows::fetch_spot_shadow(id, vec4(in.world, 1.0), vec3(0.0), vb::clustered_lights.data[id].shadow_map_near_z, in.pos.xy);
            }
            break;
        }
    }
    if (lit < 0.5) { discard; } // (no light there yet, or in its shadow)
    let a = abs(dot(normalize(in.normal), normalize(view.world_position - in.world)));
    // (three adds it to the picture as shown (sRGB, untoned: no colour space or tone in its shader); here it's added to the frame's
    // light. The same step on a dim wall (shown at about 0.15): what it adds to the light there)
    let x = in.color.rgb * a * a * a * 0.11;
    return vec4(dec(vec3(E0) + x) - dec(vec3(E0)), 1.0);
}

// ---------------------------------------------------------------- 6 fx
// colour × vertex colour × map, opacity; alpha test; three's fog. Not un-toned (three's sprites and points go through its tone
// mapping as the scene does)
fn fx(in: Out) -> vec4<f32> {
    var c = sh.v[1];
    if (fx_has(2u)) { c *= in.color; }
    if (fx_has(1u)) {
        let uv = vec2(dot(sh.v[4].xyz, vec3(in.uv, 1.0)), dot(sh.v[5].xyz, vec3(in.uv, 1.0)));
        c *= textureSample(t0, s0, uv);
    }
    if (sh.v[3].z > 0.0 && c.a < sh.v[3].z) { discard; }
    // (the view's fog: bound only on a camera with DistanceFog)
    @if(DISTANCE_FOG) {
        if (fx_has(4u) && fog.mode != 0u) {
            let d = distance(in.world, view.world_position);
            var f = 0.0;
            if (fog.mode == 1u) { f = 1.0 - clamp((fog.be.y - d) / (fog.be.y - fog.be.x), 0.0, 1.0); }
            else if (fog.mode == 3u) { let x = d * fog.be.x; f = 1.0 - 1.0 / exp(x * x); }
            else if (fog.mode == 2u) { f = 1.0 - 1.0 / exp(d * fog.be.x); }
            c = vec4(mix(c.rgb, fog.base_color.rgb, f * fog.base_color.a), c.a);
        }
    }
    return c;
}

// ---------------------------------------------------------------- 7 a scope's lens
// the scope camera's picture (lib.rs setup, an image the size of three's pipRT) with the reticle over it, the ballistic computer's
// readout and its point-of-impact grid, the eye's shadow round the edge, the glass when you're not looking through it. Linear out:
// the tone pass rolls it off with the rest of the frame (three's lens did it here).
fn seg(p: vec2<f32>, a: vec2<f32>, b: vec2<f32>) -> f32 {
    let pa = p - a;
    let ba = b - a;
    let h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
    return length(pa - ba * h);
}
fn ink(d: f32, w: f32, aa: f32) -> f32 { return 1.0 - smoothstep(w - aa, w + aa, d); }
fn gmod(x: f32, y: f32) -> f32 { return x - y * floor(x / y); }

fn pip(in: Out) -> vec4<f32> {
    let uv = in.uv; // (three's CircleGeometry uv: y up, as Bevy's mesh carries it)
    let p = uv * 2.0 - 1.0;
    let r = length(p);
    // (ink's antialiasing: three's is fwidth of each distance; here a pixel's size in p, taken once in uniform control flow)
    let aa = max(fwidth(p.x), fwidth(p.y)) * 0.75;
    let aq = fwidth(p / max(sh.v[1].w, 1e-4) / 0.5) * 0.75;
    let img = textureSample(t0, s0, vec2(uv.x, 1.0 - uv.y)).rgb; // (the scope camera's image: its top row first)
    let rr0 = select(170.0, 44.0, i32(sh.v[1].y) == 7);
    let ruv = 0.5 + p / max(sh.v[1].w, 1e-4) / (2.0 * rr0);
    let rt = textureSample(t1, s1, ruv); // (the page's textures arrive as three samples them: js/bevyview.ts pixels)
    let du = (p - vec2(0.22, -0.62)) / vec2(0.38, 0.10);
    let dt = textureSample(t2, s2, du);
    let ret = i32(sh.v[1].y);
    let pmil = sh.v[1].w;
    var black = 0.0;
    var glow = 0.0;
    if (ret == 0) { // duplex crosshair
        let tw = select(0.0045, 0.026, abs(p.x) > 0.42);
        let th = select(0.0045, 0.026, abs(p.y) > 0.42);
        black = max(ink(abs(p.y), tw, aa), ink(abs(p.x), th, aa));
    } else if (ret == 1) { // illuminated chevron over a bullet-drop post
        glow = max(ink(seg(p, vec2(0.0), vec2(-0.085, -0.1)), 0.011, aa), ink(seg(p, vec2(0.0), vec2(0.085, -0.1)), 0.011, aa));
        black = ink(seg(p, vec2(0.0, -0.15), vec2(0.0, -0.78)), 0.005, aa);
        for (var i = 1; i < 5; i++) {
            let y = -0.15 - f32(i) * 0.13;
            let w = 0.075 - f32(i) * 0.012;
            black = max(black, ink(seg(p, vec2(-w, y), vec2(w, y)), 0.0045, aa));
        }
    } else if (ret == 3) {
        glow = ink(r, 0.035, aa);
    } else if (ret == 4) {
        glow = max(ink(abs(r - 0.42), 0.012, aa), ink(r, 0.03, aa));
    } else if (ret == 5) {
        black = ink(abs(r - 0.13), 0.012, aa);
    } else if (ret == 8) { // a ballistic computer scope's: fine duplex wires, a lit dot, windage ticks under the fine wire
        let tw = select(0.0035, 0.02, abs(p.x) > 0.5);
        let th = select(0.0035, 0.02, abs(p.y) > 0.5);
        black = max(ink(abs(p.y), tw, aa), ink(abs(p.x), th, aa)) * step(0.025, max(abs(p.x), abs(p.y)));
        // (windage: a tick every 0.5 mil, longer every 2.5, out to 10)
        let s = 0.5 * pmil;
        let k = floor(p.x / s + 0.5);
        let ak = abs(k);
        let big = step(abs(gmod(k, 5.0)), 0.5);
        if (!(ak < 0.5 || ak * 0.5 > 10.01 || abs(k * s) < 0.025)) {
            let h = select(0.3, 0.7, big > 0.5) * pmil;
            black = max(black, ink(seg(p, vec2(k * s, 0.0), vec2(k * s, -h)), 0.003, aa) * smoothstep(0.008, 0.02, s) * mix(0.85, 1.0, big) * step(abs(p.x), 0.5));
        }
        glow = ink(r, 0.012, aa);
    } else if (ret >= 6) { // drawn in mils, looked up in mils
        if (ret == 7) { black = max(ink(abs(p.y), 0.0035, aa), ink(abs(p.x), 0.0035, aa)); glow = ink(r, 0.012, aa); }
        if (ruv.x > 0.0 && ruv.y > 0.0 && ruv.x < 1.0 && ruv.y < 1.0) {
            black = max(black, rt.a * (1.0 - rt.r));
            glow = max(glow, rt.a * mix(select(0.3, 0.14, ret == 7), 1.0, rt.r));
        }
    } else { // illuminated circle-dot with a gapped crosshair
        glow = max(ink(abs(r - 0.2), 0.006, aa), ink(r, 0.018, aa));
        let tw = select(0.0035, 0.022, abs(p.x) > 0.55);
        let th = select(0.0035, 0.022, abs(p.y) > 0.55);
        black = max(ink(abs(p.y), tw, aa), ink(abs(p.x), th, aa)) * step(0.3, max(abs(p.x), abs(p.y)));
    }
    var col = img * (1.0 - black * 0.94) + sh.v[3].rgb * glow * 1.5;
    let calc = i32(sh.v[1].z);
    if (calc > 0 && du.x > 0.0 && du.y > 0.0 && du.x < 1.0 && du.y < 1.0) { // the range readout
        col = mix(col, vec3(0.01, 0.03, 0.02), 0.72);
        col += vec3(0.25, 1.0, 0.3) * dt.a * 1.3;
    }
    if (calc > 1) { // the point of impact's grid, its cell lit red
        let q = p / pmil / 0.5 + 0.5;
        let c = floor(q);
        let f = fract(q);
        let dd = abs(c - sh.v[4].xy);
        let e = smoothstep(vec2(0.09), vec2(0.09) + aq, f) * (1.0 - smoothstep(vec2(0.91) - aq, vec2(0.91), f));
        let cell = e.x * e.y;
        let lit = select(0.0, step(dd.x, 0.5) * step(dd.y, 0.5), sh.v[4].z > 0.5);
        col = mix(col, vec3(0.5), cell * 0.07 * (1.0 - lit));
        col = mix(col, vec3(1.0, 0.08, 0.05) * 1.6, cell * lit * 0.85);
    }
    col *= (1.0 - smoothstep(0.7, 1.0, length(p - sh.v[2].xy))) * smoothstep(1.0, 0.9, r);
    var glass = vec3(0.025, 0.04, 0.055) + vec3(0.1, 0.12, 0.18) * pow(max(0.0, 1.0 - length(p - vec2(-0.35, 0.4))), 3.0);
    glass = pow(glass, vec3(2.2));
    return vec4(mix(glass, col, sh.v[1].x), 1.0);
}

// ---------------------------------------------------------------- 10 a thermal sight's screen
// the sensor's picture (t0: heat, its pixels kept square: three's 288 across, read at their middles), the middle of it zoomed (digital
// zoom: coarser as it goes), levelled from the room's temperature to a body's, in a palette (0 white-hot, 1 black-hot, 2 ironbow), a
// red cross with a gap and a dot, windage ticks, the readout over it (t1), a faint scanline; as far faded in as you're looking into it
fn iron(t: f32) -> vec3<f32> { return clamp(vec3(1.6 * t - 0.1, 2.2 * t * t - 0.25, 0.55 * sin(3.1416 * t * 1.25) + max(0.0, t - 0.85) * 4.0), vec3(0.0), vec3(1.0)); }
fn thermal(in: Out) -> vec4<f32> {
    let uv = in.uv;
    let live = sh.v[1].x;
    let zoom = sh.v[1].y;
    let pal = i32(sh.v[1].z);
    let dim = sh.v[1].w;
    let pmil = sh.v[2].x;
    let p = uv * 2.0 - 1.0;
    let su = (floor((0.5 + (uv - 0.5) / zoom) * 288.0) + 0.5) / 288.0;
    let h = textureSample(t0, s0, vec2(su.x, 1.0 - su.y)).r; // (the camera's image: its top row first)
    let o = textureSample(t1, s1, uv); // (the readout's canvas: the page's textures arrive as three samples them)
    var t = clamp((h - 0.06) / 0.7, 0.0, 1.0);
    t = pow(t, 0.75);
    var c = vec3(t) * 0.95;
    if (pal == 1) { c = vec3(1.0 - t) * 0.92; } else if (pal == 2) { c = iron(t); }
    c *= 0.94 + 0.06 * step(0.5, fract(uv.y * 144.0));
    let ax = abs(p.x);
    let ay = abs(p.y);
    let w = 0.008;
    var cr = select(0.0, 1.0, (ax < w && ay > 0.06 && ay < 0.5) || (ay < w && ax > 0.06 && ax < 0.5) || length(p) < 0.014);
    let ms = pmil * zoom;
    let mk = floor(p.x / ms + 0.5);
    let mbig = step(abs(mk - 5.0 * floor(mk / 5.0)), 0.5);
    let mx = abs(p.x - mk * ms);
    if ((mbig > 0.5 || ms > 0.012) && abs(mk) > 0.5 && abs(mk) <= 10.0 && abs(mk * ms) > 0.06 && abs(mk * ms) < 0.5 && mx < w * 0.6 && p.y < 0.0 && -p.y < select(0.025, 0.05, mbig > 0.5)) { cr = max(cr, mix(0.6, 1.0, mbig)); }
    c = mix(c, vec3(1.0, 0.16, 0.12), cr);
    c = mix(c, o.rgb, o.a);
    // (a screen: its own levels as they are (three's toneMapped false, sRGB out): to light, and un-toned for the tone pass after)
    return vec4(un_tone(dec(c * live * dim)), 1.0);
}

// (src/tone.wesl bp_tone: the frame's tone curve, which three's television shader runs on its picture itself)
fn tone_c(c0: vec3<f32>) -> vec3<f32> {
    var c = c0;
    let m = max(c.r, max(c.g, c.b));
    if (m < K) { return c; }
    let f = 1.0 - D * D / (m + D - K);
    c *= f / m;
    return mix(c, vec3(f), 1.0 - 1.0 / (0.15 * (m - f) + 1.0));
}
fn tv(in: Out) -> vec4<f32> {
    let uv = in.uv;
    var c = tone_c(textureSample(t0, s0, vec2(uv.x, 1.0 - uv.y)).rgb) * sh.v[1].x;
    let o = textureSample(t1, s1, uv);
    c = mix(c, o.rgb, o.a);
    // (a TV's screen: its lines, darker to the corners, a touch brighter; not the video's, js/highlights.ts exportHere)
    if (sh.v[1].z > 0.5) {
        c *= 0.93 + 0.07 * sin(uv.y * 900.0 + sh.v[1].y * 3.0);
        let d = uv - 0.5;
        c *= (1.0 - dot(d, d) * 0.6) * 1.08;
    }
    // (three's toneMapped false, its light written out as it is: un-toned for the tone pass after)
    return vec4(un_tone(c), 1.0);
}

@fragment
fn fragment(in: Out) -> @location(0) vec4<f32> {
    let p = prog();
    if (p == 1) { return window(in); }
    if (p == 2) { return reticle(in); }
    if (p == 3) { return cone(in); }
    if (p == 4 || p == 5) { return vec4(dec(max(in.color.rgb, vec3(0.0))), 1.0); }
    if (p == 6) { return fx(in); }
    if (p == 7) { return pip(in); }
    if (p == 8) { return vec4(sh.v[1].x, 1.0 / (1.0 + distance(in.world, view.world_position)), 0.0, 1.0); } // (its heat, its distance as 1 / (1 + d))
    if (p == 9) { return sh.v[2] * sh.v[1].y; } // (its opacity in its channel)
    if (p == 10) { return thermal(in); }
    if (p == 11) { return tv(in); }
    return vec4(1.0, 0.0, 1.0, 1.0);
}

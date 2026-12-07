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
// Three draws them untoned (no tonemapping_fragment in them); here the tone pass (src/tone.wesl) follows, so what they write is
// un-toned first (un_tone: what the tone curve turns into it).
import bevy_pbr::render::{mesh_functions, mesh_view_bindings::view, view_transformations::position_world_to_clip};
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
fn un_tone(c: vec3<f32>) -> vec3<f32> {
    let f = max(c.r, max(c.g, c.b));
    if (f < K) { return c; }
    let m = D * D / max(1.0 - min(f, 0.999), 1e-3) - D + K;
    return c * (m / f);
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

fn prog() -> i32 { return i32(sh.v[0].x); }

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

@fragment
fn fragment(in: Out) -> @location(0) vec4<f32> {
    let p = prog();
    if (p == 1) { return window(in); }
    if (p == 2) { return reticle(in); }
    if (p == 3) { return cone(in); }
    if (p == 4 || p == 5) { return vec4(dec(max(in.color.rgb, vec3(0.0))), 1.0); }
    return vec4(1.0, 0.0, 1.0, 1.0);
}

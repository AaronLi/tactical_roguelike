// A scope's lens (js/viewmodel.ts PIP_FS): the scope camera's picture (src/scope.rs, an image the size of three's pipRT) with the
// reticle over it, the ballistic computer's readout and its point-of-impact grid, the eye's shadow round the edge, the glass
// when you're not looking through it. Linear out: the tone pass rolls it off with the rest of the frame (three's lens did it here).
import bevy_pbr::render::forward_io::VertexOutput;

struct Pip {
    a: vec4<f32>,     // live, the reticle (PIP_RETICLE), the computer (calc), a mil's share of the lens's radius (pmil)
    eye: vec4<f32>,   // where the eye is, over the lens (x, y)
    illum: vec4<f32>, // the lit reticle's colour
    poi: vec4<f32>,   // the point of impact's cell (x, y) and whether there's one (z)
};
@group(constants::MATERIAL_BIND_GROUP) @binding(0) var<uniform> pip: Pip;
@group(constants::MATERIAL_BIND_GROUP) @binding(1) var map: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(2) var map_s: sampler;
@group(constants::MATERIAL_BIND_GROUP) @binding(3) var rmap: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(4) var rmap_s: sampler;
@group(constants::MATERIAL_BIND_GROUP) @binding(5) var dmap: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(6) var dmap_s: sampler;

fn seg(p: vec2<f32>, a: vec2<f32>, b: vec2<f32>) -> f32 {
    let pa = p - a;
    let ba = b - a;
    let h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
    return length(pa - ba * h);
}
fn ink(d: f32, w: f32, aa: f32) -> f32 { return 1.0 - smoothstep(w - aa, w + aa, d); }
fn gmod(x: f32, y: f32) -> f32 { return x - y * floor(x / y); }

@fragment
fn fragment(in: VertexOutput) -> @location(0) vec4<f32> {
    let uv = in.uv; // (three's CircleGeometry uv: y up, as Bevy's mesh carries it)
    let p = uv * 2.0 - 1.0;
    let r = length(p);
    // (ink's antialiasing: three's is fwidth of each distance; here a pixel's size in p, taken once in uniform control flow)
    let aa = max(fwidth(p.x), fwidth(p.y)) * 0.75;
    let aq = fwidth(p / max(pip.a.w, 1e-4) / 0.5) * 0.75;
    let img = textureSample(map, map_s, vec2(uv.x, 1.0 - uv.y)).rgb; // (the scope camera's image: its top row first)
    let rr0 = select(170.0, 44.0, i32(pip.a.y) == 7);
    let ruv = 0.5 + p / max(pip.a.w, 1e-4) / (2.0 * rr0);
    let rt = textureSample(rmap, rmap_s, ruv); // (the page's textures arrive as three samples them: js/bevyview.ts pixels)
    let du = (p - vec2(0.22, -0.62)) / vec2(0.38, 0.10);
    let dt = textureSample(dmap, dmap_s, du);
    let ret = i32(pip.a.y);
    let pmil = pip.a.w;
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
    var col = img * (1.0 - black * 0.94) + pip.illum.rgb * glow * 1.5;
    let calc = i32(pip.a.z);
    if (calc > 0 && du.x > 0.0 && du.y > 0.0 && du.x < 1.0 && du.y < 1.0) { // the range readout
        col = mix(col, vec3(0.01, 0.03, 0.02), 0.72);
        col += vec3(0.25, 1.0, 0.3) * dt.a * 1.3;
    }
    if (calc > 1) { // the point of impact's grid, its cell lit red
        let q = p / pmil / 0.5 + 0.5;
        let c = floor(q);
        let f = fract(q);
        let dd = abs(c - pip.poi.xy);
        let e = smoothstep(vec2(0.09), vec2(0.09) + aq, f) * (1.0 - smoothstep(vec2(0.91) - aq, vec2(0.91), f));
        let cell = e.x * e.y;
        let lit = select(0.0, step(dd.x, 0.5) * step(dd.y, 0.5), pip.poi.z > 0.5);
        col = mix(col, vec3(0.5), cell * 0.07 * (1.0 - lit));
        col = mix(col, vec3(1.0, 0.08, 0.05) * 1.6, cell * lit * 0.85);
    }
    col *= (1.0 - smoothstep(0.7, 1.0, length(p - pip.eye.xy))) * smoothstep(1.0, 0.9, r);
    var glass = vec3(0.025, 0.04, 0.055) + vec3(0.1, 0.12, 0.18) * pow(max(0.0, 1.0 - length(p - vec2(-0.35, 0.4))), 3.0);
    glass = pow(glass, vec3(2.2));
    return vec4(mix(glass, col, pip.a.x), 1.0);
}

// Night vision's passes (src/nv.rs; js/nightvision.ts: nvGainMaterial, nvHaloMaterial, nvMaterial, as near as they go). The
// picture's worked in three's uv (y up: q), the textures read in Bevy's (y down: tu(q)). Linear light out, before the tone curve
// (three's tone and encoding at the end of nvMaterial are the tone pass's here).
import bevy_core_pipeline::fullscreen_vertex_shader::FullscreenVertexOutput;

struct Nv {
    tubes: array<vec4<f32>, 4>,
    a: vec4<f32>, // nt, k, over, frame
    b: vec4<f32>, // gMax, gMin, grain, rest
    c: vec4<f32>, // thermal, persist, dt, reset
    d: vec4<f32>, // tanB (x, y), res (x, y)
    phos: vec4<f32>,
    e: vec4<f32>, // target, fall, rise, hpx.x
    f: vec4<f32>, // hpx.y, lod bias
};
@group(0) @binding(0) var lv0: texture_2d<f32>; // (the frame; copy and down: what's read)
@group(0) @binding(1) var lv1: texture_2d<f32>;
@group(0) @binding(2) var lv2: texture_2d<f32>;
@group(0) @binding(3) var lv3: texture_2d<f32>;
@group(0) @binding(4) var lv4: texture_2d<f32>;
@group(0) @binding(5) var lv5: texture_2d<f32>;
@group(0) @binding(6) var lv6: texture_2d<f32>;
@group(0) @binding(7) var lv7: texture_2d<f32>;
@group(0) @binding(8) var gain_t: texture_2d<f32>;
@group(0) @binding(9) var halo_t: texture_2d<f32>;
@group(0) @binding(10) var prev_t: texture_2d<f32>;
@group(0) @binding(11) var heat_t: texture_2d<f32>;
@group(0) @binding(12) var dist_t: texture_2d<f32>;
@group(0) @binding(13) var samp: sampler;
@group(0) @binding(14) var<uniform> nv: Nv;

fn cath(c: vec3<f32>) -> f32 { return dot(c, vec3(0.42, 0.45, 0.13)); }
fn tu(q: vec2<f32>) -> vec2<f32> { return vec2(q.x, 1.0 - q.y); }
fn at(i: i32, uv: vec2<f32>) -> vec3<f32> {
    switch i {
        case 0 { return textureSampleLevel(lv0, samp, uv, 0.0).rgb; }
        case 1 { return textureSampleLevel(lv1, samp, uv, 0.0).rgb; }
        case 2 { return textureSampleLevel(lv2, samp, uv, 0.0).rgb; }
        case 3 { return textureSampleLevel(lv3, samp, uv, 0.0).rgb; }
        case 4 { return textureSampleLevel(lv4, samp, uv, 0.0).rgb; }
        case 5 { return textureSampleLevel(lv5, samp, uv, 0.0).rgb; }
        default { return textureSampleLevel(lv6, samp, uv, 0.0).rgb; }
    }
}
// (three's textureLod over its mipmaps: the two levels either side, mixed)
fn lod(uv: vec2<f32>, l0: f32) -> vec3<f32> {
    let l = clamp(l0, 0.0, 6.0);
    let i = i32(floor(l));
    return mix(at(i, uv), at(min(i + 1, 6), uv), l - f32(i));
}
fn gmod(x: vec2<f32>, y: vec2<f32>) -> vec2<f32> { return x - y * floor(x / y); }
fn hash(p: vec2<f32>) -> f32 {
    var q = fract(vec3(p.xyx) * 0.1031);
    q += dot(q, q.yzx + 33.33);
    return fract((q.x + q.y) * q.z);
}
fn heat(q: vec2<f32>) -> f32 { return textureSampleLevel(dist_t, samp, tu(q), 0.0).r; } // (the heat and the distance together: src/nvdist.wesl fs_vm)

@fragment
fn fs_copy(in: FullscreenVertexOutput) -> @location(0) vec4<f32> {
    return vec4(textureSampleLevel(lv0, samp, in.uv, 0.0).rgb, 1.0);
}

@fragment
fn fs_gain(in: FullscreenVertexOutput) -> @location(0) vec4<f32> {
    var avg = 0.0;
    for (var i = 0; i < 16; i++) {
        avg += cath(textureSampleLevel(lv7, samp, (vec2(f32(i % 4), f32(i / 4)) + 0.5) / 4.0, 0.0).rgb);
    }
    avg = max(avg / 16.0, 1e-6);
    let want = clamp(nv.e.x / avg, nv.b.y, nv.b.x);
    var g = textureSampleLevel(gain_t, samp, vec2(0.5), 0.0).r;
    if (nv.c.w < 0.5 && g > 0.0) {
        let tc = select(nv.e.z, nv.e.y, want < g);
        g = exp(mix(log(g), log(want), 1.0 - exp(-nv.c.z / tc)));
    } else {
        g = want;
    }
    return vec4(g, 0.0, 0.0, 1.0);
}

@fragment
fn fs_halo(in: FullscreenVertexOutput) -> @location(0) vec4<f32> {
    let gain = textureSampleLevel(gain_t, samp, vec2(0.5), 0.0).r;
    let px = 1.0 / nv.d.zw;
    let uv = in.uv;
    let c45 = mix(textureSampleLevel(lv4, samp, uv, 0.0).rgb, textureSampleLevel(lv5, samp, uv, 0.0).rgb, 0.5);
    let hc = max(0.0, cath(c45) * gain - 1.2);
    var h = 0.0;
    for (var j = 0; j < 6; j++) {
        let an = f32(j) * 1.0472 + 0.26;
        let p = uv + vec2(cos(an), sin(an)) * px * 34.0;
        let c56 = mix(textureSampleLevel(lv5, samp, p, 0.0).rgb, textureSampleLevel(lv6, samp, p, 0.0).rgb, 0.5);
        h += max(0.0, cath(c56) * gain - 1.5);
    }
    return vec4(hc * 0.3 + h / 6.0 * 0.25, 0.0, 0.0, 1.0);
}

@fragment
fn fs_comp(in: FullscreenVertexOutput) -> @location(0) vec4<f32> {
    let vuv = tu(in.uv);
    let tanB = nv.d.xy;
    let res = nv.d.zw;
    let k = nv.a.y;
    let ray = normalize(vec3((vuv * 2.0 - 1.0) * tanB, -1.0));
    let lift = (1.0 - k) * (1.0 - k) * 1.3 + (1.0 - k) * 0.25; // (swung up out of the view, flipping)
    var e = 9.0;
    var ctr = vec2(0.5);
    let nt = i32(nv.a.x);
    for (var i = 0; i < 4; i++) {
        if (i >= nt) { break; }
        let t = nv.tubes[i];
        let ax = radians(t.x);
        let ay = radians(t.y) + lift;
        let dir = vec3(sin(ax) * cos(ay), sin(ay), -cos(ax) * cos(ay));
        let q = acos(clamp(dot(ray, dir), -1.0, 1.0)) / radians(t.z);
        if (q < e) { e = q; ctr = (dir.xy / max(-dir.z, 0.05)) / tanB * 0.5 + 0.5; }
    }
    let inside = smoothstep(1.0, 0.988, e);
    let rim = smoothstep(1.0, 1.07, e);
    let plain = textureSampleLevel(lv0, samp, in.uv, 0.0).rgb * nv.b.w * rim;
    if (inside <= 0.0) { return vec4(plain, 1.0); }
    let uv = ctr + (vuv - ctr) * (1.0 - 0.035 * e * e); // (pincushioned toward the edge)
    let dq = textureSampleLevel(dist_t, samp, tu(uv), 0.0).g;
    let dist = select(1e4, 1.0 / dq - 1.0, dq > 0.0);
    var blur = smoothstep(0.45, 1.0, e) * 2.2 + clamp(1.35 / max(dist, 0.05) - 0.12, 0.0, 2.6);
    if (dist < 0.07) { blur += 3.4; }
    let gain = textureSampleLevel(gain_t, samp, vec2(0.5), 0.0).r;
    let L = cath(lod(tu(uv), max(blur + nv.f.y, 0.0))) * gain;
    let ve = L + textureSampleLevel(halo_t, samp, tu(uv), 0.0).r;
    var v = ve / (1.0 + ve);
    // scintillation
    let gMax = nv.b.x;
    let gMin = nv.b.y;
    let grain = nv.b.z;
    let frame = nv.a.w;
    let dk = clamp(log(gain / gMin) / log(max(gMax / gMin, 1.01)), 0.0, 1.0);
    let cell = floor(vuv * res / 1.5);
    let fo = vec2(frame * 37.0, frame * 71.0);
    v *= 1.0 + (hash(cell + fo) - 0.5) * grain * (0.15 + 0.7 * dk) / (0.6 + 2.0 * sqrt(max(v, 0.0)));
    v += (hash(cell + fo + 513.0) - 0.5) * grain * 0.05 * dk;
    if (hash(cell + fo + 1029.0) > 1.0 - 0.0035 * dk * grain) { v += 0.55; }
    // the fibre-optic plate's honeycomb
    let hp = (vuv - ctr) * res / 5.0;
    let hr = vec2(1.0, 1.732);
    let ha = gmod(hp, hr) - hr * 0.5;
    let hb = gmod(hp - hr * 0.5, hr) - hr * 0.5;
    let hx = min(dot(ha, ha), dot(hb, hb));
    v *= 1.0 - 0.035 * smoothstep(0.16, 0.25, hx);
    let phos = nv.phos.rgb;
    var col = phos * max(v, 0.0);
    // the thermal channel's edges
    if (nv.c.x > 0.5) {
        let hpx = vec2(nv.e.w, nv.f.x);
        let tl = heat(uv + vec2(-hpx.x, hpx.y));
        let tc = heat(uv + vec2(0.0, hpx.y));
        let tr = heat(uv + hpx);
        let ml = heat(uv - vec2(hpx.x, 0.0));
        let mr = heat(uv + vec2(hpx.x, 0.0));
        let bl = heat(uv - hpx);
        let bc = heat(uv - vec2(0.0, hpx.y));
        let br = heat(uv + vec2(hpx.x, -hpx.y));
        let gx = (tr + 2.0 * mr + br) - (tl + 2.0 * ml + bl);
        let gy = (tl + 2.0 * tc + tr) - (bl + 2.0 * bc + br);
        let edge = smoothstep(0.35, 1.1, length(vec2(gx, gy)));
        col += vec3(1.0, 0.58, 0.16) * edge * 1.3;
    }
    col = mix(col, phos * 1.15 + 0.1, nv.a.z);
    col *= smoothstep(0.75, 1.0, k) * mix(1.0, 0.62, smoothstep(0.5, 1.0, e));
    // the afterglow
    let persist = nv.c.y;
    let pv = textureSampleLevel(prev_t, samp, in.uv, 0.0).rgb;
    col = max(col, pv * persist * 0.85) * (1.0 - 0.18 * persist) + pv * 0.18 * persist;
    return vec4(mix(plain, col, inside), 1.0);
}

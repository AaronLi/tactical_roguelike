// The outline's image over the level (src/outline.rs): three's bands, drawn over its world target, in their colour (0xffc830
// yellow, pulsing; 0x3a9dff the halo), at the innermost band's opacity, not over the silhouette. Three's target holds the picture
// as it's shown (toned by every material, then sRGB), the bands blended into that; here the frame's linear light before the tone
// curve (src/tone.wesl), so: the frame as it would show, the band mixed in there, and back (the tone's shoulder undone).
import bevy_core_pipeline::fullscreen_vertex_shader::FullscreenVertexOutput;

struct Ol { p: vec4<f32> }; // the yellow's pulse, the blue's
@group(0) @binding(0) var screen: texture_2d<f32>;
@group(0) @binding(1) var img: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;
@group(0) @binding(3) var<uniform> ol: Ol;

const K: f32 = 0.76;
const D: f32 = 0.24;
fn bp_tone(c0: vec3<f32>) -> vec3<f32> {
    var c = c0;
    let m = max(c.r, max(c.g, c.b));
    if (m < K) { return c; }
    let f = 1.0 - D * D / (m + D - K);
    c *= f / m;
    return mix(c, vec3(f), 1.0 - 1.0 / (0.15 * (m - f) + 1.0));
}
// (the shoulder's brightness undone; its desaturation left)
fn un_tone(c: vec3<f32>) -> vec3<f32> {
    let f = max(c.r, max(c.g, c.b));
    if (f < K) { return c; }
    let m = D * D / max(1.0 - f, 1e-3) - D + K;
    return c * (m / f);
}
fn enc(c: vec3<f32>) -> vec3<f32> {
    return select(1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, c * 12.92, c <= vec3(0.0031308));
}
fn dec(c: vec3<f32>) -> vec3<f32> {
    return select(pow((c + 0.055) / 1.055, vec3(2.4)), c / 12.92, c <= vec3(0.04045));
}

@fragment
fn fs_comp(in: FullscreenVertexOutput) -> @location(0) vec4<f32> {
    let s = textureSampleLevel(screen, samp, in.uv, 0.0);
    let t = textureSampleLevel(img, samp, in.uv, 0.0);
    let ay = t.r * ol.p.x;
    let ab = t.g * ol.p.y;
    var a = select(ay, ab, ab >= ay) * (1.0 - step(0.5, t.b));
    if (a <= 0.0) { return s; }
    let col = select(vec3(1.0, 0.5776, 0.0296), vec3(0.0423, 0.3372, 1.0), ab >= ay);
    let shown = enc(clamp(bp_tone(max(s.rgb, vec3(0.0))), vec3(0.0), vec3(1.0)));
    let o = mix(shown, enc(col), a);
    return vec4(un_tone(dec(o)), s.a);
}

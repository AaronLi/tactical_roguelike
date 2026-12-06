// The tone roll-off (js/tone.ts bpTone): the shoulder of Khronos' PBR Neutral on linear light, over the whole frame once it's
// all drawn (three's applies it in every material's shader; one pass here, on the hands' camera, the last to draw)
import bevy_core_pipeline::fullscreen_vertex_shader::FullscreenVertexOutput;

struct Tone { on: vec4<f32> };
@group(0) @binding(0) var screen: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var<uniform> tone: Tone;

fn bp_tone(c0: vec3<f32>) -> vec3<f32> {
    var c = c0;
    let m = max(c.r, max(c.g, c.b));
    let k = 0.76;
    let d = 0.24;
    if (m < k) { return c; }
    let f = 1.0 - d * d / (m + d - k);
    c *= f / m;
    return mix(c, vec3(f), 1.0 - 1.0 / (0.15 * (m - f) + 1.0));
}

@fragment
fn fragment(in: FullscreenVertexOutput) -> @location(0) vec4<f32> {
    let c = textureSample(screen, samp, in.uv);
    return vec4(bp_tone(max(c.rgb, vec3(0.0))), c.a);
}

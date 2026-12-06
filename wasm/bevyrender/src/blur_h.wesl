// The menus' blur (js/postfx.ts _blurPasses): 13 taps, a gaussian, across (the other pass: blur_v.wesl)
import bevy_core_pipeline::fullscreen_vertex_shader::FullscreenVertexOutput;

struct Blur { d: vec4<f32> }; // the step between taps (uv)
@group(0) @binding(0) var screen: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var<uniform> blur: Blur;

@fragment
fn fragment(in: FullscreenVertexOutput) -> @location(0) vec4<f32> {
    var c = vec4(0.0);
    var t = 0.0;
    for (var i = -6; i <= 6; i++) {
        let w = exp(-f32(i * i) / 18.0);
        c += textureSampleLevel(screen, samp, in.uv + blur.d.xy * f32(i), 0.0) * w;
        t += w;
    }
    return c / t;
}

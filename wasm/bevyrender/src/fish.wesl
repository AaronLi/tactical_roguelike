// The fisheye (js/postfx.ts fishSetup: the death camera's barrel): the edges squeezed in, the middle a little larger, the
// corners staying the corners. On the level's camera only: the gun in your hands is drawn over it straight.
import bevy_core_pipeline::fullscreen_vertex_shader::FullscreenVertexOutput;

struct Fish { p: vec4<f32> }; // k, aspect
@group(0) @binding(0) var screen: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var<uniform> fish: Fish;

@fragment
fn fragment(in: FullscreenVertexOutput) -> @location(0) vec4<f32> {
    let k = fish.p.x;
    let ax = fish.p.y;
    var p = (in.uv - 0.5) * 2.0;
    p.x *= ax;
    let r2 = dot(p, p);
    let R2 = ax * ax + 1.0;
    var q = p * (1.0 + k * r2) / (1.0 + k * R2);
    q.x /= ax;
    return textureSample(screen, samp, q * 0.5 + 0.5);
}

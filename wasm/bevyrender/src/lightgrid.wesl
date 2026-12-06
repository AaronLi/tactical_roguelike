// The light grid (js/lightgrid.ts FS_PAINT, FS_BODY): the lamps' light baked over the level's floor plan, in slabs of height,
// read at each surface's spot (a wall's just off its face, its own side), turned by how it faces where the light comes from;
// the occlusion (baked, or the plan's open share round the spot) on that light and the fill; the residents' paint; the grime.
// A port of the GLSL line for line where it's ported. Not yet: the lamps' highlight and the people's shadows (lgTop, lgCap*),
// night vision's illuminator, a gun's own occlusion (aOcc), small bumps (LG_BUMP), a mark's relief (LG_NDIFF).
import bevy_pbr::render::{
    pbr_fragment::pbr_input_from_standard_material,
    pbr_functions::{alpha_discard, apply_pbr_lighting, main_pass_post_lighting_processing},
    forward_io::{VertexOutput, FragmentOutput},
    mesh_view_bindings::view,
};

struct Lg {
    grid: vec4<f32>,  // the map's corner x, z (m), a cell's size, on (0/1)
    size: vec4<f32>,  // W, H (cells), floors, where the lowest floor's layer starts (y)
    band: vec4<f32>,  // the slabs: how many, the first one's middle, each one's height
    ao: vec4<f32>,    // how much (0 off), the walls' height, baked (1), the layer's start under the floor
    misc: vec4<f32>,  // a floor's height, the lamps' highlight, the grime, the level's being drawn
    lamp: vec4<f32>,  // the lamps' rows' width, the first's row
    flags: vec4<f32>, // this material's: painted walls (LG_PAINT), grime (LG_GRIME), a standard material (1; Lambert, Phong 0)
};
@group(constants::MATERIAL_BIND_GROUP) @binding(100) var<uniform> lg: Lg;
@group(constants::MATERIAL_BIND_GROUP) @binding(101) var lg_light: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(102) var lg_light_s: sampler;
@group(constants::MATERIAL_BIND_GROUP) @binding(103) var lg_dir: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(104) var lg_dir_s: sampler;
@group(constants::MATERIAL_BIND_GROUP) @binding(105) var lg_paint: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(106) var lg_paint_s: sampler;
@group(constants::MATERIAL_BIND_GROUP) @binding(107) var lg_ao: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(108) var lg_ao_s: sampler;

fn lg_hash(p0: vec2<f32>) -> f32 {
    var p = fract(p0 * vec2(123.34, 456.21));
    p += vec2(dot(p, p + 45.32));
    return fract(p.x * p.y);
}
fn lg_noise(p: vec2<f32>) -> f32 {
    let i = floor(p);
    var f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(lg_hash(i), lg_hash(i + vec2(1.0, 0.0)), f.x), mix(lg_hash(i + vec2(0.0, 1.0)), lg_hash(i + vec2(1.0, 1.0)), f.x), f.y);
}
fn lg_fbm(p: vec2<f32>) -> f32 {
    return 0.5 * lg_noise(p) + 0.3 * lg_noise(p * 2.7 + 3.1) + 0.2 * lg_noise(p * 6.3 - 1.7);
}

@fragment
fn fragment(in: VertexOutput, @builtin(front_facing) is_front: bool) -> FragmentOutput {
    var pbr_input = pbr_input_from_standard_material(in, is_front);
    pbr_input.material.base_color = alpha_discard(pbr_input.material.flags, pbr_input.material.alpha_cutoff, pbr_input.material.base_color);
    var add = vec3(0.0);
    if (lg.grid.w > 0.5) {
        let P = in.world_position.xyz;
        let n = normalize(in.world_normal);
        let fh = lg.misc.x;
        let f = clamp(floor((P.y - lg.size.w) / fh), 0.0, lg.size.z - 1.0); // (which floor's layer)
        let c = (P.xz + n.xz * 0.3 - lg.grid.xy) / lg.grid.z; // (in cells; a wall's face samples just off it, its own side)
        let cy = clamp(c.y, 0.5, lg.size.y - 0.5);
        let uv = vec2(c.x / lg.size.x, (cy + f * lg.size.y) / (lg.size.y * lg.size.z)); // (the floor's own rows: the paint and the occlusion)
        // a wall's colour by the room it faces (FS_PAINT)
        if (lg.flags.x > 0.5 && abs(n.y) < 0.5) {
            let pp = textureSampleLevel(lg_paint, lg_paint_s, uv, 0.0);
            if (pp.a > 0.25) {
                var k = pp.rgb * 2.0;
                if (pp.a > 0.75) { k *= 1.0 - 0.07 * step(0.5, fract(select(P.x, P.z, abs(n.x) > 0.5) / 0.36)); }
                pbr_input.material.base_color = vec4(pbr_input.material.base_color.rgb * k, pbr_input.material.base_color.a);
            }
        }
        // the light: the two slabs of the floor the surface's height is between, blended by how far between
        let bp = clamp((P.y - (lg.size.w + f * fh) - lg.ao.w - lg.band.y) / lg.band.z, 0.0, lg.band.x - 1.0);
        let b0 = floor(bp);
        let bf = bp - b0;
        let b1 = min(b0 + 1.0, lg.band.x - 1.0);
        let rows = lg.size.y * lg.size.z * lg.band.x;
        let uv0 = vec2(c.x / lg.size.x, (cy + (f * lg.band.x + b0) * lg.size.y) / rows);
        let uv1 = vec2(c.x / lg.size.x, (cy + (f * lg.band.x + b1) * lg.size.y) / rows);
        let L = mix(textureSampleLevel(lg_light, lg_light_s, uv0, 0.0), textureSampleLevel(lg_light, lg_light_s, uv1, 0.0), bf);
        let D = mix(textureSampleLevel(lg_dir, lg_dir_s, uv0, 0.0), textureSampleLevel(lg_dir, lg_dir_s, uv1, 0.0), bf);
        let y = P.y - (lg.size.w + f * fh) - lg.ao.w; // (its height over the floor it's on)
        var ao = 1.0;
        if (lg.ao.x > 0.0) {
            if (lg.ao.z > 0.5) { // (the baked: the floor, the ceiling or the wall facing the way this one does)
                let ah = 0.5 / f32(textureDimensions(lg_ao).x / 2u);
                let ax = clamp(uv.x, ah, 1.0 - ah) * 0.5;
                let A = textureSampleLevel(lg_ao, lg_ao_s, vec2(ax, uv.y), 0.0);
                let B = textureSampleLevel(lg_ao, lg_ao_s, vec2(0.5 + ax, uv.y), 0.0);
                var k = 1.0;
                if (n.y > 0.5) {
                    let top = A.a * lg.ao.y;
                    let tw = select(0.0, 1.0 - smoothstep(0.08, 0.3, abs(y - top)), top > 0.15);
                    k = min(mix(A.r, 1.0, smoothstep(0.06, 0.3, y)), mix(1.0, A.b, tw));
                } else if (n.y < -0.5) {
                    k = mix(A.g, 1.0, smoothstep(0.06, 0.3, lg.ao.y - y));
                } else {
                    let h = smoothstep(0.6, 1.8, y);
                    k = select(mix(B.g, B.a, h), mix(B.r, B.b, h), abs(n.x) > abs(n.z));
                }
                ao = clamp(mix(1.0, k * k, lg.ao.x), 0.0, 1.0);
            } else {
                ao = mix(1.0, smoothstep(0.4, 1.0, clamp(L.a, 0.0, 1.0)), 0.55 * lg.ao.x);
            }
            if (abs(n.y) < 0.5) {
                ao *= mix(1.0, 0.5 + 0.5 * smoothstep(0.0, 0.55, y), lg.ao.x) * mix(1.0, 0.65 + 0.35 * smoothstep(0.0, 0.45, lg.ao.y - y), lg.ao.x);
            }
            pbr_input.diffuse_occlusion *= ao; // (the fill: three's irradiance *= lgao)
        }
        // grime: low down where the room closes in, in patches; darker, rougher, reflecting less (LG_GRIME, standard materials)
        let grime = lg.misc.z;
        if (lg.flags.y > 0.5 && lg.flags.z > 0.5 && grime > 0.0 && n.y > -0.5) {
            let np = select(vec2(select(P.x, P.z, abs(n.x) > 0.5) * 3.2, P.y * 0.8), P.xz * 2.2, n.y > 0.5);
            let n1 = lg_fbm(np);
            let n2 = lg_fbm(np * 0.31 + 17.0);
            let occ = smoothstep(0.15, 0.55, 1.0 - ao);
            var amt = select(occ * (1.0 - smoothstep(0.1, 1.0, y)) + 0.5 * (1.0 - smoothstep(0.0, 0.22, y)), occ, n.y > 0.5);
            amt *= 0.4 * grime;
            let gr = clamp(smoothstep(0.0, 0.18, amt - (1.0 - n1) * 0.55) * 0.85 + 0.12 * grime / 2.5 * smoothstep(0.62, 0.8, n2), 0.0, 1.0);
            let gc = mix(vec3(1.0), vec3(0.55, 0.5, 0.44), gr);
            pbr_input.material.base_color = vec4(pbr_input.material.base_color.rgb * gc, pbr_input.material.base_color.a);
            pbr_input.material.perceptual_roughness = mix(pbr_input.material.perceptual_roughness, 1.0, 0.75 * gr);
            pbr_input.specular_occlusion *= 1.0 - 0.7 * gr;
        }
        // the grid's light on it (three adds it to the direct diffuse: the colour as it is, metal or not)
        if (L.a > 0.02) {
            let dir = D.rgb / L.a;
            let turn = clamp(0.5 + 0.5 * dot(n, dir), 0.0, 1.0);
            add = pbr_input.material.base_color.rgb * (L.rgb / L.a) * turn * ao;
        }
    }
    var out: FragmentOutput;
    out.color = apply_pbr_lighting(pbr_input);
    out.color = vec4(out.color.rgb + add * view.exposure, out.color.a);
    out.color = main_pass_post_lighting_processing(pbr_input, out.color);
    return out;
}

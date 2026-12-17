// The light grid (js/lightgrid.ts FS_PAINT, FS_BODY): the lamps' light baked over the level's floor plan, in slabs of height,
// read at each surface's spot (a wall's just off its face, its own side), turned by how it faces where the light comes from;
// the occlusion (baked, or the plan's open share round the spot) on that light and the fill; the residents' paint; the grime.
// The people's shadows (js/entshadows.ts: their capsules, lg_caps) and the lamps' highlight (each cell's four lamps and the lamps,
// lg_top: each lamp a point light where it hangs, three's GGX), a gun's own occlusion (aOcc: in the vertex colours' alpha).
// A surface's own small bumps (LG_BUMP), a mark's relief turning the grid's light (LG_NDIFF), the deck's roughness in its normal map's
// alpha (LG_RGH_NA). A port of the GLSL line for line. (Night vision's illuminator is a light of Bevy's: js/bevyview.ts IR_ID.)
import bevy_pbr::render::pbr_bindings;
import bevy_pbr::render::pbr_types::{STANDARD_MATERIAL_FLAGS_ALPHA_MODE_RESERVED_BITS, STANDARD_MATERIAL_FLAGS_ALPHA_MODE_OPAQUE, STANDARD_MATERIAL_FLAGS_UNLIT_BIT};
import bevy_pbr::render::{
    pbr_fragment::pbr_input_from_standard_material,
    pbr_functions::{alpha_discard, apply_pbr_lighting, main_pass_post_lighting_processing},
    forward_io::{VertexOutput, FragmentOutput},
    mesh_view_bindings::view,
};

// The grid's numbers (the shared state image's row 2, lib.rs LgWrites) and the material's own (its uniform)
struct Lg {
    grid: vec4<f32>,  // the map's corner x, z (m), a cell's size, on (0/1)
    size: vec4<f32>,  // W, H (cells), floors, where the lowest floor's layer starts (y)
    band: vec4<f32>,  // the slabs: how many, the first one's middle, each one's height
    ao: vec4<f32>,    // how much (0 off), the walls' height, baked (1), the layer's start under the floor
    misc: vec4<f32>,  // a floor's height, the lamps' highlight, the grime, the level's being drawn
    lamp: vec4<f32>,  // the lamps' rows' width, the first's row
    flags: vec4<f32>, // this material's: painted walls (LG_PAINT), grime (LG_GRIME), a standard material (1; Lambert, Phong 0), kind (0 lit, 1 pbrVertex, 2 rockLit)
    fx: vec4<f32>,    // and: bumps a metre (LG_BUMP, 0 none), how deep (m), the relief's turn of the grid's light (LG_NDIFF, 0 none), roughness in the normal map's alpha (1)
};
struct LgM {
    flags: vec4<f32>,
    fx: vec4<f32>,
    clip: vec4<f32>, // a clipping plane in the view's frame (normal, constant: kept where it's positive; 0 none): the stock by the eye
    env: vec4<f32>,  // the drawing it's in (js/bevyview.ts ctx): the reflection (0 the room's, 1 the studio's, 2 none), the grid's light off (1), the studio's strength
    vx: vec4<f32>,   // the depth bias (src/lgvert.wesl), plain (1: not lit, Bevy's standard shading)
};
@group(constants::MATERIAL_BIND_GROUP) @binding(100) var<uniform> lgm: LgM;
@group(constants::MATERIAL_BIND_GROUP) @binding(101) var lg_light: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(102) var lg_light_s: sampler;
@group(constants::MATERIAL_BIND_GROUP) @binding(103) var lg_dir: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(104) var lg_dir_s: sampler;
@group(constants::MATERIAL_BIND_GROUP) @binding(105) var lg_paint: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(106) var lg_paint_s: sampler;
@group(constants::MATERIAL_BIND_GROUP) @binding(107) var lg_ao: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(108) var lg_ao_s: sampler;
@group(constants::MATERIAL_BIND_GROUP) @binding(109) var lg_top: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(110) var lg_caps: texture_2d<f32>; // (the shared state: rows 0, 1 the people's capsules, row 2 the grid's numbers)
@group(constants::MATERIAL_BIND_GROUP) @binding(111) var lg_env_t: texture_2d<f32>; // (the rooms' reflections: src/probe.rs's atlas)
@group(constants::MATERIAL_BIND_GROUP) @binding(112) var lg_env_s: sampler;
fn lg_load() -> Lg {
    let r = 2;
    return Lg(textureLoad(lg_caps, vec2<i32>(0, r), 0), textureLoad(lg_caps, vec2<i32>(1, r), 0), textureLoad(lg_caps, vec2<i32>(2, r), 0),
        textureLoad(lg_caps, vec2<i32>(3, r), 0), textureLoad(lg_caps, vec2<i32>(4, r), 0), textureLoad(lg_caps, vec2<i32>(5, r), 0), lgm.flags, lgm.fx);
}

// The room's reflection (js/probes.ts, js/lightgrid.ts ENV; src/probe.rs): the atlas's tile, octahedral, a level a roughness. Three's
// PMREM's mip for a roughness (cube_uv_reflection_fragment roughnessToMip: 7 its sharpest, a 128 face) is level 7 - mip here (256
// octahedral: as fine), down to the last (5: three's blurrier ones all the last), the two levels round it mixed.
fn lg_oct(d: vec3<f32>) -> vec2<f32> {
    var p = d.xz / (abs(d.x) + abs(d.y) + abs(d.z));
    if (d.y < 0.0) { p = (1.0 - abs(p.yx)) * select(vec2(-1.0), vec2(1.0), p >= vec2(0.0)); }
    return p * 0.5 + 0.5;
}
fn lg_env_at(uv: vec2<f32>, tc: vec2<f32>, l: f32) -> vec3<f32> {
    let s = 256.0 / exp2(l);
    let p = clamp(uv * s, vec2(0.5), vec2(s - 0.5)) / s; // (within the tile)
    return textureSampleLevel(lg_env_t, lg_env_s, (tc + p) / vec2(4.0, 3.0), l).rgb;
}
fn lg_env(d: vec3<f32>, rough: f32, tile: f32) -> vec3<f32> {
    var m = 0.0;
    if (rough >= 0.8) { m = (1.0 - rough) * 1.0 / 0.2 - 2.0; }
    else if (rough >= 0.4) { m = (0.8 - rough) * 3.0 / 0.4 - 1.0; }
    else if (rough >= 0.305) { m = (0.4 - rough) / 0.095 + 2.0; }
    else if (rough >= 0.21) { m = (0.305 - rough) / 0.095 + 3.0; }
    else { m = -2.0 * log2(1.16 * rough); }
    let lod = clamp(7.0 - m, 0.0, 5.0);
    let l0 = floor(lod);
    let uv = lg_oct(d);
    let tc = vec2(tile - 4.0 * floor(tile / 4.0), floor(tile / 4.0));
    return mix(lg_env_at(uv, tc, l0), lg_env_at(uv, tc, min(l0 + 1.0, 5.0)), lod - l0);
}

// three's BRDF_GGX: Schlick's Fresnel (f90 1), the Smith-correlated visibility, GGX's distribution (a2: roughness to the fourth)
fn lg_ggx(l: vec3<f32>, v: vec3<f32>, n: vec3<f32>, a2: f32, f0: vec3<f32>) -> vec3<f32> {
    let h = normalize(l + v);
    let nl = clamp(dot(n, l), 0.0, 1.0);
    let nv = clamp(dot(n, v), 0.0, 1.0);
    let nh = clamp(dot(n, h), 0.0, 1.0);
    let vh = clamp(dot(v, h), 0.0, 1.0);
    let fr = exp2((-5.55473 * vh - 6.98316) * vh);
    let F = f0 * (1.0 - fr) + vec3(fr);
    let gv = nl * sqrt(a2 + (1.0 - a2) * nv * nv);
    let gl = nv * sqrt(a2 + (1.0 - a2) * nl * nl);
    let vis = 0.5 / max(gv + gl, 1e-6);
    let dn = nh * nh * (a2 - 1.0) + 1.0;
    return F * (vis * 0.31830988618 * a2 / (dn * dn));
}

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
    // a material that isn't lit (three's basic, and the rest the grid doesn't light): Bevy's own standard shader's (pbr.wesl), so it's
    // drawn with the same pipelines as the lit ones
    if (lgm.vx.y > 0.5) {
        var pi = pbr_input_from_standard_material(in, is_front);
        pi.material.base_color = alpha_discard(pi.material.flags, pi.material.alpha_cutoff, pi.material.base_color);
        var o: FragmentOutput;
        if ((pi.material.flags & STANDARD_MATERIAL_FLAGS_UNLIT_BIT) == 0u) { o.color = apply_pbr_lighting(pi); } else { o.color = pi.material.base_color; }
        o.color = main_pass_post_lighting_processing(pi, o.color);
        return o;
    }
    let lg = lg_load();
    if (any(lgm.clip != vec4(0.0)) && dot(lgm.clip.xyz, (view.view_from_world * vec4(in.world_position.xyz, 1.0)).xyz) + lgm.clip.w < 0.0) { discard; }
    var pbr_input = pbr_input_from_standard_material(in, is_front);
    // a gun's own occlusion (js/gunao.ts aOcc, and a moving part's share as it's placed: vOcc), in an opaque mesh's vertex colours'
    // alpha, as 1 - it (js/bevyview.ts upload): read before the alpha's set to 1
    var vocc = 0.0;
    @if(VERTEX_COLORS) {
        if ((pbr_input.material.flags & STANDARD_MATERIAL_FLAGS_ALPHA_MODE_RESERVED_BITS) == STANDARD_MATERIAL_FLAGS_ALPHA_MODE_OPAQUE) { vocc = clamp(1.0 - in.color.a, 0.0, 1.0); }
    }
    let lgg = 1.0 - vocc * clamp(lg.ao.x, 0.0, 1.0); // (three's lgg: the grid's light; lgg2 the reflection everywhere and, with no grid, the fill)
    pbr_input.specular_occlusion *= lgg;
    pbr_input.material.base_color = alpha_discard(pbr_input.material.flags, pbr_input.material.alpha_cutoff, pbr_input.material.base_color);
    // the deck's roughness in its normal map's alpha (LG_RGH_NA: times the material's, 1 with it; js/levelview.ts _deckMaps)
    @if(VERTEX_UVS_A && STANDARD_MATERIAL_NORMAL_MAP) {
        if (lg.fx.w > 0.5) {
            let nuv = (pbr_input.material.uv_transform * vec3(in.uv, 1.0)).xy;
            pbr_input.material.perceptual_roughness *= textureSample(pbr_bindings::normal_map_texture, pbr_bindings::normal_map_sampler, nuv).a;
        }
    }
    // A surface's own small bumps, no texture (LG_BUMP a metre, LG_BUMP_D deep; a gash's broken faces, js/damage.ts): the noise on the
    // plane the surface most faces, the normal tipped by how it climbs across the pixel (three's bump mapping, from the screen's own
    // derivatives; here in the world's frame, the view's turned: the same), faded out where a bump's smaller than a pixel or two
    if (lg.fx.x > 0.0) {
        let bn = normalize(in.world_normal);
        let bp = in.world_position.xyz * lg.fx.x;
        let b2 = select(select(bp.xy, bp.zy, abs(bn.x) > abs(bn.z)), bp.xz, abs(bn.y) > 0.6);
        let bh = (lg_fbm(b2) + 0.45 * lg_fbm(b2 * 3.1 + 7.3)) * lg.fx.y * (1.0 - smoothstep(0.25, 0.7, length(fwidth(b2))));
        let sx = dpdx(in.world_position.xyz);
        let sy = dpdy(in.world_position.xyz);
        let N0 = pbr_input.N;
        let r1 = cross(sy, N0);
        let r2 = cross(N0, sx);
        let det = dot(sx, r1) * select(-1.0, 1.0, is_front);
        let gr = sign(det) * (dpdx(bh) * r1 + dpdy(bh) * r2);
        pbr_input.N = normalize(abs(det) * N0 - gr);
    }
    // a ship's merged meshes (js/shipmodel.ts pbrVertex): each part's roughness, metalness and glow in its vertices (js/bevyview.ts
    // upload: uv_b.x the two as 1024ths (metal × 1024 + rough, each a step's middle), uv_b.y the glow's blue, uv its red and green)
    @if(VERTEX_UVS_A && VERTEX_UVS_B) {
        if (lg.flags.w > 0.5 && lg.flags.w < 1.5) {
            let mi = floor(in.uv_b.x / 1024.0);
            pbr_input.material.perceptual_roughness = clamp(floor(in.uv_b.x - mi * 1024.0) / 1023.0, 0.089, 1.0);
            pbr_input.material.metallic = mi / 1023.0;
            pbr_input.material.emissive = vec4(in.uv.x, in.uv.y, in.uv_b.y, 1.0);
        }
    }
    let rock = lg.flags.w > 1.5; // (an asteroid (rockLit): hard-lit, the scene's fill all but out (three: irradiance *= 0.06), nor the grid)
    if (rock) { pbr_input.diffuse_occlusion *= 0.06; }
    var add = vec3(0.0);
    var spec = vec3(0.0);
    let grid_on = lg.grid.w > 0.5 && lgm.env.y < 0.5; // (a view that isn't the frame's: none, as three's LightGrid.on(false))
    if (grid_on && !rock) {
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
        ao *= lgg;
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
        // The people near (js/entshadows.ts), on the level's drawing only (three's lgLevel: the level's camera told by its near plane,
        // column 48's row 1; the hands' is a hair nearer, lib.rs camera): what's within 3 m of one and not on it is shadowed from each
        // lamp it's between (below), and darkened a little round them (the fill they keep off it)
        let capn = i32(textureLoad(lg_caps, vec2<i32>(48, 0), 0).x);
        let near = view.clip_from_view[3][2];
        let level = abs(near - textureLoad(lg_caps, vec2<i32>(48, 1), 0).x) < 1e-4 * abs(near);
        var cn = 0;
        var ci: array<i32, 8>;
        if (level) {
            for (var k = 0; k < 48; k = k + 1) {
                if (k >= capn) { break; }
                let ca = textureLoad(lg_caps, vec2<i32>(k, 0), 0);
                let cb = textureLoad(lg_caps, vec2<i32>(k, 1), 0);
                let cv = cb.xyz - ca.xyz;
                let ct = clamp(dot(P - ca.xyz, cv) / max(dot(cv, cv), 1e-4), 0.0, 1.0);
                let cq = P - (ca.xyz + cv * ct);
                let cd = length(cq);
                if (cd > 3.0 || (cd < ca.w * 1.3 && dot(n, cq) > 0.4 * cd)) { continue; }
                if (cn < 8) { ci[cn] = k; cn = cn + 1; }
                let cao = clamp(ca.w * ca.w / max(cd * cd, 1e-4), 0.0, 1.0) * clamp(0.6 + 0.6 * dot(n, -cq / max(cd, 1e-4)), 0.0, 1.0);
                ao *= 1.0 - 0.7 * cao;
                pbr_input.diffuse_occlusion *= 1.0 - 0.7 * cao;
            }
        }
        // the grid's light on it (three adds it to the direct diffuse: the colour as it is, metal or not)
        if (L.a > 0.02) {
            let dir = D.rgb / L.a;
            // (a mark's relief, a gash's bumps (LG_NDIFF): turned by them that many times over, as if lit from above: the room's light
            // comes from all round, a dent tipped any way would only darken; it's the lamps overhead that show its shape)
            var turn = clamp(0.5 + 0.5 * dot(n, dir), 0.0, 1.0);
            if (lg.fx.z > 0.0) { turn = clamp(0.5 + 0.5 * dot(n, dir) + lg.fx.z * 0.5 * dot(pbr_input.N - n, normalize(dir + vec3(0.0, 1.5, 0.0))), 0.0, 1.0); }
            // The four lamps that light this cell most, for the people's shadows and the lamps' highlight: the four cells round the
            // spot, each by how near it is (wall cells left out), each lamp once by its share of them
            let want_spec = lg.flags.z > 0.5 && lg.misc.y > 0.0;
            var vis = 1.0;
            if ((want_spec || cn > 0) && textureDimensions(lg_top).x > 1u) {
                let tb = floor(clamp(bp + 0.5, 0.0, lg.band.x - 1.0));
                let q = vec2(c.x, cy) - 0.5;
                let q0 = floor(q);
                let qf = q - q0;
                let row = i32((f * lg.band.x + tb) * lg.size.y);
                // (each of the four cells' four lamps by that cell's weight: a lamp two cells share is counted twice at each's weight, the
                // same as once at their sum, every sum below being linear in it. Walked directly, with no list of lamps seen: a dynamically
                // indexed local array in nested loops is what Direct3D's compiler (ANGLE, Windows) takes tens of seconds over)
                var ws = 0.0;
                for (var k = 0; k < 4; k = k + 1) {
                    let o = vec2(f32(k & 1), f32(k >> 1u));
                    let cc = vec2<i32>(clamp(q0 + o, vec2(0.0), lg.size.xy - 1.0));
                    let t = textureLoad(lg_top, vec2<i32>(cc.x, cc.y + row), 0);
                    if (t.r >= -0.5) { ws += select(1.0 - qf.x, qf.x, o.x > 0.5) * select(1.0 - qf.y, qf.y, o.y > 0.5); }
                }
                var vs = 0.0;
                var vw = 0.0;
                let V = normalize(view.world_position - P);
                let N = pbr_input.N;
                let rough = max(pbr_input.material.perceptual_roughness, 0.0525);
                let a2 = rough * rough * rough * rough;
                let f0 = mix(vec3(0.04), pbr_input.material.base_color.rgb, pbr_input.material.metallic);
                let lw = max(i32(lg.lamp.x), 1);
                for (var e = 0; e < 16; e = e + 1) {
                    let k = e >> 2u;
                    let o = vec2(f32(k & 1), f32(k >> 1u));
                    let cc = vec2<i32>(clamp(q0 + o, vec2(0.0), lg.size.xy - 1.0));
                    let t = textureLoad(lg_top, vec2<i32>(cc.x, cc.y + row), 0);
                    let id = t[e & 3];
                    if (t.r < -0.5 || id < 0.5) { continue; }
                    let wt = select(1.0 - qf.x, qf.x, o.x > 0.5) * select(1.0 - qf.y, qf.y, o.y > 0.5);
                    let ii = i32(id) - 1;
                    let la = vec2<i32>(ii % lw, i32(lg.lamp.y) + (ii / lw) * 2);
                    let p4 = textureLoad(lg_top, la, 0);
                    let c4 = textureLoad(lg_top, la + vec2<i32>(0, 1), 0);
                    let w = p4.xyz - P;
                    let d = length(w);
                    if (d >= p4.w || d < 1e-3) { continue; }
                    let u = w / d;
                    let fall = pow(1.0 - d / p4.w, 1.6);
                    // (the people between it and here: the nearest point of each capsule to the ray, how far off it against its radius
                    // and the shadow's softening with the distance it's thrown: a lamp's a panel some 0.5 m across)
                    var v1 = 1.0;
                    for (var i = 0; i < 8; i = i + 1) {
                        if (i >= cn) { break; }
                        let ca = textureLoad(lg_caps, vec2<i32>(ci[i], 0), 0);
                        let cb = textureLoad(lg_caps, vec2<i32>(ci[i], 1), 0);
                        let cv = cb.xyz - ca.xyz;
                        let cw = P - ca.xyz;
                        let cvv = max(dot(cv, cv), 1e-4);
                        let cuv = dot(u, cv);
                        let den = cvv - cuv * cuv;
                        var cs = select(0.0, (cuv * dot(cv, cw) - cvv * dot(u, cw)) / den, den > 1e-5);
                        cs = clamp(cs, 0.0, d);
                        let ct = clamp((dot(cv, cw) + cuv * cs) / cvv, 0.0, 1.0);
                        cs = clamp(dot(ca.xyz + cv * ct - P, u), 0.0, d);
                        let ch = length(P + u * cs - (ca.xyz + cv * ct));
                        let cpen = 0.1 + 0.55 * cs / max(d - cs, 0.2);
                        v1 *= mix(0.35, 1.0, smoothstep(ca.w - cpen * 0.6, ca.w + cpen, ch));
                    }
                    let iw = (c4.r + c4.g + c4.b) * fall * clamp(0.5 + 0.5 * dot(n, u), 0.0, 1.0) * wt;
                    vs += iw * v1;
                    vw += iw;
                    // the lamp's highlight: a point light where it hangs, by the surface's roughness and metalness (what's level with
                    // it or over it takes no glint: it shines down out of its fitting)
                    if (want_spec) {
                        let nl = clamp(dot(N, u), 0.0, 1.0) * smoothstep(0.0, 0.3, u.y);
                        spec += c4.rgb * fall * nl * lg_ggx(u, V, N, a2, f0) * ao * lg.misc.y * v1 * wt / max(ws, 1e-3);
                    }
                }
                if (vw > 1e-4) { vis = mix(1.0, vs / vw, 0.6); } // (the grid's light is the lamps' and the room's bounce: the bounce isn't shadowed)
            }
            add = pbr_input.material.base_color.rgb * (L.rgb / L.a) * turn * ao * vis;
        }
    }
    // The room's reflection (js/lightgrid.ts ENV: three's getIBLRadiance as the light grid has it; its single scattering, the DFG
    // approximation): standard materials, the level's drawing only (as the people's shadows tell it), where there's a picture of
    // the room (row 2's texels 6..8: the box's min and the strength, its max and the tile, where it was taken and the rough share
    // left out). The direction's projected onto the room's box, so a lamp's reflection in the floor lies under the lamp; it fades
    // out past the room's walls (a room seen through a door isn't this one) and on rough surfaces
    {
        let e0 = textureLoad(lg_caps, vec2<i32>(6, 2), 0);
        let e1 = textureLoad(lg_caps, vec2<i32>(7, 2), 0);
        let e2 = textureLoad(lg_caps, vec2<i32>(8, 2), 0);
        let nr = view.clip_from_view[3][2];
        if (lgm.env.x < 0.5 && lg.flags.z > 0.5 && e0.w > 0.0 && e1.w >= 0.0 && abs(nr - textureLoad(lg_caps, vec2<i32>(48, 1), 0).x) < 1e-4 * abs(nr)) {
            let P = in.world_position.xyz;
            let N = pbr_input.N;
            let V = normalize(view.world_position - P);
            let rough = clamp(pbr_input.material.perceptual_roughness, 0.0525, 1.0);
            let r2 = rough * rough;
            var r = normalize(mix(reflect(-V, N), N, r2 * r2));
            let o = max(e0.xyz - P, vec3(0.0)) + max(P - e1.xyz, vec3(0.0));
            let q = clamp(P, e0.xyz, e1.xyz);
            let rr = r + 1e-5 * step(abs(r), vec3(1e-5));
            let f = max((e1.xyz - q) / rr, (e0.xyz - q) / rr);
            r = normalize(q + rr * min(min(f.x, f.y), f.z) - e2.xyz);
            let ek = e0.w * (1.0 - smoothstep(0.3, 2.5, length(o))) * (1.0 - e2.w * smoothstep(0.3, 0.85, rough));
            if (ek > 0.0) {
                let nv = clamp(dot(N, V), 0.0, 1.0);
                let c = rough * vec4(-1.0, -0.0275, -0.572, 0.022) + vec4(1.0, 0.0425, 1.04, -0.04);
                let a004 = min(c.x * c.x, exp2(-9.28 * nv)) * c.x + c.y;
                let fab = vec2(-1.04, 1.04) * a004 + c.zw;
                let f0 = mix(vec3(0.04), pbr_input.material.base_color.rgb, pbr_input.material.metallic);
                spec += lg_env(r, rough, e1.w) * (f0 * fab.x + fab.y) * ek * pbr_input.specular_occlusion;
            }
        }
    }
    pbr_input.diffuse_occlusion *= lgg; // (the fill takes a gun's own occlusion too, grid or none: three's irradiance *= lgg, and indirectDiffuse *= lgg2 without one)
    // The studio's reflection (js/render.ts _envMap: the hands', the gunsmith's, the icons' scene.environment; src/probe.rs STUDIO):
    // three's image-based light as a standard material has it, unprojected: the reflection (its single scattering) and the light
    // off the studio's roughest picture by the normal, as its multiple scattering and the diffuse (three's computeMultiscattering)
    if (lgm.env.x > 0.5 && lgm.env.x < 1.5 && lg.flags.z > 0.5) {
        let N = pbr_input.N;
        let V = normalize(view.world_position - in.world_position.xyz);
        let rough = clamp(pbr_input.material.perceptual_roughness, 0.0525, 1.0);
        let r2 = rough * rough;
        let r = normalize(mix(reflect(-V, N), N, r2 * r2));
        let rad = lg_env(r, rough, 11.0) * lgm.env.z;
        let irr = lg_env(N, 1.0, 11.0) * lgm.env.z;
        let nv = clamp(dot(N, V), 0.0, 1.0);
        let c = rough * vec4(-1.0, -0.0275, -0.572, 0.022) + vec4(1.0, 0.0425, 1.04, -0.04);
        let a004 = min(c.x * c.x, exp2(-9.28 * nv)) * c.x + c.y;
        let fab = vec2(-1.04, 1.04) * a004 + c.zw;
        let f0 = mix(vec3(0.04), pbr_input.material.base_color.rgb, pbr_input.material.metallic);
        let fss = f0 * fab.x + fab.y;
        let ems = 1.0 - (fab.x + fab.y);
        let favg = f0 + (1.0 - f0) * 0.047619;
        let fms = fss * favg / (1.0 - ems * favg) * ems;
        let tot = fss + fms;
        let dif = pbr_input.material.base_color.rgb * (1.0 - pbr_input.material.metallic) * (1.0 - max(max(tot.r, tot.g), tot.b));
        spec += (rad * fss + fms * irr) * pbr_input.specular_occlusion;
        add += dif * irr * pbr_input.diffuse_occlusion;
    }
    var out: FragmentOutput;
    out.color = apply_pbr_lighting(pbr_input);
    out.color = vec4(out.color.rgb + (add + spec) * view.exposure, out.color.a);
    out.color = main_pass_post_lighting_processing(pbr_input, out.color);
    return out;
}

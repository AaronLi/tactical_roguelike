// The light grid's materials' vertex shader (every material: src/lib.rs Lg): Bevy's own (bevy_pbr's mesh.wesl, without morph targets,
// which nothing here has) and the material's depth bias, here so it's no pipeline of its own (three's polygonOffset: the decals', the
// stickers'). A float depth buffer's constant bias is that many of its last bits at the depth it's at (2^-23 of it); reversed depth, so
// nearer is bigger: the clip's z grown by that share (the w's the same, so the depth is).
import bevy_pbr::render::{
    mesh_functions,
    skinning,
    forward_io::{Vertex, VertexOutput, decompress_vertex},
    view_transformations::position_world_to_clip,
};

struct LgM {
    flags: vec4<f32>,
    fx: vec4<f32>,
    clip: vec4<f32>,
    env: vec4<f32>,
    vx: vec4<f32>, // (x: the depth bias)
};
@group(constants::MATERIAL_BIND_GROUP) @binding(100) var<uniform> lgm: LgM;

@vertex
fn vertex(vertex_no_morph: Vertex) -> VertexOutput {
    var out: VertexOutput;
    let vertex = decompress_vertex(vertex_no_morph, vertex_no_morph.instance_index);
    let mesh_world_from_local = mesh_functions::get_world_from_local(vertex_no_morph.instance_index);
@if(SKINNED)
    var world_from_local = skinning::skin_model(vertex.joint_indices, vertex.joint_weights, vertex_no_morph.instance_index);
@else
    var world_from_local = mesh_world_from_local;
@if(VERTEX_NORMALS && SKINNED)
    out.world_normal = skinning::skin_normals(world_from_local, vertex.normal);
@if(VERTEX_NORMALS && !SKINNED)
    out.world_normal = mesh_functions::mesh_normal_local_to_world(vertex.normal, vertex_no_morph.instance_index);
@if(VERTEX_POSITIONS)
    out.world_position = mesh_functions::mesh_position_local_to_world(world_from_local, vec4<f32>(vertex.position, 1.0));
@if(VERTEX_POSITIONS)
    out.position = position_world_to_clip(out.world_position.xyz);
@if(VERTEX_POSITIONS)
    out.position.z = out.position.z * (1.0 + lgm.vx.x * 1.1920929e-7);
@if(VERTEX_UVS_A)
    out.uv = vertex.uv;
@if(VERTEX_UVS_B)
    out.uv_b = vertex.uv_b;
@if(VERTEX_TANGENTS)
    out.world_tangent = mesh_functions::mesh_tangent_local_to_world(world_from_local, vertex.tangent, vertex_no_morph.instance_index);
@if(VERTEX_COLORS)
    out.color = vertex.color;
@if(VERTEX_OUTPUT_INSTANCE_INDEX)
    out.instance_index = vertex_no_morph.instance_index;
@if(VISIBILITY_RANGE_DITHER)
    out.visibility_range_dither = mesh_functions::get_visibility_range_dither_level(vertex_no_morph.instance_index, mesh_world_from_local[3]);
    return out;
}

// Material kinds: what a material's shaded as, named, instead of three's onBeforeCompile hooks set on its classes and on single
// materials. Every lit material in the game is one of a few kinds; a renderer other than three's (docs/threers-migration.md)
// draws a material by its kind, with its own shader for each, rather than by patching three's GLSL.
//   define(name, { base, patch })  a kind: patch(shader, material) edits three's shader for it, after its base kind's (if any)
//   of(m)                          a material's kind: m.userData.kind if it's been given one (set), else its class's default
//                                  (dflt): a standard material 'lit', a Lambert or Phong one 'litNoEnv', anything else ''
//   set(m, kind)                   gives m a kind (kept by m.clone(): userData)
//   custom(m)                      it's been given a kind of its own: not one to merge or batch with plain ones (js/proxydraw.ts,
//                                  js/levelview.ts, js/shipmodel.ts)
// Kinds (where they're defined):
//   lit        the light grid, the room's reflection, small bumps (js/lightgrid.ts)
//   litNoEnv   lit, and nothing from the scene's environment (a Lambert or Phong material: js/lightgrid.ts)
//   pbrVertex  lit, roughness, metalness and glow per vertex (a ship's merged meshes: js/shipmodel.ts)
//   rockLit    lit, hard: no fill from the sky (asteroids: js/shipmodel.ts)
//   smokePuff  a basic material, its alpha per instance (js/smokefx.ts)
//   flag       a Lambert material, a flag's cloth waving in the shader (js/wind.ts)
// three: one onBeforeCompile on each material class, which applies the material's kind, and its program's cache key the kind.
type Patch = (sh: THREE.WebGLProgramParametersWithUniforms, m: THREE.Material) => void;
const kinds = new Map<string, { base?: string; patch: Patch }>();
export const MatKind = {
  define(name: string, def: { base?: string; patch: Patch }) { kinds.set(name, def); install(); },
  dflt(m: any): string { return m.isMeshStandardMaterial ? 'lit' : m.isMeshLambertMaterial || m.isMeshPhongMaterial ? 'litNoEnv' : ''; },
  of(m: any): string { return m.userData.kind || this.dflt(m); },
  set<M extends THREE.Material>(m: M, kind: string): M { m.userData.kind = kind; m.needsUpdate = true; return m; },
  custom(m: any): boolean { return !!m.userData.kind && m.userData.kind !== this.dflt(m); },
  apply(kind: string, sh: THREE.WebGLProgramParametersWithUniforms, m: THREE.Material) {
    const k = kinds.get(kind); if (!k) return;
    if (k.base) this.apply(k.base, sh, m);
    k.patch(sh, m);
  },
};
// (on the first kind defined, by which time THREE is there: js/threeboot.ts)
let installed = false;
function install() {
  if (installed || typeof THREE === 'undefined' || !THREE.MeshStandardMaterial) return;
  installed = true;
  for (const C of [THREE.MeshStandardMaterial, THREE.MeshLambertMaterial, THREE.MeshPhongMaterial, THREE.MeshBasicMaterial]) {
    C.prototype.onBeforeCompile = function (this: THREE.Material, sh: THREE.WebGLProgramParametersWithUniforms) { MatKind.apply(MatKind.of(this), sh, this); };
    C.prototype.customProgramCacheKey = function (this: THREE.Material) { return MatKind.of(this); };
  }
}

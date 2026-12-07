// What's done to the scene before it's drawn, as named steps rather than three's per-object onBeforeRender, so a renderer
// other than three's can take them too (docs/threers-migration.md).
//   each(obj, fn)    fn(dt) once a frame, before anything's drawn (js/render.ts render), while obj is in a scene. Gone
//                    with it: a step whose object has been in a scene and left it is dropped.
//   perView(obj, fn) fn(cam) each time obj is drawn from a camera: for what depends on the camera (the stock's clip plane
//                    by the eye, the reticle's size, a gun's level of detail). Still three's onBeforeRender underneath; this
//                    is the one place they're set, so the list of them is a search for perView.
//   run()            the frame's steps (js/render.ts render)
export interface ViewR { getDrawingBufferSize(v: THREE.Vector2): THREE.Vector2; getCurrentViewport(v: THREE.Vector4): THREE.Vector4 }
export const FrameSteps = {
  steps: new Map<any, { fn: (dt: number) => void, seen: boolean }>(),
  last: 0,
  each(obj: THREE.Object3D, fn: (dt: number) => void) { this.steps.set(obj, { fn, seen: false }); },
  // (mat: the material it's drawn with, which in a light's shadow pass is a depth material: not a view of it)
  // (r: three's renderer, or under ?gfx=bevy js/bevyview.ts's stand-in: only its drawing's size and viewport are asked of it)
  perView(obj: THREE.Object3D, fn: (cam: THREE.Camera, r: ViewR, mat: THREE.Material) => void) {
    obj.onBeforeRender = (r: any, _s: THREE.Scene, cam: THREE.Camera, _g: any, mat: THREE.Material) => fn(cam, r, mat);
  },
  run() {
    const now = performance.now(), dt = this.last ? Math.min(0.05, (now - this.last) / 1000) : 0;
    this.last = now;
    for (const [o, st] of this.steps) {
      let p = o; while (p.parent) p = p.parent;
      if (!p.isScene) { if (st.seen) this.steps.delete(o); continue; } // (not added yet, or gone)
      st.seen = true; st.fn(dt);
    }
  },
};

// The renderers: every canvas the game draws 3D into is a view made here, not a WebGLRenderer made where it's used, so
// what draws them can change in one place (docs/threers-migration.md: a renderer that's made asynchronously, or a Bevy one).
//   view(kind, opts)  a view onto a canvas (opts.canvas, or one it makes): its kind says what it's for, opts what it needs
//                     (alpha: see-through where nothing's drawn; keep: the picture kept after it's shown, to copy from;
//                     stencil; main: the game's own view, its GPU the fast one and its depth reversed)
//   views             every view there is
// Views (kind: where):
//   main      the game's view of the level, the hangar, space (js/render.ts)
//   look      the turning figure in the menu's appearance box (js/game.ts)
//   gunsmith  the gunsmith's gun (js/gunsmith.ts)
//   icons     the guns' icons, drawn and copied off one at a time (js/icons.ts)
// (The highlights' export, on a worker's OffscreenCanvas, still makes its own: js/highlights.ts.)
import { BevyView } from './bevyview.js';
// (?gfx=bevy: the main view drawn by Bevy into its canvas, js/bevyview.ts; three's renderer still made, on a canvas of its own
// that's never shown, for what still draws through it. The other views drawn by Bevy too, each into an image of its own read back
// onto its canvas (a 2D one) a frame or so later (BevyView.studio): their `r` a stand-in for three's renderer, its size, its pixel
// ratio and its render)
export interface GfxView {
  kind: string;
  r: THREE.WebGLRenderer; // (three's, under it: the main view's passes still use it directly, js/render.ts)
  canvas: HTMLCanvasElement;
  draw(scene: THREE.Object3D, cam: THREE.Camera): void;
  size(w: number, h: number, css?: boolean): void;
  dispose(): void;
}
export const Gfx = {
  views: new Set<GfxView>(),
  view(kind: string, o: { canvas?: HTMLCanvasElement; alpha?: boolean; keep?: boolean; stencil?: boolean; main?: boolean } = {}): GfxView {
    if (!o.main && BevyView.on) return this.bevyView(kind, o);
    const bevy = !!o.main && BevyView.on;
    const r = new THREE.WebGLRenderer(Object.assign({ canvas: bevy ? document.createElement('canvas') : o.canvas, antialias: true, alpha: !!o.alpha, stencil: !!o.stencil, preserveDrawingBuffer: !!o.keep },
      o.main ? { powerPreference: 'high-performance' as const, reversedDepthBuffer: true } : {}));
    const v: GfxView = {
      kind, r, canvas: bevy ? (o.canvas || document.createElement('canvas')) : r.domElement,
      draw: (scene, cam) => r.render(scene, cam),
      size: (w, h, css = true) => r.setSize(w, h, css),
      dispose: () => { r.dispose(); Gfx.views.delete(v); },
    };
    Gfx.views.add(v);
    if (bevy) { BevyView.start(v.canvas); }
    return v;
  },
  // a view drawn by Bevy into an image of its own (its slot), shown on its canvas as it comes back
  bevyView(kind: string, o: { canvas?: HTMLCanvasElement; alpha?: boolean }): GfxView {
    const canvas = o.canvas || document.createElement('canvas'), slot = BevyView.studioSlot();
    let g: CanvasRenderingContext2D | null = null, pr = 1;
    const put = (im: ImageData) => {
      if (canvas.width !== im.width || canvas.height !== im.height) return; // (from before it was resized)
      if (!g) g = canvas.getContext('2d');
      if (g) g.putImageData(im, 0, 0);
    };
    const r: any = {
      domElement: canvas,
      setPixelRatio(p: number) { pr = p; },
      getPixelRatio() { return pr; },
      setSize(w: number, h: number, css = true) { canvas.width = Math.floor(w * pr); canvas.height = Math.floor(h * pr); if (css) { canvas.style.width = w + 'px'; canvas.style.height = h + 'px'; } },
      getDrawingBufferSize(v: THREE.Vector2) { return v.set(canvas.width, canvas.height); },
      render(scene: THREE.Scene, cam: THREE.Camera) { BevyView.studio(slot, scene, cam, canvas.width, canvas.height, put); },
      dispose() {},
    };
    const v: GfxView = {
      kind, r, canvas,
      draw: (scene, cam) => r.render(scene, cam),
      size: (w, h, css = true) => r.setSize(w, h, css),
      dispose: () => { Gfx.views.delete(v); },
    };
    Gfx.views.add(v);
    return v;
  },
};

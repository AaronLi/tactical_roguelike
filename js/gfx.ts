// The renderers: every canvas the game draws 3D into is a view made here, all of them drawn by the Bevy module (js/bevyview.ts,
// wasm/bevyrender). WebGL2 can't share one device across canvases, so the module draws the game's own canvas, and each other view
// is a camera of the module's into an image of its own, read back onto its canvas (a 2D one) a frame or so later (BevyView.studio).
//   view(kind, opts)  a view onto a canvas (opts.canvas, or one it makes): its kind says what it's for (opts.main: the game's own)
//   views             every view there is
// Views (kind: where):
//   main      the game's view of the level, the hangar, space (js/render.ts)
//   look      the turning figure in the menu's appearance box (js/game.ts)
//   gunsmith  the gunsmith's gun (js/gunsmith.ts)
//   icons     the guns' icons, drawn and copied off one at a time (js/icons.ts)
// (The highlights' export starts the module on a worker's OffscreenCanvas: js/highlights.ts exportHere.)
import { BevyView } from './bevyview.js';

// A view's size and pixel ratio, as a renderer's were (its drawing buffer the canvas's), and its render: a scene into its picture
// (the main view's does nothing: js/render.ts draws the frame).
export interface GfxR {
  domElement: HTMLCanvasElement;
  setPixelRatio(p: number): void;
  getPixelRatio(): number;
  setSize(w: number, h: number, css?: boolean): void;
  getDrawingBufferSize(v: THREE.Vector2): THREE.Vector2;
  render(scene: THREE.Object3D, cam: THREE.Camera): void;
  dispose(): void;
}
export interface GfxView {
  kind: string;
  r: GfxR;
  canvas: HTMLCanvasElement;
  draw(scene: THREE.Object3D, cam: THREE.Camera): void;
  size(w: number, h: number, css?: boolean): void;
  dispose(): void;
}
export const Gfx = {
  views: new Set<GfxView>(),
  view(kind: string, o: { canvas?: HTMLCanvasElement; alpha?: boolean; main?: boolean } = {}): GfxView {
    const canvas = o.canvas || document.createElement('canvas');
    let pr = 1, g: CanvasRenderingContext2D | null = null;
    // (a view of its own: its picture as it comes back, onto its canvas)
    const slot = o.main ? -1 : BevyView.studioSlot();
    const put = (im: ImageData) => {
      if (canvas.width !== im.width || canvas.height !== im.height) return; // (from before it was resized)
      if (!g) g = canvas.getContext('2d');
      if (g) g.putImageData(im, 0, 0);
    };
    const r: GfxR = {
      domElement: canvas,
      setPixelRatio(p: number) { pr = p; },
      getPixelRatio() { return pr; },
      setSize(w: number, h: number, css = true) { canvas.width = Math.floor(w * pr); canvas.height = Math.floor(h * pr); if (css) { canvas.style.width = w + 'px'; canvas.style.height = h + 'px'; } },
      getDrawingBufferSize(v: THREE.Vector2) { return v.set(canvas.width, canvas.height); },
      render(scene: THREE.Object3D, cam: THREE.Camera) { if (slot >= 0) BevyView.studio(slot, scene as THREE.Scene, cam, canvas.width, canvas.height, put); },
      dispose() {},
    };
    const v: GfxView = {
      kind, r, canvas,
      draw: (scene, cam) => r.render(scene, cam),
      size: (w, h, css = true) => r.setSize(w, h, css),
      dispose: () => { Gfx.views.delete(v); },
    };
    Gfx.views.add(v);
    if (o.main) BevyView.start(canvas);
    return v;
  },
};

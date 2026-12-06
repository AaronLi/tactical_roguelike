'use strict';
import { R } from './render.js';
import { ReplayEnv } from './replayenv.js';
// The passes over the finished frame that aren't night vision's (js/nightvision.ts): the fisheye (a helmet camera's
// barrel, R.fisheye) and the menus' blur (R.focusBlur). js/render.ts render draws into their targets and calls them.
export const PostFx = {
  fishQuad: undefined as THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial> | undefined,
  fishScene: undefined as THREE.Scene | undefined,
  fishCam: undefined as THREE.OrthographicCamera | undefined,
  // the fisheye's pass (the death camera): the picture through a barrel distortion, onto the screen (made once: the first
  // time it's needed, or the shaders are compiled)
  fishSetup() {
    if (!this.fishQuad) {
      const mat = new THREE.ShaderMaterial({ depthTest: false, depthWrite: false,
        uniforms: { map: { value: null }, k: { value: 0 }, ax: { value: 1 } },
        vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
        // barrel: the edges squeezed in, the middle a little larger; the corners stay the corners
        fragmentShader: R.TONE + ' uniform sampler2D map; uniform float k; uniform float ax; varying vec2 vUv; void main() { vec2 p = (vUv - 0.5) * 2.0; p.x *= ax; float r2 = dot(p, p), R2 = ax * ax + 1.0; vec2 q = p * (1.0 + k * r2) / (1.0 + k * R2); q.x /= ax; vec4 c = texture2D(map, q * 0.5 + 0.5); gl_FragColor = linearToOutputTexel(vec4(bpTone(c.rgb), c.a)); }', toneMapped: false });
      this.fishQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat); this.fishQuad.frustumCulled = false;
      this.fishScene = new THREE.Scene(); this.fishScene.add(this.fishQuad);
      this.fishCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    }
    return this.fishQuad;
  },
  // ---- the menus' blur: the frame (half size) blurred across into a second target, then down onto the screen
  _blur: null as null | { a: THREE.WebGLRenderTarget; b: THREE.WebGLRenderTarget; mat: THREE.ShaderMaterial; scene: THREE.Scene; cam: THREE.OrthographicCamera },
  _blurTargets(w: number, h: number) {
    let B = this._blur;
    if (!B) {
      const mat = new THREE.ShaderMaterial({
        uniforms: { map: { value: null }, dir: { value: new THREE.Vector2() }, fin: { value: 0 } }, depthTest: false, depthWrite: false, toneMapped: false,
        vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
        // (13 taps, 1.5 texels apart: about the 8 px the page's blur was, on the screen)
        // (fin: the second pass, onto the screen: the tone curve and the screen's colour, as the fisheye's pass does)
        fragmentShader: R.TONE + ' uniform sampler2D map; uniform vec2 dir; uniform float fin; varying vec2 vUv; void main() { vec4 c = vec4(0.0); float t = 0.0; for (int i = -6; i <= 6; i++) { float w = exp(-float(i * i) / 18.0); c += texture2D(map, vUv + dir * float(i) * 1.5) * w; t += w; } c /= t; gl_FragColor = fin > 0.5 ? linearToOutputTexel(vec4(bpTone(c.rgb), 1.0)) : c; }',
      });
      const scene = new THREE.Scene(), quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat); quad.frustumCulled = false; scene.add(quad);
      const mk = () => new THREE.WebGLRenderTarget(w, h, { depthBuffer: true, stencilBuffer: true, type: THREE.HalfFloatType }); // (half float: the over-bright kept for the tone curve)
      B = this._blur = { a: mk(), b: mk(), mat, scene, cam: new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1) };
    }
    if (B.a.width !== w || B.a.height !== h) { B.a.setSize(w, h); B.b.setSize(w, h); }
    return [B.a, B.b];
  },
  // the blur's targets made at the size the frame will want (half the drawing buffer's) and its passes' shaders built (into a
  // target, and onto the screen), ahead of the first Tab (warmup, preload)
  _blurWarm() {
    const r = R.renderer, d = r.getDrawingBufferSize(new THREE.Vector2());
    this._blurTargets(Math.max(1, d.x >> 1), Math.max(1, d.y >> 1));
    const B = this._blur!;
    try { r.setRenderTarget(B.a); r.compile(B.scene, B.cam); r.setRenderTarget(null); r.compile(B.scene, B.cam); } catch (e) { console.warn('blur warm', e); }
    r.setRenderTarget(null);
  },
  _blurPasses() {
    const r = R.renderer, B = this._blur!, u = B.mat.uniforms;
    const k = R.focusBlur ? Math.max(0.05, R.focusAmt) : 1; // (focusing: the blur coming in by degrees, focusAmt 0 to 1)
    u.map.value = B.a.texture; u.dir.value.set(k / B.a.width, 0); u.fin.value = 0; r.setRenderTarget(B.b); r.render(B.scene, B.cam);
    u.map.value = B.b.texture; u.dir.value.set(0, k / B.b.height); u.fin.value = 1; r.setRenderTarget(null); r.render(B.scene, B.cam);
  },
  fk: 0, fishRT: undefined as THREE.WebGLRenderTarget | undefined, // (how far the fisheye's eased in; its target)
  // the fisheye's part of the start of a frame (the death camera, R.fisheye, easing in): the frame drawn into its target; whether it's on
  fishBegin(nv: boolean) {
    const r = R.renderer;
    this.fk = (this.fk || 0) + ((R.fisheye && ReplayEnv.Game && ReplayEnv.Game.phase === 'level' ? 1 : 0) - (this.fk || 0)) * 0.12;
    const fish = this.fk > 0.01 && !nv;
    if (fish) {
      const sz = r.getDrawingBufferSize(R._fsz || (R._fsz = new THREE.Vector2()));
      if (!this.fishRT || this.fishRT.width !== sz.x || this.fishRT.height !== sz.y) {
        if (this.fishRT) this.fishRT.dispose();
        this.fishRT = new THREE.WebGLRenderTarget(sz.x, sz.y, { samples: 4, stencilBuffer: true, type: THREE.HalfFloatType }); // (half float: the over-bright survives, to be rolled off below)
      }
      r.setRenderTarget(this.fishRT);
    }
    return fish;
  },
  // and its pass, once the level's drawn: the frame onto the screen through the barrel
  fishEnd() {
    const r = R.renderer;
    r.setRenderTarget(null);
    const u = this.fishSetup().material.uniforms;
    u.map.value = this.fishRT!.texture; u.k.value = 0.3 * this.fk!; u.ax.value = this.fishRT!.width / this.fishRT!.height;
    r.clear();
    r.render(this.fishScene!, this.fishCam!);
  },
  // the blur's part of the start of a frame (a full-screen menu up, or focusing): the frame drawn at half size into its target; whether it's on
  blurBegin(nv: boolean, fish: boolean, dbs: THREE.Vector2) {
    // (drawn and blurred here, at half the render resolution, rather than by the page: a backdrop-filter is done at the screen's own resolution, every frame)
    const blur = !nv && !fish && (!!R._forceBlur || R.focusBlur || (ReplayEnv.Game && (ReplayEnv.Game.invOpen || ReplayEnv.Game.shopOpen))) && dbs.x >= 16 && dbs.y >= 16;
    if (blur) R.renderer.setRenderTarget(this._blurTargets(Math.max(1, dbs.x >> 1), Math.max(1, dbs.y >> 1))[0]);
    return blur;
  },
};

// The game's frames drawn by Bevy (docs/bevy-render.md): three.js stays the game's picture of the world (its scene
// graph, geometry, materials as data), and Bevy's renderer, in WebAssembly (wasm/bevyrender), draws it. Each frame this walks
// the scenes the way three's renderer would (what's visible, in the camera's layers) and sends the module what changed:
//   meshes    a geometry (or a group of it, or a batched mesh's piece) unpacked to floats, sent again when an attribute's
//             version moves (the Dyn-marked ones, js/dynamic.ts)
//   textures  RGBA8 pixels, read off the image (a canvas, a bitmap, a data texture), sent again when its version moves
//   materials three's standard, physical, Lambert, Phong and basic materials as Bevy's standard material, sent when changed
//   items     one per thing drawn (a mesh, each group of a multi-material one, each instance): its mesh, material, matrix
//   lights    point, spot and directional each frame; ambient and hemisphere summed into the camera's ambient
//   cameras   the level's (layer 0) and the hands' (layer 1, drawn over it with its own depth)
// What it can't draw yet is skipped and counted (BevyView.skipped): three's ShaderMaterials (the game's own shaders), sprites,
// points, lines, skinned meshes, render targets used as textures.
import { MatKind } from './matkind.js';
import { Precompile } from './precompile.js';
// The ported shaders (wasm/bevyrender/src/sh.wesl): a program's number and how its numbers (p: 16 vec4s, p[0] the program) and
// textures (t: four) come from three's material; it returns the transparent sort's bias, if any. A material is given one by its
// maker: m.userData.bevy = the program's name.
let _v: THREE.Vector3, _ax: THREE.Vector3, _ay: THREE.Vector3, _az: THREE.Vector3; // (made the first time: THREE is there by then)
const SH_PROGS: Record<string, { prog: number; fill: (m: any, p: Float32Array, t: (THREE.Texture | null)[]) => number | void }> = {
  // js/furnmesh.ts outsideMaterial
  window: { prog: 1, fill(m, p, t) { const u = m.uniforms; p[4] = u.drop.value; t[0] = u.sky.value; t[1] = u.near.value; } },
  // js/viewmodel.ts reflex: the dot, and its sight's glass (three's stencil mask: userData.bevyMask, its shape) as a shape to pass
  // through; drawn after the gun (three's renderOrder 21)
  reticle: { prog: 2, fill(m, p) {
    const u = m.uniforms, mk = m.userData.bevyMask;
    p.set([u.pxPerTan.value, u.spanPx.value, u.dotMOA.value, u.ringMOA.value, u.ticks.value, u.holo.value, u.t.value, u.nvDim.value], 4);
    p.set([u.col.value.x, u.col.value.y, u.col.value.z, 0, u.core.value.x, u.core.value.y, u.core.value.z, 0], 12);
    if (mk && mk.mesh) {
      if (!_v) { _v = new THREE.Vector3(); _ax = new THREE.Vector3(); _ay = new THREE.Vector3(); _az = new THREE.Vector3(); }
      const w = mk.mesh.matrixWorld; w.extractBasis(_ax, _ay, _az); _v.setFromMatrixPosition(w);
      const sx = _ax.length(), sy = _ay.length();
      p.set([_v.x, _v.y, _v.z, mk.round ? 1 : 0], 20);
      _ax.normalize(); _ay.normalize(); _az.normalize();
      p.set([_ax.x, _ax.y, _ax.z, mk.w / 2 * sx, _ay.x, _ay.y, _ay.z, (mk.round ? mk.w : mk.h) / 2 * sy, _az.x, _az.y, _az.z, 0], 24);
    }
    return 1000;
  } },
  // js/render.ts tacLight: a weapon light's beam, cut by its light's shadow (Bevy's spot light at its apex: the cone's origin)
  // js/shipmodel.ts stars: the drive's smear of the stars, and the motes going by (lines; the sky's: userData.bevySky)
  streaks: { prog: 4, fill(m, p) { const u = m.uniforms; p.set([u.f.value.x, u.f.value.y, u.f.value.z, u.k.value, u.tm.value], 4); } },
  rush: { prog: 5, fill(m, p) { const u = m.uniforms; p.set([u.f.value.x, u.f.value.y, u.f.value.z, u.k.value], 4); p.set([u.tr.value.x, u.tr.value.y, u.tr.value.z, u.R.value, u.mk.value], 12); } },
  cone: { prog: 3, fill(m, p) { const a = m.userData.bevyApex; if (a) p.set([a.x, a.y, a.z], 4); } },
  // js/nightvision.ts thermalMaterial: a thermal sight's screen, its picture the module's scope camera's heat (SCOPE_TEX), its readout
  // js/highlights.ts mount: the hangar's televisions, their picture a view of its own's image (studioTex), the graphics over it
  tv: { prog: 11, fill(m, p, t) { const u = m.uniforms; p.set([u.live.value, u.time.value, u.screen ? u.screen.value : 1], 4); t[0] = u.sc.value; t[1] = u.ov.value; } },
  thermal: { prog: 10, fill(m, p, t) { const u = m.uniforms; p.set([u.live.value, u.zoom.value, u.pal.value, u.dim.value, u.pmil.value], 4); t[0] = SCOPE_TEX; t[1] = u.osd.value; } },
};
// (a material's slot showing the module's scope camera's picture: sent as -3)
const SCOPE_TEX = { isScope: true } as unknown as THREE.Texture;

export const BevyView = {
  webgpu: typeof location !== 'undefined' && /[?&]webgpu(&|$)/.test(location.search),
  host: null as any,
  ready: false,
  failed: '' as string,
  canvas: null as HTMLCanvasElement | null,
  frameNo: 0,
  post: [0, 1, 0, 0, 0] as number[], // (the passes over the frame: the fisheye's strength, the aspect, the blur's step across and down, the blur on the level's frame alone (a focused layer over it); js/render.ts drawBevy)
  // (the scope's camera: js/render.ts _renderPip; a thermal sight's: its picture heat, what's warm drawn in it)
  scope: null as null | { m: ArrayLike<number>; fov: number; near: number; far: number; k: number; thermal?: { heat: [THREE.Mesh, number][]; spots: number[][] } },
  nv: null as null | { u: number[]; ir: number[] | null; heat: [THREE.Mesh, number][] | null; spots: number[][] | null }, // (night vision: js/nightvision.ts bevy)
  _nvOff: new Float32Array(45),
  // the rooms' reflections (js/probes.ts, wasm/bevyrender/src/probe.rs): a face of a room's picture taken this frame (OP_PROBE: the atlas
  // tile, the face, where from) or none; the room's reflection now (its box's min, the strength, its max, the tile, where it was taken
  // from, the rough surfaces' share left out: the state image's row 2, grid); the level's root, whose meshes the probe camera sees
  probe: null as null | number[],
  env: null as null | number[],
  levelRoot: null as THREE.Object3D | null,
  _inLv: false,
  outline: false, // (the evidence outlines this frame: js/render.ts drawFrame, its hasGlow)
  skipped: {} as Record<string, number>,
  ms: { walk: 0, frame: 0, uploads: 0 },
  // ---- ids ----
  _ids: new WeakMap<object, number>(),
  _next: 1,
  id(o: object): number { let i = this._ids.get(o); if (!i) { i = this._next++; this._ids.set(o, i); } return i; },
  // ---- the frame's operations (wasm/bevyrender/src/lib.rs OP_*) ----
  ops: new Float32Array(1 << 16),
  n: 0,
  put(...v: number[]) { this.room(v.length); for (const x of v) this.ops[this.n++] = x; },
  putArr(a: ArrayLike<number>) { this.room(a.length); for (let i = 0; i < a.length; i++) this.ops[this.n++] = a[i]; },
  room(k: number) { if (this.n + k > this.ops.length) { const o = new Float32Array(Math.max(this.ops.length * 2, this.n + k)); o.set(this.ops.subarray(0, this.n)); this.ops = o; } },

  // Starts the module on the page's canvas (js/gfx.ts makes it for the main view). Until it's ready nothing's drawn.
  async start(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    try {
      const base = new URL('../../assets/wasm/bevyrender/', import.meta.url);
      const mod: any = await import(new URL('bevyrender.js', base).href);
      await mod.default({ module_or_path: new URL('bevyrender_bg.wasm', base) });
      this.host = new mod.Host(canvas, Math.max(1, canvas.width), Math.max(1, canvas.height), this.webgpu);
      { const n = +(new URLSearchParams(location.search).get('msaa') || 0); if (n) this.host.set_msaa(n); } // (?msaa=1|2|4: every camera's sample count, 4 unless asked)
      console.log('[bevy] module loaded' + (this.webgpu ? ' (WebGPU)' : ' (WebGL2)'));
    } catch (e) { this.failed = String(e); console.error('[bevy] failed to start', e); }
  },

  // ---- meshes ----
  _geo: new WeakMap<THREE.BufferGeometry, { ver: number; slots: Map<string, MeshSlot> }>(),
  _meshKey: 1,
  geoVer(g: THREE.BufferGeometry) {
    let v = g.index ? (g.index as any).version : 0;
    for (const k in g.attributes) v += (g.attributes[k] as any).version * 7 + 1;
    return v;
  },
  // the mesh for a geometry's slot (a group, its draw range, a batched piece: start/count over the index, or the vertices when
  // it has none), with colours and tangents as asked; uploaded when new or when the geometry's attributes moved on
  // (occ: a gun's own occlusion (js/gunao.ts aOcc, aOccD by U.lgAoK's layer) in the colours' alpha, as 1 - it: wasm/bevyrender/src/lightgrid.wesl)
  // (flat: three's flatShading, each face its own normal: its vertices sent apart, each with the face's)
  mesh(g: THREE.BufferGeometry, slot: string, start: number, count: number, col: boolean, tan: boolean, skin = false, occ = false, flat = false): MeshSlot | null {
    let gi = this._geo.get(g);
    if (!gi) {
      gi = { ver: -1, slots: new Map() };
      this._geo.set(g, gi);
      g.addEventListener('dispose', () => { for (const s of gi!.slots.values()) this.host && this.host.drop_mesh(s.key); this._geo.delete(g); });
    }
    if ((gi as any).vf !== this.frameNo) { (gi as any).vf = this.frameNo; (gi as any).vv = this.geoVer(g); } // (once a frame: every attribute's version summed)
    const ver = (gi as any).vv + (occ && g.attributes.aOccD ? this._aoKVer * 100003 : 0), k = slot + (col ? 'c' : '') + (tan ? 't' : '') + (skin ? 's' : '') + (occ ? 'o' : '') + (flat ? 'f' : '');
    let s = gi.slots.get(k);
    if (s && s.ver === ver && s.start === start && s.count === count) return s.ok ? s : null;
    if (!s) { s = { key: this._meshKey++, ver, start, count, ok: false, min: [0, 0, 0], max: [0, 0, 0], dyn: false }; gi.slots.set(k, s); }
    s.ver = ver; s.start = start; s.count = count;
    s.dyn = s.dyn || (gi.ver !== -1 && gi.ver !== ver); // (rewritten after it was first sent: its bounds go stale, so it isn't culled)
    gi.ver = ver;
    s.ok = this.upload(g, s, col, tan, skin, occ, flat);
    return s.ok ? s : null;
  },
  upload(g: THREE.BufferGeometry, s: MeshSlot, col: boolean, tan: boolean, skin = false, occ = false, flat = false): boolean {
    const t0 = performance.now();
    const P = g.attributes.position as THREE.BufferAttribute | undefined;
    if (!P || P.count === 0) return false;
    const N = g.attributes.normal as THREE.BufferAttribute | undefined, U = g.attributes.uv as THREE.BufferAttribute | undefined, U1 = g.attributes.uv1 as THREE.BufferAttribute | undefined;
    const C = col ? (g.attributes.color as THREE.BufferAttribute | undefined) : undefined;
    // which vertices, in what order: the index's range (its vertices gathered and renumbered), or the vertices' own range
    let verts: Uint32Array | null = null, idx: Uint32Array | null = null;
    const end = Math.min(s.start + s.count, g.index ? g.index.count : P.count);
    if (g.index) {
      const I = g.index, n = Math.max(0, end - s.start);
      if (n < 3) return false;
      if (s.start === 0 && n === I.count) { idx = new Uint32Array(n); for (let i = 0; i < n; i++) idx[i] = I.getX(i); }
      else {
        const map = new Map<number, number>(), vs: number[] = [];
        idx = new Uint32Array(n);
        for (let i = 0; i < n; i++) { const v = I.getX(s.start + i); let j = map.get(v); if (j === undefined) { j = vs.length; vs.push(v); map.set(v, j); } idx[i] = j; }
        verts = Uint32Array.from(vs);
      }
    } else {
      const n = Math.max(0, end - s.start);
      if (n < 3) return false;
      if (!(s.start === 0 && n === P.count)) { verts = new Uint32Array(n); for (let i = 0; i < n; i++) verts[i] = s.start + i; }
    }
    const nv = verts ? verts.length : P.count;
    const grab = (A: THREE.BufferAttribute, size: number, fill = 0): Float32Array => {
      const out = new Float32Array(nv * size), is = A.itemSize;
      const plain = !verts && A.array instanceof Float32Array && !(A as any).isInterleavedBufferAttribute && is === size && !A.normalized;
      if (plain) { out.set((A.array as Float32Array).subarray(0, nv * size)); return out; }
      for (let i = 0; i < nv; i++) {
        const v = verts ? verts[i] : i;
        for (let c = 0; c < size; c++) out[i * size + c] = c < is ? A.getComponent(v, c) : fill;
      }
      return out;
    };
    const pos = grab(P, 3);
    // (bounds of what's sent, in the geometry's own space)
    const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < pos.length; i += 3) for (let c = 0; c < 3; c++) { const x = pos[i + c]; if (x < mn[c]) mn[c] = x; if (x > mx[c]) mx[c] = x; }
    s.min = mn; s.max = mx;
    let nrm = N ? grab(N, 3) : undefined, uv = U ? grab(U, 2) : undefined, uv1 = U1 ? grab(U1, 2) : undefined, cl = C ? grab(C, 4, 1) : undefined;
    // (a ship's merged mesh (js/shipmodel.ts compact: aPbr roughness, metalness; aEmi glow), which has no uvs: packed into them for
    // the light grid's shader (wasm/bevyrender/src/lightgrid.wesl): uv1 (metal × 1024 + rough in 1023rds, each a step's middle; the
    // glow's blue), uv (its red, green))
    const AO = occ ? (g.attributes.aOcc as THREE.BufferAttribute | undefined) : undefined;
    if (AO) {
      const ao = grab(AO, 1), AD = g.attributes.aOccD as THREE.BufferAttribute | undefined, AI = g.attributes.aOccI as THREE.BufferAttribute | undefined;
      const ad = AD && AI ? grab(AD, 1) : null, ai = AD && AI ? grab(AI, 1) : null, K = this._aoK;
      if (!cl) cl = new Float32Array(nv * 4).fill(1);
      for (let i = 0; i < nv; i++) cl[i * 4 + 3] = 1 - Math.min(1, Math.max(0, ao[i] + (ad && ai ? ad[i] * (K ? K[Math.round(ai[i])] : 1) : 0)));
    }
    const AP = g.attributes.aPbr as THREE.BufferAttribute | undefined, AE = g.attributes.aEmi as THREE.BufferAttribute | undefined;
    if (AP && AE && !U && !U1) {
      const pb = grab(AP, 2), em = grab(AE, 3);
      uv = new Float32Array(nv * 2); uv1 = new Float32Array(nv * 2);
      for (let i = 0; i < nv; i++) {
        uv1[i * 2] = Math.round(Math.min(1, Math.max(0, pb[i * 2 + 1])) * 1023) * 1024 + Math.round(Math.min(1, Math.max(0, pb[i * 2])) * 1023) + 0.5;
        uv1[i * 2 + 1] = em[i * 3 + 2]; uv[i * 2] = em[i * 3]; uv[i * 2 + 1] = em[i * 3 + 1];
      }
    }
    const SI = skin ? (g.attributes.skinIndex as THREE.BufferAttribute | undefined) : undefined, SW = skin ? (g.attributes.skinWeight as THREE.BufferAttribute | undefined) : undefined;
    let ji = SI && SW ? grab(SI, 4) : undefined, jw = SI && SW ? grab(SW, 4) : undefined;
    if (flat) { // (each triangle's three vertices its own, the face's normal on each)
      const nt = Math.floor((idx ? idx.length : nv) / 3), at = (t: number, k: number) => (idx ? idx[t * 3 + k] : t * 3 + k);
      const apart = (a: Float32Array | undefined, n: number) => { if (!a) return a; const o = new Float32Array(nt * 3 * n); for (let t = 0; t < nt; t++) for (let k = 0; k < 3; k++) o.set(a.subarray(at(t, k) * n, at(t, k) * n + n), (t * 3 + k) * n); return o; };
      const p2 = apart(pos, 3)!, n2 = new Float32Array(nt * 9);
      for (let t = 0; t < nt; t++) {
        const o = t * 9, ax = p2[o + 3] - p2[o], ay = p2[o + 4] - p2[o + 1], az = p2[o + 5] - p2[o + 2], bx = p2[o + 6] - p2[o], by = p2[o + 7] - p2[o + 1], bz = p2[o + 8] - p2[o + 2];
        let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx; const l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l;
        for (let k = 0; k < 3; k++) { n2[o + k * 3] = nx; n2[o + k * 3 + 1] = ny; n2[o + k * 3 + 2] = nz; }
      }
      this.host.mesh(s.key, p2, n2, apart(uv, 2), apart(uv1, 2), apart(cl, 4), undefined, tan && !!uv, apart(ji, 4), apart(jw, 4));
      this.ms.uploads += performance.now() - t0;
      return true;
    }
    this.host.mesh(s.key, pos, nrm, uv, uv1, cl, idx || undefined, tan && !!uv && !!nrm, ji, jw);
    this.ms.uploads += performance.now() - t0;
    return true;
  },

  // ---- textures ----
  _tex: new WeakMap<THREE.Texture, { id: number; ver: number; ok: boolean }>(),
  _cv: null as OffscreenCanvas | null,
  tex(t: THREE.Texture | null | undefined): number {
    if (!t) return -1;
    let ti = this._tex.get(t);
    if (ti && ti.ver === t.version) return ti.ok ? ti.id : -1;
    if (!ti) { ti = { id: this.id(t), ver: -1, ok: false }; this._tex.set(t, ti); t.addEventListener('dispose', () => { this.host && this.host.drop_texture(ti!.id); this._tex.delete(t); }); }
    if (this._views.has(t)) { ti.ver = t.version; ti.ok = true; return ti.id; } // (a target a camera of the module's draws: view)
    const px = this.pixels(t);
    if (!px) { if ((t as any).isRenderTargetTexture || (t as any).isCompressedTexture || (t as any).isCubeTexture || (t as any).isData3DTexture) { ti.ver = t.version; ti.ok = false; this.skip('texture: ' + (t.constructor as any).name); } return -1; }
    ti.ver = t.version; ti.ok = true;
    const wrap = (w: number) => (w === THREE.ClampToEdgeWrapping ? 1 : w === THREE.MirroredRepeatWrapping ? 2 : 0);
    const near = (f: number) => (f === THREE.NearestFilter || f === THREE.NearestMipmapNearestFilter || f === THREE.NearestMipmapLinearFilter ? 0 : 1);
    const mips = t.generateMipmaps && t.minFilter !== THREE.NearestFilter && t.minFilter !== THREE.LinearFilter;
    this.host.texture(ti.id, px.w, px.h, px.data, t.colorSpace === THREE.SRGBColorSpace, wrap(t.wrapS), wrap(t.wrapT), near(t.magFilter), near(t.minFilter), mips);
    return ti.id;
  },
  pixels(t: THREE.Texture): { w: number; h: number; data: Uint8Array } | null {
    const t0 = performance.now(), img: any = t.image;
    if (!img || (t as any).isRenderTargetTexture || (t as any).isCompressedTexture || (t as any).isCubeTexture || (t as any).isData3DTexture || (t as any).isDataArrayTexture) return null;
    let out: { w: number; h: number; data: Uint8Array } | null = null;
    if ((t as any).isDataTexture) {
      const d = img.data, w = img.width, h = img.height;
      if (!d || !w || !h || t.type !== THREE.UnsignedByteType) return null;
      const comp = t.format === THREE.RGBAFormat ? 4 : t.format === THREE.RedFormat ? 1 : t.format === (THREE as any).RGFormat ? 2 : 0;
      if (!comp) return null;
      const data = new Uint8Array(w * h * 4);
      for (let y = 0; y < h; y++) {
        const sy = t.flipY ? h - 1 - y : y;
        for (let x = 0; x < w; x++) {
          const s = (sy * w + x) * comp, o = (y * w + x) * 4;
          if (comp === 4) { data[o] = d[s]; data[o + 1] = d[s + 1]; data[o + 2] = d[s + 2]; data[o + 3] = d[s + 3]; }
          else if (comp === 1) { data[o] = data[o + 1] = data[o + 2] = d[s]; data[o + 3] = 255; }
          else { data[o] = d[s]; data[o + 1] = d[s + 1]; data[o + 2] = 0; data[o + 3] = 255; }
        }
      }
      out = { w, h, data };
    } else {
      const w0 = img.naturalWidth || img.videoWidth || img.width, h0 = img.naturalHeight || img.videoHeight || img.height;
      if (!w0 || !h0 || (img instanceof HTMLImageElement && !img.complete)) return null;
      const k = Math.min(1, 2048 / Math.max(w0, h0)), w = Math.max(1, Math.round(w0 * k)), h = Math.max(1, Math.round(h0 * k));
      const cv = this._cv || (this._cv = new OffscreenCanvas(w, h));
      if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
      const cx = cv.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D;
      cx.setTransform(1, 0, 0, 1, 0, 0); cx.clearRect(0, 0, w, h);
      if (t.flipY) cx.setTransform(1, 0, 0, -1, 0, h);
      try { cx.drawImage(img, 0, 0, w, h); } catch (e) { return null; }
      const id = cx.getImageData(0, 0, w, h);
      out = { w, h, data: new Uint8Array(id.data.buffer) };
    }
    this.ms.uploads += performance.now() - t0;
    return out;
  },

  // ---- materials ----
  _mat: new WeakMap<THREE.Material, MatRec>(),
  // three's material as Bevy's standard one's numbers (wasm/bevyrender/src/lib.rs Host::material), or null: not drawable here
  // (tint: a BatchedMesh's piece's own colour, setColorAt: the material's colour times it, a material of its own for each colour)
  _camInv: null as THREE.Matrix4 | null, _pl: null as THREE.Plane | null,
  // (what the objects' onBeforeRender hooks are given for three's renderer (js/framesteps.ts perView): the drawing's size and viewport)
  _viewR: { w: 1, h: 1, getDrawingBufferSize(v: THREE.Vector2) { return v.set(this.w, this.h); }, getCurrentViewport(v: THREE.Vector4) { return v.set(0, 0, this.w, this.h); }, getPixelRatio() { return 1; } },
  _tints: new WeakMap<THREE.Material, Map<string, MatRec>>(),
  // the drawing a pass is (lit materials' last numbers, wasm/bevyrender/src/lightgrid.wesl LgM env): the reflection (0 the room's, the
  // level's own; 1 the studio's, a scene with an environment (js/render.ts _envMap: the hands', the gunsmith's, the icons'); 2 none),
  // the grid's light off (1: a view that isn't the frame's), the scene's environmentIntensity. Another drawing's a material of its own.
  _ctx: [0, 0, 1] as number[],
  _ctxKey: '',
  // (_pass: a material's numbers worked out once a pass (a scene walked, a drawing's context), not for every mesh that has it; _hook: an
  // object whose onBeforeRender ran just now (it may change its material for this camera): its materials worked out again)
  _pass: 1, _hook: false,
  _sp: new Float32Array(40), _smaps: new Int32Array(5),
  setCtx(env: number, gridOff: boolean, k: number) { this._pass++; this._ctx = [env, gridOff ? 1 : 0, k]; this._ctxKey = env === 0 && !gridOff ? '' : '|' + env + (gridOff ? 'g' : '') + (env === 1 ? k : ''); },
  // (alpha, slot: an instance's own fade, a smoke puff's (js/smokefx.ts: aAlpha), the opacity times it, in a material of the
  // instance's (slot: its index) rather than the colour's, its numbers changed as the instance's do)
  material(m: any, tint?: THREE.Color, alpha?: number, slot?: number): number {
    if (!m || m.visible === false || m.colorWrite === false) return -1;
    if (m.isShaderMaterial && m.userData && m.userData.bevy === 'pip') return this.pipMat(m);
    if (m.isShaderMaterial && m.userData && SH_PROGS[m.userData.bevy]) return this.shMat(m);
    if (m.isShaderMaterial || m.isRawShaderMaterial || m.isMeshDepthMaterial || m.isMeshDistanceMaterial || m.isShadowMaterial || m.isSpriteMaterial || m.isPointsMaterial || m.isLineBasicMaterial) {
      this.skip('material: ' + (m.type || 'shader') + (m.name ? ' ' + m.name : '') + (m.uniforms ? ' {' + Object.keys(m.uniforms).slice(0, 4).join(',') + '}' : '')); // (its uniforms: which shader it is)
      return -1;
    }
    const kind = MatKind.of(m), lit = (kind === 'lit' || kind === 'litNoEnv' || kind === 'pbrVertex' || kind === 'rockLit') && !m.isMeshBasicMaterial, ck = lit ? this._ctxKey : '';
    const own = !!tint || slot !== undefined || ck !== '';
    let mi = own ? undefined : this._mat.get(m);
    if (own) {
      let tm = this._tints.get(m);
      if (!tm) { tm = new Map(); this._tints.set(m, tm); const tm0 = tm; m.addEventListener('dispose', () => { for (const e of tm0.values()) this.host && this.host.drop_material(e.id); this._tints.delete(m); }); }
      const k = (slot !== undefined ? 'i' + slot : tint ? 't' + tint.getHex() : '') + ck;
      mi = tm.get(k);
      if (!mi) { mi = { id: this._next++, p: new Float32Array(40), maps: new Int32Array(5), sent: false, pass: 0, chg: -1 }; tm.set(k, mi); }
    } else if (!mi) { mi = { id: this.id(m), p: new Float32Array(40), maps: new Int32Array(5), sent: false, pass: 0, chg: -1 }; this._mat.set(m, mi); m.addEventListener('dispose', () => { this.host && this.host.drop_material(mi!.id); this._mat.delete(m); }); }
    if (mi.pass === this._pass && !this._hook) return mi.id;
    mi.pass = this._pass;
    const p = this._sp.fill(0), maps = this._smaps;
    const c = m.color || { r: 1, g: 1, b: 1 };
    p[0] = c.r * (tint ? tint.r : 1); p[1] = c.g * (tint ? tint.g : 1); p[2] = c.b * (tint ? tint.b : 1); p[3] = (m.transparent ? m.opacity : 1) * (alpha === undefined ? 1 : alpha);
    const e = m.emissive, ei = m.emissiveIntensity === undefined ? 1 : m.emissiveIntensity;
    if (e) { p[4] = e.r * ei; p[5] = e.g * ei; p[6] = e.b * ei; }
    if (m.isMeshStandardMaterial) { p[7] = m.roughness; p[8] = m.metalness; }
    else if (m.isMeshPhongMaterial) { p[7] = Math.sqrt(2 / ((m.shininess || 30) + 2)); p[8] = 0; }
    else { p[7] = 1; p[8] = 0; }
    p[9] = m.blending === THREE.AdditiveBlending ? 3 : m.transparent ? 1 : m.alphaTest > 0 ? 2 : 0;
    p[10] = m.alphaTest || 0.5;
    p[11] = m.side === THREE.DoubleSide ? 1 : m.side === THREE.BackSide ? 2 : 0;
    p[12] = m.isMeshBasicMaterial ? 1 : 0;
    p[13] = m.fog === false ? 0 : 1;
    p[14] = m.polygonOffset ? -((m.polygonOffsetFactor || 0) + (m.polygonOffsetUnits || 0)) : 0;
    p[15] = m.normalScale && m.normalScale.y < 0 ? 1 : 0;
    p[16] = m.aoMap && m.aoMap.channel === 1 ? 1 : 0;
    const um = m.map;
    if (um) { if (um.matrixAutoUpdate) um.updateMatrix(); const el = um.matrix.elements; p[17] = el[0]; p[18] = el[3]; p[19] = el[6]; p[20] = el[1]; p[21] = el[4]; p[22] = el[7]; }
    else { p[17] = 1; p[18] = 0; p[19] = 0; p[20] = 0; p[21] = 1; p[22] = 0; }
    if (um && this._views.has(um)) { p[20] = -p[20]; p[21] = -p[21]; p[22] = 1 - p[22]; } // (a view's image has its top row first, a target its bottom: v flipped)
    // (the light grid's kinds, js/matkind.ts: lit with the grid, and its flags (paint, grime: the material's defines; standard or not))
    const d = m.defines || {};
    // (and the kinds on top of lit, p[27]: a ship's merged meshes' own roughness, metalness and glow per vertex (pbrVertex: upload
    // packs them), an asteroid's hard light (rockLit))
    if (lit) { p[23] = 1; p[24] = 'LG_PAINT' in d ? 1 : 0; p[25] = 'LG_GRIME' in d ? 1 : 0; p[26] = m.isMeshStandardMaterial ? 1 : 0; p[27] = kind === 'pbrVertex' ? 1 : kind === 'rockLit' ? 2 : 0;
      // (and its defines that shape the surface, p[28..31]: small bumps a metre (LG_BUMP), how deep (LG_BUMP_D), a relief's turn of the
      // grid's light (LG_NDIFF), the roughness in the normal map's alpha (LG_RGH_NA): js/lightgrid.ts)
      if ('LG_BUMP' in d) { p[28] = +d.LG_BUMP; p[29] = +(d.LG_BUMP_D ?? 0); }
      if ('LG_NDIFF' in d) p[30] = +d.LG_NDIFF;
      if ('LG_RGH_NA' in d && m.normalMap) p[31] = 1;
      // (a clipping plane (the stock's by the eye, js/render.ts clearStockNearEye), in the view's frame as the pass's camera has it
      // (p[32..35]: its normal, its constant; kept where it's positive), rounded: the same plane each frame is the same material)
      const cp = m.clippingPlanes && m.clippingPlanes[0];
      if (cp && this._camInv) { const pl = (this._pl || (this._pl = new THREE.Plane())).copy(cp).applyMatrix4(this._camInv), q = (v: number) => Math.round(v * 1e4) / 1e4; p[32] = q(pl.normal.x); p[33] = q(pl.normal.y); p[34] = q(pl.normal.z); p[35] = q(pl.constant); }
      // (the drawing it's in, p[36..38]: _ctx; the studio's strength its envMapIntensity too)
      const cx = this._ctx; p[36] = cx[0]; p[37] = cx[1]; p[38] = cx[0] === 1 ? cx[2] * (m.envMapIntensity ?? 1) : 0; }
    maps[0] = this.tex(m.map); maps[1] = this.tex(m.emissiveMap); maps[2] = this.tex(m.roughnessMap || m.metalnessMap);
    maps[3] = this.tex(m.normalMap); maps[4] = this.tex(m.aoMap);
    let same = mi.sent;
    if (same) for (let i = 0; i < 40; i++) if (p[i] !== mi.p[i]) { same = false; break; }
    if (same) for (let i = 0; i < 5; i++) if (maps[i] !== mi.maps[i]) { same = false; break; }
    if (!same) { mi.p.set(p); mi.maps.set(maps); mi.sent = true; mi.chg = this.frameNo; this.host.material(mi.id, p, maps); }
    if (m.map && this._views.has(m.map)) this._viewMats.add(mi.id); else this._viewMats.delete(mi.id);
    return mi.id;
  },

  // a scope's lens (js/viewmodel.ts pipLens; wasm/bevyrender/src/sh.wesl's pip program): its uniforms as numbers, its reticle's and readout's
  // textures; its picture is the module's scope camera's
  _pipM: new WeakMap<object, { id: number; p: Float32Array; maps: Int32Array }>(),
  pipMat(m: any): number {
    let pi = this._pipM.get(m);
    if (!pi) { pi = { id: this.id(m), p: new Float32Array(16).fill(NaN), maps: new Int32Array([-2, -2]) }; this._pipM.set(m, pi); }
    const u = m.uniforms, e = u.eye.value, c = u.illum.value, q = u.poi.value;
    const p = Float32Array.of(u.live.value, u.ret.value, u.calc.value, u.pmil.value, e.x, e.y, 0, 0, c.r, c.g, c.b, 0, q.x, q.y, q.z, 0);
    const maps = Int32Array.of(this.tex(u.rmap.value), this.tex(u.dmap.value));
    let same = true;
    for (let i = 0; i < 16; i++) if (p[i] !== pi.p[i]) { same = false; break; }
    if (maps[0] !== pi.maps[0] || maps[1] !== pi.maps[1]) same = false;
    if (!same) { pi.p = p; pi.maps = maps; this.host.pip_material(pi.id, p, maps); }
    return pi.id;
  },

  // the game's own shaders, ported (wasm/bevyrender/src/sh.wesl): a material tagged userData.bevy with a program's name (SH_PROGS,
  // below) is sent as that program's numbers and textures, with three's blending, depth test and write, side
  _shM: new WeakMap<object, { id: number; p: Float32Array; maps: Int32Array; k: Float32Array }>(),
  shMat(m: any, lines = false): number {
    let si = this._shM.get(m);
    if (!si) { si = { id: this.id(m), p: new Float32Array(64).fill(NaN), maps: new Int32Array(4).fill(-2), k: new Float32Array(7).fill(NaN) }; this._shM.set(m, si); }
    const pr = SH_PROGS[m.userData.bevy], p = new Float32Array(64), t: (THREE.Texture | null)[] = [null, null, null, null];
    p[0] = pr.prog; const sky = !!m.userData.bevySky; p[1] = sky ? 1 : 0; // (the sky's: on the far plane, tested: fxMat's sky)
    const bias = pr.fill(m, p, t) || 0;
    const maps = Int32Array.from(t, (x) => x === SCOPE_TEX ? -3 : this.tex(x));
    const bl = !m.transparent && m.blending === THREE.NormalBlending ? 0 : m.blending === THREE.AdditiveBlending ? 3
      : m.blending === THREE.CustomBlending && m.blendSrc === THREE.OneFactor && m.blendDst === THREE.OneMinusSrcAlphaFactor ? 4 : 1;
    const k = Float32Array.of(bl, m.depthTest || sky ? 1 : 0, m.depthWrite ? 1 : 0, m.side === THREE.DoubleSide ? 1 : m.side === THREE.BackSide ? 2 : 0, m.vertexColors ? 1 : 0, bias, lines ? 1 : 0);
    let same = true;
    for (let i = 0; i < 64 && same; i++) if (p[i] !== si.p[i]) same = false;
    for (let i = 0; i < 7 && same; i++) if (k[i] !== si.k[i]) same = false;
    for (let i = 0; i < 4 && same; i++) if (maps[i] !== si.maps[i]) same = false;
    if (!same) { si.p = p; si.maps = maps; si.k = k; this.host.sh_material(si.id, p, maps, k); }
    return si.id;
  },

  // ---- views: the level from another camera into a target a screen shows (js/render.ts drawView): a camera of the module's into an
  // image registered as the target's texture (OP_VIEW, sent the frames it's asked for); the materials that show one, and so the
  // items drawn with them, on layer 5, which the level's camera sees and the views' don't (a screen in its own picture: the image
  // drawn into and read at once) ----
  _views: new WeakSet<THREE.Texture>(),
  _viewMats: new Set<number>(),
  _viewQ: [] as { cam: THREE.PerspectiveCamera; rt: THREE.WebGLRenderTarget }[],
  view(cam: THREE.PerspectiveCamera, rt: THREE.WebGLRenderTarget) {
    if (!this._views.has(rt.texture)) {
      this._views.add(rt.texture); const ti = this._tex.get(rt.texture); if (ti) ti.ver = -1;
      if (this.host) this.host.view_target(this.id(rt.texture), rt.width, rt.height); // (its image made now: before the materials that show it are sent)
    }
    this._viewQ.push({ cam, rt });
  },

  // ---- items: one per thing drawn ----
  _items: new Map<number, Item>(),
  _subs: new WeakMap<object, Map<string, number>>(),
  // an object's item for a slot (kept on the object: no lookups by id each frame), made (and its id) the first time, or again once
  // it's been dropped (submit: long gone)
  slotItem(o: any, sub: string): Item {
    let r = o.__bvi; if (!r) r = o.__bvi = {};
    let it: Item = r[sub];
    if (!it || it.dead) {
      const id = this.itemId(o, sub);
      it = r[sub] = { id, dead: false, mesh: -1, mat: -1, layer: -1, flags: -1, m: new Float32Array(16), vis: false, seen: 0, minx: NaN, skin: 0 };
      this._items.set(id, it);
    }
    return it;
  },
  itemId(o: object, sub: string): number {
    let m = this._subs.get(o); if (!m) { m = new Map(); this._subs.set(o, m); }
    let i = m.get(sub); if (i === undefined) { i = this._next++; m.set(sub, i); } return i;
  },
  draw1(o: any, sub: string, ms: MeshSlot, mat: number, layer: number, mw: ArrayLike<number>, skin = 0) {
    this.drawIt(this.slotItem(o, sub), o, ms, mat, layer, mw, skin);
  },
  drawIt(it: Item, o: any, ms: MeshSlot, mat: number, layer: number, mw: ArrayLike<number>, skin = 0) {
    const id = it.id;
    if (layer === 0 && this._viewMats.has(mat)) layer = 5;
    const flags = (o.castShadow ? 1 : 0) | (o.receiveShadow ? 2 : 0) | (ms.dyn || skin || o.frustumCulled === false ? 4 : 0) | (this._inLv && layer === 0 ? 8 : 0);
    if (it.mesh !== ms.key || it.mat !== mat || it.layer !== layer || it.flags !== flags || it.minx !== ms.min[0] || it.skin !== skin) {
      this.put(2, id, ms.key, mat, layer, flags, ms.min[0], ms.min[1], ms.min[2], ms.max[0], ms.max[1], ms.max[2], skin);
      it.mesh = ms.key; it.mat = mat; it.layer = layer; it.flags = flags; it.minx = ms.min[0]; it.skin = skin;
      it.m.fill(NaN);
    }
    let moved = false;
    for (let i = 0; i < 16; i++) if (it.m[i] !== mw[i]) { moved = true; break; }
    if (moved) { it.m.set(mw); this.put(3, id); this.putArr(it.m); }
    if (!it.vis) { this.put(4, id, 1); it.vis = true; }
    it.seen = this.frameNo;
  },

  // ---- the light grid (js/lightgrid.ts U): its textures when they're new or rewritten (a door opening), its numbers when they change ----
  _aoK: null as Float32Array | null, _aoKVer: 0, _aoKs: '',
  _grid: { tex: [null, null, null, null, null] as any[], ver: [-1, -1, -1, -1, -1], p: new Float32Array(36), caps: new Float32Array(49 * 2 * 4).fill(NaN) },
  grid(U: any, cam?: THREE.PerspectiveCamera) {
    const G = this._grid, slots = [U.lgLight.value, U.lgDir.value, U.lgPaint.value, U.lgAoAB.value, U.lgTop.value];
    slots.forEach((t: any, i: number) => {
      if (!t || (G.tex[i] === t && G.ver[i] === t.version)) return;
      G.tex[i] = t; G.ver[i] = t.version;
      const img = t.image, d = img && img.data;
      if (!d || !img.width || !img.height || t.format !== THREE.RGBAFormat) return;
      const fmt = t.type === THREE.HalfFloatType ? 1 : t.type === THREE.FloatType ? 2 : t.type === THREE.UnsignedByteType ? 0 : -1;
      if (fmt < 0) return;
      this.host.grid_texture(i, img.width, img.height, new Uint8Array(d.buffer, d.byteOffset, d.byteLength), fmt);
    });
    { const K = U.lgAoK.value as Float32Array, ks = K.join(','); this._aoK = K; if (ks !== this._aoKs) { this._aoKs = ks; this._aoKVer++; } } // (the moving parts' share of the occlusion: meshes with it sent again)
    const p = new Float32Array(36), v4 = (o: number, v: any) => { p[o] = v.x; p[o + 1] = v.y; p[o + 2] = v.z; p[o + 3] = v.w; };
    v4(0, U.lgGrid.value); v4(4, U.lgSize.value); v4(8, U.lgBand.value); v4(12, U.lgAo.value);
    p[16] = U.lgFloorH.value; p[17] = U.lgSpec.value; p[18] = U.lgGrime.value; p[19] = U.lgLevel.value;
    p[20] = U.lgLampAt.value.x; p[21] = U.lgLampAt.value.y;
    if (this.env) p.set(this.env, 24); else p[31] = -1;
    let same = true; for (let i = 0; i < 36; i++) if (p[i] !== G.p[i]) { same = false; break; }
    if (!same) { G.p = p; this.host.grid_params(p); }
    // the people's capsules (js/entshadows.ts: rows a (with the radius) and b, 48 across; column 48 how many, and the level's camera's
    // near plane, so the shader knows the level's drawing from the hands' (a hair nearer: lib.rs camera): three's lgLevel)
    const cp = new Float32Array(49 * 2 * 4), A = U.lgCapA.value as THREE.Vector4[], B = U.lgCapB.value as THREE.Vector4[], n = U.lgCapN.value | 0;
    for (let i = 0; i < n && i < 48; i++) { A[i].toArray(cp, i * 4); B[i].toArray(cp, (49 + i) * 4); }
    cp[48 * 4] = n; cp[(49 + 48) * 4] = cam ? cam.near : 0;
    let sc = true; for (let i = 0; i < cp.length; i++) if (cp[i] !== G.caps[i]) { sc = false; break; }
    if (!sc) { G.caps = cp; this.host.grid_caps(cp); }
  },

  skip(what: string) { this.skipped[what] = (this.skipped[what] || 0) + 1; },

  // ---- the frame ----
  _m: null as THREE.Matrix4 | null,
  _m2: null as THREE.Matrix4 | null,
  _lights: new Map<number, number>(),
  IR_ID: 16000000, // (the goggles' IR illuminator's light: an id the counter won't reach)
  // passes: the scenes to draw, each from its camera, in order (0: the level, 1: the hands over it, their depth their own)
  // (a pass with `into` adds what its camera sees in `mask`'s layers to that pass's drawing, no camera of its own nor lights: the focused
  // layer drawn with the hands, js/render.ts drawFrame; env, gridOff: the drawing it is (setCtx): by default the level's for the first,
  // the studio's (or none) by the scene's environment for the rest)
  draw(passes: { scene: THREE.Scene; cam: THREE.PerspectiveCamera; into?: number; mask?: THREE.Layers; env?: number; gridOff?: boolean }[], size: { x: number; y: number }) {
    if (!this.start1()) return;
    const t0 = performance.now();
    if (this.canvas && (this.canvas.width !== size.x || this.canvas.height !== size.y)) { this.canvas.width = size.x; this.canvas.height = size.y; }
    this.host.resize(size.x, size.y);
    const m = this._m!, r = this._viewR; r.w = size.x; r.h = size.y;
    this.put(10, this.post[0], this.post[1], this.post[2], this.post[3], this.post[4] || 0);
    // night vision: its numbers (OP_NV, wasm/bevyrender/src/nv.rs), its IR illuminator a spotlight on the level (three's lgNv: diffuse ×
    // w × the cone / (1 + r²), a three light of w·π; its cone's soft half to about 0.35 rad of 0.5)
    const NVU = this.nv;
    this.put(11); this.putArr(NVU ? NVU.u : this._nvOff);
    if (NVU && NVU.ir) {
      const [x, y, z, dx, dy, dz, w] = NVU.ir;
      this.put(6, this.IR_ID, 2, 0, 1, 1, 1, w * Math.PI, x, y, z, dx, dy, dz, 18, 2, 0.5, 0.3, 0);
      this._lights.set(this.IR_ID, this.frameNo);
    }
    passes.forEach((ps, pi) => {
      const { scene, cam } = ps, layer = ps.into ?? pi, extra = ps.into !== undefined;
      this.setCtx(ps.env ?? (pi === 0 || extra ? 0 : scene.environment ? 1 : 2), !!ps.gridOff, (scene as any).environmentIntensity ?? 1);
      const amb = this.walk(scene, cam, layer, ps.mask || cam.layers, pi === 0 && !extra, !extra);
      if (extra) return;
      // the camera: its matrix, its lens, the background, the fog, the ambient light (three's irradiance / π: Bevy's ambient is
      // multiplied by the albedo as it is, three's goes through Lambert's 1/π), the view's offset (three's setViewOffset)
      const bg: any = scene.background, fog: any = scene.fog, v: any = cam.view;
      const fov = 2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(cam.fov) / 2) / (cam.zoom || 1)) * 180 / Math.PI;
      this.put(1, layer); this.putArr(cam.matrixWorld.elements);
      this.put(fov, cam.aspect, cam.near, cam.far);
      if (bg && bg.isColor) this.put(bg.r, bg.g, bg.b); else this.put(-1, 0, 0);
      if (fog && fog.isFog) this.put(1, fog.color.r, fog.color.g, fog.color.b, fog.near, fog.far);
      else if (fog && fog.isFogExp2) this.put(2, fog.color.r, fog.color.g, fog.color.b, fog.density, 0);
      else this.put(0, 0, 0, 0, 0, 0);
      this.put(amb[0] / Math.PI, amb[1] / Math.PI, amb[2] / Math.PI, 0);
      if (v && v.enabled) this.put(Math.round(v.fullWidth), Math.round(v.fullHeight), v.offsetX, v.offsetY, Math.round(v.width), Math.round(v.height)); else this.put(0, 0, 0, 0, 0, 0);
    });
    this.setCtx(0, false, 1);
    if (NVU && NVU.heat) this.drawHeat(NVU.heat, NVU.spots || [], m);
    else if (this.scope && this.scope.thermal) this.drawHeat(this.scope.thermal.heat, this.scope.thermal.spots, m);
    this.drawOutline(passes[0].scene, m, this._m2!);
    // the views asked for this frame (OP_VIEW: the target's texture's id, its size, the camera)
    for (const { cam, rt } of this._viewQ) {
      const t = rt.texture, ti = this.tex(t);
      if (ti < 0) continue;
      this.put(13, ti, rt.width, rt.height); this.putArr(cam.matrixWorld.elements); this.put(cam.fov, cam.aspect, cam.near, cam.far);
    }
    this._viewQ.length = 0;
    // a face of a room's reflection (OP_PROBE)
    const PR = this.probe;
    this.put(15, PR ? PR[0] : -1, PR ? PR[1] : 0, PR ? PR[2] : 0, PR ? PR[3] : 0, PR ? PR[4] : 0);
    // the scope's camera (OP_SCOPE): after the level's, whose fog and ambient it takes
    const SC = this.scope;
    this.put(12, SC ? 1 : 0); if (SC) this.putArr(SC.m); else for (let i = 0; i < 16; i++) this.put(0);
    this.put(SC ? SC.fov : 0, SC ? SC.near : 0, SC ? SC.far : 0, SC ? SC.k : 1, SC && SC.thermal ? 1 : 0);
    this.submit(true, t0);
  },
  // (started: the module there and ready, the matrices made)
  start1(): boolean {
    if (!this.host) return false;
    if (!this.ready) {
      this.ready = this.host.poll(); if (!this.ready) return false; console.log('[bevy] renderer ready');
      // (its context made, with wgpu's attributes: the shader programs compiled on it in the background, js/precompile.ts)
      if (!this.webgpu && this.canvas instanceof HTMLCanvasElement) Precompile.start(this.canvas.getContext('webgl2'));
    }
    // (nothing drawn while they compile: a frame now would ask for one of them and stop the page until it's done, the background's
    // compile of it no help; as if the renderer were still loading)
    if (Precompile.waiting()) return false;
    if (!this._m) { this._m = new THREE.Matrix4(); this._m2 = new THREE.Matrix4(); }
    return true;
  },
  // a scene's things and lights, as its camera sees them (lays), on a layer; returns the ambient (summed). (level: the level's own
  // marked, js/probes.ts face; lights: its lights sent)
  walk(scene: THREE.Scene, cam: THREE.Camera, layer: number, lays: THREE.Layers, level: boolean, lights: boolean): number[] {
    const m = this._m!, m2 = this._m2!, r = this._viewR;
    if (cam.parent === null && cam.matrixWorldAutoUpdate !== false) cam.updateMatrixWorld();
    this._camInv = cam.matrixWorldInverse;
    if (scene.matrixWorldAutoUpdate !== false) scene.updateMatrixWorld();
    if (cam.parent === null && cam.matrixWorldAutoUpdate !== false) cam.updateMatrixWorld();
    this._pass++;
    const amb = [0, 0, 0];
    const visit = (o: any) => {
      if (!o.visible) return;
      const lv0 = this._inLv;
      if (level && o.parent === scene && (o === this.levelRoot || o.userData.inLevel)) this._inLv = true; // (the level's own: js/probes.ts face)
      if (o.layers.test(lays)) {
        if (o.isLight) { if (lights) this.light(o, layer, amb); }
        else if (o.isMesh) this.drawMesh(o, scene, cam, layer, m, m2, r);
        else if (o.isSprite || o.isPoints || o.isLine) this.drawFx(o, scene, cam, layer, r);
      }
      const ch = o.children;
      for (let i = 0; i < ch.length; i++) visit(ch[i]);
      this._inLv = lv0;
    };
    this._inLv = false;
    visit(scene);
    return amb;
  },
  // the frame's operations to the module, the frame drawn. (sweep: what wasn't drawn this frame hidden, what's long gone dropped: not
  // on a frame drawn only for the views of their own (flush), which walk nothing else.) Then the views' pictures that came back.
  submit(sweep: boolean, t0 = performance.now()) {
    if (sweep) {
      for (const [id, it] of this._items) {
        if (it.seen === this.frameNo) continue;
        if (it.vis) { this.put(4, id, 0); it.vis = false; }
        if (this.frameNo - it.seen > 600) { this.put(5, id); this._items.delete(id); it.dead = true; }
      }
      for (const [id, f] of this._lights) if (f !== this.frameNo) { this.put(7, id); this._lights.delete(id); }
      for (const [id, j] of this._joints) if (this.frameNo - j.seen > 600) { this.put(9, id); this._joints.delete(id); }
    }
    const t1 = performance.now();
    this.host.frame(this.ops.subarray(0, this.n));
    const t2 = performance.now();
    this.n = 0;
    this.frameNo++; // (after: what's walked before the next frame (a view of its own's draw) is that frame's)
    this.ms.walk = t1 - t0; this.ms.frame = t2 - t1;
    for (const [slot, w] of this._studioW) {
      const px: Uint8Array = this.host.studio_pixels(slot);
      if (px.length !== w.w * w.h * 4) continue; // (none yet, or a picture of the slot's last size: this one's still to come)
      if (w.once) this._studioW.delete(slot);
      w.done(new ImageData(new Uint8ClampedArray(px.buffer as ArrayBuffer, px.byteOffset, px.length), w.w, w.h));
    }
  },

  // ---- views of their own (js/gfx.ts: the gunsmith's, the icons', the menu's figure): each a slot, its camera on layer 20 + it into an
  // image of the canvas's size, read back to the page a frame or so later (OP_STUDIO, wasm/bevyrender/src/lib.rs studio). A view's
  // scene's walked when it's drawn, into the next frame's operations; that frame's the game's own, or, when the game's drawing none
  // (between levels, under a veil), one drawn for them alone (flush) ----
  _studioN: 0,
  _studioW: new Map<number, { w: number; h: number; once: boolean; done: (im: ImageData) => void }>(),
  _flushT: 0,
  studioSlot(): number { return this._studioN++; },
  studio(slot: number, scene: THREE.Scene, cam: THREE.Camera, w: number, h: number, done: (im: ImageData) => void, once = false) {
    if (!this.start1()) return false;
    this.studioOp(0, slot, scene, cam, w, h);
    this._studioW.set(slot, { w, h, once, done });
    this.flushSoon();
    return true;
  },
  // a scene into a render target a material shows (the hangar's televisions: js/highlights.ts draw), as three's target has it (light,
  // untoned); the target's texture stands for the view's image
  studioTex(slot: number, scene: THREE.Scene, cam: THREE.Camera, rt: THREE.WebGLRenderTarget) {
    if (!this.start1()) return false;
    const t = rt.texture;
    if (!this._views.has(t)) { this._views.add(t); const ti = this._tex.get(t); if (ti) ti.ver = -1; }
    this.host.studio_make(slot, 1, this.id(t), rt.width, rt.height);
    this.studioOp(1, slot, scene, cam, rt.width, rt.height);
    return true;
  },
  // the level from a camera, read back for a canvas (a ship's optical camera: js/space.ts camDraw), toned as the frame is
  studioLevel(slot: number, cam: THREE.PerspectiveCamera, w: number, h: number, done: (im: ImageData) => void) {
    if (!this.start1()) return false;
    this.studioOp(2, slot, null, cam, w, h);
    this._studioW.set(slot, { w, h, once: false, done });
    this.flushSoon();
    return true;
  },
  // (the scene walked (none: the level's, as the frame has it), the camera's operation)
  studioOp(kind: number, slot: number, scene: THREE.Scene | null, cam: THREE.Camera, w: number, h: number) {
    const c: any = cam, ortho = !!c.isOrthographicCamera;
    let amb = [0, 0, 0];
    if (scene) {
      this.setCtx(scene.environment ? 1 : 2, true, (scene as any).environmentIntensity ?? 1);
      amb = this.walk(scene, cam, 20 + slot, cam.layers, false, true);
      this.setCtx(0, false, 1);
    } else if (cam.parent === null) cam.updateMatrixWorld();
    const bg: any = scene && scene.background, fog: any = scene && scene.fog, v: any = c.view;
    this.put(16, slot, w, h, ortho ? 1 : 0); this.putArr(cam.matrixWorld.elements);
    if (ortho) this.put((c.right - c.left) / 2 / (c.zoom || 1), (c.top - c.bottom) / 2 / (c.zoom || 1), c.near, c.far);
    else this.put(2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(c.fov) / 2) / (c.zoom || 1)) * 180 / Math.PI, c.aspect, c.near, c.far);
    if (bg && bg.isColor) this.put(bg.r, bg.g, bg.b); else this.put(-1, 0, 0);
    this.put(amb[0] / Math.PI, amb[1] / Math.PI, amb[2] / Math.PI, kind);
    if (v && v.enabled) this.put(Math.round(v.fullWidth), Math.round(v.fullHeight), v.offsetX, v.offsetY, Math.round(v.width), Math.round(v.height)); else this.put(0, 0, 0, 0, 0, 0);
    if (fog && fog.isFog) this.put(1, fog.color.r, fog.color.g, fog.color.b, fog.near, fog.far);
    else if (fog && fog.isFogExp2) this.put(2, fog.color.r, fog.color.g, fog.color.b, fog.density, 0);
    else this.put(0, 0, 0, 0, 0, 0);
  },
  // (the game's next frame takes it; if none comes soon, a frame for the views alone, and again till the pictures are back)
  flushSoon() {
    const f0 = this.frameNo;
    if (!this._flushT) this._flushT = window.setTimeout(() => this.flushCheck(f0), 60);
  },
  flushCheck(f0: number) {
    this._flushT = 0;
    if (this.frameNo === f0 && (this.n > 0 || this._studioW.size)) this.submit(false);
    if (this._studioW.size && [...this._studioW.values()].some((w) => w.once)) { const f1 = this.frameNo; this._flushT = window.setTimeout(() => this.flushCheck(f1), 60); }
  },

  // a flag's cloth (js/wind.ts: three moves it in the vertex shader, the 'flag' kind): moved here, a copy of its geometry for each flag,
  // its vertices put where that shader puts them (the cloth turned out from the pole by uStand, the waves down it; its normals as
  // they were, as three's)
  _flags: new WeakMap<object, THREE.BufferGeometry>(),
  flagGeo(o: any, g: THREE.BufferGeometry): THREE.BufferGeometry {
    const u = o.material.userData.windUni;
    let fg = this._flags.get(o);
    if (!fg) { fg = g.clone(); this._flags.set(o, fg); const f0 = fg; o.addEventListener('removed', () => { f0.dispose(); this._flags.delete(o); }); }
    const P0 = g.attributes.position as THREE.BufferAttribute, P = fg.attributes.position as THREE.BufferAttribute, e = o.matrixWorld.elements;
    const st = u.uStand.value, ph = u.uPh.value, amp = u.uAmp.value, W = u.uW.value, fph = e[12] * 0.37 + e[14] * 0.23, sa = Math.sin(st), ca = Math.cos(st);
    for (let i = 0; i < P0.count; i++) {
      const fu = P0.getX(i), y = P0.getY(i), fk = fu / W;
      const wave = Math.sin(fu * 3.4 - ph + fph) * amp * (0.25 + fk) + Math.sin(fu * 7.1 - ph * 1.7 + fph * 2.0) * amp * 0.3 * fk;
      P.setXYZ(i, fu * sa, y - fu * ca + Math.sin(fu * 2.3 - ph * 0.8 + fph) * amp * 0.4 * fk * sa, wave);
    }
    P.needsUpdate = true;
    return fg;
  },
  drawMesh(o: any, scene: THREE.Scene, cam: THREE.Camera, layer: number, m: THREE.Matrix4, m2: THREE.Matrix4, r: any) {
    const hook = o.onBeforeRender !== THREE.Object3D.prototype.onBeforeRender;
    if (hook) o.onBeforeRender(r, scene, cam, o.geometry, o.material, null);
    if (!o.visible) return;
    if (!Array.isArray(o.material) && o.material && o.material.wireframe) { this.drawWire(o, scene, cam, layer, r); return; }
    this._hook = hook;
    try { this.drawMesh2(o, layer, m, m2); } finally { this._hook = false; }
  },
  // A wireframe (three's wireframe: true: the hitboxes and the armour's hit shapes, F9): its triangles' edges as lines (the module has
  // no wireframe of its own on WebGL2), in the material's colour, through the lines' program. A skinned one's vertices are posed here
  // (three's applyBoneTransform), in the world, each frame it's drawn: only the debug view has any.
  _wire: new WeakMap<THREE.BufferGeometry, Uint32Array>(),
  drawWire(o: any, scene: THREE.Scene, cam: THREE.Camera, layer: number, r: any) {
    const g: THREE.BufferGeometry = o.geometry, P = g.attributes.position as THREE.BufferAttribute;
    if (!P) return;
    let ed = this._wire.get(g);
    if (!ed) { // (each edge once: from the index's triangles, or the vertices' own in threes)
      const seen = new Set<number>(), out: number[] = [], I = g.index, n = I ? I.count : P.count, nv = P.count;
      const at = (i: number) => (I ? I.getX(i) : i);
      for (let t = 0; t + 2 < n; t += 3) for (let k = 0; k < 3; k++) {
        const a = at(t + k), b = at(t + (k + 1) % 3), lo = Math.min(a, b), hi = Math.max(a, b), key = lo * nv + hi;
        if (!seen.has(key)) { seen.add(key); out.push(lo, hi); }
      }
      ed = Uint32Array.from(out); this._wire.set(g, ed);
    }
    let w = o.__bvw as THREE.LineSegments | undefined;
    const mat = o.material;
    if (!w) {
      const lg = new THREE.BufferGeometry(); lg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(ed.length * 3), 3));
      w = o.__bvw = new THREE.LineSegments(lg, new THREE.LineBasicMaterial());
      w.matrixAutoUpdate = false;
      o.addEventListener('removed', () => { w!.geometry.dispose(); delete o.__bvw; });
    }
    const lm = w.material as THREE.LineBasicMaterial;
    lm.color.copy(mat.color); lm.opacity = mat.opacity; lm.transparent = mat.transparent; lm.depthTest = mat.depthTest; lm.depthWrite = mat.depthWrite; lm.fog = mat.fog;
    const A = w.geometry.attributes.position as THREE.BufferAttribute, a = A.array as Float32Array, v = this._wv || (this._wv = new THREE.Vector3());
    const skin = !!o.isSkinnedMesh && !!o.skeleton;
    let changed = false;
    for (let i = 0; i < ed.length; i++) {
      v.fromBufferAttribute(P, ed[i]);
      if (skin) { o.applyBoneTransform(ed[i], v); v.applyMatrix4(o.matrixWorld); }
      if (a[i * 3] !== v.x || a[i * 3 + 1] !== v.y || a[i * 3 + 2] !== v.z) { a[i * 3] = v.x; a[i * 3 + 1] = v.y; a[i * 3 + 2] = v.z; changed = true; }
    }
    if (changed) A.needsUpdate = true;
    w.matrixWorld.copy(skin ? this._ident || (this._ident = new THREE.Matrix4()) : o.matrixWorld);
    w.renderOrder = o.renderOrder;
    this.drawFx(w, scene, cam, layer, r);
  },
  _wv: null as THREE.Vector3 | null, _ident: null as THREE.Matrix4 | null,
  drawMesh2(o: any, layer: number, m: THREE.Matrix4, m2: THREE.Matrix4) {
    let g: THREE.BufferGeometry = o.geometry;
    if (!g || !g.attributes || !g.attributes.position) return;
    if (!Array.isArray(o.material) && o.material.userData && o.material.userData.windUni) g = this.flagGeo(o, g);
    const skin = o.isSkinnedMesh ? this.skinOf(o) : 0;
    if (o.isSkinnedMesh && !skin) { this.skip('SkinnedMesh without a skeleton'); return; }
    if (o.isBatchedMesh) { this.drawBatched(o, layer, m, m2); return; }
    const mats = Array.isArray(o.material) ? o.material : null;
    const draws: { slot: string; start: number; count: number; mat: any }[] = [];
    const total = g.index ? g.index.count : g.attributes.position.count;
    const dr = g.drawRange, dStart = dr.start, dEnd = Math.min(total, dr.start + (isFinite(dr.count) ? dr.count : total));
    if (mats) {
      g.groups.forEach((gr, gi) => {
        const s = Math.max(dStart, gr.start), e = Math.min(dEnd, gr.start + gr.count);
        if (e > s) draws.push({ slot: 'g' + gi, start: s, count: e - s, mat: mats[gr.materialIndex || 0] });
      });
    } else draws.push({ slot: 'd', start: dStart, count: dEnd - dStart, mat: o.material });
    for (const d of draws) {
      const mat = this.material(d.mat);
      if (mat < 0) continue;
      const occ = !!g.attributes.aOcc && !d.mat.transparent && !!d.mat.isMeshStandardMaterial; // (a gun's own occlusion: an opaque lit material's, in the colours' alpha)
      const ms = this.mesh(g, d.slot, d.start, d.count, !!d.mat.vertexColors && !!g.attributes.color, !!d.mat.normalMap, !!skin, occ, !!d.mat.flatShading);
      if (!ms) continue;
      if (o.isInstancedMesh) {
        const n = o.count, puff = MatKind.of(d.mat) === 'smokePuff', ic = o.instanceColor, ia = g.attributes.aAlpha;
        const tc = ic ? (this._tc || (this._tc = new THREE.Color())) : undefined;
        const its: Item[] = (o.__bvn || (o.__bvn = {}))[d.slot] || (o.__bvn[d.slot] = []);
        // (nothing about it changed since the last frame: its instances' matrices, colours and count, its material, its mesh, where it
        // is, which drawing: its items only marked seen. A smoke puff's fade changes as it goes: never.)
        const st = puff ? null : this.instSame(o, d.mat, d.slot, n, mat, ms, layer, ic);
        // (and when it's held still since the last frame, its instances merged, a piece of the level at a time: drawn as a few meshes)
        if (st && n >= BAKE_MIN && this.bake(o, d, g, n, ms, layer, ic)) continue;
        if (!st) this.unbake(o, d.slot);
        if (st) { for (let i = 0; i < n; i++) { const it = its[i]; it.seen = this.frameNo; if (!it.vis) { this.put(4, it.id, 1); it.vis = true; } } continue; }
        for (let i = 0; i < n; i++) {
          o.getMatrixAt(i, m2);
          m.multiplyMatrices(o.matrixWorld, m2);
          // (a smoke puff: its colour (setColorAt: lit by the level) and its fade (aAlpha) in a material of its own: js/smokefx.ts)
          // (any other's own colour (setColorAt): a material of its own a colour, as a batched mesh's)
          const mi = puff ? this.material(d.mat, tc ? tc.fromArray(ic.array, i * 3) : undefined, ia ? ia.getX(i) : 1, i) : tc ? this.material(d.mat, tc.fromArray(ic.array, i * 3)) : mat;
          if (mi < 0) continue;
          let it = its[i]; if (!it || it.dead) it = its[i] = this.slotItem(o, d.slot + '#' + i);
          this.drawIt(it, o, ms, mi, layer, m.elements);
        }
      } else this.draw1(o, d.slot, ms, mat, layer, o.matrixWorld.elements, skin);
    }
  },
  // (an instanced mesh's draw as it was last frame: its world matrix, its instances' matrices' and colours' versions, how many, the
  // material (and that it wasn't changed this frame), the mesh, the layer and flags, whether it's the level's. Remembered for the next.)
  instSame(o: any, dm: any, slot: string, n: number, mat: number, ms: MeshSlot, layer: number, ic: any): boolean {
    const R = (o.__bvs || (o.__bvs = {})), e = o.matrixWorld.elements, iv = o.instanceMatrix.version, cv = ic ? ic.version : -1;
    const fl = (o.castShadow ? 1 : 0) | (o.receiveShadow ? 2 : 0) | (ms.dyn || o.frustumCulled === false ? 4 : 0) | (this._inLv ? 8 : 0);
    const mr = this._matRec(dm, mat), chg = !mr || mr.chg === this.frameNo; // (a tinted one's: its own colours' materials are the base's times each colour, so changed when it is)
    let r = R[slot], same = !!r && !chg && r.n === n && r.iv === iv && r.cv === cv && r.mat === mat && r.key === ms.key && r.layer === layer && r.fl === fl && r.f === this.frameNo - 1;
    if (same) for (let i = 0; i < 16; i++) if (r.mw[i] !== e[i]) { same = false; break; }
    if (!r) r = R[slot] = { n: 0, iv: -1, cv: -1, mat: -1, key: -1, layer: -1, fl: -1, f: -1, mw: new Float64Array(16) };
    r.n = n; r.iv = iv; r.cv = cv; r.mat = mat; r.key = ms.key; r.layer = layer; r.fl = fl; r.f = this.frameNo; r.mw.set(e);
    // (merged: its instances have no items of their own)
    if (same && !(o.__bvk && o.__bvk[slot])) { const its = o.__bvn && o.__bvn[slot]; if (!its || its.length < n) return false; for (let i = 0; i < n; i++) if (!its[i] || its[i].dead) return false; }
    return same;
  },
  // An instanced mesh that's holding still, merged: its instances' copies of its geometry (the piece this draw takes: a group, the draw
  // range) placed in the world and gathered by where they stand (BAKE_CELL squares: each its own bounds, culled as the pieces were)
  // and by their colour (setColorAt: a material each, as the instances' own were), into a mesh each. One item each where there were
  // thousands: the module's work each frame (its change checks, culling, batching) goes by items. Let go as soon as it moves
  // (unbake: the merged geometries dropped; the instances drawn one by one again, then merged again once it's still).
  bake(o: any, d: { slot: string; start: number; count: number; mat: any }, g: THREE.BufferGeometry, n: number, ms: MeshSlot, layer: number, ic: any): boolean {
    const K = (o.__bvk || (o.__bvk = {}));
    let b = K[d.slot];
    if (!b) {
      for (const k in g.attributes) if (!BAKE_ATTRS.has(k)) return false; // (only what's placed simply: no skins, no occlusion, no packed numbers)
      if ((g as any).morphAttributes && Object.keys((g as any).morphAttributes).length) return false;
      b = K[d.slot] = this.bakeBuild(o, d, g, n, ic);
      // (the instances' own items dropped now, not hidden: the module would go on looking at every one of them each frame)
      const its: Item[] | undefined = o.__bvn && o.__bvn[d.slot];
      if (its) { for (const it of its) if (it && !it.dead) { this.put(5, it.id); this._items.delete(it.id); it.dead = true; } its.length = 0; }
    }
    const tc = this._tc || (this._tc = new THREE.Color());
    for (const c of b.chunks) {
      const mi = c.col < 0 ? this.material(d.mat) : this.material(d.mat, tc.setHex(c.col));
      if (mi < 0) continue;
      if (!c.ms) c.ms = this.mesh(c.g, 'd', 0, c.g.index ? c.g.index.count : c.g.attributes.position.count, !!d.mat.vertexColors && !!c.g.attributes.color, !!d.mat.normalMap, false, false, !!d.mat.flatShading); // (made once: a merged geometry never changes)
      if (!c.ms) continue;
      if (!c.it || c.it.dead) c.it = this.slotItem(o, 'k' + d.slot + '|' + c.key);
      this.drawIt(c.it, o, c.ms, mi, layer, BAKE_I);
    }
    return true;
  },
  unbake(o: any, slot: string) {
    const b = o.__bvk && o.__bvk[slot];
    if (!b) return;
    for (const c of b.chunks) c.g.dispose(); // (its meshes dropped: js/bevyview.ts mesh's dispose listener; its items hidden by the sweep)
    delete o.__bvk[slot];
  },
  bakeBuild(o: any, d: { start: number; count: number }, g: THREE.BufferGeometry, n: number, ic: any) {
    const T = THREE, m = new T.Matrix4(), m2 = new T.Matrix4(), nm = new T.Matrix3(), v = new T.Vector3(), tc = new T.Color();
    // the draw's vertices (its index's range, renumbered) and triangles
    const I = g.index, P = g.attributes.position as THREE.BufferAttribute;
    const end = Math.min(d.start + d.count, I ? I.count : P.count), map = new Map<number, number>(), vs: number[] = [], tri: number[] = [];
    for (let i = d.start; i < end; i++) { const x = I ? I.getX(i) : i; let j = map.get(x); if (j === undefined) { j = vs.length; vs.push(x); map.set(x, j); } tri.push(j); }
    const nv = vs.length, nt = tri.length;
    const cells = new Map<string, number[]>();
    for (let i = 0; i < n; i++) {
      o.getMatrixAt(i, m2); m.multiplyMatrices(o.matrixWorld, m2);
      const e = m.elements, key = Math.floor(e[12] / BAKE_CELL) + ',' + Math.floor(e[14] / BAKE_CELL) + (ic ? '#' + tc.fromArray(ic.array, i * 3).getHex() : '');
      let a = cells.get(key); if (!a) cells.set(key, a = []); a.push(i);
    }
    const names = Object.keys(g.attributes), chunks: { key: string; col: number; g: THREE.BufferGeometry; ms?: MeshSlot | null; it?: Item }[] = [];
    for (const [key, list] of cells) {
      const k = list.length, out = new T.BufferGeometry(), arrs: Record<string, Float32Array> = {};
      for (const nmn of names) arrs[nmn] = new Float32Array(k * nv * (g.attributes[nmn] as THREE.BufferAttribute).itemSize);
      const idx = new Uint32Array(k * nt);
      list.forEach((i, q) => {
        o.getMatrixAt(i, m2); m.multiplyMatrices(o.matrixWorld, m2); nm.getNormalMatrix(m);
        for (const nmn of names) {
          const A = g.attributes[nmn] as THREE.BufferAttribute, is = A.itemSize, out2 = arrs[nmn], base = q * nv * is;
          for (let j = 0; j < nv; j++) {
            const x = vs[j], at = base + j * is;
            if (nmn === 'position') { v.fromBufferAttribute(A, x).applyMatrix4(m); out2[at] = v.x; out2[at + 1] = v.y; out2[at + 2] = v.z; }
            else if (nmn === 'normal') { v.fromBufferAttribute(A, x).applyMatrix3(nm).normalize(); out2[at] = v.x; out2[at + 1] = v.y; out2[at + 2] = v.z; }
            else for (let c = 0; c < is; c++) out2[at + c] = A.getComponent(x, c);
          }
        }
        for (let t = 0; t < nt; t++) idx[q * nt + t] = q * nv + tri[t];
      });
      for (const nmn of names) out.setAttribute(nmn, new T.BufferAttribute(arrs[nmn], (g.attributes[nmn] as THREE.BufferAttribute).itemSize));
      out.setIndex(new T.BufferAttribute(idx, 1));
      const h = key.indexOf('#');
      chunks.push({ key, col: h < 0 ? -1 : +key.slice(h + 1), g: out });
    }
    return { chunks };
  },
  // (the record of the material an id was given for, when it's the material's own or a context's: for whether it changed this frame)
  _matRec(m: any, id: number): MatRec | null {
    if (Array.isArray(m)) return null;
    const mi = this._mat.get(m); if (mi && mi.id === id) return mi;
    const tm = this._tints.get(m); if (tm) for (const v of tm.values()) if (v.id === id) return v;
    return null;
  },
  // ---- sprites, points and lines (wasm/bevyrender/src/sh.wesl's fx program): one unlit material for the three, as three's SpriteMaterial,
  // PointsMaterial and LineBasicMaterial (its colour, opacity, map, vertex colours, fog, alpha test, blending, depth test and write);
  // a sprite's the one quad, made upright in the shader; points four corners each, pushed out there; lines in line topology ----
  _fxM: new Map<string, { id: number; p: Float32Array; map: number }>(),
  _fxDrop: new WeakSet<object>(),
  _quad: null as MeshSlot | null,
  drawFx(o: any, scene: THREE.Scene, cam: THREE.Camera, layer: number, r: any) {
    if (o.onBeforeRender !== THREE.Object3D.prototype.onBeforeRender) { o.onBeforeRender(r, scene, cam, o.geometry, o.material, null); }
    if (!o.visible) return;
    const m = Array.isArray(o.material) ? o.material[0] : o.material;
    if (!m || m.visible === false || m.colorWrite === false) return;
    if (m.isShaderMaterial && o.isLine && SH_PROGS[m.userData.bevy]) { // (a ported shader on lines: wasm/bevyrender/src/sh.wesl vertex_l)
      const ls = this.fxMesh(o.geometry, o.isLineSegments ? 's' : o.isLineLoop ? 'o' : 'l', !!m.vertexColors);
      if (ls) this.draw1(o, 'fx', ls, this.shMat(m, true), layer, o.matrixWorld.elements);
      return;
    }
    if (!m.isSpriteMaterial && !m.isPointsMaterial && !m.isLineBasicMaterial) { this.skip('fx material: ' + m.type + (m.uniforms ? ' {' + Object.keys(m.uniforms).slice(0, 4).join(',') + '}' : '')); return; }
    const mode = o.isSprite ? 1 : o.isPoints ? 2 : 0;
    let ms: MeshSlot | null;
    if (mode === 1) {
      if (!this._quad) {
        const key = this._meshKey++;
        this.host.fx_mesh(key, 0, Float32Array.of(-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0), Float32Array.of(0, 0, 1, 0, 1, 1, 0, 1), new Float32Array(16).fill(1), Uint32Array.of(0, 1, 2, 0, 2, 3));
        this._quad = { key, ver: 0, start: 0, count: 6, ok: true, min: [-0.5, -0.5, 0], max: [0.5, 0.5, 0], dyn: true };
      }
      ms = this._quad;
    } else ms = this.fxMesh(o.geometry, o.isPoints ? 'p' : o.isLineSegments ? 's' : o.isLineLoop ? 'o' : 'l', !!m.vertexColors);
    if (!ms) return;
    const c = o.center;
    this.draw1(o, 'fx', ms, this.fxMat(m, mode, c ? c.x : 0.5, c ? c.y : 0.5, o.renderOrder < 0 && m.depthTest === false), layer, o.matrixWorld.elements);
  },
  // (sky: drawn before the rest, untested, in three (a negative renderOrder, no depth test): on the far plane here, tested)
  fxMat(m: any, mode: number, cx: number, cy: number, sky: boolean): number {
    const k = this.id(m) + ':' + mode + ':' + cx + ',' + cy + (sky ? ':s' : '');
    let mi = this._fxM.get(k);
    if (!mi) {
      mi = { id: this._next++, p: new Float32Array(24).fill(NaN), map: -2 }; this._fxM.set(k, mi);
      if (!this._fxDrop.has(m)) { this._fxDrop.add(m); const pre = this.id(m) + ':'; m.addEventListener('dispose', () => { for (const [kk, e] of this._fxM) if (kk.startsWith(pre)) { this.host && this.host.drop_material(e.id); this._fxM.delete(kk); } }); }
    }
    const p = new Float32Array(24), col = m.color || { r: 1, g: 1, b: 1 }, um = m.map;
    p[0] = col.r; p[1] = col.g; p[2] = col.b; p[3] = m.opacity === undefined ? 1 : m.opacity;
    p[4] = mode; p[5] = m.size || 1; p[6] = m.sizeAttenuation === false ? 0 : 1; p[7] = m.rotation || 0;
    p[8] = cx; p[9] = cy; p[10] = m.alphaTest || 0;
    p[11] = (um ? 1 : 0) | (m.vertexColors ? 2 : 0) | (m.fog !== false ? 4 : 0) | (m.blending === THREE.AdditiveBlending ? 8 : 0) | (sky ? 16 : 0);
    if (um) { if (um.matrixAutoUpdate) um.updateMatrix(); const el = um.matrix.elements; p[12] = el[0]; p[13] = el[3]; p[14] = el[6]; p[16] = el[1]; p[17] = el[4]; p[18] = el[7]; }
    else { p[12] = 1; p[17] = 1; }
    p[20] = m.blending === THREE.AdditiveBlending ? 3 : m.transparent ? 1 : 0;
    p[21] = m.depthTest === false && !sky ? 0 : 1; p[22] = m.depthWrite === false ? 0 : 1; p[23] = 1; // (no side culled: a sprite faces you, points and lines have none)
    const map = this.tex(um);
    let same = map === mi.map;
    if (same) for (let i = 0; i < 24; i++) if (p[i] !== mi.p[i]) { same = false; break; }
    if (!same) { mi.p = p; mi.map = map; this.host.fx_material(mi.id, p, map); }
    return mi.id;
  },
  // points ('p': four corners each), segments ('s'), a strip ('l') or a loop ('o': the strip closed), over the draw range
  fxMesh(g: THREE.BufferGeometry, kind: string, vcol: boolean): MeshSlot | null {
    if (!g || !g.attributes || !g.attributes.position) return null;
    let gi = this._geo.get(g);
    if (!gi) {
      gi = { ver: -1, slots: new Map() };
      this._geo.set(g, gi);
      g.addEventListener('dispose', () => { for (const s of gi!.slots.values()) this.host && this.host.drop_mesh(s.key); this._geo.delete(g); });
    }
    const P = g.attributes.position as THREE.BufferAttribute, C = vcol ? (g.attributes.color as THREE.BufferAttribute | undefined) : undefined;
    const H = kind !== 'p' ? (g.attributes.head as THREE.BufferAttribute | undefined) : undefined; // (a line's end, js/shipmodel.ts stars: in uv.x)
    const total = g.index ? g.index.count : P.count, dr = g.drawRange;
    const start = Math.max(0, dr.start), end = Math.min(total, dr.start + (isFinite(dr.count) ? dr.count : total));
    const ver = this.geoVer(g), k = 'fx' + kind + (vcol ? 'c' : '');
    let s = gi.slots.get(k);
    if (s && s.ver === ver && s.start === start && s.count === end - start) return s.ok ? s : null;
    if (!s) { s = { key: this._meshKey++, ver, start, count: end - start, ok: false, min: [0, 0, 0], max: [0, 0, 0], dyn: true }; gi.slots.set(k, s); }
    s.ver = ver; s.start = start; s.count = end - start;
    const t0 = performance.now();
    // the vertices in order (the index's, where there is one)
    const vs: number[] = [];
    for (let i = start; i < end; i++) vs.push(g.index ? g.index.getX(i) : i);
    if (kind === 'o' && vs.length > 1) vs.push(vs[0]);
    const n = vs.length;
    s.ok = n >= (kind === 'p' ? 1 : 2);
    if (!s.ok) return null;
    const rep = kind === 'p' ? 4 : 1, pos = new Float32Array(n * rep * 3), uv = new Float32Array(n * rep * 2), col = new Float32Array(n * rep * 4).fill(1);
    const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity], CU = [0, 1, 1, 0], CV = [0, 0, 1, 1];
    for (let i = 0; i < n; i++) {
      const v = vs[i], x = P.getX(v), y = P.getY(v), z = P.getZ(v);
      if (x < mn[0]) mn[0] = x; if (y < mn[1]) mn[1] = y; if (z < mn[2]) mn[2] = z; if (x > mx[0]) mx[0] = x; if (y > mx[1]) mx[1] = y; if (z > mx[2]) mx[2] = z;
      for (let j = 0; j < rep; j++) {
        const q = i * rep + j;
        pos[q * 3] = x; pos[q * 3 + 1] = y; pos[q * 3 + 2] = z;
        if (rep === 4) { uv[q * 2] = CU[j]; uv[q * 2 + 1] = CV[j]; } else if (H) uv[q * 2] = H.getX(v);
        if (C) { col[q * 4] = C.getX(v); col[q * 4 + 1] = C.getY(v); col[q * 4 + 2] = C.getZ(v); if (C.itemSize > 3) col[q * 4 + 3] = C.getW(v); }
      }
    }
    let idx: Uint32Array | undefined;
    if (rep === 4) { idx = new Uint32Array(n * 6); for (let i = 0; i < n; i++) { const b = i * 4; idx.set([b, b + 1, b + 2, b, b + 2, b + 3], i * 6); } }
    s.min = mn; s.max = mx;
    this.host.fx_mesh(s.key, kind === 'p' ? 0 : kind === 's' ? 1 : 2, pos, uv, col, idx);
    this.ms.uploads += performance.now() - t0;
    return s;
  },

  // ---- the evidence outlines (js/views.ts outlineMats, js/render.ts drawFrame; wasm/bevyrender/src/outline.rs): on the outline
  // layer (6), seen only by the outline camera, the walls, floors and doors (three's layer 1) as depth (OUT_MAT) and the shells (layer
  // 2) in their materials (OUT_MAT + userData.bevyOutline), the bands' pulse from their opacity (OP_OUTLINE) ----
  OUT_MAT: 15000100,
  drawOutline(scene: THREE.Scene, m: THREE.Matrix4, m2: THREE.Matrix4) {
    let ky = 1, kb = 1;
    if (this.outline) {
      const visit = (o: any) => {
        if (!o.visible) return;
        if (o.isMesh && !o.isBatchedMesh && o.geometry && o.geometry.attributes && o.geometry.attributes.position) {
          const mt = o.material, k = !Array.isArray(mt) && mt.userData ? mt.userData.bevyOutline : undefined;
          if (o.layers.isEnabled(2) && k) {
            if (k === 2) ky = mt.uniforms.opacity.value / mt.userData.base;
            if (k === 5) kb = mt.uniforms.opacity.value / mt.userData.base;
            this.drawAs(o, 'ol', this.OUT_MAT + k, m, m2);
          } else if (o.layers.isEnabled(1)) this.drawAs(o, 'oc', this.OUT_MAT, m, m2);
        }
        const ch = o.children;
        for (let i = 0; i < ch.length; i++) visit(ch[i]);
      };
      visit(scene);
    }
    this.put(14, this.outline ? 1 : 0, window.innerWidth || this._viewR.w, window.innerHeight || this._viewR.h, ky, kb); // (a worker has no window: its frame's size)
  },
  // a mesh whole (its draw range, every group) in one material, on layer 6
  drawAs(o: any, sub: string, mat: number, m: THREE.Matrix4, m2: THREE.Matrix4) {
    const g: THREE.BufferGeometry = o.geometry;
    if (o.isSkinnedMesh) return;
    const total = g.index ? g.index.count : g.attributes.position.count, dr = g.drawRange;
    const start = dr.start, end = Math.min(total, dr.start + (isFinite(dr.count) ? dr.count : total));
    if (end <= start) return;
    const ms = this.mesh(g, 'all', start, end - start, false, false, false);
    if (!ms) return;
    if (o.isInstancedMesh) {
      for (let i = 0; i < o.count; i++) { o.getMatrixAt(i, m2); m.multiplyMatrices(o.matrixWorld, m2); this.draw1(o, sub + '#' + i, ms, mat, 6, m.elements); }
    } else this.draw1(o, sub, ms, mat, 6, o.matrixWorld.elements);
  },
  // ---- night vision's thermal channel: what's warm on the heat layer (3), seen only by the heat camera (wasm/bevyrender/src/nv.rs),
  // each in its warmth (HEAT_MAT + tenths: lib.rs), the hot spots as spheres ----
  HEAT_MAT: 15000000,
  _spotGeo: null as THREE.SphereGeometry | null,
  _spotKeys: [] as object[],
  drawHeat(heat: [THREE.Mesh, number][], spots: number[][], m: THREE.Matrix4) {
    for (const [o, h] of heat) {
      const g: any = o.geometry;
      if (!g || !g.attributes || !g.attributes.position) continue;
      const skin = (o as any).isSkinnedMesh ? this.skinOf(o) : 0;
      if ((o as any).isSkinnedMesh && !skin) continue;
      const total = g.index ? g.index.count : g.attributes.position.count, dr = g.drawRange;
      const ms = this.mesh(g, 'd', dr.start, Math.min(total, dr.start + (isFinite(dr.count) ? dr.count : total)) - dr.start, false, false, !!skin);
      if (ms) this.draw1(o, 'heat', ms, this.HEAT_MAT + h, 3, o.matrixWorld.elements, skin);
    }
    const sg = this._spotGeo || (this._spotGeo = new THREE.SphereGeometry(1, 10, 8));
    spots.forEach((s, i) => {
      const key = this._spotKeys[i] || (this._spotKeys[i] = {});
      const ms = this.mesh(sg, 'd', 0, sg.index!.count, false, false);
      if (!ms) return;
      m.makeScale(s[3], s[3], s[3]).setPosition(s[0], s[1], s[2]);
      this.draw1(key, 'spot', ms, this.HEAT_MAT + 10, 3, m.elements);
    });
  },

  // ---- skins: a skinned mesh's skin (its inverse bind poses: each bone's inverse × the mesh's bind matrix), and its bones' world
  // matrices as Bevy's joints, each frame (three: world = M · B⁻¹ · Σ w (bone · boneInverse · B) · p; Bevy: Σ w (joint · inverse
  // bind) · p. So a joint is M · B⁻¹ · bone, which in three's attached mode (B⁻¹ kept as M's inverse) is the bone itself: then
  // every mesh on a skeleton shares its bones' joints)
  _skins: new WeakMap<object, { skel: any; id: number; joints: number[] }>(),
  _joints: new Map<number, { m: Float32Array; seen: number }>(),
  _jm: null as THREE.Matrix4 | null,
  skinOf(o: any): number {
    const sk = o.skeleton;
    if (!sk || !sk.bones || !sk.bones.length) return 0;
    const attached = o.bindMode !== 'detached';
    let si = this._skins.get(o);
    if (!si || si.skel !== sk) {
      const joints = sk.bones.map((b: any, i: number) => (attached ? this.id(b) : this.itemId(o, 'j' + i)));
      const ib = new Float32Array(16 * sk.bones.length), m = new THREE.Matrix4();
      sk.bones.forEach((_b: any, i: number) => { m.multiplyMatrices(sk.boneInverses[i], o.bindMatrix); ib.set(m.elements, i * 16); });
      si = { skel: sk, id: this.itemId(o, 'skin'), joints };
      this._skins.set(o, si);
      this.host.skin(si.id, ib, Uint32Array.from(joints));
    }
    const jm = this._jm || (this._jm = new THREE.Matrix4());
    if (!attached) jm.multiplyMatrices(o.matrixWorld, o.bindMatrixInverse);
    sk.bones.forEach((b: any, i: number) => {
      const id = si!.joints[i];
      let j = this._joints.get(id);
      if (j && j.seen === this.frameNo) return;
      const e = attached ? b.matrixWorld.elements : this._m!.multiplyMatrices(jm, b.matrixWorld).elements;
      if (!j) { j = { m: new Float32Array(16).fill(NaN), seen: 0 }; this._joints.set(id, j); }
      j.seen = this.frameNo;
      let moved = false; for (let k = 0; k < 16; k++) if (j.m[k] !== e[k]) { moved = true; break; }
      if (moved) { j.m.set(e); this.put(8, id); this.putArr(j.m); }
    });
    return si.id;
  },

  // a BatchedMesh: each of its instances, its piece of the one geometry (a slot per piece), its matrix
  drawBatched(o: any, layer: number, m: THREE.Matrix4, m2: THREE.Matrix4) {
    const mat = this.material(o.material);
    if (mat < 0) return;
    const g: THREE.BufferGeometry = o.geometry, n = o._instanceInfo ? o._instanceInfo.length : 0, range: any = {};
    const tinted = !!o._colorsTexture, tc = this._tc || (this._tc = new THREE.Color()); // (its pieces' own colours: js/proxydraw.ts setColorAt)
    const col = !!o.material.vertexColors && !!g.attributes.color, tan = !!o.material.normalMap;
    for (let i = 0; i < n; i++) {
      const info = o._instanceInfo[i];
      if (!info || !info.active || !info.visible) continue;
      const gid = info.geometryIndex;
      o.getGeometryRangeAt(gid, range);
      const byIdx = !!g.index;
      const ms = this.mesh(g, 'b' + gid, byIdx ? range.start : range.start, range.count, col, tan);
      if (!ms) continue;
      o.getMatrixAt(i, m2);
      m.multiplyMatrices(o.matrixWorld, m2);
      let mt = mat;
      if (tinted) { o.getColorAt(i, tc); mt = this.material(o.material, tc); if (mt < 0) continue; }
      this.draw1(o, '#' + i, ms, mt, layer, m.elements);
    }
  },

  // a light: point, spot and directional as Bevy's; ambient and hemisphere into the camera's ambient (the hemisphere's sky and
  // ground averaged)
  _tc: null as THREE.Color | null,
  _p: null as THREE.Vector3 | null,
  _q: null as THREE.Vector3 | null,
  light(l: any, layer: number, amb: number[]) {
    const c = l.color, k = l.intensity;
    if (l.isAmbientLight) { amb[0] += c.r * k; amb[1] += c.g * k; amb[2] += c.b * k; return; }
    if (l.isHemisphereLight) { const gc = l.groundColor; amb[0] += (c.r + gc.r) / 2 * k; amb[1] += (c.g + gc.g) / 2 * k; amb[2] += (c.b + gc.b) / 2 * k; return; }
    if (k <= 0) return;
    if (!l.isPointLight && !l.isSpotLight && !l.isDirectionalLight) { this.skip('light: ' + l.type); return; }
    const p = this._p || (this._p = new THREE.Vector3()), q = this._q || (this._q = new THREE.Vector3());
    p.setFromMatrixPosition(l.matrixWorld);
    if (l.target) q.setFromMatrixPosition(l.target.matrixWorld).sub(p); else q.set(0, -1, 0);
    if (q.lengthSq() < 1e-12) q.set(0, -1, 0);
    q.normalize();
    const id = this.id(l);
    this.put(6, id, l.isPointLight ? 1 : l.isSpotLight ? 2 : 3, layer, c.r, c.g, c.b, k, p.x, p.y, p.z, q.x, q.y, q.z, l.distance || 0, l.decay === undefined ? 2 : l.decay, l.angle || 0, l.penumbra || 0, l.castShadow ? 1 : 0);
    this._lights.set(id, this.frameNo);
  },
};
interface MeshSlot { key: number; ver: number; start: number; count: number; ok: boolean; min: number[]; max: number[]; dyn: boolean }
// (instanced meshes merged when still (?nobake: never, to compare): at least so many instances, in squares of so many metres; the attributes a merge carries; the
// merged pieces' own matrix)
const BAKE_MIN = typeof location !== 'undefined' && /[?&]nobake/.test(location.search) ? Infinity : 16, BAKE_CELL = 16, BAKE_ATTRS = new Set(['position', 'normal', 'uv', 'uv1', 'color']), BAKE_I = new THREE.Matrix4().elements;
interface MatRec { id: number; p: Float32Array; maps: Int32Array; sent: boolean; pass: number; chg: number }
interface Item { id: number; dead: boolean; mesh: number; mat: number; layer: number; flags: number; m: Float32Array; vis: boolean; seen: number; minx: number; skin: number }

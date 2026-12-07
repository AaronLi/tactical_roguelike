'use strict';
import { NV } from './nightvision.js';
import { Dyn } from './dynamic.js';
import { AMMO, ammoTypes, asCal, ballFor, boreTip, calOf, cartOf, chambered, flight } from './data.js';
import { VMAnim } from './vmanim.js';
import { R } from './render.js';
import { FrameSteps } from './framesteps.js';
import { TONE } from './tone.js';
import { ReplayEnv } from './replayenv.js'; // (the game through it, not imported: the highlights' worker loads this file, js/exportentry.ts)
import { Sim } from './sim.js';
import { Wind } from './wind.js';
/** A display surface (display_<name>): the canvas the game draws on and the texture that shows it on the mesh. Draw, then set tex.needsUpdate. */
interface VmSurface { mesh: THREE.Mesh; canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; tex: THREE.CanvasTexture; width: number; height: number }
export const Viewmodel = (() => {
  const T = THREE;

  // ---------------------------------------------------------------- muzzle flash sprite
  function flash(color: number) {
    const m = new T.Mesh(new T.PlaneGeometry(0.2, 0.2), new T.MeshBasicMaterial({ map: R.flashTexture(), transparent: true, blending: T.AdditiveBlending, depthWrite: false, color }));
    m.visible = false;
    return m;
  }

  // ---------------------------------------------------------------- reflex reticles
  // A reflex sight's reticle is collimated: it sits at infinity along the sight's axis, so it points where the
  // gun points, not where the glass is, and you only see it through the window. It's drawn as a glowing plane
  // far down the axis (RETICLE_D: far enough that a few centimetres of eye movement shift it by a hair, so it stays
  // on the target while the head or the gun sways, and slides across the window instead of being painted on the
  // glass), masked by the stencil to the sight's window (the window mesh writes 1; hands or the housing in front of
  // the window keep it at 0). The window's edge clips it, so a reticle off to one side is cut by the frame.
  // It's drawn by a shader in screen pixels from its size in minutes of angle, so a 2 MOA dot is 2 MOA at the
  // view model's field of view (never less than MIN_DOT_PX across: at a normal field of view a 2 MOA dot is under half a pixel, and a
  // lit dot looks bigger and brighter to the eye than its size, so it's drawn as the eye sees it), and a ring is its true size.
  const RETICLE_D = 200;
  const MOA = Math.PI / 10800, MIN_DOT_PX = 2.4, LIT = 1.45; // (LIT: how bright the lit parts are drawn, over full colour: a dot's core burns near white)
  // per kind: dot diameter and ring diameter (MOA, 0 = none), 1 = ticks on the ring, the colour of the glow, the hot core
  const RETICLES: Record<string, { dot: number; ring: number; ticks: number; col: number[]; core: number[] }> = {
    dot: { dot: 2, ring: 0, ticks: 0, col: [1, 0.12, 0.08], core: [1, 0.55, 0.5] },
    dotG: { dot: 2, ring: 0, ticks: 0, col: [0.1, 1, 0.2], core: [0.55, 1, 0.6] },
    dotP: { dot: 1, ring: 0, ticks: 0, col: [1, 0.12, 0.08], core: [1, 0.6, 0.55] },
    cdot: { dot: 2, ring: 32, ticks: 0, col: [1, 0.15, 0.1], core: [1, 0.55, 0.5] },
    holo: { dot: 1, ring: 65, ticks: 1, col: [1, 0.2, 0.15], core: [1, 0.55, 0.5] },
  };
  const RETICLE_VERT = `
    uniform float spanPx; uniform float pxPerTan; varying vec2 vP;
    void main() {
      // the plane is a quad of spanPx screen pixels centred on the reticle's point, at whatever depth it is
      vec4 mv = modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0);
      mv.xy += position.xy * (spanPx / pxPerTan) * -mv.z;
      vP = position.xy * spanPx;
      gl_Position = projectionMatrix * mv;
    }`;
  const RETICLE_FRAG = `
    uniform float dotMOA; uniform float ringMOA; uniform float ticks; uniform float holo; uniform float t; uniform float nvDim;
    uniform vec3 col; uniform vec3 core; uniform float pxPerTan; varying vec2 vP;
    float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
    void main() {
      float moaPx = ${MOA} * pxPerTan, r = length(vP), a = 0.0, occ = 0.0, hot = 0.0;
      // the dot: its true size, a floor of MIN_DOT_PX across, a hot core and a soft glow round it
      float dr = max(dotMOA * moaPx * 0.5, ${MIN_DOT_PX / 2});
      float body = 1.0 - smoothstep(dr - 0.5, dr + 0.5, r);
      float glow = exp(-max(r - dr, 0.0) / (dr * 1.8 + 1.6)) * 0.5;
      a = max(body, glow); occ = body; hot = body;
      if (ringMOA > 0.0) {
        float R = ringMOA * moaPx * 0.5, hw = max(0.5 * moaPx * 0.5, 0.65);
        float d = abs(r - R);
        float line = 1.0 - smoothstep(hw - 0.5, hw + 0.5, d);
        if (ticks > 0.5) { // four ticks pointing in from the ring: left, right, up, down
          vec2 q = abs(vP); float tk = (1.0 - smoothstep(hw - 0.5, hw + 0.5, min(q.x, q.y))) * step(R * 0.74, r) * step(r, R);
          line = max(line, tk);
        }
        float bloom = exp(-d / 3.0) * 0.28;
        float s = 1.0;
        if (holo > 0.5) {
          // a hologram's speckle: the laser's grain, twinkling a little, on the ring (a lit dot doesn't have it)
          float n = hash(floor(gl_FragCoord.xy * 0.75) + floor(t * 9.0));
          s = 0.62 + 0.38 * n; bloom *= 0.8 + 0.4 * hash(floor(gl_FragCoord.xy * 0.5) + 7.0);
        }
        a = max(a, max(line * s, bloom)); occ = max(occ, line * s);
      }
      vec3 c = mix(col, core, hot);
      // premultiplied: the lit parts cover what's behind them (a red dot shows on a bright sky too), the glow only adds
      gl_FragColor = vec4(c * ${LIT.toFixed(2)} * nvDim * clamp(a, 0.0, 1.0), clamp(occ, 0.0, 1.0) * 0.9);
    }`;
  function reflex(g: THREE.Object3D, o: VmReflex) {
    const mask = new T.Mesh(o.round ? new T.CircleGeometry(o.w / 2, 28) : new T.PlaneGeometry(o.w, o.h), new T.MeshBasicMaterial({
      colorWrite: false, depthWrite: false, transparent: true, side: T.DoubleSide,
      stencilWrite: true, stencilRef: 1, stencilFunc: T.AlwaysStencilFunc, stencilZPass: T.ReplaceStencilOp,
    }));
    mask.position.set(0, o.y, -o.f);
    mask.renderOrder = 20;
    g.add(mask);
    const k = RETICLES[o.kind] || RETICLES.dot;
    const u = { pxPerTan: { value: 1000 }, spanPx: { value: 48 }, dotMOA: { value: k.dot }, ringMOA: { value: k.ring }, ticks: { value: k.ticks }, holo: { value: o.kind === 'holo' ? 1 : 0 }, t: { value: 0 }, nvDim: { value: 1 }, col: { value: new T.Vector3(...k.col) }, core: { value: new T.Vector3(...k.core) } };
    const mat = new T.ShaderMaterial({
      uniforms: u, vertexShader: RETICLE_VERT, fragmentShader: RETICLE_FRAG, transparent: true, blending: T.CustomBlending, blendEquation: T.AddEquation, blendSrc: T.OneFactor, blendDst: T.OneMinusSrcAlphaFactor, depthTest: false, depthWrite: false, toneMapped: false,
      stencilWrite: true, stencilRef: 1, stencilFunc: T.EqualStencilFunc, stencilFail: T.KeepStencilOp, stencilZFail: T.KeepStencilOp, stencilZPass: T.KeepStencilOp,
    });
    mat.userData.bevy = 'reticle'; mat.userData.bevyMask = { mesh: mask, round: !!o.round, w: o.w, h: o.h }; // (?gfx=bevy: js/bevyview.ts SH_PROGS, the stencil as a shape)
    const ret = new T.Mesh(new T.PlaneGeometry(1, 1), mat);
    ret.position.set(0, o.y, -(o.f + RETICLE_D));
    ret.renderOrder = 21;
    ret.frustumCulled = false;
    // pixels per unit of tangent at this view model's field of view; the quad covers the ring and a margin for the glow
    FrameSteps.perView(ret, (cam, r) => {
      const ppt = (r.getDrawingBufferSize(new T.Vector2()).y / 2) * (cam as THREE.PerspectiveCamera).projectionMatrix.elements[5];
      u.pxPerTan.value = ppt; u.t.value = performance.now() / 1000;
      u.nvDim.value = R.nv && R.nv.k > 0.5 ? NV.NV_DIM : 1; // (night vision down: its NV setting, a dot dim enough not to bloom the tubes)
      u.spanPx.value = Math.max(k.ring * MOA * ppt * 1.3 + 16, 48);
    });
    g.add(ret);
  }

  // ---------------------------------------------------------------- picture-in-picture scopes
  // The ocular lens shows the world through the scope: R renders the scene from the lens along the scope's
  // axis with a field of view set by the magnification, into a texture this disk shows. The reticle is drawn
  // over it, and a dark crescent creeps in when your eye is off the scope's axis (the eyebox).
  // (dot, dotG, cdot and holo: a reflex sight's own reticle, seen through a magnifier)
  const PIP_RETICLE: Record<string, number> = { cross: 0, chevron: 1, lpvo: 2, dot: 3, dotG: 3, dotP: 3, cdot: 4, holo: 4, ring: 5, bdc: 6, range: 7, calc: 8 };
  const PIP_ILLUM: Record<string, number> = { ring: 0x000000, cross: 0x000000, chevron: 0xff9a18, lpvo: 0xff2a20, dot: 0xff2a20, dotP: 0xff2a20, dotG: 0x30ff50, cdot: 0xff2a20, holo: 0xff2a20, bdc: 0xff2a20, range: 0xff2a20, calc: 0xff2a20 };
  // The crossbow's reticle (first focal plane: js/render.ts _renderPip says how big a mil is at this power, so it grows with
  // the picture and the marks are true at any power). In mils, on a canvas BDC_R either side of the centre:
  //   - a lit dot and, to pick it up at low power, a lit horseshoe; fine wires with heavy posts outside, a tick every mil near the middle
  //   - down the post, a rung for each distance, for a broadhead (the shots' own sums, flight, zeroed as it comes): hold it on the
  //     target at that range. Each rung's a man's shoulders wide (0.5 m) at its range. Ticks on the left: the same for a bodkin
  //   - standing on the left wire, a man 1.75 m tall at each range, nearest furthest out: stand him on the wire and match him
  const BDC_R = 170, BDC_TEX = new Map();
  function bdcTex(def: any) {
    const ball = ballFor(calOf(def)), tip = boreTip({ def }), hold = (am: string, d: number) => { const q = flight(def, am, tip, d)[d]; return q ? (-q.h / d) * 1000 : null; }, key = [10, 30, 100].map((d) => (hold(ball, d) || 0).toFixed(2)).join();
    if (BDC_TEX.has(key)) return BDC_TEX.get(key);
    const S0 = 4096, s = S0 / (2 * BDC_R), c = document.createElement('canvas');
    c.width = c.height = S0;
    const g = c.getContext('2d')!, line = (w: number, col: string, f: () => void) => { g.lineWidth = w; g.strokeStyle = col; g.beginPath(); f(); g.stroke(); }, ink = '#000', lit = '#f00';
    const label = (txt: string, x: number, y: number, h: number, al?: CanvasTextAlign) => { g.fillStyle = ink; g.font = `600 ${h}px Arial, sans-serif`; g.textAlign = al || 'left'; g.textBaseline = 'middle'; g.fillText(txt, x, y); };
    g.translate(S0 / 2, S0 / 2); g.scale(s, s); g.lineCap = 'butt';
    // the wires and posts
    const W = 0.14, HW = 1.5, POST = 60;
    line(W, ink, () => { g.moveTo(-POST, 0); g.lineTo(POST, 0); g.moveTo(0, -POST); g.lineTo(0, POST * 1.35); });
    line(HW, ink, () => { g.moveTo(-BDC_R, 0); g.lineTo(-POST, 0); g.moveTo(POST, 0); g.lineTo(BDC_R, 0); g.moveTo(0, -BDC_R); g.lineTo(0, -POST); });
    for (let i = 1; i <= 10; i++) {
      const h = i % 5 ? 0.45 : 0.9;
      line(W, ink, () => { g.moveTo(i, -h); g.lineTo(i, h); g.moveTo(-i, 0); g.lineTo(-i, h); g.moveTo(-h, -i); g.lineTo(h, -i); });
    }
    // lit: the dot, and the horseshoe, open at the bottom for the rungs
    g.fillStyle = lit; g.beginPath(); g.arc(0, 0, 0.32, 0, 7); g.fill();
    line(0.95, lit, () => { g.arc(0, 0, 15, Math.PI * 0.62, Math.PI * 2.38); });
    // the rungs (20 m: the middle itself)
    const TH = 1.6;
    label('20', 1.2, -TH * 0.72, TH);
    for (const d of [30, 40, 50, 60, 70, 80, 100, 120, 150]) {
      const y = hold(ball, d), hw = 250 / d;
      if (y == null) continue;
      line(0.2, ink, () => { g.moveTo(-hw, y); g.lineTo(hw, y); });
      label(String(d), hw + 0.9, y, TH);
    }
    // a bodkin's
    const heavy = ammoTypes(calOf(def)).find((a) => a !== ball && (AMMO as Record<string, any>)[a].velK);
    if (heavy) {
      for (const d of [20, 30, 40, 50, 60, 70, 80, 100]) {
        const y = hold(heavy, d);
        if (y == null) continue;
        line(0.16, ink, () => { g.moveTo(-1.8, y); g.lineTo(0, y); });
        if (d % 20 === 0 || d < 40 || d === 50 || d === 70) label(String(d), -2.3, y, TH * 0.72, 'right');
      }
      label((AMMO as Record<string, any>)[heavy].tag, -2.3, hold(heavy, 20)! - TH * 0.95, TH * 0.6, 'right');
    }
    // the men on the wire: 150 m nearest the middle, 20 m furthest out
    let x = -7.5;
    for (const d of [150, 100, 75, 50, 40, 30, 20]) {
      const h = 1750 / d, bw = h * 0.26, cx = x - bw / 2, lw = 0.15 + h * 0.004, hr = h * 0.085;
      line(lw, ink, () => {
        g.moveTo(cx + hr, -h + hr); g.arc(cx, -h + hr, hr, 0, 7); // the head
        g.moveTo(cx - bw * 0.16, 0); g.lineTo(cx - bw * 0.2, -h * 0.46); g.lineTo(cx - bw * 0.5, -h * 0.4); g.lineTo(cx - bw * 0.46, -h * 0.76); g.lineTo(cx - bw * 0.14, -h * 0.82); // the left of him, from the foot
        g.lineTo(cx + bw * 0.14, -h * 0.82); g.lineTo(cx + bw * 0.46, -h * 0.76); g.lineTo(cx + bw * 0.5, -h * 0.4); g.lineTo(cx + bw * 0.2, -h * 0.46); g.lineTo(cx + bw * 0.16, 0);
      });
      label(String(d), cx, 1.8 + Math.min(1.2, h * 0.02), TH * 0.86, 'center');
      x -= bw + Math.max(2.2, h * 0.09);
    }
    const t = new T.CanvasTexture(c);
    t.generateMipmaps = true; t.minFilter = T.LinearMipmapLinearFilter; t.anisotropy = 8;
    BDC_TEX.set(key, t);
    return t;
  }
  // The range-finding reticle of every scope that goes above 4x (parts.ts sets d.reticle = 'range'), in mils like the BDC's:
  //   - STADIA, left of the middle, standing just over the horizontal wire (STADIA_UP: their feet on a short ground line each): for each of 100..500 m (numerals 1..5, 500 m nearest the middle) a thin bar as tall as a man 1.8 m
  //     is at that range (1800 / range mils: 18, 9, 6, 4.5, 3.6). Stand the target's feet on the wire, slide him along to the bar he fits: that is his range.
  //     1.8 m, a full standing figure: it is the figure a suspect is, and the bar stays long enough to read at 500 m. The torso, shoulder to hip (0.5 m, 0.95-1.45 m
  //     up), is the heavier part of each bar, for a target half behind cover (or a crouched man: his whole body is about this). A target of another size scales it.
  //   - HOLDOVER, under the middle: a tick every 100 m from 200 to 1100 (HOLDS), the odd hundreds numbered and longer (HOLD_LABEL), at the drop of the round that fires next (the chambered one) from this gun's bore as the zeroing
  //     table has it turned (flight and boreTip, the sums every round is flown by), numbered 3, 5, 7, 9, 11. It is rebuilt when the load or the zero changes.
  //   - WINDAGE: ticks under the horizontal wire every half mil (the ballistic computer's cells), longer every 2.5, out to 10; and windage dots a mil apart on
  //     the 300 m and 500 m holdover rows (WIND_ROWS), 4 and 6 either side, those rows' numbers past them. Hold the dot for the wind's drift.
  //   - FOCAL PLANE: first (ffp: the marks grow with the picture, true at any power) or second (sfp: they stay one size on the glass, true at one power only, the
  //     scope's top: js/render.ts _renderPip puts pmil there). Mils are drawn on RANGE_R either side of the middle.
  // a stadia bar's place left of the middle, in mils: the furthest range nearest the middle, as the power goes up the near ones go out of the lens first
  const STADIA_UP = 2, stadiaX = (i: number) => -3.2 - (RANGES.length - 1 - i) * 3.2;
  const RANGE_R = 44, RANGE_TEX = new Map<string, any>(), RANGES = [100, 200, 300, 400, 500];
  // the holdover rows drawn under the middle, every 100 m from 200 to 1100 (HOLDS); the odd hundreds from 300 numbered (HOLD_LABEL: 3, 5, 7, 9, 11) with a longer
  // tick, the even ones between them a short notch, no number; and the rows carrying windage dots, how many either side: 4 at 300, 6 at 500
  const HOLDS = [200, 300, 400, 500, 600, 700, 800, 900, 1000, 1100], HOLD_LABEL = [300, 500, 700, 900, 1100];
  const WIND_ROWS = [300, 500], dotsOf = (i: number) => (WIND_ROWS.includes(HOLDS[i]) ? 1 + HOLDS[i] / 100 : 0);
  function nextRound(def: any, w: any) {
    const cdef = asCal(def, cartOf(w.def ? w : { def, rl: w.rl }) || calOf(def));
    const am = (chambered(def) && w.chamber) || (w.tube && w.tube.length ? w.tube[w.tube.length - 1] : null) || w.ammo || ballFor(calOf(def));
    return { cdef, am };
  }
  function rangeHolds(def: any, w: any): { am: string; holds: (number | null)[] } {
    const { cdef, am } = nextRound(def, w);
    if (def.cls === 'RAIL') return { am, holds: HOLDS.map(() => null) }; // (a slug that flies flat: nothing to hold over)
    const p = flight(cdef, am, boreTip({ def: cdef, clicks: w.clicks || 0 }), HOLDS[HOLDS.length - 1]);
    return { am, holds: HOLDS.map((d) => (p[d] ? (-p[d].h / d) * 1000 : null)) };
  }
  function rangeTex(holds: (number | null)[]) {
    const key = holds.map((h) => (h == null ? '-' : h.toFixed(2))).join();
    if (RANGE_TEX.has(key)) return RANGE_TEX.get(key);
    if (RANGE_TEX.size > 8) { const k = RANGE_TEX.keys().next().value!; RANGE_TEX.get(k).dispose(); RANGE_TEX.delete(k); }
    const S0 = 4096, c = document.createElement('canvas');
    c.width = c.height = S0;
    const g = c.getContext('2d')!, line = (w: number, f: () => void) => { g.lineWidth = w; g.strokeStyle = '#000'; g.beginPath(); f(); g.stroke(); };
    const label = (txt: string, x: number, y: number, h: number, al: CanvasTextAlign = 'left') => { g.fillStyle = '#000'; g.font = `600 ${h}px Arial, sans-serif`; g.textAlign = al; g.textBaseline = 'middle'; g.fillText(txt, x, y); };
    g.translate(S0 / 2, S0 / 2); g.scale(S0 / (2 * RANGE_R), S0 / (2 * RANGE_R)); g.lineCap = 'butt';
    const TH = 1.2, W = 0.07;
    // the stadia: 1.8 m men, 500 m nearest the middle (the far ones stay in the lens at full power: stadiaX); the torso (0.95-1.45 m up) is bold with a cross-tick at each end
    // (STADIA_UP mil over the horizontal wire, its numbers too, so it's clear of the wire and the windage ticks: a foot under each bar to stand him on)
    RANGES.forEach((d, i) => {
      const x = stadiaX(i), b = -STADIA_UP, top = b - 1800 / d, hip = b - 950 / d, sh = b - 1450 / d;
      line(W, () => { g.moveTo(x - 0.5, b); g.lineTo(x + 0.5, b); g.moveTo(x, b); g.lineTo(x, top); g.moveTo(x - 0.5, top); g.lineTo(x + 0.5, top); }); // (the man's height, a cap at his head)
      line(W * 3, () => { g.moveTo(x, hip); g.lineTo(x, sh); }); // (his torso)
      line(W, () => { g.moveTo(x, hip); g.lineTo(x + 0.4, hip); g.moveTo(x, sh); g.lineTo(x + 0.4, sh); });
      label(String(i + 1), x, b + TH * 0.95, TH, 'center');
    });
    // the holdover marks, down the vertical wire: a tick for each row and its number (no mil ticks between: the rows are the marks)
    holds.forEach((y, i) => {
      if (y == null) return;
      if (!HOLD_LABEL.includes(HOLDS[i])) { line(W * 1.2, () => { g.moveTo(-0.6, y); g.lineTo(0.6, y); }); return; } // (an even hundred: a notch, no number)
      line(W * 1.5, () => { g.moveTo(-1.1, y); g.lineTo(1.1, y); });
      label(String(HOLDS[i] / 100), dotsOf(i) ? dotsOf(i) + 0.7 : 1.5, y, TH); // (its number past the row's windage dots, if it has them)
    });
    // WINDAGE: under the horizontal wire, a tick every half mil (the ballistic computer's cells), longer every 2.5 mil, out to 10 either
    // side; and on the 300 m and 500 m holdover rows (WIND_ROWS), dots a mil apart either side of the vertical wire, 4 and 6,
    // wide enough to hold off for a strong crosswind there. Faint, so the stadia and the holds read first.
    line(W * 0.6, () => { for (let k = 1; k * WIND_STEP <= WIND_MAX; k++) { const x = k * WIND_STEP, h = k % WIND_MAJOR ? 0.25 : 0.6; for (const sx of [x, -x]) { g.moveTo(sx, 0); g.lineTo(sx, h); } } });
    g.fillStyle = '#000';
    const labels: number[][] = RANGES.map((_, i) => [stadiaX(i), TH * 0.95 - STADIA_UP]); // (the numbers' middles: the stadia's, and the rows')
    holds.forEach((y, i) => { if (y != null && HOLD_LABEL.includes(HOLDS[i])) labels.push([(dotsOf(i) ? dotsOf(i) + 0.7 : 1.5) + 0.5, y]); });
    holds.forEach((y, i) => {
      if (y == null) return;
      for (let k = 1; k <= dotsOf(i); k++) for (const sx of [k, -k]) {
        if (labels.some(([lx, ly]) => Math.abs(sx - lx) < 0.75 && Math.abs(y - ly) < 1.0)) continue; // (not over a number: a flat round's rows are close together)
        g.beginPath(); g.arc(sx, y, k % 5 ? 0.09 : 0.13, 0, 7); g.fill();
      }
    });
    const t = new T.CanvasTexture(c);
    t.generateMipmaps = true; t.minFilter = T.LinearMipmapLinearFilter; t.anisotropy = 8;
    RANGE_TEX.set(key, t);
    return t;
  }
  // The ballistic computer's readout (display_ cells of a seven-segment LCD, lit over faint unlit ones) is painted on a canvas the lens shows low on its right: the range in
  // metres to whatever is under the crosshair, "----" for nothing (sky, or past 1500 m). White on clear: the shader tints it.
  const LCD_W = 256, LCD_H = 64, LCD_SEG: Record<string, string> = { 0: 'abcdef', 1: 'bc', 2: 'abdeg', 3: 'abcdg', 4: 'bcfg', 5: 'acdfg', 6: 'acdefg', 7: 'abc', 8: 'abcdefg', 9: 'abcdfg', '-': 'g' };
  // (lit / unlit: the cells' colours; bg, a panel's colour under them instead of clear; H, the panel's height in the same units, LCD_W across: a taller panel, taller
  // digits, up to twice the scope's, centred)
  function paintLcd(c: CanvasRenderingContext2D, text: string, lit = '#fff', unlit = 'rgba(255,255,255,0.1)', bg?: string, H = LCD_H) {
    if (bg) { c.fillStyle = bg; c.fillRect(0, 0, LCD_W, H); } else c.clearRect(0, 0, LCD_W, H);
    const w = 34, h = Math.min(H - 14, 100), t = 7, y0 = (H - h) / 2;
    const hbar = (x: number, y: number, l: number) => { c.moveTo(x, y + t / 2); c.lineTo(x + t / 2, y); c.lineTo(x + l - t / 2, y); c.lineTo(x + l, y + t / 2); c.lineTo(x + l - t / 2, y + t); c.lineTo(x + t / 2, y + t); c.closePath(); };
    const vbar = (x: number, y: number, l: number) => { c.moveTo(x + t / 2, y); c.lineTo(x + t, y + t / 2); c.lineTo(x + t, y + l - t / 2); c.lineTo(x + t / 2, y + l); c.lineTo(x, y + l - t / 2); c.lineTo(x, y + t / 2); c.closePath(); };
    for (let i = 0; i < 4; i++) {
      const x = 16 + i * 44, on = LCD_SEG[text[i]] || '';
      for (const s of 'abcdefg') {
        c.beginPath();
        if (s === 'a') hbar(x + 2, y0, w - 4); else if (s === 'g') hbar(x + 2, y0 + h / 2 - t / 2, w - 4); else if (s === 'd') hbar(x + 2, y0 + h - t, w - 4);
        else if (s === 'f') vbar(x, y0 + 2, h / 2 - 2); else if (s === 'b') vbar(x + w - t, y0 + 2, h / 2 - 2); else if (s === 'e') vbar(x, y0 + h / 2, h / 2 - 2); else vbar(x + w - t, y0 + h / 2, h / 2 - 2);
        c.fillStyle = on.includes(s) ? lit : unlit; c.fill();
      }
    }
    c.fillStyle = lit; // (the unit: a small "m" of bars, like the digits)
    for (const x of [204, 216, 228]) c.fillRect(x, y0 + h * 0.44, 5, h * 0.56);
    c.fillRect(204, y0 + h * 0.44, 29, 5);
  }
  // the text a range readout shows for a range in metres (null: nothing in reach)
  const rangeText = (r: number | null) => (r == null ? '----' : String(Math.min(9999, Math.round(r))).padStart(4, ' '));
  // the point of impact, where the next round strikes at a range, is one cell lit red on a coarse grid of faint grey cells (a cell is this many mils: the marker snaps from cell to cell)
  const POI_CELL = 0.5, POI_FAR = 560;
  // windage marks (every scope over 4×: docs/level-data.md "Wind"): a mark every WIND_STEP mil (a computer's cell), a longer one every WIND_MAJOR of them, out to WIND_MAX mil
  const WIND_STEP = POI_CELL, WIND_MAJOR = 5, WIND_MAX = 10;
  const PIP_VS = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }';
  const PIP_FS = TONE + `
    uniform sampler2D map; uniform float live; uniform vec2 eye; uniform int ret; uniform vec3 illum;
    uniform int calc; uniform sampler2D dmap; uniform vec3 poi; // (a ballistic computer: its readout's picture; the marker's cell, in cells from the middle, and whether there is one)
    uniform sampler2D rmap; uniform float pmil; // (a first-focal-plane reticle: its picture, and how much of the lens's radius a mil is at this power)
    varying vec2 vUv;
    float seg(vec2 p, vec2 a, vec2 b) { vec2 pa = p - a, ba = b - a; float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0); return length(pa - ba * h); }
    float ink(float d, float w) { float aa = fwidth(d) * 0.75; return 1.0 - smoothstep(w - aa, w + aa, d); }
    // windage marks on the horizontal wire, in mils (pm: a mil's share of the lens's radius, so they're true where the scope's
    // marks are): a tick under the wire every ${WIND_STEP} mil (the computer's cells), longer every ${WIND_STEP * WIND_MAJOR} mil, out to
    // ${WIND_MAX} mil each way, faded out when they'd crowd (a low power on a first focal plane); none inside the wire's gap (gap)
    float windage(vec2 p, float pm, float w, float gap) {
      float s = ${WIND_STEP.toFixed(2)} * pm, k = floor(p.x / s + 0.5), ak = abs(k), big = step(abs(mod(k, ${WIND_MAJOR.toFixed(1)})), 0.5);
      if (ak < 0.5 || ak * ${WIND_STEP.toFixed(2)} > ${WIND_MAX.toFixed(1)} + 0.01 || abs(k * s) < gap) return 0.0;
      float h = (big > 0.5 ? 0.7 : 0.3) * pm;
      return ink(seg(p, vec2(k * s, 0.0), vec2(k * s, -h)), w) * smoothstep(0.008, 0.02, s) * mix(0.85, 1.0, big);
    }
    void main() {
      vec2 p = vUv * 2.0 - 1.0; float r = length(p);
      vec3 img = bpTone(texture2D(map, vUv).rgb); // (the scene through it, rolled off as the screen's is: js/render.ts)
      float black = 0.0, glow = 0.0;
      if (ret == 0) { // duplex crosshair: fine wires in the middle, heavy posts outside
        float tw = abs(p.x) > 0.42 ? 0.026 : 0.0045, th = abs(p.y) > 0.42 ? 0.026 : 0.0045;
        black = max(ink(abs(p.y), tw), ink(abs(p.x), th));
      } else if (ret == 1) { // illuminated chevron over a bullet-drop post
        glow = max(ink(seg(p, vec2(0.0), vec2(-0.085, -0.1)), 0.011), ink(seg(p, vec2(0.0), vec2(0.085, -0.1)), 0.011));
        black = ink(seg(p, vec2(0.0, -0.15), vec2(0.0, -0.78)), 0.005);
        for (int i = 1; i < 5; i++) { float y = -0.15 - float(i) * 0.13, w = 0.075 - float(i) * 0.012; black = max(black, ink(seg(p, vec2(-w, y), vec2(w, y)), 0.0045)); }
      } else if (ret == 3) { // a red dot, magnified
        glow = ink(r, 0.035);
      } else if (ret == 4) { // a holographic or circle-dot ring, magnified
        glow = max(ink(abs(r - 0.42), 0.012), ink(r, 0.03));
      } else if (ret == 5) { // the AUG's: a black ring, the target in it (its size: a man at 300 m)
        black = ink(abs(r - 0.13), 0.012);
      } else if (ret == 8) { // a ballistic computer scope's: fine duplex wires, a lit dot (the computer's marks are drawn below)
        float tw = abs(p.x) > 0.5 ? 0.02 : 0.0035, th = abs(p.y) > 0.5 ? 0.02 : 0.0035;
        black = max(ink(abs(p.y), tw), ink(abs(p.x), th)) * step(0.025, max(abs(p.x), abs(p.y)));
        black = max(black, windage(p, pmil, 0.003, 0.025) * step(abs(p.x), 0.5)); // (windage ticks along the fine wire, under it)
        glow = ink(r, 0.012);
      } else if (ret >= 6) { // drawn in mils, looked up in mils: it grows with the picture (a second focal plane: pmil is held at its true power)
        float rr = ret == 7 ? ${RANGE_R.toFixed(1)} : ${BDC_R.toFixed(1)};
        if (ret == 7) { black = max(ink(abs(p.y), 0.0035), ink(abs(p.x), 0.0035)); glow = ink(r, 0.012); } // (fine wires across the lens, a lit dot)
        vec2 uv = 0.5 + p / pmil / (2.0 * rr);
        if (uv.x > 0.0 && uv.y > 0.0 && uv.x < 1.0 && uv.y < 1.0) { vec4 t = texture2D(rmap, uv); black = max(black, t.a * (1.0 - t.r)); glow = max(glow, t.a * mix(ret == 7 ? 0.14 : 0.3, 1.0, t.r)); } // (red: lit; the rest etched, and faintly lit, to be read in the dark)
      } else { // illuminated circle-dot with a gapped crosshair
        glow = max(ink(abs(r - 0.2), 0.006), ink(r, 0.018));
        float tw = abs(p.x) > 0.55 ? 0.022 : 0.0035, th = abs(p.y) > 0.55 ? 0.022 : 0.0035;
        black = max(ink(abs(p.y), tw), ink(abs(p.x), th)) * step(0.3, max(abs(p.x), abs(p.y)));
      }
      vec3 col = img * (1.0 - black * 0.94) + illum * glow * 1.5;
      if (calc > 0) { // the range readout, low on the right: a dark panel with a green seven-segment LCD
        vec2 u = (p - vec2(0.22, -0.62)) / vec2(0.38, 0.10);
        if (u.x > 0.0 && u.y > 0.0 && u.x < 1.0 && u.y < 1.0) { float a = texture2D(dmap, u).a; col = mix(col, vec3(0.01, 0.03, 0.02), 0.72); col += vec3(0.25, 1.0, 0.3) * a * 1.3; }
      }
      if (calc > 1) { // the point of impact: a coarse LCD grid (cells of ${POI_CELL} mil) over the whole picture, every cell a faint translucent grey, and the one cell the round will strike lit red
        vec2 q = p / pmil / ${POI_CELL.toFixed(2)} + 0.5, c = floor(q), f = fract(q), dd = abs(c - poi.xy);
        vec2 aa = fwidth(q) * 0.75, e = smoothstep(vec2(0.09), vec2(0.09) + aa, f) * (1.0 - smoothstep(vec2(0.91) - aa, vec2(0.91), f));
        float cell = e.x * e.y, lit = poi.z > 0.5 ? step(dd.x, 0.5) * step(dd.y, 0.5) : 0.0;
        col = mix(col, vec3(0.5), cell * 0.07 * (1.0 - lit));
        col = mix(col, vec3(1.0, 0.08, 0.05) * 1.6, cell * lit * 0.85);
      }
      col *= (1.0 - smoothstep(0.7, 1.0, length(p - eye))) * smoothstep(1.0, 0.9, r);
      vec3 glass = vec3(0.025, 0.04, 0.055) + vec3(0.1, 0.12, 0.18) * pow(max(0.0, 1.0 - length(p - vec2(-0.35, 0.4))), 3.0);
      glass = pow(glass, vec3(2.2)); // (sRGB, as written: to linear)
      gl_FragColor = linearToOutputTexel(vec4(mix(glass, col, live), 1.0));
    }`;
  function pipLens(g: THREE.Object3D, o: VmPip, def: any) {
    const reticle = def.reticle || 'cross';
    if (reticle === 'thermal') return thermalLens(g, o, def);
    const mat = new T.ShaderMaterial({
      uniforms: { map: { value: R.pipTexture() }, live: { value: 0 }, eye: { value: new T.Vector2() }, ret: { value: PIP_RETICLE[reticle] || 0 }, illum: { value: new T.Color(PIP_ILLUM[reticle] || 0) }, rmap: { value: reticle === 'bdc' ? bdcTex(def) : reticle === 'range' ? rangeTex(rangeHolds(def, { def, clicks: 0, ammo: ballFor(calOf(def)) }).holds) : null }, pmil: { value: 1 }, calc: { value: def.calc || 0 }, dmap: { value: null }, poi: { value: new T.Vector3() } },
      vertexShader: PIP_VS, fragmentShader: PIP_FS, toneMapped: false, // (it rolls off the picture itself: bpTone)
    });
    mat.userData.bevy = 'pip'; // (?gfx=bevy draws it as its own port: js/bevyview.ts pipMat, wasm/bevyrender/src/sh.wesl's pip program)
    const disk = new T.Mesh(new T.CircleGeometry(o.r, 48), mat);
    const parent = typeof o.parent === 'string' ? g.getObjectByName(o.parent) : o.parent;
    if (parent) { // (a magnifier's lens swings with it: put on its part, where it is in the gun at rest)
      if (Array.isArray(o.pos)) { // ([f, y, x] in the gun's frame, as the bake writes it: tools/models/recipes.ts info.pip.pos; into the part's own frame, the magnifier in line)
        g.updateMatrixWorld(true);
        disk.position.copy(parent.worldToLocal(g.localToWorld(new T.Vector3(o.pos[2] || 0, o.pos[1], -o.pos[0]))));
      } else disk.position.copy(o.pos!);
      parent.add(disk);
    }
    else { disk.position.set(0, o.y, -o.f); g.add(disk); }
    let sig = '';
    // a ballistic computer (def.calc: 1 a rangefinder's readout only, 2 with the point-of-impact marker): a few times a second it asks range() how far it is to what's under the crosshair, paints it and, from the
    // flight of the round that fires next (the holdover marks' own sums), puts the marker where that round arrives at that range (below the crosshair, in mils;
    // and to the side the wind carries it)
    let lcd: CanvasRenderingContext2D | null = null, lcdTex: any = null, lcdT = 0, lcdText = '', pathK = '', path: { h: number; lag: number }[] = [];
    if (def.calc) {
      const cv = document.createElement('canvas'); cv.width = LCD_W; cv.height = LCD_H; lcd = cv.getContext('2d');
      lcdTex = Dyn.tex(new T.CanvasTexture(cv)); mat.uniforms.dmap.value = lcdTex; paintLcd(lcd!, '----'); lcdText = '----';
    }
    const calcStep = (w: any, range: () => number | null) => {
      const now = performance.now();
      if (now - lcdT < 200) return;
      lcdT = now;
      const r = range(), text = rangeText(r);
      if (text !== lcdText) { lcdText = text; paintLcd(lcd!, text); lcdTex.needsUpdate = true; }
      const poi = mat.uniforms.poi.value;
      if (def.calc < 2 || r == null || r < 1) { poi.z = 0; return; }
      const { cdef, am } = nextRound(def, w), k = `${cdef.id}|${am}|${w.clicks || 0}`;
      if (k !== pathK) { pathK = k; path = flight(cdef, am, boreTip({ def: cdef, clicks: w.clicks || 0 }), POI_FAR); }
      const q = path[Math.round(r)]; // (past the round's reach there is no impact to show)
      if (!q) { poi.z = 0; return; }
      // and off sideways with the wind (js/wind.ts: the level's, as the host last said): the crosswind across the line of sight
      // times the round's lag time at that range (flight's lag; js/sim.ts windStep), by how much of the way there is out in
      // it (eight points along the line: from a room out through a window, only the part outside; into a room, none of it)
      let side = 0;
      if (Wind && Wind.mean && q.lag) {
        const cam = R.scopeCam || R.camera, f = cam.getWorldDirection(new T.Vector3()), o = cam.getWorldPosition(new T.Vector3()), wv = Wind.vec(), rl = Math.hypot(f.x, f.z), map = ReplayEnv.Game && ReplayEnv.Game.map;
        let out = 0;
        for (let i = 0; i < 8; i++) { const s = r * (i + 0.5) / 8; if (Sim.windy(map, o.x + f.x * s, o.y + f.y * s, o.z + f.z * s)) out++; }
        if (out && rl > 1e-3) side = ((wv.x * -f.z + wv.z * f.x) / rl) * q.lag * out / 8; // (metres to the right: the wind's part along the right of the line, -f.z, f.x)
      }
      poi.set(Math.round(((side / r) * 1000) / POI_CELL), Math.round(((q.h / r) * 1000) / POI_CELL), 1);
    };
    // the range-finding reticle's holdover marks follow the weapon in the hands: called each frame with it; they are rebuilt when its round or its zero changes
    const sync = (w: any, range?: () => number | null) => {
      if (!w) return;
      if (def.calc && range) calcStep(w, range);
      if (reticle !== 'range') return;
      const k = `${(chambered(w.def) && w.chamber) || (w.tube && w.tube[w.tube.length - 1]) || w.ammo}|${w.clicks || 0}`;
      if (k === sig) return;
      sig = k; mat.uniforms.rmap.value = rangeTex(rangeHolds(def, w).holds);
    };
    return { disk, r: o.r, mat, mag: def.magnif || 4, fp: def.fp as string | undefined, fpMag: (def.fpMag || def.magnif || 4) as number, sync };
  }

  // A digital thermal sight's eyepiece (op.th.0): a screen, not a lens. js/render.ts _renderPip draws its sensor's picture
  // (heat: _heatPass, from the sight along its axis at its widest), and this shows it (NV.thermalMaterial, js/nightvision.ts): zoomed in digitally
  // to the power it's set to (the sensor's pixels growing as it does), in the palette picked (w.thPal: T or the comms wheel),
  // with its reticle and a readout of the power, the palette and the battery painted on a canvas over it.
  const TH_PAL = ['WH', 'BH', 'IRON'];
  function thermalLens(g: THREE.Object3D, o: VmPip, def: any) {
    const cv = document.createElement('canvas'); cv.width = cv.height = 256;
    const osd = Dyn.tex(new T.CanvasTexture(cv)), mat = NV.thermalMaterial(osd), cx = cv.getContext('2d')!;
    const disk = new T.Mesh(new T.CircleGeometry(o.r, 48), mat);
    disk.position.set(0, o.y, -o.f); g.add(disk);
    const L = def.magLevels || [def.magnif || 2], pip = { disk, r: o.r, mat, mag: L[0], mag0: L[0], fp: undefined as string | undefined, fpMag: L[0], thermal: true, heatRT: null as THREE.WebGLRenderTarget | null, sync: (w: any) => {} };
    let shown = '';
    pip.sync = (w: any) => {
      const pal = (w && w.thPal) || 0, k = `${pip.mag}|${pal}`;
      mat.uniforms.pal.value = pal; mat.uniforms.zoom.value = pip.mag / pip.mag0;
      if (k === shown) return;
      shown = k;
      cx.clearRect(0, 0, 256, 256); cx.font = 'bold 14px monospace'; cx.fillStyle = 'rgba(230,240,255,0.92)'; cx.textBaseline = 'top';
      cx.textAlign = 'left'; cx.fillText(`${pip.mag.toFixed(1)}×`, 58, 48);
      cx.textAlign = 'right'; cx.fillText(TH_PAL[pal], 198, 48);
      cx.strokeStyle = 'rgba(230,240,255,0.92)'; cx.lineWidth = 2; cx.strokeRect(160, 200, 30, 13); cx.fillRect(190, 204, 3, 5); for (let i = 0; i < 3; i++) cx.fillRect(163 + i * 9, 203, 7, 7); // (the battery, three bars of four)
      cx.textAlign = 'left'; cx.font = '10px monospace'; cx.fillText('NJ TS-35', 80, 202);
      osd.needsUpdate = true;
    };
    return pip;
  }

  // ---------------------------------------------------------------- display surfaces
  // A mesh named display_<name> (extras.display { width, height }, with UVs) is a surface the game paints at runtime: it gets a
  // canvas of that size, a CanvasTexture on it, and a material that shows the texture (the model's own material is replaced).
  // The painter keeps the surface (root.userData.displays[name], or surfaces(group)) and draws on its ctx, then sets tex.needsUpdate.
  function surfaces(group: THREE.Object3D): Record<string, VmSurface> {
    const out: Record<string, VmSurface> = {};
    group.traverse((o: any) => {
      if (!o.isMesh || !o.name.startsWith('display_')) return;
      const d = o.userData.display || {}, width = d.width || 128, height = d.height || 32;
      const canvas = document.createElement('canvas');
      canvas.width = width; canvas.height = height;
      const tex = Dyn.tex(new T.CanvasTexture(canvas));
      o.material = new T.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false });
      out[o.name.slice('display_'.length)] = { mesh: o, canvas, ctx: canvas.getContext('2d')!, tex, width, height };
    });
    return out;
  }

  // The rounds-left display (display_ammo) of a gun of several barrels: one row per barrel, in info.muzzles order (v runs from the shooter's end away, so the first barrel is the top
  // row of the canvas), one pip per round across it, lit while the round remains. left: rounds left per barrel; per: a full barrel's. Redraws only when it changed.
  function paintAmmo(s: VmSurface, left: number[], per: number) {
    const sig = left.join(',') + '/' + per;
    if ((s as any).sig === sig) return;
    (s as any).sig = sig;
    const c = s.ctx, W = s.width, H = s.height, rows = left.length, rh = H / rows, pw = W / per;
    c.fillStyle = '#04100c'; c.fillRect(0, 0, W, H);
    for (let r = 0; r < rows; r++) for (let j = 0; j < per; j++) {
      const on = j < left[r], x = j * pw + pw * 0.5, y = r * rh + rh * 0.5, rad = Math.min(pw, rh) * 0.34;
      c.fillStyle = on ? (left[r] <= 2 ? '#ffb040' : '#5dffc8') : '#0c2a22';
      c.beginPath(); c.arc(x, y, rad, 0, Math.PI * 2); c.fill();
    }
    s.tex.needsUpdate = true;
  }

  // A rail ballistic computer's own readout (display_range, on the module's back: tools/models/recipes.ts tactical 'bcomp'): the scope's seven-segment LCD, green on
  // the dark glass, across the surface's canvas (a squarer glass than the scope's panel: taller digits). text: four characters, as calcStep makes them ('----' for no
  // reading). Repaints only when it changed.
  function paintRange(s: VmSurface, text: string) {
    if ((s as any).sig === text) return;
    (s as any).sig = text;
    const c = s.ctx, k = s.width / LCD_W;
    c.setTransform(k, 0, 0, k, 0, 0);
    paintLcd(c, text, '#8dffa8', 'rgba(141,255,168,0.09)', '#06110b', s.height / k);
    c.setTransform(1, 0, 0, 1, 0, 0);
    s.tex.needsUpdate = true;
  }
  // ---------------------------------------------------------------- the first-person gun
  // models: one per gun in the hands (two for an akimbo pair), each already built and decorated
  function assemble(def: any, models: VmModel[]) {
    const root = new T.Group();
    let info0: VmModel['info'] | null = null, pip: ReturnType<typeof pipLens> | null = null;
    const dials: THREE.Group[] = [], flashes: THREE.Mesh[] = [], holders: { holder: THREE.Group; info: VmModel['info']; side: number }[] = [], displays: Record<string, VmSurface> = {};
    const guns = def.akimbo ? [-1, 1] : [1];
    guns.forEach((side, i) => {
      const m = models[i], g = m.group, info = m.info;
      const rf = m.reflex || info.reflex, pp = m.pip || info.pip;
      if (rf) reflex(g, rf);
      if (pp && !pip) pip = pipLens(g, pp, def);
      Object.assign(displays, surfaces(g));
      if (!info0) info0 = info;
      const holder = new T.Group();
      holder.add(g);
      if (info.modeDial && !(info.anim && info.anim.dial)) { // a fire-mode dial the model has no turning part for (no part_dial): a marker on its face, turned with the mode
        const md = info.modeDial, piv = new T.Group(), mk = new T.Mesh(new T.BoxGeometry(0.0006, 0.0045, 0.0014), new T.MeshBasicMaterial({ color: 0xffd36a }));
        piv.position.set(md.at[2] + (md.axis[2] < 0 ? -0.0011 : 0.0011), md.at[1], -md.at[0]); mk.position.y = 0.0047; piv.add(mk); g.add(piv);
        piv.userData.axis = new T.Vector3(md.axis[2], md.axis[1], -md.axis[0]).normalize(); dials.push(piv);
      }
      if (def.akimbo) holder.position.x = side * 0.13;
      holders.push({ holder, info, side });
      for (const [f, y, x] of info.muzzles) {
        const fl = flash(def.tracer || 0xffc070);
        fl.position.set(x, y, -f - 0.04);
        holder.add(fl);
        flashes.push(fl);
      }
      root.add(holder);
    });
    const info = info0!;
    // Aim-down-sights puts the sight's rear at eye-relief distance straight ahead of the camera.
    // where your eye is along the gun when you aim: the sight's eye relief behind it, or (a bullpup, info.cheek) your
    // cheek on the stock's comb, the sight wherever it is on the rail in front of it
    const adsZ = info.cheek != null && info.cheek <= info.fSight - 0.03 ? info.cheek : info.fSight - info.relief;
    const ads = def.akimbo ? new T.Vector3(0, -0.12, -0.36) : new T.Vector3(0, -info.sy, adsZ);
    // hip: lower-right and well forward of the eye, so the optic doesn't fill the screen
    const hip = def.akimbo ? new T.Vector3(0, -0.15, -0.34) : info.pistol ? new T.Vector3(0.1, -0.1 - info.sy, -0.32) : new T.Vector3(0.1, -0.1 - info.sy * 0.6, adsZ - 0.1);
    root.userData = { flash: flashes[0], flashes, dial: dials[0] || null, sightY: info.sy, hip, ads, anim: info.anim, info, holders, pip };
    if (Object.keys(displays).length) root.userData.displays = displays;
    VMAnim.prepare(root, def); // arms, reload and inspect animation (js/vmanim.ts), bound to the parts by js/gunrig.ts
    return root;
  }

  // ---------------------------------------------------------------- third-person world model (merged, cached by the caller)
  function merge(group: THREE.Object3D) {
    group.updateMatrixWorld(true);
    const byMat = new Map<THREE.Material, THREE.BufferGeometry[]>();
    group.traverse((o: any) => {
      if (!o.isMesh) return;
      const geo = o.geometry.clone();   // (indexed kept indexed: un-indexing gave every triangle three vertices of its own)
      // (a model read from a file may have its positions and normals quantised: 16-bit and 8-bit integers, normalised; the merge is in floats)
      for (const name of ['position', 'normal']) {
        const a = geo.attributes[name] as THREE.BufferAttribute;
        if (a.array instanceof Float32Array && !a.normalized) continue;
        const f = new Float32Array(a.count * a.itemSize);
        for (let i = 0; i < a.count; i++) { f[i * 3] = a.getX(i); f[i * 3 + 1] = a.getY(i); f[i * 3 + 2] = a.getZ(i); }
        geo.setAttribute(name, new T.BufferAttribute(f, 3));
      }
      geo.applyMatrix4(o.matrixWorld);
      for (const name of Object.keys(geo.attributes)) if (name !== 'position' && name !== 'normal' && name !== 'aOcc') geo.deleteAttribute(name); // (aOcc: js/gunao.ts)
      if (!byMat.has(o.material)) byMat.set(o.material, []);
      byMat.get(o.material)!.push(geo);
    });
    const out = [];
    for (const [material, geos] of byMat) {
      let n = 0;
      geos.forEach((gg) => (n += gg.attributes.position.count));
      const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), occ = geos.some((gg) => gg.attributes.aOcc) ? new Float32Array(n) : null;
      let off = 0;
      let ni = 0;
      geos.forEach((gg) => (ni += gg.index ? gg.index.count : gg.attributes.position.count));
      const idx = n > 65535 ? new Uint32Array(ni) : new Uint16Array(ni);
      let io = 0;
      for (const gg of geos) {
        pos.set((gg.attributes.position as THREE.BufferAttribute).array, off * 3); nor.set((gg.attributes.normal as THREE.BufferAttribute).array, off * 3); if (occ && gg.attributes.aOcc) occ.set((gg.attributes.aOcc as THREE.BufferAttribute).array, off);
        const c = gg.attributes.position.count;
        if (gg.index) { const a = gg.index.array; for (let i = 0; i < a.length; i++) idx[io++] = a[i] + off; } else for (let i = 0; i < c; i++) idx[io++] = i + off;
        off += c; gg.dispose();
      }
      const bg = new T.BufferGeometry();
      bg.setAttribute('position', new T.BufferAttribute(pos, 3));
      bg.setAttribute('normal', new T.BufferAttribute(nor, 3));
      if (occ) bg.setAttribute('aOcc', new T.BufferAttribute(occ, 1));
      bg.setIndex(new T.BufferAttribute(idx, 1));
      bg.computeBoundingSphere();
      out.push({ geometry: bg, material });
    }
    group.traverse((o: any) => o.geometry && o.geometry.dispose());
    return out;
  }

  // (its magazine merged on its own, centred on itself, so a rig can take it off the gun and hold it: a reload,
  // a magazine check. g.userData.mag: the magazine's group; magHome: where it sits on the gun.)
  type Merged = { geometry: THREE.BufferGeometry; material: THREE.Material }[];
  interface WorldProto { meshes: Merged; info: any; mag: { meshes: Merged; home: THREE.Vector3 } | null; handle: { meshes: Merged; home: THREE.Vector3 } | null; catch: { meshes: Merged; home: THREE.Vector3 } | null; xb: Record<string, Merged> | null; legs: { meshes: Merged; home: THREE.Vector3; leg: { deploy: number[] } }[] }
  // NOTE: takes the model apart (the magazine, bolt, strings and legs are taken off the group): hand it one you are done with
  function worldProto(group: THREE.Object3D, info: any): WorldProto {
    let mag = null;
    const mn = info.anim && info.anim.mag;
    if (mn && mn.parent && !info.magTop) {
      group.updateMatrixWorld(true);
      const mw = mn.matrixWorld.clone(), solo = new T.Group();
      mn.parent.remove(mn);
      solo.add(mn); mw.decompose(mn.position, mn.quaternion, mn.scale);
      const meshes = merge(solo), box = new T.Box3();
      for (const m of meshes) { m.geometry.computeBoundingBox(); box.union(m.geometry.boundingBox!); }
      const c = box.getCenter(new T.Vector3());
      for (const m of meshes) m.geometry.translate(-c.x, -c.y, -c.z);
      mag = { meshes, home: c };
    }
    // (a cocking handle that turns up to lock the bolt open, info.handle.lock, on its own about its pivot on the tube's axis: the slap reload's hand takes it, js/rig.ts)
    let handle = null;
    const hn = info.anim && info.anim.handle;
    if (hn && hn.parent && info.handle && info.handle.lock) {
      group.updateMatrixWorld(true);
      const hw = hn.matrixWorld.clone(), solo = new T.Group();
      hn.parent.remove(hn);
      solo.add(hn); hw.decompose(hn.position, hn.quaternion, hn.scale);
      const meshes = merge(solo), home = hn.position.clone();
      for (const m of meshes) m.geometry.translate(-home.x, -home.y, -home.z);
      handle = { meshes, home };
    }
    // (the bolt catch, on its own about its pivot pin: the third-person rig turns it up while the gun is held open on an empty magazine, js/rig.ts)
    let catchP = null;
    const cn = info.anim && info.anim.catch;
    if (cn && cn.parent) {
      group.updateMatrixWorld(true);
      const cw = cn.matrixWorld.clone(), solo = new T.Group();
      cn.parent.remove(cn);
      solo.add(cn); cw.decompose(cn.position, cn.quaternion, cn.scale);
      const meshes = merge(solo), home = cn.position.clone();
      for (const m of meshes) m.geometry.translate(-home.x, -home.y, -home.z);
      catchP = { meshes, home };
    }
    // (a crossbow's bolt and its two strings, kept as groups of their own: the bolt's gone once it's shot, the string's
    // forward until it's cocked. Merged on their own, each in place; setLoaded)
    const xb: any = {};
    group.updateMatrixWorld(true);
    for (const [key, name] of [['bolt', 'quarrel'], ['cocked', 'stringCocked'], ['slack', 'stringSlack']]) {
      const n = info.anim && info.anim[name];
      if (!n || !n.parent) continue;
      const solo = new T.Group();
      n.parent.remove(n); solo.add(n); n.visible = true;
      xb[key] = merge(solo);
    }
    // (a bipod's legs, each on its own about its hinge, so they swing down: js/rig.ts. The legs are the children of part_bipod that carry extras.leg)
    group.updateMatrixWorld(true);
    const bn = info.anim && info.anim.bipod;
    const legs = (bn ? bn.children.filter((l: any) => l.userData.leg) : []).map((l: any) => {
      const home = new T.Vector3().setFromMatrixPosition(l.matrixWorld), solo = new T.Group();
      l.parent.remove(l); l.position.set(0, 0, 0); solo.add(l);
      return { meshes: merge(solo), home, leg: l.userData.leg };
    });
    return { meshes: merge(group), info, mag, handle, catch: catchP, xb: xb.bolt ? xb : null, legs };
  }
  // ---- the world gun's levels of detail: a mesh of an instance draws the level its distance asks for.
  // The bake makes each level for a distance (tools/model_lod.mjs LODS: half a pixel of error there, on the game's 75 degree view 1080
  // pixels tall). The distance is taken through the camera that draws it: a narrower view (a
  // scope) or a taller screen brings it nearer. A mesh asks as it is drawn (onBeforeRender) and changes on the next frame, to the nearest
  // level any camera of the frame asked for; going back to a finer level waits until it is 8 % inside the distance, so a gun at a boundary
  // doesn't flicker.
  // WORLD_LOD_STEPS: which level is drawn from which distance (m), nearest first; nearer than the first it is level 1. The default is level 2
  // from 4 m (nearer than the 10 m the bake made it for: it holds up, and level 1 is for a gun you are standing over) and level 3 from the
  // 40 m it was made for (nearer, its missing small parts show). ?lod=<m>:<level>,<m>:<level> in the page's address tries another
  // plan without a bake: ?lod=8:3 goes straight from level 1 to level 3 at 8 m; ?lod=0:1 is level 1 everywhere.
  const WORLD_LOD_STEPS: [number, number][] = (() => {
    const def: [number, number][] = [[4, 2], [40, 3]];
    try {
      const q = new URLSearchParams(location.search).get('lod'); if (!q) return def;
      const st = q.split(',').map((x) => x.split(':').map(Number) as [number, number]).filter((x) => x.length === 2 && x[0] >= 0 && x[1] >= 1 && x[1] <= 3).sort((a, b) => a[0] - b[0]);
      return st.length ? st : def;
    } catch (e) { return def; }
  })();
  const WORLD_LOD_FROM = WORLD_LOD_STEPS.map((x) => x[0]), LOD_REF = 1080 / Math.tan((75 * Math.PI) / 360), _lodP = new T.Vector3(), _lodC = new T.Vector3(), _lodV = new T.Vector4();
  /** level: the one drawn (1..3); step: how many of WORLD_LOD_STEPS have been passed. */
  interface LodState { geos: THREE.BufferGeometry[]; cur: number; level: number; frame: number; min: number }
  // (a frame: the page's, one animation frame, not the renderer's render.frame, which counts every render: the door camera's, a probe's
  // capture, each a 'frame' of its own, and a gun nearer or farther in them changed level and back between them: it flickered)
  // (counted by js/render.ts render, once a frame it draws: nextFrame)
  let tick = 0;
  const nextFrame = () => { tick++; };
  function lodBefore(this: THREE.Mesh, renderer: { getCurrentViewport(v: THREE.Vector4): THREE.Vector4 }, _scene: THREE.Scene, camera: THREE.Camera, _geo?: THREE.BufferGeometry, mat?: THREE.Material) {
    if (mat && ((mat as any).isMeshDepthMaterial || (mat as any).isMeshDistanceMaterial)) return; // (a light's shadow pass: not a view of it, and a weapon light close by had it at its finest)
    const u = this.userData.lod as LodState, f = tick;
    if (u.frame !== f) {
      if (u.frame >= 0 && u.min < Infinity) {
        let want = 0; while (want < WORLD_LOD_FROM.length && u.min >= WORLD_LOD_FROM[want] * (want < u.cur ? 0.92 : 1)) want++;
        if (want !== u.cur) { u.cur = want; u.level = Math.min(want ? WORLD_LOD_STEPS[want - 1][1] : 1, u.geos.length); this.geometry = u.geos[u.level - 1]; }
      }
      u.frame = f; u.min = Infinity;
    }
    let d = 0;
    if ((camera as THREE.PerspectiveCamera).isPerspectiveCamera) {
      // (how far it would be on the reference view for the same size on screen: the projection's scale times the view's height in pixels)
      const h = renderer.getCurrentViewport(_lodV).w || 1080;
      d = _lodP.setFromMatrixPosition(this.matrixWorld).distanceTo(_lodC.setFromMatrixPosition(camera.matrixWorld)) * LOD_REF / (camera.projectionMatrix.elements[5] * h);
    }
    if (d < u.min) u.min = d;
  }
  /** The lists of a proto's merged meshes by role, as worldInstance makes them. */
  const protoLists = (p: WorldProto): [string, Merged | null | undefined][] => [['', p.meshes], ['mag', p.mag && p.mag.meshes], ['handle', p.handle && p.handle.meshes], ['catch', p.catch && p.catch.meshes],
    ...Object.entries(p.xb || {}).map(([k, l]) => ['xb.' + k, l] as [string, Merged]), ...p.legs.map((l, i) => ['leg.' + i, l.meshes] as [string, Merged])];
  const lodOf = new WeakMap<THREE.BufferGeometry, THREE.BufferGeometry[]>();
  /** Gives a proto (level 1) its further levels (`far`: the protos of levels 2, 3...): every instance's meshes then change geometry by distance. A mesh a level has nothing for (its parts too small to draw there) keeps the level before's. */
  function worldLods(proto: WorldProto, far: WorldProto[]) {
    if (!far.length) return;
    const keyed = (p: WorldProto) => {
      const m = new Map<string, THREE.BufferGeometry>();
      for (const [role, list] of protoLists(p)) { const seen: Record<string, number> = {}; for (const e of list || []) { const k = role + '|' + (e.material.name || e.material.uuid); seen[k] = (seen[k] || 0) + 1; m.set(k + '|' + seen[k], e.geometry); } }
      return m;
    };
    const base = keyed(proto), fars = far.map(keyed);
    // (a magazine is centred on itself, and a level's box is not quite level 1's: its geometry moved to sit where level 1's does)
    far.forEach((fp) => { if (fp.mag && proto.mag) { const d = fp.mag.home.clone().sub(proto.mag.home); for (const e of fp.mag.meshes) e.geometry.translate(d.x, d.y, d.z); } });
    for (const [k, g] of base) { const geos = [g]; for (const fm of fars) geos.push(fm.get(k) || geos[geos.length - 1]); if (geos.some((x) => x !== g)) lodOf.set(g, geos); }
  }
  function lodInstance<X extends THREE.Object3D>(g: X): X {
    g.traverse((o: any) => { const geos = o.isMesh && lodOf.get(o.geometry); if (geos) { o.userData.lod = { geos, cur: 0, level: 1, frame: -1, min: Infinity } as LodState; FrameSteps.perView(o, (cam, r, mat) => lodBefore.call(o, r, null as any, cam, undefined, mat)); } });
    return g;
  }
  function worldInstance(proto: WorldProto) { return lodInstance(worldInstance0(proto)); }
  function worldInstance0(proto: WorldProto) {
    const g = new T.Group();
    for (const m of proto.meshes) g.add(new T.Mesh(m.geometry, m.material));
    if (proto.mag) {
      const mg = new T.Group();
      for (const m of proto.mag.meshes) mg.add(new T.Mesh(m.geometry, m.material));
      mg.position.copy(proto.mag.home);
      g.add(mg);
      g.userData.mag = mg; g.userData.magHome = proto.mag.home;
    }
    if (proto.handle) {
      const hg = new T.Group();
      for (const m of proto.handle.meshes) hg.add(new T.Mesh(m.geometry, m.material));
      hg.position.copy(proto.handle.home);
      g.add(hg);
      g.userData.handle = hg; g.userData.handleHome = proto.handle.home;
    }
    if (proto.catch) {
      const cg = new T.Group();
      for (const m of proto.catch.meshes) cg.add(new T.Mesh(m.geometry, m.material));
      cg.position.copy(proto.catch.home);
      g.add(cg);
      g.userData.catch = cg; g.userData.catchHome = proto.catch.home;
    }
    if (proto.xb) {
      g.userData.xb = {};
      for (const [key, list] of Object.entries(proto.xb)) {
        const sub = new T.Group();
        for (const m of list) sub.add(new T.Mesh(m.geometry, m.material));
        g.add(sub); g.userData.xb[key] = sub;
      }
      g.userData.xb.slack.visible = false;
    }
    if (proto.legs.length) { // (the bipod: a node whose children are the legs, each at its hinge with its extras.leg; GunRig.bipodPose turns them)
      const bp = new T.Group();
      for (const l of proto.legs) {
        const sub = new T.Group();
        for (const m of l.meshes) sub.add(new T.Mesh(m.geometry, m.material));
        sub.position.copy(l.home); sub.userData.leg = l.leg; bp.add(sub);
      }
      g.add(bp); g.userData.bipod = bp;
    }
    g.userData.info = proto.info;
    return g;
  }

  return { assemble, reflex, pipLens, flash, surfaces, paintAmmo, paintRange, rangeText, worldProto, worldInstance, worldLods, WORLD_LOD_STEPS, merge, nextFrame };
})();

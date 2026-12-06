'use strict';
import { Dyn } from './dynamic.js';
import { Audio } from './audio.js';
import { HUD } from './hud.js';
import { Level } from './level.js';
import { R as G_R } from './render.js';
import { ShipGen } from './shipgen.js';
import { ShipModel } from './shipmodel.js';
import { SpaceData } from './spacedata.js';
import { U } from './util.js';
import { Views } from './views.js';
import { Net } from './net.js';
import { RadarView } from './radarview.js';
import { Space } from './space.js';
import { Game } from './game.js';
import { Me } from './player.js';
// The space direction's panels (docs/space.md): the flight display (where she's going, how far in the right units, how
// long), the waypoints marked on the view, the mission's objective, the sensor station's deck plan, the hangar's missions
// board and shipyard, the light of a jump. All of it made here, on the page, the first time it's wanted.
export const SpaceUI = (() => {
  const SD = SpaceData, T = THREE;
  let made = false, nav: HTMLCanvasElement, navT = 0, hud: HTMLElement, brMsg: HTMLElement, top: HTMLElement, helm: HTMLElement, marks: HTMLElement, obj: HTMLElement, ops: HTMLElement, fl: HTMLElement, plan: HTMLCanvasElement, tab = 'missions', planT = 0;
  // the terminal's shipyard tab (buying ships, fitting hardpoints and bays): switched off for now; the terminal is the missions board
  // alone. (Its page below is kept: true brings the tab back.)
  const SHIPYARD = false;
  let board: ReturnType<typeof ShipModel.canvasTex> | null = null;
  const CSS = `
#spHud { position: fixed; inset: 0; z-index: 40; pointer-events: none; font: 500 12px var(--ui-font, system-ui, sans-serif); color: #d7e6f2; letter-spacing: 0.5px; }
#spHud.hidden, #spOps.hidden { display: none; }
#spTop { position: absolute; left: 50%; top: 96px; transform: translateX(-50%); padding: 5px 14px; background: rgba(6, 12, 18, 0.55); border: 1px solid rgba(120, 190, 230, 0.28); border-radius: 3px; text-align: center; white-space: nowrap; }
#spTop b { color: #8fd6ff; font-weight: 600; } #spTop .warn { color: #ffb040; }
#spHelm { position: absolute; left: 50%; bottom: 96px; transform: translateX(-50%); display: flex; gap: 22px; padding: 8px 18px; background: rgba(6, 12, 18, 0.6); border: 1px solid rgba(120, 190, 230, 0.3); border-radius: 3px; }
#spHelm div { text-align: center; } #spHelm small { display: block; color: #7f97a8; font-size: 10px; letter-spacing: 2px; } #spHelm span { font: 600 17px var(--ui-font, system-ui, sans-serif); color: #eaf6ff; }
#spHelm .bad span { color: #ff6a50; } #spHelm .cr span { color: #8fd6ff; }
.sp-mark { position: absolute; transform: translate(-50%, -50%); text-align: center; white-space: nowrap; text-shadow: 0 0 4px #000; }
.sp-mark i { display: block; width: 14px; height: 14px; margin: 0 auto 3px; border: 2px solid #8fd6ff; transform: rotate(45deg); box-sizing: border-box; }
.sp-mark.sel i { border-color: #ffd24a; box-shadow: 0 0 8px #ffd24a; } .sp-mark.sel { color: #ffe9a8; }
.sp-mark.off i { border-radius: 50%; transform: none; opacity: 0.8; } .sp-mark.trk i { border-radius: 50%; transform: none; width: 12px; height: 12px; } .sp-mark.trk { font-size: 12px; } .sp-mark.arcl { font-size: 11px; opacity: 0.55; } .sp-mark.tl i { width: 20px; height: 20px; border-style: dashed; } .sp-mark.tp i { width: 22px; height: 22px; border-width: 3px; box-shadow: 0 0 8px currentColor; } .sp-mark.tp { font-weight: 600; } .sp-mark small { display: block; color: #9fb4c4; font-size: 10px; }
#spObj { position: absolute; right: 18px; top: 150px; width: 250px; padding: 9px 12px; background: rgba(6, 12, 18, 0.55); border-left: 2px solid #8fd6ff; }
#spObj h4 { margin: 0 0 4px; font: 600 12px var(--ui-font, system-ui, sans-serif); letter-spacing: 2px; color: #8fd6ff; } #spObj p { margin: 3px 0; line-height: 1.35; }
#spObj .ok { color: #7dff9a; } #spObj .bad { color: #ff6a50; } #spObj .tm { font: 600 20px var(--ui-font, system-ui, sans-serif); color: #ffd24a; }
#spBr { position: absolute; left: 0; right: 0; top: 50%; height: 0; pointer-events: none; }
#spBr b { position: absolute; left: 50%; transform: translateX(-50%); color: #ff4a3a; font: 700 15px ui-monospace, Menlo, Consolas, monospace; letter-spacing: 3px; text-shadow: 0 0 6px rgba(255, 60, 40, 0.7), 0 0 2px #000; white-space: nowrap; }
#spBr .up { bottom: 70px; } #spBr .dn { top: 70px; } /* (over and under the middle of the view) */
#spNav { position: absolute; left: 18px; bottom: 214px; width: 288px; pointer-events: none; }
.sp-bore { position: absolute; width: 26px; height: 26px; margin: -13px 0 0 -13px; border: 1px solid rgba(143, 214, 255, 0.8); border-radius: 50%; } .sp-bore::after { content: ''; position: absolute; left: 11px; top: 11px; width: 2px; height: 2px; background: #8fd6ff; }
.sp-vel { position: absolute; width: 14px; height: 14px; margin: -7px 0 0 -7px; border: 2px solid #7dff9a; border-radius: 50%; box-sizing: border-box; }
#spPlan { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -54%); width: min(72vw, 900px); border: 1px solid rgba(120, 190, 230, 0.4); background: rgba(3, 8, 12, 0.82); }
#spFlash { position: fixed; inset: 0; z-index: 85; pointer-events: none; background: radial-gradient(circle, #fff 0%, #bfe2ff 45%, #4a8ad0 100%); opacity: 0; }
#spFlash.go { animation: spFlash 0.9s ease-out both; } @keyframes spFlash { 0% { opacity: 1; } 100% { opacity: 0; } }
#spOps { position: fixed; inset: 0; z-index: 60; display: flex; align-items: center; justify-content: center; background: rgba(2, 5, 8, 0.72); font: 400 13px var(--ui-font, system-ui, sans-serif); color: #d7e6f2; }
#spOps .box { width: min(1080px, 94vw); max-height: 90vh; overflow: auto; background: #0b1218; border: 1px solid #2c4658; border-radius: 4px; padding: 18px 22px; }
#spOps h2 { margin: 0; font: 600 18px var(--ui-font, system-ui, sans-serif); letter-spacing: 3px; color: #8fd6ff; } #spOps .hd { display: flex; align-items: center; gap: 16px; margin-bottom: 12px; }
#spOps .tabs button, #spOps button.b { background: #13222d; color: #d7e6f2; border: 1px solid #2c4658; border-radius: 3px; padding: 6px 14px; font: 500 12px var(--ui-font, system-ui, sans-serif); letter-spacing: 1px; cursor: pointer; }
#spOps .tabs button.on { background: #1d4258; border-color: #8fd6ff; } #spOps button.b:hover { border-color: #8fd6ff; } #spOps button.b[disabled] { opacity: 0.4; cursor: default; }
#spOps .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(310px, 1fr)); gap: 12px; }
#spOps .card { border: 1px solid #22394a; border-radius: 3px; padding: 11px 13px; background: #0e1820; display: flex; flex-direction: column; gap: 5px; }
#spOps .card.on { border-color: #ffd24a; background: #1a1c12; } #spOps .card.done { opacity: 0.5; }
#spOps .card h3 { margin: 0; font: 600 15px var(--ui-font, system-ui, sans-serif); color: #eaf6ff; } #spOps .card small { color: #8ea4b4; } #spOps .card p { margin: 0; line-height: 1.4; color: #b9cad6; }
#spOps .pay { color: #7dff9a; font-weight: 600; } #spOps .tag { display: inline-block; padding: 1px 7px; border-radius: 2px; background: #1d3444; color: #8fd6ff; font-size: 11px; letter-spacing: 1px; margin-right: 5px; }
#spOps .tag.r { background: #44201d; color: #ff9a8a; } #spOps .row { display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-top: 4px; } #spOps .foot { margin-top: 12px; color: #8ea4b4; display: flex; justify-content: space-between; }
#spOps select { background: #13222d; color: #d7e6f2; border: 1px solid #2c4658; padding: 4px 6px; border-radius: 3px; max-width: 100%; }
#veil.ftl .veil-shape, #veil.cloud .veil-shape { transform: none !important; animation: none !important; opacity: 0; transition: opacity 0.7s ease-in; }
#veil.ftl path, #veil.cloud path { animation: none !important; } #veil.ftl .veil-load, #veil.cloud .veil-load { display: none; }
#veil.ftl .veil-shape { fill: #061426; } #veil.cloud .veil-shape { fill: #c4ccd2; }
#veil.ftl.on .veil-shape, #veil.cloud.on .veil-shape { opacity: 1; } #veil.ftl.out .veil-shape, #veil.cloud.out .veil-shape { opacity: 0; transition: opacity 0.6s ease-out; }
#veil.ftl::before { content: ''; position: absolute; left: 50%; top: 50%; width: 160vmax; height: 160vmax; margin: -80vmax 0 0 -80vmax; opacity: 0; transition: opacity 0.5s;
  background: repeating-conic-gradient(from 0deg, rgba(190, 225, 255, 0) 0deg 2.2deg, rgba(190, 225, 255, 0.85) 2.5deg 2.8deg, rgba(190, 225, 255, 0) 3.2deg 7deg);
  -webkit-mask-image: radial-gradient(circle, transparent 0 5%, #000 40%); mask-image: radial-gradient(circle, transparent 0 5%, #000 40%); animation: spWarp 0.7s linear infinite; z-index: 1; will-change: transform; }
#veil.ftl::after { content: ''; position: absolute; inset: 0; background: radial-gradient(circle, rgba(255, 255, 255, 0.95) 0%, rgba(150, 205, 255, 0.5) 18%, rgba(20, 50, 100, 0) 55%); opacity: 0; transition: opacity 0.5s; z-index: 2; animation: spPulse 1.1s ease-in-out infinite alternate; will-change: transform; }
#veil.ftl.on::before { opacity: 0.9; } #veil.ftl.on::after { opacity: 1; }
#veil.cloud::before { content: ''; position: absolute; inset: -20%; opacity: 0; transition: opacity 0.6s; z-index: 1; will-change: transform; animation: spDrift 5s linear infinite;
  background: radial-gradient(ellipse 30% 22% at 30% 40%, rgba(255, 255, 255, 0.85), transparent), radial-gradient(ellipse 34% 20% at 70% 62%, rgba(255, 255, 255, 0.75), transparent), radial-gradient(ellipse 26% 18% at 52% 22%, rgba(235, 240, 245, 0.8), transparent); }
#veil.cloud.on::before { opacity: 1; }
@keyframes spWarp { from { transform: scale(1) rotate(0deg); } to { transform: scale(2.4) rotate(7deg); } }
@keyframes spPulse { from { transform: scale(0.9); } to { transform: scale(1.25); } }
@keyframes spDrift { from { transform: translate(8%, 6%); } to { transform: translate(-8%, -6%); } }`;
  function make() {
    if (made) return; made = true;
    const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    const el = (id: string, cls?: string, parent: HTMLElement = document.body) => { const e = document.createElement('div'); e.id = id; if (cls) e.className = cls; parent.appendChild(e); return e; };
    hud = el('spHud', 'hidden'); top = el('spTop', '', hud); helm = el('spHelm', '', hud); marks = el('spMarks', '', hud); obj = el('spObj', '', hud);
    brMsg = el('spBr', '', hud); brMsg.innerHTML = '<b class="up">BREACH ACTION CONTROL OVERRIDE</b><b class="dn">ACCELERATE FOR BREACH</b>'; brMsg.style.display = 'none';
    nav = document.createElement('canvas'); nav.id = 'spNav'; { const k = Math.min(3, Math.max(2, Math.ceil(window.devicePixelRatio || 1))); nav.width = 320 * k; nav.height = 200 * k; } hud.appendChild(nav); // (sharp: drawn at the screen's own pixels)
    plan = document.createElement('canvas'); plan.id = 'spPlan'; plan.width = 900; plan.height = 520; hud.appendChild(plan);
    fl = el('spFlash'); ops = el('spOps', 'hidden');
    ops.addEventListener('click', (e) => click(e.target as HTMLElement));
    ops.addEventListener('change', (e) => { const s = e.target as HTMLSelectElement; if (s.dataset.slot != null) fit(+s.dataset.slot, s.value || null); });
    window.addEventListener('keydown', (e) => { if (Space.S.uiOpen && (e.code === 'Escape' || e.code === 'KeyF' || e.code === 'Tab')) { e.preventDefault(); e.stopPropagation(); closeOps(); } }, true);
  }
  const S = () => Space.S;
  function show(on: boolean) { make(); hud.classList.toggle('hidden', !on); if (!on) closeOps(); }
  function flash(k = 1) { make(); fl.classList.remove('go'); void fl.offsetWidth; fl.style.animationDuration = 0.9 * k + 's'; fl.classList.add('go'); }

  // ------------------------------------------------------------------ the flight display
  const _v = new T.Vector3(), _q = new T.Quaternion();
  // The marks over the view are kept elements, not made again each frame: each frame's marks are laid over the ones there, in order,
  // each moved by its transform (no layout), its class, colour and contents written only when they've changed; those left over hidden.
  // (Writing the whole overlay as HTML every frame had the browser parse, style and lay it out again every frame.)
  type MkEl = HTMLDivElement & { _c?: string; _h?: string; _k?: string; _t?: string };
  const MK = { n: 0, els: [] as MkEl[], svg: null as SVGSVGElement | null, svgWH: '', ln: 0, lns: [] as SVGPolylineElement[] };
  function mark(cls: string, x: number, y: number, col: string, inner: string) {
    let e = MK.els[MK.n];
    if (!e) { e = document.createElement('div') as MkEl; e.style.left = '0'; e.style.top = '0'; marks.appendChild(e); MK.els.push(e); }
    MK.n++;
    if (e._c !== cls) { e._c = cls; e.className = cls; }
    if (e._k !== col) { e._k = col; e.style.color = col; }
    if (e._h !== inner) { e._h = inner; e.innerHTML = inner; }
    // (.sp-mark is centred on its point by its own translate(-50%, -50%), kept after the move; the bore and velocity rings by their margins)
    const t = `translate(${x.toFixed(0)}px,${y.toFixed(0)}px)${cls.startsWith('sp-mark') ? ' translate(-50%,-50%)' : ''}`;
    if (e._t !== t) { e._t = t; e.style.transform = t; }
    if (e.style.display) e.style.display = '';
  }
  function marksEnd() { for (let i = MK.n; i < MK.els.length; i++) { const e = MK.els[i]; if (e.style.display !== 'none') e.style.display = 'none'; } }
  // the contacts' arcs: one svg under the marks, its lines kept as the marks are (each one's points and colour written only when they've changed)
  type LnEl = SVGPolylineElement & { _p?: string; _k?: string };
  function arcLine(pts: string, col: string) {
    if (!MK.svg) { MK.svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); MK.svg.setAttribute('style', 'position:absolute;left:0;top:0;overflow:visible;pointer-events:none'); marks.prepend(MK.svg); }
    let e = MK.lns[MK.ln] as LnEl;
    if (!e) { e = document.createElementNS('http://www.w3.org/2000/svg', 'polyline') as LnEl; for (const [k, v] of [['fill', 'none'], ['stroke-opacity', '0.35'], ['stroke-width', '1.5'], ['stroke-linecap', 'round']]) e.setAttribute(k, v); MK.svg.appendChild(e); MK.lns.push(e); }
    MK.ln++;
    if (e._p !== pts) { e._p = pts; e.setAttribute('points', pts); }
    if (e._k !== col) { e._k = col; e.setAttribute('stroke', col); }
    if (e.style.display) e.style.display = '';
  }
  function arcsEnd(W: number, H: number) {
    for (let i = MK.ln; i < MK.lns.length; i++) { const e = MK.lns[i]; if (e.style.display !== 'none') e.style.display = 'none'; }
    if (!MK.svg) return;
    const wh = W + 'x' + H; if (MK.svgWH !== wh) { MK.svgWH = wh; MK.svg.setAttribute('width', '' + W); MK.svg.setAttribute('height', '' + H); }
  }
  // (an element's contents written only when they're not what it already holds)
  function setHTML(e: HTMLElement & { _h?: string }, h: string) { if (e._h !== h) { e._h = h; e.innerHTML = h; } }
  function update(dt: number) {
    const s = S(); if (!s.on || !made) return;
    hud.style.visibility = Game.invOpen || Game.shopOpen ? 'hidden' : ''; // (under the Tab screen and the shop, as the rest of the HUD is: #hud holds them, and this isn't in it)
    const seat = Space.mySeat(), flying = !s.docked || !!s.auto, aboard = Space.aboard(), wp = s.wps[s.tgt] && !s.wps[s.tgt].hide && !s.wps[s.tgt].unseen ? s.wps[s.tgt] : null;
    const vf = s.V.clone().sub(Space.beltV()), speed = vf.length(), dist = wp ? s.P.distanceTo(wp.p) : 0, close = wp && dist > 1 ? -s.V.dot(_v.copy(s.P).sub(wp.p).normalize()) : 0; // (speed and the velocity mark against the field she's in, as the pilot's scope has it; closing against the target)
    // the line at the top: for everyone aboard while she's under way
    const showTop = aboard && (flying || !!s.ftl);
    top.style.display = showTop ? '' : 'none';
    if (showTop) {
      const f = s.ftl;
      setHTML(top, f ? (f.st === 'tunnel' ? `<b>IN TRANSIT</b> · dropping out in ${Math.max(0, f.T - f.t).toFixed(0)} s` : `<b>JUMP DRIVE</b> · ${f.st === 'spool' ? 'spooling ' + Math.round(Math.min(1, f.t / f.T) * 100) + '%' : 'engaged'}`)
        : `<b>${s.warp ? 'WARP' : s.spin >= 1 ? 'WARP READY' : s.spin > 0 ? 'SPINNING UP ' + Math.round(s.spin * 100) + '%' : s.kind === 'assault' && s.stage === 'atmo' ? 'IN ATMOSPHERE' : 'UNDER WAY'}</b>` + (wp ? ` · ${U.esc(wp.name)} <b>${SD.dist(dist)}</b>${close > 2 ? ' · ETA ' + SD.eta(dist / close) : ''}` : '') + (s.hp < s.hpMax * 0.5 ? ` · <span class="warn">HULL ${Math.round(s.hp / s.hpMax * 100)}%</span>` : ''));
    }
    // the helm's own instruments
    const atHelm = !!seat && seat.k === 'helm';
    helm.style.display = atHelm && !s.docked ? '' : 'none';
    if (atHelm && !s.docked) setHTML(helm, `<div class="${s.cruise ? 'cr' : ''}"><small>SPEED</small><span>${SD.speed(speed)}</span></div><div><small>TARGET</small><span>${wp ? SD.dist(dist) : '—'}</span></div><div><small>ETA</small><span>${wp && close > 2 ? SD.eta(dist / close) : '--:--'}</span></div><div class="${s.hp < s.hpMax * 0.35 ? 'bad' : ''}"><small>HULL</small><span>${Math.round(s.hp / s.hpMax * 100)}%</span></div>`);
    // the waypoints, where they are on the view (at the edge, a round mark, if they're off it)
    const showMarks = (!!seat && seat.k !== 'jump' || aboard) && flying && !s.ftl;
    marks.style.display = showMarks ? '' : 'none';
    if (showMarks) {
      const cam = G_R.camera, W = window.innerWidth, H = window.innerHeight; MK.n = 0;
      _q.copy(s.Q).invert().premultiply(s.Dq);
      s.wps.forEach((w, i) => {
        if (w.hide || w.unseen) return;
        _v.copy(w.p).sub(s.P).applyQuaternion(_q).add(s.Dp);
        const d = s.P.distanceTo(w.p), behind = _v.clone().applyMatrix4(cam.matrixWorldInverse).z > 0; _v.project(cam);
        let x = (_v.x * 0.5 + 0.5) * W, y = (-_v.y * 0.5 + 0.5) * H, off = behind;
        if (behind) { x = W - x; y = H - y; if (Math.hypot(x - W / 2, y - H / 2) < 60) y = H; } // (astern: its mark at the edge it's nearest round to)
        if (off || x < 40 || x > W - 40 || y < 40 || y > H - 60) { const a = Math.atan2(y - H / 2, x - W / 2); x = W / 2 + Math.cos(a) * (W / 2 - 60); y = H / 2 + Math.sin(a) * (H / 2 - 70); off = true; }
        mark(`sp-mark${i === s.tgt ? ' sel' : ''}${off ? ' off' : ''}`, x, y, '', `<i></i>${U.esc(w.name)} · ${SD.dist(d)}${i === s.tgt ? `<small>${U.esc(w.sub)}</small>` : ''}`);
      });
      // the track points: what her radars hold that isn't a waypoint shown (js/space.ts ewMarks), a ring in its colour
      MK.ln = 0;
      for (const t of s.trkMarks) {
        if (t.arc) { // (one scanner's contact: a faint line along where it could be, its label at the middle if that's in view)
          const P = t.arc.map((q) => { const v = q.clone().sub(s.P).applyQuaternion(_q).add(s.Dp); if (v.clone().applyMatrix4(cam.matrixWorldInverse).z > 0) return null; v.project(cam); return [(v.x * 0.5 + 0.5) * W, (-v.y * 0.5 + 0.5) * H]; });
          let run: string[] = []; const flush = () => { if (run.length > 1) arcLine(run.join(' '), t.col); run = []; };
          for (const q of P) { if (q) run.push(q[0].toFixed(0) + ',' + q[1].toFixed(0)); else flush(); } flush();
          const m = P[8]; if (m && m[0] > 0 && m[0] < W && m[1] > 0 && m[1] < H) mark('sp-mark arcl', m[0], m[1], t.col, `${U.esc(t.label)} · ${SD.dist(s.P.distanceTo(t.p))}`);
          continue;
        }
        _v.copy(t.p).sub(s.P).applyQuaternion(_q).add(s.Dp);
        const d = s.P.distanceTo(t.p), behind = _v.clone().applyMatrix4(cam.matrixWorldInverse).z > 0; _v.project(cam);
        let x = (_v.x * 0.5 + 0.5) * W, y = (-_v.y * 0.5 + 0.5) * H, off = behind;
        if (behind) { x = W - x; y = H - y; if (Math.hypot(x - W / 2, y - H / 2) < 60) y = H; }
        if (off || x < 40 || x > W - 40 || y < 40 || y > H - 60) { const a = Math.atan2(y - H / 2, x - W / 2); x = W / 2 + Math.cos(a) * (W / 2 - 60); y = H / 2 + Math.sin(a) * (H / 2 - 70); off = true; }
        mark(`sp-mark trk${off ? ' off' : ''}${t.pick ? ' tp' : t.look ? ' tl' : ''}`, x, y, t.col, `<i style="border-color:${t.col}"></i>${U.esc(t.label)} · ${SD.dist(d)}`);
      }
      arcsEnd(W, H);
      // at the helm: where her nose points, and where she's actually going
      if (atHelm) {
        const pr = (v: THREE.Vector3) => { const b = v.clone().applyMatrix4(cam.matrixWorldInverse).z > 0; v.project(cam); return b ? null : [(v.x * 0.5 + 0.5) * W, (-v.y * 0.5 + 0.5) * H]; };
        const eye = cam.position, b = pr(new T.Vector3(0, 0, -4000).applyQuaternion(s.Dq).add(eye));
        if (b) mark('sp-bore', b[0], b[1], '', '');
        if (speed > 3) { const p = pr(vf.clone().normalize().multiplyScalar(4000).applyQuaternion(_q).add(eye)); if (p) mark('sp-vel', p[0], p[1], '', ''); }
      }
      marksEnd();
    }
    // the navigation screen: on the helm's console, and on the glass for whoever has the helm
    nav.style.display = atHelm && !s.docked ? '' : 'none';
    // (the breach assist has her: lined up on a stretch of hull, js/space.ts squareUp)
    brMsg.style.display = atHelm && !s.docked && !s.auto && s.kind === 'board' && (s.brLock || s.brRound) ? '' : 'none';
    navT -= dt;
    if (navT <= 0 && s.model && (atHelm || aboard)) { navT = atHelm ? 0.05 : 0.5; if (atHelm && !s.docked) drawNav(nav, true); drawNav(s.model.nav.cv); s.model.nav.tex.needsUpdate = true; } // (the HUD's, and the screen's own)
    // the sensor station's deck plan: on its screen aboard, and large for whoever sits at it
    // (its screen is the radar's (js/radarview.ts scope: the operator's cursor on it where they look); the deck plan over the view on M, boarding)
    const atSeat = !!seat && seat.k === 'sensors', ew = Space.ew(), atSens = atSeat && ew.plan && SD.fitted(s.fleet, 'sensors') && s.kind === 'board';
    plan.style.display = atSens ? '' : 'none';
    planT -= dt;
    if (planT <= 0) { planT = atSeat ? 0 : 0.1; /* (every frame for its operator: a sweep that steps is no sweep) */ if (s.model && (!ew.scr || ew.scr.visible)) { if (ew.own) RadarView.scope(s.model.screen.cv, Space.sv(ew.own), ew.cu, ew.rt, atSeat); else drawPlan(s.model.screen.cv, false); s.model.screen.tex.needsUpdate = true; } if (atSens) drawPlan(plan, true); }
    objTick();
  }
  // The navigation screen. Left: a scope, her own nose up, everything with a waypoint on it by bearing and (log) range, the
  // one that's the target ringed. Right: the figures. Close to a breach it's the approach instead: the plate dead ahead is
  // the middle of the rings, the dot her nose's offset from the line into it, the bar her closing speed against what a
  // breach wants (5 m/s or more: none is too fast).
  // How it's drawn: on the helm's screen in the cockpit (a lit panel), and over the view for whoever has the helm (HUD: lines and
  // figures alone, glowing faintly, nothing behind them but what's outside)
  const NAV_SCR = { bg: '#04090d' as string | null, grid: '#1f4a5e', accent: '#8fd6ff', text: '#d7e6f2', dim: '#7f97a8', tgt: '#ffd24a', ok: '#7dff9a', warn: '#ffb020', bad: '#ff5a40', barBg: '#12303e' as string | null, glow: 'rgba(0,0,0,0)', blur: 0, line: 1, font: '11px sans-serif' };
  const NAV_HUD = { bg: null as string | null, grid: 'rgba(143, 214, 255, 0.38)', accent: 'rgba(160, 222, 255, 0.95)', text: 'rgba(228, 242, 252, 0.95)', dim: 'rgba(170, 200, 220, 0.75)', tgt: 'rgba(255, 214, 90, 0.95)', ok: 'rgba(130, 255, 160, 0.95)', warn: 'rgba(255, 180, 50, 0.95)', bad: 'rgba(255, 100, 70, 0.95)', barBg: null as string | null, glow: 'rgba(90, 190, 255, 0.55)', blur: 4, line: 1, font: '500 11px ui-monospace, Menlo, Consolas, monospace' };
  // corner brackets round the HUD's panel
  function frame(c: CanvasRenderingContext2D, W: number, H: number, P: typeof NAV_HUD) {
    c.strokeStyle = P.grid; c.beginPath();
    for (const [x, y, dx, dy] of [[1.5, 1.5, 1, 1], [W - 1.5, 1.5, -1, 1], [1.5, H - 1.5, 1, -1], [W - 1.5, H - 1.5, -1, -1]]) { c.moveTo(x + dx * 14, y); c.lineTo(x, y); c.lineTo(x, y + dy * 14); }
    c.stroke();
  }
  function drawNav(cv: HTMLCanvasElement, hud = false) {
    const s = S(), c = cv.getContext('2d')!, P = hud ? NAV_HUD : NAV_SCR, k0 = cv.width / 320, W = 320, H = 200;
    c.setTransform(k0, 0, 0, k0, 0, 0);
    if (P.bg) { c.fillStyle = P.bg; c.fillRect(0, 0, W, H); } else c.clearRect(0, 0, W, H);
    c.textBaseline = 'middle'; c.font = P.font; c.lineWidth = P.line; c.shadowColor = P.glow; c.shadowBlur = P.blur;
    if (hud) frame(c, W, H, P); // (corner brackets round it, in place of a box)
    const cx = 100, cy = 104, R = 82, inv = s.Q.clone().invert();
    const a = s.kind === 'board' && !(s.state && s.state.boom) ? Space.aim(260) : null;
    c.strokeStyle = P.grid;
    if (a) {
      // the approach: to wherever on her hull the nose is pointed
      const range = a.range, dx = a.dx, dy = a.dy, f = new T.Vector3(0, 0, -1).applyQuaternion(s.Q.clone().premultiply(new T.Quaternion().setFromAxisAngle(new T.Vector3(0, 1, 0), -(a.site.nz > 0 ? 0 : a.site.nz < 0 ? Math.PI : a.site.nx > 0 ? Math.PI / 2 : -Math.PI / 2)))), k = R / 8, close = a.close;
      for (const r of [R, R * 0.5, R * 0.2]) { c.beginPath(); c.arc(cx, cy, r, 0, 7); c.stroke(); }
      c.beginPath(); c.moveTo(cx - R, cy); c.lineTo(cx + R, cy); c.moveTo(cx, cy - R); c.lineTo(cx, cy + R); c.stroke();
      const ok = Math.abs(dy) < 1.6 && a.align > 0.5;
      c.fillStyle = ok ? P.ok : P.warn; c.beginPath(); c.arc(cx + U.clamp(-dx * k, -R, R), cy + U.clamp(dy * k, -R, R), 6, 0, 7); c.fill();
      c.strokeStyle = P.accent; c.beginPath(); const ax = cx + U.clamp(f.x * 160, -R, R), ay = cy - U.clamp(f.y * 160, -R, R); c.moveTo(ax - 9, ay); c.lineTo(ax + 9, ay); c.moveTo(ax, ay - 9); c.lineTo(ax, ay + 9); c.stroke();
      c.fillStyle = P.accent; c.fillText('BREACH APPROACH', 196, 16);
      c.fillStyle = P.text; c.fillText('range  ' + SD.dist(Math.max(0, range)), 196, 44); c.fillText('off line  ' + Math.hypot(dx, dy).toFixed(1) + ' m', 196, 62); c.fillText('closing  ' + close.toFixed(0) + ' m/s', 196, 80);
      c.fillStyle = close < 4 ? P.warn : P.ok; c.fillText(close < 4 ? 'TOO SLOW TO BREACH' : ok ? 'CLEAR HULL: GO' : 'SQUARE HER UP', 196, 104);
      if (P.barBg) { c.fillStyle = P.barBg; c.fillRect(196, 122, 110, 8); } else { c.strokeStyle = P.grid; c.strokeRect(196.5, 122.5, 110, 8); } c.fillStyle = P.ok; c.fillRect(196, 122, U.clamp(close / 60, 0, 1) * 110, 8); c.fillStyle = P.text; c.fillRect(196 + 110 * 4 / 60, 119, 1, 14);
      c.fillStyle = P.dim; c.fillText('dot: nose · cross: heading', 196, 150);
      return;
    }
    for (const r of [R, R * 0.66, R * 0.33]) { c.beginPath(); c.arc(cx, cy, r, 0, 7); c.stroke(); }
    c.beginPath(); c.moveTo(cx, cy - R); c.lineTo(cx, cy + R); c.moveTo(cx - R, cy); c.lineTo(cx + R, cy); c.stroke();
    c.fillStyle = P.accent; c.beginPath(); c.moveTo(cx, cy - 6); c.lineTo(cx + 4, cy + 5); c.lineTo(cx - 4, cy + 5); c.fill();
    const wp = s.wps[s.tgt] && !s.wps[s.tgt].hide && !s.wps[s.tgt].unseen ? s.wps[s.tgt] : null;
    // (the track points, rings in their colours, under the waypoints)
    for (const t of s.trkMarks) { const v = t.p.clone().sub(s.P).applyQuaternion(inv), d = v.length(), rr = U.clamp(Math.log10(Math.max(10, d)) - 1, 0, 3.4) / 3.4 * R, a = Math.atan2(v.x, -v.z); c.strokeStyle = t.col; c.beginPath(); c.arc(cx + Math.sin(a) * rr, cy - Math.cos(a) * rr, 3.5, 0, 7); c.stroke(); }
    c.strokeStyle = P.grid;
    s.wps.forEach((w, i) => {
      if (w.hide || w.unseen) return;
      const v = w.p.clone().sub(s.P).applyQuaternion(inv), d = v.length(), rr = U.clamp(Math.log10(Math.max(10, d)) - 1, 0, 3.4) / 3.4 * R, a = Math.atan2(v.x, -v.z);
      const x = cx + Math.sin(a) * rr, y = cy - Math.cos(a) * rr;
      c.fillStyle = c.strokeStyle = i === s.tgt ? P.tgt : P.accent; if (hud) c.strokeRect(x - 3, y - 3, 6, 6); else c.fillRect(x - 3, y - 3, 6, 6);
      c.fillStyle = v.y > d * 0.15 ? P.text : v.y < -d * 0.15 ? P.dim : 'rgba(0,0,0,0)'; c.fillText(v.y > 0 ? '▲' : '▼', x + 5, y);
      if (i === s.tgt) { c.strokeStyle = P.tgt; c.beginPath(); c.arc(x, y, 8, 0, 7); c.stroke(); } c.strokeStyle = P.grid;
    });
    c.fillStyle = P.dim; c.fillText('100 m', cx + 3, cy - R * 0.33 + 7); c.fillText('1 km', cx + 3, cy - R * 0.62 + 7); c.fillText('10 km', cx + 3, cy - R * 0.91 + 7);
    const speed = s.V.clone().sub(Space.beltV()).length(), dist = wp ? s.P.distanceTo(wp.p) : 0, close = wp && dist > 1 ? -s.V.dot(s.P.clone().sub(wp.p).normalize()) : 0; // (her speed against the field: what X brakes to, and the 300 m/s she's held to)
    c.fillStyle = P.accent; c.fillText('NAV', 196, 16); c.fillStyle = P.tgt; c.fillText(wp ? wp.name.slice(0, 20) : 'no target', 196, 38);
    c.fillStyle = P.text; c.fillText('range  ' + (wp ? SD.dist(dist) : '—'), 196, 60); c.fillText('speed  ' + SD.speed(speed) + ' (field)', 196, 78); c.fillText('closing  ' + SD.speed(Math.max(0, close)), 196, 96); c.fillText('ETA  ' + (wp && close > 2 ? SD.eta(dist / close) : '--:--'), 196, 114);
    c.fillStyle = s.warp || s.spin >= 1 ? P.accent : P.dim; c.fillText(s.warp ? 'AT WARP' : s.spin >= 1 ? 'WARP READY: T' : s.spin > 0 ? 'WARP SPIN-UP ' + Math.round(s.spin * 100) + '%' : Space.warpGate() ? 'face the target to warp' : 'no warp target', 196, 138);
    const na = Space.nearAnchor(); if (na) { c.fillStyle = P.ok; c.fillText('IN THE ANCHOR: jump ready', 196, 160); }
    c.fillStyle = s.hp < s.hpMax * 0.35 ? P.bad : P.dim; c.fillText('hull  ' + Math.round(s.hp / s.hpMax * 100) + '%', 196, 182);
  }
  // a boarded ship's deck, as the scanner has it: the compartments named, the doors (locked ones red), the breach; who's
  // aboard her once the squad's ship is within 900 m
  function drawPlan(cv: HTMLCanvasElement, big: boolean) {
    const s = S(), c = cv.getContext('2d')!, W = cv.width, H = cv.height, map = s.map;
    c.fillStyle = '#04090d'; c.fillRect(0, 0, W, H);
    c.font = `${big ? 13 : 12}px sans-serif`; c.textBaseline = 'middle';
    if (!map || !map.sp || s.kind !== 'board' || !SD.fitted(s.fleet, 'sensors')) { c.fillStyle = '#3d6a80'; c.fillText(s.kind === 'board' ? 'NO SCANNER FITTED' : 'SCANNER: NOTHING IN RANGE', 14, H / 2); return; }
    const sp = map.sp, TS = Level.TS, range = s.docked ? 0 : s.P.distanceTo(s.Dp), NF = map.floors ? map.floors.length : 1, FH = Level.FLOOR_H;
    if (range > 3000) { c.fillStyle = '#3d6a80'; c.fillText('SCANNER: OUT OF RANGE (' + SD.dist(range) + ')', 14, H / 2); return; }
    // every hull in the scan, her decks one under the other (the top deck first)
    let x0 = 1e9, z0 = 1e9, x1 = -1e9, z1 = -1e9; for (const hh of sp.hulls) { x0 = Math.min(x0, hh.x0); z0 = Math.min(z0, hh.z0); x1 = Math.max(x1, hh.x1); z1 = Math.max(z1, hh.z1); }
    const dz = z1 - z0 + 5, k = Math.min((W - 30) / (x1 - x0 + 8), (H - (big ? 60 : 30)) / (dz * NF)), ox = (W - (x1 - x0) * k) / 2 - x0 * k, oz = (big ? 40 : 18) - z0 * k;
    const X = (x: number) => x * k + ox, Z = (z: number, f = 0) => (z + (NF - 1 - f) * dz) * k + oz, fOf = (y: number) => U.clamp(Math.floor((y + 0.6) / FH), 0, NF - 1);
    map.rooms.forEach((rm, i) => {
      const role = sp.roles[i], vac = !!(s.state && s.state.vac.includes(i)), f = rm.fl || 0, own = !sp.hullOf[i];
      c.fillStyle = vac ? '#3a1612' : !own ? '#16201a' : role === 'spine' ? '#10222c' : role === 'bridge' ? '#143246' : role === 'stairs' ? '#2a2a14' : '#0f2a36'; c.strokeStyle = vac ? '#ff6a50' : own ? '#3f88a8' : '#4a7a5a'; c.lineWidth = 1;
      c.fillRect(X(rm.x * TS), Z(rm.z * TS, f), rm.w * TS * k, rm.h * TS * k); c.strokeRect(X(rm.x * TS), Z(rm.z * TS, f), rm.w * TS * k, rm.h * TS * k);
      if (big && role && role !== 'spine' && rm.w * TS * k > 44) { c.fillStyle = vac ? '#ff9a8a' : '#9fd0e6'; c.textAlign = 'center'; c.fillText((ShipGen.NAMES[role] || role).toUpperCase(), X((rm.x + rm.w / 2) * TS), Z((rm.z + rm.h / 2) * TS, f)); }
    });
    for (const d of map.doors) { const lk = sp.locks[d.id]; c.fillStyle = lk ? (s.state && s.state.keys.includes(lk) ? '#7dff9a' : '#ff5a40') : d.open ? '#4a7f96' : '#c8e6f4'; const w = d.axis === 'x' ? 2 : 1.3 * k, hh = d.axis === 'x' ? 1.3 * k : 2; c.fillRect(X(d.x) - w / 2, Z(d.z, d.fl || 0) - hh / 2, w, hh); }
    c.fillStyle = '#ffb020'; for (const q of sp.cuts) { const x = (q[0] % map.W + 0.5) * TS, z = (((q[0] / map.W) | 0) + 0.5) * TS; c.beginPath(); c.arc(X(x), Z(z), big ? 6 : 4, 0, 7); c.fill(); if (big) { c.textAlign = 'center'; c.fillText('BREACH', X(x), Z(z) + 14); } }
    const dot = (p: { x: number; z: number; y?: number } | null, col: string, t?: string) => { if (!p) return; const f = fOf(p.y || 0); c.fillStyle = col; c.beginPath(); c.arc(X(p.x), Z(p.z, f), big ? 5 : 3, 0, 7); c.fill(); if (big && t) { c.textAlign = 'left'; c.fillText(t, X(p.x) + 8, Z(p.z, f)); } };
    const o = s.ms ? s.ms.obj : null;
    if (o === 'artifact' && s.state && s.state.art === 0) dot(s.state.artAt ? { x: s.state.artAt[0], z: s.state.artAt[1], y: sp.artifact ? sp.artifact.y : 0 } : sp.artifact, '#40ffd0', 'ARTIFACT');
    if (o === 'destruct') dot(sp.console, '#ffd24a', 'SELF-DESTRUCT');
    for (const p of sp.pods) dot(p, '#7dff9a');
    sp.salvage.forEach((p, n) => { if (!(s.state && (s.state.salv || []).includes(n))) dot(p, '#9cff8a', 'SALVAGE'); });
    if (range < 900) for (const e of Views.enemies.values()) { if (!e.alive) continue; c.fillStyle = e.def && e.def.civ ? '#8ea4b4' : s.state && s.state.hvtId === e.id ? '#ff40c0' : '#ff5a40'; c.fillRect(X(e.pos.x) - 2, Z(e.pos.z, fOf(e.pos.y)) - 2, 4, 4); }
    for (const pv of Views.players.values()) if (pv.st && !SpaceData.aboard(s.def, s.berth, pv.st.p[0], pv.st.p[1], pv.st.p[2])) { c.fillStyle = '#7dff9a'; c.fillRect(X(pv.st.p[0]) - 3, Z(pv.st.p[2], fOf(pv.st.p[1])) - 3, 6, 6); }
    if (big && NF > 1) { c.textAlign = 'left'; c.fillStyle = '#7f97a8'; for (let f = 0; f < NF; f++) c.fillText(f === NF - 1 ? 'UPPER DECK' : 'LOWER DECK', 14, Z(z0, f) + 10); }
    if (big) { c.textAlign = 'left'; c.fillStyle = '#8fd6ff'; c.fillText(`DECK SCAN · ${s.ms ? s.ms.name : ''} · ${range < 900 ? 'life signs resolved' : 'close to 900 m for life signs (' + SD.dist(range) + ')'}`, 14, 18); }
  }

  // ------------------------------------------------------------------ the mission's objective
  function objDraw() { make(); objTick(true); }
  let armAt = 0, armLeft = 0, objKey = '';
  let defLeft = -1, defAt = 0, leadLeft = -1, leadAt = 0;
  function objTick(force?: boolean) {
    const s = S(), ms = s.ms, st = s.state;
    if (!ms || !st || !s.on || s.kind === 'hub') { if (obj.style.display !== 'none') obj.style.display = 'none'; objKey = ''; return; }
    if (st.arm != null && st.arm !== armLeft) { armLeft = st.arm; armAt = performance.now(); }
    const left = st.arm != null ? Math.max(0, st.arm - (performance.now() - armAt) / 1000) : null;
    const O = SD.OBJ[ms.obj], lines: string[] = [], meta = s.map && s.map.sp;
    if (ms.size && ms.kind === 'board') lines.push(`<small>${SD.className(ms.size, !!meta && meta.hall === 'mall')}: ${meta && meta.decks > 1 ? 'two decks, ' : ''}${meta && meta.hall ? SD.HALL_LINE[meta.hall].brief + ', ' : ''}${(() => { const g = SD.gunsOf(ms.size!, !!meta && meta.hall === 'mall'), a = [g.pd ? g.pd + ' point defence' : '', g.mg ? g.mg + ' minigun' + (g.mg > 1 ? 's' : '') : '', g.missile ? g.missile + ' missile launcher' + (g.missile > 1 ? 's' : '') : ''].filter(Boolean); return a.length ? a.join(', ') : 'unarmed'; })()}</small>`);
    const needKey = (k: string) => ms.obj !== 'defend' && !!meta && Object.values(meta.locks).includes(k) && !st.keys.includes(k); // (holding a liner: nobody aboard carries a card, and nothing behind her locks is wanted)
    if (ms.kind === 'board' && !st.docked && !st.done && !st.boom) lines.push('Ram her hull nose-on to board, anywhere along it: what is inside there is destroyed.');
    if (ms.obj === 'artifact') lines.push(st.art === 1 ? `<span class="ok">${st.artBy === Net.myId ? 'You have' : U.esc(Game.nameOf(st.artBy || '')) + ' has'} the artifact.</span> Get it to the ship and jump home.` : st.art === 2 ? '<span class="bad">The artifact is lost.</span>' : 'Find the artifact' + (meta && meta.roles.includes('vault') ? ' (the vault)' : '') + ' and take it.');
    if (ms.obj === 'hvt') lines.push(st.hvt === 1 ? '<span class="ok">Target dead.</span> Back to the ship and jump home.' : st.hvt === 2 ? '<span class="ok">Target in restraints.</span> Back to the ship and jump home.' : 'Find the target (the bridge): kill or restrain.');
    if (ms.obj === 'destruct') lines.push(st.boom ? '<span class="ok">She\'s gone.</span> Jump home.' : left != null ? `<span class="tm">${Math.floor(left / 60)}:${String(Math.floor(left % 60)).padStart(2, '0')}</span><br>Get off her: your ship, or an escape pod. Then undock.` : 'Reach the bridge and start the self-destruct.');
    if (ms.obj === 'hostage') lines.push(st.cleared ? '<span class="ok">She is clear of pirates.</span> Back to the ship and jump home.' : !s.docked ? 'Pirates hold her. Their pods are in her hull: board anywhere else.' : `Clear the pirates: ${st.left || 0} left.` + (meta && st.hold >= 0 && meta.roles[st.hold] ? ` <small>Her people are tied in the ${ShipGen.NAMES[meta.roles[st.hold]!].toLowerCase()}.</small>` : ''));
    // (holding a liner: the time left counted down here between the host's tellings, as the self-destruct's is)
    if (ms.obj === 'defend') {
      const d = st.def;
      if (d && d.t !== defLeft) { defLeft = d.t; defAt = performance.now(); }
      if (d && d.on && d.lead !== leadLeft) { leadLeft = d.lead; leadAt = performance.now(); }
      const ll = d && d.on && d.lead > 0 ? Math.max(0, d.lead - (performance.now() - leadAt) / 1000) : 0; // (the lead: the time to get to her court in, before the first pod)
      const tl = d && d.on ? Math.max(0, d.t - (performance.now() - defAt) / 1000) : null, who = d ? `${d.civ} passenger${d.civ === 1 ? '' : 's'} unhurt` : '';
      lines.push(st.cleared ? `<span class="ok">She is held.</span> ${who}. Back to the ship and jump home.` : d && d.lost ? '<span class="bad">Her passengers are all shot down.</span> Back to the ship.'
        : !d || !d.on ? 'Board her, anywhere along her hull. Her passengers are in the shelter at the back of her upper deck, behind the mezzanine: the pirates\' pods come once you are aboard.'
        : ll > 0 ? `<span class="tm">0:${String(Math.ceil(ll)).padStart(2, '0')}</span><br>Pirates inbound. Get to her court: her security is waiting there. <small>${who}.</small>`
        : tl! > 0 ? `<span class="tm">${Math.floor(tl! / 60)}:${String(Math.floor(tl! % 60)).padStart(2, '0')}</span><br>Hold the shelter (upper deck, behind the mezzanine). Pods through her hull: ${d.pods} of ${SD.DEFEND.pods}. Pirates aboard: ${st.left || 0}. <small>${who}.</small>`
        : `No more pods. Clear the pirates still aboard: ${st.left || 0} left. <small>${who}.</small>`);
    }
    if (ms.obj === 'visit') lines.push('Not the mission: board her for what is in her holds, or fly on.' + (st.hostile ? ' <span class="bad">She is fighting you.</span>' : ' <small>A breach is an attack: she will fight.</small>'));
    if (ms.obj === 'assault') lines.push(st.cleared ? '<span class="ok">Base under control.</span> Back to the ship, up through the cloud and jump home.' : s.docked ? `Bring the base under control: ${Game.enemiesLeft || 0} hostile${Game.enemiesLeft === 1 ? '' : 's'} left.` : 'Take her down the descent corridor and set down on the pad.');
    if (needKey('bridge') && (ms.obj !== 'artifact' || (meta && meta.roles.includes('vault')))) lines.push('The bridge' + (meta && meta.roles.includes('vault') ? ' and the vault are' : ' is') + ' locked: an officer carries the card.');
    if (needKey('armory')) lines.push('<small>The armoury is locked: a keycard is with the crew.</small>');
    if (st.keys.length) lines.push('<small class="ok">Keycards: ' + st.keys.map((k) => (k === 'bridge' ? 'bridge' : 'armoury')).join(', ') + '</small>');
    if (meta && Me.pos && st.vac.includes(ShipGen.roomAt(s.map!, Me.pos.x, Me.pos.z, Level.floorAt(s.map!, Me.pos.x, Me.pos.y, Me.pos.z))) && !Space.aboard()) lines.push('<span class="bad">VACUUM</span> · your suit is holding');
    const html = `<h4>${U.esc(O.name.toUpperCase())}</h4><p><small>${U.esc(ms.name)} · ¢${U.fmt(ms.pay)}</small></p>` + lines.map((l) => `<p>${l}</p>`).join('');
    if (force || html !== objKey) { objKey = html; obj.innerHTML = html; }
    obj.style.display = '';
  }

  // ------------------------------------------------------------------ the hangar's board (the picture over the terminal)
  function boardTex() { if (!board) { board = ShipModel.canvasTex(1024, 468); Dyn.tex(board.tex); } boardDraw(); return board.tex; }
  function boardDraw() {
    if (!board) return;
    const s = S(), c = board.cv.getContext('2d')!, W = board.cv.width, H = board.cv.height, offers = SD.offers(s.board.seed, s.board.level);
    c.fillStyle = '#060c11'; c.fillRect(0, 0, W, H);
    c.fillStyle = '#8fd6ff'; c.font = '600 34px sans-serif'; c.textBaseline = 'top'; c.fillText('MISSIONS', 28, 20);
    c.fillStyle = '#7f97a8'; c.font = '22px sans-serif'; c.fillText(`${s.board.picked.length} of ${SD.PICKS} taken · press F at the terminal`, 240, 28);
    offers.map((m, i) => [m, i] as [typeof m, number]).filter(([, i]) => !Space.isGone(i)).forEach(([m, i], row) => { // (a mission done and debriefed: off it)
      const y = 82 + row * 62, on = s.board.picked.includes(i), done = s.board.done.includes(i);
      c.fillStyle = done ? '#10161a' : on ? '#2a2a14' : '#0e1820'; c.fillRect(20, y, W - 40, 54);
      c.fillStyle = done ? '#55606a' : on ? '#ffd24a' : '#d7e6f2'; c.font = '600 24px sans-serif'; c.fillText((on ? '▶ ' : '') + m.name, 34, y + 6);
      c.font = '18px sans-serif'; c.fillStyle = done ? '#55606a' : '#8ea4b4'; c.fillText(`${SD.OBJ[m.obj].name} · ${m.where}`, 34, y + 32);
      c.textAlign = 'right'; c.fillStyle = done ? '#55606a' : '#7dff9a'; c.font = '600 24px sans-serif'; c.fillText(done ? 'DONE' : '¢' + U.fmt(m.pay), W - 34, y + 14); c.textAlign = 'left';
    });
    board.tex.needsUpdate = true;
  }

  // ------------------------------------------------------------------ the terminal: missions and shipyard
  function openOps() {
    make(); const s = S(); if (s.uiOpen) return;
    s.uiOpen = true; Me.keys = {}; Me.mouse.l = Me.mouse.r = false;
    document.getElementById('pause')!.classList.add('hidden'); document.getElementById('clickToPlay')!.classList.add('hidden');
    Game.unlock(); ops.classList.remove('hidden'); opsRender(); HUD.setPrompt('');
  }
  function closeOps() {
    const s = S(); if (!made || !s.uiOpen) return;
    s.uiOpen = false; ops.classList.add('hidden');
    if (Game.phase === 'level') { Game.lock(); setTimeout(() => { if (!Game.locked && !Game.menuOpen() && Game.phase === 'level') document.getElementById('clickToPlay')!.classList.remove('hidden'); }, 300); }
  }
  function opsRender() {
    if (!made || !S().uiOpen) return;
    const s = S(), esc = U.esc, cr = Me.credits || 0;
    if (!SHIPYARD) tab = 'missions';
    let body = '';
    if (tab === 'missions') {
      const offers = SD.offers(s.board.seed, s.board.level), full = s.board.picked.length >= SD.PICKS;
      body = '<div class="grid">' + offers.map((m, i) => {
        if (Space.isGone(i)) return '';
        const on = s.board.picked.includes(i), done = s.board.done.includes(i), d = Math.hypot(m.anchor[0], Math.max(m.anchor[1], 900), m.anchor[2]);
        return `<div class="card${on ? ' on' : ''}${done ? ' done' : ''}"><div class="row"><h3>${esc(m.name)}</h3><span class="pay">¢${U.fmt(m.pay)}</span></div>
          <div><span class="tag${m.kind === 'assault' ? ' r' : ''}">${m.kind === 'assault' ? 'PLANET ASSAULT' : 'BOARDING'}</span><span class="tag">${esc(SD.OBJ[m.obj].name.toUpperCase())}</span><span class="tag">THREAT ${m.diff}</span>${m.night ? '<span class="tag">NIGHT</span>' : ''}</div>
          <small>${esc(m.where)} · anchor ${SD.dist(d)} out · jump ${m.ly.toFixed(1)} ly</small><p>${esc(m.brief)}${SD.drillLine(m) ? ' ' + esc(SD.drillLine(m)) : ''}</p>
          <div class="row"><small>${m.size === 'capital' ? 'Two decks, security squads, miniguns and missiles on her hull: the hardest there is.' : m.size === 'large' ? (m.kind === 'board' && SD.hallOf(m.seed, m.size) === 'mall' ? SD.HALL_LINE.mall.offer : 'Barracks, sick bay, magazines, a vault, a big bridge: a long fight.' + (m.kind === 'board' && SD.hallOf(m.seed, m.size) ? ' ' + SD.HALL_LINE[SD.hallOf(m.seed, m.size)!].offer : '')) : m.size === 'medium' ? 'An armoury and a locked bridge: find the keycards.' : m.size === 'small' ? 'A few compartments off one corridor, one gun on her hull.' : m.size === 'transport' ? 'Civilian: a few guards, no guns on her hull.' : 'Set down on the pad outside.'}</small>
          <button class="b" data-pick="${i}"${done || (!on && full) || !s.docked ? ' disabled' : ''}>${done ? 'DONE' : on ? 'DROP' : 'TAKE'}</button></div></div>`;
      }).join('') + `</div><div class="foot"><span>Take up to ${SD.PICKS}. Each has an anchor out past the rock: fly to it, hold J at the helm to jump. Pay comes when the mission is done and you have jumped home.</span><span>${s.board.picked.length} / ${SD.PICKS}</span></div>`;
    } else {
      const F = s.fleet, d = SD.SHIPS[F.ship], fitNow = F.fit[F.ship] || [];
      body = '<div class="grid">' + Object.values(SD.SHIPS).map((sh) => {
        const own = F.owned.includes(sh.id), use = F.ship === sh.id;
        return `<div class="card${use ? ' on' : ''}"><div class="row"><h3>${esc(sh.name)}</h3><span class="pay">${own ? (use ? 'ON THE PAD' : 'OWNED') : '¢' + U.fmt(sh.price)}</span></div>
          <div><span class="tag">${esc(sh.cls.toUpperCase())}</span><span class="tag">${sh.turrets} HARDPOINT${sh.turrets > 1 ? 'S' : ''}</span><span class="tag">${sh.utils} BAY${sh.utils > 1 ? 'S' : ''}</span></div>
          <small>hull ${sh.hull} · ${sh.speed} m/s · warp ${(sh.cruise * 10 / 1000).toFixed(0)} km/s · ${2 + sh.turrets + sh.jump} seats</small><p>${esc(sh.blurb)}</p>
          <div class="row"><span></span>${use ? '' : own ? `<button class="b" data-use="${sh.id}"${s.docked ? '' : ' disabled'}>BRING HER OUT</button>` : `<button class="b" data-buy="${sh.id}"${cr >= sh.price ? '' : ' disabled'}>BUY</button>`}</div></div>`;
      }).join('') + '</div><h2 style="margin:16px 0 8px;font-size:14px">' + esc(d.name.toUpperCase()) + ': HARDPOINTS AND BAYS</h2><div class="grid">';
      for (let i = 0; i < d.turrets + d.utils; i++) {
        const slot = i < d.turrets ? 'turret' : 'util', cur = fitNow[i] || '';
        const opts = Object.values(SD.EQUIP).filter((e) => e.slot === slot && (e.id === cur || slot === 'turret' || !fitNow.includes(e.id)));
        body += `<div class="card"><div class="row"><h3>${slot === 'turret' ? 'Hardpoint ' + (i + 1) : 'Bay ' + (i - d.turrets + 1)}</h3></div>
          <select data-slot="${i}"${s.docked ? '' : ' disabled'}><option value="">— empty —</option>${opts.map((e) => `<option value="${e.id}"${e.id === cur ? ' selected' : ''}${e.id !== cur && cr < e.price ? ' disabled' : ''}>${esc(e.name)}${e.id === cur || !e.price ? '' : ' · ¢' + U.fmt(e.price)}</option>`).join('')}</select>
          <p>${cur ? esc(SD.EQUIP[cur].blurb) : 'Nothing fitted.'}</p></div>`;
      }
      body += '</div><div class="foot"><span>What\'s fitted is paid for as it goes on. A hardpoint\'s gun is fired from the turret seat under it; the scanner is read at the sensor station.</span><span></span></div>';
    }
    ops.innerHTML = `<div class="box"><div class="hd"><h2>OPERATIONS</h2><div class="tabs"><button data-tab="missions" class="${tab === 'missions' ? 'on' : ''}">MISSIONS</button>${SHIPYARD ? ` <button data-tab="yard" class="${tab === 'yard' ? 'on' : ''}">SHIPYARD</button>` : ''}</div><span style="flex:1"></span><span class="pay">¢${U.fmt(cr)}</span><button class="b" data-close="1">CLOSE</button></div>${body}</div>`;
  }
  function click(t: HTMLElement) {
    const b = t.closest<HTMLElement>('button'); if (!b || (b as HTMLButtonElement).disabled) { if (t === ops) closeOps(); return; }
    const d = b.dataset;
    if (d.close) closeOps();
    else if (d.tab && (SHIPYARD || d.tab === 'missions')) { tab = d.tab; opsRender(); }
    else if (d.pick != null) { Net.toHost({ t: 'mpick', i: +d.pick }); Audio.click(); }
    else if (d.buy) { const sh = SD.SHIPS[d.buy]; if (sh && Me.credits >= sh.price) { Me.credits -= sh.price; Net.toHost({ t: 'fbuy', id: sh.id }); Audio.buy(); } }
    else if (d.use) { Net.toHost({ t: 'fuse', id: d.use }); Audio.click(); }
  }
  function fit(slot: number, id: string | null) {
    const e = id ? SD.EQUIP[id] : null;
    if (e && e.price) { if (Me.credits < e.price) { opsRender(); return; } Me.credits -= e.price; Audio.buy(); }
    Net.toHost({ t: 'ffit', s: slot, id });
  }
  return { SHIPYARD, show, update, flash, openOps, closeOps, opsRender, boardTex, boardDraw, objDraw };
})();

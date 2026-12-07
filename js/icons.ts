'use strict';
import { Gfx } from './gfx.js';
import { BevyView } from './bevyview.js';
import { ReplayEnv } from './replayenv.js';
import { AMMO, baseAm, beltFed, CALIBERS, calOf, WEAPONS } from './data.js';
import { Gear } from './gear.js';
import { Gunsmith } from './parts.js';
import { U } from './util.js';
import { GunModels } from './gunmodels.js';
import { R as G_R } from './render.js';
// Item icons for the inventory and the shop: little drawings made on a canvas, cached as images.
// Icons.of(item, w, h, rot) -> data URL for an item shown w x h cells (rot: shown turned, so the drawing is
// turned with it). Magazines look like the gun's (curved rifle, straight pistol, drum, belt box,
// en-bloc clip), ammo boxes carry their caliber and a stripe in the ammo type's colour, and gear is drawn by
// kind (a soft vest, a plate carrier with its pouches, a chest rig, a plate, a helmet, a belt, a backpack).
// Guns are the weapon's own 3D model (as built, parts and all), rendered side-on once and kept.
export const Icons = (() => {
  const CELL = 64, cache = new Map<string, string>();
  // What a round looks like, everywhere it's drawn (these icons, and the rounds in the viewmodel: js/vmanim.ts, the
  // spent hulls: js/casings.ts): a shotgun shell's hull is colour-coded by its load; a bullet's tip shows its type.
  const shellCol = (am: string) => ({ slug: '#d8c040', flechette: '#3a6ab0', birdshot: '#3a8a3a', he: '#e07a1a' } as Record<string, string>)[baseAm(am)] || '#b02a22'; // (buckshot red)
  const tipCol = (am: string) => ({ ap: '#2a2a2a', tracer: '#c03020', hp: '#d8b070', subsonic: '#5a6a3a' } as Record<string, string>)[baseAm(am)] || '#b87333'; // (ball: copper)
  const TYPE_COL: Record<string, string> = { // (a +P load's box is its base colour, lifted to a hot gold-orange below)
    ball: '#c9a14a', hp: '#e0604a', ap: '#4a90e0', sabot: '#7ad0ff', tracer: '#ff6a2a', subsonic: '#9aa4ac', buck: '#c03a2a', slug: '#e8c050', birdshot: '#8ab040', flechette: '#4a90e0', he: '#c8b040', broadhead: '#39c060', mechanical: '#e09020', bodkin: '#d040b0', railslug: '#40c8e0' };
  // +P: its base colour pushed hot, half way to a bright amber, so a +P box is told from its base load at a glance
  for (const id of Object.keys(AMMO)) if (AMMO[id].plus && TYPE_COL[AMMO[id].base!]) { const c = parseInt(TYPE_COL[AMMO[id].base!].slice(1), 16), h = [16, 8, 0].map((sh, i) => Math.round((((c >> sh) & 255) + [255, 190, 20][i]) / 2)); TYPE_COL[id] = '#' + h.map((x) => x.toString(16).padStart(2, '0')).join(''); }

  function rr(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) { g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); }
  function shade(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number) { const gr = g.createLinearGradient(x, y, x + w, y); gr.addColorStop(0, 'rgba(255,255,255,0.18)'); gr.addColorStop(0.5, 'rgba(255,255,255,0)'); gr.addColorStop(1, 'rgba(0,0,0,0.25)'); g.fillStyle = gr; g.fill(); }
  // a cartridge standing up: case, shoulder, bullet
  function round(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, tip = '#b87333', caseCol = '#c9a14a') {
    g.fillStyle = caseCol; g.fillRect(x, y + h * 0.35, w, h * 0.65);
    g.fillStyle = tip; g.beginPath(); g.moveTo(x, y + h * 0.36); g.quadraticCurveTo(x + w / 2, y - h * 0.05, x + w, y + h * 0.36); g.fill();
  }

  // ---------------------------------------------------------------- magazines
  function magStyle(def: WeaponDef) {
    const cal = calOf(def);
    if (beltFed(def)) return 'box';
    if (def.enbloc) return 'clip';
    if (def.id === 'p90') return 'p90';
    if (def.id === 'thompson' || def.id === 'ppsh') return 'drum';
    if (def.cls === 'PST' || def.cls === 'MP') return 'pistol';
    if (def.cls === 'SMG') return def.id.startsWith('mp5') ? 'curved' : 'straight';
    if (cal === '7.62/39' || cal === '5.6/39' || cal === '5.8/42' || cal === '7.62/54') return 'banana';
    return def.mag > 20 ? 'curved' : 'straight';
  }
  // How full a container is (0..1), and how many of k slots that fills (at least one if there's any in it)
  const fillOf = (it: GItem) => (it.cap ? U.clamp(it.n / it.cap, 0, 1) : it.n > 0 ? 1 : 0);
  const slotsOf = (it: GItem, k: number) => (it.n > 0 ? Math.max(1, Math.round(fillOf(it) * k)) : 0);
  // Every container is drawn as full as it is: a box magazine's rounds from the feed lips down, then the
  // follower and the spring; a drum's round its ring; a belt box's belt; a clip's rounds.
  function drawMag(g: CanvasRenderingContext2D, W: number, H: number, it: GItem) {
    const def = WEAPONS[it.wid] || {}, full = it.n > 0, am = TYPE_COL[it.am] || TYPE_COL.ball, frac = fillOf(it);
    // the variant's own shape: a drum for a drum, a box for a stick magazine on a drum gun
    const vp = it.vid && Gunsmith.PARTS[it.vid], vt = vp && vp.model && vp.model.mag && vp.model.mag.t;
    let st = magStyle(def);
    if (vt === 'drum' && st !== 'box') st = 'drum'; else if (st === 'drum' && vt && vt !== 'drum') st = 'straight';
    const body = def.id === 'ak' ? '#7a3a22' : def.id === 'g36' || def.id === 'aug' ? 'rgba(170,190,185,0.85)' : '#2a2c2e';
    g.lineWidth = 2; g.strokeStyle = 'rgba(0,0,0,0.6)';
    if (st === 'box') { // an ammo can with a belt hanging out
      rr(g, W * 0.12, H * 0.25, W * 0.76, H * 0.6, 6); g.fillStyle = '#4d5639'; g.fill(); shade(g, W * 0.12, H * 0.25, W * 0.76, H * 0.6); g.stroke();
      g.fillStyle = '#3a4229'; g.fillRect(W * 0.3, H * 0.15, W * 0.4, H * 0.12);
      for (let i = 0, k = slotsOf(it, 6); i < k; i++) round(g, W * 0.18 + i * W * 0.11, H * 0.06, W * 0.07, H * 0.22, '#b87333', am);
      g.fillStyle = 'rgba(0,0,0,0.35)'; g.fillRect(W * 0.16, H * 0.29, W * 0.68 * (1 - frac), H * 0.05); // (the can's level: what's gone)
      return;
    }
    if (st === 'clip') { // an en-bloc clip of rounds
      for (let i = 0, k = slotsOf(it, 4); i < 4; i++) round(g, W * 0.2 + i * W * 0.15, H * 0.12, W * 0.12, H * 0.62, i < k ? '#b87333' : '#555', i < k ? am : '#555');
      g.fillStyle = '#5a5f62'; g.fillRect(W * 0.16, H * 0.68, W * 0.68, H * 0.14);
      return;
    }
    if (st === 'drum') {
      g.fillStyle = '#25282c'; g.beginPath(); g.arc(W / 2, H * 0.55, W * 0.38, 0, 7); g.fill(); g.stroke();
      if (frac > 0) { // the rounds round the ring, from the feed tower
        g.strokeStyle = am; g.globalAlpha = 0.8; g.lineWidth = W * 0.13; g.beginPath(); g.arc(W / 2, H * 0.55, W * 0.25, -Math.PI / 2, -Math.PI / 2 + frac * Math.PI * 2); g.stroke(); g.globalAlpha = 1;
        g.strokeStyle = 'rgba(0,0,0,0.6)'; g.lineWidth = 2;
      }
      g.fillStyle = '#3a3e44'; g.beginPath(); g.arc(W / 2, H * 0.55, W * 0.14, 0, 7); g.fill();
      g.fillStyle = '#25282c'; g.fillRect(W * 0.4, H * 0.08, W * 0.2, H * 0.2);
      if (full) round(g, W * 0.43, H * 0.02, W * 0.14, H * 0.12, '#b87333', am);
      return;
    }
    if (st === 'p90') {
      rr(g, W * 0.1, H * 0.3, W * 0.8, H * 0.4, 5); g.fillStyle = 'rgba(160,175,170,0.7)'; g.fill(); g.stroke();
      for (let i = 0, k = slotsOf(it, 9); i < k; i++) { g.fillStyle = am; g.fillRect(W * 0.14 + i * W * 0.08, H * 0.38, W * 0.05, H * 0.24); }
      return;
    }
    // box magazines: curved (STANAG), banana (AK), straight, slim pistol
    const top = H * 0.12, bot = H * 0.9, mw = st === 'pistol' ? W * 0.32 : W * 0.42, x0 = W / 2 - mw / 2;
    const curve = st === 'banana' ? W * 0.34 : st === 'curved' ? W * 0.14 : 0;
    g.beginPath();
    g.moveTo(x0, top); g.lineTo(x0 + mw, top);
    g.quadraticCurveTo(x0 + mw + curve * 0.4, (top + bot) / 2, x0 + mw + curve, bot);
    g.lineTo(x0 + curve, bot);
    g.quadraticCurveTo(x0 + curve * 0.4, (top + bot) / 2, x0, top);
    g.closePath(); g.fillStyle = body; g.fill();
    { // inside: the rounds stacked from the feed lips down, then the follower, then the spring
      const span = bot - top - H * 0.06, yf = top + 2 + span * frac, step = Math.max(3, Math.min(H * 0.045, span / Math.max(4, it.cap || 10) * 1.6));
      g.save(); g.clip();
      g.fillStyle = 'rgba(0,0,0,0.45)'; g.fillRect(0, yf, W, bot - yf); // (empty: dark)
      g.fillStyle = am; g.globalAlpha = 0.72;
      for (let y = top + 2; y < yf - 1; y += step) g.fillRect(0, y, W, Math.max(1.5, step * 0.62));
      g.globalAlpha = 1;
      if (frac < 1) {
        g.fillStyle = '#9aa0a6'; g.fillRect(0, yf, W, 2.5); // the follower
        g.strokeStyle = 'rgba(160,165,170,0.5)'; g.lineWidth = 1.5; g.beginPath();
        for (let y = yf + 4, s = 0; y < bot - H * 0.06; y += 4, s++) { const xx = s % 2 ? x0 + curve * ((y - top) / (bot - top)) + mw * 0.8 : x0 + curve * ((y - top) / (bot - top)) + mw * 0.2; if (s) g.lineTo(xx, y); else g.moveTo(xx, y); }
        g.stroke();
      }
      g.restore();
      g.lineWidth = 2; g.strokeStyle = 'rgba(0,0,0,0.6)';
    }
    shade(g, x0, top, mw + curve, bot - top); g.stroke();
    g.fillStyle = 'rgba(0,0,0,0.35)'; g.fillRect(x0 + curve - 2, bot - H * 0.05, mw + 4, H * 0.06); // baseplate
    if (st !== 'pistol') for (let i = 1; i < 4; i++) { g.fillStyle = 'rgba(255,255,255,0.07)'; g.fillRect(x0 + curve * (i / 4) * 0.6 + 3, top + (bot - top) * i / 4, mw - 6, 2); }
    if (full) round(g, W / 2 - mw * 0.25, top - H * 0.09, mw * 0.5, H * 0.12, '#b87333', am);
  }

  // A gun loaded a round at a time (a shotgun's tube, a lever or bolt action's magazine, a break action's
  // barrels, a crossbow, a launcher's cylinder): a row of what it holds, the empty places dim.
  function drawTube(g: CanvasRenderingContext2D, W: number, H: number, it: GItem) {
    const C = (CALIBERS as Record<string, CaliberDef>)[it.key] || { group: 'rifle' }, col = TYPE_COL[it.am] || TYPE_COL.ball, n = Math.max(1, it.cap || 1), k = Math.min(n, it.n);
    const rows = n > 8 ? 2 : 1, per = Math.ceil(n / rows), cw = W * 0.9 / per, ch = H * 0.86 / rows;
    for (let i = 0; i < n; i++) {
      const x = W * 0.05 + (i % per) * cw, y = H * 0.07 + Math.floor(i / per) * ch, on = i < k;
      g.globalAlpha = on ? 1 : 0.22;
      oneRound(g, x + cw * 0.12, y, cw * 0.76, ch * 0.92, C.group, on ? it.am : 'ball', on ? col : '#888');
    }
    g.globalAlpha = 1;
  }
  // one round, standing up: a shotgun shell, a 40 mm grenade, a bolt, a rail slug, or a cartridge
  function oneRound(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, group: string, am: string, col: string) {
    if (group === 'shotgun') { g.fillStyle = shellCol(am); rr(g, x, y, w, h * 0.78, Math.min(3, w / 3)); g.fill(); g.fillStyle = '#c9a14a'; g.fillRect(x, y + h * 0.7, w, h * 0.3); return; }
    if (group === 'grenade') { g.fillStyle = '#c8b040'; rr(g, x, y, w, h * 0.6, w / 2.5); g.fill(); g.fillStyle = '#b0b4b8'; g.fillRect(x, y + h * 0.55, w, h * 0.45); return; }
    if (group === 'bolt') { g.fillStyle = '#6a4a2a'; g.fillRect(x + w * 0.4, y + h * 0.1, w * 0.2, h * 0.85); g.fillStyle = '#c0c4c8'; g.beginPath(); g.moveTo(x + w * 0.2, y + h * 0.16); g.lineTo(x + w / 2, y); g.lineTo(x + w * 0.8, y + h * 0.16); g.fill(); return; }
    if (group === 'cell') { g.fillStyle = '#40c8e0'; rr(g, x + w * 0.2, y, w * 0.6, h, 3); g.fill(); return; }
    round(g, x + w * 0.15, y, w * 0.7, h, tipCol(am), col);
  }
  // the round in a gun's chamber, as a little picture (cached)
  function chamberPic(cal: string, am: string) {
    const key = 'chamber|' + cal + '|' + am;
    let url = cache.get(key);
    if (url) return url;
    const c = document.createElement('canvas'); c.width = 24; c.height = 64; const g = c.getContext('2d')!;
    oneRound(g, 2, 4, 20, 56, ((CALIBERS as Record<string, any>)[cal] || { group: 'rifle' }).group, am, TYPE_COL[am] || TYPE_COL.ball);
    url = c.toDataURL(); cache.set(key, url);
    return url;
  }

  // ---------------------------------------------------------------- ammo boxes
  function drawAmmo(g: CanvasRenderingContext2D, W: number, H: number, it: GItem) {
    // (no count: how full it is shows in how many stand on top of it)
    const C = (CALIBERS as Record<string, CaliberDef>)[it.key] || { name: '?', group: 'rifle' }, col = TYPE_COL[it.am] || '#c9a14a', frac = fillOf(it);
    if (C.group === 'shotgun') { // shells
      const k = Math.ceil(frac * 4);
      for (let i = 0; i < k; i++) { const x = W * 0.08 + i * W * 0.22; g.fillStyle = shellCol(it.am); rr(g, x, H * 0.18, W * 0.18, H * 0.52, 3); g.fill(); g.fillStyle = '#c9a14a'; g.fillRect(x, H * 0.62, W * 0.18, H * 0.16); }
    } else if (C.group === 'grenade') {
      for (let i = 0; i < 2; i++) { const y = H * 0.1 + i * H * 0.45; g.fillStyle = '#c8b040'; rr(g, W * 0.25, y, W * 0.5, H * 0.28, 8); g.fill(); g.fillStyle = '#b0b4b8'; g.fillRect(W * 0.25, y + H * 0.22, W * 0.5, H * 0.1); }
    } else if (C.group === 'bolt') {
      for (let i = 0; i < 3; i++) { const x = W * 0.3 + i * W * 0.18; g.fillStyle = '#6a4a2a'; g.fillRect(x, H * 0.15, 3, H * 0.7); g.fillStyle = '#c0c4c8'; g.beginPath(); g.moveTo(x - 4, H * 0.2); g.lineTo(x + 1.5, H * 0.06); g.lineTo(x + 7, H * 0.2); g.fill(); g.fillStyle = '#d04a3a'; g.fillRect(x - 3, H * 0.78, 9, H * 0.08); }
    } else { // a cardboard box, a stripe in the type's colour, two rounds on top
      rr(g, W * 0.12, H * 0.32, W * 0.76, H * 0.56, 4); g.fillStyle = '#b0915e'; g.fill(); shade(g, W * 0.12, H * 0.32, W * 0.76, H * 0.56);
      g.fillStyle = col; g.fillRect(W * 0.12, H * 0.62, W * 0.76, H * 0.12);
      const k = Math.ceil(frac * 5);
      for (let i = 0; i < k; i++) round(g, W * 0.17 + i * W * 0.14, H * 0.08, W * 0.1, H * 0.28, tipCol(it.am));
    }
    g.fillStyle = '#fff'; g.font = `bold ${Math.round(Math.min(W, H) * 0.17)}px Consolas, monospace`; g.textAlign = 'center';
    g.shadowColor = '#000'; g.shadowBlur = 3;
    g.fillText(C.name.replace(' gauge', 'G').replace('crossbow ', ''), W / 2, H * 0.55);
    g.shadowBlur = 0;
  }

  // ---------------------------------------------------------------- the rest
  // medical items, by type
  function drawMedItem(g: CanvasRenderingContext2D, W: number, H: number, mt: string) {
    if (mt === 'tourniquet') { // a black strap and windlass, a red tab
      g.strokeStyle = '#1c1c1e'; g.lineWidth = W * 0.12; g.beginPath(); g.arc(W / 2, H * 0.55, W * 0.26, 0, 7); g.stroke();
      g.fillStyle = '#3a3d40'; g.fillRect(W * 0.2, H * 0.24, W * 0.6, H * 0.1); g.fillStyle = '#d03a2a'; g.fillRect(W * 0.68, H * 0.7, W * 0.18, H * 0.14); return;
    }
    if (mt === 'gauze') { rr(g, W * 0.16, H * 0.2, W * 0.68, H * 0.6, 4); g.fillStyle = '#3d5a3a'; g.fill(); g.fillStyle = '#e8e4da'; g.fillRect(W * 0.26, H * 0.36, W * 0.48, H * 0.28); g.fillStyle = '#c0302a'; g.font = `bold ${Math.round(H * 0.22)}px Consolas, monospace`; g.textAlign = 'center'; g.fillText('H', W / 2, H * 0.58); return; }
    if (mt === 'seal') { rr(g, W * 0.18, H * 0.18, W * 0.64, H * 0.64, 6); g.fillStyle = '#e0dcd2'; g.fill(); g.strokeStyle = '#c0302a'; g.lineWidth = 3; g.beginPath(); g.arc(W / 2, H / 2, W * 0.17, 0, 7); g.stroke(); return; }
    if (mt === 'splint') { rr(g, W * 0.3, H * 0.06, W * 0.4, H * 0.88, 6); g.fillStyle = '#e07a2a'; g.fill(); shade(g, W * 0.3, H * 0.06, W * 0.4, H * 0.88); g.fillStyle = 'rgba(0,0,0,0.25)'; for (let i = 1; i < 6; i++) g.fillRect(W * 0.3, H * (0.06 + i * 0.146), W * 0.4, 2); return; }
    if (mt === 'bloodbag') { // a clear bag of dark red, its label and the line out of the bottom
      rr(g, W * 0.18, H * 0.08, W * 0.64, H * 0.66, 6); g.fillStyle = 'rgba(220,220,225,0.85)'; g.fill();
      rr(g, W * 0.24, H * 0.22, W * 0.52, H * 0.48, 4); g.fillStyle = '#7a0d12'; g.fill(); shade(g, W * 0.24, H * 0.22, W * 0.52, H * 0.48);
      g.fillStyle = '#e8e4da'; g.fillRect(W * 0.32, H * 0.3, W * 0.36, H * 0.1);
      g.fillStyle = '#c8c8cc'; g.fillRect(W * 0.46, H * 0.06, W * 0.08, H * 0.05);
      g.strokeStyle = '#b0b0b8'; g.lineWidth = 2; g.beginPath(); g.moveTo(W * 0.5, H * 0.74); g.quadraticCurveTo(W * 0.5, H * 0.9, W * 0.7, H * 0.94); g.stroke(); return;
    }
    if (mt === 'pills') { rr(g, W * 0.3, H * 0.28, W * 0.4, H * 0.56, 4); g.fillStyle = '#e8e4da'; g.fill(); g.fillStyle = '#4a7ab0'; g.fillRect(W * 0.28, H * 0.16, W * 0.44, H * 0.14); g.fillRect(W * 0.34, H * 0.48, W * 0.32, H * 0.14); return; }
    // a bandage: a white roll
    g.fillStyle = '#e8e4da'; g.beginPath(); g.ellipse(W / 2, H / 2, W * 0.3, H * 0.3, 0, 0, 7); g.fill(); shade(g, W * 0.2, H * 0.2, W * 0.6, H * 0.6);
    g.fillStyle = '#c8c2b4'; g.beginPath(); g.ellipse(W / 2, H / 2, W * 0.1, H * 0.1, 0, 0, 7); g.fill();
    g.fillStyle = '#e8e4da'; g.fillRect(W * 0.5, H * 0.72, W * 0.36, H * 0.08);
  }
  function drawFrag(g: CanvasRenderingContext2D, W: number, H: number) {
    g.fillStyle = '#4a5a32'; g.beginPath(); g.ellipse(W / 2, H * 0.58, W * 0.26, H * 0.3, 0, 0, 7); g.fill(); shade(g, W * 0.24, H * 0.28, W * 0.52, H * 0.6);
    g.fillStyle = '#8a8f94'; g.fillRect(W * 0.42, H * 0.18, W * 0.16, H * 0.14);
    g.strokeStyle = '#8a8f94'; g.lineWidth = 3; g.beginPath(); g.moveTo(W * 0.56, H * 0.22); g.lineTo(W * 0.7, H * 0.5); g.stroke();
    g.beginPath(); g.arc(W * 0.36, H * 0.22, W * 0.07, 0, 7); g.stroke();
  }
  // a flashbang: a grey steel can with its vent holes, the spoon and pin on top
  function drawFlash(g: CanvasRenderingContext2D, W: number, H: number) {
    g.fillStyle = '#7d8388'; g.fillRect(W * 0.3, H * 0.3, W * 0.4, H * 0.58); shade(g, W * 0.3, H * 0.3, W * 0.4, H * 0.58);
    g.fillStyle = '#2b2f33'; for (let i = 0; i < 3; i++) for (let j = 0; j < 2; j++) g.fillRect(W * (0.36 + j * 0.18), H * (0.42 + i * 0.14), W * 0.1, H * 0.05);
    g.fillStyle = '#c9b45a'; g.fillRect(W * 0.3, H * 0.84, W * 0.4, H * 0.05); // the band
    g.fillStyle = '#8a8f94'; g.fillRect(W * 0.42, H * 0.18, W * 0.16, H * 0.12);
    g.strokeStyle = '#8a8f94'; g.lineWidth = 3; g.beginPath(); g.moveTo(W * 0.56, H * 0.22); g.lineTo(W * 0.72, H * 0.52); g.stroke();
    g.beginPath(); g.arc(W * 0.36, H * 0.22, W * 0.07, 0, 7); g.stroke();
  }
  // a thermobaric grenade: a fatter olive can with an orange band round it, its fuze, spoon and pin on top
  function drawTB(g: CanvasRenderingContext2D, W: number, H: number) {
    rr(g, W * 0.26, H * 0.3, W * 0.48, H * 0.6, 5); g.fillStyle = '#4c5634'; g.fill(); shade(g, W * 0.26, H * 0.3, W * 0.48, H * 0.6);
    g.fillStyle = '#c8641e'; g.fillRect(W * 0.26, H * 0.5, W * 0.48, H * 0.09); // (the band: an enhanced-blast fill)
    g.fillStyle = '#e8e2c8'; g.font = `bold ${Math.round(H * 0.11)}px sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('TB', W * 0.5, H * 0.73);
    g.fillStyle = '#8a8f94'; g.fillRect(W * 0.42, H * 0.18, W * 0.16, H * 0.13);
    g.strokeStyle = '#8a8f94'; g.lineWidth = 3; g.beginPath(); g.moveTo(W * 0.56, H * 0.22); g.lineTo(W * 0.74, H * 0.52); g.stroke();
    g.beginPath(); g.arc(W * 0.36, H * 0.22, W * 0.07, 0, 7); g.stroke();
  }
  // a smoke grenade: a grey-green can, a white band and SMOKE on it, its fuze, spoon and pin on top
  function drawSmoke(g: CanvasRenderingContext2D, W: number, H: number) {
    rr(g, W * 0.3, H * 0.28, W * 0.4, H * 0.62, 4); g.fillStyle = '#5a6150'; g.fill(); shade(g, W * 0.3, H * 0.28, W * 0.4, H * 0.62);
    g.fillStyle = '#e8e6df'; g.fillRect(W * 0.3, H * 0.36, W * 0.4, H * 0.07);
    g.fillStyle = '#e8e6df'; g.font = `bold ${Math.round(H * 0.085)}px sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('SMOKE', W * 0.5, H * 0.66);
    g.fillStyle = '#8a8f94'; g.fillRect(W * 0.43, H * 0.17, W * 0.14, H * 0.12);
    g.strokeStyle = '#8a8f94'; g.lineWidth = 3; g.beginPath(); g.moveTo(W * 0.55, H * 0.21); g.lineTo(W * 0.72, H * 0.5); g.stroke();
    g.beginPath(); g.arc(W * 0.37, H * 0.2, W * 0.06, 0, 7); g.stroke();
  }
  // a sticky grenade: a squat steel body in a tan adhesive sock, its fuze on top
  function drawSticky(g: CanvasRenderingContext2D, W: number, H: number) {
    g.beginPath(); g.ellipse(W * 0.5, H * 0.6, W * 0.26, H * 0.24, 0, 0, 7); g.fillStyle = '#9a8558'; g.fill(); shade(g, W * 0.24, H * 0.36, W * 0.52, H * 0.48);
    g.strokeStyle = 'rgba(60,48,28,0.55)'; g.lineWidth = 1.5; for (let i = -2; i <= 2; i++) { g.beginPath(); g.moveTo(W * (0.5 + i * 0.08), H * 0.38); g.lineTo(W * (0.5 + i * 0.1), H * 0.83); g.stroke(); } // (the sock's weave)
    g.fillStyle = '#8a8f94'; g.fillRect(W * 0.43, H * 0.2, W * 0.14, H * 0.17);
    g.strokeStyle = '#8a8f94'; g.lineWidth = 3; g.beginPath(); g.moveTo(W * 0.55, H * 0.24); g.lineTo(W * 0.72, H * 0.46); g.stroke();
  }
  const GEAR_COL = (d: GearDef) => (d.brand && /Sable|Paragon/.test(d.brand) ? '#5a5240' : /Kestrel|Vantage/.test(d.brand || '') ? '#4d5639' : '#2e3236');
  function drawCarrier(g: CanvasRenderingContext2D, W: number, H: number, d: GearDef) {
    const col = d.id === 'c.lite' ? '#5c5a50' : d.id === 'c.ghost' ? '#3a3d40' : GEAR_COL(d);
    // vest silhouette: shoulders, neck cut-out, body
    g.beginPath();
    g.moveTo(W * 0.2, H * 0.12); g.lineTo(W * 0.38, H * 0.12); g.quadraticCurveTo(W * 0.5, H * 0.3, W * 0.62, H * 0.12); g.lineTo(W * 0.8, H * 0.12);
    g.lineTo(W * 0.84, H * 0.86); g.lineTo(W * 0.16, H * 0.86); g.closePath();
    g.fillStyle = d.dur ? col : 'rgba(0,0,0,0)'; g.fill(); if (d.dur) shade(g, W * 0.16, H * 0.12, W * 0.68, H * 0.74);
    if (!d.dur) { g.strokeStyle = col; g.lineWidth = 4; g.stroke(); } // a rig: just the straps
    // its MOLLE webbing and the pouches it's issued with, where they're mounted
    if (d.molle) molle(g, d, W * 0.2, H * 0.48, W * 0.6, H * 0.36);
    if (d.plate) { g.strokeStyle = 'rgba(255,255,255,0.15)'; g.lineWidth = 2; rr(g, W * 0.32, H * 0.2, W * 0.36, H * 0.24, 4); g.stroke(); }
  }
  function drawPlate(g: CanvasRenderingContext2D, W: number, H: number, d: GearDef) {
    g.beginPath(); g.moveTo(W * 0.22, H * 0.22); g.lineTo(W * 0.36, H * 0.1); g.lineTo(W * 0.64, H * 0.1); g.lineTo(W * 0.78, H * 0.22); g.lineTo(W * 0.78, H * 0.9); g.lineTo(W * 0.22, H * 0.9); g.closePath();
    g.fillStyle = d.id === 'p.steel' ? '#6a6f74' : d.id === 'p.soft' ? '#3a3d40' : d.id === 'p.pe' ? '#c8c8c0' : '#2e3236'; g.fill(); shade(g, W * 0.22, H * 0.1, W * 0.56, H * 0.8);
    g.fillStyle = 'rgba(255,255,255,0.7)'; g.font = `bold ${Math.round(W * 0.13)}px Consolas, monospace`; g.textAlign = 'center';
    const lvl = d.name.match(/\(([^)]+)\)/) || d.name.match(/^(IIIA)/);
    g.fillText(lvl ? lvl[1] : '', W / 2, H * 0.6);
  }
  // what's mounted on a carrier or belt: a pair of shoulder caps, a pelvis panel, a pair of leg guards
  function drawAddon(g: CanvasRenderingContext2D, W: number, H: number, d: GearDef) {
    const col = d.id.startsWith('g.plate') ? '#6a6f74' : GEAR_COL(d) === '#2e3236' ? '#4a4f55' : GEAR_COL(d);
    g.fillStyle = col;
    if (d.kind === 'shoulder') {
      for (const x of [0.28, 0.72]) { g.beginPath(); g.ellipse(W * x, H * 0.46, W * 0.17, H * 0.3, 0, Math.PI, 0); g.lineTo(W * (x + 0.13), H * 0.74); g.lineTo(W * (x - 0.13), H * 0.74); g.closePath(); g.fill(); }
    } else if (d.kind === 'groin') {
      g.beginPath(); g.moveTo(W * 0.14, H * 0.2); g.lineTo(W * 0.86, H * 0.2); g.lineTo(W * 0.74, H * 0.5); g.lineTo(W * 0.58, H * 0.88); g.lineTo(W * 0.42, H * 0.88); g.lineTo(W * 0.26, H * 0.5); g.closePath(); g.fill();
    } else for (const x of [0.28, 0.72]) {
      if (d.id !== 'l.shin') rr(g, W * (x - 0.17), H * 0.08, W * 0.34, H * 0.42, 5), g.fill();
      if (d.id === 'l.shin' || d.id === 'l.full') rr(g, W * (x - 0.13), d.id === 'l.shin' ? H * 0.2 : H * 0.54, W * 0.26, d.id === 'l.shin' ? H * 0.7 : H * 0.38, 5), g.fill();
    }
    shade(g, W * 0.12, H * 0.08, W * 0.76, H * 0.84);
  }
  function drawHelmet(g: CanvasRenderingContext2D, W: number, H: number, d: GearDef) {
    g.fillStyle = d.id === 'h.bump' ? '#3a3d40' : d.id === 'h.fast' ? '#5a5240' : '#3d4232';
    g.beginPath(); g.moveTo(W * 0.12, H * 0.72); g.quadraticCurveTo(W * 0.14, H * 0.12, W * 0.55, H * 0.14); g.quadraticCurveTo(W * 0.9, H * 0.18, W * 0.88, H * 0.66); g.lineTo(W * 0.66, H * 0.62); g.lineTo(W * 0.62, H * 0.72); g.closePath(); g.fill(); shade(g, W * 0.12, H * 0.12, W * 0.78, H * 0.6);
    g.fillStyle = 'rgba(0,0,0,0.35)'; g.fillRect(W * 0.22, H * 0.5, W * 0.14, H * 0.1); // rail / ear cut
    if (d.prot && d.prot.some((p) => p.at === 'face')) { g.fillStyle = 'rgba(120,150,170,0.55)'; g.beginPath(); g.moveTo(W * 0.6, H * 0.4); g.lineTo(W * 0.92, H * 0.42); g.lineTo(W * 0.88, H * 0.92); g.lineTo(W * 0.62, H * 0.86); g.closePath(); g.fill(); }
  }
  // night vision: the mount and its arm, the tubes side by side (one, two, or four, the outer two canted out) with their
  // eyepieces and objective lenses (a thermal core's window in the middle of a fused set); on: drawn onto a helmet's icon,
  // small, at its brow
  function drawNvg(g: CanvasRenderingContext2D, W: number, H: number, d: GearDef, on?: boolean) {
    const v = d.nv!, n = v.tubes.length, ox = on ? W * 0.5 : 0, oy = on ? H * 0.38 : 0, s = on ? 0.48 : 1, X = (q: number) => ox + q * W * s, Y = (q: number) => oy + q * H * s;
    const tall = H > W * 1.4; // (a monocular stands upright in its cell)
    g.fillStyle = '#26292c'; rr(g, X(0.38), Y(0.04), W * 0.24 * s, H * (tall ? 0.16 : 0.24) * s, 3); g.fill(); // the mount
    const bw = Math.min(0.2, 0.84 / Math.max(2, n)), y0 = tall ? 0.24 : 0.32, th = tall ? 0.7 : 0.56;
    g.fillStyle = '#1c1e20'; rr(g, X(0.5 - (bw * n) / 2 - 0.03), Y(y0), W * (bw * n + 0.06) * s, H * th * 0.45 * s, 4); g.fill(); // the bridge / housing
    for (let i = 0; i < n; i++) {
      const cx = 0.5 + (i - (n - 1) / 2) * bw, r = bw * 0.46, out = n === 4 && (i === 0 || i === 3);
      g.fillStyle = out ? '#2e3236' : '#33383c'; rr(g, X(cx - r), Y(y0 + 0.02), W * r * 2 * s, H * th * s, 4); g.fill(); shade(g, X(cx - r), Y(y0 + 0.02), W * r * 2 * s, H * th * s);
      g.fillStyle = '#0b0d0e'; g.beginPath(); g.ellipse(X(cx), Y(y0 + th * 0.88), W * r * 0.8 * s, H * r * 0.5 * s * (tall ? 0.6 : 1), 0, 0, 7); g.fill(); // the objective
      g.fillStyle = v.phos[0] > 0.6 ? 'rgba(170,190,255,0.35)' : 'rgba(90,255,140,0.3)'; g.beginPath(); g.ellipse(X(cx - r * 0.25), Y(y0 + th * 0.84), W * r * 0.25 * s, H * r * 0.16 * s, 0, 0, 7); g.fill(); // its glint
    }
    if (v.thermal) { g.fillStyle = '#5a4a2a'; rr(g, X(0.44), Y(y0 + th * 0.48), W * 0.12 * s, H * 0.16 * s, 2); g.fill(); g.fillStyle = '#c87a2a'; g.fillRect(X(0.47), Y(y0 + th * 0.52), W * 0.06 * s, H * 0.08 * s); } // the thermal window
  }
  // a face shield (a tinted polycarbonate shield with its mounting arms) or a mandible (a curved guard
  // round the jaw); on: drawn onto a helmet's icon
  function drawFace(g: CanvasRenderingContext2D, W: number, H: number, d: GearDef, on?: boolean) {
    const ox = on ? W * 0.18 : 0, s = on ? 0.8 : 1, X = (v: number) => ox + v * W * s, Y = (v: number) => (on ? H * 0.18 : 0) + v * H * s;
    if (d.cover! < 0.9) {
      g.fillStyle = '#5a6168'; g.beginPath(); g.moveTo(X(0.18), Y(0.42)); g.quadraticCurveTo(X(0.2), Y(0.88), X(0.5), Y(0.9)); g.quadraticCurveTo(X(0.8), Y(0.88), X(0.82), Y(0.42));
      g.lineTo(X(0.7), Y(0.46)); g.quadraticCurveTo(X(0.68), Y(0.76), X(0.5), Y(0.76)); g.quadraticCurveTo(X(0.32), Y(0.76), X(0.3), Y(0.46)); g.closePath(); g.fill();
      g.fillStyle = 'rgba(0,0,0,0.4)'; for (let i = 0; i < 4; i++) g.fillRect(X(0.36 + i * 0.08), Y(0.8), W * 0.03 * s, H * 0.04 * s); // vents
      return;
    }
    g.fillStyle = d.id === 'f.rifle' ? 'rgba(90,110,120,0.85)' : 'rgba(130,170,190,0.6)';
    g.beginPath(); g.moveTo(X(0.2), Y(0.2)); g.quadraticCurveTo(X(0.5), Y(0.1), X(0.8), Y(0.2)); g.lineTo(X(0.84), Y(0.72)); g.quadraticCurveTo(X(0.5), Y(0.96), X(0.16), Y(0.72)); g.closePath(); g.fill();
    g.strokeStyle = '#1e2124'; g.lineWidth = 2; g.stroke();
    g.fillStyle = 'rgba(255,255,255,0.25)'; g.fillRect(X(0.3), Y(0.26), W * 0.12 * s, H * 0.3 * s); // glare
    g.fillStyle = '#1e2124'; g.fillRect(X(0.12), Y(0.18), W * 0.08 * s, H * 0.14 * s); g.fillRect(X(0.8), Y(0.18), W * 0.08 * s, H * 0.14 * s); // the arms
  }
  function drawBelt(g: CanvasRenderingContext2D, W: number, H: number, d: GearDef) {
    g.fillStyle = '#2a2c2e'; g.fillRect(W * 0.04, H * 0.42, W * 0.92, H * 0.18);
    if (d.molle) molle(g, d, W * 0.08, H * (d.molle[1] > 1 ? 0.18 : 0.3), W * 0.84, H * (d.molle[1] > 1 ? 0.7 : 0.45), GEAR_COL(d));
    g.fillStyle = '#8a8f94'; g.fillRect(W * 0.46, H * 0.4, W * 0.08, H * 0.22);
  }

  // MOLLE rows in a box, with the issued pouches on them
  function molle(g: CanvasRenderingContext2D, d: GearDef, x: number, y: number, w: number, h: number, col?: string) {
    const [cols, rows] = d.molle!, cw = w / cols, ch = h / rows;
    g.fillStyle = 'rgba(160,170,130,0.18)';
    for (let r = 0; r < rows * 3; r++) g.fillRect(x, y + (r + 0.5) * h / (rows * 3), w, 1.5);
    for (const [pid, px, py] of d.pouches || []) {
      const P = Gear.POUCHES[pid];
      const mw = P.mw || P.w, mh = P.mh || P.h;
      rr(g, x + px * cw + 1, y + py * ch + 1, mw * cw - 2, mh * ch - 2, 2);
      g.fillStyle = col || 'rgba(0,0,0,0.35)'; g.fill();
      g.fillStyle = 'rgba(0,0,0,0.3)'; g.fillRect(x + px * cw + 1, y + py * ch + 1, mw * cw - 2, Math.min(4, ch * 0.2)); // flap
    }
  }
  // a pouch on its own: the body, a flap, and what it's for
  function drawPouch(g: CanvasRenderingContext2D, W: number, H: number, it: GItem) {
    const P = Gear.POUCHES[it.pid], col = P.dump ? '#5a5240' : P.acc && P.acc[0] === 'med' ? '#4a3a32' : '#4d5639';
    if (P.dump) { // a wide bag with a drawstring top
      g.fillStyle = col; g.beginPath(); g.moveTo(W * 0.12, H * 0.22); g.lineTo(W * 0.88, H * 0.22); g.lineTo(W * 0.82, H * 0.9); g.lineTo(W * 0.18, H * 0.9); g.closePath(); g.fill(); shade(g, W * 0.12, H * 0.22, W * 0.76, H * 0.68);
      g.strokeStyle = '#c9b88a'; g.lineWidth = 2; g.beginPath(); g.moveTo(W * 0.14, H * 0.27); g.lineTo(W * 0.86, H * 0.27); g.stroke();
      g.fillStyle = '#8a8f94'; g.fillRect(W * 0.46, H * 0.2, W * 0.08, H * 0.12);
      return;
    }
    const n = P.acc && P.acc[0] === 'mag' ? Math.max(1, P.w) : 1, pw = W * 0.84 / n;
    for (let i = 0; i < n; i++) {
      const x = W * 0.08 + i * pw;
      // the magazine standing up out of it (rifle and pistol mag pouches are open-top)
      if (P.acc && P.acc[0] === 'mag') { g.fillStyle = '#2a2c2e'; g.fillRect(x + pw * 0.25, H * 0.06, pw * 0.5, H * 0.3); }
      rr(g, x + 2, H * 0.22, pw - 4, H * 0.7, 3); g.fillStyle = col; g.fill(); shade(g, x + 2, H * 0.22, pw - 4, H * 0.7);
      g.fillStyle = 'rgba(0,0,0,0.25)'; g.fillRect(x + 2, H * 0.22, pw - 4, H * 0.1);
    }
    if (P.acc && P.acc[0] === 'med') { g.fillStyle = '#c0302a'; g.fillRect(W * 0.44, H * 0.4, W * 0.12, H * 0.36); g.fillRect(W * 0.32, H * 0.52, W * 0.36, H * 0.12); }
    if (P.acc && P.acc[0] === 'frag') { g.fillStyle = '#8a8f94'; g.fillRect(W * 0.42, H * 0.1, W * 0.16, H * 0.14); }
  }
  function drawPack(g: CanvasRenderingContext2D, W: number, H: number, d: GearDef) {
    const col = GEAR_COL(d), big = d.grids![0][0] * d.grids![0][1];
    const bw = W * (0.5 + Math.min(0.3, big / 100)), x = W / 2 - bw / 2;
    rr(g, x, H * 0.14, bw, H * 0.78, W * 0.1); g.fillStyle = col; g.fill(); shade(g, x, H * 0.14, bw, H * 0.78);
    g.strokeStyle = 'rgba(0,0,0,0.4)'; g.lineWidth = 2; g.beginPath(); g.moveTo(x + bw * 0.12, H * 0.34); g.lineTo(x + bw * 0.88, H * 0.34); g.stroke(); // lid
    rr(g, x + bw * 0.2, H * 0.55, bw * 0.6, H * 0.28, 4); g.fillStyle = 'rgba(0,0,0,0.22)'; g.fill(); // front pocket
    g.strokeStyle = col; g.lineWidth = 4; g.beginPath(); g.arc(W / 2, H * 0.16, W * 0.12, Math.PI, 0); g.stroke(); // grab handle
    g.fillStyle = '#8a8f94'; g.fillRect(W / 2 - 3, H * 0.3, 6, H * 0.08); // buckle
  }

  // ---------------------------------------------------------------- weapon parts: a side-on shape by what it is
  function drawPart(g: CanvasRenderingContext2D, W: number, H: number, p: Part) {
    if (!p) return;
    const wood = /wood|walnut|birch/i.test(p.name), col = wood ? '#7a4a28' : p.factory ? '#2a2c2e' : /FDE|tan|desert/i.test(p.name) ? '#8a7650' : '#34383c';
    const fill = (c?: string) => { g.fillStyle = c || col; g.fill(); }, cy = H / 2;
    g.strokeStyle = 'rgba(0,0,0,0.5)'; g.lineWidth = 1.5;
    switch (p.slot) {
      case 'optic': {
        if (p.set && p.set.magnif > 1.5) { // a scope: tube, bells, turret
          rr(g, W * 0.18, cy - H * 0.1, W * 0.64, H * 0.2, 3); fill('#202224');
          rr(g, W * 0.06, cy - H * 0.2, W * 0.18, H * 0.4, 4); fill('#202224'); rr(g, W * 0.72, cy - H * 0.24, W * 0.22, H * 0.48, 4); fill('#202224');
          g.fillRect(W * 0.44, cy - H * 0.3, W * 0.1, H * 0.2);
          g.fillStyle = 'rgba(120,170,220,0.6)'; g.fillRect(W * 0.9, cy - H * 0.18, W * 0.03, H * 0.36);
        } else { // a red dot: a hood over a lens, on a mount
          rr(g, W * 0.2, H * 0.3, W * 0.6, H * 0.4, 6); fill('#202224');
          g.fillStyle = 'rgba(120,170,220,0.55)'; g.beginPath(); g.arc(W * 0.5, H * 0.5, H * 0.13, 0, 7); g.fill();
          g.fillStyle = '#e02a2a'; g.beginPath(); g.arc(W * 0.5, H * 0.5, H * 0.03, 0, 7); g.fill();
          g.fillStyle = '#202224'; g.fillRect(W * 0.28, H * 0.68, W * 0.44, H * 0.12);
        }
        break;
      }
      case 'muzzle':
        if (p.set && p.set.sup) { rr(g, W * 0.06, cy - H * 0.2, W * 0.88, H * 0.4, H * 0.15); fill('#2a2c2e'); shade(g, W * 0.06, cy - H * 0.2, W * 0.88, H * 0.4); }
        else { rr(g, W * 0.2, cy - H * 0.14, W * 0.6, H * 0.28, 3); fill(); g.fillStyle = 'rgba(0,0,0,0.6)'; for (let i = 0; i < 3; i++) g.fillRect(W * (0.36 + i * 0.12), cy - H * 0.1, W * 0.05, H * 0.2); }
        break;
      case 'barrel': case 'limbs':
        rr(g, W * 0.03, cy - H * 0.07, W * 0.94, H * 0.14, 2); fill(p.slot === 'limbs' ? '#3a3d40' : '#2a2c2e'); shade(g, W * 0.03, cy - H * 0.07, W * 0.94, H * 0.14);
        if (p.slot === 'barrel') { g.fillStyle = '#2a2c2e'; g.fillRect(W * 0.02, cy - H * 0.13, W * 0.08, H * 0.26); }
        break;
      case 'handguard': case 'pump': case 'tube': case 'slide':
        rr(g, W * 0.06, cy - H * 0.2, W * 0.88, H * 0.4, 3); fill(); shade(g, W * 0.06, cy - H * 0.2, W * 0.88, H * 0.4);
        if (p.slot === 'handguard') { g.fillStyle = 'rgba(0,0,0,0.45)'; for (let x = W * 0.1; x < W * 0.9; x += W * 0.07) g.fillRect(x, cy - H * 0.2, W * 0.03, H * 0.08); }
        if (p.slot === 'pump') { g.fillStyle = 'rgba(0,0,0,0.35)'; for (let x = W * 0.16; x < W * 0.86; x += W * 0.08) g.fillRect(x, cy - H * 0.2, W * 0.025, H * 0.4); }
        break;
      case 'stock':
        g.beginPath(); g.moveTo(W * 0.92, cy - H * 0.12); g.lineTo(W * 0.3, cy - H * 0.2); g.lineTo(W * 0.08, cy - H * 0.3); g.lineTo(W * 0.08, cy + H * 0.32); g.lineTo(W * 0.3, cy + H * 0.12); g.lineTo(W * 0.92, cy + H * 0.04); g.closePath(); fill(); shade(g, W * 0.08, cy - H * 0.3, W * 0.84, H * 0.62);
        break;
      case 'grip': case 'fg':
        g.beginPath(); g.moveTo(W * 0.3, H * 0.15); g.lineTo(W * 0.66, H * 0.15); g.lineTo(W * (p.slot === 'fg' ? 0.62 : 0.74), H * 0.88); g.lineTo(W * (p.slot === 'fg' ? 0.38 : 0.44), H * 0.88); g.closePath(); fill(); shade(g, W * 0.3, H * 0.15, W * 0.44, H * 0.73);
        break;
      case 'tac':
        rr(g, W * 0.12, H * 0.32, W * 0.64, H * 0.36, 4); fill('#202224');
        g.fillStyle = /laser/i.test(p.name) ? '#e02a2a' : '#f0e8b0'; g.beginPath(); g.arc(W * 0.8, H * 0.5, H * 0.12, 0, 7); g.fill();
        break;
      case 'mag': {
        const x0 = W * 0.3, mw = W * 0.4;
        g.beginPath(); g.moveTo(x0, H * 0.08); g.lineTo(x0 + mw, H * 0.08); g.quadraticCurveTo(x0 + mw + W * 0.06, H * 0.5, x0 + mw + W * 0.12, H * 0.92); g.lineTo(x0 + W * 0.12, H * 0.92); g.quadraticCurveTo(x0 + W * 0.06, H * 0.5, x0, H * 0.08); g.closePath(); fill(); shade(g, x0, H * 0.08, mw, H * 0.84);
        break;
      }
      default: if (p.mount === 'hsload') { // the Wolverine grip (js/parts.ts): three .22s nose-up between four knuckles, as the hand holds them
        for (let i = 0; i < 3; i++) {
          const x = W * (0.32 + i * 0.18), a = (i - 1) * 0.16;
          g.save(); g.translate(x, H * 0.62); g.rotate(a);
          g.fillStyle = '#c89a44'; g.fillRect(-W * 0.035, -H * 0.42, W * 0.07, H * 0.34); // (the case)
          g.fillStyle = '#9a6a3a'; g.beginPath(); g.moveTo(-W * 0.035, -H * 0.42); g.quadraticCurveTo(0, -H * 0.62, W * 0.035, -H * 0.42); g.fill(); // (the bullet)
          g.restore();
        }
        for (let i = 0; i < 4; i++) { rr(g, W * (0.19 + i * 0.18), H * 0.6, W * 0.12, H * 0.3, W * 0.05); fill('#3a3430'); } // (the knuckles)
        break;
      } else { // charging handle, loader, capacitor, motor: a labelled block
        rr(g, W * 0.15, H * 0.25, W * 0.7, H * 0.5, 5); fill();
        g.fillStyle = 'rgba(255,255,255,0.6)'; g.font = `bold ${Math.round(Math.min(W, H) * 0.24)}px Consolas, monospace`; g.textAlign = 'center';
        g.fillText(p.slot.slice(0, 3).toUpperCase(), W / 2, H * 0.58);
      }
    }
  }

  // ---------------------------------------------------------------- guns: the model, side-on
  let gR: THREE.WebGLRenderer | null = null, gScene: THREE.Scene | null = null, gCam: THREE.OrthographicCamera | null = null;
  // (a gun whose packs are not in yet has no picture: the cell is left empty, not remembered, and 'gunicons' goes out to the screens that show icons when it has one)
  // One wait per gun (by build code) and ONE 'gunicons' for any number that come in together: each 'gunicons' redraws a whole screen of icons, and a redraw
  // while guns are still loading would otherwise add another wait per gun per redraw (the sidearm picker froze for tens of seconds on that cascade).
  let gunWaits = false, iconsQueued = false;
  const waiting = new Set<string>();
  const iconsReady = () => { if (iconsQueued) return; iconsQueued = true; setTimeout(() => { iconsQueued = false; window.dispatchEvent(new Event('gunicons')); }, 30); };
  function gunImage(def: WeaponDef, W: number, H: number, noMag = false): HTMLCanvasElement | null {
    if (BevyView.on) return gunShot(def, W, H, noMag);
    const T = THREE;
    const m = GunModels.display(def);
    if (noMag && m.info.anim && m.info.anim.mag) m.info.anim.mag.visible = false; // (a gun with its magazine out: none on it)
    if (m.group.userData.pending) {
      gunWaits = true;
      const k = def.code || def.id;
      if (!waiting.has(k)) { waiting.add(k); GunModels.whenReady(m.group, () => { waiting.delete(k); m.group.traverse((o: any) => { if (o.isMesh) o.geometry.dispose(); }); iconsReady(); }); }
      return null;
    }
    if (!gR) {
      gR = Gfx.view('icons', { alpha: true, keep: true }).r; // (js/gfx.ts)
      gScene = new T.Scene();
      gScene.environment = G_R._envMap(gR);
      gScene.add(new T.HemisphereLight(0xe8eef5, 0x2a2622, Math.PI * 0.7));
      const key = new T.DirectionalLight(0xffffff, Math.PI * 0.9); key.position.set(1.5, 2, 0.5); gScene.add(key);
      const fill = new T.DirectionalLight(0xffffff, Math.PI * 0.35); fill.position.set(1, -0.5, -1); gScene.add(fill);
      gCam = new T.OrthographicCamera(-1, 1, 1, -1, 0.01, 20);
    }
    gR.setSize(W, H, false);
    const { group } = m;
    gScene!.add(group);
    frame(group, W, H);
    gR.render(gScene!, gCam!);
    gScene!.remove(group);
    group.traverse((o: any) => { if (o.isMesh) { o.geometry.dispose(); } });
    return gR.domElement;
  }

  // looking at its right side, muzzle to the right, fitted to the cell box
  function frame(group: THREE.Object3D, W: number, H: number) {
    const T = THREE;
    const box = new T.Box3().setFromObject(group), c = box.getCenter(new T.Vector3()), sz = box.getSize(new T.Vector3());
    const aspect = W / H, len = Math.max(sz.z, sz.y * aspect) * 1.08;
    gCam!.left = -len / 2; gCam!.right = len / 2; gCam!.top = len / aspect / 2; gCam!.bottom = -len / aspect / 2;
    gCam!.position.set(c.x + 5, c.y, c.z); gCam!.lookAt(c); gCam!.updateProjectionMatrix();
  }
  // Under ?gfx=bevy the picture comes back a frame or so after it's drawn (js/bevyview.ts studio): a gun's asked for, left empty
  // like one whose packs aren't in, drawn in its turn (one at a time, its model kept till its picture's back), and 'gunicons' sent
  // when it's in; then it's kept, by gun, cell size and magazine
  const shots = new Map<string, HTMLCanvasElement>(), shotQ: { k: string; def: WeaponDef; W: number; H: number; noMag: boolean }[] = [];
  let shotSlot = -1, shooting = false;
  function gunShot(def: WeaponDef, W: number, H: number, noMag: boolean): HTMLCanvasElement | null {
    const k = (def.code || def.id) + (noMag ? 'n' : '') + ':' + W + 'x' + H, got = shots.get(k);
    if (got) return got;
    gunWaits = true;
    if (!shotQ.some((q) => q.k === k)) { shotQ.push({ k, def, W, H, noMag }); if (!shooting) nextShot(); }
    return null;
  }
  function nextShot() {
    const T = THREE, q = shotQ[0];
    shooting = !!q;
    if (!q) return;
    const m = GunModels.display(q.def), group = m.group;
    if (q.noMag && m.info.anim && m.info.anim.mag) m.info.anim.mag.visible = false;
    const drop = () => group.traverse((o: any) => { if (o.isMesh) o.geometry.dispose(); });
    if (group.userData.pending) { GunModels.whenReady(group, () => { drop(); nextShot(); }); return; } // (its packs first)
    if (!gScene) {
      gScene = new T.Scene();
      gScene.environment = G_R._envMap(null as unknown as THREE.WebGLRenderer); // (the module's studio: js/render.ts)
      gScene.add(new T.HemisphereLight(0xe8eef5, 0x2a2622, Math.PI * 0.7));
      const key = new T.DirectionalLight(0xffffff, Math.PI * 0.9); key.position.set(1.5, 2, 0.5); gScene.add(key);
      const fill = new T.DirectionalLight(0xffffff, Math.PI * 0.35); fill.position.set(1, -0.5, -1); gScene.add(fill);
      gCam = new T.OrthographicCamera(-1, 1, 1, -1, 0.01, 20);
      shotSlot = BevyView.studioSlot();
    }
    gScene.add(group);
    frame(group, q.W, q.H);
    const ok = BevyView.studio(shotSlot, gScene, gCam!, q.W, q.H, (im) => {
      const c = document.createElement('canvas'); c.width = q.W; c.height = q.H;
      c.getContext('2d')!.putImageData(im, 0, 0);
      shots.set(q.k, c);
      drop(); shotQ.shift(); iconsReady(); nextShot();
    }, true);
    gScene.remove(group); // (walked: its picture's on its way)
    if (!ok) { drop(); setTimeout(nextShot, 100); } // (the module not started yet)
  }

  function draw(it: GItem, W: number, H: number) {
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const g = c.getContext('2d')!;
    const d = it.gid ? Gear.DEFS[it.gid] : null;
    if (it.k === 'mag') drawMag(g, W, H, it);
    else if ((it.k as string) === 'tube') drawTube(g, W, H, it);
    else if (it.k === 'ammo') drawAmmo(g, W, H, it);
    else if (it.k === 'med') drawMedItem(g, W, H, it.mt);
    else if (it.k === 'frag') drawFrag(g, W, H);
    else if (it.k === 'flash') drawFlash(g, W, H);
    else if (it.k === 'tb') drawTB(g, W, H);
    else if (it.k === 'sticky') drawSticky(g, W, H);
    else if (it.k === 'smoke') drawSmoke(g, W, H);
    else if (it.k === 'carrier') drawCarrier(g, W, H, d!);
    else if (it.k === 'plate') drawPlate(g, W, H, d!);
    else if (it.k === 'helmet') { drawHelmet(g, W, H, d!); if (it.face) drawFace(g, W, H, Gear.defOf(it.face) as GearDef, true); if (it.nvg) drawNvg(g, W, H, Gear.defOf(it.nvg) as GearDef, true); }
    else if (it.k === 'nvg') drawNvg(g, W, H, d!);
    else if (it.k === 'face') drawFace(g, W, H, d!);
    else if (it.k === 'shoulder' || it.k === 'groin' || it.k === 'legs') drawAddon(g, W, H, d!);
    else if (it.k === 'belt') drawBelt(g, W, H, d!);
    else if (it.k === 'pack') drawPack(g, W, H, d!);
    else if (it.k === 'pouch') drawPouch(g, W, H, it);
    else if (it.k === 'ifak') { // a red zip pouch with a white cross
      rr(g, W * 0.12, H * 0.08, W * 0.76, H * 0.84, 6); g.fillStyle = '#7a2420'; g.fill(); shade(g, W * 0.12, H * 0.08, W * 0.76, H * 0.84);
      g.fillStyle = 'rgba(0,0,0,0.3)'; g.fillRect(W * 0.12, H * 0.16, W * 0.76, H * 0.05);
      g.fillStyle = '#e8e4da'; g.fillRect(W * 0.43, H * 0.38, W * 0.14, H * 0.3); g.fillRect(W * 0.32, H * 0.46, W * 0.36, H * 0.12);
    }
    else if (it.k === 'part') drawPart(g, W, H, Gunsmith.PARTS[it.pid]);
    else if (it.k === 'gun') { try { const im = gunImage(it.w.def, W, H, !!it.w.noMag); if (im) g.drawImage(im, 0, 0); } catch (e) { console.warn(e); } }
    return c;
  }
  // an item drawn in its natural orientation (w x h cells), turned if it's shown turned
  function of(it: GItem, w: number, h: number, rot?: boolean) {
    // (a magazine or tube is drawn as full as it is: that's part of the key, to a round on small ones)
    const fill = it.k === 'mag' || (it.k as string) === 'tube' ? (it.cap ? Math.round(U.clamp(it.n / it.cap, 0, 1) * Math.min(it.cap, 40)) : it.n > 0 ? 1 : 0) + '/' + (it.cap || 0) : it.k === 'ammo' ? Math.ceil(fillOf(it) * 20) : it.n > 0 ? 1 : 0;
    const key = [it.k, it.k === 'gun' ? it.w.def.code + (it.w.noMag ? 'n' : '') : it.wid || it.key || it.gid || it.pid || it.mt || '', it.vid || '', it.am || '', fill, w, h, rot ? 1 : 0, it.face ? it.face.gid : '', it.nvg ? it.nvg.gid : ''].join('|');
    let url = cache.get(key);
    if (url) return url;
    gunWaits = false;
    const nw = rot ? h : w, nh = rot ? w : h, src = draw(it, nw * CELL, nh * CELL);
    let out = src;
    if (rot) { out = document.createElement('canvas'); out.width = h * CELL; out.height = w * CELL; const g = out.getContext('2d')!; g.translate(out.width, 0); g.rotate(Math.PI / 2); g.drawImage(src, 0, 0); }
    url = out.toDataURL();
    if (!gunWaits) cache.set(key, url);
    return url;
  }
  // ---------------------------------------------------------------- the HUD's ammo gauges
  // Plain white symbols, like a phone's battery: the outline of what the gun feeds from, filled as far as it's
  // loaded (a box magazine from the bottom up, a drum round its ring, a tube or a cylinder slot by slot), and the
  // round in the chamber, solid when there's one in it. kind: styleFor(def); n of cap; W x H in CSS pixels.
  function styleFor(def: WeaponDef, vid?: string) {
    const af = Gear.ammoFor(def);
    if (af.kind !== 'mag') return 'tube';
    const vp = vid && Gunsmith.PARTS[vid], vt = vp && vp.model && vp.model.mag && vp.model.mag.t;
    let st = magStyle(def);
    if (vt === 'drum' && st !== 'box') st = 'drum'; else if (st === 'drum' && vt && vt !== 'drum') st = 'straight';
    return st;
  }
  const GW = 'rgba(255,255,255,0.95)', GD = 'rgba(255,255,255,0.14)';
  function gauge(kind: string, n: number, cap: number, W: number, H: number) {
    const frac = cap ? U.clamp(n / cap, 0, 1) : n > 0 ? 1 : 0, q = kind === 'tube' || kind === 'clip' ? n : Math.round(frac * 40);
    const key = ['gauge', kind, q, cap, W, H].join('|');
    let url = cache.get(key);
    if (url) return url;
    const S = 2, c = document.createElement('canvas'); c.width = W * S; c.height = H * S;
    const g = c.getContext('2d')!; g.scale(S, S);
    const lw = 2.5; g.lineWidth = lw; g.strokeStyle = GW; g.lineJoin = 'round';
    const fillBelow = (y: number) => { g.save(); g.clip(); g.fillStyle = GD; g.fillRect(0, 0, W, H); g.fillStyle = GW; g.fillRect(0, y, W, H - y); g.restore(); g.stroke(); };
    if (kind === 'drum') { // a ring, filled round from the feed tower
      const cx = W / 2, cy = H * 0.56, R = Math.min(W, H) * 0.4;
      g.beginPath(); g.rect(cx - R * 0.3, H * 0.04, R * 0.6, cy - R - H * 0.04 + 3); g.stroke();
      g.beginPath(); g.arc(cx, cy, R, 0, 7); g.stroke();
      g.beginPath(); g.arc(cx, cy, R * 0.35, 0, 7); g.stroke();
      g.strokeStyle = GD; g.lineWidth = R * 0.5; g.beginPath(); g.arc(cx, cy, R * 0.68, 0, 7); g.stroke();
      if (frac > 0) { g.strokeStyle = GW; g.beginPath(); g.arc(cx, cy, R * 0.68, -Math.PI / 2, -Math.PI / 2 + frac * Math.PI * 2); g.stroke(); }
    } else if (kind === 'tube') { // a row of slots (two rows for a long tube), filled one by one
      const N = Math.max(1, cap), rows = N > 8 ? 2 : 1, per = Math.ceil(N / rows), cw = (W - 4) / per, ch = (H - 4) / rows;
      for (let i = 0; i < N; i++) {
        const x = 2 + (i % per) * cw + cw * 0.14, y = 2 + Math.floor(i / per) * ch + ch * 0.06;
        rr(g, x, y, cw * 0.72, ch * 0.88, Math.min(4, cw * 0.2));
        if (i < n) { g.fillStyle = GW; g.fill(); } else { g.fillStyle = GD; g.fill(); g.stroke(); }
      }
    } else if (kind === 'box' || kind === 'p90') { // a can (or the P90's top magazine), filled from the bottom
      rr(g, lw, H * 0.12, W - lw * 2, H * 0.84, 5); fillBelow(H * 0.12 + 2 + (H * 0.84 - 4) * (1 - frac));
      g.fillStyle = GW; g.fillRect(W * 0.3, 1, W * 0.4, H * 0.08);
    } else { // a box magazine (straight, curved, banana, pistol, clip): its outline, a battery's fill from the bottom
      const top = H * 0.04 + lw, bot = H - lw, mw = (kind === 'pistol' ? 0.62 : 0.66) * W, curve = kind === 'banana' ? W * 0.32 : kind === 'curved' ? W * 0.16 : 0, x0 = (W - mw - curve) / 2;
      g.beginPath(); g.moveTo(x0, top); g.lineTo(x0 + mw, top);
      g.quadraticCurveTo(x0 + mw + curve * 0.4, (top + bot) / 2, x0 + mw + curve, bot); g.lineTo(x0 + curve, bot);
      g.quadraticCurveTo(x0 + curve * 0.4, (top + bot) / 2, x0, top); g.closePath();
      fillBelow(top + 2 + (bot - top - 4) * (1 - frac));
    }
    url = c.toDataURL(); cache.set(key, url);
    return url;
  }
  // the chamber: a cartridge (or a shell), solid with a round in it, an outline without
  function chamberGauge(group: string, full: boolean, W: number, H: number) {
    const key = ['chg', group, full ? 1 : 0, W, H].join('|');
    let url = cache.get(key);
    if (url) return url;
    const S = 2, c = document.createElement('canvas'); c.width = W * S; c.height = H * S;
    const g = c.getContext('2d')!; g.scale(S, S); g.lineWidth = 2.5; g.strokeStyle = GW; g.lineJoin = 'round';
    const x = 2, w = W - 4, y = 2, h = H - 4;
    g.beginPath();
    if (group === 'shotgun') rr(g, x, y, w, h, 3);
    else { g.moveTo(x, y + h); g.lineTo(x, y + h * 0.36); g.quadraticCurveTo(x + w / 2, y - h * 0.08, x + w, y + h * 0.36); g.lineTo(x + w, y + h); g.closePath(); }
    if (full) { g.fillStyle = GW; g.fill(); } else { g.fillStyle = GD; g.fill(); }
    g.stroke();
    if (group === 'shotgun' || !full) { g.beginPath(); g.moveTo(x, y + h * 0.78); g.lineTo(x + w, y + h * 0.78); g.stroke(); } // (the shell's brass, the case mouth)
    url = c.toDataURL(); cache.set(key, url);
    return url;
  }
  /** Whether the last of() drew a gun whose model is still loading (its cell is a placeholder: show a spinner; 'gunicons' follows when it's in). */
  const pending = () => gunWaits;
  return { of, pending, chamberPic, styleFor, gauge, chamberGauge, TYPE_COL, shellCol, tipCol };
})();
ReplayEnv.Icons = Icons; // (what the replay asks of it: js/replayenv.ts)

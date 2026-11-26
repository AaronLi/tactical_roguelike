'use strict';
import { CombatLab } from './combatlab.js';
import { Med } from './medical.js';
import { Net } from './net.js';
import { R } from './render.js';
import { Me as G_Me } from './player.js';
// The combat lab's side on your screen (js/combatlab.ts, docs/combat-lab.md): the scenario asked for once the debug start is in (?lab=<name>),
// you put where your side starts (or, on no side, a free camera over the court), a panel of how it's going, the result when it's over,
// and the recording saved to a file for the replay page (lab.html).
//   F6  the scenario again       F7  this session's fights in the replay (lab.html, a tab of its own)       Shift+F7  saved to a file
// window.__lab: start(sc, o), dump(all) (resolves with the recording), cam(x, y, z, yaw, pitch) (the free camera, spectating), last (the
// last 'labEnd'), on (the last 'labOn'): for scripts (tools/lab_film.mjs).
export const LabUI = (() => {
  let el: HTMLDivElement | null = null, on: any = null, last: any = null, t0 = 0, sc = 'skirmish', o: Record<string, any> = {}, wait: ((r: any) => void) | null = null, save = false, show: Window | null = null, shown: any = null;
  let camTo: ((x: number, y: number, z: number, yaw: number, pitch: number) => void) | null = null;
  const esc = (s: unknown) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!));
  // the player's kits (?kit=): a gun and what's worn; ?gun and ?gear given as well win
  const KITS: Record<string, { gun?: string; gear?: string }> = {
    rifle: { gun: 'm4', gear: 'h.fast,c.patrol,p.ceramic' },
    smg: { gun: 'mp5', gear: 'h.bump,c.lite,p.soft' },
    shotgun: { gun: 'benelli', gear: 'h.fast,c.patrol,p.steel' },
    marksman: { gun: 'sr25', gear: 'h.fast,c.recon,p.ceramic' },
    heavy: { gun: 'm249', gear: 'h.rifle,c.heavy,p.ceramic2' },
    pistol: {},
    none: {},
  };
  // what the URL asks for, before the debug start reads it: a liner's court (a large ship, seed 9, the liner's look), docked; a
  // free camera when you're on nobody's side; the kit
  function prime(q: URLSearchParams) {
    sc = q.get('lab') || 'skirmish'; if (!CombatLab.SCENARIOS[sc]) sc = 'skirmish';
    for (const k of ['a', 'b', 'c', 'ta', 'tb', 'tc', 'ra', 'rb', 'rc', 'wa', 'wb', 'wc', 'alert', 'civ', 'T', 'pv', 'loop', 'util']) if (q.has(k)) o[k] = q.get(k) === '' ? 1 : q.get(k);
    if (!q.has('board') && !q.has('assault')) q.set('board', 'large');
    if (!q.has('seed')) q.set('seed', '9');
    if (!q.has('hull')) q.set('hull', '3');
    if (!q.has('dock')) q.set('dock', '');
    const pv = o.pv != null ? +o.pv : CombatLab.SCENARIOS[sc].pv ?? -1;
    if (pv < 0 && !q.has('spectate')) q.set('spectate', '');
    const kit = KITS[q.get('kit') || (pv >= 0 ? 'rifle' : 'none')] || KITS.rifle;
    if (kit.gun && !q.has('gun')) q.set('gun', kit.gun);
    if (kit.gear && !q.has('gear')) q.set('gear', kit.gear);
  }
  function start(s?: string, oo?: Record<string, any>) {
    if (s) sc = s; if (oo) o = oo;
    last = null; Net.toHost({ t: 'lab', sc, o });
  }
  function onMsg(m: any) {
    if (m.t === 'labOn') {
      on = m; last = null; t0 = performance.now();
      if (m.err) { draw(); return; }
      if (m.pl) { const me = G_Me as any; if (me.down || me.dead || me.out || me.hp < me.maxHp()) { me.body = Med.newBody(); me.hp = me.maxHp(); me.down = false; me.out = false; me.dead = false; me.bleed = null; me.spectating = null; me.action = null; R.setViewmodel(me.cur().def); } // (up again, whole, for the next fight)
        me.pos.set(m.pl.x, m.pl.y, m.pl.z); me.yaw = m.pl.yaw; me.pitch = 0; me.vel && me.vel.set(0, 0, 0); }
      else if (camTo && m.room) { const R = m.room, TS = R.TS, [rx, rz, rw, rh] = R.rm, lx = rw >= rh; camTo((rx + (lx ? 1 : rw * 0.5)) * TS, (R.fy || 0) + 2.5, (rz + (lx ? rh * 0.5 : 1)) * TS, lx ? -Math.PI / 2 : Math.PI, -0.22); } // (at one end of the court, under its ceiling, looking down it)
      draw();
    } else if (m.t === 'labEnd') { last = m; draw(); }
    else if (m.t === 'labTk') { if (on && on.i === m.i) { on.up = m.up; on.sh = m.sh; on.at = m.at; } }
    else if (m.t === 'labRec') {
      (window as any).__labRec = m.rec;
      if (wait) { const w = wait; wait = null; w(m.rec); }
      if (show) { shown = m.rec; try { show.postMessage({ labRec: shown }, location.origin); } catch (e) { /* (not open yet: it asks, labReady) */ } }
      if (save) { save = false; const b = new Blob([JSON.stringify(m.rec)], { type: 'application/json' }), a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = `lab-${sc}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); }
    }
  }
  function dump(all = false): Promise<any> { return new Promise((r) => { wait = r; Net.toHost({ t: 'labDump', all: all ? 1 : 0 }); }); }
  function pct(v: number | null) { return v == null ? '-' : Math.round(v * 100) + '%'; }
  function draw() {
    if (!el) { el = document.createElement('div'); el.id = 'labPanel'; el.style.cssText = 'position:fixed;right:10px;top:10px;z-index:9000;background:rgba(8,12,16,.82);color:#d8e6ee;font:12px/1.45 ui-monospace,Consolas,monospace;padding:8px 11px;border:1px solid #33505c;border-radius:4px;max-width:440px;pointer-events:none;white-space:pre-wrap'; document.body.appendChild(el); }
    if (!on) { el.textContent = 'combat lab: setting up'; return; }
    if (on.err) { el.textContent = 'combat lab: ' + on.err; return; }
    const t = last ? last.sum.t : on.at != null ? on.at : (performance.now() - t0) / 1000;
    let h = `<b>COMBAT LAB · ${esc(on.sc)}</b>  #${on.i}  ${t.toFixed(1)}s / ${on.T}s\n<span style="color:#8fa9b5">${esc(on.desc)}</span>\n`;
    on.sides.forEach((s: any, i: number) => { h += `${i === on.pv ? '★ ' : ''}${esc(s.name)} (${s.wear}, ${s.role})  ${on.up ? on.up[i] : s.n}/${s.n} up${on.sh ? `, ${on.sh[i]} shots` : ''}\n`; });
    if (on.pv >= on.sides.length) h += '★ You\n';
    if (last) {
      const S = last.sum;
      h += `\n<b style="color:#ffd27a">OVER: ${esc(last.name || 'nobody')} ${last.winner == null ? '' : 'won'}</b> (${esc(last.why)}, ${S.t}s)\n`;
      h += 'side        left  shots  hits  acc   dmg   kills react cover\n';
      for (const s of S.sides) h += `${esc(s.name.padEnd(11).slice(0, 11))} ${String(s.left + '/' + s.n).padEnd(5)} ${String(s.shots).padEnd(6)} ${String(s.hits).padEnd(5)} ${pct(s.acc).padEnd(5)} ${String(Math.round(s.dmg)).padEnd(5)} ${String(s.kills).padEnd(5)} ${s.react == null ? '-    ' : (s.react + 's').padEnd(5)} ${pct(s.coverK)}\n`;
      for (const [id, p] of Object.entries<any>(S.players)) h += `you (${esc(id.slice(2, 8))}): hits ${p.hits}, kills ${p.kills}, took ${Math.round(p.taken)} in ${p.hitBy} hits${p.dead ? ', down' : ''}\n`;
      h += o.loop ? '\nnext one in a moment…' : '\nF6 again · F7 replay · Shift+F7 save';
    } else h += '\nF6 again · F7 replay · Shift+F7 save';
    el.innerHTML = h;
  }
  // its keys, and the clock on the panel
  function init(q: URLSearchParams, cam: typeof camTo) {
    camTo = cam;
    window.addEventListener('keydown', (e) => {
      if (e.code === 'F6') { e.preventDefault(); start(); }
      else if (e.code === 'F7') { e.preventDefault(); if (e.shiftKey) save = true; else show = window.open('lab.html', 'combatlab'); Net.toHost({ t: 'labDump', all: 1 }); }
    });
    setInterval(() => { if (on && !last) draw(); }, 250);
    window.addEventListener('message', (e) => { if (e.origin === location.origin && e.data && e.data.labReady && show && shown) show.postMessage({ labRec: shown }, location.origin); }); // (the replay's page, loaded: it asks for what it's to show)
    // your wounds, for the recording: how much, from where (to tell whose round it was), whether it put you down
    const me = G_Me as any, aw = me.applyWounds;
    me.applyWounds = function (w: any, from: any, friendly?: boolean) {
      const hp0 = this.hp, dn0 = !!(this.down || this.dead), r = aw.call(this, w, from, friendly);
      if (on && !on.err && !friendly) { const d = hp0 - this.hp, k = !dn0 && !!(this.down || this.dead); if (d > 0 || k) Net.toHost({ t: 'labPh', d: Math.max(0, d), hp: this.hp, f: from && from.isVector3 ? [from.x, from.y, from.z] : null, k: k ? 1 : 0 }); }
      return r;
    };
    (window as any).__lab = { start, dump, cam: (x: number, y: number, z: number, yaw: number, pitch: number) => camTo && camTo(x, y, z, yaw, pitch), get last() { return last; }, get on() { return on; }, scenarios: Object.fromEntries(Object.entries(CombatLab.SCENARIOS).map(([k, v]) => [k, v.desc])) };
    void q;
  }
  return { prime, init, start, onMsg, dump, KITS };
})();

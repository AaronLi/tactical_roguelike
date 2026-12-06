'use strict';
import { THEMES, WEAPONS, ammoOk, calOf } from './data.js';
import { Game } from './game.js';
import { Gear } from './gear.js';
import { LabUI } from './labui.js';
import { Landing } from './landing.js';
import { Net } from './net.js';
import { Gunsmith } from './parts.js';
import { Me as G_Me } from './player.js';
import { R } from './render.js';
import { Route } from './route.js';
import { Space } from './space.js';
import { SpaceData } from './spacedata.js';
import { Views } from './views.js';
// Debug start: open the game with a URL that goes straight to where you want to look, past the menu, the route map, the
// sidearm picker and the helicopter. For testing by hand, and for tools driving the game (the browser checks agents run).
//   ?play                 a solo level (the first route option); with a value, that kind of place: ?play=warehouse
//                         (a theme's name, or part of it, or its index in THEMES: js/data.ts)
//   ?level=N              the level number (harder suspects, more of them: as the run would have it at N)
//   ?gun=<weapon id>      your primary, its factory build; ?parts=slot:partId,slot:partId changes parts on it
//                         (?gun=m4&parts=optic:op.bc.0,tacL:tac.bc.0)
//   ?mags=<n>             spare magazines (or loads) for that gun, wherever they fit on you: 3 if not given, 0 for none
//   ?ammo=<type>          that gun (and its spare loads) loaded with that ammo: ?ammo=tracer (js/data.ts G_AMMO)
//   ?side=<weapon id>     your sidearm (the P9 otherwise)
//   ?gear=<id>,<id>       gear put on you (js/gear.ts ids): worn, or fitted to what it goes on (a helmet, a carrier, a belt: one's
//                         put on if you've none, and whatever's in the way taken off): ?gear=n.pano for the panoramic night vision
//                         on a high-cut helmet; ?nvg flips night vision down to start with
//   ?leader               a leader in the level for sure (one is at random from level 2: js/server.ts spawnEnemies)
//   ?nofoes               nobody in the level; ?stronghold makes it one (js/route.ts); ?night makes it a night level
//                         (the lights out: js/level.ts nightify)
//   ?hangar               the hangar between levels instead of a level (the shop, the gunsmith, the range)
//   ?fly                  the game in space (docs/space.md): at the helm of the squad's ship, lifting off the hangar's pad
//   ?board=<class>        straight to a boarding mission: transport, small, medium, large or capital; &other=transport a second ship off her; &obj=artifact|hvt|destruct; &hull=0..2 whose ship;
//                         &dock: already against her hull, standing in the airlock; &ship=<id> the squad's ship (kestrel, atlas, wraith)
//   ?mousedbg             (with any of these, or alone) a panel of what the browser reports the mouse moved, with and without a button held
//   ?assault=<place>      straight to a planetary assault on that kind of place (&dock: set down on its pad)
//   ?spectate             (with &board...&dock) a free camera to watch the fight from: you stay in the squad's ship, out of it, and the
//                         camera flies (WASD, Space up, C down, Shift faster, the mouse to look)
//   ?lab=<scenario>       the combat lab (docs/combat-lab.md, js/combatlab.ts): a liner's court (?board=large&seed=9&hull=3&dock unless
//                         given), the scenario's sides put in it, recorded; &kit=rifle|smg|shotgun|marksman|heavy|pistol your loadout;
//                         &a=4&b=4 how many, &ta=grunt,rusher their types, &ra=push|hold|patrol their roles, &pv=0|1|-1 your side, &civ, &alert, &T, &loop
//   ?tick                 stepped by a timer, not animation frames: it keeps running in a window that isn't shown (scripts, agents)
// It plays as if the mouse were captured (no click-to-play screen). When it's there, window.__debugReady is true and
// DebugStart.ready resolves: scripts wait on that. Add ?mute to keep it quiet.
export const DebugStart = (() => {
  const q = new URLSearchParams(location.search);
  if (q.has('lab')) LabUI.prime(q); // (the combat lab's: the ship, the dock, the camera and your kit, as if the URL had said them)
  const sleep = (s: number) => new Promise<void>((r) => setTimeout(r, s * 1000));
  const until = async (f: () => unknown, max = 60) => { const t0 = performance.now(); while (!f() && performance.now() - t0 < max * 1000) await sleep(0.1); return !!f(); };
  // ?tick: the game stepped by a timer instead of animation frames (a browser hands a page no frames while its window isn't
  // shown: a hidden pane, a tab driven by a script, and the game would stand still). Set before the game's loop first asks for one.
  if (q.has('tick')) {
    const ch = new MessageChannel(); let cbs: FrameRequestCallback[] = [];
    ch.port1.onmessage = () => { const c = cbs, t = performance.now(); cbs = []; for (const f of c) f(t); };
    window.requestAnimationFrame = (f: FrameRequestCallback) => { cbs.push(f); setTimeout(() => ch.port2.postMessage(0), 16); return 1; };
  }
  let done: () => void = () => {};
  const ready = new Promise<void>((r) => { done = r; });
  const say = (m: string) => console.log('[debug start] ' + m);

  function themeOf(v: string | null): number | null {
    if (v == null || v === '') return null;
    if (/^\d+$/.test(v)) return +v;
    const k = v.toLowerCase(), i = (THEMES as { name: string }[]).findIndex((t) => t.name.toLowerCase().includes(k));
    if (i < 0) say(`no place called "${v}": ${(THEMES as { name: string }[]).map((t) => t.name).join(', ')}`);
    return i < 0 ? null : i;
  }
  // the build: the gun's factory build with ?parts changed on it
  function buildOf(id: string) {
    const b: Record<string, string> = Object.assign({}, Gunsmith.defaultBuild(id));
    for (const kv of (q.get('parts') || '').split(',').filter(Boolean)) {
      const [slot, pid] = kv.split(':');
      if (!slot) continue;
      if (!pid || pid === 'none') delete b[slot]; else b[slot] = pid;
    }
    return b;
  }
  function arm() {
    const side = q.get('side'), gun = q.get('gun'), Me = G_Me;
    if (side && WEAPONS[side]) Me.setSidearm(side);
    Me.sidearmChosen = true; // (no picker)
    if (gun) {
      if (!WEAPONS[gun]) { say(`no weapon "${gun}"`); return; }
      const w = Me.makeWeapon(gun, buildOf(gun) as any);
      Me.weapons[w.def.slot] = w;
      say(`${w.def.name}: ${JSON.stringify(w.def.build || {})}`);
      const amq = q.get('ammo'); // (?ammo=tracer: the gun and its spares loaded with that, if its calibre takes it)
      if (amq) { const am = ammoOk(calOf(w.def), amq); if (am === amq) { w.ammo = am; w.tube = w.tube.map(() => am); if (w.chamber) w.chamber = am; } else say(`no ${amq} for ${w.def.name}`); }
      // and spare loads for it (?mags=N, 3 if not given; 0 for none): full magazines, or boxes of rounds for a tube or a cylinder,
      // wherever they fit on you
      const nm = Math.max(0, Math.min(12, q.has('mags') ? +(q.get('mags') || 0) : 3)), mag = Gear.ammoFor(w.def).kind === 'mag';
      let got = 0;
      for (let i = 0; i < nm; i++) if (Gear.stow(Me, Gear.ammoItem(w.def, mag ? null : 12, w.ammo))) got++;
      if (nm) say(`${got} spare ${mag ? 'magazine' : 'load'}${got === 1 ? '' : 's'}${got < nm ? ` (no room for ${nm - got})` : ''}`);
    }
    for (const id of (q.get('gear') || '').split(',').filter(Boolean)) {
      const Gr = Gear, d = Gr.DEFS[id];
      if (!d) { say(`no gear "${id}"`); continue; }
      const it = Gr.gearItem(id), on = Gr.MOUNTS[d.kind];
      if (on) {
        if (!Me.kit[on]) Me.kit[on] = Gr.gearItem(on === 'helmet' ? 'h.fast' : on === 'carrier' ? 'c.patrol' : 'b.battle');
        const h = Me.kit[on], c = Gr.clash(h, d.kind, it);
        if (c) h[c.k] = null;
        h[d.kind] = it;
      } else Me.kit[d.kind] = it;
      if (d.kind === 'nvg' && q.has('nvg')) it.dn = true;
      say(`wearing ${d.name}`);
    }
  }
  // In the level at once, playable without a click (a script driving the page has no mouse to capture): taken as captured till
  // someone really clicks. Then the first click captures the mouse (and isn't a shot), and from then on it's the real state
  // (Esc lets it go and pauses, as ever).
  function captured() {
    const g = Game, cv = R.renderer.domElement;
    let real = false;
    Object.defineProperty(g, 'locked', { get: () => (real ? document.pointerLockElement === cv || !!g.softLocked : true), set: () => {}, configurable: true }); // (soft-locked counts: the sensor station's hologram lets the mouse go, js/space.ts holoFocus)
    document.addEventListener('pointerlockchange', () => { if (document.pointerLockElement === cv) real = true; });
    window.addEventListener('mousedown', (e) => {
      if (g.phase !== 'level' || document.pointerLockElement === cv || (g as any).holoCursor || (e.target !== cv && e.target !== document.body)) return;
      if (real) return; // (once captured for real, the game's own click-to-play does it)
      e.stopImmediatePropagation(); e.preventDefault(); g.lock();
    }, true);
    for (const id of ['pause', 'clickToPlay']) { const e = g.$(id); if (e) e.classList.add('hidden'); }
  }

  // ?spectate: you're put out of the way in the squad's own ship (where nobody aboard her comes looking: the mission goes on, the
  // ship's docked), standing still and unarmed, and the camera's your own: flown with the movement keys, looked round with the mouse.
  let camTo: ((x: number, y: number, z: number, yaw: number, pitch: number) => void) | null = null;
  function spectate() {
    const Me = G_Me as any, Sp = Space as any, cam = R.camera, at = new THREE.Vector3(), f = new THREE.Vector3(), rt = new THREE.Vector3();
    at.set(Me.pos.x, Me.pos.y + 1.6, Me.pos.z); // (the camera starts where you stood: in her airlock, with &dock)
    camTo = (x, y, z, yaw, pitch) => { at.set(x, y, z); Me.yaw = yaw; Me.pitch = pitch; }; // (put elsewhere: the combat lab's, over the court)
    if (Sp.S && Sp.S.on) { const p = Sp.seatPos(0); Me.seat = null; Me.pos.set(p.x, p.y, p.z); }
    Me.stowed = true;
    const place = () => { cam.position.copy(at); cam.rotation.set(Me.pitch, Me.yaw, 0); if (R.vm) R.vm.visible = false; };
    Me.update = function (dt: number) {
      if (Game.map) { this.stepRounds(dt); this.stepFrags(dt); } // (the rounds in flight are flown on this screen, everyone's: js/player.ts stepRounds)
      const k = this.keys || {}, v = (k.ShiftLeft || k.ShiftRight ? 24 : 7) * dt;
      f.set(-Math.sin(this.yaw) * Math.cos(this.pitch), Math.sin(this.pitch), -Math.cos(this.yaw) * Math.cos(this.pitch)); rt.set(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
      if (k.KeyW) at.addScaledVector(f, v); if (k.KeyS) at.addScaledVector(f, -v);
      if (k.KeyD) at.addScaledVector(rt, v); if (k.KeyA) at.addScaledVector(rt, -v);
      if (k.Space) at.y += v; if (k.KeyC) at.y -= v;
      this.mouse.l = this.mouse.r = false;
      this.sendState(dt); place();
    };
    const up = Sp.update; Sp.update = function (...a: unknown[]) { const r = up.apply(this, a); place(); return r; }; // (after the ship's own camera, if it sets one)
    say('spectating: WASD, Space/C, Shift, the mouse');
  }
  async function run() {
    const th = themeOf(q.get('play')), lvl = q.has('level') ? Math.max(1, +q.get('level')! || 1) : null;
    // (&host: a room others can join (its code in Net.code), not a solo game: for a test with a second player)
    // (the models in first, and the hangar's scene parsed, as the menu's buttons wait for them: Game.needModels)
    await new Promise<void>((res) => Game.needModels(res));
    if (q.has('host')) { Game.host(); await until(() => !!Net.code, 30); } else Game.solo();
    await sleep(0.8);
    // (the host's simulation is in its own thread, js/serverlink.ts: what's wanted of it is asked, as the lobby and the menus ask)
    const space = q.has('board') || q.has('assault') || q.has('fly');
    if (q.has('hangar') || space) {
      // (the game in space starts in the hangar: js/spaceserver.ts startRun)
      Net.toHost({ t: 'startRun', dbg: q.has('ship') ? { fleet: { owned: [q.get('ship')], ship: q.get('ship') } } : {} }); // (dbg: a debug start's, so no sidearm picker)
      if (!SpaceData.ON) { await until(() => Game.phase === 'route'); arm(); Net.toHost({ t: 'toShop' }); }
      await until(() => Game.hub && G_Me.pos && !Game.$('veil').classList.contains('on'), 30);
      if (SpaceData.ON) arm();
      const Sp = Space, helm = () => { (G_Me as any).fLatch = false; const m = G_Me as any, p = Sp.seatPos(0); m.seat = 0; m.pos.set(p.x, p.y, p.z); m.yaw = p.yaw; m.pitch = 0; m.crouch = true; m.stowed = true; Sp.S.ctl = Net.myId; Net.toHost({ t: 'seat', s: 0 }); };
      if (q.has('board') || q.has('assault')) {
        // straight to a mission: a ship to board (?board=small|medium|large, &obj=artifact|hvt|destruct) or a base (?assault=<place>), at
        // the helm as she comes out of the jump; &dock: against the hull (or on the pad) already
        const size = (SpaceData.SIZES as Record<string, unknown>)[q.get('board') || ''] ? q.get('board') : 'small', pth = themeOf(q.get('assault'));
        helm();
        Net.toHost({ t: 'dbgMs', ms: { kind: q.has('assault') ? 'assault' : 'board', size, other: q.get('other'), wing: q.has('wing'), obj: q.get('obj'), th: q.has('assault') ? pth : q.has('hull') ? SpaceData.TH0 + (+q.get('hull')! || 0) : undefined, seed: q.has('seed') ? +q.get('seed')! : undefined, diff: lvl || 1, night: q.has('night'), fuse: q.has('fuse') ? +q.get('fuse')! : undefined } });
        await until(() => !Game.hub && Game.phase === 'level' && Sp.S.on && Sp.S.kind !== 'hub' && !Game.$('veil').classList.contains('on'), 40);
        if (q.get('gun') || q.get('gear')) arm();
        if (q.has('dock')) {
          await until(() => !Sp.S.ftl, 12);
          if (Sp.S.kind === 'assault') { Sp.S.stage = 'atmo'; (Sp as any).dbgStage('atmo'); }
          if (Sp.S.kind !== 'board') Net.toHost({ t: 'sdock', on: 1 });
          (Sp as any).dbgDock();
          await sleep(0.6); (G_Me as any).seat = null; G_Me.crouch = false; G_Me.stowed = false; Net.toHost({ t: 'seat', s: -1 });
          const L = SpaceData.layout(Sp.S.def), w = Sp.S.kind === 'board' ? SpaceData.toWorld(Sp.S.berth, 0, L.FB + 0.02, L.zw + 0.7) : SpaceData.toWorld(Sp.S.berth, 0, L.FM + 0.02, L.z1 - 1.5); G_Me.pos.set(w.x, w.y, w.z); G_Me.yaw = Sp.S.berth.yaw + (Sp.S.kind === 'board' ? 0 : Math.PI); // (breaching: behind the low wall)
        }
        if (q.has('nofoes')) { Net.toHost({ t: 'noFoes' }); await sleep(0.5); }
      } else if (q.has('fly')) { helm(); await sleep(0.3); (Sp as any).dbgLaunch(); }
    } else {
      // the level the route would build: its place and number set as it starts (js/server.ts startLevel: dbg)
      Net.toHost({ t: 'startRun', dbg: { classic: true, th: th == null ? undefined : th, lvl: lvl == null ? undefined : lvl, leader: q.has('leader'), stronghold: q.has('stronghold'), night: q.has('night'), seed: q.has('seed') ? +q.get('seed')! : undefined } });
      await until(() => Game.phase === 'route' && Game.run.routeMap);
      arm();
      const g0 = Game;
      g0.pickRoute(Route.options(g0.run.routeMap!, g0.run.routeSt!.path[g0.run.routeSt!.path.length - 1])[0]);
      await until(() => Game.phase === 'level' && G_Me.pos && Game.map);
      if (q.get('gun') || q.get('gear')) arm(); // (the level's kit is dealt as it starts: the gun and gear again on top of it)
      // out of the helicopter: the flight skipped, then out of the seat (js/landing.ts interact: F held long enough)
      const L = Landing;
      // (until out: a slow level, shaders still compiling, may take a while to touch down, and the seat can't be left before it has)
      if (L && G_Me.seat != null) {
        const t0 = performance.now();
        while (G_Me.seat != null && performance.now() - t0 < 15000) { (G_Me as any).fLatch = false; L.interact(G_Me, 10, true); await sleep(0.3); }
        if (G_Me.seat != null) say('still in the helicopter after 15 s');
      }
      await until(() => !Game.$('veil').classList.contains('on'), 15); // (and the loading screen gone)
      if (q.has('nofoes')) { Net.toHost({ t: 'noFoes' }); await until(() => ![...Views.enemies.values()].some((e) => e.alive), 5); }
    }
    captured();
    if (q.has('spectate')) spectate();
    if (q.has('lab')) { LabUI.init(q, (x, y, z, yw, pt) => camTo && camTo(x, y, z, yw, pt)); LabUI.start(); }
    (window as any).__debugReady = true;
    say(`ready: ${Game.hub ? 'the hangar' : `level ${Game.level}, ${(Game.map && Game.map.theme && Game.map.theme.name) || '?'}`}`);
    done();
  }
  // ?mousedbg: what the browser says the mouse moved, with no button held and with one held, side by side: the events a second,
  // the mean of |movementX| + |movementY| an event, and their sum a second, over the last three seconds of each. Sweep the mouse
  // at one steady pace with and without a button down: if the sums differ, the browser is scaling the movement it reports by
  // whether a button's held (the game makes nothing of the buttons when it turns the view: js/player.ts lookBy), and "raw" says
  // whether it gave the unaccelerated movement that was asked for (js/game.ts lock: Safari has none to give).
  if (q.has('mousedbg')) window.addEventListener('load', () => {
    const el = document.createElement('div'); el.style.cssText = 'position:fixed;left:8px;top:8px;z-index:99999;background:rgba(0,0,0,.75);color:#9fe8b0;font:12px/1.5 monospace;padding:6px 10px;white-space:pre;pointer-events:none';
    document.body.appendChild(el);
    const ev: { t: number; d: number; b: number }[] = []; let raw = '?';
    document.addEventListener('mousemove', (e) => { if (e.isTrusted) ev.push({ t: performance.now(), d: Math.abs(e.movementX) + Math.abs(e.movementY), b: e.buttons ? 1 : 0 }); }, true);
    document.addEventListener('pointerlockchange', () => { raw = document.pointerLockElement ? 'asked for; see the console if it was refused' : '-'; });
    const last = [null, null] as (string | null)[];
    setInterval(() => {
      const now = performance.now(); while (ev.length && now - ev[0].t > 3000) ev.shift();
      for (const b of [0, 1]) { const l = ev.filter((q2) => q2.b === b); if (l.length > 20) { const span = Math.max(0.2, (l[l.length - 1].t - l[0].t) / 1000), sum = l.reduce((a2, q2) => a2 + q2.d, 0); last[b] = `${(l.length / span).toFixed(0).padStart(4)} events/s   ${(sum / l.length).toFixed(2).padStart(6)} px/event   ${(sum / span).toFixed(0).padStart(6)} px/s`; } }
      el.textContent = `mouse, as the browser reports it (devicePixelRatio ${window.devicePixelRatio})\nno button: ${last[0] || 'move the mouse'}\nbutton held: ${last[1] || 'hold a button and move it'}\nsensitivity setting ${Game && Game.settings ? Game.settings.sens : '?'}, raw movement ${raw}`;
    }, 300);
  });
  if (q.has('play') || q.has('hangar') || q.has('lab') || q.has('board') || q.has('assault') || q.has('fly')) window.addEventListener('load', () => setTimeout(() => { run().catch((e) => console.error('[debug start]', e)); }, 300));
  return { run, ready };
})();


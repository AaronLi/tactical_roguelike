'use strict';
import { NV } from './nightvision.js';
import { Gfx, GfxView } from './gfx.js';
import { BundlesEnv } from './bundlesenv.js';
import { ReplayEnv } from './replayenv.js';
import { AudioEnv } from './audioenv.js';
import { Ambience } from './ambience.js';
import { Arsenal } from './arsenal.js';
import { Audio } from './audio.js';
import { BarkPlay } from './barkplay.js';
import { Ballistics } from './ballistics.js';
import { Bolts } from './bolts.js';
import { Callsigns } from './callsigns.js';
import { Career } from './career.js';
import { Cloud } from './cloud.js';
import { Course } from './course.js';
import { Damage } from './damage.js';
import { CALIBERS, calOf, ENEMIES, ENEMY_GEAR, gearTier, MODE_NAME, THEMES, WEAPONS } from './data.js';
import { Pad } from './gamepad.js';
import { Gear } from './gear.js';
import { Models } from './glb.js';
import { GunAudio } from './gunaudio.js';
import { GunSounds } from './gunsounds.js';
import { GunMaterials } from './gunmaterials.js';
import { GunModels } from './gunmodels.js';
import { GunsmithUI } from './gunsmith.js';
import { Handling } from './handling.js';
import { Hangar } from './hangar.js';
import { Highlights } from './highlights.js';
import { HUD } from './hud.js';
import { Humans } from './humans.js';
import { Icons } from './icons.js';
import { InvUI } from './invui.js';
import { LabUI } from './labui.js';
import { Landing } from './landing.js';
import { Level } from './level.js';
import { LightGrid } from './lightgrid.js';
import { Loadout } from './loadout.js';
import { Loot } from './loot.js';
import { Med } from './medical.js';
import { MenuShow } from './menushow.js';
import { Net } from './net.js';
import { Gunsmith } from './parts.js';
import { Me as G_Me } from './player.js';
import { Prof } from './profiler.js';
import { Prep } from './prep.js';
import { Range } from './range.js';
import { R as G_R } from './render.js';
import { Rig as G_Rig } from './rig.js';
import { Route } from './route.js';
import { ServerHost } from './serverhost.js';
import { ServerLink } from './serverlink.js';
import { ShipModel } from './shipmodel.js';
import { ShopUI } from './shopui.js';
import { ShotLog } from './shotlog.js';
import { Sim } from './sim.js';
import { Space } from './space.js';
import { SpaceData } from './spacedata.js';
import { makeClientRun, ClientRun } from './clientrun.js';
import { Stickers } from './stickers.js';
import { Touch } from './touch.js';
import { Hooks, U } from './util.js';
import { Views } from './views.js';
import { SmokeFx } from './smokefx.js';
import { World } from './world.js';
import { Wind } from './wind.js';
import { SpaceNet } from './spacenet.js';
import { SnapDelta } from './snapdelta.js';
// (js/profiler.ts wraps Game.loop and the Me methods when js/main.ts calls Prof.install(), after every file has run; this file imports it only for line/save/reset)
// Glue: menus, lobby, phase transitions, message dispatch, pointer lock, main loop.
// a DOM event whose target is known to be an element of type T (the handlers below are bound on a container, and read what was clicked)
type GmEvt<T extends Element = HTMLElement> = Event & { target: T };
// the attachments box's wheels (one per part on offer): a strip of faces scrolling, a stop easing out onto one, then landed
interface GmWheel { landed: boolean; stop: { t0: number; o0: number; o1: number; T: number } | null; off: number; strip: string[] | null }
interface GmAboxUI { key: string; wheels: GmWheel[]; hover?: string }
// a first aid cabinet as the host sends it: [open, [[item, count, x, y, rotated]...], version]
type GmCabItem = [string, number, number, number, number];
type GmCab = [number, GmCabItem[], number?];
// a team locker item: [tid, x, y, rotated, packed item]
type GmTeamItem = [string, number, number, number, string];
// the host's route: its seed and act (the map is rebuilt from them), the path taken, and each player's vote
interface GmRoute { seed: number; act: number; path?: number[]; votes?: Record<string, number> }
// the mission report the shop shows (more fields than these; only these are read here)
interface GmReport { civKilled: number; unauth: number; allRescued?: boolean; stronghold?: boolean; [k: string]: any }
// where the game is: the menu, the lobby, the route map, a level (the hangar between levels is a 'level' too: this.hub), the game-over table. ('shop' is
// only ever the host's word for the hangar phase: this.phase is never set to it)
type GmPhase = 'menu' | 'lobby' | 'route' | 'level' | 'shop' | 'gameover';
// the full-screen panels this.screen shows one of (index.html)
type GmScreen = 'menu' | 'lobby' | 'shop' | 'route' | 'gameover' | 'pause' | 'career';
// the sliders in the menu, and the keys they keep in storage
type GmSetting = 'sens' | 'padSens' | 'touchSens' | 'fov' | 'vol' | 'loadKit' | 'scale';
// what the host tells the clients (js/server.ts), by t: onMsg dispatches on it
type GmMsgKind = 'smoke' | 'wind' | 'stk' | 'eround' | 'eInfo' | 'welcome' | 'roster' | 'arms' | 'rvotes' | 'newrun' | 'veil' | 'phase' | 'snap' | 'rfx' | 'bstk' | 'hole' | 'dpart' | 'dfall' | 'rpath' | 'npath' | 'skin' | 'loot' | 'lootRm' | 'glass' | 'crack' | 'lootGot' | 'team' | 'cab' | 'sbox' | 'abox' | 'wcase' | 'eshot' | 'shot' | 'nade' | 'boom' | 'course' | 'crun' | 'flash' | 'kill' | 'incap' | 'edown' | 'saved' | 'stock' | 'took' | 'ereload' | 'clear' | 'treat' | 'applying' | 'revive' | 'chat' | 'ping' | 'ffhit' | 'left' | 'door' | 'order' | 'shout' | 'radio' | 'evid' | 'evtake' | 'evsec' | 'cuffed' | 'refund' | 'labOn' | 'labEnd' | 'labRec' | 'labTk' | 'bark' | 'mode';
// the map as js/damage.ts takes it (its own cut-down shape of a level's)
type GmDmgMap = Parameters<typeof Damage.apply>[0];
// the turning figure of you in the menu (lookPreview)
interface GmPreview { r: THREE.WebGLRenderer; v: GfxView; sc: THREE.Scene; cam: THREE.PerspectiveCamera; rig: Rig | null; yaw: number }
// the attachments box as the host sends it: [open, { player id: [their three part ids, the one they took] }]
type GmAbox = [number, Record<string, [string[], (string | null)?]>];
// the sticker box: [the sticker (a file name), who took it (0: no one yet)]
type GmSbox = [string, string | 0];
// where the sidearm web is panned and zoomed to
interface GmArmView { x: number; y: number; z: number }
export const Game = {
  phase: 'menu' as GmPhase,
  map: null as LvMap | null,
  level: 0,
  roster: {} as Record<string, any>,
  extract: { active: false, votes: 0, need: 0, civDead: 0, voted: false }, // order restored; the vote to leave
  enemiesLeft: 0,
  chatOpen: false,
  locked: false,
  escHeld: false, escAt: -1e9, lockAt: -1e9, lockOnEscUp: false, pauseAt: -1e9, // (Esc down now, when it last went down, when the mouse was last captured, a capture waiting for Esc to come up: lock; when the pause menu last came up)
  softLocked: false, // (playing on a controller or a touch screen, with no pointer lock to be had: counts as locked; js/gamepad.ts, js/touch.ts)
  holoCursor: false, // (focused on the sensor station's hologram: the mouse let go to point at it, still counted as locked: js/space.ts holoFocus)
  runStarted: false,
  // the run: what's this one's alone and its game's rules on the page (js/clientrun.ts), made new as one starts ('mode') or is joined ('welcome')
  run: makeClientRun('space') as ClientRun,
  // the rest of what it keeps, made as it goes (init and the methods below): all here, so its whole shape is in one place. Those marked (init)
  // are always set before anything reads them.
  settings: undefined as unknown as Record<GmSetting, number>, // (init)
  myName: undefined as unknown as string, // (init: your callsign's name, its animal and colour, and what you wear)
  myAnimal: undefined as unknown as string,
  prefAnimals: [] as string[], // (your callsign preference: every animal, ranked: init)
  myColor: undefined as unknown as number,
  myLook: undefined as unknown as ReturnType<typeof G_Rig.cleanLook>,
  last: undefined as unknown as number, // (init: the clock of the last frame)
  veilT: undefined as ReturnType<typeof setTimeout> | undefined,
  veilWait: 0,
  veilN: undefined as unknown as number, // (frames to draw before the veil lifts: set by veil, and by js/views.ts applySnap)
  veilLine: undefined as string | null | undefined,
  _lp: undefined as GmPreview | undefined,
  hub: undefined as unknown as boolean, // (in the hangar)
  shopOpen: undefined as unknown as boolean,
  invOpen: undefined as unknown as boolean,
  aboxOpen: undefined as unknown as boolean,
  caseOpen: undefined as unknown as boolean,
  civsLeft: undefined as unknown as number, // (what the host's snapshots say is left: js/views.ts applySnap)
  unitsCleared: undefined as unknown as number,
  bodiesLeft: undefined as unknown as number,
  weaponsLeft: undefined as unknown as number,
  lastBonus: undefined as number | undefined,
  backdropT: undefined as number | undefined,
  backdropMap: null as LvMap | null, // (the menus' turning level: menuBackdrop)
  invT: undefined as number | undefined,
  abox: undefined as GmAbox | null | undefined,
  sbox: undefined as GmSbox | null | undefined,
  cabs: undefined as GmCab[] | undefined,
  armLook: undefined as string | null | undefined,
  loThr: null as number | null, // (a throwable box being filled: the throwables' own view, in place of the tree)
  loTab: 's' as string, loLook: {} as Record<string, string>, loAtt: null as null | { sl: string; box: number }, loRanks: false, // (loRanks: the ranks' timeline in the tree's place) // (loAtt: an attachment box being filled: its own view, in place of the tree) // (the loadout screen's tab, and what's looked at on each tree)
  routeWait: 0,
  armModels: undefined as Promise<unknown> | 'ready' | undefined, // (the sidearm web's guns, stock and pro, loading before it opens: sidearmPick)
  armView: undefined as unknown as GmArmView,
  armPlace: undefined as unknown as () => void,
  armFrom: undefined as string | null | undefined,
  aboxUI: undefined as GmAboxUI | undefined,
  aboxRaf: undefined as unknown as number,
  aboxT: undefined as unknown as number,
  aboxIcons: undefined as Record<string, string> | undefined,
  cabGrids: undefined as GGrid[] | undefined,
  teamBusy: undefined as boolean | undefined,
  tidN: undefined as number | undefined,

  init() {
    ServerLink.boot(); // (the host's simulation's thread, loading now so it's there when you host: js/serverlink.ts)
    Stickers.load().then((names) => ServerLink.stickers(names)); // (which stickers there are: js/stickers.ts; the sticker box hands out one of them)
    GunModels.boot(); // (every platform's model index and the props; the packs themselves as they are needed: js/gunmodels.ts)
    Humans.boot(); // (every body's file, behind the menu: js/humans.ts)
    ShipModel.boot(); // (the squad's ships as made in Blender, the same: js/shipmodel.ts)
    Hangar.load(); // (the hangar's baked scene, parsed as soon as the bundle's in: js/hangar.ts; what enters the game waits for it, needModels)
    this.settings = { sens: U.store.get('sens', 1), padSens: U.store.get('padSens', 1), touchSens: U.store.get('touchSens', 1), fov: U.store.get('fov', 80), scale: U.store.get('scale', 100), vol: U.store.get('vol', 0.6), loadKit: U.store.get('loadKit', 1) }; // (loadKit: the hangar's Load Magazines tops up the equipped guns' and the kit's magazines only (1), or everything (0))
    this.myName = U.store.get('name', 'Operator' + Math.floor(Math.random() * 90 + 10));
    U.store.set('name', this.myName, true); // (kept: the same name after a refresh, so the squad knows who's back. auto: a made-up one doesn't outweigh an account's, js/cloud.ts)
    // your callsign: an animal (its emblem and colour mark you out to the squad; js/callsigns.ts). prefAnimals is your preference, every
    // animal ranked, asked of the host in that order (one of each to a squad); myAnimal is the one you have this session
    this.prefAnimals = this.animalPrefs(true);
    this.myAnimal = this.prefAnimals[0];
    this.myColor = Callsigns.of(this.myAnimal).color;
    this.myLook = G_Rig.cleanLook(U.store.get('look', null)); // top, pants, eyewear, gloves (the menu)
    G_R.init();
    HUD.init();
    G_Me.bindInput();
    Pad.init();
    Touch.init();
    ShopUI.bind();
    Audio.vol = this.settings.vol;
    Audio.muted = new URLSearchParams(location.search).has('mute') || U.store.get('muted', false);
    this.bindMenu();
    Cloud.boot(); // (the cloud saves, if they're set up: js/cloud.ts; and the career's record here, js/career.ts)
    // hosting: the remote players' messages to the simulation's thread, and their comings and goings (js/serverlink.ts); everyone's
    // game (the host's own too) hears the host's word in onMsg
    Net.onServer = (m, from) => ServerLink.fromPeer(m, from);
    Net.onClient = (m) => this.onMsg(m);
    // the ground snapshot on the fast channel (stream 6: js/server.ts sendSnap): what's changed since one this page has, put back on it (each
    // level's last 64 kept) and handed on as if it had come whole; one older than the last handed on, or against one this page hasn't got,
    // let go (the next is against one it has). Which it has, told the host ten times a second at most ('sack')
    { const SD = { ring: new Map<string, Map<number, any>>(), last: new Map<string, number>(), ackAt: 0 };
      Net.onFast((buf, ch) => { if (ch !== 6) return; SpaceNet.zunpack(buf).then((o: any) => {
        const L = String(o.L); let ring = SD.ring.get(L); if (!ring) SD.ring.set(L, (ring = new Map()));
        if (o.s <= (SD.last.get(L) ?? -1)) return;
        let full: any; if (o.b < 0) full = o.f; else { const base = ring.get(o.b); if (!base) return; full = SnapDelta.apply(base, o.d); }
        ring.set(o.s, full); for (const k of ring.keys()) if (k <= o.s - 64) ring.delete(k);
        SD.last.set(L, o.s);
        const now = performance.now(); if (now - SD.ackAt > 100) { SD.ackAt = now; Net.toHost({ t: 'sack', L: o.L, s: o.s }); }
        const m = structuredClone(full); m.L = o.L; this.onMsg(m); // (a copy: what's kept as a base isn't touched)
      }).catch((e: any) => console.warn('net: a ground snapshot read wrong', e)); }); }
    Net.onPeerJoin = (id) => ServerLink.join(id);
    Net.onPeerLeave = (id) => ServerLink.leave(id);
    // lost the host (they refreshed, or dropped): back to the menu, trying the same code again for a minute, so
    // as soon as they're hosting again you're back in
    Net.onHostLost = () => { const code = Net.code; this.toMenu('Lost connection to the host. Reconnecting...'); this.rejoin(code, Date.now() + 60000); };
    this.menuBackdropSoon(); // (the menu is already on the page: it is painted and answers clicks before the backdrop is built)
    this.last = performance.now();
    requestAnimationFrame(() => this.loop()); // (the host's simulation ticks on its own, in its thread: js/serverhost.ts)
  },

  // ------------------------------------------------------------- menu UI
  $<T extends HTMLElement = HTMLElement>(id: string) { return document.getElementById(id) as T; },
  screen(id: GmScreen | null) {
    for (const s of ['menu', 'lobby', 'shop', 'route', 'gameover', 'pause', 'career']) this.$(s).classList.toggle('hidden', s !== id);
    HUD.show(this.phase === 'level');
  },
  // The loading veil: a change of scene goes behind a black panel, wobbled down the screen on a slant (css/style.css #veil). A
  // level's built, and its shaders compiled, in one go on the main thread, and the picture stands still while that's
  // done. So the host sends the panel across first (js/server.ts overBlack) and does it there, and the panel wipes on off
  // the bottom once the new place has drawn a few frames (js/views.ts applySnap).
  VEIL_MS: Sim.VEIL_MS, VEIL_OUT: 650, VEIL_SMOOTH: 6, // (VEIL_MS: the wipe on, css/style.css veilIn 0.8 s, and a frame: the work waits until it's all the way down, or it freezes the wipe halfway)
  veil(on: boolean, instant?: boolean) {
    const el = this.$('veil'), was = el.classList.contains('on');
    if (!on && !was && !instant) return; // (not up, or already on its way off)
    clearTimeout(this.veilT); this.veilN = 0;
    if (on) this.veilT = setTimeout(() => this.veil(false), 15000); // (whatever goes wrong, never left in the dark)
    if (on && was) return; // (it's up, and may still be settling: leave it)
    if (!on && was) this.veilSay(null); // (done: the line turns away as it goes)
    el.classList.toggle('now', !!instant);
    el.classList.toggle('on', !!on);
    Audio.hush(!!on); // (no sound while it's up: js/audio.ts hush)
    el.classList.toggle('out', !on && was && !instant);
    if (on) { this.$('veilStatus').textContent = ''; this.veilSay('Building the map'); }
    else if (el.classList.contains('out')) this.veilT = setTimeout(() => el.classList.remove('out'), this.VEIL_OUT + 50); // (back above the screen for next time)
  },
  // The line under it: what's being done now, the last one turning down out of sight. It can only change between the
  // long steps: they don't let the page draw. (Called while it's down, it does nothing. No text: the last one goes, and nothing comes.)
  veilSay(text: string | null) {
    const box = this.$('veilStatus');
    if (!this.$('veil').classList.contains('on') || this.veilLine === text && box.lastElementChild) return;
    this.veilLine = text;
    for (const q of box.querySelectorAll('span:not(.gone)')) { q.classList.add('gone'); setTimeout(() => q.remove(), 170); }
    if (!text) return;
    const n = document.createElement('span'); n.textContent = text; box.appendChild(n);
  },
  // ------------------------------------------------------------- your look (top, pants, eyewear, gloves)
  // the menu's options, a preview of you, and your own arms in first person
  bindLook() {
    this.bindLookBox();
    const save = () => { U.store.set('look', this.myLook); this.lookPreview(); this.applyLook(); };
    this.$('lookBox').addEventListener('change', ((e: GmEvt<HTMLSelectElement>) => { const k = e.target.dataset.look; if (k) { this.myLook[k] = e.target.value; save(); } }) as EventListener);
    this.$('lookBox').addEventListener('click', ((e: GmEvt) => {
      const b = e.target.closest<HTMLElement>('[data-lookc]'); if (!b) return;
      this.myLook[b.dataset.lookc!] = +b.dataset.c!;
      b.parentElement!.querySelectorAll('.sw').forEach((x) => x.classList.toggle('on', x === b));
      save();
    }) as EventListener);
  },
  // the look's options, as they're set now (and the figure, and your arms)
  bindLookBox() {
    const L = this.myLook, O = G_Rig.LOOKS as Record<string, string[]>, NAMES: Record<string, string> = { combat: 'Combat', longsleeve: 'Long-sleeve', tshirt: 'T-shirt', hoodie: 'Hoodie', cargo: 'Cargo', jeans: 'Jeans', none: 'None', glasses: 'Glasses', shooting: 'Shooting glasses', goggles: 'Goggles', tactical: 'Tactical', leather: 'Leather', fingerless: 'Fingerless' };
    const TOPC = [0x3a4048, 0x4d5639, 0x5a5240, 0x26282c, 0x2e3a52, 0x6a6e70, 0x7a2e2a, 0xb8b0a0], PANTC = [0x2e3238, 0x4d5639, 0x5a5240, 0x1f2226, 0x2b3550, 0x6b5b45, 0x3a3a3c];
    const sel = (k: string, label: string) => `<label>${label}<select data-look="${k}">${O[k].map((v) => `<option value="${v}"${L[k] === v ? ' selected' : ''}>${NAMES[v] || v}</option>`).join('')}</select></label>`;
    const sw = (k: string, cols: number[]) => `<div class="color-row look-row">${cols.map((c) => `<button class="sw${L[k] === c ? ' on' : ''}" data-lookc="${k}" data-c="${c}" style="background:${U.hex(c)}"></button>`).join('')}</div>`;
    // (the figure's canvas is kept: its renderer draws on it)
    const box = this.$('lookBox'), cv = box.querySelector('#lookPreview');
    box.innerHTML = `<div class="look-grid"><div>${sel('top', 'Top')}${sw('topC', TOPC)}${sel('pants', 'Pants')}${sw('pantsC', PANTC)}${sel('eyes', 'Eyewear')}${sel('gloves', 'Gloves')}</div><canvas id="lookPreview" width="150" height="230"></canvas></div>`;
    if (cv) box.querySelector('#lookPreview')!.replaceWith(cv);
    this.lookPreview();
    this.applyLook();
  },
  // a small turning figure of you, dressed as picked
  lookPreview() {
    const cv = this.$<HTMLCanvasElement>('lookPreview');
    if (!cv) return;
    if (!this._lp) {
      const v = Gfx.view('look', { canvas: cv, alpha: true }), r = v.r; // (js/gfx.ts)
      r.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
      const sc = new THREE.Scene(), cam = new THREE.PerspectiveCamera(30, cv.width / cv.height, 0.1, 20);
      cam.position.set(0, 1.1, 3.0); cam.lookAt(0, 0.92, 0);
      sc.add(new THREE.HemisphereLight(0xffffff, 0x404048, Math.PI * 1.1)); const dl = new THREE.DirectionalLight(0xffffff, Math.PI * 0.8); dl.position.set(1, 2, 2); sc.add(dl);
      this._lp = { r, v, sc, cam, rig: null, yaw: 0.5 };
      const spin = () => {
        if (!this._lp) return;
        const lp = this._lp;
        if (lp.rig && !document.getElementById('menu')!.classList.contains('hidden')) {
          lp.yaw += 0.008; // (turning all the way round: the name patch on the back too)
          lp.rig.update(1 / 60, { pos: new THREE.Vector3(0, 0, 0), yaw: Math.PI + lp.yaw, pitch: 0, crouch: false, alert: false });
          lp.v.draw(lp.sc, lp.cam);
        }
        requestAnimationFrame(spin);
      };
      requestAnimationFrame(spin);
    }
    const lp = this._lp;
    if (lp.rig) lp.sc.remove(lp.rig.root);
    lp.rig = G_Rig.create({ style: 'tactical', color: this.myColor, animal: this.myAnimal, callName: this.myName, bare: true, seed: 977, look: this.myLook });
    lp.rig.setKit({ helmet: 0, carrier: 'c.patrol', plate: 1, cp: 3, belt: 'b.battle', bp: 2, ifak: 1 });
    lp.sc.add(lp.rig.root);
  },
  // your callsign (picked in the menu, or the host's pick for you when yours was taken)
  // (in the menu, your 1st preference; in a game, the host's pick for this session)
  setAnimal(id: string) {
    if (!Callsigns.valid(id)) return;
    if (id !== this.myAnimal) {
      this.myAnimal = id; this.myColor = Callsigns.of(id).color;
      if (this._lp && this._lp.rig) this.lookPreview(); // (the officer in the menu, in the new patches)
    }
    this.animalNote();
  },
  // the note under the menu's animals (and in the lobby): the host gave you another one this session, yours being taken
  animalNote() {
    const el = document.getElementById('animalNote');
    const P = this.prefAnimals, rank = P.indexOf(this.myAnimal), N = (id: string) => Callsigns.of(id).name;
    const txt = this.phase === 'menu' || rank === 0 ? '' : rank > 0 ? `The ${N(P[0])} was taken: you're the ${N(this.myAnimal)} this session, your ${this.ordinal(rank + 1)} choice.`
      : `The ${N(P[0])} was taken: the host gave you the ${N(this.myAnimal)} this session.`; // (an older host, which knows only your 1st)
    if (el) el.textContent = txt;
    const lb = document.getElementById('lobbyAnimal'); if (lb) lb.textContent = txt;
  },
  ordinal(n: number) { const s = ['th', 'st', 'nd', 'rd'], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); },
  // a small GUEST mark beside a player playing as a cloud saves guest (the roster's anon: js/server.ts hello, js/cloud.ts)
  guestMark(id: string | null | undefined) {
    const r = id ? this.roster && this.roster[id] : null;
    return r && r.anon ? ' <small class="guest-mark" title="Playing as a guest: their progress isn\'t saved to an email">GUEST</small>' : '';
  },
  // what's kept changed under the game (the cloud saves merged an account's in: js/cloud.ts): read again, the menu's controls with it
  applyStored(keys: string[]) {
    const S = U.store, has = (k: string) => keys.includes(k);
    for (const k of ['sens', 'padSens', 'touchSens', 'fov', 'vol', 'loadKit'] as GmSetting[]) if (has(k)) {
      const v = +S.get(k, this.settings[k]); if (!isFinite(v)) continue;
      this.settings[k] = v;
      for (const id of [k, k + '2']) { const el = this.$<HTMLInputElement>(id); if (el) el.value = String(v); }
      const lab = this.$(k + 'Val'); if (lab) lab.textContent = k === 'sens' || k === 'padSens' || k === 'touchSens' ? v.toFixed(2) : k === 'fov' ? v + '°' : k === 'vol' ? Math.round(v * 100) + '%' : lab.textContent;
      if (k === 'vol') Audio.setVolume(v);
    }
    if (has('muted') && !new URLSearchParams(location.search).has('mute')) { const m = !!S.get('muted', false); Audio.setMuted(m); this.$<HTMLInputElement>('mute').checked = m; }
    if (has('name')) { const n = String(S.get('name', this.myName) || '').trim().slice(0, 16); if (n) { this.myName = n; this.$<HTMLInputElement>('nameInput').value = n; if (this._lp && this._lp.rig) this._lp.rig.setCallsign(this.myAnimal, n); } }
    if (has('animals')) { this.prefAnimals = this.animalPrefs(false); if (this.phase === 'menu') this.setAnimal(this.prefAnimals[0]); this.animalPicks(); }
    if (has('look')) { this.myLook = G_Rig.cleanLook(S.get('look', null)); this.bindLookBox(); }
    if (has('turn')) { const t = S.get('turn', {}) || {}; this.$<HTMLInputElement>('turnUrl').value = t.url || ''; this.$<HTMLInputElement>('turnUser').value = t.user || ''; this.$<HTMLInputElement>('turnPass').value = t.pass || ''; }
  },
  // Your callsign preference, as kept ('animals': every animal, ranked, no repeats), made whole: from the single 'animal' (and its
  // 'animal2' second choice) an older version kept, or a top-three list, the missing ones appended in their usual order (a new player's
  // 1st made up at random). init: what's made up is kept (not a choice: it doesn't outweigh an account's), the old keys dropped.
  animalPrefs(init: boolean): string[] {
    const S = U.store, CS = Callsigns, ids = CS.LIST.map((a) => a.id), kept = S.get('animals', null);
    const src: unknown[] = Array.isArray(kept) ? kept : [S.get('animal', null), S.get('animal2', null)];
    const out: string[] = [];
    for (const a of src) if (typeof a === 'string' && CS.valid(a) && !out.includes(a)) out.push(a);
    if (!out.length) out.push(ids[Math.floor(Math.random() * ids.length)]);
    for (const id of ids) if (!out.includes(id)) out.push(id);
    if (init && JSON.stringify(out) !== JSON.stringify(kept)) { S.put('animals', out); S.put('animal', undefined); S.put('animal2', undefined); }
    return out;
  },
  // The menu's callsign list: every animal in one row, in your order, each with its rank. Ranked by dragging (bindAnimalRank), by the
  // keyboard, or a click that puts one first. The host gives you the highest-ranked one that's free.
  get animalOrder() { return this.prefAnimals; },
  animalPicks() {
    this.$('colorRow').innerHTML = this.prefAnimals.map((id, i) => {
      const a = Callsigns.of(id);
      return `<button class="sw animal rank-chip on${i === 0 ? ' first' : ''}" data-a="${id}" data-i="${i}" role="listitem" aria-label="${U.esc(a.name)}: ${this.ordinal(i + 1)} choice"
        title="${U.esc(a.name)}: drag to rank, click for 1st, arrow keys to move"><i class="rk">${i + 1}</i>${Callsigns.html(id)}<span style="color:${U.hex(a.color)}">${U.esc(a.name)}</span></button>`;
    }).join('');
  },
  // a new order: kept and synced as 'animals' (js/cloud.ts), the 1st your animal in the menu; said aloud for a screen reader (where the
  // one moved landed), and focus kept on it
  rankAnimals(order: string[], moved?: string, focus = false) {
    if (JSON.stringify(order) !== JSON.stringify(this.prefAnimals)) {
      this.prefAnimals = order;
      U.store.set('animals', order);
      if (this.phase === 'menu') this.setAnimal(order[0]);
    }
    this.animalPicks();
    if (!moved) return;
    const i = order.indexOf(moved), live = document.getElementById('animalLive');
    if (live) live.textContent = `${Callsigns.of(moved).name}: ${this.ordinal(i + 1)} choice`;
    if (focus) { const b = this.$('colorRow').querySelector<HTMLElement>(`[data-a="${moved}"]`); if (b) b.focus(); }
  },
  // Dragging (pointer events: mouse and touch alike): a ghost of the chip follows the pointer, a marker shows where it lands; a press
  // that doesn't move puts the chip first. Left / Right (Alt or not) move the focused chip a place, Home / End to the front or back.
  bindAnimalRank(row: HTMLElement) {
    let d: { id: string; pid: number; x0: number; y0: number; drag: boolean; ghost: HTMLElement | null; at: number; dx: number; dy: number } | null = null;
    const chips = () => [...row.querySelectorAll<HTMLElement>('.rank-chip')];
    // where it would land: before the first other chip the pointer is ahead of (reading order, rows wrapping), else at the end
    const landing = (x: number, y: number) => {
      const others = chips().filter((c) => c.dataset.a !== d!.id);
      for (let k = 0; k < others.length; k++) { const r = others[k].getBoundingClientRect(); if (y < r.top || (y <= r.bottom && x < r.left + r.width / 2)) return k; }
      return others.length;
    };
    const mark = (k: number) => {
      const others = chips().filter((c) => c.dataset.a !== d!.id);
      others.forEach((c, j) => { c.classList.toggle('ins-before', j === k); c.classList.toggle('ins-after', k === others.length && j === others.length - 1); });
    };
    const end = (drop: boolean) => {
      if (!d) return;
      const cur = d; d = null;
      if (cur.ghost) cur.ghost.remove();
      row.classList.remove('ranking');
      if (!cur.drag) { if (drop) { const o = this.animalOrder.filter((id) => id !== cur.id); this.rankAnimals([cur.id, ...o], cur.id); Audio.click && Audio.click(); } return; }
      if (!drop) { this.animalPicks(); return; }
      const o = this.animalOrder.filter((id) => id !== cur.id); o.splice(cur.at, 0, cur.id);
      this.rankAnimals(o, cur.id);
    };
    row.addEventListener('pointerdown', (e: PointerEvent) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('.rank-chip');
      if (!b || e.button !== 0 || d) return;
      const r = b.getBoundingClientRect();
      d = { id: b.dataset.a!, pid: e.pointerId, x0: e.clientX, y0: e.clientY, drag: false, ghost: null, at: 0, dx: e.clientX - r.left, dy: e.clientY - r.top };
      try { row.setPointerCapture(e.pointerId); } catch (err) { /* (a synthetic pointer) */ }
      e.preventDefault();
    });
    row.addEventListener('pointermove', (e: PointerEvent) => {
      if (!d || e.pointerId !== d.pid) return;
      if (!d.drag) {
        if (Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 6) return;
        const b = row.querySelector<HTMLElement>(`[data-a="${d.id}"]`); if (!b) return;
        d.drag = true; row.classList.add('ranking'); b.classList.add('dragging');
        const g = b.cloneNode(true) as HTMLElement; g.classList.add('rank-ghost'); g.classList.remove('dragging'); g.removeAttribute('data-a');
        g.style.width = b.offsetWidth + 'px'; document.body.appendChild(g); d.ghost = g;
      }
      d.ghost!.style.left = e.clientX - d.dx + 'px'; d.ghost!.style.top = e.clientY - d.dy + 'px';
      d.at = landing(e.clientX, e.clientY); mark(d.at);
    });
    row.addEventListener('pointerup', (e: PointerEvent) => { if (d && e.pointerId === d.pid) end(true); });
    row.addEventListener('pointercancel', () => end(false));
    row.addEventListener('lostpointercapture', () => { if (d && d.drag) end(true); });
    row.addEventListener('click', (e) => { if ((e as MouseEvent).detail === 0) { const b = (e.target as HTMLElement).closest<HTMLElement>('.rank-chip'); if (b) { const o = this.animalOrder.filter((id) => id !== b.dataset.a); this.rankAnimals([b.dataset.a!, ...o], b.dataset.a, true); } } }); // (Enter or Space on a chip: to 1st)
    row.addEventListener('keydown', (e: KeyboardEvent) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('.rank-chip'); if (!b) return;
      const id = b.dataset.a!, o = this.animalOrder.slice(), i = o.indexOf(id);
      const to = e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? i - 1 : e.key === 'ArrowRight' || e.key === 'ArrowDown' ? i + 1 : e.key === 'Home' ? 0 : e.key === 'End' ? o.length - 1 : -2;
      if (to === -2) return;
      e.preventDefault();
      if (to < 0 || to >= o.length || to === i) return;
      o.splice(i, 1); o.splice(to, 0, id);
      this.rankAnimals(o, id, true);
    });
  },
  // your own arms in first person: sleeves in your top's colour (bare forearms in a T-shirt), your gloves
  applyLook() {
    const L = this.myLook, M = GunMaterials && GunMaterials.M;
    if (!M) return;
    const SKIN = 0xc89a78;
    M.fabric().color.setHex(L.top === 'tshirt' ? SKIN : L.topC);
    M.glove().color.setHex(({ tactical: 0x1b1c1e, leather: 0x5e3e24, fingerless: 0x1b1c1e } as Record<string, number>)[L.gloves] || SKIN);
  },
  routeHover: (() => {}) as (el: HTMLElement, view?: boolean) => void, // (a route map's hover cards on an element: bindMenu)
  bindMenu() {
    this.bindLook();
    // hovering a node on the route map: its card (js/route.ts tip), beside the pointer, kept on screen
    const tipEl = document.createElement('div'); tipEl.id = 'routeTip'; tipEl.className = 'route-tip ui hidden'; document.body.appendChild(tipEl);
    let tipOn: number | null = null, tipHeld: number | null = null; // (tipHeld: the node a finger tapped, whose card stays up)
    const tipAt = (x: number, y: number) => {
      const w = tipEl.offsetWidth, h = tipEl.offsetHeight, W = window.innerWidth, H = window.innerHeight;
      let tx = x + 18, ty = y + 18;
      if (tx + w > W - 8) tx = x - w - 18;
      if (ty + h > H - 8) ty = y - h - 18;
      tipEl.style.left = Math.max(8, tx) + 'px'; tipEl.style.top = Math.max(8, ty) + 'px';
    };
    // (on the route screen's map, and on the hangar's Tab menu's view of it: js/shop.ts routeHtml)
    this.routeHover = (el: HTMLElement, view = false) => {
    el.addEventListener('pointermove', ((e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      const g = (e.target as HTMLElement).closest<HTMLElement>('[data-node]');
      if (!g || !this.run.routeMap || !this.run.routeSt) { tipEl.classList.add('hidden'); tipOn = null; return; }
      const id = +g.dataset.node!;
      if (id !== tipOn) { tipOn = id; tipEl.innerHTML = Route.tip(this.run.routeMap, id, Object.assign(this.routeTipSt(), { view })); }
      tipEl.classList.remove('hidden');
      tipAt(e.clientX, e.clientY);
    }) as EventListener);
    el.addEventListener('pointerleave', ((e: PointerEvent) => { if (e.pointerType === 'touch') return; tipEl.classList.add('hidden'); tipOn = null; }) as EventListener);
    // a finger has no hovering: the first tap on a node is its card, the second is the click (off the map: the card goes)
    el.addEventListener('click', ((e: MouseEvent) => {
      if (!Touch.active()) return;
      const g = (e.target as HTMLElement).closest<HTMLElement>('[data-node]'), id = g ? +g.dataset.node! : null;
      if (id == null || !this.run.routeMap || !this.run.routeSt || id === tipHeld) { tipEl.classList.add('hidden'); tipOn = tipHeld = null; return; }
      e.stopPropagation();
      tipOn = tipHeld = id;
      tipEl.innerHTML = Pad.text(Route.tip(this.run.routeMap, id, Object.assign(this.routeTipSt(), { view })));
      tipEl.classList.remove('hidden');
      const r = g!.getBoundingClientRect(); tipAt(r.left + r.width / 2, r.top + r.height / 2);
    }) as EventListener, true);
    };
    this.routeHover(this.$('routeMap'));
    this.$('routeMap').addEventListener('click', ((e: GmEvt) => { const g = e.target.closest<HTMLElement>('[data-node]'); if (g) this.pickRoute(+g.dataset.node!); }) as EventListener);
    const name = this.$<HTMLInputElement>('nameInput');
    name.value = this.myName;
    name.addEventListener('input', () => { this.myName = name.value.trim().slice(0, 16) || 'Operator'; U.store.set('name', this.myName); if (this._lp && this._lp.rig) this._lp.rig.setCallsign(this.myAnimal, this.myName); });
    const row = this.$('colorRow');
    // your career (js/career.ts), from the menu
    this.$('btnCareer').onclick = () => { this.$('careerBody').innerHTML = Career.html(); this.screen('career'); };
    this.$('btnCareerBack').onclick = () => this.screen('menu');
    this.animalPicks();
    this.bindAnimalRank(row);

    const bindRange = (ids: string[], key: GmSetting, fmt: (v: number) => string, apply?: (v: number) => void) => {
      ids.forEach((id) => {
        const el = this.$<HTMLInputElement>(id);
        el.value = this.settings[key] as unknown as string;
        el.addEventListener('input', () => {
          this.settings[key] = +el.value; U.store.set(key, +el.value);
          ids.forEach((o) => { if (o !== id) this.$<HTMLInputElement>(o).value = el.value; });
          if (this.$(key + 'Val')) this.$(key + 'Val').textContent = fmt(+el.value);
          if (apply) apply(+el.value);
        });
      });
      if (this.$(key + 'Val')) this.$(key + 'Val').textContent = fmt(this.settings[key]);
    };
    bindRange(['sens', 'sens2'], 'sens', (v) => v.toFixed(2));
    bindRange(['padSens', 'padSens2'], 'padSens', (v) => v.toFixed(2));
    bindRange(['touchSens', 'touchSens2'], 'touchSens', (v) => v.toFixed(2));
    bindRange(['fov', 'fov2'], 'fov', (v) => v + '°');
    bindRange(['scale', 'scale2'], 'scale', (v) => v + '%', (v) => G_R.setScale(v)); G_R.setScale(this.settings.scale); // (this screen's own: not kept with the account, js/cloud.ts)
    bindRange(['vol', 'vol2'], 'vol', (v) => Math.round(v * 100) + '%', (v) => Audio.setVolume(v));
    // ambient occlusion: on unless the box is cleared (this screen's own, like the resolution: not kept with the account); ?ao=0 (or ?ao=0.5) in the URL is for that visit
    { const boxes = ['aoOn', 'aoOn2'].map((i) => this.$<HTMLInputElement>(i)).filter(Boolean), on = !!U.store.get('ao', true), q = new URLSearchParams(location.search).get('ao');
      for (const b of boxes) { b.checked = on; b.addEventListener('change', () => { for (const o of boxes) o.checked = b.checked; U.store.set('ao', b.checked); G_R.setAO(b.checked ? 1 : 0); }); }
      G_R.setAO(q != null && q !== '' && isFinite(+q) ? +q : on ? 1 : 0); }

    const loadKit = this.$<HTMLSelectElement>('loadKit');
    loadKit.value = String(this.settings.loadKit);
    loadKit.addEventListener('change', () => { this.settings.loadKit = +loadKit.value; U.store.set('loadKit', +loadKit.value); if (ShopUI.tab === 'svc') ShopUI.render(); });

    const mute = this.$<HTMLInputElement>('mute');
    mute.checked = Audio.muted;
    mute.addEventListener('change', () => this.setMuted(mute.checked));
    this.modelStatus();
    this.$('btnHost').onclick = () => this.needModels(() => this.host());
    this.$('btnSolo').onclick = () => this.needModels(() => this.solo());
    this.$('btnJoin').onclick = () => this.needModels(() => this.join());
    this.$('joinCode').addEventListener('keydown', (e: KeyboardEvent) => { if (e.key === 'Enter') this.needModels(() => this.join()); });
    this.$<HTMLInputElement>('joinCode').value = U.store.get('lastCode', ''); // (the last game you joined)
    this.$('btnLan').onclick = () => this.lanScan();
    // a highlights recording (a .zip the hangar's TVs saved) made into a video, here (js/highlights.ts renderPack)
    this.$('btnRender').onclick = () => this.$('hlFile').click();
    this.$('hlFile').onchange = ((e: GmEvt<HTMLInputElement>) => { const f = e.target.files && e.target.files[0]; e.target.value = ''; if (f) this.needModels(() => this.renderHighlights(f)); }) as EventListener;
    this.$('btnRenderStop').onclick = () => Highlights.cancelRender();
    // your own relay server, if you have one (used for every connection from now on: js/net.ts opts)
    { const t = U.store.get('turn', {}) || {}, save = () => U.store.set('turn', { url: this.$<HTMLInputElement>('turnUrl').value.trim(), user: this.$<HTMLInputElement>('turnUser').value.trim(), pass: this.$<HTMLInputElement>('turnPass').value });
      this.$<HTMLInputElement>('turnUrl').value = t.url || ''; this.$<HTMLInputElement>('turnUser').value = t.user || ''; this.$<HTMLInputElement>('turnPass').value = t.pass || '';
      for (const id of ['turnUrl', 'turnUser', 'turnPass']) this.$(id).addEventListener('change', save); }
    // what a host's LAN beacon tells whoever's looking
    Net.lanInfo = () => ({ name: this.myName, players: Object.keys(this.roster || {}).length || 1, phase: this.phase });
    this.$('btnStart').onclick = () => { if (Net.isHost) this.modePick(true); };
    this.$('modeBack').onclick = () => this.modePick(false);
    for (const b of Array.from(document.querySelectorAll('[data-mode]')) as HTMLElement[]) b.onclick = () => { if (!Net.isHost) return; const mode = b.dataset.mode === 'classic' ? 'classic' : 'space'; U.store.set('runMode', mode); this.modePick(false); Net.toHost({ t: 'finit', f: U.store.get('fleet', null) }); Net.toHost({ t: 'startRun', mode }); }; // (finit: the squad's ships, as this host kept them: js/space.ts)
    this.$('btnLeave').onclick = () => this.toMenu();
    this.$('btnNewCode').onclick = () => this.newCode();
    this.$('btnCopy').onclick = () => { navigator.clipboard && navigator.clipboard.writeText(Net.code || ''); this.$('btnCopy').textContent = 'Copied'; setTimeout(() => (this.$('btnCopy').textContent = 'Copy'), 1200); };
    this.$('btnResume').onclick = () => this.lock();
    this.$('btnQuit').onclick = () => this.toMenu();
    this.$('btnProf').onclick = () => { Prof.save(); this.$('profLine').textContent = 'Saved: ' + Prof.line(); };
    this.$('btnNewRun').onclick = () => { if (Net.isHost) Net.toHost({ t: 'toLobby' }); };
    this.$('btnMenu').onclick = () => this.toMenu();
    this.$('clickToPlay').onclick = () => this.lock();
    G_R.renderer.domElement.addEventListener('click', () => { if (this.phase === 'level' && (!this.locked || this.softLocked) && !this.holoCursor) this.lock(); });

    document.addEventListener('pointerlockchange', () => this.lockChanged());
    // Esc, held and let go: a menu shut with it takes the mouse back once it's up (lock), not while the browser's still treating the
    // press as its own "let the mouse go"
    window.addEventListener('keydown', (e) => { if (e.code === 'Escape') { this.escHeld = true; this.escAt = performance.now(); } }, true);
    window.addEventListener('keyup', (e) => {
      if (e.code !== 'Escape') return;
      this.escHeld = false;
      if (this.lockOnEscUp) { this.lockOnEscUp = false; if (this.phase === 'level' && !this.locked && !this.menuOpen()) this.lock(); }
    }, true);
    window.addEventListener('blur', () => { this.escHeld = false; });

    window.addEventListener('keydown', (e) => {
      if (this.phase !== 'level') return;
      if (e.code === 'Escape' && this.softLocked && !this.menuOpen()) { this.unlock(); return; } // (no pointer lock for the browser's own Esc to let go)
      // the pause menu up: Esc puts it away and takes the mouse back (once it's let go: lock). Not the press that brought it up.
      if (e.code === 'Escape' && !e.repeat && !this.locked && !this.menuOpen() && !this.$('pause').classList.contains('hidden') && performance.now() - this.pauseAt > 250) { this.lock(); return; }
      // in the hangar: Esc puts a shop panel away, and Tab is your stash and loadout (the panel's Kit tab), not the field kit
      if (this.hub) {
        if (e.code === 'Escape' && this.shopOpen) { this.closeShop(); return; }
        if (e.code === 'Tab') { e.preventDefault(); if (!this.chatOpen && !e.repeat) { if (this.shopOpen) this.closeShop(); else if (G_Me.seat == null) this.openShop('kit', 'your stash and loadout'); } return; }
      }
      if (e.code === 'Tab' && this.aboxOpen) { e.preventDefault(); if (!this.chatOpen && !e.repeat) this.aboxHide(); return; } // (the attachment box open: Tab shuts it, like Esc, not the inventory under it)
      if (e.code === 'Tab' && this.holoCursor) { e.preventDefault(); return; } // (at the sensor station's hologram: its own screen, no inventory over it)
      if (e.code === 'Tab') { e.preventDefault(); if (!this.chatOpen && !e.repeat && !(G_Me.out && !this.invOpen)) this.toggleInv(!this.invOpen); return; } // (out cold: nothing to do but wait)
      if (e.code === 'Escape' && this.invOpen) { this.toggleInv(false); return; }
      if (e.code === 'Escape' && this.aboxOpen) { this.aboxHide(); return; }
      if (e.code === 'KeyY' && !this.chatOpen && !e.repeat && !this.hub) this.vote();
      if (e.code === 'Enter' || e.key === 'Enter') { // (a phone's own keyboard has a key but no code)
        const inp = this.$<HTMLInputElement>('chatInput');
        if (!this.chatOpen) { this.chatOpen = true; inp.classList.remove('hidden'); inp.value = ''; setTimeout(() => inp.focus(), 0); G_Me.keys = {}; }
        else {
          const t = inp.value.trim();
          if (t && !Net.solo) Net.toHost({ t: 'chat', m: t });
          else if (t) HUD.chat(this.myName, this.myColor, t);
          this.closeChat();
        }
      }
      if (e.code === 'Escape' && this.chatOpen) this.closeChat();
    });

  },
  // A shop panel (the same ones a menu would show: the stock, the gunsmith, your stash and loadout, supplies), opened
  // from a point of sale in the hangar. The world carries on behind it; you stand where you are.
  openShop(tab?: string, title?: string) {
    if (!this.hub || this.shopOpen) return;
    if (Range && Range.on()) { HUD.toast('THE RANGE', "Your kit stays as it is in here: shop and sort it out once you're back in the hangar", 2); return; } // (js/range.ts puts it back as it was when you leave)
    this.shopOpen = true;
    G_Me.keys = {}; G_Me.mouse.l = G_Me.mouse.r = false;
    ShopUI.tab = tab || 'stock'; ShopUI.title = title || null;
    this.$('pause').classList.add('hidden'); this.$('clickToPlay').classList.add('hidden');
    this.unlock();
    this.screen('shop');
    ShopUI.render();
    HUD.setPrompt('');
  },
  closeShop() {
    if (!this.shopOpen) return;
    this.shopOpen = false;
    GunsmithUI.hide(); InvUI.hide();
    this.screen(null);
    HUD.show(true);
    Hangar.refresh();
    this.lock();
    setTimeout(() => { if (!this.locked && !this.shopOpen && this.phase === 'level') this.$('clickToPlay').classList.remove('hidden'); }, 300);
  },
  setMuted(m: boolean) {
    Audio.setMuted(m);
    U.store.set('muted', m);
    this.$<HTMLInputElement>('mute').checked = m;
  },
  closeChat() {
    this.chatOpen = false;
    const inp = this.$('chatInput');
    inp.blur(); inp.classList.add('hidden');
    if (!this.locked && this.phase === 'level') this.lock();
  },
  // Y, once order's restored: vote to leave (again to take it back)
  vote() {
    if (!this.extract.active || G_Me.dead) { if (!this.extract.active) HUD.toast('', 'Bring order to chaos first: every suspect arrested or down', 1.6); return; }
    const v = !this.extract.voted;
    this.extract.voted = v;
    Net.toHost({ t: 'vote', v });
    Audio.click();
    HUD.toast('', v ? 'You voted to leave' : 'You took your vote back', 1.2);
  },
  // Tab in a level: your kit and health (and the scoreboard), the mouse freed to move things about. You stand
  // still while it's open; the level doesn't stop.
  // a panel that takes the mouse is open: the field kit (Tab), the hangar's shop, the chat, the attachments box (no firing)
  menuOpen(): boolean { return !!(this.invOpen || this.shopOpen || this.chatOpen || this.aboxOpen || Space.S.uiOpen || Space.debriefOpen()); },
  toggleInv(open: boolean, opts?: { patient?: string; cab?: number }) {
    if (!!open === !!this.invOpen) return;
    this.invOpen = !!open;
    this.$('fieldInv').classList.toggle('hidden', !open);
    if (open) {
      G_Me.keys = {}; G_Me.mouse.l = G_Me.mouse.r = false;
      this.$('fiScore').innerHTML = HUD.scoreboardHTML();
      InvUI.show(this.$('fiBody'), { field: true, patient: opts && opts.patient, cab: opts && opts.cab });
      this.$('pause').classList.add('hidden'); this.$('clickToPlay').classList.add('hidden');
      this.unlock();
    } else {
      InvUI.hide();
      if (this.phase !== 'level') return;
      this.lock();
      // if the browser wouldn't take the mouse back from a key press, a click will
      setTimeout(() => { if (!this.locked && !this.invOpen && this.phase === 'level') this.$('clickToPlay').classList.remove('hidden'); }, 300);
    }
  },
  // the mouse captured or let go (or the controller's stand-in for that): into the game, or the pause menu
  lockChanged() {
    const real = document.pointerLockElement === G_R.renderer.domElement;
    if (real) this.softLocked = false;
    this.locked = real || this.softLocked;
    // a lock asked for a moment ago (closing a menu, a click) can land after another menu has opened (Tab, Tab):
    // a menu keeps the mouse, so let it straight go again
    if (this.locked && this.menuOpen()) { this.unlock(); return; }
    if (this.phase !== 'level') return;
    const now = performance.now();
    if (real) this.lockAt = now;
    if (this.locked) { this.$('pause').classList.add('hidden'); this.$('clickToPlay').classList.add('hidden'); }
    // (the mouse taken back as a menu was shut with Esc, and let straight go again by the browser's own Esc: not a pause, a click to play on)
    else if (!this.menuOpen() && now - this.lockAt < 600 && now - this.escAt < 600) this.$('clickToPlay').classList.remove('hidden');
    else if (!this.menuOpen()) { this.pauseAt = now; this.$('pause').classList.remove('hidden'); this.$('pauseCode').textContent = Net.code ? 'Room code: ' + Net.code : ''; this.$('profLine').textContent = Prof.line(); }
  },
  unlock() {
    if (this.softLocked) { this.softLocked = false; this.lockChanged(); }
    if (document.pointerLockElement) document.exitPointerLock();
  },
  lock() {
    Audio.init();
    if (Pad.active() || Touch.active()) { if (!this.locked) { this.softLocked = true; this.lockChanged(); } return; }
    if (this.escHeld) { this.lockOnEscUp = true; return; } // (a menu shut with Esc: once it's let go)
    const c = G_R.renderer.domElement;
    try {
      const p = c.requestPointerLock({ unadjustedMovement: true });
      if (p && p.catch) p.catch(() => { try { c.requestPointerLock(); } catch (e) { /* ignore */ } });
    } catch (e) { try { c.requestPointerLock(); } catch (e2) { /* ignore */ } }
  },
  // The game's models are ONE bundle that downloads from the moment the page loads (js/modelbundles.ts), beside the menu. The menu is usable at once; what
  // enters the game (host, solo, join, the highlights video) waits for the models, and goes on by itself when they are in. A failed download (after its own
  // retries) says so, with a Retry button: there is no partial play.
  waitingModels: null as null | (() => void),
  modelStatus() {
    const box = this.$('modelLoad'), txt = this.$('modelTxt'), bar = this.$('modelBar'), retry = this.$('modelRetry');
    const mb = (n: number) => (n / 1048576).toFixed(1);
    const upd = (s: ReturnType<typeof BundlesEnv.Bundles.state>) => {
      box.classList.toggle('bad', s.phase === 'failed'); retry.classList.toggle('hidden', s.phase !== 'failed');
      if (s.phase === 'ready') {
        txt.textContent = 'Models ready'; (bar as HTMLElement).style.width = '100%'; (bar.parentElement as HTMLElement).classList.add('hidden'); box.classList.add('ok');
        setTimeout(() => box.classList.add('gone'), 2500);
        const go = this.waitingModels; this.waitingModels = null;
        if (go) { this.msg('menuMsg', ''); go(); }
      } else if (s.phase === 'failed') {
        txt.textContent = "Could not download the game's models (" + (s.error || 'network error') + '). Check your connection and retry.';
        if (this.waitingModels) { this.waitingModels = null; this.msg('menuMsg', 'The models did not download: press Retry.', true); }
      } else {
        const pct = s.total ? Math.min(100, Math.round((s.loaded / s.total) * 100)) : 0;
        (bar as HTMLElement).style.width = pct + '%'; (bar.parentElement as HTMLElement).classList.remove('hidden');
        txt.textContent = 'Downloading models ' + (s.total ? mb(s.loaded) + ' / ' + mb(s.total) + ' MB' : '...');
      }
    };
    BundlesEnv.Bundles.onChange(upd); upd(BundlesEnv.Bundles.state());
    retry.onclick = () => { BundlesEnv.Bundles.start(); upd(BundlesEnv.Bundles.state()); };
  },
  /** Runs fn now if the models are in; otherwise when they arrive (the menu says so meanwhile). */
  needModels(fn0: () => void) {
    const s = BundlesEnv.Bundles.state(), fn = () => { Hangar.load().then(() => fn0()); }; // (and the hangar's scene parsed: a few hundred ms after the bundle; js/hangar.ts)
    if (s.phase === 'ready') { fn(); return; }
    this.waitingModels = fn; this.msg('menuMsg', 'Waiting for the models to finish downloading...');
    if (s.phase === 'failed' || s.phase === 'idle') BundlesEnv.Bundles.start();
  },
  msg(id: string, text: string, err?: boolean) { const el = this.$(id); el.textContent = text; el.classList.toggle('err', !!err); },

  host() {
    Audio.init();
    this.msg('menuMsg', 'Contacting matchmaking server...');
    this.setBusy(true);
    Net.host((err, code) => {
      this.setBusy(false);
      if (err) { this.msg('menuMsg', err + ' — you can still Play Solo.', true); Net.leave(); return; }
      this.afterConnect();
    });
  },
  solo() {
    Audio.init();
    Net.hostSolo();
    this.afterConnect();
  },
  join() {
    const code = this.$<HTMLInputElement>('joinCode').value.trim().toUpperCase();
    U.store.set('lastCode', code);
    if (code.length < 4) { this.msg('menuMsg', 'Enter the room code from your host.', true); return; }
    Audio.init();
    this.msg('menuMsg', 'Connecting to ' + code + '...');
    this.setBusy(true);
    Net.join(code, (err) => {
      this.setBusy(false);
      if (err) { this.msg('menuMsg', err, true); Net.leave(); return; }
      this.afterConnect();
    });
  },
  // the host, in the lobby: start over under a fresh room code (the kept one's dropped; anyone already in the lobby
  // is dropped too and needs the new code)
  newCode() {
    if (!Net.isHost || Net.solo || this.phase !== 'lobby') return;
    try { sessionStorage.removeItem('bp_hostCode'); } catch (e) { /* storage unavailable */ }
    Net.leave();
    this.$('lobbyCode').textContent = '-----';
    Net.host((err) => {
      if (err) { this.toMenu(err); return; }
      this.afterConnect();
    });
  },
  // Look for games hosted on this network (js/net.ts lanScan) and list them: click one to join it
  lanScan() {
    const list = this.$('lanList'), btn = this.$<HTMLButtonElement>('btnLan');
    btn.disabled = true; btn.textContent = 'Looking...'; list.innerHTML = '';
    Net.lanScan().then((games) => {
      btn.disabled = false; btn.textContent = 'Find LAN games';
      if (games == null) { list.innerHTML = '<small class="dim">Could not tell which network you are on (offline, or WebRTC blocked).</small>'; return; }
      if (!games.length) { list.innerHTML = '<small class="dim">No games hosted on your network.</small>'; return; }
      const PH: Record<string, string> = { lobby: 'in the lobby', route: 'picking a route', level: 'mid-level', shop: 'in the shop' };
      list.innerHTML = games.map((g) => `<button class="btn small lan-game" data-code="${U.esc(g.code)}"><b>${U.esc(g.name)}</b> · ${g.players} in squad${PH[g.phase] ? ' · ' + PH[g.phase] : ''} <span class="dim">${U.esc(g.code)}</span></button>`).join('');
      list.querySelectorAll<HTMLElement>('[data-code]').forEach((b: HTMLElement) => (b.onclick = () => { this.$<HTMLInputElement>('joinCode').value = b.dataset.code!; this.join(); }));
    });
  },
  rejoin(code: string | null, until: number) {
    if (!code || this.phase !== 'menu' || Net.peer || Date.now() > until) { if (this.phase === 'menu' && !Net.peer && code) this.msg('menuMsg', 'Lost connection to the host.', true); return; }
    this.$<HTMLInputElement>('joinCode').value = code;
    Net.join(code, (err) => {
      if (!err) { this.afterConnect(); return; }
      Net.leave();
      if (this.phase === 'menu') { this.msg('menuMsg', 'Lost connection to the host. Reconnecting...'); setTimeout(() => this.rejoin(code, until), 3000); }
    });
  },
  async renderHighlights(file: File) {
    const msg = this.$('hlMsg'), btn = this.$<HTMLButtonElement>('btnRender'), stop = this.$('btnRenderStop'), bar = this.$('hlBar'), prog = bar.parentElement!;
    btn.disabled = true; stop.classList.remove('hidden'); prog.classList.remove('hidden'); bar.style.width = '0%'; msg.classList.remove('bad');
    try {
      await Highlights.renderPack(file, (t, p) => { msg.textContent = t; if (p != null) bar.style.width = Math.round(p * 100) + '%'; });
    } catch (e: any) {
      const why = (e && e.message) || String(e);
      msg.textContent = why === 'cancelled' ? 'Cancelled' : 'The video couldn\'t be made: ' + why; msg.classList.toggle('bad', why !== 'cancelled');
      if (why !== 'cancelled') console.warn('highlights: rendering failed', e);
    }
    btn.disabled = false; stop.classList.add('hidden'); prog.classList.add('hidden');
  },
  setBusy(b: boolean) { ['btnHost', 'btnSolo', 'btnJoin'].forEach((id) => (this.$<HTMLButtonElement>(id).disabled = b)); },
  afterConnect() {
    this.msg('menuMsg', '');
    if (Net.isHost) ServerLink.start(Net.myId!); // (a session of the simulation, as everyone starts hosting it)
    if (Net.isHost && !Net.solo) Net.startBeacon(); // (findable from the same network)
    G_Me.newRun();
    this.runStarted = false;
    // (anon: you're a cloud saves guest, for the GUEST mark: js/server.ts hello)
    // (prefs: every animal, your order, walked by the host; animal, the first, for a host before them)
    Net.toHost({ t: 'hello', name: this.myName, animal: this.prefAnimals[0], prefs: this.prefAnimals.slice(), look: this.myLook, ...(Cloud.guest() ? { anon: 1 } : {}) });
  },
  toMenu(reason?: string) {
    if (Career.run) Career.runEnd('left'); // (a run you walked out of, or lost the host in)
    Net.leave();
    ServerLink.stop();
    Views.clearAll();
    Space.reset();
    this.leaveHub();
    G_R.clearLevel();
    G_R.setViewmodel(null);
    this.map = null;
    this.phase = 'menu';
    this.setAnimal(this.prefAnimals[0]); // (back to yours: the host's pick was for that session)
    this.unlock();
    this.veil(false, true);
    this.screen('menu');
    this.menuBackdrop();
    this.msg('menuMsg', reason || '', !!reason);
  },
  // a slowly rotating level behind the main menu
  // At page start it is built after the first paint, in two tasks (the level's plan, then its meshes and light grid: ~40 and ~230 ms), so the page answers
  // in between instead of freezing for the ~300 ms both took inside init(); a host / solo / join that gets in first simply wins.
  menuBackdropSoon() {
    // It also lets the models in first (they are what the game needs; the backdrop is decoration): it waits for the bundle to be in memory, 1.2 s at most, because
    // unpacking it is a few small tasks that would otherwise queue behind the backdrop's one long one.
    let started = false;
    const go = () => {
      if (started) return; started = true;
      setTimeout(() => {
        if (this.map) return;
        const map = Level.generate(1234, 3);
        setTimeout(() => { if (this.map) return; this.map = this.backdropMap = map; G_R.setLevel(map); this.backdropT = 0; }, 0);
      }, 0);
    };
    requestAnimationFrame(() => {
      if (BundlesEnv.Bundles.state().phase !== 'loading') return go();
      BundlesEnv.Bundles.onChange((s) => { if (s.phase !== 'loading') go(); });
      setTimeout(go, 1200);
    });
  },
  // What's behind the menus before a run's first level: the main menu's guns (js/menushow.ts) on the menu, in the lobby and on
  // the first route (the hangar's behind a later one), not the slowly turning level. That level is only drawn when the guns
  // aren't up yet (their models still coming), so its shaders aren't compiled on the spot the first time a menu shows it.
  showcaseBehind() {
    const p = this.phase;
    return !!MenuShow && (p === 'menu' || p === 'lobby' || (p === 'route' && (!this.map || this.map === this.backdropMap)));
  },
  menuBackdrop() {
    this.map = this.backdropMap = Level.generate(1234, 3);
    G_R.setLevel(this.map);
    this.backdropT = 0;
  },

  // ------------------------------------------------------------- messages
  onMsg(m: any) { // (m: straight off the wire, so as dynamic as the host's word: its kind is checked, below)
    if (m && m.L != null && m.L !== Space.levelK()) return; // (another level's: someone else's, aboard another of the zone's ships, docs/zone-levels.md)
    switch (m.t as GmMsgKind) {
      case 'mode': this.run = makeClientRun(m.on ? 'space' : 'classic'); break; // (the run's game: maritime security or terrestrial ops, the host's pick)
      case 'welcome':
        if (m.spOn != null) this.run = makeClientRun(m.spOn ? 'space' : 'classic');
        Stickers.joined(m.skins); // (the stickers on the squad's guns: js/stickers.ts)
        this.roster = m.roster;
        if (this.roster[Net.myId!]) this.setAnimal(this.roster[Net.myId!].animal);
        Views.syncRoster(this.roster);
        if (m.route) this.setRoute(m.route); else if (m.phase === 'route') this.run.routeSt = undefined;
        if ((m.phase === 'route' || m.phase === 'level' || m.phase === 'shop') && !Career.run) Career.runStart(m.level || 1); // (joined a run already going: yours from here)
        Career.squad(Object.keys(this.roster).length);
        if (m.phase === 'route') (this.enterRoute as (level: number, route?: unknown) => void)(m.level, m.route);
        else if (m.phase === 'level') {
          this.enterLevel(m.level, m.seed, m.th, !!m.night, m.wc, m.sp);
          this.levelWas(m);
          if (m.bodies) m.bodies.forEach(([id, type, x, z, yaw, sec, y, nm, wr]: [number, string, number, number, number, number, number, string | 0, string | 0]) => Views.addBody(id, type, x, z, yaw, sec, y, nm || null, wr || null));
          this.setCase(m.wcase); this.abox = m.abox || null; this.sbox = m.sbox || null;
          this.cabs = m.cabs || []; Views.syncCabs();
          Loot.clear(); for (const a of m.loot || []) Loot.add(...(a as [any, any, any, any, any, any, any]));
          this.glassWas(m);
        } else if (m.phase === 'shop') this.enterShop(m.level, m.shopSeed, null, m.stock, m.sp);
        else this.enterLobby();
        break;
      case 'roster': {
        // someone else just readied up: a chime and a line saying so
        const prev = this.roster || {};
        this.roster = m.roster;
        if (this.roster[Net.myId!]) this.setAnimal(this.roster[Net.myId!].animal); // (yours was taken: the host's pick)
        for (const [id, r] of Object.entries(this.roster)) if (id !== Net.myId && r.ready && prev[id] && !prev[id].ready) this.readyNote(r);
        Views.syncRoster(this.roster);
        Career.squad(Object.keys(this.roster).length);
        if (this.phase === 'lobby') this.renderLobby();
        if (this.hub) { ShopUI.render(); Hangar.refresh(); }
        if (this.phase === 'route') this.renderRoute();
        break;
      }
      case 'arms': this.run.arms = m.a || {}; if (this.phase === 'route') { this.sidearmPick(); this.renderRoute(); } break;
      case 'rvotes': if (this.run.routeSt) { this.run.routeSt.votes = m.v || {}; if (this.phase === 'route') this.renderRoute(); } break;
      case 'newrun':
        Career.runStart(); // (your career's record of it: js/career.ts)
        this.run.arms = {}; // (the rest of the run's: made new with it, 'mode')
        G_Me.newRun();
            break;
      case 'veil': if (m.k === 'ftl') Space.joinJump(typeof m.to === 'number' ? m.to : -1); if (m.k === 'ftl' && Space.jumping()) break; Space.veilKind(m.k); this.veil(true); break; // (a jump with you aboard: the pod and the tunnel, no veil: js/space.ts) // (k 'ftl': a jump's light, not the black panel: js/spaceui.ts)
      case 'phase':
        if (m.route) this.setRoute(m.route); else if (m.phase === 'route') this.run.routeSt = undefined; // (none: the game in space's sidearm picker)
        if (m.phase === 'route') (this.enterRoute as (level: number, route?: unknown) => void)(m.level, m.route);
        else if (m.phase === 'level') { BarkPlay.warm(); this.aboxHide(); this.enterLevel(m.level, m.seed, m.th, !!m.night, m.wc, m.sp); this.setCase(m.wcase); this.abox = m.abox || null; this.sbox = m.sbox || null; this.cabs = m.cabs || []; Views.syncCabs(); if (m.bodies) m.bodies.forEach(([id, type, x, z, yaw, sec, y, nm, wr]: [number, string, number, number, number, number, number, string | 0, string | 0]) => Views.addBody(id, type, x, z, yaw, sec, y, nm || null, wr || null));
          if (m.doors) { this.levelWas(m); if (m.loot) { Loot.clear(); for (const a of m.loot) Loot.add(...(a as [any, any, any, any, any, any, any])); } this.glassWas(m); } } // (a ship come back to, as she was left: js/spaceserver.ts restore)
        else if (m.phase === 'shop') this.enterShop(m.level, m.shopSeed, m.report, m.stock, m.sp);
        else if (m.phase === 'gameover') this.enterGameover(m);
        else if (m.phase === 'lobby') this.enterLobby();
        break;
      case 'snap': if (this.phase === 'level') Views.applySnap(m); break;
      case 'wind': if (this.phase === 'level') Wind.msg(m.w); break; // (the level's wind, every half second: js/server.ts windTick, js/wind.ts)
      case 'rfx': if (this.phase === 'level') Views.roundFx(m.a); break;
      case 'bstk': if (this.phase === 'level') Bolts.fromNet(m); break;
      case 'hole': if (this.phase === 'level') for (const h of m.a || []) Damage.apply(this.map as unknown as GmDmgMap, h); break;
      case 'dpart': if (this.phase === 'level' && this.map!.doors[m.i]) Damage.partGone(this.map as unknown as GmDmgMap, this.map!.doors[m.i] as any, m.pt); break;
      case 'dfall': { // (shot off its hinges)
        const d = this.map && this.phase === 'level' ? this.map.doors[m.i] : null;
        if (!d) break;
        if (Highlights) Highlights.door(m.i, 1 as unknown as boolean, 0 as unknown as boolean, m.f);
        Damage.fall(this.map as unknown as GmDmgMap, d as any, ...(m.f as [any, any, any, any]));
        break;
      }
      case 'rpath': for (const [i, path] of m.ps || []) { const s = Highlights && Highlights.roundPath(m.k, m.sid, i, path), def = s && (WEAPONS[s.code] || Gunsmith.fromCode(s.code)); if (ShotLog) ShotLog.keep(path, { holder: ShotLog.remote(m.k, m.sid), name: def ? def.name : '' }); } break;
      case 'npath': if (Highlights) Highlights.fragPaths(m.s, m.ps); break; // (a squadmate's grenade: its chips that hit someone, for the replays)
      case 'skin': Stickers.learn(m.h, m.l); break; // (a gun's stickers, by their hash: js/stickers.ts)
      // a first aid cabinet opened, emptied a bit, or put back into
      // things lying about: put down, picked up, and what you picked up
      case 'loot': if (this.phase === 'level') for (const a of m.a || []) Loot.add(...(a as [any, any, any, any, any, any, any])); break;
      case 'lootRm': Loot.remove(m.id); break;
      case 'glass': if (this.phase === 'level') for (const id of m.ids || []) Views.breakGlass(id); break;
      case 'crack': if (this.phase === 'level') Views.crackGlass(m.id, new THREE.Vector3(...m.p)); break;
      case 'lootGot': G_Me.lootGot(m.item, m.x, m.z, m.at); break;
      case 'team': this.teamSet(m); break;
      case 'cab': {
        if (this.phase !== 'level' || !this.cabs) break;
        this.cabs[m.i] = m.c;
        this.cabGridSet(m.i, m.c);
        Views.syncCabs();
        if (m.by === Net.myId) G_Me.cabSettle(m.deny, m.ret);
        const took = Object.entries(m.took || {}).filter(([, n]) => n > 0);
        if (m.by && m.by !== Net.myId && took.length) HUD.feed(`<b>${U.esc(this.nameOf(m.by))}</b> took ${took.map(([mt, n]) => (n > 1 ? n + ' ' : '') + Med.ITEMS[mt].name.toLowerCase()).join(', ')} from a first aid cabinet`);
        if (InvUI.field && InvUI.cab === m.i) InvUI.render();
        break;
      }
      // the sticker box opened: the sticker's whoever's opened it (yours: into your collection, js/stickers.ts)
      case 'sbox': {
        const had = this.sbox && this.sbox[1];
        this.sbox = m.s || null;
        const [name, by] = this.sbox || [];
        if (!name || !by || had) break;
        const nice = U.esc(name.replace(/\.[a-z0-9]+$/i, '').replace(/[-_]+/g, ' '));
        if (by === Net.myId) { Stickers.give(name); Audio.pickup(); HUD.toast('STICKER', `<img class="stk-toast" src="${Stickers.url(name)}"> Found a sticker: <b>${nice}</b> <small>(stick it on a gun in the gunsmith)</small>`, 3.5); }
        else HUD.feed(`<b>${U.esc(this.nameOf(by))}</b> found a sticker: ${nice}`);
        break;
      }
      case 'abox': {
        this.abox = m.a;
        { const mine = this.aboxMine(); if (mine) GunSounds.offer(G_Me.cur(), mine[0]); } // (the reports the three would give the gun in your hands, made while you choose)
        if (m.opened === Net.myId) this.aboxShow(true); // (opened it: its wheels spin)
        if (m.by && m.got) {
          if (m.by === Net.myId) { this.aboxHide(); G_Me.takeAttachment(m.got, m.fit); }
          else { const pt = Gunsmith.PARTS[m.got]; if (pt) HUD.feed(`<b>${U.esc(this.nameOf(m.by))}</b> took the ${U.esc(pt.name!)} from the attachments box`); }
        }
        break;
      }
      case 'wcase':
        this.setCase(m.c);
        break;
      case 'eshot': if (this.phase === 'level') Views.enemyShot(m); break;
      case 'eround': if (this.phase === 'level' && Net.isHost) G_Me.enemyRounds(m); break; // (the host's: a suspect's rounds, flown here)
      case 'eInfo': HUD.eInfoGot(m); break; // (the host's: the F9 readout's look at a suspect)
      case 'shot': if (this.phase === 'level' && m.id !== Net.myId) Views.remoteShot(m); break;
      case 'stk': if (this.phase === 'level' && m.id !== Net.myId) Views.stuckAt(m); break; // (where someone's sticky grenade held: js/views.ts stickStep)
      case 'nade': if (this.phase === 'level' && m.id !== Net.myId) { Views.addNade(new THREE.Vector3(...m.p), new THREE.Vector3(...m.v), m.fuse, false, !!m.en, m.k || 'frag', m.nid, m.id); if (Highlights) Highlights.nade(m.en ? 'e' + m.e : 'p' + m.id, new THREE.Vector3(...m.p), new THREE.Vector3(...m.v), m.fuse, m.k || 'frag'); const tp = !m.en && Views.players.get(m.id); if (tp) tp.rig.throwNade(m.s == null ? 2 : m.s); /* (their arm throws it) */ if (m.en) Views.enemyThrow(m.e); } break;
      case 'boom': this.onBoom(m); break;
      case 'smoke': if (this.map && Array.isArray(m.p) && m.p.length === 3 && m.p.every(Number.isFinite)) SmokeFx.add(this.map, new THREE.Vector3(m.p[0], m.p[1], m.p[2])); break; // (someone else's smoke grenade: js/smokefx.ts)
      case 'course': if (Course) Course.setCourse(m.seed); break;
      case 'crun': if (Course && m.s) Course.remoteRun(Object.assign({}, m.s, { who: m.by || m.s.who })); break;
      case 'flash': this.onFlash(m); break;
      case 'kill': this.onKill(m); break;
      case 'incap': this.onIncap(m); break; // (a suspect down for good: counted as one incapacitated)
      case 'edown': if (Highlights) Highlights.suspectDown(m); break; // (a suspect down for good: js/highlights.ts)
      case 'saved': if (Highlights) Highlights.saved(m); break; // (an officer's armour stopped rounds: js/highlights.ts)
      case 'stock': ShopUI.setStock(m.s); break; // (the store's shared stock: js/shop.ts)
      case 'took': ShopUI.took(m.q, m.ok); break;
      case 'ereload': if (this.phase === 'level') Views.enemyReload(m); break;
      case 'clear':
        Audio.extract();
        HUD.toast('ORDER RESTORED', 'Press Y to vote to leave', 3.5);
        break;
      case 'treat': if (m.tg === Net.myId && this.phase === 'level') G_Me.treated(m.part, m.mt, this.nameOf(m.by), m.by, !!m.th); break;
      case 'applying': if (this.phase === 'level') G_Me.beingTreated(m.by, this.nameOf(m.by), m.part, m.mt, m.dur, !!m.off); break;
      case 'revive': {
        if (m.tg === Net.myId) G_Me.revived(m.hp);
        if (m.by === Net.myId && m.tg !== Net.myId) Career.ev('revive');
        const by = this.nameOf(m.by), tg = this.nameOf(m.tg);
        HUD.feed(`<b>${U.esc(by)}</b> revived <b>${U.esc(tg)}</b>`);
        break;
      }
      case 'chat': {
        const r = m.id ? this.roster[m.id] : null;
        if (r) HUD.chat(r.name, r.color, m.m); else HUD.chat(null, 0, m.m);
        if (this.phase === 'shop' || this.phase === 'lobby') this.lobbyChat(r ? r.name + ': ' + m.m : m.m);
        Audio.chat();
        break;
      }
      case 'ping': if (this.phase === 'level') Views.addPing(m.id, m.p); break;
      case 'ffhit': { // a teammate's rounds in you (or, seen from outside, in someone else)
        if (this.phase !== 'level') break;
        const f = new THREE.Vector3(m.f[0], m.f[1], m.f[2]);
        if (m.e && Highlights) Highlights.hitBy(m.tg, m.e);
        if (m.tg === Net.myId) { G_Me.applyWounds(m, f, !m.e); if (!m.e) HUD.toast('', 'Friendly fire', 1.6); } // (you're told it was friendly, not whose)
        else if (m.by !== Net.myId && m.at) G_R.impact(new THREE.Vector3(...m.at), null, 'blood');
        break;
      }
      case 'left': Views.removePlayer(m.id); break;
      case 'door': {
        const d = this.map && this.map.doors[m.i];
        if (!d || this.phase !== 'level') break;
        d.open = !!m.o;
        if (Highlights) Highlights.door(m.i, m.o, m.k);
        World.door(this.map!.world, this.map!, d);
        this.map!.doorVer = (this.map!.doorVer || 0) + 1; // echo paths change
        const dd = G_R.camera.position.distanceTo(new THREE.Vector3(d.x, 1.2, d.z));
        if (m.k) {
          Audio.kick(dd);
          const piv = this.map!.doorMeshes && this.map!.doorMeshes[m.i];
          if (piv) { piv.userData.ang = 0.75; piv.userData.rate = 16; } // slammed: most of the swing happens at once
        } else {
          const piv = this.map!.doorMeshes && this.map!.doorMeshes[m.i];
          if (piv) piv.userData.rate = d.open ? 2.6 : 5; // pushed open gently, pulled shut a bit quicker
        }
        if (!m.k) { const at = new THREE.Vector3(d.x, (d.fy || 0) + 1.1, d.z); if (Level.slides(d)) Audio.slideDoor(at, d.open, d.kind === 'blast'); else Audio.sampleAt(d.open ? 'door_open' : 'door_close', at, 0.6, 1); } // from the door (at its handle, on its own floor)
        break;
      }
      case 'order': if (m.id !== Net.myId) Audio.order(this.playerPos(m.id)!); break;
      case 'radio': { const ev = Views.enemies.get(m.e); Audio.radio(ev ? ev.pos : null); break; }
      case 'bark': BarkPlay.say(m, () => { const ev = Views.enemies.get(m.e); return ev ? ev.pos : null; }); break; // (an NPC's callout, in their voice where they are: js/barkplay.ts)
      case 'shout': {
        if (m.id !== Net.myId) Audio.shout(this.playerPos(m.id)!);
        if (m.n > 0) HUD.feed(`<b>${U.esc(this.nameOf(m.id))}</b>: ${m.n} complying`);
        break;
      }
      case 'evid': if (this.phase === 'level') Views.addEvidence(m.i, m.wpn, m.x, m.z, m.y); break;
      case 'evtake': Views.removeEvidence(m.i); break;
      case 'evsec': {
        Views.secureEvidence(m.i); // weapon goes into an evidence envelope
        const w = WEAPONS[m.wpn];
        HUD.feed(`<b>${U.esc(this.nameOf(m.by))}</b> secured evidence: ${w ? w.name : 'weapon'}`);
        if (m.by === Net.myId) {
          const cr = m.cr;
          G_Me.credits += cr;
          Career.ev('evidence', cr);
          HUD.feed(`<span class="cr">+¢${cr}</span>`);
          Audio.pickup();
        }
        break;
      }
      case 'cuffed': {
        const def = (ENEMIES as Record<string, any>)[m.ty];
        const ev = Views.enemies.get(m.e);
        if (m.body) {
          if (ev) { ev.bodySecured = true; ev.rig.zip(!m.civ); }
          HUD.feed(`<b>${U.esc(this.nameOf(m.by))}</b> ${m.civ ? 'reported a civilian casualty' : 'secured a body'}`);
          if (m.by === Net.myId && m.cr > 0) {
            const cr = m.cr;
            G_Me.credits += cr;
            Career.ev('body', cr);
            HUD.feed(`<span class="cr">+¢${cr}</span>`);
            Audio.pickup();
          }
          break;
        }
        if (ev) { ev.rig.zip(true); ev.arrested = true; } // living arrests are zip-tied too
        if (Highlights && !m.civ) Highlights.arrest(m); // (a clip for the highlights: nobody got hurt)
        // (one cuffed where they lay, down: already counted, incapacitated; securing them pays like securing a body)
        HUD.feed(`<b>${U.esc(this.nameOf(m.by))}</b> ${m.civ ? 'secured a civilian' : (m.dn ? 'secured ' : 'arrested ') + (m.nm || (def ? def.name : 'a suspect'))}`);
        if (m.by === Net.myId) {
          const cr = m.cr;
          G_Me.credits += cr;
          if (!m.civ && !m.dn) G_Me.stats.arrests = (G_Me.stats.arrests || 0) + 1;
          Career.ev(m.civ ? 'rescue' : m.dn ? 'body' : 'arrest', cr); // (one secured where they lay was counted when they went down)
          HUD.feed(`<span class="cr">+¢${cr}</span>`);
          Audio.pickup();
        }
        break;
      }
      case 'refund':
        G_Me.credits += m.amt;
        if (this.hub) ShopUI.render();
        break;
      case 'labOn': SmokeFx.clear(); LabUI.onMsg(m); break; // (a fight starting: the last one's smoke gone from the screen)
      case 'labEnd': case 'labRec': case 'labTk': LabUI.onMsg(m); break; // (the combat lab's: js/labui.ts)
      default: Space.onMsg(m); // (the missions board, the ship, a mission's own things: js/space.ts)
    }
  },
  playerPos(id: string) {
    const pv = Views.players.get(id);
    return pv ? pv.pos.clone().setY(1.6) : null;
  },
  nameOf(id: string): string { return id === Net.myId ? this.myName : this.roster[id] ? this.roster[id].name : '???'; },
  readyNote(r: { name: string }) {
    Audio.tone(660, 0.08, 'sine', 0.09); Audio.tone(990, 0.12, 'sine', 0.09, undefined, 0.09); // (a rising two-note chime)
    HUD.chat(null, 0, `${r.name} is ready`);
    this.lobbyChat(`${r.name} is ready`);
  },
  lobbyChat(text: string) {
    const el = this.phase === 'lobby' ? this.$('lobbyMsg') : this.$('vendorQuip');
    if (this.phase === 'lobby') el.textContent = text;
  },

  onBoom(m: any) {
    if (this.phase !== 'level') return;
    const p = new THREE.Vector3(m.p[0], m.p[1], m.p[2]);
    if (m.tb) { // a thermobaric: the same fireball on every screen, from where it went off (the thrower's drew its own as it went)
      const Me = G_Me, M = Me.tbModel(this.map!, p);
      if (m.id !== Net.myId) { G_R.fireball(M); Audio.thermobaric(G_R.camera.position.distanceTo(p)); if (ShotLog) ShotLog.keepFill(M, null, m.en ? "Suspect's thermobaric" : 'Thermobaric'); }
      if (m.s && Highlights) Highlights.boom(m.en ? null : 'p' + m.id, p, m.s, 'tb');
      Me.tbOnMe(M, !m.en);
      return;
    }
    if (m.id !== Net.myId) { G_R.explosion(p, m.r); Audio.boom(G_R.camera.position.distanceTo(p)); }
    if (m.fr && m.s && Highlights) Highlights.boom(m.en ? null : 'p' + m.id, p, m.s, m.sk ? 'sticky' : 'frag'); // (a frag's burst, for the replays: yours is kept as it went off)
    const Me = G_Me;
    if (m.fr && m.id !== Net.myId && Me.pos && Math.hypot(Me.pos.x - p.x, Me.pos.z - p.z) < Me.FRAG.RANGE) {
      // A frag grenade: a suspect's, its chips flown here for you alone (if you're up); anyone else's (a teammate's: its
      // wounds are theirs to work out), flown against the walls only, from its seed, to leave the same pocks and scorch.
      const fk = m.sk ? 'sticky' : undefined; // (a sticky's: its own heavier fragments)
      if (m.en && !Me.down && !Me.dead) Me.fragBurst(p, 1, m.s, false, fk); else Me.fragBurst(p, undefined, m.s, true, fk);
    }
    if (!Me.pos || Me.down || Me.dead) return;
    const cy = Me.pos.y + 1.0, d = Math.hypot(Me.pos.x - p.x, cy - p.y, Me.pos.z - p.z);
    if (d < m.r && Level.los(this.map!, p.x, p.y + 0.2, p.z, Me.pos.x, cy, Me.pos.z)) {
      Me.takeDamage(m.d * (1 - (d / m.r) * 0.6) * (m.en ? 1 : 0.4), p); // friendly blasts do 40%
    }
  },
  // A flashbang went off (the host's word: everyone hears and sees it). On you: blinded by how close it was, and
  // how squarely you were looking at it (with it out of sight, not at all); deafened by how close, wall or no wall.
  onFlash(m: any) {
    if (this.phase !== 'level' || !Array.isArray(m.p)) return;
    const p = new THREE.Vector3(m.p[0], m.p[1], m.p[2]), cam = G_R.camera, eye = cam.position, d = eye.distanceTo(p);
    G_R.flashAt(p);
    Audio.flashbang(d);
    if (Highlights) Highlights.flash(m); // (for the replays of the kills of those it blinds)
    const Me = G_Me;
    if (!Me.pos || (Me.dead && !Me.spectating)) return; // (dead, on someone's helmet cam: it's them it blinds and deafens, as you see and hear it)
    const seen = Level.los(this.map!, p.x, p.y, p.z, eye.x, eye.y, eye.z);
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(cam.quaternion), to = p.clone().sub(eye).normalize(), look = fwd.dot(to);
    const near = U.clamp(1 - d / 16, 0, 1), blind = seen ? near * (look > 0.5 ? 1 : look > 0 ? 0.65 : 0.3) : 0;
    const deaf = U.clamp(1 - d / 22, 0, 1) * (seen ? 1 : 0.6);
    if (blind > 0.03) HUD.flash(blind);
    if (deaf > 0.03) Audio.deafen(deaf);
    // through night vision: the tubes whited out by the glare, the room's if not the flash itself (js/render.ts flashOver)
    NV.flashOver(U.clamp(1.25 - d / 24, 0, 1) * (seen ? (look > 0 ? 1 : 0.7) : 0.45));
  },
  onKill(m: any) {
    if (this.phase !== 'level') return;
    Views.kill(m);
    if (Highlights) Highlights.kill(m);
    if (m.inc) { // (down already: counted then, js/server.ts incapacitate)
      const def = (ENEMIES as Record<string, any>)[m.ty];
      if (m.bo || m.cz) HUD.feed(`<span class="dim">${m.nm || (def ? def.name : 'Suspect')} ${m.cz === 'burns' ? 'died of burns' : m.cz === 'blast' ? 'died of blast lung' : 'bled out'}</span>`);
      return;
    }
    this.credit(m, 'kill');
  },
  // A suspect incapacitated (down for good): counted now, the same as a kill
  onIncap(m: any) {
    if (this.phase !== 'level') return;
    if (Highlights) Highlights.incap(m);
    this.credit(m, 'incap');
  },
  // the feed and, for whoever did it, the credits and their tally: a kill, or a suspect incapacitated
  credit(m: any, kind: 'kill' | 'incap' = 'kill') {
    const Me = G_Me, def = (ENEMIES as Record<string, any>)[m.ty];
    const killer = m.by ? this.nameOf(m.by) : m.bn || '???'; // (bn: one of a ship's people shot by another side's, js/server.ts fire: who)
    const kc = m.by === Net.myId ? '#ffd24a' : this.roster[m.by] ? U.hex(this.roster[m.by].color) : '#fff';
    HUD.feed(`<b style="color:${kc}">${U.esc(killer)}</b> ${m.h ? '<span class="hs">⌖</span>' : '✕'} ${m.nm || (def ? def.name : 'hostile')}`);
    if (m.why) {
      // a civilian, or someone who had already surrendered: either costs whoever pulled the trigger what the host says (a civilian
      // nothing in space: it'll be reputation; js/runrules.ts civCost)
      HUD.feed(`<span class="bad">${m.why === 'civ' ? 'CIVILIAN KILLED' : 'UNAUTHORISED FORCE'}</span>`);
      if (m.by === Net.myId) {
        const cr = m.cr || 0;
        Me.credits = Math.max(0, Me.credits + cr);
        Career.ev(m.why === 'civ' ? 'civ' : 'unauth', cr);
        if (cr) HUD.feed(`<span class="bad">-¢${-cr}</span>`);
        HUD.toast(m.why === 'civ' ? 'CIVILIAN KILLED' : 'UNAUTHORISED USE OF FORCE', cr ? `-¢${-cr}` : '', 2.5);
        Audio.deny();
      }
      return;
    }
    if (m.by === Net.myId) {
      const cr = m.cr;
      Me.credits += cr;
      Me.stats.kills++;
      if (m.h) Me.stats.hs++;
      if (Arsenal) Arsenal.kill(m);
      Career.ev(kind, cr, !!m.h); // (your career: js/career.ts)
      HUD.feed(`<span class="cr">+¢${cr}</span>`);
    }
  },

  // ------------------------------------------------------------- phases
  enterLobby() {
    this.toggleInv(false);
    Space.reset();
    this.leaveHub();
    this.phase = 'lobby';
    this.unlock();
    Views.clearLevel();
    if (!this.map && !(MenuShow && MenuShow.live)) this.menuBackdrop(); // (the menu's guns go on behind the lobby too: showcaseBehind; the level's only built for it if they're not up yet)
    this.screen('lobby'); this.modePick(false);
    this.renderLobby();
  },
  // Deploy, for the host: which game this run is (terrestrial ops, the route map; or maritime security, the ships), in place of
  // the lobby's panel till it's picked or put back. The one played last is marked.
  modePick(on: boolean) {
    const box = this.$('modePick'), main = this.$('lobby').querySelector('.menu-box:not(#modePick)') as HTMLElement | null, last = U.store.get('runMode', 'space');
    box.classList.toggle('hidden', !on); if (main) main.classList.toggle('hidden', on);
    for (const b of Array.from(box.querySelectorAll('[data-mode]')) as HTMLElement[]) b.classList.toggle('last', b.dataset.mode === last);
    if (on) Audio.click();
  },
  renderLobby() {
    this.$('codeBlock').classList.toggle('hidden', !Net.code);
    this.$('lobbyCode').textContent = Net.code || '';
    let html = '';
    for (const [id, p] of Object.entries(this.roster)) {
      html += `<div class="lp">${Callsigns.html(p.animal)}<span style="color:${U.hex(p.color)}">${U.esc(p.name)}</span>${this.guestMark(id)}${p.host ? ' <small>HOST</small>' : ''}${id === Net.myId ? ' <small>YOU</small>' : ''}</div>`;
    }
    this.$('lobbyPlayers').innerHTML = html;
    this.animalNote();
    this.$('btnStart').classList.toggle('hidden', !Net.isHost);
    this.$('btnNewCode').classList.toggle('hidden', !Net.isHost || Net.solo); // (the host's: a fresh code)
    if (!Net.isHost) this.$('lobbyMsg').textContent = 'Waiting for the host to deploy...';
    else if (Net.solo) this.$('lobbyMsg').textContent = 'Solo run. Enemy count and health scale with squad size.';
    else this.$('lobbyMsg').textContent = 'Share the code. Friends can also join between levels.';
  },
  // the guns this level's suspects could be carrying (its gear tier and one either side)
  enemyGuns(level: number) {
    const t = gearTier(level), out = new Set<string>();
    for (const pools of Object.values(ENEMY_GEAR.weapons)) for (let i = Math.max(1, t - 1); i <= Math.min(4, t + 1); i++) pools[i - 1].forEach((w) => out.add(w));
    return [...out];
  },
  // whether the level's weapon case has been opened
  setCase(open: boolean) {
    this.caseOpen = !!open;
    Views.syncCase();
  },
  // ------------------------------------------------------------- the attachments box
  // One use each (this.abox: [open, { player id: [their three part ids, the one they took] }]): your three, as three
  // wheels. The first time you look, each spins through attachments for the weapon in your hands till you stop it,
  // slows and lands on what the host rolled (the result's the host's: stopping only shows it); looking again, they've
  // landed. A landed one can be fitted straight to the weapon in your hands (if it goes on it as it's built) or carried:
  // one of your three.
  aboxMine() { return this.abox && this.abox[1] && this.abox[1][Net.myId!] || null; },
  aboxShow(spin: boolean) {
    const mine = this.aboxMine();
    if (this.phase !== 'level' || !mine) return;
    const key = mine[0].join(','), ui = this.aboxUI && this.aboxUI.key === key ? this.aboxUI : null;
    this.aboxUI = ui || { key, wheels: mine[0].map(() => ({ landed: !spin, stop: null, off: 0, strip: null })) };
    if (spin && !ui) {
      const w = G_Me.cur(), GS = Gunsmith, pool = (w ? GS.attachOptions(w.def.id, w.def.build) : []).map((p) => p.id);
      for (const pid of mine[0]) if (!pool.includes(pid)) pool.push(pid);
      while (pool.length < 6) pool.push(GS.LIST[(Math.random() * GS.LIST.length) | 0].id); // (something to spin through)
      const live = pool.filter((pid) => GS.PARTS[pid] && !GS.PARTS[pid].retired), R = this.REEL;
      // each reel: M faces (shuffled), three times over, so it can scroll down a full turn and still have faces to stop on
      for (const wh of this.aboxUI.wheels as GmWheel[]) {
        const one: string[] = []; for (let i = 0; i < R.M; i++) one.push(live[(Math.random() * live.length) | 0]);
        wh.strip = one.concat(one, one); wh.off = Math.random() * R.M * R.H;
      }
    }
    this.aboxOpen = true;
    G_Me.keys = {}; G_Me.mouse.l = G_Me.mouse.r = false;
    this.$('pause').classList.add('hidden'); this.$('clickToPlay').classList.add('hidden');
    this.unlock();
    const el = this.$('aboxPick');
    el.classList.remove('hidden');
    if (!el.dataset.bound) { el.dataset.bound = 1 as unknown as string; el.addEventListener('click', ((e: GmEvt) => this.aboxClick(e)) as EventListener); el.addEventListener('mouseover', ((e: GmEvt) => this.aboxHover(e)) as EventListener); }
    this.aboxRender();
    cancelAnimationFrame(this.aboxRaf); this.aboxT = 0;
    if (this.aboxUI.wheels.some((wh: GmWheel) => !wh.landed)) this.aboxRaf = requestAnimationFrame((t) => this.aboxSpin(t));
    if (spin) Audio.click();
  },
  // a reel: faces H px tall, M to a turn, scrolling down at V px/s, the window WH tall (the faces either side peek in);
  // a stop eases out over the next few faces, starting at the reel's own speed
  REEL: { H: 132, M: 10, V: 1100, WH: 176 },
  aboxHide() {
    cancelAnimationFrame(this.aboxRaf);
    if (!this.aboxOpen) return;
    this.aboxOpen = false;
    this.$('aboxPick').classList.add('hidden');
    if (this.phase !== 'level' || this.invOpen) return;
    this.lock();
    setTimeout(() => { if (!this.locked && !this.invOpen && !this.aboxOpen && this.phase === 'level') this.$('clickToPlay').classList.remove('hidden'); }, 300);
  },
  // a part's face in a wheel: its picture, its name, the slot it goes in
  aboxFace(pid: string) {
    const GS = Gunsmith, p = GS.PARTS[pid], it = Gear.partItem(pid), [cw, ch] = Gear.size(it);
    this.aboxIcons = this.aboxIcons || {};
    const img = this.aboxIcons[pid] || (this.aboxIcons[pid] = Icons.of(it, cw, ch, false));
    return `<img src="${img}" alt=""><b>${U.esc(p ? p.name! : pid)}</b><small>${U.esc(p ? GS.SLOT_LABEL[p.slot] || p.slot : '')}</small>`;
  },
  // which slot of the weapon in your hands a part goes straight into (as it's built), or null
  aboxSlot(pid: string) {
    const GS = Gunsmith, p = GS.PARTS[pid], w = G_Me.cur();
    return p && w ? GS.slotsOf(w.def.id, w.def.build).find((sl: ReturnType<typeof GS.slotsOf>[number]) => GS.fitsSlot(sl, p, w.def.id, w.def.build)) || null : null;
  },
  aboxRender() {
    const el = this.$('aboxPick'), mine = this.aboxMine(), ui: GmAboxUI | undefined = this.aboxUI;
    if (!el || !mine || !ui) return;
    const w = G_Me.cur(), taken = mine[1], spinning = ui.wheels.some((wh) => !wh.landed);
    const card = (pid: string, i: number) => {
      const wh = ui.wheels[i], p = Gunsmith.PARTS[pid], landed = wh.landed;
      const sl = landed && this.aboxSlot(pid);
      const acts = taken ? (taken === pid ? '<small>Taken</small>' : '')
        : !landed ? `<button class="btn primary" data-stop="${i}" ${wh.stop ? 'disabled' : ''}>${wh.stop ? 'Stopping...' : 'Stop'}</button>`
          : `${sl ? `<button class="btn primary" data-fit="${i}">Fit to your ${U.esc(w.def.name)}</button>` : ''}<button class="btn" data-take="${i}">Put in your inventory</button>`;
      const R = this.REEL, win = landed || !wh.strip ? `<div class="abox-win">${this.aboxFace(pid)}</div>`
        : `<div class="abox-reel" style="height:${R.WH}px"><div class="abox-strip">${wh.strip.map((q) => `<div class="abox-face" style="height:${R.H}px">${this.aboxFace(q)}</div>`).join('')}</div></div>`;
      return `<div class="arm${landed ? '' : ' spinning'}${taken === pid ? ' taken' : taken ? ' gone' : ''}" data-wheel="${i}">${win}
        <em>${landed && p ? U.esc(p.desc || '') : ''}</em><div class="abox-acts">${acts}</div></div>`;
    };
    const how = 'Take <b>one</b> of the three: fitted to the weapon in your hands, or into your inventory. Fitting it puts whatever it replaces in your inventory (on the floor if there\'s no room).';
    el.innerHTML = `<div class="arm-box"><h2>Attachments box</h2><p>${taken ? 'You\'ve had your pick.' : spinning ? 'Stop each wheel. ' + how : how}</p>
      <div class="arms">${mine[0].map(card).join('')}</div><div class="abox-stats">${this.aboxStatsFor(ui.hover)}</div><button class="btn abox-close" data-close>Close <small>(Esc)</small></button></div>`;
    this.aboxPlace();
  },
  // over a pick that's landed: what fitting it would do to the weapon in your hands (the gunsmith's stats, as they'd be)
  aboxHover(e: GmEvt) {
    const card = e.target.closest<HTMLElement>('[data-wheel]'), mine = this.aboxMine(), ui: GmAboxUI | undefined = this.aboxUI;
    if (!card || !mine || !ui) return;
    const i = +card.dataset.wheel!, pid = ui.wheels[i] && ui.wheels[i].landed ? mine[0][i] : null;
    if (!pid || pid === ui.hover) return;
    ui.hover = pid;
    const box = this.$('aboxPick').querySelector('.abox-stats'); if (box) box.innerHTML = this.aboxStatsFor(pid); // (the box is drawn afresh as its wheels land: not a kept element)
  },
  aboxStatsFor(pid: string | undefined) {
    const GS = Gunsmith, p = pid && GS.PARTS[pid], w = G_Me.cur();
    if (!p || !w) return '<p class="abox-hint">Hover over a pick to see what it does to your gun.</p>';
    const fx = GunsmithUI.partEffects(p, w.def.id), sl = this.aboxSlot(pid), name = U.esc(w.def.name);
    if (!sl) return `<h4>${U.esc(p.name!)}</h4><div class="gs-pe">${fx || ''}</div><p class="abox-hint">Doesn't fit your ${name} as it's built: it goes in your inventory.</p>`;
    const build = Object.assign({}, w.def.build), off = build[sl.slot];
    build[sl.slot] = pid; GS.prune(w.def.id, build);
    if (GS.convert(w.def.id, build)) return `<h4>${U.esc(p.name!)}</h4><p class="abox-hint">Fitted, it makes your ${name} into another gun.</p>`;
    const after = GS.compile(w.def.id, build), was = off && GS.PARTS[off];
    return `<h4>Fitted to your ${name}${was ? ` <small>in place of the ${U.esc(was.name)}</small>` : ''}</h4><div class="gs-pe">${fx || ''}</div><div class="gs-stats">${GunsmithUI.statsHtml(w.def, after)}</div>`;
  },
  // where each spinning reel's strip is: off (0..M*H while it spins) scrolls it down; the face centred in the window
  // is the one at 2M - off/H (in the middle copy)
  aboxPlace() {
    const R = this.REEL, el = this.$('aboxPick'), ui: GmAboxUI = this.aboxUI!;
    ui.wheels.forEach((wh, i) => {
      const st = !wh.landed && el.querySelector<HTMLElement>(`[data-wheel="${i}"] .abox-strip`);
      if (st) st.style.transform = `translateY(${(wh.off - 2 * R.M * R.H + (R.WH - R.H) / 2).toFixed(1)}px)`;
    });
  },
  // the reels, each frame: a spinning one scrolls down (wrapping a turn), a stopping one eases out onto its face, then
  // lands (a click as it settles)
  aboxSpin(t: number) {
    const ui: GmAboxUI | undefined = this.aboxUI, R = this.REEL;
    if (!ui || !this.aboxOpen) return;
    const dt = this.aboxT ? Math.min(0.05, (t - this.aboxT) / 1000) : 0;
    this.aboxT = t;
    let changed = false;
    for (const wh of ui.wheels) {
      if (wh.landed) continue;
      if (wh.stop) {
        const s = wh.stop, u = Math.min(1, (t - s.t0) / s.T);
        wh.off = s.o0 + (s.o1 - s.o0) * (1 - Math.pow(1 - u, 3));
        if (u >= 1) { wh.landed = true; wh.stop = null; changed = true; Audio.click(); }
      } else wh.off = (wh.off + R.V * dt) % (R.M * R.H);
    }
    if (changed) this.aboxRender(); else this.aboxPlace();
    if (ui.wheels.some((wh) => !wh.landed)) this.aboxRaf = requestAnimationFrame((tt) => this.aboxSpin(tt));
  },
  aboxClick(e: GmEvt) {
    const t = e.target.closest<HTMLButtonElement>('button');
    if (!t || t.disabled) return;
    const mine = this.aboxMine(), ui: GmAboxUI = this.aboxUI!;
    if (t.dataset.close != null) return this.aboxHide();
    if (!mine) return;
    if (t.dataset.stop != null) {
      const i = +t.dataset.stop, wh = ui.wheels[i], R = this.REEL;
      if (wh.landed || wh.stop) return;
      // the face it lands on: far enough down the reel that easing out from full speed reaches it (an ease-out cubic
      // starts at 3x its average speed), and what the host rolled goes on that face
      const c = 2 * R.M - wh.off / R.H, k = Math.floor(c - (R.V * 1.2 / 3) / R.H), dist = (c - k) * R.H;
      wh.strip![k] = mine[0][i];
      wh.stop = { t0: performance.now(), o0: wh.off, o1: wh.off + dist, T: (3 * dist / R.V) * 1000 };
      Audio.click();
      return this.aboxRender();
    }
    const i = t.dataset.fit != null ? +t.dataset.fit : t.dataset.take != null ? +t.dataset.take : -1;
    if (i < 0 || mine[1] || !mine[0][i]) return;
    const fit = t.dataset.fit != null && !!this.aboxSlot(mine[0][i]);
    Net.toHost({ t: 'takeAbox', i, fit });
    for (const b of this.$('aboxPick').querySelectorAll<HTMLButtonElement>('[data-fit],[data-take]')) b.disabled = true;
  },
  // ------------------------------------------------------------- first aid cabinets
  // each cabinet's grid here (3x2, medical gear only), kept as the host has it: you move things in and out of
  // it in the field inventory, and the inventory tells the host what changed (InvUI)
  cabGrid(i: number) {
    this.cabGrids = this.cabGrids || [];
    if (!this.cabGrids[i]) { this.cabGrids[i] = Gear.grid(3, 2, ['med'], 'Cabinet'); this.cabGrids[i].cab = i; this.cabGridSet(i, this.cabs && this.cabs[i]); }
    return this.cabGrids[i];
  },
  cabLay(items: (string | number)[][]) { return items.map((e) => e.join(':')).sort().join('|'); },
  cabGridSet(i: number, c: GmCab | undefined) {
    const g = this.cabGrids && this.cabGrids[i];
    if (!g || !c) return;
    g.ver = c[2] || 0;
    const lay = this.cabLay(c[1]);
    if (lay === g.lay) return; // as you left it
    g.items = c[1].map(([mt, n, x, y, r]) => ({ it: Gear.medItem(mt, n), x, y, r }));
    g.lay = lay;
    g.counts = Sim.cabCounts(c[1] as any);
  },
  // ------------------------------------------------------------- the team locker
  // the squad's shared locker at the quartermaster's (js/server.ts teamEdit), kept as the host has it. Its items
  // carry a tid (the host's name for them); you move things in and out in the stash, and teamSync tells the
  // host what changed. base: the tids the host has; gone: those you've taken out (and not had back yet);
  // sent: what you've put in that the host hasn't answered yet.
  teamGrid() {
    if (!this.run.tGrid) Object.assign((this.run.tGrid = Gear.grid(Sim.TEAM_W, Sim.TEAM_H, null, 'Team locker')), { locker: true, team: true, ver: 0, lay: '', base: new Set(), gone: new Set(), sent: new Set() });
    return this.run.tGrid;
  },
  teamLay(items: (string | number)[][]) { return items.map((e) => e.slice(0, 4).join(':')).sort().join('|'); },
  teamSet(m: any) {
    const g = this.teamGrid(), me = G_Me;
    if (!this.teamBusy) this.teamSync(); // (anything you've moved that the host hasn't heard about yet goes first)
    g.ver = m.ver;
    g.base = new Set(m.items.map((e: GmTeamItem) => e[0]));
    for (const tid of g.gone) if (!g.base.has(tid)) g.gone.delete(tid);
    for (const tid of g.sent) if (g.base.has(tid)) g.sent.delete(tid);
    const lay = this.teamLay(m.items);
    if (lay !== g.lay) { g.items = m.items.map(([tid, x, y, r, pk]: GmTeamItem) => ({ it: Object.assign(Gear.unpack(pk), { tid }), x, y, r })); g.lay = lay; }
    if (m.by === Net.myId) {
      // taken by someone else first: it was never yours; and what didn't fit comes back to your locker
      for (const tid of m.deny || []) InvUI.lose(tid);
      for (const pk of m.ret || []) Gear.place([me.locker, ...Gear.body(me)], Gear.unpack(pk));
      if ((m.deny || []).length) HUD.toast('', 'Someone took that from the team locker first', 1.8);
      if ((m.ret || []).length) HUD.toast('', 'The team locker filled up: it went back to your locker', 1.8);
    }
    if (this.hub) InvUI.refresh();
  },
  // after a change in the stash: how you left the team locker, to the host
  teamSync() {
    const g = this.run.tGrid;
    if (!g || !this.hub) return;
    const keep = [], put = [], here = new Set();
    for (const p of g.items) {
      const r = p.r ? 1 : 0;
      const tid = p.it.tid;
      if (tid && (g.base.has(tid) || g.sent.has(tid)) && !g.gone.has(tid) && !here.has(tid)) { keep.push([tid, p.x, p.y, r]); here.add(tid); }
      else { p.it.tid = `${Net.myId}.${(this.tidN = (this.tidN || 0) + 1)}` as unknown as number; g.sent.add(p.it.tid); here.add(p.it.tid); put.push([p.it.tid, p.x, p.y, r, Gear.pack(p.it)]); }
    }
    const lay = this.teamLay([...keep, ...put]);
    if (lay === g.lay) return;
    const take = [...g.base].filter((tid) => !here.has(tid) && !g.gone.has(tid));
    for (const tid of take) g.gone.add(tid);
    g.lay = lay; // (before sending: the host's own answer comes straight back)
    this.teamBusy = true;
    try { Net.toHost({ t: 'teamEdit', ver: g.ver, take, keep: keep.filter((e) => g.base.has(e[0])), put }); } finally { this.teamBusy = false; }
  },
  // ------------------------------------------------------------- the route map
  // the host's route: { seed, act, path, votes }, with the act's map rebuilt from its seed
  // is the level being played (or just cleared) a stronghold: the route node the squad is on
  stronghold() {
    const st = this.run.routeSt, at = st && st.path[st.path.length - 1], n = this.run.routeMap && at != null ? this.run.routeMap.nodes.get(at) : null;
    return !!(n && n.stronghold);
  },
  setRoute(r: GmRoute | null) {
    if (!r) return;
    if (!this.run.routeMap || this.run.routeMap.seed !== r.seed || this.run.routeMap.act !== r.act) this.run.routeMap = Route.gen(r.seed, r.act);
    this.run.routeSt = { path: r.path || [], votes: r.votes || {} };
  },
  // The models of every gun on the sidearm web, stock and pro builds (models parse on first show: js/glb.ts), counted on the loading veil's line.
  armLoad(): Promise<unknown> {
    if (this.armModels === 'ready') return Promise.resolve();
    if (this.armModels) return this.armModels;
    const A = Arsenal, defs: any[] = [];
    for (const q of A.NODES) defs.push(G_Me.makeWeapon(q.id).def);
    if (Loadout) for (const q of Loadout.TREES.p.NODES) defs.push(G_Me.makeWeapon(q.id).def); // (and the primary tree's)
    let n = 0; const say = () => this.veilSay(`Loading the arsenal ${n} / ${defs.length}`); say();
    const each = (d: any) => Models.ensure(d, 0).catch(() => false).then(() => { n++; say(); });
    return (this.armModels = Promise.all(defs.map(each)).then(() => { this.armModels = 'ready'; }));
  },
  enterRoute(level: number) {
    // the sidearm web comes up with every picture drawn: the screen goes behind the loading veil FIRST (all the way down, so nothing of the map shows),
    // the arsenal loads there, and the route and the web are built behind it as it wipes off
    if (this.armModels !== 'ready' && !G_Me.sidearmChosen) {
      const veil = this.$('veil'), up = veil.classList.contains('on') && !veil.classList.contains('out');
      if (!up) this.veil(true);
      const at = this.routeWait = (this.routeWait || 0) + 1;
      Promise.all([this.armLoad(), new Promise((r) => setTimeout(r, up ? 0 : this.VEIL_MS + 30))]).then(() => { if (this.routeWait === at) this.enterRoute(level); });
      return;
    }
    // the veil (if it's up) lifts once the route and the web below have drawn a few smooth frames (the game loop: veilN), not while they're being built
    if (this.$('veil').classList.contains('on')) { this.veilN = this.VEIL_SMOOTH; this.veilWait = 0; } else this.veil(false);
    this.toggleInv(false);
    this.closeShop();
    this.hub = false; // (the hangar stays up behind the map: Hangar.leave when the level replaces it)
    this.phase = 'route';
    this.level = level;
    this.unlock();
    this.$('clickToPlay').classList.add('hidden');
    Views.clearLevel();
    if (!this.map && !(MenuShow && MenuShow.live)) this.menuBackdrop();
    this.screen('route');
    this.renderRoute();
    this.sidearmPick();
  },
  // Before the first level of a run: which sidearm you start with, from what you've earned of the tree (js/arsenal.ts). Your own choice (the squad's
  // aren't waited on); the route's yours to vote on once you've made it. A web, the P9 in the middle, to move about on: drag it, scroll to zoom, and a
  // gun you click on comes to the middle. A strand fills as you get on with what it asks.
  sidearmPick() {
    const el = this.$('sidearmPick');
    if (G_Me.sidearmChosen) { el.classList.add('hidden'); return; }
    // First the models of every gun on the trees (models parse on first show: js/glb.ts), behind a loading screen, so the web opens with every
    // picture drawn; anything still missing after that shows a spinner until it comes in ('gunicons')
    if (this.armModels !== 'ready') { el.classList.add('hidden'); this.armLoad().then(() => { if (this.phase === 'route') this.sidearmPick(); }); return; }
    if (!this.run.mode.loadout) this.loTab = 's'; // (a run on the ground: the sidearm alone, taken at once)
    if (!this.armView) this.armView = this.loCentre(this.loTab);
    this.loWeb(el); this.armBind(el);
  },
  // the web's handlers (drag, zoom, clicks), once: every tab of the loadout screen is drawn into the same element
  armBind(el: HTMLElement) {
    if (el.dataset.bound) return;
    el.dataset.bound = 1 as unknown as string;
    let drag: { x: number; y: number; vx: number; vy: number } | null = null, moved = false;
    const go = (x: number, y: number) => { const v = this.armView, w = el.querySelector<HTMLElement>('.web-world'); this.armFrom = w ? w.style.transform : null; v.x = x * v.z; v.y = y * v.z; };
    el.addEventListener('pointerdown', ((e: GmEvt & PointerEvent) => {
      if (e.button !== 0 || !e.isPrimary || !e.target.closest('.web-view') || e.target.closest('.web-home, .lo-attview')) return;
      drag = { x: e.clientX, y: e.clientY, vx: this.armView.x, vy: this.armView.y }; moved = false;
      const w = el.querySelector('.web-world'); if (w) w.classList.remove('glide');
    }) as EventListener);
    window.addEventListener('pointermove', (e) => {
      if (!drag || !e.isPrimary) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (Math.hypot(dx, dy) > 5) moved = true;
      if (moved) { const v = this.armView, R = 1050 * v.z; v.x = U.clamp(drag.vx + dx, -R, R); v.y = U.clamp(drag.vy + dy, -R, R); this.armPlace(); }
    });
    window.addEventListener('pointerup', () => { drag = null; });
    el.addEventListener('wheel', ((e: GmEvt & WheelEvent) => {
      const view = e.target.closest('.web-view');
      if (!view || view.classList.contains('lo-attview')) return; // (the attachment view scrolls as a page does)
      e.preventDefault();
      const v = this.armView, r = view.getBoundingClientRect(), z = U.clamp(v.z * Math.exp(-e.deltaY * 0.0012), 0.4, 1.5), k = z / v.z, cx = e.clientX - r.left - r.width / 2, cy = e.clientY - r.top - r.height / 2; // (about the cursor: what's under it stays there)
      v.x = cx - (cx - v.x) * k; v.y = cy - (cy - v.y) * k; v.z = z;
      const w = el.querySelector('.web-world'); if (w) w.classList.remove('glide');
      this.armPlace();
    }) as EventListener, { passive: false });
    // (the attachment view: hovering a card shows what it'd make of the piece; off it, the piece as it stands)
    let prevAt: string | null = null;
    el.addEventListener('pointerover', ((e: GmEvt) => {
      if (!this.loAtt) return;
      const c = e.target.closest<HTMLElement>('[data-loprev]'), v = c ? c.dataset.loprev! : null;
      if (v === prevAt) return; prevAt = v;
      const box = el.querySelector<HTMLElement>('[data-lostats]'); if (box) box.innerHTML = this.loAttStats(v);
    }) as EventListener);
    el.addEventListener('click', ((e: GmEvt) => {
      const dragged = moved; moved = false;
      if (G_Me.sidearmChosen) return;
      const L = Loadout, sl = this.loTab, look = this.loLook[sl];
      const lt = e.target.closest<HTMLElement>('[data-lotab]'), ln = e.target.closest<HTMLElement>('[data-lonode]'), lb = e.target.closest<HTMLElement>('[data-lobox]'), lp = e.target.closest<HTMLElement>('[data-lopart]');
      // an attachment box (under a slot in the bar): its own view, of what can go in it; a part from it fitted, or the box emptied
      if (lb) { const [bs, bi] = lb.dataset.lobox!.split(':'); if (L.sel(bs)) { this.loTab = bs; this.loAtt = { sl: bs, box: +bi }; this.loRanks = false; this.loThr = null; } Audio.click(); return this.sidearmPick(); }
      if (lp && this.loAtt) { const v = lp.dataset.lopart!, [k, id] = v.split('|'), A = this.loAtt, it = L.sel(A.sl); if (it) L.fit(A.sl, it, A.box, v ? { k, id } : null); this.loAtt = null; Audio.click(); return this.sidearmPick(); }
      const lth = e.target.closest<HTMLElement>('[data-lothr]');
      if (lth) { this.loThr = +lth.dataset.lothr!; this.loAtt = null; this.loRanks = false; Audio.click(); return this.sidearmPick(); }
      const ltp = e.target.closest<HTMLElement>('[data-lothrpick]');
      if (ltp && this.loThr != null) { L.setThr(this.loThr, ltp.dataset.lothrpick || null); this.loThr = null; Audio.click(); return this.sidearmPick(); }
      if (e.target.closest('[data-loranks]')) { this.loRanks = !this.loRanks; this.loAtt = null; this.loThr = null; Audio.click(); return this.sidearmPick(); }
      if (e.target.closest('[data-loback]')) { this.loAtt = null; this.loRanks = false; this.loThr = null; Audio.click(); return this.sidearmPick(); }
      if (lt) { this.loTab = lt.dataset.lotab!; this.loAtt = null; this.loRanks = false; this.loThr = null; this.armView = this.loCentre(this.loTab); Audio.click(); return this.sidearmPick(); }
      if (e.target.closest('[data-lodeploy]')) { Audio.click(); return this.loDeploy(); }
      if (e.target.closest('[data-armhome]')) { go(0, 0); Audio.click(); return this.sidearmPick(); }
      if (ln) {
        if (dragged) return; // (it was a drag that started on it)
        const q = L.by(sl).get(ln.dataset.lonode!)!; this.loLook[sl] = q.id;
        const [x, y] = L.at(sl, q); go(-x, -y); Audio.click(); return this.sidearmPick();
      }
      if (e.target.closest('[data-lotake]')) { L.pick(sl, look); Audio.click(); if (!this.run.mode.loadout) return this.loDeploy(); return this.sidearmPick(); } // (on the ground, taken at once)
      if (e.target.closest('[data-loclear]')) { L.pick(sl, null); Audio.click(); return this.sidearmPick(); }
      const cb = e.target.closest('[data-locol]') as HTMLElement | null;
      if (cb) { const v = cb.dataset.locol; L.setCol(sl, v ? +v : null); Audio.click(); return this.sidearmPick(); }
    }) as EventListener);
  },
  // where a tab's web opens: on what's taken (or the middle), a little above it so its boxes show
  loCentre(sl: string) {
    const L = Loadout, id = this.loLook[sl] || L.sel(sl) || L.TREES[sl].mid, q = L.by(sl).get(id), [x, y] = q ? L.at(sl, q) : [0, 0], z = 0.85;
    return { x: -x * z, y: (-y - 60) * z, z };
  },
  // ---- The loadout screen (a run in space, before the base): a bar across the top, your rank and its XP, the four slots (each a tab with
  // what's in it and its points), the points against the budget and Deploy; under it the slot's tree (loWeb). On the ground, the sidearm's
  // tree alone.
  loBar() {
    if (!this.run.mode.loadout) return '';
    const L = Loadout, r = L.rank(), x = L.xp(), lo = L.rankAt(r), hi = L.rankAt(r + 1), pct = Math.round(((x - lo) / (hi - lo)) * 100);
    const val = (sl: string) => { const id = L.sel(sl); return id ? L.name(sl, id) : 'Issue kit'; };
    // a slot: its tab, and under it the two attachment boxes of what's taken in it (each opens its own view: loAttView)
    const tab = (sl: string, label: string) => {
      const c = L.cost(sl, L.sel(sl)), id = L.sel(sl), bx = id ? L.boxes(sl, id) : [], all = id ? L.atts(sl, id) : [];
      const box = (i: number) => { const b = bx[i], a = b && all.find((t) => t.id === b.id), on = this.loAtt && this.loAtt.sl === sl && this.loAtt.box === i;
        return `<button class="lo-tbox${a ? ' full' : ''}${on ? ' on' : ''}" data-lobox="${sl}:${i}" ${id && all.length ? '' : 'disabled'} title="${a ? U.esc(a.name) : 'An attachment'}">${a ? `<b>${U.esc(a.name)}</b><i>${a.pts}</i>` : `<small>${all.length ? '+ attachment' : '—'}</small>`}</button>`; };
      return `<div class="lo-slot${this.loTab === sl ? ' on' : ''}"><button class="lo-tab${this.loTab === sl ? ' on' : ''}" data-lotab="${sl}"><small>${label}<i>${c} pt${c === 1 ? '' : 's'}</i></small><b>${U.esc(val(sl))}</b></button><div class="lo-tboxes">${box(0)}${box(1)}</div></div>`;
    };
    // the throwables: two boxes, each the full height of the bar, each opening the throwables' view (loThrView) to pick what's in it; a point each
    const thrSlot = () => {
      const box = (i: number) => { const k = L.thr(i), on = this.loThr === i; return `<button class="lo-tab lo-thrbox${k ? ' full' : ''}${on ? ' on' : ''}" data-lothr="${i}" title="${k ? U.esc(L.THROW_NAME[k]) : 'Pick a throwable'}"><small>Throw ${i + 1}<i>${k ? L.THROW_PTS + ' pt' : ''}</i></small><b>${k ? U.esc(L.THROW_SHORT[k]) : '+ Add'}</b></button>`; };
      return `<div class="lo-slot lo-thrs">${box(0)}${box(1)}</div>`;
    };
    const tot = L.total(), over = tot > L.BUDGET;
    return `<div class="lo-bar"><button class="lo-rank${this.loRanks ? ' on' : ''}" data-loranks title="What each rank opens"><b>Rank ${r}</b><span>${U.fmt(x)} / ${U.fmt(hi)} XP</span><i><em style="width:${pct}%"></em></i></button>${tab('s', 'Sidearm')}${tab('h', 'Helmet')}${tab('a', 'Body armour')}${thrSlot()}<div class="lo-pts${over ? ' over' : ''}" title="What you take into a run can't cost more than ${L.BUDGET} points"><b>${tot} / ${L.BUDGET}</b><span>${over ? `${tot - L.BUDGET} over` : 'points'}</span></div><button class="btn primary lo-go" data-lodeploy ${over ? 'disabled' : ''}>Deploy</button></div>`;
  },
  // a slot's tree, drawn as a web: the piece in the middle, paths out from it; under the piece you're looking at (once it's yours), its two
  // attachment boxes; beside it all, what it is, what it takes, what's next
  loWeb(el: HTMLElement) {
    if (this.loRanks && this.run.mode.loadout) return this.loRankView(el);
    if (this.loThr != null && this.run.mode.loadout) return this.loThrView(el);
    if (this.loAtt && Loadout.sel(this.loAtt.sl)) return this.loAttView(el);
    this.loAtt = null;
    const L = Loadout, sl = this.loTab, T = L.TREES[sl], BY = L.by(sl), gun = sl === 'p' || sl === 's';
    const look = this.loLook[sl] = this.loLook[sl] && BY.has(this.loLook[sl]) ? this.loLook[sl] : L.sel(sl) || T.mid;
    const item = (id: string) => { if (gun) return Gear.gunItem(G_Me.makeWeapon(id, L.build(sl, id))); const it = Gear.gearItem(id); for (const b of L.boxes(sl, id)) (it as any)[b.k] = Gear.gearItem(b.id); return it; };
    const pic = (id: string) => { const it = item(id), [cw, ch] = Gear.size(it), url = Icons.of(it, cw, ch, false); return Icons.pending() ? '' : url; };
    const W = 1500, spokes = [...Array(6)].map((_, i) => ((-90 + i * 60) * Math.PI) / 180), spot = (a: number, r: number) => [Math.cos(a) * r, Math.sin(a) * r], far = Math.max(...T.NODES.map((q) => Math.hypot(...L.at(sl, q)))), rings = L.RINGS.slice(1).filter((r) => r <= far + 230);
    const web = rings.map((r) => `<polygon points="${spokes.map((a) => spot(a, r).map((v) => v.toFixed(1)).join()).join(' ')}"/>`).join('') + spokes.map((a) => { const [x, y] = spot(a, rings[rings.length - 1]); return `<line x1="0" y1="0" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}"/>`; }).join('');
    const strands = T.NODES.filter((q) => q.from).map((q) => {
      const [x0, y0] = L.at(sl, BY.get(q.from!)!), [x1, y1] = L.at(sl, q), f = L.open(sl, q.id) ? 1 : L.open(sl, q.from!) && q.stat ? L.left(sl, q) / q.n! : 0;
      return `<line class="strand" x1="${x0}" y1="${y0}" x2="${x1}" y2="${y1}"/>${f > 0 ? `<line class="strand on" x1="${x0}" y1="${y0}" x2="${(x0 + (x1 - x0) * f).toFixed(1)}" y2="${(y0 + (y1 - y0) * f).toFixed(1)}"/>` : ''}`;
    }).join('');
    const nodes = T.NODES.map((q) => {
      const [x, y] = L.at(sl, q), st = L.open(sl, q.id) ? 'got' : !q.from || L.open(sl, q.from) ? 'next' : 'far', tip = st === 'got' ? '' : st === 'far' ? '<small>Locked</small>' : `<small>${U.esc(L.need(sl, q))}</small>`;
      return `<button class="web-node ${st}${look === q.id ? ' look' : ''}${L.sel(sl) === q.id ? ' sel' : ''}" data-lonode="${q.id}"${gun ? '' : ` title="${U.esc(Gear.DEFS[q.id].name + '\n' + Ballistics.coverageText(Gear.DEFS[q.id]))}"`} style="left:${x.toFixed(1)}px;top:${y.toFixed(1)}px">${((src) => src ? `<img src="${src}" alt="" draggable="false">` : '<span class="icon-wait"><span class="spin"></span></span>')(pic(q.id))}<b>${U.esc(L.name(sl, q.id))}</b>${tip}</button>`;
    }).join('');
    const paths = Object.entries(T.PATHS).map(([k, pa]) => { const [x, y] = L.along(sl, k, L.RINGS[1] / 2); return `<span class="web-path" style="left:${x.toFixed(1)}px;top:${y.toFixed(1)}px">${pa.name}</span>`; }).join('');
    const q = BY.get(look)!, got = L.open(sl, look), mine = L.sel(sl) === look, all = got ? L.atts(sl, look) : [];
    // what you're looking at: what it is, what it takes, what's next from it
    let about = '';
    if (gun) { const d = G_Me.makeWeapon(look, L.build(sl, look)).def, cal = CALIBERS[calOf(d)], modes = (d.modes || [d.mode]).map((m: string) => MODE_NAME[m]).join(' / '); about = `<div class="arm-stats"><span>${cal ? cal.name : ''}</span><span>${d.mag} round${d.mag === 1 ? '' : 's'}</span><span>${modes}</span><span>${d.rpm} rpm</span></div><em>${U.esc(WEAPONS[look].desc)}</em>`; }
    else { const d = Gear.DEFS[look], pb = L.sel(sl) === look ? L.boxes(sl, look).find((b) => Gear.DEFS[b.id] && Gear.DEFS[b.id].kind === 'plate') : null; const cur = L.col(sl), sw = mine ? `<h4>Colour</h4><div class="lo-swatches">${L.COLOURS.map(([n, c]) => `<button class="lo-sw${cur === c ? ' on' : ''}${c == null ? ' issue' : ''}" data-locol="${c == null ? '' : c}" title="${n}" style="${c == null ? '' : 'background:#' + c.toString(16).padStart(6, '0')}">${c == null ? 'Issue' : ''}</button>`).join('')}</div>` : '';
      about = `<em>${U.esc(d.desc || '')}</em>${sw}${Ballistics.coverageHTML(d, pb ? Gear.DEFS[pb.id] : null)}`; }
    const ask = got ? '' : !q.from || L.open(sl, q.from) ? `<div class="web-ask"><b>${U.esc(L.need(sl, q))}</b>${q.how ? `<small>${U.esc(q.how)}</small>` : q.rank != null ? '<small>XP comes from the missions you complete: the higher the threat, the more.</small>' : ''}</div>` : `<div class="web-ask far"><b>Locked</b> Earn the ${U.esc(L.name(sl, q.from))} first.</div>`;
    const soon = all.filter((a) => !a.open).sort((x, y) => (y.have / y.n) - (x.have / x.n)).filter((a, i, xs) => xs.findIndex((b) => b.k === a.k) === i).slice(0, 4); // (the nearest to earn, one of a kind)
    const attInfo = got && all.length ? `<h4>Attachments</h4><p class="lo-note">Up to two, in its boxes in the bar above (once it's taken). ${all.filter((a) => a.open).length} of ${all.length} earned with it.</p>${soon.length ? `<ul class="web-next">${soon.map((a) => `<li><b>${U.esc(a.name)}</b> ${a.have}/${a.n} ${U.esc(a.what)}</li>`).join('')}</ul>` : ''}` : '';
    const nextOn = T.NODES.filter((c) => c.from === look && !L.open(sl, c.id)).map((c) => `<li><b>${U.esc(L.name(sl, c.id))}</b> ${U.esc(L.need(sl, c))}${c.how ? `<small>${U.esc(c.how)}</small>` : ''}</li>`).join('');
    const roster = this.roster || {}, others = Object.keys(roster).filter((pid) => pid !== Net.myId), waiting = others.filter((pid) => !(this.run.arms || {})[pid]).length, c = L.cost(sl, look);
    const was = el.querySelector('.web-world');
    el.innerHTML = `<div class="web-full">${this.loBar()}<div class="web-view"><div class="web-world"><svg viewBox="${-W} ${-W} ${W * 2} ${W * 2}" style="left:${-W}px;top:${-W}px;width:${W * 2}px;height:${W * 2}px" aria-hidden="true"><g class="web-lines">${web}</g>${strands}</svg>${paths}${nodes}</div>
        <div class="web-head"><h2>Your ${T.title.toLowerCase()}</h2><p>${Pad.text('Drag to move · scroll to zoom · click to look')}</p></div><button class="btn web-home" data-armhome>Back to the middle</button></div>
      <aside class="web-side"><img src="${pic(look)}" alt=""><h3>${U.esc(L.name(sl, look))}</h3>${this.run.mode.loadout ? `<div class="lo-cost">${c} point${c === 1 ? '' : 's'}</div>` : ''}${about}${ask}${attInfo}${nextOn ? `<h4>From here</h4><ul class="web-next">${nextOn}</ul>` : ''}
        <div class="web-foot"><p>Earned for good: kept between runs, whatever squad you're in.${sl === 'h' || sl === 'a' ? ' With nothing taken you wear the issue kit: a worn bump helmet and concealable vest.' : ''}</p>${others.length ? `<p class="arm-note">${waiting ? `${waiting} of the squad still choosing.` : 'The squad have all chosen.'}</p>` : ''}
        <button class="btn primary arm-ok" data-lotake ${got && (!mine || !this.run.mode.loadout) ? '' : 'disabled'}>${!got ? 'Not yet yours' : !this.run.mode.loadout ? `Take the ${U.esc(L.name(sl, look))}` : mine ? 'In your loadout' : 'Take it'}</button>${this.run.mode.loadout && sl !== 's' && L.sel(sl) ? `<button class="btn lo-clear" data-loclear>${sl === 'p' ? 'Go without a primary' : 'Use the issue kit'}</button>` : ''}</div></aside></div>`;
    el.classList.remove('hidden');
    const place = () => { const v = this.armView, w = el.querySelector<HTMLElement>('.web-world'); if (w) w.style.transform = `translate(${v.x.toFixed(1)}px, ${v.y.toFixed(1)}px) scale(${v.z.toFixed(3)})`; };
    this.armPlace = place;
    // (where it was, then across to where it's going: the map's built afresh each time)
    if (this.armFrom) { const w = el.querySelector<HTMLElement>('.web-world')!; w.style.transform = this.armFrom; this.armFrom = null; requestAnimationFrame(() => { w.classList.add('glide'); place(); }); } else place();
    if (was) was.remove();
  },
  // The ranks, as a timeline (in the tree's place, the bar over it): a column for each rank, what it opens on the trees (a lock over
  // what isn't yours yet: the rank not reached, or the piece before it not yet earned), and a line where you are, between your rank
  // and the next as far as your XP has got
  loRankView(el: HTMLElement) {
    const L = Loadout, r = L.rank(), x = L.xp(), f = (x - L.rankAt(r)) / (L.rankAt(r + 1) - L.rankAt(r)), TITLE: Record<string, string> = { h: 'Helmet', a: 'Body armour' };
    const at: Record<number, { sl: string; id: string }[]> = {};
    for (const sl of ['h', 'a']) for (const q of L.TREES[sl].NODES) if (q.rank != null) (at[q.rank] = at[q.rank] || []).push({ sl, id: q.id });
    const top = Math.max(r + 1, ...Object.keys(at).map(Number)), W = 190;
    const pic = (sl: string, id: string) => { const it = sl === 'p' ? Gear.gunItem(G_Me.makeWeapon(id)) : Gear.gearItem(id), [cw, ch] = Gear.size(it), url = Icons.of(it, cw, ch, false); return Icons.pending() ? '' : url; };
    const LOCK = '<svg class="lo-lock" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10V7a5 5 0 0 1 10 0v3" fill="none" stroke="currentColor" stroke-width="2.2"/><rect x="4.5" y="10" width="15" height="11" rx="2" fill="currentColor"/></svg>';
    const cols = [...Array(top + 1).keys()].map((k) => `<div class="lo-rcol${k <= r ? ' got' : ''}" style="left:${k * W}px;width:${W}px"><div class="lo-rhead"><b>Rank ${k}</b><small>${U.fmt(L.rankAt(k))} XP</small></div>${(at[k] || []).map(({ sl, id }) => {
      const mine = L.open(sl, id), src = pic(sl, id), q = L.by(sl).get(id)!, why = mine ? '' : k > r ? `Rank ${k}` : `Earn the ${L.name(sl, q.from!)} first`;
      return `<div class="lo-ritem${mine ? '' : ' locked'}" title="${U.esc(why)}">${src ? `<img src="${src}" alt="" draggable="false">` : '<span class="icon-wait"><span class="spin"></span></span>'}${mine ? '' : LOCK}<b>${U.esc(L.name(sl, id))}</b><small>${TITLE[sl]}${mine ? '' : ' · ' + U.esc(why)}</small></div>`;
    }).join('') || '<p class="lo-rnone">Nothing new</p>'}</div>`).join('');
    const now = (r + Math.min(1, Math.max(0, f))) * W + W / 2;
    el.innerHTML = `<div class="web-full">${this.loBar()}<div class="web-view lo-attview"><div class="lo-attscroll"><div class="lo-atthead"><h2>Ranks <span>— what each opens</span></h2><p>XP comes from the missions you complete: 150 for each, and 100 more for each step of its threat. Some pieces are earned by challenges instead: those are on the trees.</p></div>
        <div class="lo-tscroll"><div class="lo-timeline" style="width:${(top + 1) * W}px"><div class="lo-rtrack"></div>${cols}<div class="lo-rnow" style="left:${now.toFixed(0)}px"><span>You · ${U.fmt(x)} XP</span></div></div></div></div><button class="btn web-home" data-loback>Back to the tree</button></div>
      <aside class="web-side"><h3>Rank ${r}</h3><div class="lo-cost">${U.fmt(x)} XP</div><p class="lo-note">${U.fmt(L.rankAt(r + 1) - x)} XP to rank ${r + 1}: a threat-${Math.max(1, Math.ceil((L.rankAt(r + 1) - x - 150) / 100))} mission would do it.</p>
        <h4>Next up</h4><ul class="web-next">${(at[r + 1] || []).map(({ sl, id }) => `<li><b>${U.esc(L.name(sl, id))}</b> ${TITLE[sl]}</li>`).join('') || '<li>Nothing new at the next rank</li>'}</ul></aside></div>`;
    el.classList.remove('hidden');
    const sc = el.querySelector<HTMLElement>('.lo-tscroll'); if (sc) sc.scrollLeft = Math.max(0, now - sc.clientWidth / 2); // (where you are, in view)
  },
  // the kinds of attachment, by name (a gun's by its part's kind; the gear's by the mount)
  loKinds() {
    const KIND: Record<string, string> = { optic: 'Sight', muzzle: 'Muzzle', barrel: 'Barrel', handguard: 'Handguard', tac: 'Tactical', fg: 'Foregrip', grip: 'Grip', stock: 'Stock', charging: 'Charging handle', loader: 'Loader', railmount: 'Rail mount', slide: 'Slide', face: 'Face piece', plate: 'Plate', shoulder: 'Shoulders', groin: 'Groin' };
    return (sl: string, k: string) => KIND[sl === 'p' || sl === 's' ? Gunsmith.kindOf(k) : k] || k;
  },
  // An attachment box being filled, as a view of its own (in the tree's place, the bar over it): every part that can go in it, by kind, a
  // card each (its picture, its points; one not yet earned dimmed, with how far along it is); beside it, the piece as it'll be
  // A throwable box's own view: each throwable as a card (what it is, what it does, a point), the one in the box marked, and the box emptied
  loThrView(el: HTMLElement) {
    const L = Loadout, i = this.loThr!, cur = L.thr(i), other = L.thr(1 - i), E = U.esc;
    const icon = (k: string) => { const it = L.throwItem(k), [cw, ch] = Gear.size(it); return Icons.of(it, cw, ch, false); };
    const cards = L.THROWS.map((k) => { const inThis = cur === k, src = icon(k);
      return `<button class="lo-card lo-thrcard${inThis ? ' in' : ''}${other === k ? ' other' : ''}" ${inThis ? 'aria-disabled="true"' : `data-lothrpick="${k}"`}>${src ? `<img src="${src}" alt="" draggable="false">` : ''}<b>${E(L.THROW_NAME[k])}</b><i>${L.THROW_PTS} pt${inThis ? ' · in this box' : other === k ? ' · in the other box' : ''}</i><small>${E(L.THROW_DESC[k])}</small></button>`; }).join('');
    el.innerHTML = `<div class="web-full">${this.loBar()}<div class="web-view lo-attview"><div class="lo-attscroll"><div class="lo-atthead"><h2>Throwables <span>— box ${i + 1} of 2</span></h2><p>${cur ? 'Pick another to take in its place, or empty the box.' : 'Pick what you take in this box.'} A point each; on a key (3 to 5) as you deploy.</p></div>${cur ? '<button class="btn lo-empty" data-lothrpick="">Empty this box</button>' : ''}<section><div class="lo-cards">${cards}</div></section></div><button class="btn web-home" data-loback>Back</button></div>
      <aside class="web-side">${cur ? `<img src="${icon(cur)}" alt=""><h3>${E(L.THROW_NAME[cur])}</h3><p class="lo-note">${E(L.THROW_DESC[cur])}</p>` : '<h3>Empty</h3><p class="lo-note">Nothing in this box.</p>'}<h4>Your throwables</h4><ul class="web-next">${[0, 1].map((j) => { const k = L.thr(j); return `<li><b>${j + 1}.</b> ${k ? `${E(L.THROW_NAME[k])} <span>${L.THROW_PTS} pt</span>` : '<span>empty</span>'}</li>`; }).join('')}</ul></aside></div>`;
    el.classList.remove('hidden');
  },
  loAttView(el: HTMLElement) {
    const L = Loadout, A = this.loAtt!, sl = A.sl, id = L.sel(sl)!, gun = sl === 'p' || sl === 's', all = L.atts(sl, id), bx = L.boxes(sl, id), cur = bx[A.box], KIND = this.loKinds();
    const icon = (pid: string) => { const it = gun ? Gear.partItem(pid) : Gear.gearItem(pid), [cw, ch] = Gear.size(it), url = Icons.of(it, cw, ch, false); return Icons.pending() ? '' : url; };
    const whole = () => { const it = gun ? Gear.gunItem(G_Me.makeWeapon(id, L.build(sl, id))) : Gear.gearItem(id); if (!gun) for (const b of bx) (it as any)[b.k] = Gear.gearItem(b.id); const [cw, ch] = Gear.size(it); return Icons.of(it, cw, ch, false); };
    const ks = [...new Set(all.map((a) => a.k))].sort((x, y) => all.filter((a) => a.k === y && a.open).length - all.filter((a) => a.k === x && a.open).length); // (the kinds with something earned first)
    const groups = ks.map((k) => `<section><h4>${U.esc(KIND(sl, k))}</h4><div class="lo-cards">${all.filter((a) => a.k === k).sort((x, y) => +y.open - +x.open).map((a) => {
      const inThis = cur && cur.id === a.id, other = !inThis && bx.some((b) => b.id === a.id), src = icon(a.id);
      return `<button class="lo-card${a.open ? '' : ' locked'}${inThis ? ' in' : ''}${other ? ' other' : ''}" data-loprev="${a.k}|${a.id}" ${a.open && !inThis ? `data-lopart="${a.k}|${a.id}"` : 'aria-disabled="true"'}>${src ? `<img src="${src}" alt="" draggable="false">` : '<span class="icon-wait"><span class="spin"></span></span>'}<b>${U.esc(a.name)}</b>${a.open ? `<i>${a.pts} pt${a.pts === 1 ? '' : 's'}${inThis ? ' · in this box' : other ? ' · in the other box' : ''}</i>` : `<small>${a.have}/${a.n} ${U.esc(a.what)}</small>`}</button>`;
    }).join('')}</div></section>`).join('');
    const one = bx.length && !cur ? bx.find((b) => b) : null, oneK = one ? KIND(sl, one.k) : '';
    el.innerHTML = `<div class="web-full">${this.loBar()}<div class="web-view lo-attview"><div class="lo-attscroll"><div class="lo-atthead"><h2>${U.esc(L.name(sl, id))} <span>— attachment ${A.box + 1} of 2</span></h2><p>${cur ? 'Pick another to put in its place, or empty the box.' : 'Pick what goes in this box.'} One of each kind: a second ${oneK ? oneK.toLowerCase() : 'sight'} takes the first one's place.</p></div>${cur ? '<button class="btn lo-empty" data-lopart="" data-loprev="">Empty this box</button>' : ''}${groups}</div><button class="btn web-home" data-loback>Back to the tree</button></div>
      <aside class="web-side"><img src="${whole()}" alt=""><h3>${U.esc(L.name(sl, id))}</h3><div class="lo-cost">${L.cost(sl, id)} point${L.cost(sl, id) === 1 ? '' : 's'} as it stands</div><div class="lo-stats" data-lostats>${this.loAttStats(null)}</div>
        <h4>In its boxes</h4><ul class="web-next">${[0, 1].map((i) => { const b = bx[i], a = b && all.find((t) => t.id === b.id); return `<li><b>${i + 1}.</b> ${a ? `${U.esc(a.name)} <span>${a.pts} pt</span>` : '<span>empty</span>'}</li>`; }).join('')}</ul>
        <p class="lo-note">${all.filter((a) => a.open).length} of ${all.length} earned with it. The rest come with what's asked of each, done with it.</p></aside></div>`;
    el.classList.remove('hidden');
  },
  // The attachment view's stats: the piece as it stands, its boxes as they are; with prev (the 'k|id' of a card hovered, '' for
  // emptying the box), what that would make of it: a gun's whole stat card with the changes marked (js/gunsmith.ts statsHtml), the
  // gear's mobility, durability and what it covers, how well (js/ballistics.ts coverage), what's new to it and what it'd lose
  loAttStats(prev: string | null) {
    const L = Loadout, A = this.loAtt; if (!A) return '';
    const sl = A.sl, id = L.sel(sl); if (!id) return '';
    const gun = sl === 'p' || sl === 's', bx = L.boxes(sl, id), all = L.atts(sl, id), E = U.esc;
    const att = prev ? { k: prev.split('|')[0], id: prev.split('|')[1] } : null, nb = prev == null ? bx : L.boxesWith(sl, id, A.box, att);
    const a = att ? all.find((t) => t.id === att.id) : null, c0 = L.cost(sl, id), c1 = L.cost(sl, id, nb);
    const head = prev == null ? '' : `<div class="gs-change"><div class="gs-ch-h">${a ? `Fitting the ${E(a.name)}${a.open ? '' : ' <small>(not yet earned)</small>'}` : 'Emptying the box'}</div><div class="gs-pe">${c1 !== c0 ? `<span class="${c1 < c0 ? 'g' : 'b'}">Points ${c0} → ${c1}</span>` : ''}`;
    if (gun) {
      const def = (b: { k: string; id: string }[]) => G_Me.makeWeapon(id, L.build(sl, id, b)).def, d0 = def(bx);
      if (prev == null) return `<div class="gs-stats">${GunsmithUI.statsHtml(d0)}</div>`;
      const d1 = def(nb);
      return `${head}${GunsmithUI.deltaHtml(d0, d1)}</div></div><div class="gs-stats">${GunsmithUI.statsHtml(d0, d1)}</div>`;
    }
    type Row = { where: string; best: string | null; more45: string[]; frag: number };
    const D = Gear.DEFS, pieces = (b: { k: string; id: string }[]) => [D[id], ...b.map((x) => D[x.id]).filter(Boolean)];
    const mob = (b: { k: string; id: string }[]) => pieces(b).reduce((m, d) => m * (d.speed || 1), 1) * 100;
    const rows = (b: { k: string; id: string }[]): Row[] => { const pl = b.find((x) => D[x.id] && D[x.id].kind === 'plate'); return [...Ballistics.coverage(D[id], pl ? D[pl.id] : null), ...b.filter((x) => D[x.id] && D[x.id].kind !== 'plate').flatMap((x) => Ballistics.coverage(D[x.id]))]; };
    const key = (r: Row) => r.where + '|' + r.best + '|' + r.more45.join() + '|' + r.frag;
    const r0 = rows(bx), r1 = rows(nb), k0 = new Set(r0.map(key)), k1 = new Set(r1.map(key));
    const stat = (name: string, v0: number, v1: number, fmt: (v: number) => string, better: number) => { const ch = fmt(v0) !== fmt(v1), good = !ch ? '' : (v1 > v0) === (better > 0) ? 'up' : 'down'; return `<div class="gs-stat ${good}"><span>${name}</span><div></div><b>${fmt(v1)}${ch ? ` <em>${v1 > v0 ? '▲' : '▼'} ${fmt(Math.abs(v1 - v0))}</em>` : ''}</b></div>`; };
    const m0 = mob(bx), m1 = mob(nb), pct = (v: number) => v.toFixed(1) + '%';
    const tr = (r: Row, cls: string) => `<tr class="${cls}"><td>${E(r.where)}</td><td>${E(r.best || 'nothing')}</td><td>${E(r.more45.join(', ') || '—')}</td><td class="${r.frag >= 1200 ? 'ok' : r.frag >= 700 ? 'mid' : 'no'}">${r.frag >= 300 ? 'to ' + r.frag + ' m/s' : 'no'}</td></tr>`;
    const table = !r0.length && !r1.length ? '<p class="lo-note">It stops nothing by itself: a plate goes in it.</p>' : `<table class="cov"><thead><tr><th>Covers</th><th>Bullets head-on</th><th>Also at 45°</th><th>Fragments</th></tr></thead><tbody>${r1.map((r) => tr(r, prev != null && !k0.has(key(r)) ? 'add' : '')).join('')}${prev != null ? r0.filter((r) => !k1.has(key(r))).map((r) => tr(r, 'gone')).join('') : ''}</tbody></table>`;
    const pe = prev == null ? '' : `${head}${pct(m1) !== pct(m0) ? `<span class="${m1 > m0 ? 'g' : 'b'}">Mobility ${pct(m0)} → ${pct(m1)}</span>` : ''}${r1.filter((r) => !k0.has(key(r))).map((r) => `<span class="g">${E(r.where)}: ${E(r.best || 'fragments only')}</span>`).join('')}${r0.filter((r) => !k1.has(key(r))).map((r) => `<span class="b">Loses: ${E(r.where)}</span>`).join('')}</div></div>`;
    return `${pe}<div class="gs-stats">${stat('Mobility', m0, m1, pct, 1)}${stat('Durability', D[id].dur || 0, D[id].dur || 0, (v) => String(v), 1)}</div>${table}`;
  },
  // Deploy: the sidearm (told the squad: the host waits on everyone's), and the rest put on you (on the ground, the sidearm alone)
  loDeploy() {
    const L = Loadout, ON = this.run.mode.loadout;
    if (ON && L.total() > L.BUDGET) { Audio.deny(); return; }
    L.apply(G_Me, !ON);
    const id = L.sel('s') || 'p9';
    Net.toHost({ t: 'arm', id }); // (so the squad sees it)
    HUD.toast(ON ? 'LOADOUT' : '', ON ? (['p', 's', 'h', 'a'].map((s) => L.sel(s) && L.name(s, L.sel(s)!)).concat([0, 1].map((i) => L.thr(i) && L.THROW_NAME[L.thr(i)!])).filter(Boolean) as string[]).map((n) => U.esc(n)).join(' · ') : `Sidearm: ${U.esc(WEAPONS[id].name)}`, 2.4);
    this.loAtt = null; this.sidearmPick(); this.renderRoute();
  },
  // the route's state as the map draws it (js/route.ts svg, tip)

  routeTipSt() {
    const st = this.run.routeSt!, rm = this.run.routeMap!;
    return { path: st.path, opts: Route.options(rm, st.path[st.path.length - 1]), votes: st.votes, mine: st.votes[Net.myId!] };
  },
  renderRoute() {
    if (this.armsOnly()) { // (the game in space: the picker alone, before the base)
      const ids = Object.keys(this.roster || {}), arms = this.run.arms || {}, roster = this.roster || {}, got = ids.filter((id) => arms[id]).length;
      this.$('routeMap').innerHTML = '';
      this.$('routeTitle').innerHTML = 'A new run <span>— your sidearm</span>';
      this.$('routeMsg').innerHTML = !G_Me.sidearmChosen ? 'Choose the sidearm you start with.' : got < ids.length ? `Waiting for the squad to choose (${got}/${ids.length})…` : 'To the base...';
      if (ids.length > 1) this.$('routeMsg').innerHTML += `<div class="arm-squad">Sidearms (each your own): ${ids.map((id) => `<i style="color:${U.hex(roster[id].color)}">${U.esc(roster[id].name)}</i> ${arms[id] ? U.esc(WEAPONS[arms[id]].name) : '<small>choosing…</small>'}`).join(' · ')}</div>`;
      return;
    }
    const rm = this.run.routeMap, st = this.run.routeSt;
    if (!rm || !st) return;
    const opts = Route.options(rm, st.path[st.path.length - 1]), colors: Record<string, number> = {};
    for (const [id, p] of Object.entries(this.roster || {})) colors[id] = p.color;
    const mine = st.votes[Net.myId!];
    const box = this.$('routeMap'), first = !box.firstChild;
    box.innerHTML = Route.svg(rm, { path: st.path, opts, votes: st.votes, colors, mine });
    const tip = document.getElementById('routeTip'); if (tip) tip.classList.add('hidden'); // (the map redrawn: its card goes until the pointer moves)
    // the map is wider than the screen: bring where you are (and what's next) into view, and let the wheel scroll it
    const at = box.querySelector('.rn.here') || box.querySelector('.rn.opt');
    if (at && (first || !box.dataset.col || +box.dataset.col !== st.path.length)) {
      box.dataset.col = st.path.length as unknown as string;
      const r = at.getBoundingClientRect(), b = box.getBoundingClientRect();
      box.scrollLeft += r.left + r.width / 2 - (b.left + b.width * 0.35);
    }
    if (!box.dataset.wheel) { box.dataset.wheel = 1 as unknown as string; box.addEventListener('wheel', (e: WheelEvent) => { if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) { box.scrollLeft += e.deltaY; e.preventDefault(); } }, { passive: false }); }
    const boss = opts.length === 1 && rm.nodes.get(opts[0])!.boss;
    this.$('routeTitle').innerHTML = `Act ${rm.act} <span>— level ${this.level}${boss ? ' <b class="red">(BOSS)</b>' : ''}</span>`;
    const ids = Object.keys(this.roster || {}), voted = ids.filter((id) => st.votes[id] != null).length;
    this.$('routeMsg').innerHTML = mine == null ? Pad.text(boss ? 'The Kingpin is waiting. Click the node to go in.' : !st.path.length ? `The way in: ${U.esc(THEMES[rm.nodes.get(opts[0])!.th].name)}. Click it to deploy; the routes split after it.` : 'Pick where to deploy next: click one of the lit nodes. Each path decides the environments ahead.')
      : ids.length > 1 ? `Voted. Waiting for the squad (${voted}/${ids.length}); most votes wins, ties are a coin toss.` : 'Deploying...';
    if (opts.some((o) => rm.nodes.get(o)!.stronghold)) this.$('routeMsg').innerHTML += `<div class="arm-squad"><b class="red">! Stronghold</b> (red badge): no civilians, about half as many suspects again, +¢${Route.strongholdPay(this.level)} for clearing it.</div>`;
    if (opts.some((o) => rm.nodes.get(o)!.night)) this.$('routeMsg').innerHTML += `<div class="arm-squad"><b>☾ Night</b> (moon badge): the lights are out bar the emergency lights. Suspects can hardly see you in the dark, unless you show a light; you'll want yours.</div>`;
    const arms = this.run.arms || {}, roster = this.roster || {};
    if (this.level === 1 && ids.length > 1 && G_Me.sidearmChosen) this.$('routeMsg').innerHTML += `<div class="arm-squad">Sidearms (each your own): ${ids.map((id) => `<i style="color:${U.hex(roster[id].color)}">${U.esc(roster[id].name)}</i> ${arms[id] ? U.esc(WEAPONS[arms[id]].name) : '<small>choosing…</small>'}`).join(' · ')}</div>`;
  },
  // the route screen is only the sidearm picker: a run in space starting (js/spaceserver.ts startRun sends no route)
  armsOnly(): boolean { return this.phase === 'route' && this.run.mode.armsFirst && !this.run.routeSt; },
  pickRoute(n: number) {
    if (!G_Me.sidearmChosen) return; // (pick your sidearm first)
    if (this.phase !== 'route' || !this.run.routeMap || !Route.options(this.run.routeMap, this.run.routeSt!.path[this.run.routeSt!.path.length - 1]).includes(n)) return;
    Audio.click();
    Net.toHost({ t: 'pick', n });
  },
  // sp: a mission's level (js/spaceserver.ts levelMsg): what it's generated for, the mission, the ship. Then there's no helicopter:
  // you're aboard the squad's ship as she comes out of the jump (js/space.ts).
  // what's been done to the place already (joined it under way, or a ship come back to): its doors, holes, fallen doors, the guns on its floors
  levelWas(m: any) {
    if (m.doors) m.doors.forEach((o: number, i: number) => { const d = this.map!.doors[i]; if (d && d.open !== !!o) { d.open = !!o; World.door(this.map!.world, this.map!, d); } });
    if (m.holes) for (const h of m.holes) Damage.apply(this.map as unknown as GmDmgMap, h); // (what's been shot out of the place)
    if (m.fallen) for (const [i, ang, dir, seed] of m.fallen) Damage.fall(this.map as unknown as GmDmgMap, this.map!.doors[i] as any, ang, dir, seed, true);
    if (m.evidence) m.evidence.forEach(([i, wpn, x, z, sec, y]: [number, string, number, number, number, number]) => { Views.addEvidence(i, wpn, x, z, y); if (sec) Views.secureEvidence(i); });
  },
  // (and its glass: broken, or cracked)
  glassWas(m: any) {
    for (const id of m.glass || []) Views.breakGlass(id);
    for (const [id, p] of m.cracked || []) Views.crackGlass(id, new THREE.Vector3(...p));
  },
  enterLevel(level: number, seed: number, th?: number, night = false, wc?: string | null, sp?: any) {
    const pre = sp && Space.S.on ? Space.takeMap(seed, level, th as number, night, sp.gen) : null; // (made ahead: one of the zone's ships, or where a jump's going)
    const jump = Space.jumping(), seamless = !!pre || jump || !!(sp && sp.zone && sp.zone.near && Space.S.on && Space.S.kind === 'board'); // (come up with another of the zone's ships, or jumped here aboard: no wipe, js/space.ts)
    if (!seamless) this.veil(true, true); // (already black, unless you've just joined)
    Space.leave(); if (!sp) Space.S.keep = null;
    this.leaveHub();
    this.phase = 'level';
    this.level = level;
    this.extract = { active: false, votes: 0, need: 0, civDead: 0, voted: false };
    this.enemiesLeft = 0;
    this.map = pre || Level.generate(seed, level, th, night, sp ? sp.gen : null); // (laid out already, if she's been in sight or the jump's made her on the way: js/space.ts)
    if (Prep) (this.map as any).lgPre = Prep.take(seed, level, th, night, sp ? sp.gen : null); // (its light worked out ahead, if it was seen coming: js/prep.ts)
    Career.levelStart(level, th, night, this.stronghold()); // (your run's log: js/career.ts)
    ServerHost.born(this.map); // (as it was built: the host's simulation built it too, ServerLink.digest)
    Prof.reset(); // (the worst frames and totals: this level's)
    if (Highlights) { Highlights.drop(); Highlights.reset(); } // (last level's replays go; this one's start recording)
    Views.warmed = seamless; Views.slowFill = seamless; // compile the new level's shaders once it's populated (R.warmup). (Come up with from outside: nothing stops for it. What she's made of was built and compiled on the way in, js/space.ts zonePrep; her people are made a few at a time)
    this.cabGrids = [];
    Loot.clear();
    G_R.setLevel(this.map);
    Views.clearLevel();
    const teamDefs = [...Views.players.values()].map((p) => p.st && p.st.w && Gunsmith.fromCode(p.st.w)).filter(Boolean);
    // the guns the level will show, fetched now: the squad's kits, the level's enemy weapon pool (every pack of each platform), the weapon case's gun and the loot (as it lands)
    const caseGun = typeof wc === 'string' ? Gunsmith.fromCode(wc) : null; // (the host says what's in the case: 'wc')
    GunModels.preload([...Object.values(G_Me.weapons).map((w) => w.def), ...teamDefs, ...(caseGun ? [caseGun] : [])], this.enemyGuns(level), false); // (the models are all in memory: this only schedules their parsing)
    Handling.prewarm([...Object.values(G_Me.weapons).map((w) => w.def), ...this.enemyGuns(level).map((id) => WEAPONS[id])]); // (the guns' handling sounds: js/handling.ts)
    // the guns' reports (js/gunsounds.ts): yours, the weapon case's, your teammates', the suspects' and every other load of them, rendered a few at a time behind the veil (it waits for the first two kinds: Views.applySnap)
    GunSounds.levelStart({ weapons: Object.values(G_Me.weapons), pack: Gear.packGuns(G_Me).map(([it]) => it.w as GWeapon), team: teamDefs, caseGun: typeof wc === 'string' ? wc : null, enemies: this.enemyGuns(level), loading: !seamless });
    GunAudio.prewarm([], this.map); // (the level's rooms, measured: js/acoustics.ts)
    // everyone in a seat of their own in the helicopter, on the pad (the same on every machine: by the sorted roster)
    const i = Math.max(0, Object.keys(this.roster).sort().indexOf(Net.myId!));
    if (sp) { G_Me.spawn(this.map.spawn.x, this.map.spawn.z); Space.enterLevel(this.map, sp); }
    else { Landing.enter(this.map); G_Me.spawn(this.map.spawn.x, this.map.spawn.z); Landing.board(G_Me, Math.min(i, Hangar.HELI.seats - 1)); }
    this.screen(null);
    HUD.show(true);
    const swap = !jump && !!(sp && sp.zone && sp.zone.near && Space.S.kind === 'board'); // (come up with another of the zone's ships: the level changing under you)
    if (sp) { if (!swap) HUD.toast(U.esc(sp.ms.name), U.esc(sp.ms.where) + ' · ' + SpaceData.OBJ[sp.ms.obj as SpObj].name, 4.5); } // (not news then)
    else HUD.toast(`LEVEL ${level}`, this.map.theme.name + (Route.isBoss(level) ? ' — <b class="red">THE WARDEN AWAITS</b>' : ''), 3.5);
    if (!sp && Route.isBoss(level)) Audio.alarm();
    if (!this.locked && !seamless) this.$('clickToPlay').classList.remove('hidden');
    if (!seamless) this.veilSay('Placing everyone');
  },
  // Between levels: the hangar (js/hangar.ts). To the game it's a level with nothing in it but the shop, so you walk
  // about it, the squad is there, and rays, steps and sound are all the ordinary ones; the host just doesn't send
  // enemies. this.hub marks it (the phase is still 'level' here).
  enterShop(level: number, seed: number, report: GmReport | null, stock: any, spc?: any) { // (spc: the game in space, js/spaceserver.ts shopMsg: the board, the fleet, where the ship is)
    const jump = this.run.mode.jumping(); // (home by the jump, aboard: the pod and the tunnel, no veil)
    if (!jump) this.veil(true, true);
    Space.leave();
    this.toggleInv(false);
    this.closeShop();
    this.hub = true; this.shopOpen = false;
    this.phase = 'level';
    if (G_Me.navRearm) G_Me.navRearm();
    ShopUI.report = report || null;
    let paid = 0;
    this.lastBonus = 0;
    if (G_Me.pos && this.run.mode.extractBonus) { // (in space a mission's fee is what's paid, when it's done: js/space.ts mdone)
      const clean = report && report.civKilled === 0 && report.unauth === 0; // (only on the ground: run.mode.extractBonus)
      const bonus = Math.round((250 + 75 * level + (clean ? 200 : 0) + (report && report.allRescued ? 150 + 50 * level : 0) + (report && report.stronghold ? Route.strongholdPay(level) : 0)));
      G_Me.credits += bonus;
      this.lastBonus = bonus; paid = bonus;
    }
    if (report) Career.levelEnd(report, paid); // (extracted: the level's report, into your run's log)
    this.level = level;
    this.extract = { active: false, votes: 0, need: 0, civDead: 0, voted: false };
    this.enemiesLeft = 0; this.civsLeft = 0; this.bodiesLeft = 0; this.weaponsLeft = 0; this.unitsCleared = 0;
    // the level just played stays, out of sight, for the highlights on the hangar's TVs (js/highlights.ts)
    if (Highlights && this.map && !this.map.hub) Highlights.take(this.map, G_R.detachLevel());
    this.map = Level.generateHub(seed, level);
    Views.warmed = jump; // (compiled under the veil too, and what lifts it; in a jump, as it's drawn)
    Loot.clear();
    G_R.setLevel(this.map);
    Views.clearLevel();
    G_Me.dead = false; G_Me.down = false;
    ShopUI.open(level, seed, stock); // (his stock this visit: the whole squad's, shared)
    Hangar.enter(this.map);
    // each officer a spot of their own on the pad, in front of the opening
    const i = Math.max(0, Object.keys(this.roster).sort().indexOf(Net.myId!)), sp = Hangar.spawnAt(i);
    G_Me.spawn(sp.x, sp.z);
    G_Me.yaw = 0; // (facing the hall)
    this.run.mode.enterHub(this.map, spc); // (the squad's ship on the pad, or out by an anchor with you aboard; the rock round the base)
    this.screen(null);
    HUD.show(true);
    this.run.mode.hubToast(level, spc);
    ShopUI.wishNotice(); // (starred parts in this visit's stock)
    if (this.lastBonus) HUD.chat(null, 0, `Mission bonus: +¢${this.lastBonus}`);
    if (!this.locked) this.$('clickToPlay').classList.remove('hidden');
    this.veilSay('Placing everyone');
    this.run.mode.debrief(); // (the mission just flown, if there was one: js/space.ts)
  },
  // out of the hangar for good (a level, the lobby, the menu)
  leaveHub() {
    this.closeShop();
    this.hub = false;
    Hangar.leave();
  },
  enterGameover(m: any) {
    this.veil(false);
    this.toggleInv(false);
    this.closeShop();
    this.hub = false;
    this.phase = 'gameover';
    this.unlock();
    this.$('clickToPlay').classList.add('hidden');
    this.screen('gameover');
    this.$('goSub').textContent = `Your squad fell on level ${m.level}.`;
    Career.runEnd('wiped');
    let html = '<table><tr><th>Operator</th><th>Incapacitated</th><th>Headshots</th><th>Damage</th><th>Downs</th><th>Revives</th></tr>';
    for (const [, s] of Object.entries(m.stats || {})) {
      const sx = s.sx || [0, 0, 0, 0, 0];
      html += `<tr><td style="color:${U.hex(s.color)}">${Callsigns.html(s.animal)}${U.esc(s.name)}</td><td>${sx[0]}</td><td>${sx[2]}</td><td>${U.fmt(sx[1])}</td><td>${sx[3]}</td><td>${sx[4]}</td></tr>`;
    }
    this.$('goStats').innerHTML = html + '</table>';
    this.$('btnNewRun').classList.toggle('hidden', !Net.isHost);
    this.$('goMsg').textContent = Net.isHost ? '' : 'Waiting for the host to start a new run...';
  },

  // ------------------------------------------------------------- loop
  loop() {
    requestAnimationFrame(() => this.loop());
    const now = performance.now();
    const raw = now - this.last, dt = Math.min(raw / 1000, 0.05);
    this.last = now;
    Pad.update(dt); // (before anything reads the controls this frame)
    Touch.update(dt);
    Ambience.update(dt, this.phase === 'level' ? this.map : null, G_R.camera); // the place's own sound (js/ambience.ts), for where you are in it
    if (this.phase === 'level') {
      if (Net.isHost && !this.hub) Views.boresOut(); // (the suspects' guns as they were last drawn, to the simulation: before anything moves this frame)
      if (this.invOpen) InvUI.update(dt);
      if (this.invOpen && (this.invT = (this.invT || 0) + dt) > 0.25) { this.invT = 0; InvUI.tick(); this.$('fiScore').innerHTML = HUD.scoreboardHTML(); }
      G_Me.update(dt);
      if (Highlights && !this.hub) Highlights.tick(dt); // (recording the level, for the hangar's TVs)
      if (this.hub) { Hangar.update(dt); Hangar.mark(); }
      Views.update(dt);
      SmokeFx.update(this.map, G_R.camera); // (smoke grenades' clouds: js/smokefx.ts)
      Wind.update(dt); // (the flags)
      if (!this.hub) Landing.update(dt); // (after everyone's posed: in the air it moves the camera, and hides who's riding with you)
      Space.update(dt, raw / 1000); // (the squad's ship: flown, and what's outside her moved, stepped to the time that's really passed: js/space.ts)
      if (G_Me.dead) G_Me.spectate(dt); // (after the rigs are posed: the helmet camera's on a head as it is this frame)
      GunAudio.updateListener(G_R.camera); // (after that: dead, you hear from where the camera is, not where you fell)
      G_Me.flushHits();
      this.updateZone();
      this.updateDoors(dt);
    } else if (this.showcaseBehind() && MenuShow.update(dt)) {
      // the main menu, the lobby and a run's first route: the guns one after another (js/menushow.ts), drawn below instead of the level
    } else if (this.map) {
      // menu / shop backdrop camera
      this.backdropT = (this.backdropT || 0) + dt * 0.08;
      const c = G_R.camera, m = this.map, cx = m.spawn.x, cz = m.spawn.z;
      c.position.set(cx + Math.sin(this.backdropT) * 6, 2.2, cz + Math.cos(this.backdropT) * 6);
      c.rotation.set(-0.1, this.backdropT + Math.PI, 0);
      if (c.fov !== 75) { c.fov = 75; c.updateProjectionMatrix(); }
    }
    G_R.update(dt);
    HUD.update(dt);
    if (this.showcaseBehind() && MenuShow.live) MenuShow.render(G_R.renderer); else if (!G_R.warmStep()) { G_R.render(); Space.prep(); } // (the shaders being built under the veil: nothing drawn till they are, js/render.ts warmup)
    // the veil lifts once the new place has drawn veilN SMOOTH frames in a row (the first ones after a build upload textures and collect garbage: lifting
    // on those makes the wipe stutter off), or after 90 frames whatever they took (a slow machine still gets in)
    if (this.veilN > 0) {
      this.veilWait = (this.veilWait || 0) + 1;
      if (raw < 34) this.veilN--; else this.veilN = Math.max(this.veilN, this.VEIL_SMOOTH);
      if (this.veilN === 0 || this.veilWait >= 90) { this.veilN = 0; this.veilWait = 0; this.veil(false); }
    }
  },
  // swing door leaves toward their open/closed state
  updateDoors(dt: number) {
    const m = this.map;
    if (!m || !m.doorMeshes) return;
    m.doors.forEach((d: LvDoor, i: number) => {
      const piv = m.doorMeshes[i], u = piv.userData;
      if (u.fallen) { LightGrid.setDoor(i, 1); return; } // (off its hinges: js/damage.ts has it)
      u.ang += ((d.open ? 1 : 0) - u.ang) * Math.min(1, dt * (u.rate || 7));
      if (u.slide) { const k = u.ang * u.w * 0.97; piv.position.x = u.px - Math.cos(u.base) * k; piv.position.z = u.pz + Math.sin(u.base) * k; } // (a ship's door: along the wall, into it)
      else piv.rotation.y = u.base + u.ang * Math.PI / 2 * 0.95 * (u.sign || 1);
      const k = Math.min(1, u.ang * 2.5); // (the lamps' light past it: all in by the time it's well ajar)
      LightGrid.setDoor(i, k < 0.01 ? 0 : k > 0.99 ? 1 : k);
    });
    LightGrid.flush();
    Damage.update(m as unknown as GmDmgMap, dt);
  },
  updateZone() { /* no exit zone: the squad votes to leave (Y) once order's restored */ },
};
ReplayEnv.Game = Game; // (what the replay asks of it: js/replayenv.ts)
AudioEnv.Game = Game; // (what sound asks of it: js/audioenv.ts)
// (what the simulation's files ask of the game: js/gear.ts, js/damage.ts)
Hooks.inField = () => !!(Game && Game.phase === 'level' && !Game.hub);
Hooks.biteDebris = (map, rec, n) => { if ((map as unknown) === Game.map && G_R.debris) G_R.debris.burst(new THREE.Vector3(...rec.a), { m: rec.m, k: 'e', n, J: rec.J * 3, dir: new THREE.Vector3(...rec.u) }); };

window.addEventListener('load', () => Game.init());
// a gun's picture came in after the sidearm web was drawn (js/icons.ts): draw it again
window.addEventListener('gunicons', () => { const el = Game.$('sidearmPick'); if (el && !el.classList.contains('hidden') && !G_Me.sidearmChosen) Game.sidearmPick(); });

'use strict';
import { Dyn } from './dynamic.js';
import { Ballistics } from './ballistics.js';
import { Callsigns } from './callsigns.js';
import { Damage } from './damage.js';
import { AMMO, ballFor, CALIBERS, calOf, ENEMIES, roundSpeed, THEMES, WEAPONS } from './data.js';
import { Gear } from './gear.js';
import { Models } from './glb.js';
import { GunModels } from './gunmodels.js';
import { Level } from './level.js';
import { LevelView } from './levelview.js';
import { LightGrid } from './lightgrid.js';
import { Materials } from './materials.js';
import { Gunsmith } from './parts.js';
import { R as G_R } from './render.js';
import { BevyView } from './bevyview.js';
import type { Me } from './player.js';
import { ReplayEnv } from './replayenv.js';
import { Rig as G_Rig } from './rig.js';
import { Scars } from './scars.js';
import { Sim } from './sim.js';
import { Stickers } from './stickers.js';
import { TONE } from './tone.js';
import { U as G_U } from './util.js';
import { World } from './world.js';
// The page's objects (the game, the player, audio, the views, the HUD, the shop...) are read through ReplayEnv (js/replayenv.ts), not imported: the export worker
// (js/exportworker.ts) loads this file, and importing them would load them there (audio, footsteps, the HUD, the shop...) and change what it does.
// After-action highlights: the level just played, as a sports broadcast on the TVs in Vex's hangar.
//
// RECORDING (in a level): ten times a second every suspect, civilian and officer is written down as they are (where,
// facing, aiming, crouched, down, dead, hands up...), with every round fired and every door opened or kicked, in a
// rolling buffer of the last few seconds. When something worth showing happens (a suspect killed, a foul: a civilian
// or someone who'd surrendered, an officer downed) the buffer becomes a clip: the seconds before, and the few after,
// of everyone near it. Clips are bounded (the most watchable are kept), and the host's kill message says what made a
// kill special: a headshot, a breach (the killer kicked a door in just before), a suspect taken by surprise, one who'd
// have given up if anyone had asked, and the organs the rounds went through (js/ballistics.ts).
//
// PLAYBACK (in the hangar): the level's geometry is kept (js/render.ts detachLevel) and the clips are acted out again
// in it by fresh bodies, filmed from the angles a sports director would cut between: wide in the room, the killer's
// helmet camera, a camera on his gun, over his shoulder, and the same from the other side (the suspect's), the moment
// itself in super slow motion. Each suspect kill gets a breakdown: the body x-rayed, the organs lit by what the
// rounds did to them. Between them: a cold open with the squad's starting line-up, sponsored segments, fake adverts,
// presenters reacting like a game show's, motion graphics everywhere and a scoreboard at the end. Near a TV you hear it:
// the crowd (cheers, a laugh track, a sad "aww"), stingers, the presenters' excited babble, the gunfire.
export const Highlights = (() => {
  const T = THREE, HZ = 10, PRE = 5, POST = 3, MAX = 36, NEAR = 34, W = 960, H = 540, KEEP = 7; // (KEEP: what the ring holds, s)

  // (shapes used throughout: records are kept loose, with the fields that matter named)
  interface Rec { [k: string]: any } // (wire data and option bags, which are honestly dynamic)
  interface XYZ { x: number; y: number; z: number }
  interface Frame { t: number; a: Record<string, any[]> } // (a: each actor's row: numbers, and [11] their laser: an array)
  type HlClipKind = 'kill' | 'down' | 'arrest' | 'saved' | 'seq' | 'flash';
  // a grenade thrown (nade): when, whose, from where and how fast, its fuse and kind; a frag's burst (boom): when, whose, where, its seed
  // (the same on every machine: js/player.ts fragBurst) and, from the thrower's machine, the paths of the chips that went into someone
  // (js/player.ts fragDone: [x, y, z, speed] points, and the hits as a round's are, less what only F9 reads)
  interface HlNade { t: number; a: string | null; p: number[]; v: number[]; fuse: number; kind: string; arc?: number[][]; fly?: number; held?: boolean } // (a sticky's: fly, the seconds it flew before it held; held: where is known, stick) // (arc: its flight as worked out when it was thrown: arcOf)
  interface HlBoom { t: number; a: string | null; p: number[]; s: number; nade: HlNade | null; paths: ShotPath[]; kind?: string; cells?: number[][] } // (kind: 'frag', or 'tb' a thermobaric's; cells: the fireball's, [x, z, how far it spread], when it went off)
  // a flashbang going off: when, whose, where, the host's number for it (js/server.ts flashbang), the throw that took it there
  interface HlFlashFx { t: number; a: string | null; p: number[]; n: number; nade: HlNade | null }
  type HlSegKind = 'open' | 'quiet' | 'ad' | 'sponsor' | 'clip' | 'armour' | 'xray' | 'table' | 'gear' | 'card';
  type HlActorKind = 'p' | 'e';
  // a door's event (js/game.ts door): fall, when it was shot off its hinges
  interface HlDoor { t: number; i: number; open: boolean; kicked: boolean; fall?: boolean | number }
  interface HlGlass { t: number; id: number; p?: number[] }
  // a kill message from the host (js/server.ts), as far as the highlights read it
  interface HlKillMsg { by: number | string; e: number; h?: boolean | number; why?: string | null; sur?: boolean | number; ws?: boolean | number; br?: boolean | number; o?: Record<string, any> | null; ty?: string; d?: number; bo?: boolean | number; bt?: number; hd?: number; ap?: boolean | number; inc?: boolean; dn?: boolean; gr?: number; fb?: number }
  // what a clip is about (kill, down, arrest, saved...)
  interface HlFlags {
    hs?: boolean; why?: string | null; sur?: boolean; ws?: boolean; br?: boolean; o?: Record<string, any> | null; ty?: string; d?: number; bo?: boolean; bt?: number; hd?: boolean; ap?: boolean;
    n?: number; multi?: number; wb?: string[]; ric?: string[]; long?: number; spray?: number; sprayT?: number;
    gr?: number; fb?: number; // (a frag grenade's kill: its burst's seed; a kill while a flashbang had them blind: its number)
  }
  interface HlStat { kills: number; hs: number; fouls: number; downs: number; breach: number; arrests: number }
  // a round in flight: its recorded way, speeds and what it went through (flightOf)
  interface HlFlightPt { x: number; t: number; v: number; drop: number }
  interface HlFlightEv { done?: boolean; i: number; x: number; p: THREE.Vector3; k: string; fx: string; n: number[]; name: string; m: string; J: number; stop: boolean; depth: number; cal: number; dir: THREE.Vector3; then?: HlFlightEv; cutBy?: number }
  interface HlFlight {
    f: THREE.Vector3; to: THREE.Vector3; len: number; dir: THREE.Vector3; dirEnd: THREE.Vector3; dirAt: (x: number) => THREE.Vector3; pos: (x: number) => THREE.Vector3; verts: THREE.Vector3[]; xs: number[];
    events: HlFlightEv[]; def: ReturnType<typeof defOf>; am: string; m: number; pts: HlFlightPt[]; tof: number; v0: number; vEnd: number;
    at: (t: number) => HlFlightPt; atX: (x: number) => HlFlightPt; xAt: (t: number) => number;
  }
  // a round fired (shot()); its pellets (pelletsOf) are shots too, with `of`
  interface Shot { t: number; a: string; f: number[]; to: number[]; code: string; am: string; sid?: number; tos?: number[][]; paths?: (ShotPath | undefined)[]; path?: ShotPath | null; _pel?: Shot[]; of?: Shot; fl?: HlFlight; cut?: Shot }
  interface HlKillEntry { v: string; t: number; fl: HlFlags; clip: Clip }
  interface Clip {
    kind: HlClipKind; t: number; a: string; v: string; fl: HlFlags; keys: Set<string>; frames: Frame[]; shots: Shot[]; doors: HlDoor[]; end: number; at: THREE.Vector3; n: number; score: number;
    doorInit: Record<string, any>; guns: Record<string, string | null | undefined>; kits: Record<string, any>; kills: HlKillEntry[];
    gun?: string | null; am?: string | null; killShot?: Shot | null; done?: boolean; inSeq?: Clip; sur?: Clip; hands?: boolean; _byDoor?: Map<number, HlDoor[]>;
    // a frag grenade's kill: the burst, and everyone it killed (v, and d: when they died in clip time); a kill while blinded: the
    // flashbang's own clip (kind 'flash': the seconds round the bang, fx: the bang itself)
    boom?: HlBoom; vs?: { v: string; d: number }[]; flash?: Clip; fx?: HlFlashFx;
  }
  type HlCam = 'wide' | 'helmet' | 'gun' | 'ots' | 'cuff' | 'bullet' | 'xr' | 'event' | 'nade' | 'flash';
  type HlArmourRound = NonNullable<ReturnType<typeof armourRound>>;
  // A stretch of the broadcast (program()). Its kind decides which fields it has: the clip's camera plan fields (clip..label, and
  // the play state next() sets) are for kind 'clip' (and the xray and armour ones, which carry their clip), the gear room's for 'gear';
  // each is declared as it's read, since nothing reads one off a segment of another kind.
  interface Seg {
    kind: HlSegKind; dur: number; seed: number; clip: Clip; cam: HlCam; who: string; at: string; t0: number; t1: number; rate: number; rates?: [number, number][]; label: string;
    slow?: boolean; seq?: boolean; xr?: boolean; thru?: boolean; trail?: number; ev?: number; tau: number; ar: HlArmourRound; gap?: number; sp?: any; tone?: string; store?: HlProduct; ad?: HlAdvert;
    react: any; fired: boolean; kn: number; mSt: number | null; snapDoors: boolean; prevTau: number | null; xp: THREE.Vector3 | null; frz: { p: THREE.Vector3; q: THREE.Quaternion } | null; frzCand: { p: THREE.Vector3; q: THREE.Quaternion } | null;
    look: THREE.Vector3 | null; lookT: number | null; fq: THREE.Quaternion | null; fp: THREE.Vector3 | null; pos: THREE.Vector3 | null; shot: number | null; cp: THREE.Vector3 | null; cmid?: THREE.Vector3; fov?: number; imp: number; xc: THREE.Vector3; wideScore?: number;
    k: string; code: string; def: any; rounds: number; kills: number; hs: number; far: number; others: any; parts: any; kit: any; verdicts: any; am: any; shoulder?: any;
    tour?: GearStop[]; // (the gear room's tour: its shots of the gun, gearTour)
    vs?: string[]; // (a grenade's or a flashbang's camera: everyone it has to have in the picture)
  }
  // someone in the recording: an officer (kind 'p') or a suspect ('e')
  interface Actor {
    kind: HlActorKind; id: any; name?: string; animal?: string; color?: number; look?: ReturnType<typeof G_Rig.cleanLook>; kt?: ReturnType<typeof Me.kitLook> | null; gun?: string | null;
    sk?: ReturnType<typeof Stickers.clean> | null; skins?: Record<string, ReturnType<typeof Stickers.clean>>; type?: string; wpn?: EnemyDef['wpn']; vest?: EnemyDef['vest']; helmet?: EnemyDef['helmet']; face?: number; ex?: any[]; civ?: boolean; scale?: number; boss?: boolean; style?: EnemyStyle;
  }
  // a stop on the gear room's tour: a fitted part, the slot it's in, and the mesh slot its model's meshes are tagged with
  interface GearShot { at: [number, number]; dir: [number, number, number]; d: number; roll: number } // (a camera pose of the gear room's tour, as fractions of the gun: GT_MOVES)
  interface GearStop { name: string; tempo: 'fast' | 'slow'; zone: string; dur: number; a: GearShot; keys?: GearShot[]; t0?: number } // (a: a fast move's held shot, and where a slow one starts; keys: a slow move's path, a then on) // (a move of the tour: from a to b over dur, or held at a; t0: when it starts)
  // a thing for sale on the ad breaks (storeProducts), and the made-up adverts (ADS)
  interface HlProduct { kind: string; name: string; brand: string; price: number; pic: any; left: () => number; slot?: string; unit?: string }
  interface HlAdvert { brand: string; line: string; sub: string; col: string[]; art: string }
  // an encoded chunk of the video or the sound (chunkOf)
  interface HlChunk { t: number; key?: boolean; b: Uint8Array; tr: number }
  // one round's way through the body in the x-ray cam (xrayTracks); m: its meshes (xrayTrackMeshes)
  interface HlXtrackMeshes { grp: THREE.Group; parts: { obj: THREE.Object3D & { material?: any }; t: number; kind: string; r?: number; at?: number | null }[]; b: THREE.Mesh; glow: THREE.Mesh; end: number }
  interface HlXtrack { sh: Shot; g: number; n: number; vIn: number; before: string[]; o: THREE.Vector3; u: THREE.Vector3; r: any; trace: any; frags: any[]; p: any; fl: HlFlight; entryT: number; endT: number; m: HlXtrackMeshes }
  type HlXtracks = HlXtrack[] & { groups?: (number[] | null)[]; gt?: number[] };
  // who a round passes through (hitsOf, bodiesOn): how far along, where, who, the way it went, and whether it came out
  interface HlHit { x: number; p: THREE.Vector3; k: string; dir: THREE.Vector3; through: boolean; done?: boolean }
  interface HlStreak { kills: Clip[]; last: number; seq: Clip | null }
  interface RState {
    t: number; acc: number; ring: Frame[]; shots: Shot[]; doors: HlDoor[]; glass: HlGlass[]; clips: Clip[]; open: Clip[]; surs: Map<string, Clip>; actors: Map<string, Actor>; downs: Map<string, boolean>;
    lastHit: Map<string, string>; stats: Map<string, HlStat>; fired: Map<string, Map<string, { n: number; am: Record<string, number> }>>; kgun: Map<string, Map<string, { kills: number; hs: number; d: number }>>;
    streaks: Map<string, HlStreak>; killN: number; level: number; theme?: string;
    nades: HlNade[]; booms: Map<number, HlBoom>; flashes: Map<number, Clip>;
  }
  // the kept level, as the TVs show it (mount() makes the studio: P.scene.. and the rest are for as long as it's up)
  interface HlTv { g: THREE.Group; brk: THREE.Mesh; scr: THREE.Mesh; w: number; h: number; led: THREE.Mesh; cab: boolean; los?: boolean | number }
  // (a rig as the replay uses it: some of its methods are called with fewer arguments than the rig's own signatures list)
  interface HlRig extends Rig { setGun: (code: any, skin?: any) => void; recoil: (deg?: number) => void; zip: (on: boolean, instant?: boolean) => void; xkey?: string | null }
  interface HlRigRec { rig: HlRig; died: boolean; k: string; zipping?: boolean; climbing?: boolean; pool?: THREE.Mesh; poolT?: number; gunBox?: THREE.Box3 }
  interface HlFx { obj: THREE.Object3D & { geometry?: THREE.BufferGeometry; material?: any }; life: number; max: number; op?: number; mist?: boolean; noGeo?: boolean }
  interface HlBullet { hit?: boolean; sh: Shot; fl: HlFlight; mesh: THREE.Mesh; glow: THREE.Mesh; trail: THREE.Line<THREE.BufferGeometry, any>; ext: number; extT: number; prev: THREE.Vector3; done: boolean; hits: HlHit[]; evs: HlFlightEv[] }
  interface HlLaser { line: THREE.Line<THREE.BufferGeometry, THREE.LineBasicMaterial>; dot: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial> }
  interface HlOrgan { mesh: THREE.Mesh<any, any>; pct: number; id: string; col: number; base: THREE.Vector3; lit: boolean; pop: number }
  interface HlXo { all: THREE.Mesh<any, any>[]; hit: HlOrgan[]; lit: { o: HlOrgan; t: number }[] }
  interface HlAudio { out: GainNode; mix: GainNode; bed: AudioBufferSourceNode | null; buf: AudioBuffer }
  interface HlAc { scene: THREE.Scene; cam: THREE.PerspectiveCamera; round: THREE.Group; slug: THREE.Mesh; glow: THREE.Mesh; stack: THREE.Group | null; body: THREE.Group | null; rig: HlRig | null; plan: ReturnType<typeof acPlan> | null; ar?: HlArmourRound; at?: THREE.Vector3; u?: THREE.Vector3; ring?: THREE.Mesh }
  interface HlXtl { c: Clip; kst: number[]; tk: number; keys: number[][]; holder: THREE.Group; holders: THREE.Group[]; place: (st: number[]) => THREE.Vector3; lastSt: number | null; fallP?: number[]; lastTau?: number | null }
  // a grenade in a replay (nadesAt): the can or the frag on its way, the streaks of the chips that hit nobody (dirs, how far each went: lens,
  // how fast: vs), and whether it's gone off yet
  interface HlNadeFx { mesh: THREE.Mesh | null; streaks: THREE.LineSegments | null; dirs: Float32Array; lens: Float32Array; vs: Float32Array; bang: boolean }
  interface HlExport { p: number; cancel: boolean; audioErr?: unknown; stage?: string; abort?: (() => void) | null; worker?: Worker | null }
  interface PState {
    map: LvMap; level: THREE.Group | null; tvs: HlTv[]; seg: number; st: number; prog: Seg[]; rigs: Map<string, HlRigRec>; fx: HlFx[]; drops: { m: THREE.Mesh; v: THREE.Vector3; life: number }[]; marks: THREE.Mesh[]; clips: Clip[]; actors: Map<string, Actor>; stats: Map<string, HlStat>;
    ac: HlAc; au: HlAudio | null; bullets: HlBullet[]; cam: THREE.PerspectiveCamera; cv: HTMLCanvasElement; debris: ReturnType<typeof Scars.debris>; esc: THREE.Vector3; exporting: HlExport | null; fired: RState['fired']; frameT: number; fxRoot: THREE.Group;
    g: CanvasRenderingContext2D; gcam: THREE.PerspectiveCamera; gt: any; gen: { seed: number; level: number; th: number; night?: boolean }; glass: HlGlass[]; gpiv: THREE.Group; gs: THREE.Scene; hide: THREE.Object3D[]; holeMat: THREE.MeshBasicMaterial; kgun: RState['kgun'];
    las: { root: THREE.Group; pool: HlLaser[] }; lastVideo: { name: string; size: number; dur: number; ms: number; audio: boolean; frames: number } | null; levelN: number; losT: number; mat: THREE.ShaderMaterial; outVideo: HlChunk[] | null; ov: THREE.CanvasTexture;
    packing: boolean; ready: boolean; rnd: ReturnType<typeof G_U.rng>; rt: THREE.WebGLRenderTarget | null; scene: THREE.Scene; theme: string | undefined; thruMat: THREE.MeshBasicMaterial; time: number; tvShots: number; vol: number; xcam: THREE.PerspectiveCamera;
    xlook: THREE.Vector3; xo: HlXo | null; nx: HlNadeFx | null; xorg: HlOrgan[]; xrig: HlRig | null; xs: THREE.Scene; xtl: HlXtl | null; xtracks: HlXtracks; xview: { mid: THREE.Vector3; r: number } | null;
  }

  // ================================================================ recording
  // (paths: each round's real way, its speed, what it went through or off, who it hit: js/player.ts newPath. glass: the panes
  // shot out, and when.)
  // (fired: each officer's rounds by gun code, { n, am: { load: n } }; kgun: their kills by gun, { kills, hs, d };
  // streaks: each officer's run of kills, for the kill-sequence clips)
  const R: RState = { t: 0, acc: 0, ring: [], shots: [], doors: [], glass: [], clips: [], open: [], surs: new Map(), actors: new Map(), downs: new Map(), lastHit: new Map(), stats: new Map(), fired: new Map(), kgun: new Map(), streaks: new Map(), killN: 0, level: 0, nades: [], booms: new Map(), flashes: new Map() };
  function reset() {
    R.t = 0; R.acc = 0; R.ring = []; R.shots = []; R.doors = []; R.glass = []; R.clips = []; R.open = []; R.surs.clear(); R.actors.clear(); R.downs.clear(); R.lastHit.clear(); R.stats.clear(); R.fired.clear(); R.kgun.clear(); R.streaks.clear(); R.killN = 0;
    R.nades = []; R.booms.clear(); R.flashes.clear();
    R.level = ReplayEnv.Game!.level || 0; R.theme = ReplayEnv.Game!.map && ReplayEnv.Game!.map.theme ? ReplayEnv.Game!.map.theme.name : '';
  }
  const myKey = () => 'p' + ReplayEnv.Net!.myId;
  const stat = (k: string) => { let s = R.stats.get(k); if (!s) R.stats.set(k, (s = { kills: 0, hs: 0, fouls: 0, downs: 0, breach: 0, arrests: 0 })); return s; };
  function officerInfo(id: string | null, pv?: any) {
    const me = id === ReplayEnv.Net!.myId, g = ReplayEnv.Game!, ro = (g.roster || {})[id!] || {};
    return { kind: 'p', id, name: me ? g.myName : (pv && pv.name) || ro.name || 'Officer', color: me ? g.myColor : (pv && pv.color) != null ? pv.color : ro.color, animal: me ? g.myAnimal : (pv && pv.animal) || ro.animal,
      look: me ? g.myLook : (pv && pv.look) || ro.look, kt: me ? ReplayEnv.Me!.kitLook() : pv && pv.st ? pv.st.kt : null, gun: me ? ReplayEnv.Me!.cur().def.code : pv && pv.st ? pv.st.w : null,
      sk: me ? ReplayEnv.Me!.cur().stickers || null : pv && pv.st ? Stickers.of(pv.st.sk) : null };
  }
  // an officer's record, now: as they are, and the stickers on each gun they've been seen with (skins: code -> list)
  function officer(k: string, id: string | null, pv?: any) {
    const A = Object.assign(R.actors.get(k) || {}, officerInfo(id, pv)) as Actor;
    if (A.gun && A.sk && A.sk.length) (A.skins || (A.skins = {}))[A.gun] = A.sk;
    delete A.sk;
    R.actors.set(k, A);
  }
  // one frame: every actor as they are now ([x, y, z, yaw, pitch, flags, lean, zip, ...]; flags: crouch 1, prone 2,
  // alert 4, down 8, dead 16, hands up 32, cuffed 64, cowering 128). zip: how far through being zip-tied (a suspect;
  // -1 not) and then whether they've still a gun in hand (0 dropped, 1 slung, 2 in hand); for an officer how far
  // through zip-tying someone (-1 not), then whose ('e' id) and whether pulling them up. [10]: how far through a
  // reload (-1 not), everyone's. [11]: their laser, if it's on: where it landed and whether it's green ([x, y, z, green])
  const zipOf = (a: typeof Me.action) => (a && a.kind === 'zip' ? [Math.min(1, a.t / a.dur), a.target, a.pull ? 1 : 0] : [-1, -1, 0]);
  function frame() {
    const a: Record<string, any[]> = {};
    for (const ev of ReplayEnv.Views!.enemies.values()) {
      const k = 'e' + ev.id;
      if (!R.actors.has(k)) R.actors.set(k, { kind: 'e', id: ev.id, type: ev.type, name: ev.def.name, wpn: ev.def.wpn, vest: ev.def.vest, helmet: ev.def.helmet, face: ev.def.face || 0, ex: ev.def.ex || [], civ: !!ev.def.civ, scale: ev.def.scale || 1, boss: !!ev.def.boss, style: ev.def.style });
      else if (ev.alive) R.actors.get(k)!.name = ev.def.name; // (what they're called as it changes: a man who takes over his fireteam, js/server.ts titleOf)
      // (where their body is drawn, which is what rounds hit: out at the lean point leaning round a corner, slid back
      // from a wall lying prone, js/views.ts; and crouched as drawn, weakened ones too)
      const at = ev.rig && ev.rig.root ? ev.rig.root.position : ev.pos, cr = ev.crouch || (ev.str != null && ev.str < 0.4);
      // (and dazzled by a flashbang: 1024 blind, 2048 coming round, as js/views.ts has it: js/rig.ts p.blind)
      const fl = (cr ? 1 : 0) | (ev.alert ? 4 : 0) | (ev.down ? 8 : 0) | (ev.alive ? 0 : 16) | (ev.scode === 1 ? 32 : 0) | (ev.scode === 2 || ev.arrested ? 64 : 0) | (ev.scode === 3 ? 128 : 0) | (ev.fc === 1 ? 1024 : ev.fc === 2 ? 2048 : 0);
      const rl = ev.reloadAt && ev.reloading && ev.alive ? (performance.now() - ev.reloadAt) / ev.reloadDur! : -1; // (as js/views.ts has it)
      a[k] = [at.x, at.y, at.z, ev.yaw, ev.recPitch || 0, fl, ev.lean || 0, ev.recTk == null ? -1 : ev.recTk, ev.armed == null ? 2 : ev.armed, 0, rl >= 0 && rl < 1 ? rl : -1];
    }
    for (const pv of ReplayEnv.Views!.players.values()) {
      if (!pv.st) continue;
      const st = pv.st, k = 'p' + pv.id;
      officer(k, pv.id, pv);
      a[k] = [pv.pos.x, pv.pos.y, pv.pos.z, pv.yaw, pv.pitch, (st.cr ? 1 : 0) | (st.pr ? 2 : 0) | (st.lr ? 0 : 4) | (st.dn ? 8 : 0) | (st.dd ? 16 : 0) | (st.cl ? 256 : 0) | (st.zp ? 512 : 0), st.ln || 0,
        st.act === 'z' ? st.ap || 0 : -1, st.act === 'z' ? st.zt : -1, st.pl ? 1 : 0, st.rl == null ? -1 : st.rl];
    }
    const me = ReplayEnv.Me, k = myKey();
    if (me && me.pos) {
      officer(k, ReplayEnv.Net!.myId);
      a[k] = [me.pos.x, me.pos.y, me.pos.z, me.yaw, me.pitch, (me.crouch ? 1 : 0) | (me.prone ? 2 : 0) | (me.lowReady ? 0 : 4) | (me.down ? 8 : 0) | (me.dead ? 16 : 0) | (me.climb ? 256 : 0) | (me.zipRide ? 512 : 0), me.lean || 0, ...zipOf(me.action),
        me.reloading && me.reloadTotal ? G_U.clamp(1 - me.reloadT / me.reloadTotal, 0, 1) : -1];
    }
    const now = performance.now();
    for (const [key, L] of lasers) if (a[key] && now - L[4] < 400) a[key][11] = L.slice(0, 4);
    lasers.clear();
    return { t: R.t, a };
  }
  // a laser drawn this frame (js/views.ts tacBeam; key: whose, null yours), kept for the next recorded frame
  const lasers = new Map();
  function laser(key: string | null, p: XYZ, green: boolean | number) { lasers.set(key || myKey(), [+p.x.toFixed(2), +p.y.toFixed(2), +p.z.toFixed(2), green ? 1 : 0, performance.now()]); }
  function tick(dt: number) {
    const g = ReplayEnv.Game!;
    if (g.phase !== 'level' || g.hub || !g.map) return;
    if (R.level !== g.level) reset();
    R.t += dt; R.acc += dt;
    // officers going down
    const downNow = new Map();
    if (ReplayEnv.Me && ReplayEnv.Me.pos) downNow.set(ReplayEnv.Net!.myId, !!(ReplayEnv.Me.down || ReplayEnv.Me.dead));
    for (const pv of ReplayEnv.Views!.players.values()) if (pv.st) downNow.set(pv.id, !!(pv.st.dn || pv.st.dd));
    for (const [id, d] of downNow) {
      if (d && !R.downs.get(id)) {
        // (their armour stopping rounds a moment ago wasn't the save it looked like)
        const gone = (x: Clip) => x.kind === 'saved' && x.v === 'p' + id && R.t - x.t < 4;
        R.clips = R.clips.filter((x) => !gone(x)); R.open = R.open.filter((x) => !gone(x));
        clip('down', R.lastHit.get(id) || null, 'p' + id, {});
      }
      R.downs.set(id, d);
    }
    if (R.acc < 1 / HZ) return;
    R.acc = 0;
    const f = frame();
    R.ring.push(f);
    while (R.ring.length && R.ring[0].t < R.t - KEEP) R.ring.shift();
    while (R.shots.length && R.shots[0].t < R.t - KEEP) R.shots.shift();
    while (R.doors.length && R.doors[0].t < R.t - KEEP) R.doors.shift();
    while (R.nades.length && R.nades[0].t < R.t - KEEP - 3) R.nades.shift(); // (a throw is kept for its fuse and the seconds after)
    for (const [s, b] of R.booms) if (b.t < R.t - 30) R.booms.delete(s); // (bursts and bangs: for the kills that come of them, up to the blind's end)
    for (const [n, x] of R.flashes) if (x.t < R.t - 30) R.flashes.delete(n);
    for (const c of R.open) c.frames.push(keep(f, c.keys));
    R.open = R.open.filter((c) => { if (R.t < c.end) return true; closed(c); return false; });
    // a suspect putting their hands up (again, after a ruse: the latest): kept for when they're cuffed
    const prev = R.ring[R.ring.length - 2];
    for (const [k, v] of Object.entries(f.a as Record<string, number[]>)) if (k[0] === 'e' && v[5] & 32 && !(prev && prev.a[k] && prev.a[k][5] & 32)) handsUp(k);
  }
  // A surrender: the seconds before it and a couple after, kept (not a clip of its own) for the arrest's clip to open
  // with, if the cuffs go on long enough after that the arrest's own seconds don't show it. Every officer's in it (whoever
  // cuffs them may have been across the map), and whoever else was near.
  function handsUp(k: string) {
    const c0 = posOf(k), keys = new Set([k]), from = R.t - PRE - 0.3;
    for (const [j, p] of Object.entries(R.ring[R.ring.length - 1].a)) if (j[0] === 'p' || Math.hypot(p[0] - c0!.x, p[2] - c0!.z) < NEAR) keys.add(j);
    const s: any = { kind: 'arrest', hands: true, t: R.t, a: null, v: k, fl: {}, keys, frames: R.ring.filter((f) => f.t >= from).map((f) => keep(f, keys)), shots: R.shots.filter((x) => x.t >= from && near(x, c0!)), doors: R.doors.filter((d) => d.t >= from), end: R.t + 2.5, at: c0, n: 0, guns: {}, kits: {} };
    s.doorInit = doorsThen(s.frames.length ? s.frames[0].t : R.t);
    for (const j of keys) { const A = R.actors.get(j); if (A && A.kind === 'p') { s.guns[j] = A.gun; s.kits[j] = A.kt ? Object.assign({}, A.kt) : null; } }
    R.surs.set(k, s); R.open.push(s);
  }
  // a clip's last frames are in: what only its rounds show (a spray-down: the killer held the trigger on them, six or
  // more rounds back to back, each within 0.16 s of the last, the run ending on the kill)
  function closed(c: Clip) {
    if (c.kind !== 'kill' || !c.a || c.done) return;
    c.done = true;
    if (c.boom) { c.gun = null; c.am = null; c.killShot = null; return; } // (a grenade's: its chips are its rounds, js/highlights.ts fragShots)
    const sh = c.shots.filter((s) => s.a === c.a && s.t <= c.t + 0.15 && s.t >= c.t - 4).sort((x, y) => x.t - y.t);
    // what it was done with: the killer's last round before it (or what they were holding)
    const last = sh[sh.length - 1];
    c.gun = (last && last.code) || (c.guns && c.guns[c.a]) || null; c.am = last ? last.am : null; c.killShot = c.fl.bo ? null : last || null;
    // the round that really went into them, from its path, to where it did
    let known = false;
    if (!c.fl.bo) for (let i = sh.length - 1; i >= 0 && !known; i--) for (const p of pelletsOf(sh[i])) {
      const q = pathOf(p), h = q && q.hit.find((x: any[]) => x[1] === c.v);
      if (h) { c.killShot = pathTo(p, q, h); known = true; break; }
    }
    if (last && last.tos && c.killShot && !known) { // (a shotgun: the pellet that ends nearest the middle of them)
      let fr = c.frames[0]; for (const x of c.frames) if (Math.abs(x.t - c.t) < Math.abs(fr.t - c.t)) fr = x;
      const v = fr && fr.a[c.v];
      if (v) { let best = null, bd = 1e9; for (const p of pelletsOf(last)) { const dd = nearBody(p.f, p.to, new T.Vector3(v[0], v[1], v[2])).dist; if (dd < bd) { bd = dd; best = p; } } c.killShot = best; }
    }
    if (c.killShot && !known) { // (cut short where it met them, a few centimetres in)
      let fr = c.frames[0]; for (const x of c.frames) if (Math.abs(x.t - c.t) < Math.abs(fr.t - c.t)) fr = x;
      const v = fr && fr.a[c.v], ks = c.killShot;
      if (v) {
        const nb = nearBody(ks.f, ks.to, new T.Vector3(v[0], v[1], v[2])), F0 = new T.Vector3(...ks.f), d = new T.Vector3(...ks.to).sub(F0), len = d.length();
        if (nb.dist < 0.6 && nb.x < len - 0.2) { const e = F0.addScaledVector(d.divideScalar(len), nb.x + 0.05); c.killShot = Object.assign({}, ks, { to: [e.x, e.y, e.z], fl: undefined, _pel: undefined, cut: ks }); }
      }
    }
    // through something on the way to them, or off it: a wallbang, a ricochet (from its path; a pane of glass isn't a wall)
    if (known && !c.fl.why) {
      const ev = c.killShot!.path!.ev, names = (l: any[][]) => [...new Set(l.map((e) => e[6]).filter(Boolean))];
      const wb = ev.filter((e: any[]) => e[1] === 'e' && e[2] !== 'glass'), ric = ev.filter((e: any[]) => e[1] === 'r');
      if (wb.length) { c.fl.wb = names(wb); c.score += 1.4; }
      if (ric.length) { c.fl.ric = names(ric); c.score += 1.8; }
    }
    // a long shot: LONG m or more (the host's measure, killer to victim, on the ground)
    if ((c.fl.d || 0) >= LONG && !c.fl.why && !c.fl.bo) { c.fl.long = 1; c.score += 0.6 + c.fl.d! / 40; }
    if (c.gun && c.a[0] === 'p' && !c.fl.why) {
      let m = R.kgun.get(c.a); if (!m) R.kgun.set(c.a, (m = new Map()));
      const e = m.get(c.gun) || { kills: 0, hs: 0, d: 0 }; e.kills++; if (c.fl.hs) e.hs++; e.d = Math.max(e.d, c.fl.d || 0); m.set(c.gun, e);
    }
    let run = 0, best = null;
    for (let i = 0; i < sh.length; i++) {
      run = i && sh[i].t - sh[i - 1].t <= 0.16 ? run + 1 : 1;
      if (run >= 6 && c.t - sh[i].t < 0.45) best = { n: run, t0: sh[i - run + 1].t };
    }
    if (best && !c.fl.why && !c.fl.bo) { c.fl.spray = best.n; c.fl.sprayT = best.t0; c.score += 0.8 + best.n / 30; }
  }
  const keep = (f: Frame, keys: Set<string>) => { const a: Record<string, any[]> = {}; for (const k of keys) if (f.a[k]) a[k] = f.a[k].slice(); return { t: f.t, a }; };
  const posOf = (k: string) => { const f = R.ring[R.ring.length - 1], p = f && f.a[k]; return p ? new T.Vector3(p[0], p[1], p[2]) : null; };
  // (a 0..1 tiebreak from a string: the same on every machine, unlike Math.random)
  const jitter = (str: string) => { let h = 2166136261; for (const ch of String(str)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619); return (h >>> 0) / 4294967296; };
  // something worth showing: the seconds before it (and the next few) of everyone near it become a clip
  function clip(kind: HlClipKind, a: string | null, v: string, fl: HlFlags) {
    const g = ReplayEnv.Game!;
    if (g.phase !== 'level' || g.hub) return;
    const c0 = posOf(v) || posOf(a!) || new T.Vector3();
    const keys = new Set([a, v].filter(Boolean) as string[]);
    const last = R.ring[R.ring.length - 1];
    if (last) for (const [k, p] of Object.entries(last.a)) if (Math.hypot(p[0] - c0.x, p[2] - c0.z) < NEAR) keys.add(k);
    // (the 5 s before; a breach, from just before the door went in: up to 5 s before the kill, and its kick)
    const kick = fl.br ? R.doors.filter((d) => d.kicked && d.t <= R.t).pop() : null, from = Math.min(R.t - PRE, kick ? kick.t - 1.5 : Infinity) - 0.3;
    const c = { kind, t: R.t, a: a as string, v, fl, keys, frames: R.ring.filter((f) => f.t >= from).map((f) => keep(f, keys)), shots: R.shots.filter((s) => s.t >= from && near(s, c0)), doors: R.doors.filter((d) => d.t >= from), end: R.t + POST, at: c0, n: 0 } as Clip;
    c.doorInit = doorsThen(c.frames.length ? c.frames[0].t : R.t);
    // the officers' guns and kit as they are now (a replay shows what they had then, not what they carry later)
    c.guns = {}; c.kits = {};
    for (const k of keys) { const A = R.actors.get(k); if (A && A.kind === 'p') { c.guns[k] = A.gun; c.kits[k] = A.kt ? Object.assign({}, A.kt) : null; } }
    c.score = (kind === 'kill' ? 1 : kind === 'arrest' ? 1.4 : kind === 'saved' ? 1.2 + 0.3 * (fl.n || 1) : 1.6) + (fl.hs ? 1 : 0) + (fl.ap ? 0.8 : 0) + (fl.br ? 1.2 : 0) + (fl.sur ? 0.5 : 0) + (fl.ws ? 0.6 : 0) + (fl.why ? 1.5 : 0) + jitter(kind + a + v) * 0.3;
    if (kind === 'kill') counted(c);
    if (kind === 'down') stat(v).downs++;
    if (kind === 'arrest') stat(a!).arrests++;
    R.clips.push(c); R.open.push(c);
    if (R.clips.length > MAX) { const drop = R.clips.filter((x) => !R.open.includes(x) && !x.inSeq).sort((x, y) => x.score - y.score)[0]; if (drop) R.clips.splice(R.clips.indexOf(drop), 1); }
    return c;
  }
  // A kill sequence: an officer's kills each within STREAK s of the last become one clip as well (from the first kill's
  // clip, its frames carried on from the ring), the kills in it shown in it rather than on their own
  const STREAK = 6, LONG = 25; // (a long shot: 25 m or more, which the open levels give, the festival's most of all)
  function streak(c: Clip) {
    const k = c.a, s = R.streaks.get(k);
    if (!s || R.t - s.last > STREAK) { R.streaks.set(k, { kills: [c], last: R.t, seq: null }); return; }
    s.kills.push(c); s.last = R.t;
    let q = s.seq;
    if (!q) {
      const c1 = s.kills[0];
      q = s.seq = { kind: 'seq', t: c1.t, a: k, v: c1.v, fl: { multi: 0 }, kills: [], keys: new Set(c1.keys), frames: c1.frames.slice(), shots: c1.shots.slice(), doors: c1.doors.slice(), doorInit: c1.doorInit, end: 0, at: c1.at, n: 0, guns: Object.assign({}, c1.guns), kits: Object.assign({}, c1.kits), score: 0 };
      q.kills.push({ v: c1.v, t: c1.t, fl: c1.fl, clip: c1 }); c1.inSeq = q;
      R.clips.push(q);
    }
    q.kills.push({ v: c.v, t: c.t, fl: c.fl, clip: c }); c.inSeq = q;
    for (const key of c.keys) q.keys.add(key);
    // the frames since it last recorded (it may have closed: kills up to six seconds apart, clips run three after),
    // and the rounds and doors it hasn't got
    const lastT = q.frames.length ? q.frames[q.frames.length - 1].t : -1;
    for (const f of R.ring) if (f.t > lastT) q.frames.push(keep(f, q.keys));
    const has = new Set(q.shots); for (const x of c.shots) if (!has.has(x)) q.shots.push(x); q.shots.sort((x, y) => x.t - y.t);
    const hd = new Set(q.doors); for (const x of c.doors) if (!hd.has(x)) q.doors.push(x); q.doors.sort((x, y) => x.t - y.t);
    q.fl.multi = q.kills.length; q.at = c.at; q.end = R.t + POST; q.v = c.v; q.score = 3 + q.kills.length;
    if (!R.open.includes(q)) R.open.push(q);
  }
  // every door's state at clip time t0: as they are now, with the door events since then undone (a door's first event
  // after t0 says what it became, so before it, it was the other way)
  function doorsThen(t0: number) {
    const map = ReplayEnv.Game!.map, out: Record<string, any> = {};
    if (!map || !map.doors) return out;
    map.doors.forEach((d, i: number) => { out[i] = !!d.open; });
    for (let j = R.doors.length - 1; j >= 0 && R.doors[j].t >= t0; j--) out[R.doors[j].i] = !R.doors[j].open;
    for (const q of R.doors) if (q.fall && q.t < t0) out['f' + q.i] = q.fall; // (already down)
    return out;
  }
  const near = (s: Shot, c: XYZ) => Math.hypot(s.f[0] - c.x, s.f[2] - c.z) < NEAR + 10 || Math.hypot(s.to[0] - c.x, s.to[2] - c.z) < NEAR;
  // a round fired (by an actor key): where from, where to, the gun; a shotgun's, every pellet's end (tos: [[x, y, z]],
  // from the shooter; a suspect's, the host sends only one, so the rest are spread round it by the gun's choke)
  function shot(a: string, f: XYZ, to: XYZ, code: string, am: string, tos: XYZ[], sid: number) {
    if (ReplayEnv.Game!.phase !== 'level' || ReplayEnv.Game!.hub) return;
    const s: any = { t: R.t, a, f: [f.x, f.y, f.z], to: [to.x, to.y, to.z], code, am, sid };
    if (Array.isArray(tos) && tos.length > 1) s.tos = tos.map((p) => (Array.isArray(p) ? p.slice(0, 3) : [p.x, p.y, p.z]));
    else { const def = defOf(code); if (def && def.pellets > 1) s.tos = spread(s.f, s.to, def.pellets, def.choke || 3, G_U.rng(((sid | 0) ^ 0x5be11e7) >>> 0)); } // (by the shot's id: the same spread on every machine)
    R.shots.push(s);
    if (a[0] === 'p' && code) { // (an officer's rounds, by gun and load: for the gear room)
      let m = R.fired.get(a); if (!m) R.fired.set(a, (m = new Map()));
      const e = m.get(code) || { n: 0, am: {} }; e.n++; if (am) e.am[am] = (e.am[am] || 0) + 1; m.set(code, e);
    }
    for (const c of R.open) if (near(s, c.at)) c.shots.push(s);
  }
  // Where a round really went, now it's done (its shooter's machine worked it out: js/player.ts roundDone), on to its shot: i, which
  // of the shot's rounds (a shotgun's pellets).
  function roundPath(a: string, sid: number, i: number, path: ShotPath): Shot | void {
    for (let j = R.shots.length - 1; j >= 0; j--) {
      const s = R.shots[j];
      if (s.a !== a || s.sid !== sid) continue;
      (s.paths = s.paths || [])[i] = path;
      if (!s.tos && path.p.length > 1) s.to = path.p[path.p.length - 1].slice(0, 3);
      return s;
    }
  }
  const pathOf = (sh: Shot) => sh.path || (sh.paths && sh.paths[0]) || null;
  // the shot as far as it went into someone (hit h of its path q), and a few centimetres in
  function pathTo(sh: Shot, q: ShotPath, h: number[]) {
    const P0 = q.p.slice(0, h[0] + 1), a = P0[h[0]], into = [a[0] + h[4] * 0.05, a[1] + h[5] * 0.05, a[2] + h[6] * 0.05, a[3]];
    P0.push(into);
    return Object.assign({}, sh, { path: { p: P0, ev: q.ev.filter((e: any[]) => e[0] <= h[0]), hit: [h] }, to: into.slice(0, 3), tos: undefined, paths: undefined, fl: undefined, _pel: undefined });
  }
  // a pane shot out
  function glass(id: number) { if (ReplayEnv.Game!.phase === 'level' && !ReplayEnv.Game!.hub) R.glass.push({ t: R.t, id }); }
  // (a pane fractured, and where: p)
  function crack(id: number, p: XYZ) { if (ReplayEnv.Game!.phase === 'level' && !ReplayEnv.Game!.hub) R.glass.push({ t: R.t, id, p: [p.x, p.y, p.z] }); }
  // pellets round one end: a cone of the choke's half-angle (degrees), denser in the middle, as the guns throw them
  function spread(f: number[], to: number[], n: number, choke: number, rnd: () => number = Math.random) {
    const F0 = new T.Vector3(...f), d = new T.Vector3(...to).sub(F0), len = d.length(); d.divideScalar(len || 1);
    const a = Math.abs(d.y) < 0.9 ? new T.Vector3(0, 1, 0) : new T.Vector3(1, 0, 0), r = new T.Vector3().crossVectors(d, a).normalize(), u = new T.Vector3().crossVectors(r, d), k = Math.tan(choke * Math.PI / 180), out = [to.slice()];
    for (let i = 1; i < n; i++) { const th = rnd() * Math.PI * 2, rr = k * Math.min(1.6, Math.sqrt(-2 * Math.log(1 - rnd())) * 0.6), e = d.clone().addScaledVector(r, Math.cos(th) * rr).addScaledVector(u, Math.sin(th) * rr).normalize().multiplyScalar(len).add(F0); out.push([e.x, e.y, e.z]); }
    return out;
  }
  // How near a round's path (f to to) comes to someone standing at pos (the line up their middle, shin to crown): the
  // distance, and how far along the path that is (metres). Its recorded end is where the walls would stop it, worked
  // out as it was fired, so a round that hit someone runs on past them: this finds where it met them.
  function nearBody(f: number[], to: number[], pos: XYZ) {
    const F0 = new T.Vector3(...f), d = new T.Vector3(...to).sub(F0), len = d.length(); d.divideScalar(len || 1);
    let best = { dist: 1e9, x: len };
    const n = Math.min(1500, Math.ceil(len / 0.03));
    for (let i = 0; i <= n; i++) {
      const x = len * i / n, p = F0.clone().addScaledVector(d, x), y = G_U.clamp(p.y, pos.y + 0.15, pos.y + 1.75), dist = Math.hypot(p.x - pos.x, p.y - y, p.z - pos.z);
      if (dist < best.dist) best = { dist, x };
    }
    return best;
  }
  // a shot's projectiles: its pellets (each a shot of its own, sharing its time, shooter, gun and muzzle), or just it
  function pelletsOf(sh: Shot) {
    if (!sh.tos) return [sh];
    if (!sh._pel) sh._pel = sh.tos.map((to: number[], i: number) => { const path = sh.paths && sh.paths[i]; return { t: sh.t, a: sh.a, f: sh.f, to: path && path.p.length > 1 ? path.p[path.p.length - 1].slice(0, 3) : to, code: sh.code, am: sh.am, of: sh, path }; });
    return sh._pel;
  }
  // (fall: shot off its hinges, as js/damage.ts fall takes it)
  function door(i: number, open: boolean, kicked: boolean, fall?: boolean) {
    if (ReplayEnv.Game!.phase !== 'level' || ReplayEnv.Game!.hub) return;
    const d = { t: R.t, i, open: !!open, kicked: !!kicked, fall };
    R.doors.push(d);
    for (const c of R.open) c.doors.push(d);
  }
  // a suspect's round hit an officer (who's down next is who did it)
  function hitBy(tg: string, e: number | string) { R.lastHit.set(tg, 'e' + e); }
  // a kill's number and the killer's tallies
  function counted(c: Clip) { c.n = ++R.killN; const s = stat(c.a), fl = c.fl; if (fl.why) s.fouls++; else { s.kills++; if (fl.hs) s.hs++; if (fl.br) s.breach++; } }
  // A suspect incapacitated counts there and then, the same as a kill (js/server.ts incapacitate), and its clip is cut
  // then: down for good, the round that put them down; down from the blood loss, long after the last round (bo), the
  // bleed-out camera, on them going down. Whatever comes after (dying, finished off, cuffed where they lie) is neither
  // counted again nor shown. A suspect who bleeds to death on their feet is incapacitated by it: the bleed-out camera.
  const tally = (by: string, m: HlKillMsg) => { if (!by || ReplayEnv.Game!.phase !== 'level' || ReplayEnv.Game!.hub) return; const s = stat(by); if (m.why) s.fouls++; else { s.kills++; if (m.h) s.hs++; if (m.br) s.breach++; } };
  const clipOf = (e: number | string) => R.clips.find((x) => x.kind === 'kill' && (x.v === 'e' + e || (x.vs && x.vs.some((q) => q.v === 'e' + e))));
  function suspectDown(m: HlKillMsg) {
    if (nadeKill(m)) return;
    const c = clip('kill', 'p' + m.by, 'e' + m.e, { hs: !!m.h, why: m.why || null, sur: !!m.sur, ws: !!m.ws, br: !!m.br, o: m.o || null, ty: m.ty, d: m.d || 0, bo: !!m.bo, bt: m.bt || 0, hd: m.hd! > 0, ap: !!m.ap });
    if (c && m.hd! > 0) c.t -= Math.min(4, m.hd!);
    blinded(c, m);
    if (c && !c.fl.why && !c.fl.bo) streak(c);
  }
  // ---------------------------------------------------------------- grenades
  // A grenade thrown (js/player.ts throwHeld, and everyone else's from the host: js/game.ts 'nade'): kept a few seconds, for the burst it
  // becomes (boom) to find. a: whose ('p' or 'e' and their id, or null)
  function nade(a: string | null, p: XYZ, v: XYZ, fuse: number, kind: string) {
    if (ReplayEnv.Game!.phase !== 'level' || ReplayEnv.Game!.hub) return;
    const n: HlNade = { t: R.t, a, p: [p.x, p.y, p.z], v: [v.x, v.y, v.z], fuse, kind: kind === 'flash' || kind === 'tb' || kind === 'sticky' ? kind : 'frag' };
    // its flight, worked out now against the level as it is (its doors as they are) and kept with it: the broadcast, the video's worker
    // (which has no js/views.ts to work it out) and every machine draw the same arc. Every other point of it, to a centimetre. (A sticky's:
    // to the wall it'll hold to, its fuse from there: put right if it held to someone first, stick)
    try {
      const P0 = new T.Vector3(p.x, p.y, p.z), V0 = new T.Vector3(v.x, v.y, v.z), sticky = n.kind === 'sticky';
      const pts = sticky ? Sim.predictSticky(P0, V0, ReplayEnv.Game!.map, Sim.STICKY.MAX_FLY) : ReplayEnv.Views!.predictNade(P0, V0, fuse, ReplayEnv.Game!.map), r = (x: number) => Math.round(x * 100) / 100;
      n.arc = pts.filter((q, i) => i % 2 === 0 || i === pts.length - 1).map((q) => [r(q.x), r(q.y), r(q.z)]);
      if (sticky) { n.fly = (pts.length - 1) / 60; n.fuse = n.fly + Sim.STICKY.FUSE; }
    } catch (e) { /* worked out when it's played, then */ }
    R.nades.push(n);
  }
  // Where a sticky held (js/views.ts stickStep, the thrower's; stuckAt, everyone else's from their word): its throw's arc cut there, after
  // fly seconds in the air, and its fuse from then. a: whose; the latest of theirs not yet held.
  function stick(a: string | null, at: XYZ, fly: number) {
    if (ReplayEnv.Game!.phase !== 'level' || ReplayEnv.Game!.hub) return;
    for (let i = R.nades.length - 1; i >= 0; i--) {
      const n = R.nades[i]; if (n.kind !== 'sticky' || n.held || (a && n.a && n.a !== a)) continue;
      const r = (x: number) => Math.round(x * 100) / 100, k = Math.max(1, Math.round(fly * 30));
      n.arc = (n.arc || [n.p.slice()]).slice(0, k).concat([[r(at.x), r(at.y), r(at.z)]]);
      n.fly = fly; n.fuse = fly + Sim.STICKY.FUSE; n.held = true;
      return;
    }
  }
  // the throw that went off at p: the latest of that kind (and thrower, if known) whose fuse has burnt, its arc ending within 2 m of it
  function throwOf(a: string | null, p: number[], kind: string) {
    for (let i = R.nades.length - 1; i >= 0; i--) {
      const n = R.nades[i], age = R.t - n.t;
      if (n.kind !== kind || (a && n.a && n.a !== a) || age < n.fuse - 0.6 || age > n.fuse + 1.5) continue;
      const e = n.arc && n.arc.length ? n.arc[n.arc.length - 1] : (() => { const q = ReplayEnv.Views!.predictNade(new T.Vector3(...(n.p as [number, number, number])), new T.Vector3(...(n.v as [number, number, number])), n.fuse, ReplayEnv.Game!.map); const l = q[q.length - 1]; return [l.x, l.y, l.z]; })();
      if (Math.hypot(e[0] - p[0], e[1] - p[1], e[2] - p[2]) < 2) return n;
    }
    return null;
  }
  // A frag grenade went off (js/game.ts onBoom: every machine; the thrower's own as it goes off, js/player.ts explode), or a thermobaric
  // (kind 'tb': js/player.ts thermobaric): by its seed, which is what the hits it does (js/player.ts flushHits gr) and the kills they make
  // (js/server.ts kill gr) name it by, so a thermobaric's kills are one moment a grenade as a frag's are. The same burst told twice (the
  // thrower's, then the host's echo) is the one.
  function boom(a: string | null, p: XYZ, s: number, kind = 'frag') {
    if (ReplayEnv.Game!.phase !== 'level' || ReplayEnv.Game!.hub || !s) return;
    let b = R.booms.get(s);
    if (!b) R.booms.set(s, (b = { t: R.t, a, p: [p.x, p.y, p.z], s, nade: null, paths: [], kind }));
    else if (b.t < 0) { b.t = R.t; b.p = [p.x, p.y, p.z]; }
    b.kind = kind;
    // a thermobaric's fireball, the room it filled as it was then (its doors open or shut then): kept with it, so the replay shows that
    // room filling, on every machine and in the video (whose worker has no js/player.ts to work it out)
    if (kind === 'tb' && !b.cells && ReplayEnv.Me && ReplayEnv.Me.tbModel && ReplayEnv.Game!.map) {
      try {
        const M = ReplayEnv.Me.tbModel(ReplayEnv.Game!.map, new T.Vector3(p.x, p.y, p.z)), W = ReplayEnv.Game!.map.W, TS = Level.TS, cells: number[][] = [];
        for (let i = 0; i < M.cloud && cells.length < 60; i += 2) { const c = M.fill.order[i]; cells.push([((c % W) + 0.5) * TS, ((c / W | 0) + 0.5) * TS, M.fill.d[i]]); }
        b.cells = cells;
      } catch (e) { /* worked out when it's played, then */ }
    }
    if (!b.a) b.a = a;
    if (!b.nade) b.nade = throwOf(b.a, b.p, kind);
  }
  // The paths of a burst's chips that went into someone (js/player.ts fragDone, sent on to the squad: js/game.ts 'npath'), at most 48
  function fragPaths(s: number, ps: ShotPath[]) {
    if (ReplayEnv.Game!.phase !== 'level' || ReplayEnv.Game!.hub || !s || !Array.isArray(ps)) return;
    let b = R.booms.get(s);
    if (!b) R.booms.set(s, (b = { t: -1, a: null, p: ps[0] && Array.isArray(ps[0].p) && ps[0].p[0] ? ps[0].p[0].slice(0, 3) : [0, 0, 0], s, nade: null, paths: [] })); // (its boom yet to come: when, from that)
    for (const q of ps) if (b.paths.length < 48 && q && Array.isArray(q.p) && q.p.length > 1 && Array.isArray(q.hit)) b.paths.push({ p: q.p, ev: [], hit: q.hit } as ShotPath);
  }
  // A kill (or a suspect down) by a frag grenade's chips or blast (gr: its seed): one clip for the burst, however many it killed. The first
  // makes it (from the burst's thrower); the rest are added to it as they come in (the kill messages come a frame or two apart), each
  // counted, its frames carried on, and the clip a multi-kill (fl.multi) once there are two. True when it was one.
  function nadeKill(m: HlKillMsg) {
    const s = m.gr, b = s ? R.booms.get(s) : null, v = 'e' + m.e;
    if (!b || ReplayEnv.Game!.phase !== 'level' || ReplayEnv.Game!.hub) return false;
    const by = b.a || 'p' + m.by, d = b.t >= 0 && R.t - b.t < 1.5 ? b.t + 0.004 : R.t; // (dead as the chips get there: they take milliseconds)
    let c = R.clips.find((x) => x.boom === b);
    if (c) {
      if (c.vs!.some((x) => x.v === v)) return true;
      c.vs!.push({ v, d }); c.fl.multi = c.vs!.length; c.score += 1.5;
      const pv = posOf(v), last = R.ring[R.ring.length - 1];
      c.keys.add(v); if (pv && last) for (const [k, p] of Object.entries(last.a)) if (Math.hypot(p[0] - pv.x, p[2] - pv.z) < NEAR) c.keys.add(k);
      const lastT = c.frames.length ? c.frames[c.frames.length - 1].t : -1; // (its frames for whoever's new in it: from the ring)
      for (const f of c.frames) { const g = R.ring.find((x) => x.t === f.t); if (g) for (const k of c.keys) if (!f.a[k] && g.a[k]) f.a[k] = g.a[k].slice(); }
      for (const f of R.ring) if (f.t > lastT) c.frames.push(keep(f, c.keys));
      c.n = ++R.killN; const st = stat(c.a); if (m.why) st.fouls++; else st.kills++; if (m.h) st.hs++;
      c.end = Math.max(c.end, R.t + POST); if (!R.open.includes(c)) R.open.push(c);
      return true;
    }
    c = clip('kill', by, v, { why: m.why || null, sur: !!m.sur, ws: !!m.ws, o: m.o || null, ty: m.ty, d: m.d || 0, gr: s });
    if (!c) return true;
    c.boom = b; c.vs = [{ v, d }]; c.score += 2;
    blinded(c, m);
    return true;
  }
  // A flashbang went off (the host's word, js/game.ts onFlash: n, its number; by, whose): kept, as a clip of its own (not one to show by
  // itself: the seconds before it and the couple after, of everyone near), for the kills of those it blinded to open with
  function flash(m: { p: number[]; n?: number; by?: string | null }) {
    if (ReplayEnv.Game!.phase !== 'level' || ReplayEnv.Game!.hub || !m.n || !Array.isArray(m.p) || R.flashes.has(m.n)) return;
    const p = new T.Vector3(m.p[0], m.p[1], m.p[2]), a = m.by ? 'p' + m.by : null, keys = new Set<string>(a ? [a] : []), from = R.t - 1.6, last = R.ring[R.ring.length - 1];
    if (last) for (const [j, q] of Object.entries(last.a)) if (Math.hypot(q[0] - p.x, q[2] - p.z) < NEAR) keys.add(j);
    const fx: HlFlashFx = { t: R.t, a, p: m.p.slice(0, 3), n: m.n, nade: throwOf(a, m.p, 'flash') };
    const c = { kind: 'flash', t: R.t, a, v: null, fl: {}, keys, frames: R.ring.filter((f) => f.t >= from).map((f) => keep(f, keys)), shots: R.shots.filter((x) => x.t >= from && near(x, p)), doors: R.doors.filter((d) => d.t >= from), end: R.t + 2.5, at: p, n: 0, guns: {}, kits: {}, kills: [], score: 0, fx } as unknown as Clip;
    c.doorInit = doorsThen(c.frames.length ? c.frames[0].t : R.t);
    for (const j of keys) { const A = R.actors.get(j); if (A && A.kind === 'p') { c.guns[j] = A.gun; c.kits[j] = A.kt ? Object.assign({}, A.kt) : null; } }
    R.flashes.set(m.n, c); R.open.push(c);
  }
  // a kill of someone a flashbang had blinded (fb: its number, js/server.ts): the bang's clip, to show first
  function blinded(c: Clip | undefined, m: HlKillMsg) { const f = m.fb && R.flashes.get(m.fb); if (c && f) { c.flash = f; c.fl.fb = m.fb; c.score += 1; } }
  // An officer's armour stopped rounds and they stayed up (js/player.ts applyWounds, through the host): a clip of the save,
  // the suspect who fired it to them; rounds in quick succession are the one save (n: how many it stopped). Their
  // going down a moment later takes it back (tick).
  function saved(m: { id: string; n: number }) {
    const k = 'p' + m.id, n = Math.max(1, m.n | 0), c = R.open.find((x) => x.kind === 'saved' && x.v === k && R.t - x.t < 3);
    if (c) { c.fl.n! += n; c.score += 0.3 * n; c.end = R.t + POST; c.t = R.t; return; }
    clip('saved', R.lastHit.get(m.id) || null, k, { n });
  }
  // (incapacitated with no round to show, more than 4 s after the last hit: the tally only)
  function incap(m: HlKillMsg) { if (!clipOf(m.e)) tally((m.by && 'p' + m.by) as string, m); }
  function kill(m: HlKillMsg) {
    if (m.inc) return; // (down already: counted, and shown, then)
    if (!m.bo && nadeKill(m)) return;
    const c = clip('kill', 'p' + m.by, 'e' + m.e, { hs: !!m.h, why: m.why || null, sur: !!m.sur, ws: !!m.ws, br: !!m.br, o: m.o || null, ty: m.ty, d: m.d || 0, bo: !!m.bo, bt: m.bt || 0, hd: !!m.hd, ap: !!m.ap });
    if (c && m.hd! > 0) c.t -= Math.min(4, m.hd!); // (through the heart: down at the round, dead a moment later)
    if (!m.bo) blinded(c, m);
    if (c && !c.fl.why && !c.fl.bo) streak(c);
  }
  // an officer cuffed a suspect, alive: a clip of it (the feel-good segment). (Cuffed where they lay, down: already
  // counted, incapacitated, with the round that put them down: nothing more.)
  function arrest(m: HlKillMsg) {
    if (m.dn) return;
    const c = clip('arrest', 'p' + m.by, 'e' + m.e, { ty: m.ty }), s = R.surs.get('e' + m.e);
    if (c && s && c.t - s.t > 4) { s.a = c.a; s.n = c.n; c.sur = s; } // (their hands went up a while before: that first)
  }
  // a weapon's definition from its code (a build's code, or a plain weapon id), or null
  function defOf(code: string | null | undefined) { if (!code) return null; try { return WEAPONS[code] || Gunsmith.fromCode(code); } catch (e) { return null; } }

  // ================================================================ the kept level
  const P: PState = { map: null, level: null, tvs: [], seg: -1, st: 0, prog: [], rigs: new Map(), fx: [], drops: [], marks: [], rt: null, cv: null, g: null, ov: null, scene: null, cam: null, xs: null, frameT: 0, ready: false, au: null } as unknown as PState;
  // the level just left: its map (for sight lines) and its meshes, taken out of the scene before the hangar's go in
  function take(map: LvMap, nodes: THREE.Object3D[]) {
    drop();
    for (const c of R.open) closed(c); R.open = []; // (clips cut short by the level ending)
    if (!map || !nodes || !nodes.length || !R.clips.length && !R.stats.size) { disposeNodes(nodes); return; }
    P.map = map; P.level = new T.Group(); for (const n of nodes) P.level.add(n);
    P.gen = { seed: map.seed, level: map.level, th: THEMES.indexOf(map.theme), night: !!map.night }; // (to build it again: js/exportworker.ts; a night level's lights out as they were)
    P.clips = R.clips.slice().sort((a, b) => a.t - b.t); P.stats = new Map(R.stats); P.actors = new Map(R.actors); P.levelN = R.level; P.theme = R.theme;
    P.fired = new Map(R.fired); P.kgun = new Map(R.kgun); P.glass = R.glass.slice();
  }
  function disposeNodes(nodes: THREE.Object3D[]) { for (const n of nodes || []) n.traverse((c: any) => { if (c.isBatchedMesh && c._matricesTexture) c.dispose(); if (c.geometry) c.geometry.dispose(); if (c.material) (Array.isArray(c.material) ? c.material : [c.material]).forEach((m: any) => { if (m.map) m.map.dispose(); m.dispose(); }); }); }
  function drop() {
    if (P.level) { disposeNodes(P.level.children.slice()); P.level = null; }
    P.map = null as unknown as LvMap; P.clips = []; clearRigs();
  }

  // ================================================================ the TVs
  // Mounted on the hangar's walls (hall coordinates: js/hangar.ts), each a bezel, a glowing screen and a little shelf
  // of LEDs: the same picture on all of them.
  const TVS: any[] = [
    [49.94, 2.45, 20, -Math.PI / 2, 4.4], // the lounge's big screen: on the east wall, facing the sofas (js/hangar.ts LOUNGE)
    // the range: the yard side of the hall's north wall behind the rifle firing line (east of the IPSC course's board and
    // spectator screens, x 11..22: js/course.ts), the yard's east wall, and its west wall by the course
    [25.2, 2.7, -0.06, Math.PI, 2.6], [31.4, 2.7, -0.06, Math.PI, 2.6], [35.94, 2.6, -3, -Math.PI / 2, 2.2], [2.06, 2.5, -3, Math.PI / 2, 2.0],
  ];
  // and a small one in the helicopter, hung from the cabin roof and tipped down to the bench, to watch while the squad's getting in: muted
  // ([eyes' height, how far off they are], the roof it hangs from; js/hangar.ts helicopter)
  const cabinTv = (H: { x: number; z: number }) => [H.x - 0.05, 2.02, H.z - 0.55, 0, 0.72, { eye: [1.55, 1.4], roof: 2.45 }];
  // (the hangar's are its baked scene's anchors a_tv_<i>: these, written there by its bake, js/hangar.ts fixtures)
  function mount(root: THREE.Object3D, helpers: { addTarget?: (t: HangarTarget) => HangarTarget; at?: (kind: string, i?: number) => THREE.Object3D } | null) {
    unmount();
    if (!P.level) return;
    
    P.rt = new T.WebGLRenderTarget(640, 360, { samples: 2 });
    P.cv = document.createElement('canvas'); P.cv.width = W; P.cv.height = H; P.g = P.cv.getContext('2d')!;
    P.ov = Dyn.tex(new T.CanvasTexture(P.cv)); P.ov.minFilter = T.LinearFilter;
    const mat = new T.ShaderMaterial({ toneMapped: false, uniforms: { sc: { value: P.rt.texture }, ov: { value: P.ov }, live: { value: 0 }, time: { value: 0 } },
      vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: TONE + `uniform sampler2D sc; uniform sampler2D ov; uniform float live; uniform float time; varying vec2 vUv;
        void main(){ vec3 c = bpTone(texture2D(sc, vUv).rgb) * live; vec4 o = texture2D(ov, vUv); c = mix(c, o.rgb, o.a);
          c *= 0.93 + 0.07 * sin(vUv.y * 900.0 + time * 3.0); vec2 d = vUv - 0.5; c *= 1.0 - dot(d, d) * 0.6; gl_FragColor = linearToOutputTexel(vec4(c * 1.08, 1.0)); }` });
    P.mat = mat; mat.userData.bevy = 'tv'; // (?gfx=bevy: wasm/bevyrender/src/sh.wesl's tv program, js/bevyview.ts)
    const dark = new T.MeshStandardMaterial({ color: 0x0c0d0f, roughness: 0.4, metalness: 0.3 }), steel = new T.MeshStandardMaterial({ color: 0x3a3e44, roughness: 0.5, metalness: 0.6 });
    const at = helpers && helpers.at, tvs = at ? TVS.map((_, i) => { const a = at('tv', i); return [a.position.x, a.position.y, a.position.z, (a.userData.ry as number) || 0, a.userData.w as number]; }) : TVS;
    for (const [x, y, z, ry, w, cab] of tvs.concat([cabinTv(ReplayEnv.Hangar!.HELI)])) {
      // tipped forward to face the eyes (1.6 m up) of someone standing about one and a third of its widths out, where it's
      // best watched: hinged at its bottom edge against the wall, its top held out by a strut
      const h = w * 9 / 16, tilt = cab ? Math.atan2(y - cab.eye[0], cab.eye[1]) : Math.atan2(y - 1.6, w * 1.33), g = new T.Group(), out = (h + 0.1) * Math.sin(tilt), top = y - h / 2 - 0.05 + (h + 0.1) * Math.cos(tilt);
      g.position.set(x, y - h / 2 - 0.05, z); g.rotation.set(tilt, ry, 0, 'YXZ'); root.add(g);
      const brk = new T.Mesh(cab ? new T.BoxGeometry(0.04, cab.roof - top + 0.02, 0.04) : new T.BoxGeometry(w * 0.5, 0.05, out + 0.02), steel); // (in the cabin, a drop rod from the roof)
      if (cab) brk.position.set(x, (top + cab.roof) / 2, z + out); else { brk.position.set(x, top - 0.08, z); brk.rotation.y = ry; brk.translateZ((out + 0.02) / 2); }
      root.add(brk);
      const body = new T.Group(); body.position.y = h / 2 + 0.05; g.add(body);
      const bez = new T.Mesh(new T.BoxGeometry(w + 0.1, h + 0.1, 0.07), dark); bez.position.z = 0.035; body.add(bez);
      const scr = new T.Mesh(new T.PlaneGeometry(w, h), mat); scr.position.z = 0.072; body.add(scr);
      const led = new T.Mesh(new T.BoxGeometry(0.05, 0.02, 0.01), new T.MeshBasicMaterial({ color: 0xff2020 })); led.position.set(w / 2 - 0.08, -h / 2 - 0.035, 0.075); body.add(led);
      P.tvs.push({ g, brk, scr, w, h, led, cab: !!cab });
      // F at it: the broadcast saved as a recording, a .zip the main menu makes the video from (exportPack; the box
      // round the screen, in the hall's coordinates, for js/hangar.ts aim)
      if (VIDEO_EXPORT && helpers && helpers.addTarget && !cab) {
        const ax = Math.abs(Math.cos(ry)) > 0.5, hw = w / 2 + 0.1, fz = Math.cos(ry) * 0.5, fx = Math.sin(ry) * 0.5;
        helpers.addTarget({ id: 'tv' + P.tvs.length, kind: 'pos', reach: 7, label: 'the highlights',
          box: ax ? [x - hw, y - h / 2 - 0.1, Math.min(z, z + fz), x + hw, y + h / 2 + 0.1, Math.max(z, z + fz)] : [Math.min(x, x + fx), y - h / 2 - 0.1, z - hw, Math.max(x, x + fx), y + h / 2 + 0.1, z + hw],
          run: () => exportPack(),
          get runText() { return P.packing ? 'save the highlights (saving...)' : 'save the highlights (a .zip: make the video from it on the main menu)'; } });
      }
    }
    stage();
    P.prog = program(); P.seg = -1; P.st = 0; P.ready = true; P.time = 0;
    audio(true);
    next();
  }
  // the replay set: the old level, lit like a TV studio would (its own lamps' light grid is the hangar's now)
  function stage() {
    P.scene = new T.Scene(); P.scene.background = new T.Color(0x1a2028);
    P.scene.add(P.level!);
    P.scene.add(new T.HemisphereLight(0xe8f0ff, 0x4a4038, Math.PI * 1.05));
    const dl = new T.DirectionalLight(0xffffff, Math.PI * 0.55); dl.position.set(0.4, 1, 0.3); P.scene.add(dl);
    P.cam = new T.PerspectiveCamera(60, 16 / 9, 0.05, 200);
    P.scene.add(P.fxRoot = new T.Group());
    P.debris = Scars.debris(P.scene, (x: number, z: number, y: number) => floorAt(x, z, y));
    buildXray();
  }
  function unmount() {
    for (const tv of P.tvs) { if (tv.g.parent) tv.g.parent.remove(tv.g); if (tv.brk.parent) tv.brk.parent.remove(tv.brk); }
    P.tvs = []; P.ready = false; clearRigs();
    if (P.scene && P.level) P.scene.remove(P.level);
    if (P.rt) { P.rt.dispose(); P.rt = null; }
    audio(false);
  }

  // ================================================================ the recording, and the video
  // F at a TV: the broadcast saved as a .zip of what it's made from (exportPack): the level's seed (it's built again
  // from it), the clips (everyone's every move, the rounds, the doors), the stats, the running order as the TVs cut it
  // (its adverts' pictures with it) and the stickers on the officers' guns; a few hundred kB. The main menu's "Render
  // highlights video" takes one and makes the video (renderPack): every frame rendered off screen in a worker
  // (js/exportworker.ts: its own renderer on an OffscreenCanvas, as fast as the machine goes; 30 frames a second of
  // video), encoded by the browser's own encoder (WebCodecs), the studio audience rendered offline beside it (an
  // OfflineAudioContext, the same sounds at the same moments) and encoded as Opus, the two put in a WebM (writeWebm).
  // Made there rather than in the hangar: the game isn't running beside it, so it has the memory to itself.
  const FPS = 30, PACK_V = 1;
  // The video's export is broken for now (its worker stalls partway through a video): the main menu's "Render highlights video" is
  // hidden (index.html .hl-row) and the TVs don't offer to save a recording, which is only for that. True brings both back.
  const VIDEO_EXPORT = false;
  const yieldNow = () => new Promise<void>((r) => { const ch = new MessageChannel(); ch.port1.onmessage = () => r(); ch.port2.postMessage(0); }); // (not throttled in a background tab, as a timer is)
  async function videoCodec() {
    // (VP8 first, in its realtime mode: about 3.5 ms a frame here; VP9 left to take its time, 300)
    for (const [id, codec] of [['V_VP8', 'vp8'], ['V_VP9', 'vp09.00.31.08']]) {
      const cfg: any = { codec, width: W, height: H, bitrate: 2.5e6, framerate: FPS, latencyMode: 'realtime' }; // (plenty at 960x540)
      try { if ((await VideoEncoder.isConfigSupported(cfg)).supported) return { id, cfg }; } catch (e) { /* not this one */ }
    }
    return null;
  }
  const canWorker = () => !!(window.Worker && window.OffscreenCanvas && window.VideoEncoder && window.VideoFrame);
  const say = (t: string) => { if (ReplayEnv.HUD) ReplayEnv.HUD.toast('HIGHLIGHTS', t, 3); };
  function save(blob: Blob, name: string) {
    const url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = name; document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  const packName = () => `breach-protocol-level-${P.levelN}-highlights`;
  // ---------------------------------------------------------------- the .zip
  // what the broadcast's made from, as plain data: the adverts' pictures as their data URLs, the store's stock as it is now
  function packData() {
    const prog = [];
    for (const s of P.prog) {
      if (s.kind === 'ad' && s.store) {
        const st = s.store, im = st.pic && st.pic.im;
        prog.push(Object.assign({}, s, { store: Object.assign({}, st, { pic: im && im.src ? { src: im.src, w: st.pic.w, h: st.pic.h } : null, left: st.left ? st.left() : 1 }) }));
      } else if (s.kind === 'gear') prog.push({ kind: 'gear', k: s.k, code: s.code, dur: s.dur, seed: s.seed }); // (worked out again from the rest; its seed as the broadcast had it)
      else prog.push(s);
    }
    return plain({ v: PACK_V, gen: P.gen, clips: P.clips, stats: P.stats, actors: P.actors, fired: P.fired, kgun: P.kgun, glass: P.glass, levelN: P.levelN, theme: P.theme, prog });
  }
  // the stickers on the officers' guns (js/stickers.ts names)
  function packStickers(actors: Map<string, Actor>) {
    const names = new Set<string>();
    for (const A of actors.values()) for (const sk of Object.values(A.skins || {})) for (const s of sk || []) if (s && s.s) names.add(s.s);
    return [...names];
  }
  async function exportPack() {
    if (P.packing || !P.ready) return;
    P.packing = true;
    try {
      const data = packData(), files: any[] = [{ name: 'highlights.json', data: toJSON(data) }];
      files.push({ name: 'info.txt', data: `Breach Protocol highlights: level ${P.levelN}${P.theme ? ` (${P.theme})` : ''}, recorded ${new Date().toISOString()}.\nOpen the game, and on the main menu use "Render highlights video" with this file to make the video.\n` });
      for (const n of packStickers(P.actors)) { // (their pictures with it: the replay's guns as they were, wherever it's rendered)
        try { const r = await fetch(Stickers.url(n)); if (r.ok) files.push({ name: 'stickers/' + n, data: new Uint8Array(await r.arrayBuffer()) }); } catch (e) { /* that one's left out */ }
      }
      const blob = await ReplayEnv.Zip!.write(files), name = packName() + '.zip';
      save(blob, name);
      say(`Saved ${name} (${Math.max(1, Math.round(blob.size / 1024))} kB): render it to a video from the main menu`);
    } catch (e) { console.warn('highlights: the recording couldn\'t be saved', e); say('The recording couldn\'t be saved'); }
    P.packing = false;
  }
  // Plain data as JSON, as it is: Maps and Sets kept as what they are ($m, $s), what's referred to from more than one
  // place written once and referred to after ($i, $r: a kill in a kill sequence is the clip and in it), numbers to five
  // decimal places (a hundredth of a millimetre), undefined and infinities kept
  function toJSON(root: any) {
    const seen = new Map();
    const walk = (v: any) => {
      if (!v || typeof v !== 'object') return;
      const n = seen.get(v) || 0; seen.set(v, n + 1); if (n) return;
      if (v instanceof Map) for (const [k, x] of v) { walk(k); walk(x); }
      else if (v instanceof Set || Array.isArray(v)) for (const x of v) walk(x);
      else for (const k of Object.keys(v)) walk(v[k]);
    };
    walk(root);
    const ids = new Map();
    const enc = (v: any): any => {
      if (v === undefined) return { $u: 1 };
      if (typeof v === 'number') return Number.isFinite(v) ? (Number.isInteger(v) ? v : Math.round(v * 1e5) / 1e5) : { $n: String(v) };
      if (!v || typeof v !== 'object') return v;
      if (ids.has(v)) return { $r: ids.get(v) };
      const many = seen.get(v) > 1;
      if (many) ids.set(v, ids.size);
      let b;
      if (v instanceof Map) b = { $m: [...v].map(([k, x]): any => [enc(k), enc(x)]) };
      else if (v instanceof Set) b = { $s: [...v].map(enc) };
      else if (Array.isArray(v)) b = v.map(enc);
      else { const o: Record<string, any> = {}; for (const k of Object.keys(v)) o[k] = enc(v[k]); b = Object.keys(v).some((k) => k[0] === '$') ? { $o: o } : o; }
      return many ? { $i: ids.get(v), $x: b } : b;
    };
    return JSON.stringify(enc(root));
  }
  function fromJSON(str: string) {
    const ids = new Map();
    const fill = (b: any, id?: any): any => {
      let o: any;
      if (Array.isArray(b)) { o = []; if (id != null) ids.set(id, o); for (const x of b) o.push(dec(x)); return o; }
      if (b.$m) { o = new Map(); if (id != null) ids.set(id, o); for (const [k, x] of b.$m) o.set(dec(k), dec(x)); return o; }
      if (b.$s) { o = new Set(); if (id != null) ids.set(id, o); for (const x of b.$s) o.add(dec(x)); return o; }
      const src = b.$o || b; o = {}; if (id != null) ids.set(id, o);
      for (const k of Object.keys(src)) o[k] = dec(src[k]);
      return o;
    };
    const dec = (v: any): any => {
      if (!v || typeof v !== 'object') return v;
      if (Array.isArray(v)) return fill(v);
      if ('$r' in v) return ids.get(v.$r);
      if ('$u' in v) return undefined;
      if ('$n' in v) return Number(v.$n);
      if ('$i' in v) return fill(v.$x, v.$i);
      return fill(v);
    };
    return dec(JSON.parse(str));
  }
  // ---------------------------------------------------------------- the video, from a .zip (the main menu)
  // file: the .zip; report(text, fraction done or null). Resolves when it's saved (or throws: why not).
  async function renderPack(file: Blob, report: (msg: string, frac?: number | null) => void = () => {}) {
    if (P.exporting) throw new Error('A video is already being made');
    if (!canWorker() || !window.Worker) throw new Error('This browser can\'t make video files (it needs WebCodecs and OffscreenCanvas: a recent Chrome, Edge or Firefox)');
    report('Reading the recording...', null);
    const files = await ReplayEnv.Zip!.read(file), json = files.get('highlights.json');
    if (!json) throw new Error('That isn\'t a highlights recording (no highlights.json in it)');
    const data = fromJSON(new TextDecoder().decode(json));
    if (!data || !data.gen || !Array.isArray(data.prog)) throw new Error('That recording is damaged');
    if ((data.v | 0) > PACK_V) throw new Error('That recording is from a newer version of the game');
    // the adverts' pictures, and the stickers', as bitmaps for the worker
    for (const s of data.prog) {
      const pic = s.kind === 'ad' && s.store && s.store.pic;
      if (pic && pic.src) { try { s.store.pic = { im: await createImageBitmap(await (await fetch(pic.src)).blob()), w: pic.w, h: pic.h }; } catch (e) { s.store.pic = null; } }
    }
    const stickers: Record<string, any> = {};
    for (const [name, b] of files) if (name.startsWith('stickers/')) { try { stickers[name.slice(9)] = await createImageBitmap(new Blob([b as BlobPart])); } catch (e) { /* drawn without it */ } }
    const vc = await videoCodec();
    if (!vc) throw new Error('No video encoder available');
    const X: any = P.exporting = { p: 0, cancel: false };
    { const AU = ReplayEnv.Audio!; if (AU.init) AU.init(); } // (the crowd's sounds: mixed offline, but from the samples the game's loaded)
    const hadAu = !!P.au; audio(true); if (P.au && !hadAu) P.au.out.gain.value = 0;
    const tick = setInterval(() => report(X.stage === 'audio' || X.stage === 'mix' || X.stage === 'opus' || X.stage === 'flush' ? 'Mixing the sound...' : X.p >= 0.97 ? 'Putting the file together...' : `Rendering: ${Math.round(X.p / 0.9 * 100)}%`, Math.min(1, X.p)), 250);
    try {
      const t0 = performance.now(), r = await viaWorker(X, vc, data, stickers);
      if (X.cancel) throw new Error('cancelled');
      if (!r || !(r.n > 0)) throw new Error('No frames were rendered');
      const dur = r.n / FPS;
      X.p = 0.92; X.stage = 'audio';
      const au = await mixAudio(r.events, dur, X);
      X.p = 0.97; X.stage = 'mux';
      const blob = await r.mux(au, dur, vc.id), name = `breach-protocol-level-${data.levelN}-highlights.webm`;
      save(blob, name);
      P.lastVideo = { name, size: blob.size, dur, ms: performance.now() - t0, audio: au.audio.length > 0, frames: r.frames };
      report(`Saved ${name} (${(blob.size / 1048576).toFixed(1)} MB, ${Math.round(dur)} s)`, 1);
      return P.lastVideo;
    } finally {
      clearInterval(tick);
      if (!hadAu) audio(false);
      if (P.exporting === X) P.exporting = null;
    }
  }
  function cancelRender() { const X = P.exporting; if (X) { X.cancel = true; if (X.abort) X.abort(); } }
  // the encoder's output: each chunk's bytes, its time (ms) and whether it's a key frame
  const chunkOf = (ch: EncodedVideoChunk) => { const b = new Uint8Array(ch.byteLength); ch.copyTo(b); return { t: ch.timestamp / 1000, key: ch.type === 'key', b, tr: 1 }; };
  // In a worker: everything it needs as plain data (structured clone), the chunks kept there, the sounds' events back
  // at the end; then mux() gives it the mixed sound and gets back the file
  function viaWorker(X: HlExport, vc: { id: string; cfg: VideoEncoderConfig }, data: Rec, stickers: Record<string, ImageBitmap>) {
    return new Promise<any>((ok, fail) => {
      const w = new Worker('dist/js/exportworker.js', { type: 'module' });
      let file: any = null;
      X.worker = w;
      const end = () => { w.terminate(); X.abort = null; X.worker = null; };
      const bad = (e: unknown) => { end(); if (file) file.fail(e); else fail(e); };
      X.abort = () => bad(new Error('cancelled'));
      const mux = (au: { audio: HlChunk[]; head: any }, dur: number, codec: string) => new Promise((ok2, fail2) => {
        file = { ok: ok2, fail: fail2 };
        w.postMessage({ t: 'mux', audio: au.audio, head: au.head, dur, codec }, au.audio.map((a) => a.b.buffer));
      });
      w.onmessage = (e) => {
        const m = e.data;
        if (m.t === 'p') X.p = m.p * 0.9;
        else if (m.t === 'done') ok({ events: m.events, n: m.n, frames: m.frames, mux });
        else if (m.t === 'file') { end(); file.ok(m.blob); }
        else if (m.t === 'err') bad(new Error(m.err));
      };
      w.onerror = (e) => { e.preventDefault(); bad(new Error(e.message || 'worker error')); };
      w.postMessage({ t: 'go', data, cfg: vc.cfg, stickers, bevy: BevyView.on });
    });
  }
  // data for the recording: a deep copy without what can't be kept (functions, meshes, materials, DOM nodes, and
  // objects that carry functions of their own, which are caches worked out again), vectors as {x, y, z, _v3}
  function plain(v: any, memo = new Map()): any {
    if (v === null || typeof v !== 'object') return typeof v === 'function' ? undefined : v;
    if (memo.has(v)) return memo.get(v);
    if (v.isVector3) { const o = { x: v.x, y: v.y, z: v.z, _v3: 1 }; memo.set(v, o); return o; }
    if ((typeof ImageBitmap !== 'undefined' && v instanceof ImageBitmap) || ArrayBuffer.isView(v)) return v;
    if (v.isObject3D || v.isMaterial || v.isTexture || v.isBufferGeometry || (typeof Node !== 'undefined' && v instanceof Node)) return undefined;
    let o: any;
    if (Array.isArray(v)) { o = []; memo.set(v, o); for (const x of v) o.push(plain(x, memo)); return o; }
    if (v instanceof Map) { o = new Map(); memo.set(v, o); for (const [k, x] of v) { const y = plain(x, memo); if (y !== undefined) o.set(k, y); } return o; }
    if (v instanceof Set) { o = new Set(); memo.set(v, o); for (const x of v) o.add(plain(x, memo)); return o; }
    if (Object.values(v).some((x) => typeof x === 'function')) return undefined;
    o = {}; memo.set(v, o);
    for (const k of Object.keys(v)) { const x = plain(v[k], memo); if (x !== undefined) o[k] = x; }
    return o;
  }
  function revive(v: any, memo = new Set()) {
    if (v === null || typeof v !== 'object' || memo.has(v)) return v;
    memo.add(v);
    const fix = (x: any) => (x && x._v3 ? new T.Vector3(x.x, x.y, x.z) : revive(x, memo));
    if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) v[i] = fix(v[i]); }
    else if (v instanceof Map) { for (const [k, x] of v) v.set(k, fix(x)); }
    else if (!(v instanceof Set) && !ArrayBuffer.isView(v) && !(typeof ImageBitmap !== 'undefined' && v instanceof ImageBitmap)) for (const k of Object.keys(v)) v[k] = fix(v[k]);
    return v;
  }
  // In the worker (js/exportworker.ts): the level built again, the broadcast acted out from the top on this renderer, each
  // frame the picture and its graphics put together on the canvas (as the TVs do, less the screen's lines) and encoded
  // straight from it. post(message, transfer) talks to the page.
  // The guns of the recording (everyone's, the kill shots', the gear stages'), loaded before a frame is drawn: the models are baked glTF that arrive
  // when asked for (js/gunmodels.ts), and the export draws its frames in one go, not waiting for them
  async function loadGuns() {
    const codes = new Set<string>();
    for (const A of P.actors.values()) { if (A.gun) codes.add(A.gun); if (A.wpn) codes.add(Gunsmith.defaultCode(A.wpn)); }
    for (const c of ((P.clips || []) as any[]).flatMap((x) => (x.flash ? [x, x.flash] : [x]))) { for (const s of c.shots || []) if (s.code) codes.add(s.code); for (const v of Object.values(c.guns || {})) if (v) codes.add(v as string); }
    for (const s of P.prog as any[]) if (s.code) codes.add(s.code);
    await GunModels.boot();
    await Promise.all([...codes].map((code) => { try { const def = Gunsmith.fromCode(code); return def ? Models.ensure(def) : null; } catch (e) { return null; } }));
  }
  async function exportHere(m: Rec, post: (...a: any[]) => void) {
    const d = revive(m.data);
    for (const [n, bm] of Object.entries(m.stickers || {})) Stickers.provide(n, bm); // (the stickers' pictures, from the file)
    const map = Level.generate(d.gen.seed, d.gen.level, d.gen.th, !!d.gen.night);
    ReplayEnv.Game!.map = map;
    P.map = map; P.level = new T.Group(); P.level.add(LevelView.build(map));
    Object.assign(P, { clips: d.clips, stats: d.stats, actors: d.actors, fired: d.fired, kgun: d.kgun, glass: d.glass, levelN: d.levelN, theme: d.theme });
    P.prog = [];
    for (const s of d.prog) {
      if (s.kind === 'gear') { const gs = gearFor(s.k); if (gs) { if (s.seed != null) (gs as Seg).seed = s.seed; P.prog.push(gs as Seg); } continue; }
      if (s.kind === 'ad' && s.store && typeof s.store.left === 'number') { const n = s.store.left; s.store.left = () => n; }
      P.prog.push(s);
    }
    // (m.bevy: the page's ?gfx=bevy, the module on this canvas, js/bevyview.ts; else three's renderer)
    const cv = new OffscreenCanvas(W, H), bevy = BevyView.on = !!m.bevy;
    const R2 = bevy ? null : new T.WebGLRenderer({ canvas: cv, antialias: false, stencil: true, preserveDrawingBuffer: false });
    if (R2) G_R.renderer = R2;
    else {
      await BevyView.start(cv as unknown as HTMLCanvasElement);
      if (BevyView.failed) throw new Error("the renderer didn't start: " + BevyView.failed);
      while (!BevyView.start1()) await new Promise((r) => setTimeout(r, 16));
    }
    P.rt = new T.WebGLRenderTarget(W, H, { samples: 2 });
    P.cv = new OffscreenCanvas(W, H) as unknown as HTMLCanvasElement; P.g = P.cv.getContext('2d')!;
    P.ov = Dyn.tex(new T.CanvasTexture(P.cv)); P.ov.minFilter = T.LinearFilter;
    P.mat = new T.ShaderMaterial({ toneMapped: false, depthTest: false, uniforms: { sc: { value: P.rt.texture }, ov: { value: P.ov }, live: { value: 0 }, time: { value: 0 }, screen: { value: 0 } },
      vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: TONE + ' uniform sampler2D sc; uniform sampler2D ov; uniform float live; varying vec2 vUv; void main(){ vec3 c = bpTone(texture2D(sc, vUv).rgb) * live; vec4 o = texture2D(ov, vUv); gl_FragColor = linearToOutputTexel(vec4(mix(c, o.rgb, o.a), 1.0)); }' });
    P.mat.userData.bevy = 'tv'; // (the TVs' program, its screen's lines off: wasm/bevyrender/src/sh.wesl)
    // (the quad fills the frame: three's vertex shader puts it there, the module's camera sees it so, 90° and as wide as the frame)
    const quad = new T.Mesh(new T.PlaneGeometry(2 * W / H, 2), P.mat), qs = new T.Scene(), qc = new T.PerspectiveCamera(90, W / H, 0.1, 10);
    quad.position.z = -1; quad.frustumCulled = false; qs.add(quad);
    const frame = () => {
      if (R2) { R2.setRenderTarget(null); R2.render(qs, qc); return; }
      BevyView.post = [0, W / H, 0, 0, 0]; BevyView.nv = null; BevyView.scope = null; BevyView.probe = null; BevyView.env = null; BevyView.outline = false;
      BevyView.draw([{ scene: qs, cam: qc, gridOff: true }], { x: W, y: H });
    };
    await loadGuns();
    stage();
    P.ready = true; P.vol = 1;
    let err = null;
    const out: HlChunk[] = P.outVideo = [];
    const enc = new VideoEncoder({ output: (ch) => out.push(chunkOf(ch)), error: (e) => { err = e; } });
    enc.configure(m.cfg);
    const total = P.prog.reduce((a, s) => a + s.dur, 0), nF = Math.ceil(total * FPS);
    AT.rec = [];
    clearRigs(); P.seg = -1; P.time = 0; next();
    let n = 0;
    for (; n < nF && !err; n++) {
      AT.t = n / FPS;
      if (n && step(1 / FPS) && P.seg === 0) break;
      draw();
      frame();
      const fr = new VideoFrame(cv, { timestamp: Math.round(n * 1e6 / FPS), duration: Math.round(1e6 / FPS) });
      enc.encode(fr, { keyFrame: n % (FPS * 2) === 0 }); fr.close();
      if (n % 15 === 0) post({ t: 'p', p: n / nF });
      while (enc.encodeQueueSize > 8) await yieldNow();
    }
    if (err) throw err;
    await enc.flush(); enc.close();
    const events = AT.rec; AT.rec = null;
    post({ t: 'done', events, n, frames: out.length });
  }
  // (in the worker) the file: its video and the page's sound (js/highlights.ts mixAudio), as a WebM
  function muxHere(m: Rec, post: (...a: any[]) => void) {
    const blob = writeWebm({ codec: m.codec, video: P.outVideo || [], audio: m.audio, head: m.head, dur: m.dur });
    P.outVideo = null;
    post({ t: 'file', blob });
  }
  // The audience, offline: the murmur under it all, and every sound the broadcast made (its events: [time, 's' a sound
  // effect and its arguments | 'g' a round's report]) at its moment; then into Opus in 20 ms packets (if this browser
  // can: otherwise the video goes without)
  async function mixAudio(events: any[][], dur: number, X: Partial<HlExport> = {}) {
    const audio: HlChunk[] = []; let head: any = null;
    if (!P.au || !ReplayEnv.Audio!.ctx || !window.OfflineAudioContext || !window.AudioEncoder) return { audio, head };
    try {
      const off = new OfflineAudioContext(2, Math.ceil(48000 * (dur + 0.5)), 48000);
      const dest = off.createGain(); dest.connect(off.destination);
      const bed = ReplayEnv.Audio!.samples.crowd_bed;
      if (bed) { const b = off.createBufferSource(), g = off.createGain(); b.buffer = bed; b.loop = true; g.gain.value = 0.12; b.connect(g); g.connect(dest); b.start(0); }
      Object.assign(AT, { ctx: off, dest, t: 0, d: 0 });
      try {
        for (const [t, kind, x, y] of events || []) {
          if (t > dur) continue;
          AT.t = t; AT.d = 0;
          try { if (kind === 's') SFX[x](...(y || [])); else if (kind === 'g') tvShot(x, y); } catch (e) { /* that one's lost */ }
        }
      } finally { Object.assign(AT, { ctx: null, dest: null, t: 0, d: 0 }); }
      X.stage = 'mix'; const buf = await off.startRendering(), acfg = { codec: 'opus', sampleRate: 48000, numberOfChannels: 2, bitrate: 128000 };
      if (!(await AudioEncoder.isConfigSupported(acfg)).supported) return { audio, head };
      const aenc = new AudioEncoder({ output: (ch, meta) => {
        const d: any = meta && meta.decoderConfig && meta.decoderConfig.description;
        if (d && !head) head = new Uint8Array(d.buffer ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) : d);
        const b = new Uint8Array(ch.byteLength); ch.copyTo(b); audio.push({ t: ch.timestamp / 1000, b, tr: 2 });
      }, error: () => { audio.length = 0; } });
      aenc.configure(acfg); X.stage = 'opus';
      const L = buf.getChannelData(0), Rt = buf.getChannelData(1), len = Math.min(buf.length, Math.round(dur * 48000)), N = 960;
      for (let o = 0; o < len; o += N) {
        const k = Math.min(N, len - o), d = new Float32Array(k * 2); d.set(L.subarray(o, o + k)); d.set(Rt.subarray(o, o + k), k);
        const ad = new AudioData({ format: 'f32-planar', sampleRate: 48000, numberOfFrames: k, numberOfChannels: 2, timestamp: Math.round(o * 1e6 / 48000), data: d });
        aenc.encode(ad); ad.close();
        if ((o / N) % 250 === 0) await yieldNow();
      }
      X.stage = 'flush'; await Promise.race([aenc.flush(), new Promise((r) => setTimeout(r, 15000))]); try { aenc.close(); } catch (e) { /* closed */ } // (an encoder that never finishes doesn't hold the video up)
    } catch (e) { audio.length = 0; X.audioErr = e; }
    // (Opus's identification header, if the encoder didn't give one: version 1, two channels, 312 samples of pre-skip, 48 kHz)
    if (audio.length && !head) head = new Uint8Array([79, 112, 117, 115, 72, 101, 97, 100, 1, 2, 0x38, 0x01, 0x80, 0xbb, 0, 0, 0, 0, 0]);
    return { audio, head };
  }
  // A WebM (Matroska) file: the EBML header, then a segment of its info, its tracks (the video; the Opus audio) and
  // clusters of blocks in time order, a new cluster at each video key frame (every 2 s). Times in milliseconds.
  function writeWebm(o: { codec: string; video: HlChunk[]; audio: HlChunk[]; head: any; dur: number }) {
    const te = new TextEncoder();
    const cat = (parts: Uint8Array[]) => { let len = 0; for (const p of parts) len += p.length; const out = new Uint8Array(len); let i = 0; for (const p of parts) { out.set(p, i); i += p.length; } return out; };
    const bytes = (v: number) => { const b = []; do { b.unshift(v % 256); v = Math.floor(v / 256); } while (v > 0); return new Uint8Array(b); };
    const size = (n: number) => { for (let l = 1; l <= 8; l++) if (n < Math.pow(2, 7 * l) - 1) { const b = new Uint8Array(l); let v = n; for (let i = l - 1; i >= 0; i--) { b[i] = v % 256; v = Math.floor(v / 256); } b[0] |= 1 << (8 - l); return b; } throw new Error('too big'); };
    const el = (id: number, data: Uint8Array) => cat([bytes(id), size(data.length), data]);
    const uint = (id: number, v: number) => el(id, bytes(v)), str = (id: number, v: string) => el(id, te.encode(v)), m = (id: number, ...kids: Uint8Array[]) => el(id, cat(kids));
    const flt = (id: number, v: number) => { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v); return el(id, b); };
    const ebml = m(0x1A45DFA3, uint(0x4286, 1), uint(0x42F7, 1), uint(0x42F2, 4), uint(0x42F3, 8), str(0x4282, 'webm'), uint(0x4287, 4), uint(0x4285, 2));
    const info = m(0x1549A966, uint(0x2AD7B1, 1000000), str(0x4D80, 'Breach Protocol'), str(0x5741, 'Breach Protocol highlights'), flt(0x4489, o.dur * 1000));
    const tracks = [m(0xAE, uint(0xD7, 1), uint(0x73C5, 1), uint(0x83, 1), str(0x86, o.codec), uint(0x23E383, Math.round(1e9 / FPS)), m(0xE0, uint(0xB0, W), uint(0xBA, H)))];
    if (o.audio.length) {
      const skip = o.head[10] | (o.head[11] << 8); // (the pre-skip, in samples at 48 kHz: the codec delay)
      tracks.push(m(0xAE, uint(0xD7, 2), uint(0x73C5, 2), uint(0x83, 2), str(0x86, 'A_OPUS'), el(0x63A2, o.head), uint(0x56AA, Math.round(skip / 48000 * 1e9)), uint(0x56BB, 80000000), m(0xE1, flt(0xB5, 48000), uint(0x9F, 2))));
    }
    const blocks = o.video.concat(o.audio).sort((a, b) => a.t - b.t || a.tr - b.tr), clusters = [];
    let cur = null, ct = 0;
    for (const k of blocks) {
      if (!cur || (k.tr === 1 && k.key) || k.t - ct > 30000) { if (cur) clusters.push(m(0x1F43B675, ...cur)); ct = Math.floor(k.t); cur = [uint(0xE7, ct)]; }
      const rel = Math.round(k.t - ct), hd = new Uint8Array([0x80 | k.tr, (rel >> 8) & 255, rel & 255, k.tr === 2 || k.key ? 0x80 : 0]);
      cur.push(el(0xA3, cat([hd, k.b])));
    }
    if (cur) clusters.push(m(0x1F43B675, ...cur));
    return new Blob([ebml, m(0x18538067, info, m(0x1654AE6B, ...tracks), ...clusters)], { type: 'video/webm' });
  }

  // ================================================================ the running order
  const ADS: HlAdvert[] = [
    { brand: 'CRUNCH-O\'S', line: 'The cereal that crunches back.', sub: 'Part of a balanced breach.', col: ['#ffcf2e', '#e2381c'], art: 'box' },
    { brand: 'BRUH! ENERGY', line: '400 mg of caffeine. Doctors hate it.', sub: 'Not for children, pets or officers on probation.', col: ['#1aff8c', '#101418'], art: 'can' },
    { brand: 'SUNSET ACRES', line: 'Retire somewhere nobody\'s kicking doors in.', sub: 'Gated. Very gated.', col: ['#ffb27a', '#5a3a8a'], art: 'house' },
    { brand: 'LAWNKING 3000', line: 'Mow with authority.', sub: 'Now with a breaching blade.', col: ['#8fe04a', '#1d4a20'], art: 'mower' },
    { brand: 'DR. PEBBLE\'S', line: 'Tooth gel for a hero\'s smile.', sub: '9 out of 10 SWAT dentists recommend.', col: ['#7ad7ff', '#ffffff'], art: 'tube' },
    { brand: 'IRONVALE ARMS', line: 'AR550 steel. Because your sternum is worth it.', sub: 'Level III. Level heads.', col: ['#ff9a2e', '#15171a'], art: 'plate' },
    { brand: 'HALCYON LABS', line: 'The IFAK. Bleed responsibly.', sub: 'Tourniquet sold separately. Arms sold separately.', col: ['#e83a3a', '#f4f4f0'], art: 'kit' },
    { brand: 'VEX', line: 'No weapons. No refunds. No questions.', sub: 'Open whenever you survive.', col: ['#ff9a2e', '#1d1c18'], art: 'vex' },
    { brand: 'MERIDIAN ARMOR', line: 'Stops what your feelings can\'t.', sub: 'UHMWPE. Pronounced "uhm, wow".', col: ['#58b8ff', '#0e1a26'], art: 'plate' },
    { brand: 'KESTREL GUM', line: 'Chew. Breach. Repeat.', sub: 'Tactical spearmint.', col: ['#b8ff3a', '#26301a'], art: 'gum' },
  ];
  const SPONSOR: any = {
    hs: ['KESTREL GUM', '"NO HESITATION" HEADSHOT OF THE NIGHT'], br: ['IRONVALE ARMS', 'BREACH CAM'], foul: ['GRAYWATER SUPPLY', '"WHOOPSIE" CORNER'],
    down: ['HALCYON LABS', '"GET UP, HERO!" MOMENT'], saved: ['MERIDIAN ARMOR', '"STOPS WHAT YOUR FEELINGS CAN\'T" SAVE OF THE NIGHT'], ap: ['REDLINE FIREARMS', '"WHAT VEST?" ROUND OF THE NIGHT'], sur: ['SABLE RIDGE', 'SURPRISE PARTY OF THE WEEK'],
    wb: ['REDLINE FIREARMS', '"WHAT WALL?" ROUND OF THE NIGHT'], ric: ['SABLE RIDGE', '"CALLED IT" BANK SHOT OF THE NIGHT'],
    spray: ['BRUH! ENERGY', 'FULL-AUTO FRENZY'], arrest: ['SUNSET ACRES', '"EVERYBODY GOES HOME" MOMENT'], bo: ['HALCYON LABS', '"SHOULD\'VE PACKED AN IFAK" MOMENT'], long: ['VANTAGE INDUSTRIES', 'LONG-DISTANCE RELATIONSHIP OF THE NIGHT'], multi: ['CRUNCH-O\'S', 'COMBO BREAKFAST OF CHAMPIONS'],
    gr: ['LAWNKING 3000', '"FIRE IN THE HOLE" BLAST OF THE NIGHT'], fb: ['DR. PEBBLE\'S', '"LIGHTS OUT" FLASHBANG OF THE NIGHT'],
  };
  // What Vex has in this visit (js/shop.ts offers), as ads: each with its icon (js/icons.ts), price, a line and how many
  // are left (read live: one bought while the ad's on shows SOLD OUT)
  const PITCH: any = {
    helmet: 'Your skull called. It wants an upgrade.', carrier: 'Wear your confidence. Stop rounds with it.', plate: 'Tested on volunteers. Mostly.',
    face: 'Keep your good looks. Keep your teeth.', belt: 'Holds up your trousers AND your morale.', pack: 'Carry more. Regret less.',
    ammo: 'Loaded with bad news.', part: 'Bolt it on. Feel better instantly.', mag: 'More rounds between awkward pauses.', pouch: 'A place for everything. Everything in its place.',
  };
  function storeProducts() {
    const S = ReplayEnv.Shop, O = S && S.offers, out: HlProduct[] = [];
    if (!O) return out;
    const pic = (it: Parameters<typeof Gear.size>[0]) => { try { const [w, h] = Gear.size(it), im = new Image(); im.src = ReplayEnv.Icons!.of(it, w, h, false); return { im, w, h }; } catch (e) { return null; } };
    const add = (o: HlProduct) => { try { out.push(o); } catch (e) { /* skip it */ } };
    for (const id of O.gear || []) { const d = Gear.DEFS[id]; if (d) add({ kind: d.kind, name: d.name, brand: d.brand, price: S.gearPrice(id), pic: pic(Gear.gearItem(id)), left: () => S.count('gear:' + id) }); }
    for (const o of O.ammo || []) { const A = (AMMO as Record<string, any>)[o.am], C = (CALIBERS as Record<string, any>)[o.cal], it = Gear.boxItem(o.cal, o.am, o.n); if (A && C) add({ kind: 'ammo', name: `${C.name} ${A.name}`, brand: 'VEX\'S AMMO BIN', price: Gear.price(it), pic: pic(it), left: () => S.count('ammo:' + o.cal) * o.n, unit: 'rounds' }); }
    for (const id of (S.partStock || []) as Iterable<string>) { const p = Gunsmith.PARTS[id]; if (p) add({ kind: 'part', name: p.name, brand: p.brand || 'VEX', price: p.price, pic: null, slot: ((Gunsmith.SLOT_LABEL as Record<string, any>)[p.slot] || p.slot || '').toUpperCase(), left: () => S.count('part:' + id) }); }
    for (const o of O.mags || []) { const [wid, vid] = o.id.split('|'), def = WEAPONS[wid]; if (!def) continue; const it = Gear.ammoItem(def, 0, null!, vid); add({ kind: 'mag', name: Gear.magName(it), brand: def.name.toUpperCase() + ' FAMILY', price: Gear.price(it), pic: pic(it), left: () => S.count('mag:' + o.id) }); }
    for (const o of O.pouches || []) { const P0 = Gear.POUCHES[o.id], it = Gear.pouchItem(o.id); if (P0) add({ kind: 'pouch', name: P0.name, brand: P0.brand, price: Gear.price(it), pic: pic(it), left: () => S.count('pouch:' + o.id) }); }
    return G_U.shuffle(P.rnd, out);
  }
  // The gear room: an officer's main gun (the one they fired most) turning on a stand, what it's built from and fed with,
  // what it did (rounds, kills, rounds a kill, headshots, longest), their other guns, their kit, and the pundits' verdict
  function gearFor(k: string) {
    const m = P.fired.get(k);
    if (!m || !m.size) return null;
    const guns = [...m.entries()].sort((a, b) => b[1].n - a[1].n), [code, e] = guns[0], def = defOf(code);
    if (!def) return null;
    const kg = P.kgun.get(k) || new Map(), kx = kg.get(code) || { kills: 0, hs: 0, d: 0 }, am = Object.entries(e.am).sort((a, b) => b[1] - a[1])[0];
    const A = (P.actors.get(k) || {}) as Actor, kt = (A.kt || {}) as NonNullable<Actor['kt']>;
    const parts = Object.entries(def.build || {}).map(([slot, id]): [string, Part] => [slot, Gunsmith.PARTS[id as string]]).filter(([slot, p]) => p && !p.factory && ['optic', 'riserdot', 'magnifier', 'muzzle', 'barrel', 'stock', 'buttstock', 'handguard', 'fg', 'tac', 'tacL', 'mag', 'grip'].includes(Gunsmith.kindOf(slot)))
      .map(([slot, p]) => [((Gunsmith.SLOT_LABEL as Record<string, any>)[Gunsmith.kindOf(slot)] || slot).replace(/ \(.*\)/, '').toUpperCase(), p.name]);
    const kit = [['HELMET', kt.helmet], ['FACE', kt.face], ['CARRIER', kt.carrier], ['SHOULDERS', kt.sh], ['PELVIS', kt.gr], ['BELT', kt.belt], ['LEGS', kt.lg], ['PACK', kt.pack]].filter(([, id]) => id && Gear.DEFS[id]).map(([n, id]) => [n, Gear.DEFS[id].name + (n === 'CARRIER' && kt.plate ? ' + plate' : '')]);
    // the verdicts: what the numbers say about them (two of them, the strongest first)
    const rpk = kx.kills ? e.n / kx.kills : Infinity, v = [];
    if (kx.kills && rpk <= 2) v.push(['SURGICAL', 'One round, one problem solved.']);
    if (kx.kills && rpk >= 12) v.push(['SPRAY & PRAY', `${Math.round(rpk)} rounds a kill. The ammo budget weeps.`]);
    if (kx.hs && kx.hs / Math.max(1, kx.kills) >= 0.5) v.push(['HEADHUNTER', `${kx.hs} of ${kx.kills} through the head.`]);
    if (def.sup) v.push(['QUIET PROFESSIONAL', 'Suppressed. The neighbours thank you.']);
    if (am && am[0] !== 'ball' && (AMMO as Record<string, any>)[am[0]]) v.push(['SPECIAL SAUCE', `Running ${(AMMO as Record<string, any>)[am[0]].name}. Fancy.`]);
    if (!kt.carrier) v.push(['BRAVE OR STUPID?', 'No body armour. Bold.']);
    else if (kt.plate) v.push(['WALKING TANK', 'Plated up and proud of it.']);
    if (!kx.kills) v.push(['ALL BARK', `${e.n} rounds fired. Zero kills. Suppressive fire, we're told.`]);
    if (kx.d >= 25) v.push(['LONG ARM OF THE LAW', `A kill at ${kx.d} m.`]);
    if (!v.length) v.push(['SOLID PICK', 'Nothing fancy. Gets it done.']);
    const tour = gearTour(def);
    return { kind: 'gear' as const, k, code, def, tour, rounds: e.n, kills: kx.kills, hs: kx.hs, far: kx.d, am: am ? am[0] : null, parts, kit, verdicts: v.slice(0, 2),
      others: guns.slice(1, 3).map(([c, x]) => ({ def: defOf(c), n: x.n, kills: (kg.get(c) || {}).kills || 0 })).filter((o) => o.def), dur: Math.max(GT0, tour.length ? GT_IN + tour.reduce((a, m) => a + m.dur, 0) + GT_BACK : 0) };
  }
  // The gear room's tour (from the segment's first frame, flying in to its first shot (GT_LEAD s), under the loadout card, which stays): the camera round the still gun through a few
  // moves picked from a pool (GT_MOVES), then back out to the whole gun (GT_BACK s); the segment the overview's GT0 s at the least. The gun holds one
  // three-quarter view (GEAR_YAW): only the camera moves. Two tempos: a fast move is a held shot cut to with a snap (GT_SNAP s to get there, a
  // little drift while it holds); a slow one glides in from where the last left off (GT_GLIDE s) and keeps moving, steadily, from its a to its b
  // (each a path through a few shots: travelling, turning round the gun, rising or falling and re-aiming at once: gearPath). Picked from the gun's code (gearTour), so the broadcast and the video export cut the same.
  // A shot: at: what it looks at, as fractions of the gun's box (along it from the butt, 0, to the muzzle, 1; up it from the bottom, 0, to the
  // top, 1); dir: where the camera is from there, [forward (towards the muzzle), up, out to the side the overview's camera is on]; d: how far, in
  // gun lengths; roll: the camera tilted (radians, a dutch angle).
  const GT0 = 9, GT_IN = 0, GT_LEAD = 1.4, GT_BACK = 1.0, GT_SNAP = 0.35, GT_GLIDE = 0.9, GEAR_YAW = Math.PI / 2 + 0.45, GT_FLOOR = -0.235; // (GT_FLOOR: a little over the turntable's top, gearStage)
  // zone: the part of the gun a move is about (muzzle, barrel, optic, receiver, under (grip and magazine), stock, whole): a run has each once at most
  const slow = (name: string, zone: string, dur: number, keys: GearShot[]): GearStop[] => [{ name, tempo: 'slow', zone, dur, a: keys[0], keys }];
  const GT_MOVES: GearStop[] = [
    // fast: held, cut to
    { name: 'hero, from low', tempo: 'fast', zone: 'whole', dur: 2.0, a: { at: [0.5, 0.45], dir: [0.5, -0.22, 1], d: 1.0, roll: -0.08 } },
    { name: 'down the barrel', tempo: 'fast', zone: 'muzzle', dur: 1.8, a: { at: [0.97, 0.55], dir: [1, 0.12, -0.35], d: 0.42, roll: 0.05 } },
    { name: 'along the top', tempo: 'fast', zone: 'optic', dur: 1.8, a: { at: [0.62, 0.95], dir: [-1, 0.18, 0.14], d: 0.55, roll: 0 } },
    { name: 'over the shoulder', tempo: 'fast', zone: 'stock', dur: 2.0, a: { at: [0.16, 0.42], dir: [-0.9, 0.3, 0.55], d: 0.48, roll: 0.06 } },
    { name: 'dutch profile', tempo: 'fast', zone: 'barrel', dur: 1.8, a: { at: [0.76, 0.55], dir: [0.1, 0.06, 1], d: 0.5, roll: 0.24 } },
    { name: 'from below', tempo: 'fast', zone: 'under', dur: 2.0, a: { at: [0.36, 0.2], dir: [0.2, -0.6, 0.8], d: 0.5, roll: -0.14 } },
    { name: 'butt, close', tempo: 'fast', zone: 'stock', dur: 1.8, a: { at: [0.05, 0.4], dir: [-0.45, 0.1, 1], d: 0.38, roll: -0.1 } },
    // slow: steady moves, each a path through a few shots (travelling, turning round the gun, rising or falling and re-aiming at once)
    ...slow('up the barrel, rising', 'barrel', 4.8, [
      { at: [0.35, 0.4], dir: [0, -0.2, 1], d: 0.5, roll: -0.04 }, { at: [0.66, 0.6], dir: [0.4, 0.35, 0.9], d: 0.45, roll: 0 }, { at: [0.96, 0.6], dir: [0.95, 0.55, 0.25], d: 0.45, roll: 0.1 }]),
    ...slow('orbit and rise', 'whole', 4.6, [
      { at: [0.5, 0.45], dir: [0.8, -0.15, 1], d: 0.95, roll: -0.06 }, { at: [0.5, 0.5], dir: [0, 0.25, 1], d: 0.85, roll: 0 }, { at: [0.52, 0.55], dir: [-0.8, 0.75, 0.55], d: 0.9, roll: 0.08 }]),
    ...slow('over the optic, turning', 'optic', 4.4, [
      { at: [0.55, 0.7], dir: [0.6, 0.1, 1], d: 0.55, roll: 0 }, { at: [0.6, 0.9], dir: [0.05, 1, 0.3], d: 0.45, roll: 0 }, { at: [0.64, 0.85], dir: [-0.85, 0.5, 0.25], d: 0.5, roll: -0.06 }]),
    ...slow('under and up', 'under', 4.6, [
      { at: [0.1, 0.25], dir: [-0.4, -0.5, 0.8], d: 0.5, roll: 0 }, { at: [0.45, 0.2], dir: [0.1, -0.7, 0.6], d: 0.45, roll: 0.06 }, { at: [0.75, 0.42], dir: [0.6, -0.08, 0.9], d: 0.5, roll: 0 }]),
    ...slow('butt to muzzle, swinging round', 'barrel', 5.2, [
      { at: [0.04, 0.55], dir: [-0.5, 0.1, 1], d: 0.4, roll: 0 }, { at: [0.45, 0.6], dir: [0, 0.35, 1], d: 0.5, roll: 0.03 }, { at: [0.99, 0.55], dir: [0.85, 0.12, 0.55], d: 0.45, roll: 0.07 }]),
    ...slow('barrel reveal', 'muzzle', 4.4, [
      { at: [0.97, 0.55], dir: [1, 0.02, 0.1], d: 0.4, roll: 0 }, { at: [0.85, 0.55], dir: [0.8, 0.3, 0.8], d: 0.55, roll: 0.05 }, { at: [0.6, 0.5], dir: [0.2, 0.15, 1], d: 0.9, roll: -0.05 }]),
    ...slow('pull back from the stock', 'stock', 4.2, [
      { at: [0.08, 0.42], dir: [-0.6, 0.12, 1], d: 0.32, roll: 0.05 }, { at: [0.2, 0.42], dir: [-0.9, 0.3, 0.45], d: 0.6, roll: 0 }, { at: [0.4, 0.45], dir: [-0.5, 0.2, 1], d: 1.1, roll: -0.04 }]),
  ];
  // A gun's run of moves: opening slow, then the tempos mixed (fast, fast, slow...), until about GT_LEN s; never two about the same part of the
  // gun (zone); the dice from its code
  const GT_LEN = 14.5, GT_ORDER: ('fast' | 'slow')[] = ['slow', 'fast', 'fast', 'slow', 'fast', 'fast', 'slow'];
  function gearTour(def: any): GearStop[] {
    let h = 2166136261; for (const ch of String((def && (def.code || def.id)) || '')) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    const rnd = G_U.rng(h >>> 0), pool = { fast: GT_MOVES.filter((m) => m.tempo === 'fast'), slow: GT_MOVES.filter((m) => m.tempo === 'slow') };
    for (const k of ['fast', 'slow'] as const) G_U.shuffle(rnd, pool[k]);
    const out: GearStop[] = [], zones = new Set<string>(); let t = 0;
    for (const tempo of GT_ORDER) {
      const at = pool[tempo].findIndex((m) => !zones.has(m.zone)); if (at < 0) continue;
      const m = pool[tempo].splice(at, 1)[0];
      if (out.length && t + m.dur > GT_LEN + 1) break;
      out.push(Object.assign({}, m, { t0: t })); t += m.dur; zones.add(m.zone);
      if (t >= GT_LEN) break;
    }
    return out;
  }

  function program() {
    // (the edit's dice: seeded from the level, so the host and every client cut the same broadcast)
    P.rnd = G_U.rng(((P.gen ? P.gen.seed : 0) ^ 0xb40adca5 ^ (P.levelN | 0) * 2654435761) >>> 0);
    const segs: any[] = [{ kind: 'open', dur: 7 }], clips = (P.clips || []).filter((c) => !c.inSeq || c.fl.wb || c.fl.ric || c.fl.ap); // (kills in a sequence: shown in it, unless they've something of their own to show)
    if (!clips.length) segs.push({ kind: 'quiet', dur: 6 });
    let best = null; for (const c of clips) if (c.kind === 'kill' && c.fl.hs && !c.fl.why && (!best || c.score > best.score)) best = c;
    // the ad breaks: mostly what Vex has in this visit (js/shop.ts), shuffled, now and then someone else's
    const store = storeProducts(), fake = G_U.shuffle(P.rnd, ADS.slice());
    let adI = 0, stI = 0;
    const ad = () => (store.length && (P.rnd() < 0.65 || !fake.length) ? { kind: 'ad', store: store[stI++ % store.length], dur: 6 } : { kind: 'ad', ad: fake[adI++ % fake.length], dur: 6 });
    const bangs = new Set<Clip>(); // (the flashbangs shown so far: each once, before the first of its kills)
    clips.forEach((c, i) => {
      if (i && i % 3 === 0) segs.push(ad());
      const sp = c.kind === 'arrest' ? 'arrest' : c.kind === 'seq' ? 'multi' : c.fl.gr && !c.fl.why ? (c.fl.multi! > 1 ? 'multi' : 'gr') : c === best ? 'hs' : c.fl.why ? 'foul' : c.fl.bo ? 'bo' : c.kind === 'down' ? 'down' : c.kind === 'saved' ? 'saved' : c.fl.br ? 'br' : c.fl.ric ? 'ric' : c.fl.wb ? 'wb' : c.fl.ap ? 'ap' : c.fl.long ? 'long' : c.fl.spray ? 'spray' : c.flash && !bangs.has(c.flash) ? 'fb' : c.fl.sur && P.rnd() < 0.6 ? 'sur' : null;
      if (sp) segs.push({ kind: 'sponsor', sp: SPONSOR[sp], tone: sp === 'foul' || sp === 'down' ? 'sad' : sp === 'arrest' ? 'love' : 'up', dur: 3.2 });
      // blinded by a flashbang first: the bang (once, however many of those it blinded are killed after), framing all of them
      if (c.flash && !bangs.has(c.flash)) { bangs.add(c.flash); const b = bangFor(c.flash, clips); if (b) segs.push(b); }
      // a suspect's kill with wounds to show: either the breakdown after it, or (about half the time) the slow-motion
      // angle becomes the x-ray cam, the organs lighting up in the replay as the rounds reach them (a grenade's: its chips, too many to)
      const organs = c.kind === 'kill' && !c.fl.why && !c.fl.gr && c.fl.o && Object.keys(c.fl.o).length, xr = organs && !c.fl.long && !c.fl.wb && !c.fl.ric && P.rnd() < 0.5;
      for (const part of shotsFor(c, xr)) segs.push(Object.assign({ kind: 'clip', clip: c }, part));
      // what their armour did to it, layer by layer
      const ar = armourRound(c);
      if (ar) segs.push({ kind: 'armour', clip: c, ar, dur: acPlan(ar).dur });
      if (organs && !xr) segs.push({ kind: 'xray', clip: c, dur: 6 });
    });
    // the gear room: each officer who fired, their gun and kit picked apart (before the standings)
    for (const k of (P.fired ? [...P.fired.keys()] : []).slice(0, 4)) { const gs = gearFor(k); if (gs) segs.push(gs); }
    segs.push({ kind: 'table', dur: 8 }, ad());
    for (const sg of segs) sg.seed = Math.floor(P.rnd() * 4294967296);
    return segs;
  }
  // A flashbang's segment (f: its clip): from behind the can as it lands to the bang and them reeling, slowed right down over the flash,
  // every suspect it blinded who's killed after (in any clip: clips) in the picture
  function bangFor(f: Clip, clips: Clip[]) {
    const fx = f.fx, start = f.frames.length ? f.frames[0].t : f.t - 1.5;
    if (!fx) return null;
    const vs: string[] = [];
    for (const c of clips) if (c.flash === f) for (const v of c.vs ? c.vs.map((q) => q.v) : [c.v]) if (!vs.includes(v)) vs.push(v);
    const tb = fx.t, t0 = Math.max(start, tb - (fx.nade ? 1.0 : 0.7)), s: any = { kind: 'clip', clip: f, cam: 'flash', who: fx.a, at: vs[0], vs, t0, t1: tb + 1.5, rates: [[tb - 0.02, 0.5], [tb + 0.35, 0.16], [tb + 1.5, 0.5]], label: 'FLASH CAM', slow: true };
    s.dur = durOf(s);
    return s;
  }
  // the camera plan for a clip: wide in real time, then the shooter's angle in super slow motion, then the other side's
  function shotsFor(c: Clip, xr: unknown) {
    const t = c.t, start = c.frames.length ? c.frames[0].t : t - PRE;
    // a frag grenade's: the throw and the burst live, from the side; then from behind the grenade as it lands and goes off, the chips
    // slowed to walking pace on their way out to them (8 ms of it over 2 s), everyone it killed in the one picture
    if (c.boom) {
      const tb = burstOf(c)!.t, n = c.boom.nade, vs = c.vs!.map((q) => q.v);
      const out: any[] = [{ cam: 'wide', who: c.a, at: c.v, t0: Math.max(start, tb - 3.4, n ? n.t - 0.8 : -1e9), t1: tb + 2.0, rate: 1, label: 'LIVE' },
        { cam: 'nade', who: c.a, at: c.v, vs, t0: Math.max(start, tb - 1.1), t1: tb + 1.3, rates: [[tb - 0.002, 0.45], [tb + 0.006, 0.004], [tb + 1.3, 0.5]], label: 'GRENADE CAM', slow: true }];
      for (const s of out) s.dur = durOf(s);
      return out;
    }
    // a kill sequence: the whole run live (from just before the first, a little after the last), then over the shooter's
    // shoulder or from their helmet at half speed
    if (c.kind === 'seq') {
      const tl = c.kills[c.kills.length - 1].t, t0 = Math.max(start, t - 2.2), cams = ['ots', 'helmet'];
      const out: any[] = [{ cam: 'wide', who: c.a, at: c.kills[0].v, t0, t1: tl + 1.2, rate: 1, label: 'LIVE', seq: true },
        { cam: cams[Math.floor(P.rnd() * 2)], who: c.a, at: c.kills[0].v, t0: Math.max(start, t - 0.7), t1: tl + 0.6, rate: 0.5, label: 'SLOW-MO', slow: true, seq: true }];
      for (const s of out) s.dur = (s.t1 - s.t0) / s.rate;
      return out;
    }
    if (c.kind === 'arrest') {
      // (hands up a while before: the seconds before it, live, then a card across the time between, then the cuffs)
      const pre = [];
      if (c.sur) { const s = c.sur, s0 = s.frames.length ? s.frames[0].t : s.t - PRE; pre.push({ clip: s, cam: 'wide', who: c.a, at: c.v, t0: Math.max(s0, s.t - 3.5), t1: s.t + 2.0, rate: 1, label: 'LIVE', dur: s.t + 2.0 - Math.max(s0, s.t - 3.5) }, { kind: 'card', gap: c.t - s.t, dur: 1.6 }); }
      const out: any[] = [{ cam: 'wide', who: c.a, at: c.v, t0: Math.max(start, t - 3.2), t1: t + 2.2, rate: 1, label: 'LIVE' },
        { cam: 'cuff', who: c.a, at: c.v, t0: Math.max(start, t - 2.4), t1: t + 1.2, rate: 0.6, label: 'SLOW-MO', slow: true }]; // (from the shove down: the tie takes 2.2 s)
      for (const x of out) x.dur = (x.t1 - x.t0) / x.rate;
      return pre.concat(out);
    }
    if (c.fl.bo) { // (bled out: no shot to show; them going down, from across the room and through their own eyes)
      const out: any[] = [{ cam: 'wide', who: c.v, at: c.v, t0: Math.max(start, t - 2.5), t1: t + 1.6, rate: 1, label: 'LIVE' },
        { cam: 'helmet', who: c.v, at: c.a || c.v, t0: Math.max(start, t - 1.2), t1: t + 1.6, rate: 0.4, label: 'SUSPECT CAM', slow: true }];
      for (const x of out) x.dur = (x.t1 - x.t0) / x.rate;
      return out;
    }
    let t0 = Math.max(start, t - 3.4);
    const brk = c.fl.br ? c.doors.filter((d) => d.kicked && d.t < t).pop() : null;
    if (brk) t0 = Math.max(start, brk.t - 1.2);
    if (c.fl.spray) t0 = Math.max(start, Math.min(t0, c.fl.sprayT! - 0.8));
    const officerShoots = c.kind === 'kill', A = officerShoots ? c.a : c.a, V = c.v;
    const shooterCams = ['helmet', 'gun', 'ots'], pick = (l: string[]) => l[Math.floor(P.rnd() * l.length)];
    const ks = (c.kind === 'kill' && c.killShot) as Shot | null | undefined, imp = ks ? ks.t + flightOf(ks).tof : t; // (when the killing round arrives)
    const out: any[] = [{ cam: 'wide', who: A, at: V, t0, t1: Math.max(t, imp) + 2.0, rate: 1, label: 'LIVE' }]; // (2 s after: them going down, then the tagline)
    // the slow motion: from the first round of a spray-down (a little quicker, it's longer), else the last second
    const s0 = c.fl.spray ? Math.max(start, t - 2.4, c.fl.sprayT! - 0.3) : t - 1.1, sr = c.fl.spray ? 0.4 : 0.28;
    // (an angle that slows right down for the killing round's flight, `fly` seconds of it on screen, then lets the body
    // fall at a third of real time: rates, each until a clip time)
    const flying = (fly: number, after: number) => [[ks!.t - 0.03, sr], [imp + 0.02, (imp + 0.05 - ks!.t) / fly], [imp + after, 0.32]];
    // (the door going in: through the kicker's eyes at half speed, from the boot to the room opening up, then on to the
    // kill, up to 5 s later: real time across the gap, slowing again for the killing round)
    if (A && brk) {
      const kt = ks ? ks.t : t, door = brk.t + 1.0;
      const rates = kt - 0.4 > door ? [[door, 0.5], [kt - 0.4, 1], [Math.max(t, imp) + 0.8, 0.35]] : [[Math.max(t, imp) + 0.8, 0.5]];
      out.push({ cam: 'helmet', who: A, at: V, t0: Math.max(start, brk.t - 0.6), t1: Math.max(brk.t + 1.4, Math.max(t, imp) + 0.8), rates, label: 'BREACH CAM', slow: true });
    }
    // (a wallbang or a ricochet: its whole way from behind the round, then from beside where it went through or off, its line left
    // hanging in the air; them lit through the wall until it gets there)
    const bank = ks && (c.fl.wb || c.fl.ric) ? flightOf(ks).events : null, evI = bank ? (c.fl.ric ? bank.findIndex((e) => e.k === 'r') : bank.map((e) => e.k).lastIndexOf('x')) : -1;
    if (A && ks && (c.fl.long || bank)) out.push({ cam: 'bullet', who: A, at: V, t0: Math.max(start, ks.t - 0.35), t1: imp + 1.4, rates: flying(3.0, 1.4), label: 'BULLET CAM', slow: true, thru: !!bank, trail: bank ? 1e9 : 0 });
    else if (A && xr && ks) out.push({ cam: 'xr', who: V, at: A, t0: Math.max(start, c.fl.spray ? s0 : ks.t - 0.5), t1: imp + 1.5, rates: flying(1.8, 1.5), label: 'X-RAY CAM', slow: true, xr: true });
    else if (A) out.push({ cam: pick(shooterCams), who: A, at: V, t0: s0, t1: t + 0.6, rate: sr, label: 'SUPER SLO-MO', slow: true });
    if (A && bank && evI >= 0) out.push({ cam: 'event', who: A, at: V, t0: Math.max(start, ks!.t - 0.05), t1: imp + 1.3, rates: flying(2.6, 1.3), label: bank[evI].k === 'r' ? 'RICOCHET CAM' : 'WALL CAM', slow: true, thru: true, trail: 1e9, ev: evI });
    if (V && A && !bank) out.push({ cam: pick(['helmet', 'ots']), who: V, at: A, t0: t - 1.0, t1: Math.max(t, imp) + 0.5, rate: 0.4, label: officerShoots ? 'SUSPECT CAM' : 'OFFICER CAM', slow: true });
    for (const s of out) s.dur = durOf(s);
    return out;
  }
  // how fast a segment plays clip time: its rate, or (rates: [until, rate] pairs) the one for that stretch
  function rateAt(s: Seg, tau: number) { if (!s.rates) return s.rate; for (const [u, r] of s.rates) if (tau < u) return r; return s.rates[s.rates.length - 1][1]; }
  function durOf(s: Seg) {
    if (!s.rates) return (s.t1 - s.t0) / s.rate;
    let d = 0, t = s.t0;
    for (const [u, r] of s.rates) { const e = Math.min(u, s.t1); if (e > t) { d += (e - t) / r; t = e; } }
    if (s.t1 > t) d += (s.t1 - t) / s.rates[s.rates.length - 1][1];
    return d;
  }
  function next() {
    clearRigs();
    P.seg = (P.seg + 1) % P.prog.length; P.st = 0;
    const s = P.prog[P.seg];
    fxr = G_U.rng(((s.seed | 0) ^ 0xb100d) >>> 0);
    s.react = null; s.fired = false; s.kn = 0; s.mSt = null; s.snapDoors = true; s.prevTau = null; s.xp = null; s.frz = null; s.frzCand = null; s.look = null; s.lookT = null; s.fq = null; s.fp = null; if (s.cam === 'wide') { s.pos = null; s.shot = null; } s.cp = null; if (s.rates) s.rate = s.rates[0][1];
    acClear();
    if (s.kind === 'clip') {
      buildRigs(s.clip); s.tau = s.t0; if (s.xr) overlayFor(s);
      if (s.thru) { const r = P.rigs.get(s.clip.v); if (r) r.rig.root.traverse((o: any) => o.layers.enable(5)); } // (who's drawn through the walls: draw)
    }
    if (s.kind === 'xray') xrayFor(s.clip, s);
    if (s.kind === 'armour') acFor(s);
    if (s.kind === 'gear') gearStage(s);
    sfxFor(s, 'start');
  }

  // The round that shows what someone's armour did, from what each round recorded (js/ballistics.ts armourLog): a kill or an
  // officer down, the one through it (the killing round if that's it); a save, the hardest of those it stopped. Null if no
  // round in the clip has that to show.
  function armourRound(c: Clip) {
    const kill = c.kind === 'kill' && c.fl.ap && !c.fl.bo && !c.fl.why, down = c.kind === 'down', saved = c.kind === 'saved';
    if (!kill && !down && !saved) return null;
    let best = null;
    for (const sh0 of c.shots) for (const sh of pelletsOf(sh0)) {
      const q = pathOf(sh);
      for (const h of q ? q.hit : []) {
        const a = h[1] === c.v && h[8];
        if (!a || !(saved ? a.e === 'armour' : a.e === 'out' || a.e === 'in') || !a.r[0].k) continue;
        const m = h[3] ? h[3][0] : 0.008, J = 0.5 * m * h[2] * h[2], fl = flightOf(sh), ks = c.killShot;
        const rank = J + (ks && (ks === sh || (ks.t === sh.t && ks.a === sh.a)) ? 1e6 : 0);
        if (!best || rank > best.rank) best = { rank, J: Math.round(J), v: h[2], snap: h[3], a, code: sh.code, am: sh.am, t: sh.t + fl.tof * Math.min(1, fl.xs[h[0]] / Math.max(0.1, fl.len)), p: q!.p[h[0]].slice(0, 3), d: [h[4], h[5], h[6]] };
      }
    }
    return best;
  }

  // ================================================================ acting the clips out
  function clearRigs() {
    for (const r of P.rigs.values()) { if (r.rig.root.parent) r.rig.root.parent.remove(r.rig.root); if (r.rig.dropped && r.rig.dropped.g.parent) r.rig.dropped.g.parent.remove(r.rig.dropped.g); r.rig.dispose && r.rig.dispose(); }
    P.rigs.clear();
    for (const f of P.fx) { if (f.obj.parent) f.obj.parent.remove(f.obj); if (!f.noGeo) f.obj.geometry && f.obj.geometry.dispose(); }
    P.fx = [];
    for (const b of P.bullets || []) { for (const o of [b.mesh, b.glow, b.trail]) if (o.parent) o.parent.remove(o); b.trail.geometry.dispose(); b.trail.material.dispose(); }
    P.bullets = [];
    for (const d of P.drops) if (d.m.parent) d.m.parent.remove(d.m);
    for (const m of P.marks) if (m.parent) m.parent.remove(m);
    if (P.debris) P.debris.clear();
    if (P.map) Damage.reset(P.map); // (the walls whole again: the clip's rounds will cut them)
    P.drops = []; P.marks = [];
    if (P.xo) { for (const m of P.xo.all) { m.geometry.dispose(); m.material.dispose(); } P.xo = null; }
    if (P.nx) { for (const o of [P.nx.mesh, P.nx.streaks]) if (o) { if (o.parent) o.parent.remove(o); o.geometry.dispose(); (o.material as THREE.Material).dispose(); } P.nx = null; }
  }
  function rigFor(k: string, c: Clip | null) {
    const A0 = P.actors.get(k);
    if (!A0) return null;
    // (an officer as they were in this clip: the gun they fired in it, else held when it began; their kit then)
    const sh = c && c.shots.find((s) => s.a === k && s.code), A = A0.kind === 'p' && c ? Object.assign({}, A0, { gun: (sh && sh.code) || (c.guns && c.guns[k]) || A0.gun, kt: (c.kits && c.kits[k]) || A0.kt }) : A0;
    let rig: HlRig;
    if (A.kind === 'e') {
      const def = ENEMIES[A.type!] || {};
      rig = G_Rig.create({ style: A.style || def.style, scale: A.scale, boss: A.boss, leader: A.type === 'leader', seed: A.id * 7919 + 13, dressed: true }) as HlRig;
      if (!A.civ) rig.setKit(G_Rig.armourKit(A.vest, A.helmet, (A.style || def.style) === 'armored', A.face, A.ex));
      if (A.wpn && !A.civ) rig.setGun(A.wpn);
    } else {
      rig = G_Rig.create({ style: 'tactical', color: A.color, animal: A.animal, callName: A.name, seed: String(A.id).length * 977, bare: true, look: A.look }) as HlRig;
      if (A.kt) rig.setKit(A.kt);
      if (A.gun) rig.setGun(A.gun, (A0.skins || {})[A.gun]); // (its stickers, as it had them)
    }
    P.scene.add(rig.root);
    return rig;
  }
  function buildRigs(c: Clip) {
    for (const k of c.keys) { const rig = rigFor(k, c); if (rig) P.rigs.set(k, { rig, died: false, k }); }
  }
  // where an actor is at clip time tau: between the two frames either side
  function stateAt(c: Clip, k: string, tau: number) {
    const F = c.frames;
    let i = 0; while (i < F.length - 1 && F[i + 1].t <= tau) i++;
    const a = F[i] && F[i].a[k], b = F[i + 1] && F[i + 1].a[k];
    if (!a) return b ? b.slice() : null;
    if (!b) return a.slice();
    const u = G_U.clamp((tau - F[i].t) / Math.max(1e-3, F[i + 1].t - F[i].t), 0, 1), o = a.slice();
    for (const j of [0, 1, 2, 4, 6]) o[j] = a[j] + (b[j] - a[j]) * u;
    o[3] = a[3] + G_U.angDiff(a[3], b[3]) * u;
    if (a[7] >= 0 && b[7] >= 0) o[7] = a[7] + (b[7] - a[7]) * u;
    if (a[10] >= 0 && b[10] >= a[10]) o[10] = a[10] + (b[10] - a[10]) * u; // (one reload going on: not one ending and the next starting)
    if (a[11] && b[11]) o[11] = [0, 1, 2].map((j) => a[11][j] + (b[11][j] - a[11][j]) * u).concat(a[11][3]);
    return o;
  }
  // when someone in a clip is killed in it (its victim; a kill sequence's, each of them), or null
  function deathT(c: Clip, k: string) {
    if (c.kind === 'kill' && c.vs) { const x = c.vs.find((q) => q.v === k); return x ? x.d : null; } // (a grenade's: as its chips got to each)
    if (c.kind === 'kill') return k === c.v ? (c.killShot ? Math.max(c.t, c.killShot.t + flightOf(c.killShot).tof) : c.t) : null;
    if (c.kind === 'seq') { const x = c.kills.find((q) => q.v === k); return x ? x.t : null; }
    return null;
  }
  // the moment a clip is about: its victim falling (when the round gets there), or its officer going down
  const momentT = (c: Clip) => (c.kind === 'kill' ? deathT(c, c.v) : c.t);
  function act(s: Seg, dt: number) {
    const c = s.clip, prev = s.tau;
    s.rate = rateAt(s, s.tau);
    s.tau += dt * s.rate;
    // (the bodies fall onto the replayed level's floors and furniture: js/rig.ts collides with the game's map, the
    // hangar's while this plays, so it's this level's for the moment)
    const gm = ReplayEnv.Game!.map; ReplayEnv.Game!.map = P.map;
    try { actRigs(s, c, dt); } finally { ReplayEnv.Game!.map = gm; }
    // the rounds fired in that stretch, and (slowed down) those in the air
    for (const sh of c.shots) if (sh.t > prev && sh.t <= s.tau) fire(sh, s);
    nadesAt(s, prev);
    flyBullets(s);
    // doors: as they were then
    doorsAt(c, s.tau, s.snapDoors); s.snapDoors = false;
    glassAt(s.tau);
    lasersAt(s);
    // the x-ray cam: every wounded organ is lit by the killing moment; the lit ones flare and settle
    if (s.xr && P.xo) {
      if (s.tau >= deathT(c, c.v)! + 0.01) for (const o of P.xo.hit) lightOrgan(o);
      for (const o of P.xo.hit) if (o.lit) { o.pop = Math.max(0, o.pop - dt * 2.5); o.mesh.scale.copy(o.base).multiplyScalar(1 + 0.7 * o.pop + 0.06 * Math.sin(P.time * 9)); }
    }
    // the effects fading (on clip time)
    for (const f of P.fx) {
      f.life -= dt * s.rate; f.obj.material.opacity = Math.max(0, f.life / f.max) * (f.op || 1);
      if (f.mist) f.obj.scale.setScalar(f.obj.userData.grow * (1 - 0.66 * Math.max(0, f.life / f.max)));
    }
    P.fx = P.fx.filter((f) => { if (f.life > 0) return true; if (f.obj.parent) f.obj.parent.remove(f.obj); if (!f.noGeo) f.obj.geometry && f.obj.geometry.dispose(); if (f.mist) f.obj.material.dispose(); return false; });
    bloodStep(dt * s.rate);
  }
  function actRigs(s: Seg, c: Clip, dt: number) {
    const order = [...P.rigs].sort((x, y) => (x[0][0] === 'e' ? 0 : 1) - (y[0][0] === 'e' ? 0 : 1)); // (the officers' hands go where the suspects are)
    for (const [k, r] of order) {
      const p = stateAt(c, k, s.tau);
      if (!p) { r.rig.root.visible = false; continue; }
      r.rig.root.visible = true;
      const dt0 = deathT(c, k), fl = p[5], dead = (dt0 != null && s.tau >= dt0) || (fl & 16);
      if (dead && !r.died) {
        r.died = true;
        const kp = (c.boom && c.boom.p) || (c.a && stateAt(c, c.a, s.tau)), dir = kp ? new T.Vector3(p[0] - kp[0], 0, p[2] - kp[2]).normalize() : new T.Vector3(0, 0, 1); // (away from the killer, or the burst)
        r.rig.die(dir);
        pool(r);
      }
      let pose = fl & 32 ? 'handsup' : fl & 64 ? 'cuffed' : fl & 128 ? 'cower' : null, tk = -1, act = null, crouch = !!(fl & 1);
      const zt = p[7] == null ? -1 : p[7];
      if (k[0] === 'e') {
        // being taken down and zip-tied (as js/views.ts has it): shoved down, then the wrists; the gun as it was
        const tied = !!(fl & 64);
        if (!r.died && !tied && zt >= 0) { pose = 'takedown'; tk = zt; r.rig.zip(zt > 0.8); }
        else if (!r.died && r.rig.zipped !== tied) r.rig.zip(tied);
        if (p[8] === 0 && r.rig.gun && !r.died) r.rig.dropGun();
        else if (r.rig.gun) r.rig.holster(p[8] === 1);
      } else if (zt >= 0) {
        // an officer zip-tying someone: weapon away, down on a knee, hands on them (js/rig.ts zipPoint)
        const tr = P.rigs.get('e' + p[8]);
        act = { kind: 'zip', t: zt, hand: 'R', pull: !!p[9] };
        if (tr && tr.rig.root.visible) (act as Rec).pt = G_Rig.zipPoint(tr.rig, zt, !tr.died);
        crouch = crouch || zt > 0.3;
        r.rig.holster(true); r.zipping = true;
      } else if (r.zipping) { r.zipping = false; r.rig.holster(false); }
      // an officer on a ladder (256) or a zipline (512): weapon slung, hands and feet on the rungs, or hanging off the bar (js/rig.ts)
      if (fl & 768) { if (!r.climbing) { r.climbing = true; r.rig.holster(true); } } else if (r.climbing) { r.climbing = false; r.rig.holster(false); }
      if (k[0] === 'e' && fl & 8 && !r.died) { r.rig.goLimp(); pool(r); } // (a suspect down for good: limp, bleeding out)
      const reload = !r.died && !act && p[10] != null && p[10] >= 0 && p[10] < 1 ? p[10] : -1; // (a magazine change, as it was played)
      const blind = k[0] === 'e' && !r.died ? (fl & 1024 ? 1 : fl & 2048 ? 2 : 0) : 0; // (a flashbang's dazzle: hands to the eyes, reeling)
      r.rig.update(Math.max(0.001, dt * s.rate), { pos: new T.Vector3(p[0], p[1], p[2]), yaw: p[3], pitch: p[4], crouch, prone: !!(fl & 2), climb: fl & 256 ? Level.ladderAt(P.map, p[0], p[2]) : null, zip: !!(fl & 512), alert: !!(fl & 4) && !act && reload < 0 && !(fl & 768) && !blind, lean: p[6], pose, tk, act, reload, blind, state: r.died ? 'dead' : fl & 8 ? 'down' : 'alive' });
    }
  }
  // Lasers, as they were: from the gun in their hands to where it landed then (frame [11]): the line and a glowing dot, from a pool
  function lasersAt(s: Seg) {
    if (!P.las || P.las.root !== P.fxRoot) P.las = { root: P.fxRoot, pool: [] };
    const pool = P.las.pool; let n = 0;
    for (const [k, r] of P.rigs) {
      const p = stateAt(s.clip, k, s.tau), L = p && p[11], gun = r.rig.gun, gi = r.rig.gunInfo;
      if (!L || r.died || !gun || !gi || !gi.muzzles || r.rig.slung || !r.rig.root.visible) continue;
      gun.updateMatrixWorld(true);
      const a = gun.localToWorld(new T.Vector3(gi.muzzles[0][2], gi.muzzles[0][1], -gi.muzzles[0][0])), b = new T.Vector3(L[0], L[1], L[2]), col = L[3] ? 0x30ff40 : 0xff2010;
      let q = pool[n];
      if (!q) {
        const geo = new T.BufferGeometry(); geo.setAttribute('position', Dyn.attr(new T.BufferAttribute(new Float32Array(6), 3)));
        q = pool[n] = { line: new T.Line(geo, new T.LineBasicMaterial({ transparent: true, opacity: 0.6, blending: T.AdditiveBlending, depthWrite: false })), dot: new T.Mesh(glowGeo, new T.MeshBasicMaterial({ transparent: true, blending: T.AdditiveBlending, depthWrite: false })) };
        q.line.frustumCulled = false; P.fxRoot.add(q.line, q.dot);
      }
      const pa = q.line.geometry.attributes.position as THREE.BufferAttribute; pa.setXYZ(0, a.x, a.y, a.z); pa.setXYZ(1, b.x, b.y, b.z); pa.needsUpdate = true;
      q.line.material.color.setHex(col); q.dot.material.color.setHex(col);
      q.dot.position.copy(b); q.dot.scale.setScalar(1.6 + P.cam.position.distanceTo(b) * 0.12);
      q.line.visible = q.dot.visible = true; n++;
    }
    for (; n < pool.length; n++) pool[n].line.visible = pool[n].dot.visible = false;
  }
  const tracerMat = (col: number) => new T.LineBasicMaterial({ color: col, transparent: true, opacity: 1, blending: T.AdditiveBlending, depthWrite: false });
  function fire(sh: Shot, s: Seg) {
    const f = new T.Vector3(...sh.f), r = sh.a && P.rigs.get(sh.a);
    if (r && r.rig.recoil) r.rig.recoil();
    for (const p of pelletsOf(sh)) {
      if (s.slow) bullet(p);
      else {
        for (const h of hitsOf(p)) bleed(h.p, h.dir, h.through); const pf = flightOf(p); for (const e of pf.events) struck(e); const line = new T.Line(new T.BufferGeometry().setFromPoints(pf.verts), tracerMat(0xffd27a)); line.material.opacity = sh.tos ? 0.6 : 1; P.fxRoot.add(line); P.fx.push({ obj: line, life: 0.12, max: 0.12, op: line.material.opacity }); }
    }
    const fl = new T.Mesh(new T.SphereGeometry(0.09, 8, 6), new T.MeshBasicMaterial({ color: 0xffc060, transparent: true, blending: T.AdditiveBlending, depthWrite: false })); fl.position.copy(f); P.fxRoot.add(fl);
    P.fx.push({ obj: fl, life: 0.06, max: 0.06 });
    // the gunfire, from the TV (in a video too)
    if (P.vol > 0.05 || AT.ctx || AT.rec) tvShot(sh, s);
  }
  // A round's flight, from its gun and load (the game's own speed downrange: roundSpeed): from f to to (where it hit),
  // its speed and time at each step of the way, and how far gravity's pulled it below the bore line by then (cached on
  // the shot). xAt(t): how far it's gone t seconds after leaving the muzzle.
  function flightOf(sh: Shot) {
    if (sh.fl) return sh.fl;
    const def = defOf(sh.code);
    let am = sh.am; try { if (!am && def) am = ballFor(calOf(def)); } catch (e) { /* no caliber */ }
    let m = 0; try { m = def ? Ballistics.projectile(def, am || 'ball').m : 0; } catch (e) { /* no projectile */ }
    const q = pathOf(sh);
    if (q && q.p.length > 1) { // (its real way, as it was recorded: legs, the speed it had at each point of them)
      const verts = q.p.map((a: number[]) => new T.Vector3(a[0], a[1], a[2])), xs = [0], pts = [{ x: 0, t: 0, v: Math.max(30, q.p[0][3]), drop: 0 }];
      verts[0].set(...(sh.f as [number, number, number]));
      for (let i = 1; i < verts.length; i++) {
        const d = verts[i].distanceTo(verts[i - 1]); xs.push(xs[i - 1] + d);
        const v = Math.max(30, q.p[i][3]), t = pts[i - 1].t + d / ((v + pts[i - 1].v) / 2);
        pts.push({ x: xs[i], t, v, drop: 0.5 * 9.81 * t * t });
      }
      const N = pts.length - 1, len = Math.max(0.1, xs[N]), dirs = verts.slice(1).map((v: THREE.Vector3, i: number) => v.clone().sub(verts[i]).normalize());
      const leg = (x: number) => { let i = 0; while (i < N - 1 && xs[i + 1] <= x) i++; return i; }, dirAt = (x: number) => dirs[leg(x)];
      const pos = (x: number) => { const i = leg(x); return verts[i].clone().addScaledVector(dirs[i], x - xs[i]); };
      const along = (k: 'x' | 't' | 'v' | 'drop', v: number) => { for (let i = 1; i <= N; i++) if (pts[i][k] >= v) { const a = pts[i - 1], b = pts[i], u = (v - a[k]) / Math.max(1e-9, b[k] - a[k]); return { x: a.x + (b.x - a.x) * u, t: a.t + (b.t - a.t) * u, v: a.v + (b.v - a.v) * u, drop: a.drop + (b.drop - a.drop) * u }; } return pts[N]; };
      return (sh.fl = { f: verts[0], to: verts[N], len, dir: dirs[0], dirEnd: dirs[N - 1], dirAt, pos, verts, xs, def, am, m, pts, tof: pts[N].t, v0: pts[0].v, vEnd: pts[N].v,
        events: linked(q.ev.map((e: any[]): HlFlightEv => ({ i: e[0], x: xs[e[0]], p: verts[e[0]], k: e[1], fx: e[2], n: [e[3], e[4], e[5]], name: e[6], m: e[7], J: e[8], stop: !!e[9], depth: e[10] || 0, cal: e[11] || 8, dir: dirs[Math.max(0, Math.min(N - 1, e[0] - 1))] }))), at: (t: any) => along('t', t), atX: (x: any) => along('x', x), xAt: (t: any) => along('t', Math.min(t, pts[N].t)).x });
    }
    const f = new T.Vector3(...sh.f), to = new T.Vector3(...sh.to), len = Math.max(0.1, f.distanceTo(to));
    const vAt = (x: number) => { let v = 0; try { v = def ? roundSpeed(def, am || 'ball', x) : 0; } catch (e) { /* no speed */ } return v > 30 ? v : 380; };
    const N = 24, pts = [{ x: 0, t: 0, v: vAt(0), drop: 0 }];
    for (let i = 1; i <= N; i++) { const x = len * i / N, v = vAt(x), t = pts[i - 1].t + (len / N) / ((v + pts[i - 1].v) / 2); pts.push({ x, t, v, drop: 0.5 * 9.81 * t * t }); }
    const tof = pts[N].t, dir0 = to.clone().sub(f).divideScalar(len);
    const along = (k: 'x' | 't' | 'v' | 'drop', v: number) => { for (let i = 1; i <= N; i++) if (pts[i][k] >= v) { const a = pts[i - 1], b = pts[i], u = (v - a[k]) / Math.max(1e-9, b[k] - a[k]); return { x: a.x + (b.x - a.x) * u, t: a.t + (b.t - a.t) * u, v: a.v + (b.v - a.v) * u, drop: a.drop + (b.drop - a.drop) * u }; } return pts[N]; };
    return (sh.fl = { f, to, len, dir: dir0, dirEnd: dir0, dirAt: () => dir0, pos: (x: number) => f.clone().addScaledVector(dir0, x), verts: [f, to], xs: [0, len], events: [], def, am, m, pts, tof, v0: pts[0].v, vEnd: pts[N].v, at: (t: any) => along('t', t), atX: (x: any) => along('x', x), xAt: (t: any) => along('t', Math.min(t, tof)).x });
  }
  // A round in the air, slowed down: the bullet (a small brass slug, glowing), a trail behind it, a spark where it lands.
  // (In the x-ray cam, the killer's carries on 45 cm into the body, through what it hit inside.)
  const bulletGeo = new T.CylinderGeometry(0.0045, 0.0055, 0.032, 8), bulletMat = new T.MeshBasicMaterial({ color: 0xffc46a });
  const glowGeo = new T.SphereGeometry(0.011, 10, 8), glowMat = new T.MeshBasicMaterial({ color: 0xffa030, transparent: true, opacity: 0.6, blending: T.AdditiveBlending, depthWrite: false });
  function bullet(sh: Shot) {
    const fl = flightOf(sh), s = P.prog[P.seg], mesh = new T.Mesh(bulletGeo, bulletMat), glow = new T.Mesh(glowGeo, glowMat);
    mesh.quaternion.setFromUnitVectors(new T.Vector3(0, 1, 0), fl.dir);
    const tg = new T.BufferGeometry(); tg.setAttribute('position', Dyn.attr(new T.Float32BufferAttribute((fl.verts.length + 2) * 3, 3)));
    const trail = new T.Line(tg, tracerMat(0xffe0a0));
    P.fxRoot.add(mesh, glow, trail);
    const ext = s && s.xr && sh.a === s.clip.a ? 0.45 : 0;
    P.bullets.push({ sh, fl, mesh, glow, trail, ext, extT: ext / fl.vEnd, prev: fl.f.clone(), done: false, hits: hitsOf(sh), evs: fl.events.map((e: HlFlightEv) => Object.assign({}, e)) });
  }
  const _yUp = new T.Vector3(0, 1, 0), holeGeo = new T.CircleGeometry(0.5, 12);
  // A round reaches something it went through or off (flightOf events): the damage it did (js/scars.ts, as in the game), what it
  // threw out of it, and a flash
  // (each way in with the way out of the same thing, if it came out: e.then)
  function linked(evs: HlFlightEv[]) { evs.forEach((e, i) => { if (e.k === 'e' && evs[i + 1] && evs[i + 1].k === 'x') e.then = evs[i + 1]; }); return evs; }
  function struck(e: any) {
    const fxs = (G_R.IMPACT as Record<string, any>)[e.fx] || G_R.IMPACT.stone, col = e.k === 'r' ? 0xfff0c0 : (fxs.s || fxs.d)[0];
    if (e.m !== '' && e.name !== 'armour') {
      const rec = e.k === 'e' && P.map ? Damage.ofEvent(e, e.then) : null, cut = rec && Damage.apply(P.map, rec) ? Damage.radius(e.m, e.J, e.cal) : e.k === 'x' && e.cutBy ? e.cutBy : 0; // (what it took out of the wall, as it did in the game)
      if (e.then && e.k === 'e') e.then.cutBy = cut * 1.25;
      const o = { m: e.m, fx: e.fx, k: e.k, n: e.n, dir: e.dir, J: e.J, stop: e.stop, cut };
      if (!cut && e.m !== 'glass') for (const m of Scars.meshes(o, e.p, P.fxRoot)) { P.marks.push(m); if (P.marks.length > 160) { const q = P.marks.shift()!; if (q.parent) q.parent.remove(q); } }
      if (P.debris) P.debris.burst(e.p, o);
    }
    const sp = new T.Mesh(new T.SphereGeometry(e.k === 'r' ? 0.09 : 0.06, 8, 6), new T.MeshBasicMaterial({ color: col, transparent: true, blending: T.AdditiveBlending, depthWrite: false })); sp.position.copy(e.p); P.fxRoot.add(sp);
    P.fx.push({ obj: sp, life: 0.08, max: 0.08 });
  }
  function flyBullets(s: Seg) {
    const c = s.clip, w = new T.Vector3(), q = new T.Vector3(), seg = new T.Line3();
    P.bullets = P.bullets.filter((b) => {
      const el = s.tau - b.sh.t, fl = b.fl, end = fl.tof + b.extT;
      if (el > end + (s.trail ? 9 : 0.35)) { for (const o of [b.mesh, b.glow, b.trail]) if (o.parent) o.parent.remove(o); b.trail.geometry.dispose(); b.trail.material.dispose(); return false; }
      const x = el <= fl.tof ? fl.xAt(Math.max(0, el)) : fl.len + Math.min(b.ext, (el - fl.tof) * fl.vEnd), p = fl.pos(x), gone = el >= end;
      b.mesh.visible = b.glow.visible = !gone; b.mesh.position.copy(p); b.glow.position.copy(p);
      b.mesh.quaternion.setFromUnitVectors(_yUp, fl.dirAt(x));
      for (const h of b.hits) if (!h.done && x >= h.x) { h.done = true; bleed(h.p, h.dir, h.through); } // (as it gets to them)
      for (const e of b.evs) if (!e.done && x >= e.x) { e.done = true; struck(e); } // (and to what it went through or off)
      // its trail: the way behind it, round any turn (a metre and a half at most, unless the camera wants it all), fading once it's done
      const from = Math.max(0, x - (s.trail || 1.5)), pa = b.trail.geometry.attributes.position as THREE.BufferAttribute;
      let tn = 0; const put = (q: XYZ) => pa.setXYZ(tn++, q.x, q.y, q.z);
      put(fl.pos(from)); for (let i = 0; i < fl.verts.length; i++) if (fl.xs[i] > from && fl.xs[i] < x) put(fl.verts[i]); put(p);
      b.trail.geometry.setDrawRange(0, tn); pa.needsUpdate = true; b.trail.geometry.computeBoundingSphere();
      b.trail.material.opacity = gone && !s.trail ? Math.max(0, 1 - (el - end) / 0.35) : 0.85;
      // (the x-ray cam: a wounded organ it passes within 22 cm of lights as it gets there)
      if (s.xr && P.xo && b.sh.a === c.a && el >= 0) { seg.set(b.prev, p); for (const o of P.xo.hit) if (!o.lit && seg.closestPointToPoint(o.mesh.getWorldPosition(w), true, q).distanceTo(w) < 0.22) lightOrgan(o); }
      if (el >= fl.tof && !b.hit) { // (where it lands: a spark)
        b.hit = true;
        const sp = new T.Mesh(new T.SphereGeometry(0.07, 8, 6), new T.MeshBasicMaterial({ color: 0xfff0c0, transparent: true, blending: T.AdditiveBlending, depthWrite: false })); sp.position.copy(fl.to); P.fxRoot.add(sp);
        P.fx.push({ obj: sp, life: 0.05, max: 0.05 });
      }
      b.prev.copy(p);
      return true;
    });
  }
  // ---------------------------------------------------------------- grenades, in the replay
  // a clip's grenade: where it went off, when, the throw that took it there, and whether it was a flashbang (a frag's kill: its boom; a
  // flashbang's own clip: its fx). Null for a clip without one.
  function burstOf(c: Clip) {
    if (c.boom) return { p: new T.Vector3(...(c.boom.p as [number, number, number])), t: c.boom.t >= 0 ? c.boom.t : c.t, n: c.boom.nade, flash: false, tb: c.boom.kind === 'tb', sticky: c.boom.kind === 'sticky', s: c.boom.s, cells: c.boom.cells };
    if (c.fx) return { p: new T.Vector3(...(c.fx.p as [number, number, number])), t: c.fx.t, n: c.fx.nade, flash: true, tb: false, sticky: false, s: c.fx.n * 2654435761, cells: undefined as number[][] | undefined };
    return null;
  }
  // The throw's arc, as the grenade flew (js/views.ts predictNade, against the replayed level), bent the last of the way onto where it
  // really went off (a door the game had open, a body it bounced off: the arc's end and the burst can differ a little)
  const arcs = new WeakMap<HlNade, THREE.Vector3[]>();
  function arcOf(n: HlNade, end: THREE.Vector3) {
    let pts = arcs.get(n);
    if (pts) return pts;
    const gm = ReplayEnv.Game!.map; ReplayEnv.Game!.map = P.map;
    try {
      const p0 = new T.Vector3(...(n.p as [number, number, number])), v0 = new T.Vector3(...(n.v as [number, number, number]));
      if (n.arc && n.arc.length > 1) pts = n.arc.map((q) => new T.Vector3(q[0], q[1], q[2])); // (as it flew: kept when it was thrown, nade)
      else if (ReplayEnv.Views) pts = ReplayEnv.Views.predictNade(p0, v0, n.fuse, P.map);
      else { // (the video's worker has no js/views.ts: the same fall, with only the floor it lands on to stop it)
        pts = [p0.clone()];
        for (let t = 0, h = 1 / 60; t < n.fuse; t += h) { v0.y -= 14 * h; p0.addScaledVector(v0, h); if (p0.y < end.y) { p0.y = end.y; v0.y = 0; v0.x *= 0.9; v0.z *= 0.9; } pts.push(p0.clone()); }
      }
    } finally { ReplayEnv.Game!.map = gm; }
    const d = end.clone().sub(pts[pts.length - 1]), N = Math.max(1, pts.length - 1);
    pts.forEach((q, i) => q.addScaledVector(d, i / N));
    arcs.set(n, pts);
    return pts;
  }
  // A frag's chips that went into someone, as rounds of their own (from the burst, at its moment: their paths, js/player.ts fragOne), made
  // once a clip
  const fragSh = new WeakMap<HlBoom, Shot[]>();
  function fragShots(b: HlBoom, t: number) {
    let l = fragSh.get(b);
    if (!l || (l.length !== b.paths.length)) fragSh.set(b, (l = b.paths.map((q) => ({ t, a: b.a || '', f: q.p[0].slice(0, 3), to: q.p[q.p.length - 1].slice(0, 3), code: '', am: '', path: q }))));
    return l;
  }
  // The grenade in a clip, played (once a step, after its rounds): it in the air or rolling, until it goes off; then the bang (a frag's
  // fireball and smoke, its chips: those that hit someone, slowed with the replay as its rounds are, bleeding where they go in, and a
  // spray of those that didn't, out to the walls; a flashbang's white flash)
  const _nUp = new T.Vector3(0, 1, 0);
  function nadesAt(s: Seg, prev: number) {
    const c = s.clip, B = burstOf(c);
    if (!B) return;
    if (!P.nx) {
      const K = B.flash || B.tb ? 0 : B.sticky ? 30 : 90, rr = G_U.rng((B.s >>> 0) || 1), dirs = new Float32Array(K * 3), lens = new Float32Array(K), vs = new Float32Array(K);
      for (let i = 0; i < K; i++) { // (the rest of the burst: a few of its chips each way, out to whatever stopped them)
        const cz = 2 * rr() - 1, r = Math.sqrt(1 - cz * cz), a = rr() * 6.283, x = Math.cos(a) * r, z = Math.sin(a) * r;
        dirs[i * 3] = x; dirs[i * 3 + 1] = cz; dirs[i * 3 + 2] = z; vs[i] = (B.sticky ? 1000 : 1350) * (0.85 + 0.3 * rr());
        lens[i] = Math.min(14, Level.raycast(P.map, B.p.x, B.p.y, B.p.z, x, cz, z, 14).t);
      }
      const mesh = new T.Mesh(B.flash ? new T.CylinderGeometry(0.035, 0.035, 0.13, 10) : B.tb ? new T.CylinderGeometry(0.045, 0.045, 0.15, 10) : B.sticky ? new T.SphereGeometry(0.055, 10, 8) : new T.SphereGeometry(0.08, 10, 8), new T.MeshLambertMaterial({ color: B.flash ? 0x7d8388 : B.tb ? 0x4c5634 : B.sticky ? 0x9a8558 : 0x3a4a2a, emissive: 0x220000 }));
      if (B.sticky) mesh.scale.set(1, 0.82, 1); // (a sticky: its squat tan sock, js/views.ts stickyMesh)
      P.fxRoot.add(mesh);
      let streaks = null;
      if (K) {
        const g = new T.BufferGeometry(); g.setAttribute('position', Dyn.attr(new T.BufferAttribute(new Float32Array(K * 6), 3)));
        streaks = new T.LineSegments(g, new T.LineBasicMaterial({ color: 0xffd9a0, transparent: true, opacity: 0.9, blending: T.AdditiveBlending, depthWrite: false }));
        streaks.frustumCulled = false; streaks.visible = false; P.fxRoot.add(streaks);
      }
      P.nx = { mesh, streaks, dirs, lens, vs, bang: false };
    }
    const X = P.nx, tb = B.t, tau = s.tau, gp = B.sticky ? B.p.clone() : B.p.clone().addScaledVector(_nUp, B.flash ? -0.1 : -0.25); // (it lies where it went off, a little lower; a sticky, held where it went off)
    // the grenade: along its arc from the hand, or (no throw seen) where it went off, for the second before
    if (X.mesh) {
      const n = B.n, on = tau < tb && tau >= (n ? n.t : tb - 1.2);
      X.mesh.visible = on;
      if (on && n) { const fly = B.sticky && n.fly != null ? n.fly : tb - n.t, pts = arcOf(n, gp), u = G_U.clamp((tau - n.t) / Math.max(0.05, fly), 0, 1) * (pts.length - 1), i = Math.min(pts.length - 2, Math.floor(u)); X.mesh.position.copy(pts[i]).lerp(pts[i + 1], u - i); if (tau - n.t < fly) X.mesh.rotation.set(tau * 9, tau * 5, 0); } // (a sticky: along its flight, then held still where it went off)
      else if (on) X.mesh.position.copy(gp);
      (X.mesh.material as THREE.MeshLambertMaterial).emissive.setHex(Math.floor(tau * 8) % 2 ? 0xff2200 : 0x220000);
    }
    if (!X.bang && tau >= tb && prev < tb + 0.05) { // the bang
      X.bang = true;
      const puff = (col: number, grow: number, life: number, op: number, add: boolean) => {
        const m = new T.Mesh(dropGeo, new T.MeshBasicMaterial({ color: col, transparent: true, opacity: op, depthWrite: false, blending: add ? T.AdditiveBlending : T.NormalBlending }));
        m.position.copy(B.p); m.scale.setScalar(grow * 0.34); m.userData.grow = grow; P.fxRoot.add(m); P.fx.push({ obj: m, life, max: life, op, mist: true, noGeo: true });
      };
      if (B.flash) { puff(0xffffff, 3.2, 0.3, 1, true); puff(0xfff4d0, 1.2, 0.6, 0.8, true); }
      else if (B.tb) { // a thermobaric: its fireball through the room it filled (js/player.ts tbModel, against the replayed level), and the soot after
        let cells: number[][] = [];
        if (B.cells && B.cells.length) cells = B.cells.map((c) => c.slice()); // (as it went off: boom)
        else try { const M = ReplayEnv.Me && ReplayEnv.Me.tbModel ? ReplayEnv.Me.tbModel(P.map, B.p) : null; if (M) for (let i = 0; i < M.cloud; i += 2) { const c = M.fill.order[i]; cells.push([((c % P.map.W) + 0.5) * Level.TS, ((c / P.map.W | 0) + 0.5) * Level.TS, M.fill.d[i]]); } } catch (e) { cells = []; }
        if (!cells.length) cells = [[B.p.x, B.p.z, 0]];
        puff(0xffffff, 1.4, 0.02, 1, true);
        for (const [x, z, d] of cells.slice(0, 60)) {
          const m = new T.Mesh(dropGeo, new T.MeshBasicMaterial({ color: d < 2 ? 0xffd080 : 0xff8a30, transparent: true, opacity: 0.9, depthWrite: false, blending: T.AdditiveBlending }));
          m.position.set(x, B.p.y + 0.8, z); m.scale.setScalar(0.4); m.userData.grow = 2.6; P.fxRoot.add(m); P.fx.push({ obj: m, life: 0.9 + d * 0.04, max: 0.9 + d * 0.04, op: 0.9, mist: true, noGeo: true });
        }
        puff(0x2a2622, 5, 3, 0.5, false);
      } else {
        puff(0xffffff, 0.7, 0.004, 1, true); puff(0xffa040, 1.5, 0.012, 0.95, true); puff(0x8a8478, 2.4, 0.9, 0.5, false);
        // its chips that went in: as rounds (slowed: each flown along its path; live, all at once), and a few wounds' blood a body
        const per: Record<string, number> = {};
        for (const p of fragShots(c.boom!, tb)) {
          const keep = (h: HlHit) => (per[h.k] = (per[h.k] || 0) + 1) <= 5;
          if (s.slow) { bullet(p); const b = P.bullets[P.bullets.length - 1]; b.hits = b.hits.filter(keep); b.evs = []; }
          else {
            for (const h of hitsOf(p).filter(keep)) bleed(h.p, h.dir, h.through);
            const line = new T.Line(new T.BufferGeometry().setFromPoints(flightOf(p).verts), tracerMat(0xffd9a0)); P.fxRoot.add(line); P.fx.push({ obj: line, life: 0.15, max: 0.15 });
          }
        }
      }
    }
    // the rest of the chips: out from the burst at their own speed, a streak a metre long, gone at the walls; fading once they're all out
    if (X.streaks) {
      const el = tau - tb, pa = X.streaks.geometry.attributes.position as THREE.BufferAttribute, K = X.lens.length, o = B.p;
      X.streaks.visible = el >= 0 && el < 0.2;
      if (X.streaks.visible) {
        for (let i = 0; i < K; i++) {
          const hd = Math.min(X.lens[i], el * X.vs[i]), tl = Math.max(0, hd - 1.0), dx = X.dirs[i * 3], dy = X.dirs[i * 3 + 1], dz = X.dirs[i * 3 + 2];
          pa.setXYZ(i * 2, o.x + dx * tl, o.y + dy * tl, o.z + dz * tl); pa.setXYZ(i * 2 + 1, o.x + dx * hd, o.y + dy * hd, o.z + dz * hd);
        }
        pa.needsUpdate = true;
        (X.streaks.material as THREE.LineBasicMaterial).opacity = el < 0.012 ? 0.9 : Math.max(0, 0.9 - (el - 0.012) * 6);
      }
    }
  }
  // A grenade's camera (and a flashbang's): behind it, on the side away from them and a little above, looking past it at them, the
  // grenade near in the picture; set once, where they were as it went off. Straight back first, then round either side (a wall
  // behind it), each as close as it can be with everyone in the picture: the lens widened (up to 100 degrees) or the camera pulled
  // back until the grenade and every one of them (feet to head) are in it.
  function frameBurst(s: Seg, c: Clip, B: THREE.Vector3, tb: number) {
    const pts = [B.clone(), B.clone().setY(B.y - 0.32)], V = new T.Vector3(); // (where it goes off, and where it lies till then: js/highlights.ts nadesAt)
    let n = 0;
    for (const k of s.vs && s.vs.length ? s.vs : [s.at]) {
      const st = k && stateAt(c, k, tb);
      if (!st) continue;
      const f = new T.Vector3(st[0], st[1], st[2]), h = st[5] & 2 ? 0.45 : st[5] & 1 ? 1.25 : 1.8;
      pts.push(f.clone().setY(f.y + 0.05), f.clone().setY(f.y + h)); V.add(f.setY(f.y + h * 0.55)); n++;
    }
    if (n) V.divideScalar(n); else { const w = s.who && stateAt(c, s.who, tb); V.copy(B).add(w ? new T.Vector3(B.x - w[0], 0, B.z - w[2]).setLength(3) : new T.Vector3(3, 0, 0)); }
    const d = V.clone().sub(B).setY(0); if (d.lengthSq() < 1e-4) d.set(1, 0, 0); d.normalize();
    const look = B.clone().lerp(V, 0.5), o = B.clone().add(new T.Vector3(0, 0.1, 0)), v = new T.Vector3();
    let best: { p: THREE.Vector3; fov: number } | null = null, near: { p: THREE.Vector3; fov: number } | null = null;
    // (a little above it first; then higher, over whatever's low behind it: a shelf, a counter)
    found: for (const ang of [0, 0.4, -0.4, 0.8, -0.8, 1.2, -1.2]) for (const back of [0.9, 1.3, 1.8, 2.5, 3.3, 4.2]) tries: for (const hi of [0, 1]) {
      const w = d.clone().applyAxisAngle(_nUp, ang).multiplyScalar(-back); w.y = hi ? 1.1 + back * 0.3 : 0.4 + back * 0.22;
      const l = w.length(); w.divideScalar(l);
      const room = Level.raycast(P.map, o.x, o.y, o.z, w.x, w.y, w.z, l + 0.3).t - 0.25;
      if (room < l) { if (room > 0.6 && !near) near = { p: o.clone().addScaledVector(w, room), fov: 100 }; continue; } // (a wall in the way: the nearest spot short of it, if nothing better)
      const p = o.clone().addScaledVector(w, l);
      _pc.position.copy(p); _pc.lookAt(look); _pc.updateMatrixWorld();
      let need = 0;
      for (const q of pts) { v.copy(q).applyMatrix4(_pc.matrixWorldInverse); if (v.z > -0.2) continue tries; need = Math.max(need, Math.abs(v.y) / -v.z, Math.abs(v.x) / -v.z / _pc.aspect); }
      const fov = 2 * Math.atan(need * 1.15) * 180 / Math.PI;
      if (fov <= 100) { best = { p, fov: Math.max(48, fov) }; break found; }
    }
    const pick = best || near || { p: o.clone().addScaledVector(d, -1.5).add(new T.Vector3(0, 1.0, 0)), fov: 100 };
    s.cp = pick.p; s.fov = pick.fov; s.look = look; s.cmid = V;
  }
  function hipsOf(k: string) { const r = P.rigs.get(k); return r && r.rig.hips ? r.rig.hips.getWorldPosition(new T.Vector3()) : null; }
  // A round's report on the TV: the game's own synthesised gunshot (js/gunaudio.ts: its dry render, no room), quiet,
  // through the TV's speaker (a low-pass), slower and deeper in slow motion, quieter still suppressed; the plain
  // synthesised crack while that render's being made (asked for, for next time). Into the TV's mix: what you hear
  // near a screen, and what a video has.
  function tvShot(sh: Shot, s: Seg) {
    if (AT.rec) { AT.rec.push([AT.t + AT.d, 'g', { code: sh.code, am: sh.am }, { slow: !!s.slow, rate: s.rate }]); return; }
    const def = defOf(sh.code);
    if (!def || !P.au) return;
    const c = actx(), t = anow(), GA = ReplayEnv.GunAudio, rate = s.slow ? G_U.clamp(0.45 + s.rate * 0.5, 0.45, 1) : 1;
    let key = null; try { key = Gunsmith.roundSoundKey(def, sh.am || ballFor(calOf(def))); } catch (e) { /* no key */ }
    const spec = key && GA && GA.spec(key), buf = key && GA && GA.dry.get(key);
    if (!buf && spec && GA.available()) GA.buildDry(key);
    const g = c.createGain(), lp = c.createBiquadFilter();
    lp.type = 'lowpass'; lp.frequency.value = s.slow ? 2200 : 4500; g.gain.value = 0.22 * QUIET; // (a suppressed render is quieter in itself: js/gunshot-synth.ts suppression)
    lp.connect(g); g.connect(adest());
    if (buf) { const src = c.createBufferSource(); src.buffer = buf; src.playbackRate.value = rate * (0.97 + Math.random() * 0.06); src.connect(lp); src.start(t); src.stop(t + buf.duration / rate + 0.05); }
    else if (def.snd) { const sn = c.createBufferSource(); sn.buffer = P.au.buf; const gn = c.createGain(); gn.gain.setValueAtTime(def.snd.vol * 2, t); gn.gain.exponentialRampToValueAtTime(0.001, t + Math.min(0.5, def.snd.len) / rate); sn.playbackRate.value = rate; sn.connect(gn); gn.connect(lp); sn.start(t, Math.random()); sn.stop(t + 0.6 / rate); }
    P.tvShots = (P.tvShots || 0) + 1;
  }
  // ---------------------------------------------------------------- blood
  // The replay keeps where rounds went, not what they hit, so it's worked out here: a round whose path passes through
  // someone in the replay (standing: a capsule from the shins to the neck; lying: round the hips) bleeds there. A puff
  // back out of the entry wound, and (through and through) a spray out of the far side, on with the round, that lands
  // as drops on the floor, and spatter on a wall close behind. Under anyone who dies or goes down, a pool spreads.
  // All on clip time (slowed with the replay), in the replay's own scene, cleared with each segment.
  const dropGeo = new T.SphereGeometry(1, 5, 4), dropMat = new T.MeshBasicMaterial({ color: 0x6e0505 });
  const mistMat = new T.MeshBasicMaterial({ color: 0x8a0a0a, transparent: true, opacity: 0.5, depthWrite: false }), markGeo = new T.PlaneGeometry(1, 1);
  // who a round from f along dir (len m) passes through: [{ x: how far along, p: where, k }], nearest first
  function bodiesOn(f: THREE.Vector3, dir: THREE.Vector3, len: number, shooter: string) {
    const out = [], q = new T.Vector3(), c = new T.Vector3(), w = new T.Vector3();
    for (const [k, r] of P.rigs) {
      if (k === shooter || !r.rig.root.visible) continue;
      const base = r.rig.root.position;
      let x = 0, d;
      if (r.died || r.rig.limp) {
        if (r.rig.hips) r.rig.hips.getWorldPosition(c); else c.copy(base);
        x = G_U.clamp(w.copy(c).sub(f).dot(dir), 0, len); q.copy(f).addScaledVector(dir, x); d = q.distanceTo(c) - 0.3;
      } else {
        c.set(base.x, base.y + 1.0, base.z);
        for (let i = 0; i < 3; i++) { x = G_U.clamp(w.copy(c).sub(f).dot(dir), 0, len); q.copy(f).addScaledVector(dir, x); c.y = G_U.clamp(q.y, base.y + 0.3, base.y + 1.6); }
        d = q.distanceTo(c) - 0.2;
      }
      if (d < 0) out.push({ x, p: q.clone(), k });
    }
    return out.sort((a, b) => a.x - b.x);
  }
  // the blood's dice (its drops, the spatter's turn and size): the segment's own (next), so the broadcast, the video and every machine splash the same
  let fxr: () => number = Math.random;
  function mark(kind: string, p: THREE.Vector3, size: number, n?: number[]) {
    const m = kind === 'hole' ? new T.Mesh(holeGeo, P.holeMat || (P.holeMat = new T.MeshBasicMaterial({ color: 0x0c0b0a }))) : new T.Mesh(markGeo, G_R.bloodMaterials()[kind]); m.renderOrder = 1;
    if (n) { m.position.set(p.x + n[0] * 0.012, p.y + n[1] * 0.012, p.z + n[2] * 0.012); m.lookAt(p.x + n[0], p.y + n[1], p.z + n[2]); m.rotation.z = fxr() * 6.28; }
    else { m.position.set(p.x, p.y + 0.004, p.z); m.rotation.set(-Math.PI / 2, 0, fxr() * 6.28); }
    m.scale.set(size * (0.8 + fxr() * 0.5), size * (0.8 + fxr() * 0.5), 1);
    P.fxRoot.add(m); P.marks.push(m);
    if (P.marks.length > 160) { const o = P.marks.shift()!; if (o.parent) o.parent.remove(o); }
    return m;
  }
  const floorAt = (x: number, z: number, y: number) => Level.groundAt(P.map, x, z, 0.01, y);
  function bleed(p: THREE.Vector3, dir: THREE.Vector3, through: boolean) {
    const rnd = (a: number) => (fxr() - 0.5) * a;
    const n = through ? 18 : 7;
    for (let i = 0; i < n; i++) {
      const back = !through || i < 5;
      const v = dir.clone().multiplyScalar(back ? -(0.5 + fxr()) : 2 + fxr() * 3.5).add(new T.Vector3(rnd(1.6), fxr() * 1.2, rnd(1.6)));
      const m = new T.Mesh(dropGeo, dropMat); m.scale.setScalar(0.007 + fxr() * 0.014);
      m.position.copy(p).addScaledVector(dir, back ? -0.03 : 0.22); P.fxRoot.add(m);
      P.drops.push({ m, v, life: 1.6 });
    }
    // the mist: a burst that spreads and fades, at each wound
    for (const [o, sz] of through ? [[-0.03, 0.12], [0.24, 0.2]] : [[-0.03, 0.12]]) {
      const mist = new T.Mesh(dropGeo, mistMat.clone()); mist.position.copy(p).addScaledVector(dir, o); mist.scale.setScalar(sz); mist.userData.grow = sz * 3; P.fxRoot.add(mist);
      P.fx.push({ obj: mist, life: 0.3, max: 0.3, op: 0.5, mist: true, noGeo: true });
    }
    if (through && P.map) { // (spatter on a wall close behind them)
      const o = p.clone().addScaledVector(dir, 0.3), hit = Level.raycast(P.map, o.x, o.y, o.z, dir.x, dir.y, dir.z, 2.2);
      if (hit && hit.t < 2.2 && hit.n) mark('spatter', o.addScaledVector(dir, hit.t), 0.3 + fxr() * 0.25 * (1 - hit.t / 2.2), Array.isArray(hit.n) ? hit.n : [hit.n.x, hit.n.y, hit.n.z]);
    }
  }
  // the blood in the air falling (clip time), and the pools spreading
  function bloodStep(h: number) {
    P.drops = P.drops.filter((d) => {
      d.v.y -= 9.8 * h; d.m.position.addScaledVector(d.v, h); d.life -= h;
      const q = d.m.position, g = floorAt(q.x, q.z, q.y + 0.05);
      if (q.y <= g) { const sp = Math.hypot(d.v.x, d.v.z); mark('drop', new T.Vector3(q.x, g, q.z), 0.035 + d.m.scale.x * 2 + Math.min(0.05, sp * 0.012)); d.life = 0; }
      if (d.life > 0) return true;
      if (d.m.parent) d.m.parent.remove(d.m);
      return false;
    });
    for (const r of P.rigs.values()) if (r.pool) {
      r.poolT! += h;
      const c = r.rig.hips ? r.rig.hips.getWorldPosition(new T.Vector3()) : r.rig.root.position;
      if (r.poolT! < 1.5) r.pool.position.set(c.x, floorAt(c.x, c.z, c.y + 0.3) + 0.003, c.z); // (under them as they settle)
      const s = Math.min(0.75, 0.06 + 0.14 * r.poolT!); r.pool.scale.set(s, s, 1);
    }
  }
  function pool(r: HlRigRec) { if (r.pool) return; r.poolT = 0; r.pool = mark('pool', r.rig.root.position.clone(), 0.06); r.pool.scale.set(0.06, 0.06, 1); }
  // a round fired in the replay: whoever's in its way bleeds (after `delay` clip seconds, scaled by how far along they are)
  function hitsOf(sh: Shot): HlHit[] {
    const q = pathOf(sh);
    if (q && q.p.length > 1) { const fl = flightOf(sh); return q.hit.filter((h: any[]) => P.rigs.has(h[1])).map((h: any[]) => ({ x: fl.xs[h[0]], p: fl.verts[h[0]], k: h[1], dir: new T.Vector3(h[4], h[5], h[6]), through: !!h[7] })); } // (who it really went into)
    const f = new T.Vector3(...sh.f), to = new T.Vector3(...sh.to), len = f.distanceTo(to);
    if (len < 0.05) return [];
    const dir = to.clone().sub(f).divideScalar(len), hits = bodiesOn(f, dir, len + 0.15, sh.a);
    return hits.map((h, i) => Object.assign(h, { dir, through: i < hits.length - 1 || len - h.x > 0.35 }));
  }
  // The doors as they were: every one from its state when the clip's frames began (c.doorInit), then as the clip's own
  // door events have them, swinging (snapped at a segment's first frame, not swung over from the last clip's). The
  // replayed level's door solids follow (js/world.ts door), so the cameras' sight lines and the falling bodies see them.
  // the panes as they were: whole till they were shot out
  function glassAt(tau: number) { for (const g of P.glass || []) { const pane = P.map && P.map.winMeshes && P.map.winMeshes[g.id]; if (!pane) continue; if (g.p) { const m = Damage.crack(pane as THREE.Mesh, new T.Vector3(...(g.p as [number, number, number]))); if (m) m.visible = tau >= g.t; } else pane.visible = tau < g.t; } }
  function doorsAt(c: Clip, tau: number, snap: boolean) {
    const map = P.map, dm = map && map.doorMeshes;
    if (!dm) return;
    if (!c._byDoor) { c._byDoor = new Map(); for (const d of c.doors) { let l = c._byDoor.get(d.i); if (!l) c._byDoor.set(d.i, (l = [])); l.push(d); } }
    const init = c.doorInit || {}, n = Math.max(dm.length, 0);
    for (let i = 0; i < n; i++) {
      const piv = dm[i], l = c._byDoor.get(i);
      if (!piv || (init[i] == null && !l)) continue;
      // (shot off its hinges: where its fall's got to, or lying where it fell)
      const fell = init['f' + i] ? { t: -1e3, fall: init['f' + i] } : l && l.find((d) => d.fall && d.t <= tau);
      if (fell) {
        const dd = map.doors[i], u = piv.userData;
        u.track = u.track && u.trackOf === fell ? u.track : Damage.fallTrack(map, dd, fell.fall[0], fell.fall[1], fell.fall[2]); u.trackOf = fell; u.centre = u.track.centre;
        const fr = u.track.frames; Damage.setPose(piv, u, fr[Math.min(fr.length - 1, Math.floor((tau - fell.t) * 60))], dd.fy || 0);
        continue;
      }
      if (piv.userData.track) { const u = piv.userData; u.track = null; piv.quaternion.identity(); piv.rotation.y = u.base; piv.position.copy(u.p0); }
      let before = null; if (l) for (const d of l) if (d.t <= tau) before = d;
      const open = before ? before.open : init[i] != null ? init[i] : !l![0].open, kicked = before && before.kicked && tau - before.t < 0.3;
      const u = piv.userData, tgt = open ? 1 : 0;
      u.rAng = snap || u.rAng == null ? tgt : u.rAng + (tgt - u.rAng) * Math.min(1, (kicked ? 0.6 : 0.12));
      piv.rotation.y = u.base + u.rAng * Math.PI / 2 * 0.95 * (u.sign || 1);
      const d = map.doors && map.doors[i];
      if (d && !!d.open !== open && map.world) { d.open = open; try { World.door(map.world, map, d); } catch (e) { /* no solid for it */ } }
    }
  }

  // ================================================================ the cameras
  const _a = new T.Vector3(), _b = new T.Vector3();
  // a mesh the lens is inside (or within the near plane of): its box in its own frame, grown by 6 cm
  const _inv = new T.Matrix4(), _lp = new T.Vector3(), _bx = new T.Box3(), _sc = new T.Vector3();
  function blocking(p: THREE.Vector3) {
    const out: THREE.Object3D[] = [];
    for (const r of P.rigs.values()) {
      if (!r.rig.root.visible) continue;
      r.rig.root.updateMatrixWorld(true);
      r.rig.root.traverse((o: any) => {
        if (!o.isMesh || !o.visible || !o.geometry || P.hide.includes(o)) return;
        for (let q = o.parent; q; q = q.parent) if (!q.visible || P.hide.includes(q)) return;
        if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
        _lp.copy(p).applyMatrix4(_inv.copy(o.matrixWorld).invert());
        _sc.setFromMatrixScale(o.matrixWorld); const m = 0.06 / Math.max(1e-3, Math.min(_sc.x, _sc.y, _sc.z));
        if (_bx.copy(o.geometry.boundingBox).expandByScalar(m).containsPoint(_lp)) out.push(o);
      });
    }
    return out;
  }
  // keep the lens out of walls and bodies: pulled back toward the head if a wall's between, then nudged out (P.esc)
  // up to 30 cm while it's inside someone; whatever it's still inside isn't drawn for that frame
  function clearance(s: Seg, safe: THREE.Vector3) {
    const cam = P.cam, p = cam.position, map = P.map, d = _a.copy(p).sub(safe), len = d.length();
    const wall = (q: THREE.Vector3) => { const v = q.clone().sub(safe), l = v.length(); if (l < 1e-3) return l; v.divideScalar(l); return Math.min(l, Level.raycast(map, safe.x, safe.y, safe.z, v.x, v.y, v.z, l + 0.15).t - 0.15); };
    if (len > 1e-3) { const t = wall(p); if (t < len) p.copy(safe).addScaledVector(d.normalize(), Math.max(0, t)); }
    // (and off any wall, floor or ceiling beside it, which the line from the head doesn't see)
    for (const [x, y, z] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) { const t = Level.raycast(map, p.x, p.y, p.z, x, y, z, 0.12).t; if (t < 0.12) p.set(p.x - x * (0.12 - t), p.y - y * (0.12 - t), p.z - z * (0.12 - t)); }
    for (let i = 0; i < 15 && blocking(p).length; i++) {
      const q = p.clone().addScaledVector(P.esc, 0.02);
      if (wall(q) < q.distanceTo(safe) - 1e-3) break;
      p.copy(q);
    }
    for (const o of blocking(p)) P.hide.push(o);
  }
  // how far a following camera closes on its target this frame: by the time since it last looked (so it settles the same
  // however often it's drawn), about a sixth of a second to get most of the way
  function ease2(s: Seg) { const t = P.time, k = s.lookT == null ? 1 : 1 - Math.exp(-Math.max(0, t - s.lookT) * 6); s.lookT = t; return k; }
  // The wide angle's camera: somewhere it has both of them (who and at) in the picture, with a clear line to each, all
  // through the clip (checked at five moments of it, people move), side-on to the line between them rather than
  // behind one, as far back as they're far apart, in the room (pulled in short of a wall, under the ceiling); the lens
  // as wide as it must be to fit them both (58 to 80 degrees). 40 places tried; the one with them both in shot most.
  const _pc = new T.PerspectiveCamera(58, 16 / 9, 0.05, 200);
  function pickWide(s: Seg, c: Clip, W0: THREE.Vector3, A0: THREE.Vector3) {
    const map = P.map, pts: [THREE.Vector3, THREE.Vector3, ...number[][]][] = [];
    for (let i = 0; i < 5; i++) {
      const tau = s.t0 + (s.t1 - s.t0) * (i + 0.5) / 5, a = s.who && stateAt(c, s.who, tau), b = s.at && stateAt(c, s.at, tau);
      if (a && b) pts.push([new T.Vector3(a[0], a[1] + 1.35, a[2]), new T.Vector3(b[0], b[1] + 1.2, b[2]), a, b]);
    }
    if (!pts.length) pts.push([W0.clone(), A0.clone()]);
    const mid = new T.Vector3(); let sep = 0;
    for (const [a, b] of pts) { mid.add(a).add(b); sep = Math.max(sep, a.distanceTo(b)); }
    mid.divideScalar(pts.length * 2);
    const line = pts[0][1].clone().sub(pts[0][0]).setY(0); if (line.lengthSq() < 1e-4) line.set(1, 0, 0); line.normalize();
    // how much of someone the camera sees: knees to head and either side of the chest (lower crouched, along the floor
    // prone), the share of those with a clear line (a rack's gaps let one line through where its cartons hide the rest)
    const seen = (p: THREE.Vector3, st: number[]) => {
      if (!st) return 1;
      const fl = st[5] || 0, k = fl & 2 ? 0.2 : fl & 1 ? 0.7 : 1, f = new T.Vector3(st[0], st[1], st[2]), sd = _b.set(p.z - f.z, 0, f.x - p.x).normalize().multiplyScalar(0.18);
      const q = [0.45, 0.85, 1.2, 1.55].map((y) => f.clone().setY(f.y + Math.max(0.15, y * k)));
      q.push(q[2].clone().add(sd), q[2].clone().sub(sd));
      let n = 0; for (const x of q) if (Level.los(map, p.x, p.y, p.z, x.x, x.y, x.z)) n++;
      return n / q.length;
    };
    const inFrame = (p: THREE.Vector3, q: THREE.Vector3, fov: number) => { _pc.fov = fov; _pc.updateProjectionMatrix(); _pc.position.copy(p); _pc.lookAt(mid); _pc.updateMatrixWorld(); const v = q.clone().project(_pc); return v.z < 1 && Math.abs(v.x) < 0.85 && Math.abs(v.y) < 0.8; };
    let best = null;
    const rr = G_U.rng(s.seed >>> 0); // (the segment's own dice: the same tries, so the same angle, everywhere)
    for (let i = 0; i < 40; i++) {
      // round the side of the line between them (either side), up to 50 degrees off square; back as far as they're apart
      const ang = (i % 2 ? 1 : -1) * Math.PI / 2 + (rr() - 0.5) * 1.75, od = line.clone().applyAxisAngle(new T.Vector3(0, 1, 0), ang);
      let r = Math.max(2.8, sep * 0.7 + 1.6) * (0.85 + rr() * 0.45);
      const h = 0.5 + rr() * 0.9;
      const dir = od.clone().add(new T.Vector3(0, h / r, 0)).normalize(), wall = Level.raycast(map, mid.x, mid.y, mid.z, dir.x, dir.y, dir.z, r + 0.4).t;
      if (wall < r + 0.3) { if (wall < 1.6) continue; r = wall - 0.35; } // (in the room: short of the wall behind it)
      const p = mid.clone().addScaledVector(dir, r);
      for (const [x, y, z] of [[0, 1, 0], [0, -1, 0]]) { const t = Level.raycast(map, p.x, p.y, p.z, x, y, z, 0.3).t; if (t < 0.3) p.y -= y * (0.3 - t); } // (under the ceiling, off the floor)
      let sc = 0, fovNeed = 58;
      for (const [a, b, sa, sb] of pts) {
        const va = seen(p, sa), vb = seen(p, sb), la = va >= 0.67, lb = vb >= 0.67;
        let fa = inFrame(p, a, 58), fb = inFrame(p, b, 58);
        if ((!fa || !fb) && la && lb && inFrame(p, a, 80) && inFrame(p, b, 80)) { fa = fb = true; fovNeed = 80; }
        sc += (fa ? va : 0) + (fb ? vb : 0) + (la && fa && lb && fb ? 1.5 : 0);
      }
      sc -= Math.abs(Math.cos(ang)) * 0.4; // (a little against standing behind one of them)
      if (!best || sc > best.sc) best = { p, sc, fov: fovNeed };
    }
    s.pos = best ? best.p : mid.clone().add(new T.Vector3(0, 1.2, 0)).addScaledVector(line.clone().applyAxisAngle(new T.Vector3(0, 1, 0), Math.PI / 2), 3);
    s.fov = best ? best.fov : 70; s.wideScore = best ? best.sc / (pts.length * 3.5) : 0;
  }
  // The wide angle for a long shot (further apart than PAN_D): a camera a few metres off the shooter's side (the side with
  // room, picked once), on them till the shot, then panning along the line to the target over the round's flight (half a
  // second at least: a whip, not a cut) as the lens closes from 55 degrees to one that has the target filling the frame.
  // shot: the killing round's time (or a beat before the kill); imp: when it lands. Returns the lens.
  const PAN_D = 30;
  function panWide(s: Seg, c: Clip, W0: THREE.Vector3, A0: THREE.Vector3, cam: THREE.PerspectiveCamera) {
    if (s.shot == null) {
      const ks = c.kind === 'kill' && c.killShot, q = c.kind === 'seq' && c.kills.find((x) => x.v === s.at);
      s.shot = ks ? ks.t : (q ? q.t : c.t) - 0.3; s.imp = ks ? ks.t + flightOf(ks).tof : q ? q.t : c.t;
    }
    if (!s.pos) {
      const st = stateAt(c, s.who, s.shot), h = st ? new T.Vector3(st[0], st[1] + 1.5, st[2]) : W0.clone();
      const d = A0.clone().sub(h).setY(0).normalize(), side = new T.Vector3(-d.z, 0, d.x);
      let best = null;
      for (const sg of [1, -1]) for (const back of [1.6, 0.6]) {
        const p = h.clone().addScaledVector(side, 2.6 * sg).addScaledVector(d, -back).add(new T.Vector3(0, 0.35, 0)), v = p.clone().sub(h), l = v.length();
        const room = Level.raycast(P.map, h.x, h.y, h.z, v.x / l, v.y / l, v.z / l, l + 0.3).t; // (a clear line from the shooter to it: not in a wall or over the drop)
        if (!best || room > best.room) best = { p: room >= l + 0.2 ? p : h.clone().addScaledVector(v, Math.max(0.4, room - 0.3) / l), room };
        if (room >= l + 0.2) break;
      }
      s.pos = best!.p;
    }
    const k = G_U.clamp((s.tau - s.shot) / Math.max(0.5, s.imp - s.shot), 0, 1);
    const e = k * k * (3 - 2 * k), look = W0.clone().lerp(A0, e), far = s.pos.distanceTo(A0);
    cam.position.copy(s.pos); cam.lookAt(look);
    const tele = G_U.clamp(2 * Math.atan(2.4 / far) * 180 / Math.PI, 2.5, 55); // (a person, and some of the ground round them)
    return 55 + (tele - 55) * e;
  }
  function headOf(k: string) { const r = P.rigs.get(k); return r && r.rig.head ? r.rig.head.getWorldPosition(new T.Vector3()) : null; }
  function camFor(s: Seg) {
    const c = s.clip, cam = P.cam;
    // (a kill sequence: looking at whoever's next, the fixed camera picked again when that changes)
    if (c.kind === 'seq') { const nx = (c.kills.find((q: HlKillEntry) => q.t >= s.tau - 0.4) || c.kills[c.kills.length - 1]).v; if (nx !== s.at) { s.at = nx; s.pos = null; s.shot = null; } }
    const who = s.who && stateAt(c, s.who, s.tau), at = s.at && stateAt(c, s.at, s.tau);
    P.hide = []; P.esc = P.esc || new T.Vector3(); P.esc.set(0, 1, 0);
    const W0 = who ? new T.Vector3(who[0], who[1] + 1.5, who[2]) : c.at.clone().setY(1.5), A0 = at ? new T.Vector3(at[0], at[1] + 1.2, at[2]) : c.at.clone().setY(1.2);
    let fov = 60;
    if (s.cam === 'wide' && s.who && s.at && s.who !== s.at && Math.hypot(W0.x - A0.x, W0.z - A0.z) > PAN_D) {
      // too far apart to have both in one picture (a shot across the Sandia gorge): beside the shooter, panning to the
      // target as the round goes, the lens closing on them (panWide)
      fov = panWide(s, c, W0, A0, cam);
    } else if (s.cam === 'wide') {
      // a fixed camera in the room that keeps them both in the picture (picked once: js/highlights.ts pickWide)
      if (!s.pos) pickWide(s, c, W0, A0);
      cam.position.copy(s.pos!); cam.lookAt(W0.clone().add(A0).multiplyScalar(0.5)); fov = s.fov || 58;
    } else if (s.cam === 'helmet') {
      // at the brow, a little to the side, looking where they look: their own head (and helmet) left out of the picture,
      // so what shows is their gun and hands, and what they're shooting at
      const h = headOf(s.who) || W0, d = A0.clone().sub(h).normalize(), side = new T.Vector3(-d.z, 0, d.x).normalize();
      cam.position.copy(h).addScaledVector(d, 0.06).addScaledVector(side, 0.07).add(new T.Vector3(0, 0.07, 0)); cam.lookAt(A0); fov = 92;
      const r = P.rigs.get(s.who); if (r && r.rig.head) P.hide.push(r.rig.head);
      if (r && r.rig.hairMesh) P.hide.push(r.rig.hairMesh);
      P.esc.copy(d);
    } else if (s.cam === 'gun') {
      // clamped to the right of the handguard, ahead of the hands (forward is -z; its length from its own meshes)
      const r = P.rigs.get(s.who), g = r && r.rig.gun;
      if (g) {
        g.updateWorldMatrix(true, true);
        if (!r.gunBox) { const inv = new T.Matrix4().copy(g.matrixWorld).invert(), b = new T.Box3(); g.traverse((o: any) => { if (o.isMesh && o.geometry) { if (!o.geometry.boundingBox) o.geometry.computeBoundingBox(); b.union(o.geometry.boundingBox.clone().applyMatrix4(new T.Matrix4().multiplyMatrices(inv, o.matrixWorld))); } }); r.gunBox = b; }
        const b = r.gunBox, z = b.min.z * 0.55, p = g.localToWorld(_a.set(b.max.x + 0.09, b.max.y + 0.04, z)), f = g.localToWorld(_b.set(0, 0, -3));
        cam.position.copy(p); cam.lookAt(f);
        P.esc.copy(g.localToWorld(new T.Vector3(1, 0, z))).sub(g.localToWorld(new T.Vector3(0, 0, z))).normalize(); // (out to the side)
      }
      else { cam.position.copy(W0); cam.lookAt(A0); }
      fov = 74;
    } else if (s.cam === 'xr') {
      // the x-ray cam: close on the suspect's chest from a little to the side of the shooter's line, so the rounds come in
      // across the picture (who: the suspect, at: the shooter). Set up once, where they stand, and left there: it turns
      // to follow them down when they fall (their body, not their head, which ends up on the floor)
      if (!s.xp) {
        const ch = W0.clone().setY(W0.y - 0.25), d = A0.clone().sub(ch).setY(0).normalize(), side = new T.Vector3(-d.z, 0, d.x);
        if (!s.shoulder) s.shoulder = s.seed & 1 ? 1 : -1;
        cam.position.copy(ch).addScaledVector(d, 1.75).addScaledVector(side, 1.05 * s.shoulder).add(new T.Vector3(0, 0.1, 0));
        P.esc.copy(side).multiplyScalar(s.shoulder); clearance(s, ch);
        s.xp = cam.position.clone(); s.xc = ch.clone().addScaledVector(d, 0.35).add(new T.Vector3(0, 0.1, 0)); s.look = s.xc.clone();
      }
      let tgt = s.xc;
      if (P.xo && P.xo.hit.length) { const m = new T.Vector3(); for (const o of P.xo.hit) m.add(o.mesh.getWorldPosition(_b)); tgt = m.divideScalar(P.xo.hit.length); }
      s.look!.lerp(tgt, ease2(s)); cam.position.copy(s.xp); cam.lookAt(s.look!); fov = 50;
      P.hide = blocking(cam.position);
    } else if (s.cam === 'bullet') {
      // the bullet cam: behind the muzzle until it fires, then just behind the round all the way (a hair to the side and
      // above, so it's in the picture), then held back along its line watching them go down
      const fl = flightOf(c.killShot!), el = s.tau - c.killShot!.t, up = new T.Vector3(0, 1, 0), side = new T.Vector3(-fl.dir.z, 0, fl.dir.x).normalize();
      let safe;
      if (el < 0) { cam.position.copy(fl.f).addScaledVector(fl.dir, -0.55).addScaledVector(side, 0.2).addScaledVector(up, 0.07); cam.lookAt(fl.f.clone().addScaledVector(fl.dir, 4)); safe = fl.f; fov = 55; }
      else if (el < fl.tof) {
        // (round every turn it took: following its own line behind it, the look swinging over the metre either side of a turn)
        const xn = fl.xAt(el), bp = fl.pos(xn), dn = fl.dirAt(xn).clone().add(fl.dirAt(Math.max(0, xn - 0.5))).add(fl.dirAt(Math.min(fl.len, xn + 0.5))).normalize(), sd = new T.Vector3(-dn.z, 0, dn.x).normalize();
        cam.position.copy(fl.pos(Math.max(0, xn - 0.3))).addScaledVector(sd, 0.08).addScaledVector(up, 0.045); cam.lookAt(bp.clone().addScaledVector(dn, 2)); safe = bp; fov = 46;
      } else {
        const tgt = hipsOf(c.v) || fl.to; s.look = (s.look || fl.to.clone()).lerp(tgt, ease2(s));
        cam.position.copy(fl.to).addScaledVector(fl.dirEnd, -1.7).addScaledVector(side, 0.35).addScaledVector(up, 0.25); cam.lookAt(s.look); safe = fl.to.clone().addScaledVector(fl.dirEnd, -0.3); fov = 50;
      }
      P.esc.copy(side); clearance(s, safe);
    } else if (s.cam === 'event') {
      // beside where the round went through or off: a ricochet from out in front of the surface, so it comes in one side of the
      // picture and goes out the other (a floor's from off to the side); a wall from the far side of it, looking back along it at
      // the hole and on past to them. Set once, on the side with the room, watching the spot until the round's there, then
      // following it to them and them down
      const ks = c.killShot!, fl = flightOf(ks), e = fl.events[s.ev!] || fl.events[0], el = s.tau - ks.t;
      if (!s.cp) {
        const a = fl.dirAt(Math.max(0, e.x - 0.05)), b = fl.dirAt(e.x + 0.05), bounce = e.k === 'r', n = new T.Vector3(...e.n), side = new T.Vector3(-a.z, 0, a.x).normalize();
        const safe = bounce ? e.p.clone().addScaledVector(n, 0.15) : e.p.clone().addScaledVector(b, 0.35), V3 = (x: number, y: number) => n.clone().multiplyScalar(x).addScaledVector(side, y);
        const way = bounce ? [...(Math.abs(n.y) < 0.7 ? [V3(1.9, 0)] : []), V3(1.3, 1.3), V3(1.3, -1.3)] : [side.clone().multiplyScalar(1.2).addScaledVector(b, 1.1), side.clone().multiplyScalar(-1.2).addScaledVector(b, 1.1)];
        const best = way.map((q) => { q.y += 0.2; const l = q.length(); q.divideScalar(l); return { q, t: Math.min(l, Level.raycast(P.map, safe.x, safe.y, safe.z, q.x, q.y, q.z, l + 0.15).t - 0.15) }; }).sort((x, y) => y.t - x.t)[0];
        s.cp = safe.clone().addScaledVector(best.q, Math.max(0.35, best.t)); s.look = e.p.clone(); P.esc.copy(best.q);
      }
      const tgt = el < fl.pts[e.i].t ? e.p : el < fl.tof ? fl.pos(fl.xAt(el)) : hipsOf(c.v) || fl.to;
      s.look!.lerp(tgt, ease2(s)); cam.position.copy(s.cp!); cam.lookAt(s.look!); fov = 64;
      P.hide = blocking(cam.position);
    } else if (s.cam === 'nade' || s.cam === 'flash') {
      // behind the grenade, looking past it at everyone it got (frameBurst: set once)
      const B = burstOf(c);
      if (!s.cp && B) frameBurst(s, c, B.p, B.t);
      if (s.cp) { cam.position.copy(s.cp); cam.lookAt(s.look!); fov = s.fov || 70; } else { cam.position.copy(W0); cam.lookAt(A0); }
      P.hide = blocking(cam.position);
    } else if (s.cam === 'cuff') {
      // the arrest close-up: low beside them, square to the suspect (who goes down face first, along where they faced,
      // the officer kneeling over them), on whichever side has the room; set once, watching the hands go to the wrists
      if (!s.cp) {
        const q = stateAt(c, s.at, c.t) || [W0.x, W0.y, W0.z, 0], fwd = new T.Vector3(-Math.sin(q[3]), 0, -Math.cos(q[3])), side = new T.Vector3(-fwd.z, 0, fwd.x);
        const mid = new T.Vector3(q[0], q[1] + 0.35, q[2]).addScaledVector(fwd, 0.8);
        const room = (sg: number) => { const v = side.clone().multiplyScalar(sg).addScaledVector(fwd, -0.25).add(new T.Vector3(0, 0.55, 0)).normalize(); return { v, t: Math.min(2.5, Level.raycast(P.map, mid.x, mid.y, mid.z, v.x, v.y, v.z, 2.7).t - 0.2) }; };
        const a = room(1), b = room(-1), best = a.t >= b.t ? a : b;
        s.cp = mid.clone().addScaledVector(best.v, Math.max(0.6, best.t)); s.cmid = mid; s.look = mid.clone();
        P.esc.copy(best.v);
      }
      const r = P.rigs.get(s.at), tgt = r && r.rig.armL && r.rig.armL.tie ? r.rig.armL.tie.getWorldPosition(new T.Vector3()).lerp(s.cmid!, 0.35) : s.cmid!;
      s.look!.lerp(tgt, ease2(s)); cam.position.copy(s.cp); cam.lookAt(s.look!.x, s.look!.y + 0.15, s.look!.z); fov = 60; // (a little above the wrists: the officer's in it too)
      P.hide = blocking(cam.position);
    } else { // over the shoulder
      // (the right shoulder, or the left if a wall's in the way of the right: picked once a shot, so it doesn't jump)
      const h = headOf(s.who) || W0, d = A0.clone().sub(h).setY(0).normalize(), side = new T.Vector3(-d.z, 0, d.x);
      const spot = (sg: number) => h.clone().addScaledVector(d, -0.75).addScaledVector(side, 0.42 * sg).add(new T.Vector3(0, 0.18, 0));
      const room = (q: THREE.Vector3) => { const v = q.clone().sub(h), l = v.length(); v.divideScalar(l); return Math.min(l, Level.raycast(P.map, h.x, h.y, h.z, v.x, v.y, v.z, l + 0.15).t - 0.15) / l; };
      if (!s.shoulder) s.shoulder = room(spot(1)) >= 0.98 || room(spot(1)) >= room(spot(-1)) ? 1 : -1;
      cam.position.copy(spot(s.shoulder)); cam.lookAt(A0); fov = 55;
      P.esc.copy(side).multiplyScalar(s.shoulder);
    }
    if (s.cam !== 'wide' && s.cam !== 'xr' && s.cam !== 'bullet' && s.cam !== 'cuff' && s.cam !== 'event' && s.cam !== 'nade' && s.cam !== 'flash') clearance(s, headOf(s.who) || W0);
    // (someone's own camera once they're dead: it stays where it was when they fell, not on the floor with their head)
    if (s.cam === 'helmet' || s.cam === 'gun' || s.cam === 'ots') {
      const r = P.rigs.get(s.who);
      if (r && r.died && s.cam === 'helmet' && r.rig.head) {
        // (through their eyes as they go down: the head's own facing, a few centimetres in front of it, eased so the
        // fall reads without shaking, kept off the floor and out of the walls)
        const hd = r.rig.head; hd.updateWorldMatrix(true, false);
        const q = hd.getWorldQuaternion(new T.Quaternion()), hp = hd.getWorldPosition(new T.Vector3()), fwd = new T.Vector3(0, 0, -1).applyQuaternion(q);
        const k = ease2(s), tp = hp.clone().addScaledVector(fwd, 0.08).add(new T.Vector3(0, 0.04, 0));
        if (!s.fq) { s.fq = cam.quaternion.clone(); s.fp = cam.position.clone(); }
        s.fq!.slerp(q, k); s.fp!.lerp(tp, k); cam.position.copy(s.fp!); cam.quaternion.copy(s.fq!);
        P.hide = [hd]; if (r.rig.hairMesh) P.hide.push(r.rig.hairMesh); P.esc.copy(fwd); clearance(s, hp);
      }
      else if (r && r.died && s.frzCand) { if (!s.frz) s.frz = s.frzCand; cam.position.copy(s.frz.p); cam.quaternion.copy(s.frz.q); P.hide = blocking(cam.position); }
      else s.frzCand = { p: cam.position.clone(), q: cam.quaternion.clone() };
    }
    // a little handheld drift, more for the action cameras
    if (Math.abs(cam.fov - fov) > 0.1) { cam.fov = fov; cam.updateProjectionMatrix(); }
  }

  // ================================================================ the x-ray breakdown
  function buildXray() {
    P.xs = new T.Scene(); P.xs.background = new T.Color(0x03101c);
    const grid = new T.GridHelper(6, 24, 0x1d6a8a, 0x0c3044); P.xs.add(grid);
    P.xs.add(new T.HemisphereLight(0xcfe8ff, 0x10202a, Math.PI * 1.2));
    P.xcam = new T.PerspectiveCamera(36, 16 / 9, 0.05, 50);
  }
  // the gear room's stand: a turntable under studio lights, the gun on it (its model shared: js/gunmodels.ts world)
  function gearScene() {
    if (!P.gs) {
      P.gs = new T.Scene(); P.gs.background = new T.Color(0x0b1220);
      P.gs.add(new T.HemisphereLight(0xdfe8ff, 0x1a1410, Math.PI * 1.1));
      const key = new T.DirectionalLight(0xffffff, Math.PI * 1.0); key.position.set(1, 2, 1.5); P.gs.add(key);
      const rim = new T.DirectionalLight(0xff9a40, Math.PI * 0.7); rim.position.set(-2, 1, -1.5); P.gs.add(rim);
      const disc = new T.Mesh(new T.CylinderGeometry(0.75, 0.8, 0.06, 40), new T.MeshStandardMaterial({ color: 0x1a2230, roughness: 0.4, metalness: 0.6 })); disc.position.y = -0.3; P.gs.add(disc);
      const ring = new T.Mesh(new T.TorusGeometry(0.78, 0.012, 8, 60), new T.MeshBasicMaterial({ color: 0xffb21a })); ring.rotation.x = Math.PI / 2; ring.position.y = -0.27; P.gs.add(ring);
      P.gpiv = new T.Group(); P.gs.add(P.gpiv);
      P.gcam = new T.PerspectiveCamera(30, 16 / 9, 0.02, 50);
    }
  }
  function gearStage(s: Seg) {
    gearScene();
    while (P.gpiv.children.length) P.gpiv.remove(P.gpiv.children[0]);
    P.gt = null; // (the last stage's tour: gearTourSet)
    let g = null; try { g = GunModels.world(s.code, (((P.actors.get(s.k) || {}) as Actor).skins || {})[s.code]); } catch (e) { /* no model */ }
    if (!g) return;
    const gun = g, pivot = P.gpiv;

    const put = () => { // (centred, the camera back by its size; again when a gun whose packs were still loading comes in: js/gunmodels.ts)
      gun.position.set(0, 0, 0);
      const b = new T.Box3().setFromObject(gun), c = b.getCenter(new T.Vector3()), len = Math.max(0.2, b.getSize(new T.Vector3()).length());
      gun.position.sub(c); pivot.add(gun);
      P.gcam.position.set(0, len * 0.3, len * 2.5); P.gcam.lookAt(0, -0.03, 0);
      P.gcam.setViewOffset(W, H, W * 0.26, -H * 0.04, W, H); // (the gun on the left: the read-out's on the right)
      if (s.tour && s.tour.length) gearTourSet(s, gun);
    };
    put();
    if (gun.userData.pending) GunModels.whenReady(gun, (ok) => { if (ok && pivot.children.includes(gun)) put(); });
  }
  // The tour's own model of the gun: every part as separate slot-tagged meshes (GunModels.display, in the same frame as the turntable's merged
  // one, which stands in for the overview), each part's box, and the materials of its meshes copied so one can be lit and the rest dimmed without
  // touching the shared ones. Hidden until the tour starts (gearTourView swaps it in).
  function gearTourSet(s: Seg, gun: THREE.Object3D) {
    const pivot = P.gpiv, old = P.gt;
    if (old && old.dg.parent) old.dg.parent.remove(old.dg);
    if (old && old.box.parent) old.box.parent.remove(old.box);
    let dg: THREE.Group | null = null, info: any = null; try { const d = GunModels.display(s.def, (((P.actors.get(s.k) || {}) as Actor).skins || {})[s.code]); dg = d.group; info = d.info; } catch (e) { /* no model */ }
    if (!dg) return;
    const gt: any = P.gt = { dg, info, world: gun, poses: null as any, stops: [] as any[], meshes: [] as any[], box: new T.Box3Helper(new T.Box3(), new T.Color(0xffb21a)), ov: { pos: P.gcam.position.clone(), look: new T.Vector3(0, -0.03, 0) }, built: false };
    gt.box.visible = false; dg.visible = false; dg.position.copy(gun.position); pivot.add(dg); pivot.add(gt.box);
    const build = () => {
      pivot.rotation.y = 0; pivot.updateMatrixWorld(true);
      gt.meshes = []; gt.stops = [];
      dg!.traverse((o: any) => {
        if (!o.isMesh) return;
        gt.meshes.push({ o });
      });
      const gb = new T.Box3().setFromObject(dg!);
      gt.stops = s.tour!.slice();
      gt.gb = gb; gt.built = true;
    };
    if (dg.userData.pending) GunModels.whenReady(dg, (ok) => { if (ok && P.gt === gt) build(); }); else build();
  }
  // Where the camera stands for each shot (worked out once, the gun still at R0): the point it looks at from the shot's fractions of the gun's box
  // (glTF axes: the muzzle towards -z, up y, the gun's right +x), the direction to the camera from its [forward, up, side] (side: the side the
  // overview's camera is on), its distance in lengths of the gun. In the world: a centre, a unit direction to the camera, a distance, a roll.
  function gearTourPoses(gt: any, R0: number) {
    const ry = new T.Matrix4().makeRotationY(R0), ryi = new T.Matrix4().makeRotationY(-R0), b = gt.gb, sz = b.getSize(new T.Vector3()), gc = b.getCenter(new T.Vector3());
    const home = Math.sign(gt.ov.pos.clone().applyMatrix4(ryi).x - gc.x) || 1, len = Math.max(sz.z, sz.y, 0.2);
    const pose = (sh: GearShot) => ({
      tw: new T.Vector3(gc.x, b.min.y + sz.y * sh.at[1], b.max.z - sz.z * sh.at[0]).applyMatrix4(ry),
      dir: new T.Vector3(home * sh.dir[2], sh.dir[1], -sh.dir[0]).normalize().applyMatrix4(ry), dist: sh.d * len, roll: sh.roll });
    const poses = gt.stops.map((m: GearStop) => ({ a: pose(m.a), keys: (m.keys || [m.a]).map(pose) }));
    const look = gt.ov.look, v = gt.ov.pos.clone().sub(look);
    return { stops: poses, ov: { tw: look.clone(), dir: v.clone().normalize(), dist: v.length(), roll: 0 } };
  }
  const _gq = new T.Vector3();
  // the camera between two poses: the centre slid across, the direction swung round (the distance swelling a little on the way, so it goes round the gun, not through it)
  function gearMix(a: any, b: any, k: number, ad: number, bd: number, swell = 0.45) {
    const rot = (d: THREE.Vector3, ang: number) => d.clone().applyAxisAngle(_gq.set(0, 1, 0), ang);
    const da = rot(a.dir, ad), db = rot(b.dir, bd), dot = G_U.clamp(da.dot(db), -1, 1), an = Math.acos(dot), sn = Math.sin(an);
    const dir = sn < 1e-3 ? db.clone() : da.clone().multiplyScalar(Math.sin((1 - k) * an) / sn).addScaledVector(db, Math.sin(k * an) / sn);
    const tw = a.tw.clone().lerp(b.tw, k), dist = (a.dist + (b.dist - a.dist) * k) * (1 + swell * Math.sin(Math.PI * k) * an / Math.PI);
    return { tw, pos: tw.clone().addScaledVector(dir.normalize(), dist) };
  }
  // A smooth path through a slow move's keys at k (0 to 1): Catmull-Rom through each key's look point, its way to the camera (kept a unit
  // vector), its distance and its tilt, so the camera travels, turns round the gun and re-aims all at once rather than sliding along one line
  function gearPath(keys: any[], k: number) {
    const n = keys.length;
    if (n < 2) return { tw: keys[0].tw.clone(), pos: keys[0].tw.clone().addScaledVector(keys[0].dir, keys[0].dist), roll: keys[0].roll };
    const f = G_U.clamp(k, 0, 1) * (n - 1), i = Math.min(n - 2, Math.floor(f)), u = f - i;
    const K = (j: number) => keys[G_U.clamp(j, 0, n - 1)], cr = (a: number, b: number, c: number, d: number) => 0.5 * (2 * b + (c - a) * u + (2 * a - 5 * b + 4 * c - d) * u * u + (3 * b - a - 3 * c + d) * u * u * u);
    const v3 = (get: (q: any) => THREE.Vector3) => { const [a, b, c, d] = [K(i - 1), K(i), K(i + 1), K(i + 2)].map(get); return new T.Vector3(cr(a.x, b.x, c.x, d.x), cr(a.y, b.y, c.y, d.y), cr(a.z, b.z, c.z, d.z)); };
    const sc = (get: (q: any) => number) => cr(get(K(i - 1)), get(K(i)), get(K(i + 1)), get(K(i + 2)));
    const tw = v3((q) => q.tw), dir = v3((q) => q.dir).normalize(), dist = sc((q) => q.dist), roll = sc((q) => q.roll);
    return { tw, pos: tw.clone().addScaledVector(dir, dist), roll };
  }
  // The tour's frame. A move's own path at p (0 to 1 through it): a slow one eased from a to b along it (no swelling out: a steady move), a fast one
  // held at a with a little drift round it; on the way in, from where the last move left off: a snap (fast) or a glide (slow). Then back out
  // to the overview's view.
  function gearTourView(s: Seg, gt: any) {
    const t = P.st - GT_IN, n = gt.stops.length, R0 = GEAR_YAW, last = gt.stops[n - 1], tEnd = last.t0 + last.dur;
    P.gpiv.rotation.y = R0; P.gpiv.updateMatrixWorld(true);
    gt.world.visible = false; gt.dg.visible = true;
    if (!gt.poses) gt.poses = gearTourPoses(gt, R0);
    const ps = gt.poses.stops, ov = gt.poses.ov, snap = (x: number) => 1 - Math.pow(1 - G_U.clamp(x, 0, 1), 3), glide = (x: number) => { x = G_U.clamp(x, 0, 1); return x * x * (3 - 2 * x); };
    const along = (i: number, p: number) => { // (where move i's camera is at p through it)
      const m = gt.stops[i], q = ps[i];
      if (m.tempo === 'slow') return gearPath(q.keys, 0.5 - 0.5 * Math.cos(Math.PI * G_U.clamp(p, 0, 1)));
      return Object.assign(gearMix(q.a, q.a, 0, (p - 0.5) * 0.12, (p - 0.5) * 0.12, 0), { roll: q.a.roll });
    };
    const asPose = (c: any) => ({ tw: c.tw, dir: c.pos.clone().sub(c.tw).normalize(), dist: c.pos.distanceTo(c.tw), roll: c.roll });
    let cam: any, i = -1;
    if (t >= tEnd) { const e = asPose(along(n - 1, 1)), k = snap((t - tEnd) / GT_BACK); cam = gearMix(e, ov, k, 0, 0); cam.roll = e.roll * (1 - k); }
    else {
      i = 0; while (i < n - 1 && t >= gt.stops[i + 1].t0) i++;
      const m = gt.stops[i], u = t - m.t0, here = along(i, u / m.dur), inT = !i ? GT_LEAD : m.tempo === 'slow' ? GT_GLIDE : GT_SNAP;
      if (u < inT) { // (coming in, from where the last one left off; the first, flying in from well back towards its shot: the segment opens on the move)
        const s0 = asPose(along(0, 0)), lead = { tw: s0.tw, dir: s0.dir.clone().applyAxisAngle(_gq.set(0, 1, 0), 0.5).add(_gq.set(0, 0.25, 0)).normalize(), dist: s0.dist * 2.2, roll: s0.roll - 0.1 };
        const from = i ? asPose(along(i - 1, 1)) : lead, k = (!i ? snap : m.tempo === 'slow' ? glide : snap)(u / inT);
        cam = gearMix(from, asPose(here), k, 0, 0, m.tempo === 'slow' ? 0.15 : 0.45); cam.roll = from.roll + (here.roll - from.roll) * k;
      } else cam = here;
    }
    cam.pos.y = Math.max(cam.pos.y, GT_FLOOR); // (never under the turntable's top: a low shot sits on it, looking up)
    P.gcam.position.copy(cam.pos); P.gcam.lookAt(cam.tw); P.gcam.rotateZ(cam.roll || 0); // (a dutch angle: the camera tilted on its own axis)
    gt.box.visible = false;
    gt.last = { cam: cam.pos.clone(), look: cam.tw.clone(), stop: i };
  }
  // The rounds that hit them, run through the x-ray body again (js/ballistics.ts through, traced): each one taken into
  // their frame as they were when it hit (where they were, which way they faced, crouched or not, hands up...: the body
  // posed so, js/highlights.ts xrayPose), against their armour, and its track
  // kept: the line in, the crushed channel, the temporary cavity's reach around it, its fragments, where it came out or
  // stopped. (A round that misses the body as it's posed here, standing, they having been crouched or turning, goes
  // through the middle of the chest the same way instead.)
  function xrayTracks(c: Clip, rig: HlRig, A: Actor | undefined) {
    const B = Ballistics, out: any = [], up = new T.Vector3(0, 1, 0), dT = deathT(c, c.v)! + 0.05;
    rig.root.updateMatrixWorld(true);
    let g = -1;
    out.groups = []; out.gt = []; // (each shot's: how they were when it hit them, and when, in clip time)
    for (const sh0 of c.shots) {
      if (!sh0.a || sh0.a[0] !== 'p' || sh0.t > dT || out.length >= 18) continue;
      const st0 = stateAt(c, c.v, sh0.t); if (st0) xrayPose(rig, st0);
      let gotOne = false;
      for (const sh of pelletsOf(sh0)) {
      if (out.length >= 18) break;
      const st = stateAt(c, c.v, sh.t); if (!st) continue;
      const fl = flightOf(sh), pos = new T.Vector3(st[0], st[1], st[2]), q = pathOf(sh), had = q && q.p.length > 1 ? q.hit.find((x: any[]) => x[1] === c.v) : null;
      const nb = had ? { x: fl.xs[had[0]], dist: 0 } : nearBody(sh.f, sh.to, pos), dw = had ? new T.Vector3(had[4], had[5], had[6]) : fl.dir;
      if (q && q.p.length > 1 && !had) continue; // (it's known not to have gone into them)
      if (nb.dist > 0.3) continue; // (it didn't pass through them)
      if (!gotOne) { gotOne = true; g++; out.groups[g] = st0 || st; out.gt[g] = sh0.t + (fl.tof || 0) * Math.min(1, nb.x / Math.max(0.1, fl.len)); } // (a shot's pellets go in together: its group)
      const u = dw.clone().applyAxisAngle(up, -st[3]).normalize(), o = fl.pos(Math.min(nb.x, fl.len)).addScaledVector(dw, -1.0).sub(pos).applyAxisAngle(up, -st[3]);
      let p0; try { p0 = B.projectile(fl.def || {}, fl.am || 'ball'); } catch (e) { continue; }
      if (had) B.unsnap(p0, had[3]); // (as it was when it got there: whatever it had been through had changed it)
      const vIn = had ? had[2] : fl.atX(Math.min(nb.x, fl.len)).v; // (its speed where it met them)
      const before = had ? fl.events.filter((e) => e.x < nb.x && e.k !== 'x').map((e) => (e.k === 'r' ? 'off ' : '') + e.name) : [];
      const armour = () => (A && A.kind === 'e' && !A.civ ? B.suspectArmour({ def: { vest: A.vest, helmet: A.helmet, face: A.face, ex: A.ex } }) : []);
      let trace: any = [], r = B.through(rig, o, u, vIn, Object.assign({}, p0), armour(), 3, trace);
      if (!r || (!trace.length && !r.stopped)) {
        const ch = new T.Vector3(0, 1.25, 0), w = ch.sub(o); o.add(w.sub(u.clone().multiplyScalar(w.dot(u))));
        trace = []; r = B.through(rig, o, u, vIn, Object.assign({}, p0), armour(), 3, trace);
      }
      if (!r) continue;
      out.push({ sh, g, n: sh0.tos ? sh0.tos.length : 1, vIn, before, o, u, r, trace, frags: trace.frags || [], p: r.p || p0, fl, entryT: r.entryT == null ? 1 : r.entryT, endT: trace.length ? trace[trace.length - 1].t : (r.entryT || 1) });
      }
    }
    return out;
  }
  // its pieces in the x-ray scene, each with where along the round's way it appears (t) so they show as it goes in
  const trackMat = (col: number, op: number, add: boolean) => new T.MeshBasicMaterial({ color: col, transparent: true, opacity: op, depthWrite: false, blending: add ? T.AdditiveBlending : T.NormalBlending });
  function xrayTrackMeshes(k: HlXtrack) {
    const grp = new T.Group(), parts = [], at = (t: number) => k.o.clone().addScaledVector(k.u, t), Y = new T.Vector3(0, 1, 0);
    const seg = (a: THREE.Vector3, b: THREE.Vector3, r: number, mat: THREE.Material) => { const len = a.distanceTo(b); if (len < 1e-4) return null; const m = new T.Mesh(new T.CylinderGeometry(r, r, len, 8), mat); m.position.copy(a).add(b).multiplyScalar(0.5); m.quaternion.setFromUnitVectors(Y, b.clone().sub(a).normalize()); grp.add(m); return m; };
    const line = (a: THREE.Vector3, b: THREE.Vector3, col: number, op: number) => { const l = new T.Line(new T.BufferGeometry().setFromPoints([a, b]), new T.LineBasicMaterial({ color: col, transparent: true, opacity: op, depthWrite: false })); grp.add(l); return l; };
    // the way in, and (through and through) the way out
    parts.push({ obj: line(at(0), at(k.entryT), 0xffe0a0, 0.8), t: 0, kind: 'in' });
    const exit = k.r.exitV > 0 && k.trace.length;
    if (exit) parts.push({ obj: line(at(k.endT), at(k.endT + 0.7), 0xffe0a0, 0.5), t: k.endT, kind: 'out' });
    // the crushed channel (drawn three times its width, to be seen) and the temporary cavity around it, every 2 cm
    const chan = trackMat(0xff2a2a, 0.95, false), cav = trackMat(0xffa030, 0.3, true);
    for (let i = 0; i + 5 < k.trace.length; i += 5) {
      const a = k.trace[i], b = k.trace[i + 5], m = seg(at(a.t), at(b.t), Math.max(0.004, a.rP * 3), chan);
      if (m) parts.push({ obj: m, t: a.t, kind: 'chan' });
      if (i % 10 === 0 && a.rT > 0.006) { const sp = new T.Mesh(new T.SphereGeometry(1, 12, 8), cav.clone()); sp.scale.setScalar(Math.min(0.09, a.rT)); sp.position.copy(at(a.t)); grp.add(sp); parts.push({ obj: sp, t: a.t, kind: 'cav', r: Math.min(0.09, a.rT) }); }
    }
    // the fragments: thin red streaks from where each broke off
    for (const f of k.frags) { const a = at(f.t), b = a.clone().addScaledVector(f.dir, Math.max(0.02, f.len)); parts.push({ obj: line(a, b, 0xff5a3a, 0.9), t: f.t, kind: 'frag' }); }
    // stopped in them: the round where it came to rest; stopped by armour: a flash where it struck
    if (!exit && k.trace.length) { const m = new T.Mesh(bulletGeo, bulletMat); m.position.copy(at(k.endT)); m.quaternion.setFromUnitVectors(Y, k.u); m.scale.setScalar(1.6); grp.add(m); parts.push({ obj: m, t: k.endT, kind: 'rest' }); }
    if (k.r.stopped && !k.trace.length) { const d = new T.Mesh(new T.CircleGeometry(0.07, 20), trackMat(0x9fe8ff, 0.8, true)); d.position.copy(at(k.entryT)); d.lookAt(at(k.entryT - 1)); grp.add(d); parts.push({ obj: d, t: k.entryT, kind: 'armour' }); }
    // the round itself, flying it
    const b = new T.Mesh(bulletGeo, bulletMat); b.quaternion.setFromUnitVectors(Y, k.u); b.scale.setScalar(1.6); grp.add(b);
    const glow = new T.Mesh(glowGeo, glowMat); glow.scale.setScalar(2); grp.add(glow);
    for (const p of parts) p.obj.visible = false;
    return { grp, parts, b, glow, end: exit ? k.endT + 0.7 : Math.max(k.endT, k.entryT) };
  }
  // playing them: shot g goes in at XT0 + g·XT s into the segment (a shotgun's pellets all together), taking 1 s from a
  // metre out to where it ends
  const XT0 = 1.0, XT = 1.5;
  function xrayPlay(st: number) {
    xrayBody(st);
    (P.xtracks || []).forEach((k) => {
      const m = k.m, u = G_U.clamp((st - XT0 - k.g * XT) / 1.0, 0, 1), t = m.end * u, live = u > 0 && u < 1;
      m.b.visible = m.glow.visible = live; m.b.position.copy(k.o).addScaledVector(k.u, t); m.glow.position.copy(m.b.position);
      for (const p of m.parts) {
        p.obj.visible = u > 0 && t >= p.t;
        if (p.kind === 'cav' && p.obj.visible) { // (it flares as the round passes, and falls back to a ghost of itself)
          if (p.at == null) p.at = st;
          const a = st - p.at, f = a < 0.12 ? 0.3 + 0.7 * a / 0.12 : Math.max(0.35, 1 - (a - 0.12) * 1.6);
          p.obj.scale.setScalar(p.r! * f); p.obj.material.opacity = 0.2 + 0.3 * (f - 0.35) / 0.65;
        } else if (p.kind === 'cav') p.at = null;
      }
    });
  }
  // the x-ray body posed as someone was in a frame (st: [x, y, z, yaw, pitch, flags, lean]), at the origin facing
  // its own way (the rounds are taken into that frame), settled (a crouch takes a moment to get down into)
  function xrayPose(rig: HlRig, st: number[]) {
    const fl = st[5] || 0, key = [fl & (1 | 2 | 4 | 32 | 64 | 128), (+st[4] || 0).toFixed(2), (+st[6] || 0).toFixed(2)].join();
    if (rig.xkey === key) return;
    rig.xkey = key;
    const pose = fl & 32 ? 'handsup' : fl & 64 ? 'cuffed' : fl & 128 ? 'cower' : null;
    for (let i = 0; i < 24; i++) rig.update(0.05, { pos: new T.Vector3(), yaw: 0, pitch: +st[4] || 0, crouch: !!(fl & 1), prone: !!(fl & 2), alert: !!(fl & 4), lean: +st[6] || 0, pose, state: 'alive' });
    rig.root.updateMatrixWorld(true);
  }
  // The body through the sequence (P.xtl): as they were in the replay, moving, turning, crouching, at each round's
  // moment as that round goes in (round g at XT0 + g·XT s), the clip's time between them taken at the pace that keeps
  // that, from half a second before the first; left as they were at the kill after the last. Placed in the kill's frame
  // (the scene's), its pose eased frame to frame as the replay's bodies are.
  // After the last round, on at XR_AFTER of real time: them going down as the replay has it (dead at the killing round,
  // or when the recording says), falling the way it pushed them, onto the ground they stood on (nothing else here).
  const XR_AFTER = 0.45;
  function xrayBody(st: number) {
    const L = P.xtl, rig = P.xrig;
    if (!L || !rig) return;
    const K = L.keys; let tau;
    if (!K.length || st <= K[0][0]) tau = K.length ? K[0][1] - Math.min(0.5, (K[0][0] - st) * 0.5) : L.tk;
    else if (st >= K[K.length - 1][0]) tau = K[K.length - 1][1] + (st - K[K.length - 1][0]) * XR_AFTER;
    else { let i = 0; while (K[i + 1][0] < st) i++; const [s0, t0] = K[i], [s1, t1] = K[i + 1]; tau = t0 + (t1 - t0) * (st - s0) / Math.max(1e-3, s1 - s0); }
    const dT = deathT(L.c, L.c.v);
    // (once they're dead, where they went down: the body falls from there, it doesn't follow the recording on)
    const p = L.fallP || stateAt(L.c, L.c.v, tau) || L.kst, fl = p[5] || 0;
    const dead = (dT != null && tau >= dT) || !!(fl & 16) || !!(fl & 8); // (down for good: limp from there, as dead)
    if (dead && !L.fallP) {
      L.fallP = p;
      L.holder.position.copy(L.place(p)); L.holder.rotation.y = G_U.angDiff(L.kst[3], p[3]);
      const ks = L.c.killShot, Y = new T.Vector3(0, 1, 0);
      const dir = ks ? new T.Vector3(ks.to[0] - ks.f[0], 0, ks.to[2] - ks.f[2]).normalize().applyAxisAngle(Y, -L.kst[3]).applyAxisAngle(Y, -L.holder.rotation.y) : null;
      rig.die(dir);
    }
    if (!L.fallP) { L.holder.position.copy(L.place(p)); L.holder.rotation.y = G_U.angDiff(L.kst[3], p[3]); }
    const dt = L.fallP ? G_U.clamp(tau - (L.lastTau == null ? tau : L.lastTau), 0.001, 0.05) : L.lastSt == null ? 0.05 : G_U.clamp(st - L.lastSt, 0.001, 0.1);
    L.lastSt = st; L.lastTau = tau;
    // (no level here to land on: the ground they stood on, at the floor of the picture)
    const gm = ReplayEnv.Game!.map; ReplayEnv.Game!.map = null;
    try {
      rig.update(dt, { pos: new T.Vector3(), yaw: 0, pitch: +p[4] || 0, crouch: !!(fl & 1), prone: !!(fl & 2), alert: !!(fl & 4) && !dead, lean: +p[6] || 0, pose: fl & 32 ? 'handsup' : fl & 64 ? 'cuffed' : fl & 128 ? 'cower' : null, state: dead ? 'dead' : fl & 8 ? 'down' : 'alive' });
    } finally { ReplayEnv.Game!.map = gm; }
    rig.xkey = null;
  }
  function xrayFor(c: Clip, s: Seg) {
    if (P.xrig) { if (P.xtl && P.xtl.holder.parent) P.xs.remove(P.xtl.holder); P.xrig = null; }
    for (const h of (P.xtl && P.xtl.holders) || []) if (h.parent) P.xs.remove(h);
    P.xtl = null; P.xview = null;
    for (const k of P.xtracks || []) { if (k.m.grp.parent) k.m.grp.parent.remove(k.m.grp); k.m.grp.traverse((o: any) => { if (o.geometry && o.geometry !== bulletGeo && o.geometry !== glowGeo) o.geometry.dispose(); if (o.material && o.material !== bulletMat && o.material !== glowMat) o.material.dispose(); }); }
    P.xtracks = [];
    const A = P.actors.get(c.v); if (!A) return;
    const rig = G_Rig.create({ style: A.style || (ENEMIES[A.type!] || {}).style, scale: A.scale, boss: A.boss, leader: A.type === 'leader', seed: A.id * 7919 + 13, dressed: true });
    const ghost = new T.MeshBasicMaterial({ color: 0x5ab8ff, transparent: true, opacity: 0.14, depthWrite: false, blending: T.AdditiveBlending });
    rig.root.traverse((o: any) => { if (o.isMesh) o.material = ghost; });
    // (posed as they were at the killing round: crouched, hands up, cowering...)
    const kst = stateAt(c, c.v, c.killShot ? c.killShot.t : c.t) || [0, 0, 0, 0, 0, 0, 0];
    xrayPose(rig, kst);
    P.xorg = organsOn(rig, c.fl.o || {}, false).hit;
    P.xrig = rig;
    // the rounds that did it, each shown going in, one after another (the segment long enough for them all), each run
    // through the body as it was posed when that round hit; then it's left as it was at the kill
    try { P.xtracks = xrayTracks(c, rig, A); } catch (e) { P.xtracks = []; }
    xrayPose(rig, kst);
    // Each round's track where it went, in the kill's frame (the scene's): taken into the frame they were in when it hit,
    // which is where the body will be as it goes in (js/highlights.ts xrayBody)
    const Y = new T.Vector3(0, 1, 0), kp = new T.Vector3(kst[0], kst[1], kst[2]);
    const place = (p: number[]) => new T.Vector3(p[0] - kp.x, p[1] - kp.y, p[2] - kp.z).applyAxisAngle(Y, -kst[3]);
    const holders = (P.xtracks.groups || []).map((st: number[] | null) => { const h = new T.Group(); if (st) { h.position.copy(place(st)); h.rotation.y = G_U.angDiff(kst[3], st[3]); } P.xs.add(h); return h; });
    for (const k of P.xtracks) { k.m = xrayTrackMeshes(k); (holders[k.g] || P.xs).add(k.m.grp); }
    const holder = new T.Group(); holder.add(rig.root); P.xs.add(holder);
    // (when each round meets the body on screen: its second of flight, as far in as its track reaches the skin)
    const keys = (P.xtracks.gt || []).map((t: any, g: number) => { const k = P.xtracks.find((q) => q.g === g); return [XT0 + g * XT + (k ? G_U.clamp(k.entryT / Math.max(1e-3, k.m.end), 0, 1) : 0.5), t]; }).filter(([, t]: any[]) => t != null);
    P.xtl = { c, kst, tk: c.killShot ? c.killShot.t + flightOf(c.killShot).tof : c.t, keys, holder, holders, place, lastSt: null };
    if (keys.length) { const p0 = stateAt(c, c.v, keys[0][1] - 0.5) || kst; xrayPose(rig, p0); }
    xrayBody(0);
    // (the camera frames where they went: the middle of it, and far enough out)
    const pts = [new T.Vector3(), ...holders.map((h: THREE.Object3D) => h.position)], mid = pts.reduce((a, p) => a.add(p), new T.Vector3()).divideScalar(pts.length);
    P.xview = { mid, r: 2.7 + Math.max(0, ...pts.map((p) => p.distanceTo(mid))) * 1.2 };
    if (s) s.dur = Math.max(6, XT0 + (P.xtracks.length ? P.xtracks[P.xtracks.length - 1].g + 1 : 0) * XT + 4.2); // (and their fall after)
  }
  // ================================================================ the armour cam
  // A round's way through someone's armour as a cross-section: where it struck them, on their ghost; then the layers it met,
  // cut in half, in the order it met them (armour, what's behind it, the body), the round going through the cut in slow
  // motion, slower as it's slowed, changing as it did, each layer taking what it took: cracking and coning, plies parting,
  // bulging behind a round that stopped. All from what the round recorded (js/ballistics.ts armourLog), played from
  // time alone. Layers are drawn thicker than they are (so a 1 mm cover shows), the thin ones most.
  const AC_INTRO = 1.6, AC_IN = 0.8, AC_MAX = 7.5, AC_END = 3.6, AC_K = 12; // (AC_K: how much bigger than life the round is)
  const acW = (mm: number) => 0.08 + 0.1 * Math.sqrt(mm);
  const AC_COL: any = { ceramic: 0xefeadc, pe: 0xe8dc8c, aramid: 0xd6a92e, steel: 0x8d9aa8, pc: 0x8fd0f0, abs: 0x4e5a66, nylon: 0x47563f, polyurea: 0x2b2b35, pad: 0x6d7f92 };
  const AC_TIS: any = { skin: 0xe2a886, fat: 0xeed88a, muscle: 0xb23636, rib: 0xf2e8d2, viscera: 0xb0567a, liver: 0x7a2a2a, heart: 0xb81c2c, lung: 0xdc8a9c, brain: 0xd8a0a8, 'cortical bone': 0xf4ecd8, 'cancellous bone': 0xe0c8a0, diploë: 0xe0c8a0, marrow: 0xc05a4a };
  const acHex = (c: number) => '#' + c.toString(16).padStart(6, '0');
  // the plan: each layer's place and moment, the end of it. Rows the round never reached stay in the picture, unlit; a round
  // stopped in armour has the body it was protecting behind it. Not all of a body: six layers of it.
  function acPlan(ar: HlArmourRound) {
    const a = ar.a, rows = [], MAT = Materials.MAT;
    let x = 0, t = AC_INTRO + AC_IN, tis = 0, cut = false, d = ar.snap ? ar.snap[1] * 1000 : 7.8, l = ar.snap ? ar.snap[2] * 1000 : 28, g = ar.snap ? ar.snap[0] * 1000 : 8, ang = ar.snap ? ar.snap[3] : 0;
    const list = a.r.slice();
    if (a.e === 'armour') list.push({ n: 'skin', mm: 2, un: 1, body: 1 }, { n: 'fat', mm: 8, un: 1, body: 1 }, { n: 'muscle', mm: 30, un: 1, body: 1 });
    for (const q of list) {
      if (!q.k && !q.body && ++tis > 6) { cut = true; break; }
      const w = acW(q.mm), name = q.k ? ((MAT as Record<string, any>)[q.k] ? (MAT as Record<string, any>)[q.k].name : q.k) : q.n, r: any = { key: q.k || null, name, mm: q.mm, vi: q.v, vo: q.o, un: !!q.un, body: !!q.body, pc: q.pc, x0: x, x1: x + w, col: q.k ? AC_COL[q.k] || 0x808890 : AC_TIS[q.n] || 0xa04848, d0: d, l0: l, g0: g, a0: ang };
      if (!q.un) {
        const lost = q.vi ? 1 - (q.o * q.o) / (q.vi * q.vi) : 1;
        r.lost = lost; r.xe = q.o ? r.x1 : x + w * G_U.clamp(q.s == null ? 0.7 : q.s, 0.15, 1);
        r.t0 = t; r.t1 = t + 0.24 + 1.0 * Math.sqrt(lost); t = r.t1;
        if (q.d) { d = q.d; l = q.l; g = q.g; ang = q.a; }
      }
      r.d1 = d; r.l1 = l; r.g1 = g; r.a1 = ang;
      rows.push(r); x += w + 0.012;
    }
    const held = a.e === 'armour', hit = rows.filter((r) => !r.un), last = hit[hit.length - 1];
    // (a long way through: the same layers, quicker)
    const k = Math.min(1, AC_MAX / (t - AC_INTRO - AC_IN)); t = AC_INTRO + AC_IN;
    for (const r of hit) { const h = (r.t1 - r.t0) * k; r.t0 = t; r.t1 = t = t + h; }
    return { rows, hit, held, cut, out: !held && (a.e === 'out' || cut), end: t, dur: t + AC_END + (last && last.vo && !held ? 0.6 : 0), w: x, v0: ar.v, m: ar.snap ? ar.snap[0] : 0.008, blunt: a.b };
  }
  // where the round is at segment time st, and what it's like: { x, v, d, l, g, a, r (the layer it's in), i }
  function acRound(pl: ReturnType<typeof acPlan>, st: number) {
    const H0 = pl.hit, f = H0[0], t0 = AC_INTRO, u0 = (st - t0) / AC_IN;
    if (st < f.t0) return { x: -1.9 + (f.x0 + 1.9) * Math.max(0, u0), v: pl.v0, d: f.d0, l: f.l0, g: f.g0, a: f.a0, r: null, i: -1 };
    for (let i = 0; i < H0.length; i++) {
      const r = H0[i];
      if (st >= r.t1) continue;
      const u = (st - r.t0) / (r.t1 - r.t0), k = 1 - (1 - u) * (1 - u), L = (a: number, b: number) => a + (b - a) * u;
      return { x: r.x0 + (r.xe - r.x0) * k, v: L(r.vi, r.vo), d: L(r.d0, r.d1), l: L(r.l0, r.l1), g: L(r.g0, r.g1), a: L(r.a0, r.a1), r, i };
    }
    const r = H0[H0.length - 1];
    return { x: r.xe + (pl.out ? (st - pl.end) * Math.max(0.5, 1.6 * r.vo / Math.max(1, pl.v0)) : 0), v: r.vo, d: r.d1, l: r.l1, g: r.g1, a: r.a1 + (pl.out ? (st - pl.end) * 3 : 0), r: null, i: H0.length };
  }
  function acStage() {
    const sc = new T.Scene(); sc.background = new T.Color(0x03101c);
    sc.add(new T.HemisphereLight(0xdfeeff, 0x182430, Math.PI * 1.5));
    const key = new T.DirectionalLight(0xffffff, Math.PI * 1.1); key.position.set(1, 2, 3); sc.add(key);
    const grid = new T.GridHelper(24, 96, 0x1d6a8a, 0x0c3044); grid.position.y = -0.62; sc.add(grid);
    // the round: a jacketed slug, its nose along +x
    const prof = [[0, 0.5], [0.13, 0.42], [0.27, 0.27], [0.4, 0.05], [0.5, -0.2], [0.5, -0.5], [0, -0.5]].map(([x, y]) => new T.Vector2(x, y));
    const slug = new T.Mesh(new T.LatheGeometry(prof, 20), new T.MeshStandardMaterial({ color: 0xd08a45, metalness: 0.75, roughness: 0.3, emissive: 0x442200 })); slug.rotation.z = -Math.PI / 2;
    const round = new T.Group(); round.add(slug);
    const glow = new T.Mesh(new T.SphereGeometry(0.1, 12, 8), new T.MeshBasicMaterial({ color: 0xffa040, transparent: true, opacity: 0.16, blending: T.AdditiveBlending, depthWrite: false })); round.add(glow);
    round.position.z = 0.03;
    sc.add(round);
    P.ac = { scene: sc, cam: new T.PerspectiveCamera(30, 16 / 9, 0.02, 60), round, slug, glow, stack: null, body: null, rig: null, plan: null };
  }
  function acClear() {
    const A = P.ac;
    if (!A) return;
    if (A.rig) { if (A.rig.root.parent) A.rig.root.parent.remove(A.rig.root); if (A.rig.dispose) A.rig.dispose(); }
    for (const g of [A.stack, A.body]) if (g) { if (g.parent) g.parent.remove(g); g.traverse((o: any) => { if (o.geometry) o.geometry.dispose(); if (o.material) o.material.dispose(); }); }
    A.stack = A.body = A.rig = A.plan = null;
  }
  function acFor(s: Seg) {
    if (!P.ac) acStage();
    acClear();
    const A = P.ac, c = s.clip, ar = s.ar, pl = acPlan(ar), Y = new T.Vector3(0, 1, 0);
    A.plan = pl; A.ar = ar;
    // the first look: their ghost, as they were, where it struck
    const st = stateAt(c, c.v, ar.t) || [0, 0, 0, 0, 0, 0, 0], at = new T.Vector3(...ar.p).sub(new T.Vector3(st[0], st[1], st[2])).applyAxisAngle(Y, -st[3]), u = new T.Vector3(...ar.d).applyAxisAngle(Y, -st[3]).normalize();
    A.body = new T.Group(); A.at = at; A.u = u;
    const rig = rigFor(c.v, c);
    if (rig) {
      P.scene.remove(rig.root);
      const ghost = new T.MeshBasicMaterial({ color: 0x5ab8ff, transparent: true, opacity: 0.16, depthWrite: false, blending: T.AdditiveBlending });
      rig.root.traverse((o: any) => { if (o.isMesh) o.material = ghost; });
      xrayPose(rig, st); A.body.add(rig.root); A.rig = rig;
    }
    const ring = new T.Mesh(new T.RingGeometry(0.035, 0.055, 28), new T.MeshBasicMaterial({ color: 0xffd24a, side: T.DoubleSide, transparent: true, depthTest: false }));
    ring.position.copy(at); ring.lookAt(at.clone().sub(u)); A.body.add(ring); A.ring = ring;
    const line = new T.Line(new T.BufferGeometry().setFromPoints([at.clone().addScaledVector(u, -2.5), at]), new T.LineBasicMaterial({ color: 0xffe0a0, transparent: true, opacity: 0.8 })); A.body.add(line);
    A.scene.add(A.body);
    // the stack, cut through along the round's line: the round runs along z = 0, the cut face
    const grp = A.stack = new T.Group(), rnd = G_U.rng((s.seed | 0) ^ 0x51ab);
    pl.rows.forEach((r, i) => {
      const w = r.x1 - r.x0, geo = new T.BoxGeometry(w, 1.16, 0.9, 1, 28, 14); geo.translate(r.x0 + w / 2, 0, -0.45);
      const tissue = !r.key, mat = new T.MeshStandardMaterial({ color: r.col, roughness: tissue ? 0.55 : r.key === 'steel' ? 0.35 : 0.75, metalness: r.key === 'steel' ? 0.55 : 0, emissive: r.col, emissiveIntensity: 0 });
      if (r.un && !r.body) mat.color.multiplyScalar(0.8);
      const mesh = new T.Mesh(geo, mat); grp.add(mesh);
      const seg = (pts: THREE.Vector3[], col: number, op: number) => { const l = new T.Line(new T.BufferGeometry().setFromPoints(pts), new T.LineBasicMaterial({ color: col, transparent: true, opacity: op })); l.position.z = 0.004; grp.add(l); return l; };
      // (a textile's plies, on the cut)
      if (r.key === 'pe' || r.key === 'aramid') { const n = Math.max(3, Math.round(w / 0.035)); for (let j = 1; j < n; j++) { const x = r.x0 + w * j / n; seg([new T.Vector3(x, -0.58, 0), new T.Vector3(x, 0.58, 0)], 0x000000, 0.16); } }
      r.mesh = mesh; r.base = ((geo.attributes.position as THREE.BufferAttribute).array as Float32Array).slice(); r.fx = [];
      if (r.un) return;
      // the channel it leaves
      const h = Math.max(0.05, r.d1 * 0.001 * AC_K * (tissue ? 2.2 : 1.25)), ch = new T.Mesh(new T.PlaneGeometry(1, h), new T.MeshBasicMaterial({ color: tissue ? 0x400808 : 0x05070a })); ch.position.set(r.x0, 0, 0.005); ch.visible = false; grp.add(ch); r.ch = ch;
      const hot = new T.Mesh(new T.PlaneGeometry(1, h * 1.5), new T.MeshBasicMaterial({ color: 0xff8030, transparent: true, opacity: 0, blending: T.AdditiveBlending, depthWrite: false })); hot.position.set(r.x0, 0, 0.006); hot.visible = false; grp.add(hot); r.hot = hot;
      // what it does to the layer: a ceramic's cone of crushed face and its cracks, a laminate's plies parting ahead of it
      if ((r.key === 'ceramic' || r.key === 'pe' || r.key === 'aramid' || r.key === 'pc' || r.key === 'abs') && r.lost > 0.12) {
        const hard = r.key === 'ceramic', flare = (hard ? 1.5 : 0.8) * (r.xe - r.x0), sh = new T.Shape();
        sh.moveTo(r.x0, -0.03); sh.lineTo(r.xe, -0.03 - flare); sh.lineTo(r.xe, 0.03 + flare); sh.lineTo(r.x0, 0.03); sh.closePath();
        const cone = new T.Mesh(new T.ShapeGeometry(sh), new T.MeshBasicMaterial({ color: hard ? 0x6a6660 : 0x3a3218, transparent: true, opacity: 0.78, depthWrite: false })); cone.position.z = 0.003; cone.visible = false; grp.add(cone); r.cone = cone;
      }
      if (r.key === 'ceramic' || r.key === 'pc') {
        for (let j = 0; j < 9; j++) {
          const pts = [new T.Vector3(r.x0 + 0.01, (j - 4) * 0.012, 0)], th = (j - 4) * 0.34 + (rnd() - 0.5) * 0.2, L = 0.2 + rnd() * 0.42;
          for (let q = 1; q <= 5; q++) { const e = L * q / 5; pts.push(new T.Vector3(Math.min(r.x1 - 0.004, r.x0 + 0.01 + Math.abs(Math.cos(th)) * e * 0.5 + (rnd() - 0.5) * 0.01), G_U.clamp(Math.sin(th) * e + (rnd() - 0.5) * 0.03, -0.57, 0.57), 0)); }
          const l = seg(pts, 0x201c18, 0.8); l.visible = false; r.fx.push(l);
        }
      }
      // what's thrown out: back out of the entry, on out of the back of it
      if (r.lost > 0.05) {
        const n = Math.round(10 + 34 * r.lost), pos = new Float32Array(n * 3), geoP = new T.BufferGeometry(); geoP.setAttribute('position', Dyn.attr(new T.BufferAttribute(pos, 3)));
        const pm = new T.Points(geoP, new T.PointsMaterial({ color: r.key === 'pe' || r.key === 'aramid' ? 0xfff0a0 : tissue ? 0xc02020 : 0xffffff, size: 0.018, transparent: true, depthWrite: false })); pm.frustumCulled = false; pm.visible = false; grp.add(pm);
        r.pts = pm; r.sp = []; for (let j = 0; j < n; j++) r.sp.push([-(0.5 + rnd() * 1.6), (rnd() - 0.5) * 1.7, rnd() * 0.9, rnd()]);
      }
    });
    A.scene.add(grp);
  }
  function acPlay(st: number) {
    const A = P.ac, pl = A.plan!, cam = A.cam, intro = st < AC_INTRO;
    A.body!.visible = intro; A.stack!.visible = !intro; A.round.visible = !intro;
    if (intro) {
      const k = ease(st / AC_INTRO), d = 2.3 - 1.25 * k, side = new T.Vector3(-A.u!.z, 0, A.u!.x);
      cam.clearViewOffset(); cam.fov = 38; cam.updateProjectionMatrix();
      cam.position.copy(A.at!).addScaledVector(A.u!, -d).addScaledVector(side, d * 0.45).add(new T.Vector3(0, 0.12, 0)); cam.lookAt(A.at!);
      const p = 1 + 0.35 * Math.sin(st * 9); A.ring!.scale.set(p, p, 1);
      return;
    }
    const b = acRound(pl, st), xs = (acRound(pl, st - 0.3).x + acRound(pl, st - 0.15).x + b.x) / 3, cx = G_U.clamp(xs, 0.1, Math.max(0.1, pl.w - 0.3));
    cam.fov = 30; cam.setViewOffset(W, H, -W * 0.15, H * 0.02, W, H);
    cam.position.set(cx + 0.55, 0.32, 3.15); cam.lookAt(cx + 0.05, 0, -0.1);
    // the round, its shape as it now is
    A.round.position.x = b.x; A.round.rotation.z = -b.a;
    A.slug.scale.set(b.d * 0.001 * AC_K, b.l * 0.001 * AC_K, b.d * 0.001 * AC_K);
    A.glow.visible = st < pl.end; A.glow.scale.setScalar(Math.max(0.3, b.v / 900));
    // the layers: lit while it's in them, marked once it's been
    for (const r of pl.rows) {
      if (r.un) continue;
      const seen = st >= r.t0, u = G_U.clamp((st - r.t0) / (r.t1 - r.t0), 0, 1), k = 1 - (1 - u) * (1 - u), x = (r.xe - r.x0) * k;
      r.mesh.material.emissiveIntensity = st >= r.t0 && st < r.t1 ? 0.28 : 0.28 * Math.max(0, 1 - (st - r.t1) * 3) * (st >= r.t1 ? 1 : 0);
      r.ch.visible = r.hot.visible = seen && x > 1e-3;
      if (seen && x > 1e-3) {
        r.ch.scale.x = r.hot.scale.x = x; r.ch.position.x = r.hot.position.x = r.x0 + x / 2;
        r.hot.material.opacity = Math.max(0, 0.75 - (st - r.t0) * 0.55);
      }
      if (r.cone) { r.cone.visible = seen; if (seen) { const q = ease(u * 1.6); r.cone.scale.set(1, 1, 1); r.cone.material.opacity = 0.78 * q; } }
      for (let i = 0; i < r.fx.length; i++) r.fx[i].visible = st >= r.t0 + i * 0.03;
      if (r.pts) {
        const a = st - r.t0, on = a >= 0 && a < 1.6;
        r.pts.visible = on;
        if (on) {
          const pa = r.pts.geometry.attributes.position, h = a * 0.9;
          r.sp.forEach(([vx, vy, vz, f]: number[], i: number) => { const out = f > 0.55 && r.vo > 0, t2 = Math.max(0, h - (out ? r.t1 - r.t0 : 0) * 0.9); pa.setXYZ(i, (out ? r.x1 - vx * t2 : r.x0 + vx * t2), vy * t2 - 0.5 * t2 * t2, 0.02 + vz * t2); });
          pa.needsUpdate = true; r.pts.material.opacity = Math.max(0, 1 - a / 1.6);
        }
      }
    }
    // the back face, bulging behind a stopped round, and what's behind it taking it: as big as the joules that got through, ringing down
    if (pl.held) {
      const last = pl.hit[pl.hit.length - 1], i0 = pl.rows.indexOf(last), a = st - last.t0 - (last.t1 - last.t0) * 0.6;
      const amp = a <= 0 ? 0 : Math.min(0.26, 0.05 + 0.024 * Math.sqrt(pl.blunt + 4)) * ease(a * 2.5) * (1 + 0.14 * Math.exp(-a * 1.8) * Math.sin(a * 16));
      for (let i = i0; i < pl.rows.length; i++) {
        const r = pl.rows[i], back = i === i0, sc = amp * Math.pow(0.84, i - i0), pos = r.mesh.geometry.attributes.position, b0 = r.base, xm = (r.x0 + r.x1) / 2;
        if (sc === r.bulged) continue;
        for (let j = 0; j < pos.count; j++) {
          const y = b0[j * 3 + 1], z = b0[j * 3 + 2], f = Math.exp(-(y * y + z * z) / 0.11) * sc, bx = b0[j * 3];
          pos.setX(j, bx + (back ? (bx > xm ? f : f * 0.2) : f));
        }
        pos.needsUpdate = true; r.bulged = sc;
      }
    }
  }
  function armourGraphics(g: CanvasRenderingContext2D, s: Seg, t: number) {
    const A = P.ac, pl = (A && A.plan)!, c = s.clip, ar = s.ar, a = ar.a;
    if (!pl) return;
    bug(g); slowmo(g);
    g.fillStyle = 'rgba(20,90,140,0.8)'; g.fillRect(18, 104, 200, 24); text(g, 'ARMOUR CAM', 28, 116, 12, '#fff', 'left', '800');
    const piece = (a.r.find((q: Rec) => q.pc) || {}).pc || 'ARMOUR', off = Math.round(Math.acos(G_U.clamp(a.cos, 0, 1)) * 180 / Math.PI), def = defOf(ar.code), am = ar.am && (AMMO as Record<string, any>)[ar.am] ? (AMMO as Record<string, any>)[ar.am].name : '';
    if (t < AC_INTRO) {
      lowerThird(g, c.v, `${nameOf(c.v).toUpperCase()} · ${piece.toUpperCase()}`, `${def ? def.name : 'a round'}${am ? ' ' + am : ''} · ${off}° off square · ${G_U.fmt(ar.J)} J on arrival`, t, '#58b8ff');
      const f = G_U.clamp((t - AC_INTRO + 0.22) / 0.22, 0, 1); if (f > 0) { g.fillStyle = `rgba(190,235,255,${f * 0.9})`; g.fillRect(0, 0, W, H); }
      return;
    }
    const b = acRound(pl, t), f0 = 1 - G_U.clamp((t - AC_INTRO) / 0.3, 0, 1);
    // the round, as it is now
    const J = 0.5 * b.g * 0.001 * b.v * b.v, pw = 214, px = W - pw - 18, py = 72, g0 = pl.hit[0].g0, d0 = pl.hit[0].d0;
    g.fillStyle = 'rgba(4,12,24,0.86)'; g.fillRect(px, py, pw, 106); g.fillStyle = '#ffb21a'; g.fillRect(px, py, pw, 4);
    fit(g, `${def ? def.name : 'ROUND'}${am ? ' · ' + am : ''}`.toUpperCase(), px + 10, py + 17, pw - 20, 11, '#ffd24a', 'left', '800');
    text(g, `${Math.round(b.v)} M/S`, px + 10, py + 44, 25, b.v > 0 ? '#fff' : '#ff5a4a');
    fit(g, `${G_U.fmt(Math.round(J))} J LEFT OF ${G_U.fmt(ar.J)} J`, px + 10, py + 66, pw - 20, 11, '#9fdcff', 'left', '800');
    fit(g, `WIDTH ${d0.toFixed(1)} → ${b.d.toFixed(1)} MM · MASS ${g0.toFixed(1)} → ${b.g.toFixed(1)} G`, px + 10, py + 86, pw - 20, 11, b.d > d0 * 1.06 || b.g < g0 * 0.95 ? '#ffb02a' : '#c8d8e4', 'left', '800');
    // the layers, as it reaches them
    const rows = pl.rows.filter((r) => !r.body), H0 = 26, n = rows.length, show = Math.min(n, 11), now = b.r ? rows.indexOf(b.r) : b.i < 0 ? 0 : rows.indexOf(pl.hit[pl.hit.length - 1]), top = Math.max(0, Math.min(n - show, now - show + 2)), x0 = 24, y0 = 138, w0 = 322;
    g.fillStyle = 'rgba(4,16,30,0.86)'; g.fillRect(x0, y0 - 6, w0, 34 + show * H0 + 36);
    fit(g, piece.toUpperCase(), x0 + 12, y0 + 10, w0 - 24, 14, '#5ad8ff', 'left', '900');
    rows.slice(top, top + show).forEach((r, i: number) => {
      const y = y0 + 34 + i * H0, cur = r === b.r, past = !r.un && t >= r.t1, kk = r.un ? 0.5 : ease((t - r.t0) * 4), on = r.un || t >= r.t0;
      g.save(); g.globalAlpha = on ? (r.un ? 0.5 : 0.35 + 0.65 * kk) : 0.28;
      if (cur) { g.fillStyle = 'rgba(255,210,70,0.16)'; g.fillRect(x0 + 4, y - 12, w0 - 8, 24); }
      g.fillStyle = acHex(r.col); g.fillRect(x0 + 8, y - 8, 12, 16);
      fit(g, `${r.name.toUpperCase()} ${r.mm} MM`, x0 + 28, y, 150, 12, '#fff', 'left', '800');
      if (r.un) text(g, 'UNTOUCHED', x0 + w0 - 10, y, 10, '#9fdcff', 'right', '800');
      else if (past || cur) {
        const stop = past && !r.vo, vNow = cur ? Math.round(b.v) : r.vo;
        text(g, stop ? (a.e === 'in' ? 'STOPPED' : `STOPPED ${Math.round((r.xe - r.x0) / (r.x1 - r.x0) * 100)}% IN`) : `${r.vi} → ${vNow}`, x0 + w0 - 10, y, 12, stop ? '#ff6a5a' : '#ffd27a', 'right', '900');
      }
      g.restore();
    });
    // where its energy's gone: each layer's share
    const by = y0 + 34 + show * H0 + 8, bw = w0 - 24; let bxx = x0 + 12;
    text(g, 'WHERE ITS ENERGY WENT', x0 + 12, by, 9, '#9fb6cc', 'left', '800');
    g.fillStyle = 'rgba(255,255,255,0.1)'; g.fillRect(x0 + 12, by + 8, bw, 12);
    for (const r of pl.hit) {
      if (t < r.t0) break;
      const v1 = r === b.r ? b.v : r.vo, sh = (r.vi * r.vi - v1 * v1) / (pl.v0 * pl.v0) * bw;
      g.fillStyle = acHex(r.col); g.fillRect(bxx, by + 8, sh, 12); bxx += sh;
    }
    // how it ended
    if (t >= pl.end) {
      const tt = t - pl.end, last = pl.hit[pl.hit.length - 1], stopper = (last.name || '').toUpperCase();
      if (pl.held) {
        bigText(g, tt < 1.6 ? 'STOPPED COLD!' : 'THE PLATE HELD!', '#9fe8ff', tt % 1.6, H * 0.42, W * 0.6, 38);
        fit(g, `STOPPED BY THE ${stopper} · ${pl.blunt} J GOT THROUGH TO THE BODY`, W * 0.6, H * 0.42 + 40, 380, 15, '#fff', 'center', '900', 'rgba(0,0,0,0.75)');
      } else {
        bigText(g, 'STRAIGHT THROUGH!', '#ffd24a', tt, H * 0.42, W * 0.6, 38);
        fit(g, last.vo ? `${last.vo} M/S LEFT PAST THE ${stopper}` : `STOPPED IN THE ${stopper}`, W * 0.6, H * 0.42 + 40, 380, 15, '#fff', 'center', '900', 'rgba(0,0,0,0.75)');
      }
      presenters(g, pl.held ? 'up' : 'shock', tt, (pl.held ? LINES.armour : LINES.shock)[(P.seg + (c.n || 0)) % 4]);
    }
    if (f0 > 0) { g.fillStyle = `rgba(190,235,255,${f0 * 0.9})`; g.fillRect(0, 0, W, H); }
    ticker(g, pl.held ? 'BROUGHT TO YOU BY MERIDIAN ARMOR: STOPS WHAT YOUR FEELINGS CAN\'T · LEVEL III. LEVEL HEADS. · ' : 'BROUGHT TO YOU BY REDLINE FIREARMS · WHAT VEST? · ');
  }
  // the organs, in the bones of a body (js/ballistics.ts), coloured by what was done to them; over a replay (overlay)
  // they're drawn through the body, the hit ones dim until the round that hit them arrives (js/highlights.ts lightOrgan)
  function organsOn(rig: HlRig, O: Record<string, number>, overlay: boolean) {
    const B = Ballistics, ORG = B.ORG, all = [], hit = [];
    const bone = (n: string) => n.startsWith('up') || n.startsWith('lo') ? ((n.endsWith('L') ? rig.armL : rig.armR) as unknown as Record<string, THREE.Object3D>)[n.slice(0, 2)] : n.startsWith('th') || n.startsWith('sh') ? ((n.endsWith('L') ? rig.legL : rig.legR) as unknown as Record<string, THREE.Object3D>)[n.slice(0, 2)] : rig[n];
    for (const s of B.segs(rig as any)) {
      const b = bone(s.bone); if (!b) continue;
      for (const [id, sh] of s.organs || []) {
        const pct = O[id] || 0, col = pct >= 100 ? 0xff2a2a : pct > 0 ? 0xffb02a : ORG[id] && ORG[id].bone ? 0xe8e2c8 : 0x6fd08c;
        const m = overlay ? new T.MeshBasicMaterial({ color: pct > 0 ? 0x6fd08c : col, transparent: true, opacity: pct > 0 ? 0.4 : 0.22, depthTest: false, depthWrite: false })
          : new T.MeshBasicMaterial({ color: col, transparent: true, opacity: pct > 0 ? 0.95 : 0.28, depthWrite: pct > 0 });
        let mesh;
        if (sh[0] === 'ell') { mesh = new T.Mesh(new T.SphereGeometry(1, 14, 10), m); mesh.scale.set(sh[2][0], sh[2][1], sh[2][2]); mesh.position.set(...(sh[1] as [number, number, number])); }
        else {
          const a = new T.Vector3(...sh[1]), bb = new T.Vector3(...sh[2]), len = a.distanceTo(bb);
          mesh = new T.Mesh(new T.CylinderGeometry(sh[3], sh[3], Math.max(0.001, len), 8), m); mesh.position.copy(a).add(bb).multiplyScalar(0.5);
          mesh.quaternion.setFromUnitVectors(new T.Vector3(0, 1, 0), bb.clone().sub(a).normalize());
        }
        if (overlay) mesh.renderOrder = 20 + (pct > 0 ? 1 : 0);
        B.segNode(rig as any, s, b).add(mesh); all.push(mesh);
        if (pct > 0) hit.push({ mesh, pct, id, col, base: mesh.scale.clone(), lit: false, pop: 0 });
      }
    }
    return { all, hit };
  }
  // the x-ray cam: the suspect's body turned to glass, their organs inside it
  function overlayFor(s: Seg) {
    const r = P.rigs.get(s.clip.v); if (!r) return;
    r.rig.root.traverse((o: any) => {
      if (!o.isMesh) return;
      const ms = (Array.isArray(o.material) ? o.material : [o.material]).map((m: any) => { const g = m.clone(); g.transparent = true; g.opacity = 0.28; g.depthWrite = false; return g; });
      o.material = Array.isArray(o.material) ? ms : ms[0];
    });
    const { all, hit } = organsOn(r.rig, s.clip.fl.o || {}, true);
    P.xo = { all, hit, lit: [] };
  }
  // a round reached an organ: it flares, takes its wound's colour, and joins the read-out
  function lightOrgan(o: HlOrgan) {
    if (o.lit) return;
    o.lit = true; o.pop = 1; o.mesh.material.color.setHex(o.col); o.mesh.material.opacity = 1;
    if (!P.xo!.lit.some((l) => l.o.id === o.id)) P.xo!.lit.push({ o, t: P.st }); // (an organ in several pieces: listed once)
    if (P.vol > 0.02) sfx('ding');
  }

  // ================================================================ every frame (from the hangar)
  function update(dt: number) {
    if (!P.ready || !P.prog.length) return;
    // whether any screen is in view (for the picture), and the sound: only where you'd stand to watch one (in front of it,
    // within about one and a half of its widths at full and three at none, the screen not edge-on, nothing in between)
    const cam = G_R.camera, cp = cam.position; let seen = false, vol = 0;
    P.losT = (P.losT || 0) - dt;
    for (const tv of P.tvs) {
      const p = tv.scr.getWorldPosition(_a), d = p.distanceTo(cp);
      if (d < (tv.cab ? 6 : 45)) { const f = _b.set(0, 0, -1).applyQuaternion(cam.quaternion); if (f.dot(p.clone().sub(cp).normalize()) > 0.2) seen = true; }
      if (tv.cab) continue; // (muted: no sound of its own)
      const n = _b.set(0, 0, 1).applyQuaternion(tv.scr.getWorldQuaternion(new T.Quaternion())), v = cp.clone().sub(p), front = v.dot(n) / Math.max(1e-3, d);
      let k = G_U.clamp((tv.w * 3 - d) / (tv.w * 1.5), 0, 1) * G_U.clamp((front - 0.25) / 0.35, 0, 1);
      if (k > 0) {
        if (P.losT <= 0 || tv.los == null) tv.los = Level.los(ReplayEnv.Game!.map!, cp.x, cp.y, cp.z, p.x + n.x * 0.3, p.y, p.z + n.z * 0.3); // (a few times a second)
        if (!tv.los) k = 0;
      }
      vol = Math.max(vol, k);
    }
    if (P.losT <= 0) P.losT = 0.25;
    P.vol = vol * vol * (3 - 2 * vol); // (eased)
    audioLevel(P.vol);
    if (step(dt)) return;
    // the picture, twenty times a second while someone can see it
    P.frameT -= dt;
    if (!seen || P.frameT > 0 || G_R._warm) return; // (not while the shaders are being built under the veil: js/render.ts warmup)
    P.frameT = 0.05;
    draw();
  }
  // The sets the TVs show, for js/render.ts warmup to build their shaders under the hangar's veil: each drawn into the TVs'
  // picture (P.rt) by its own camera, and the pass that shows a round's target through the walls (layer 5, in thruMat)
  function warm(compile: (scene: THREE.Scene, cam: THREE.Camera, target: THREE.WebGLRenderTarget | null, layer?: number, over?: THREE.Material) => void) {
    if (!P.ready || !P.rt || !P.scene) return;
    gearScene();
    if (!P.ac) acStage();
    compile(P.scene, P.cam, P.rt);
    compile(P.scene, P.cam, P.rt, 5, thruMat());
    compile(P.gs, P.gcam, P.rt);
    compile(P.xs, P.xcam, P.rt);
    compile(P.ac.scene, P.ac.cam, P.rt);
  }
  const thruMat = () => P.thruMat || (P.thruMat = new T.MeshBasicMaterial({ color: 0xff5030, transparent: true, opacity: 0.42, fog: false }));
  // the broadcast moving on by dt: the clip acting, its moments, the next segment when it's done (true when it moved on)
  function step(dt: number) {
    P.time += dt; P.st += dt;
    const s = P.prog[P.seg];
    if (s.kind === 'clip') {
      act(s, dt);
      if (P.debris) P.debris.update(dt * (s.rate || 1));
      // the kill moment: the crowd goes off (once a clip; a kill sequence's, at each kill, louder each time)
      if (s.clip.kind === 'seq') { while ((s.kn || 0) < s.clip.kills.length && s.tau >= s.clip.kills[s.kn || 0].t) { s.kn = (s.kn || 0) + 1; sfxFor(s, 'moment'); } }
      else if (!s.fired && s.tau >= momentT(s.clip)!) { s.fired = true; sfxFor(s, 'moment'); }
    }
    if (P.st >= s.dur) { sfxFor(s, 'end'); next(); return true; }
    return false;
  }
  // a scene into the televisions' picture (P.rt): three's renderer, or under ?gfx=bevy a view of its own into the image that stands
  // for it (js/bevyview.ts studioTex)
  let tvSlot = -1;
  function pic(sc: THREE.Scene, cam: THREE.Camera) {
    if (BevyView.on) { if (tvSlot < 0) tvSlot = BevyView.studioSlot(); BevyView.studioTex(tvSlot, sc, cam, P.rt!); return; }
    const R2 = G_R.renderer; R2.setRenderTarget(P.rt); R2.clear(); R2.render(sc, cam); R2.setRenderTarget(null);
  }
  // a frame of it: the picture into the render target, the graphics over it (true when there's a picture under them)
  function draw() {
    const s = P.prog[P.seg], R2 = G_R.renderer, U = LightGrid && LightGrid.U, gridW = U ? U.lgGrid.value.w : 0;
    let live = 0;
    if (s.kind === 'clip') {
      camFor(s);
      if (U) U.lgGrid.value.w = 0;
      const hid = P.hide.filter((o: any) => o.visible); for (const o of hid) o.visible = false; // (what the lens is inside: js/highlights.ts clearance)
      pic(P.scene, P.cam);
      // (a round on its way to someone behind a wall: them, a solid glow over everything, until it gets there; not under ?gfx=bevy yet)
      if (s.thru && s.tau < momentT(s.clip)! && !BevyView.on) {
        R2.setRenderTarget(P.rt);
        const bg = P.scene.background, ac = R2.autoClear;
        P.scene.background = null; P.scene.overrideMaterial = thruMat();
        P.cam.layers.set(5); R2.autoClear = false; R2.clearDepth(); R2.render(P.scene, P.cam);
        P.cam.layers.set(0); R2.autoClear = ac; P.scene.overrideMaterial = null; P.scene.background = bg;
      }
      if (!BevyView.on) R2.setRenderTarget(null);
      for (const o of hid) o.visible = true;
      if (U) U.lgGrid.value.w = gridW;
      live = 1;
    } else if (s.kind === 'gear' && P.gpiv && P.gpiv.children.length) {
      if (P.gt && P.gt.built && P.st >= GT_IN) gearTourView(s, P.gt);
      else {
        P.gpiv.rotation.y = GEAR_YAW; // (still, at a three-quarter view: the tour's camera does the moving)
        if (P.gt && P.gt.world) { P.gt.world.visible = true; P.gt.dg.visible = false; P.gt.box.visible = false; P.gcam.position.copy(P.gt.ov.pos); P.gcam.lookAt(P.gt.ov.look); }
      }
      if (U) U.lgGrid.value.w = 0;
      pic(P.gs, P.gcam);
      if (U) U.lgGrid.value.w = gridW;
      live = 1;
    } else if (s.kind === 'armour' && P.ac && P.ac.plan) {
      acPlay(P.st);
      if (U) U.lgGrid.value.w = 0;
      pic(P.ac.scene, P.ac.cam);
      if (U) U.lgGrid.value.w = gridW;
      live = 1;
    } else if (s.kind === 'xray' && P.xrig) {
      // (round them slowly, a little closer while the rounds go in)
      xrayPlay(P.st);
      // (and down with them as they fall: looking at where the body is, from a little lower)
      const a = 0.4 + P.st * 0.45, V = P.xview || { mid: new T.Vector3(), r: 2.7 }, rr = V.r, cx = P.xcam;
      const fallen = P.xtl && P.xtl.fallP, hp = fallen ? P.xrig.hips.getWorldPosition(new T.Vector3()) : null;
      const want = hp ? new T.Vector3(hp.x, Math.max(0.35, hp.y + 0.15), hp.z) : new T.Vector3(V.mid.x, 1.05, V.mid.z);
      if (!P.xlook || P.st < 0.1) P.xlook = want; else P.xlook.lerp(want, 0.08);
      cx.position.set(V.mid.x + Math.sin(a) * rr, 1.3 + (rr - 2.7) * 0.25 - (1.05 - P.xlook.y) * 0.6, V.mid.z + Math.cos(a) * rr); cx.lookAt(P.xlook);
      cx.setViewOffset(W, H, -W * 0.06, 0, W, H); // (the body a little right of centre: the read-out's on the left)
      for (const o of P.xorg || []) o.mesh.material.opacity = 0.6 + 0.4 * Math.abs(Math.sin(P.time * 5 + o.pct));
      if (U) U.lgGrid.value.w = 0;
      pic(P.xs, P.xcam);
      if (U) U.lgGrid.value.w = gridW;
      live = 1;
    }
    paint(s);
    P.ov.needsUpdate = true;
    P.mat.uniforms.live.value = live; P.mat.uniforms.time.value = P.time;
    return live;
  }

  // ================================================================ motion graphics
  const ease = (x: number) => 1 - Math.pow(1 - G_U.clamp(x, 0, 1), 3);
  const nameOf = (k: string | null) => { const A = k && P.actors.get(k); return !A ? 'UNKNOWN' : A.kind === 'p' ? (A.name || 'OFFICER') : A.name || (ENEMIES[A.type!] || {}).name || 'SUSPECT'; };
  const colOf = (k: string | null) => { const A = k && P.actors.get(k); return A && A.kind === 'p' && A.color != null ? G_U.hex(A.color) : '#ff4a3a'; };
  const HYPE = ['THE DOOR-KICKING', 'THE UNSTOPPABLE', 'THE MAGNIFICENT', 'THE BUTCHER OF BLOCK C', 'THE HALLWAY HURRICANE', 'THE CERTIFIED', 'THE STAIRWELL STALLION', 'THE LEGAL', 'THE ABSOLUTELY JUSTIFIED'];
  const hype = (k: string) => { const A = P.actors.get(k), n = (A && A.name) || ''; let h = 0; for (const ch of n) h = (h * 31 + ch.charCodeAt(0)) >>> 0; const an = A && A.animal ? Callsigns.of(A.animal).name.toUpperCase() : 'OFFICER'; return `${HYPE[h % HYPE.length]} ${an}`; };
  function text(g: CanvasRenderingContext2D, s: string, x: number, y: number, size: number, col: string, align: CanvasTextAlign = 'left', weight = '900', stroke: string | null = null) {
    g.font = `${weight} ${size}px "Arial Black", Impact, sans-serif`; g.textAlign = align; g.textBaseline = 'middle';
    if (stroke) { g.lineWidth = size * 0.14; g.strokeStyle = stroke; g.strokeText(s, x, y); }
    g.fillStyle = col; g.fillText(s, x, y);
  }
  function bug(g: CanvasRenderingContext2D) {
    g.fillStyle = 'rgba(10,14,22,0.82)'; g.fillRect(18, 16, 330, 44);
    g.fillStyle = '#e8202a'; g.fillRect(18, 16, 64, 44);
    text(g, 'BPS', 50, 38, 22, '#fff', 'center');
    g.fillStyle = Math.sin(P.time * 6) > 0 ? '#ff3a3a' : '#7a1010'; g.beginPath(); g.arc(98, 38, 6, 0, 7); g.fill();
    text(g, `LIVE · LEVEL ${P.levelN} RECAP`, 112, 32, 15, '#fff'); text(g, (P.theme || '').toUpperCase(), 112, 49, 11, '#9fb6cc', 'left', '700');
    // the score: the squad's kills against the house's fouls
    let k = 0, f = 0; for (const s of P.stats.values()) { k += s.kills; f += s.fouls; }
    g.fillStyle = 'rgba(10,14,22,0.82)'; g.fillRect(W - 230, 16, 212, 44);
    text(g, `SQUAD ${k}`, W - 210, 38, 18, '#7dff9a'); text(g, `FOULS ${f}`, W - 34, 38, 18, '#ff6a4a', 'right');
  }
  function ticker(g: CanvasRenderingContext2D, msg: string) {
    g.fillStyle = 'rgba(232,32,42,0.92)'; g.fillRect(0, H - 30, W, 30);
    g.fillStyle = '#0a0e16'; g.fillRect(0, H - 30, 120, 30); text(g, 'BREAKING', 60, H - 15, 14, '#fff', 'center');
    g.save(); g.beginPath(); g.rect(120, H - 30, W - 120, 30); g.clip();
    const x = W - ((P.time * 110) % (W + g.measureText(msg).width + 400));
    text(g, msg, x, H - 15, 15, '#fff', 'left', '800'); g.restore();
  }
  function burst(g: CanvasRenderingContext2D, x: number, y: number, r: number, col: string, t: number) {
    g.save(); g.translate(x, y); g.rotate(t * 0.8); g.fillStyle = col; g.beginPath();
    for (let i = 0; i < 24; i++) { const a = i / 24 * Math.PI * 2, rr = i % 2 ? r * 0.55 : r; g.lineTo(Math.cos(a) * rr, Math.sin(a) * rr); }
    g.closePath(); g.fill(); g.restore();
  }
  // How long the big tagline waits after the moment, on screen, so the kill itself is seen before it's covered: up to
  // 1.2 s, less if the shot ends sooner (it keeps 1.3 s for itself), never under 0.3
  const tagWait = (s: Seg) => G_U.clamp(s.dur - (s.mSt || 0) - 1.3, 0.3, 1.2);
  function bigText(g: CanvasRenderingContext2D, s: string, col: string, t: number, y = H * 0.42, x = W / 2, size = 74) {
    const k = ease(t * 3), sc = 0.4 + 0.6 * k + Math.sin(t * 14) * 0.03 * (1 - Math.min(1, t));
    g.save(); g.translate(x, y); g.scale(sc, sc); g.rotate(-0.06);
    burst(g, 0, 0, size * 3.1, 'rgba(255,210,40,0.85)', t);
    text(g, s, 0, 0, size, col, 'center', '900', '#14080a');
    g.restore();
  }
  function lowerThird(g: CanvasRenderingContext2D, k: string, title: string, sub: string, t: number, col?: string) {
    const x = -520 + ease(t * 2.5) * 538;
    g.fillStyle = col || colOf(k); g.fillRect(x, H - 150, 500, 8);
    g.fillStyle = 'rgba(8,12,20,0.88)'; g.fillRect(x, H - 142, 500, 84);
    const A = P.actors.get(k);
    if (A && A.kind === 'p' && A.animal) { g.save(); g.translate(x + 14, H - 134); Callsigns.draw(g, A.animal, 68, A.color!); g.restore(); }
    fit(g, title, x + 94, H - 118, 396, 26, '#fff'); fit(g, sub, x + 94, H - 84, 396, 15, '#cfe2ff', 'left', '700');
  }
  // the presenters, in their box: two hosts, reacting like a game show's
  const LINES: any = { up: ['SUGOI!!', 'BEAUTIFUL!!', 'TEXTBOOK!!', 'OH MY GOD!!', 'INCREDIBLE!!', 'YATTA!!'], shock: ['YABAI!!', 'NANI?!', 'NO WAY!!', 'WHAAAT?!'], sad: ['NOOOO...', 'SO SAD...', 'OH NO NO NO', 'TERRIBLE...'], laugh: ['HAHAHA!', 'CLASSIC!', 'HE DIDN\'T SEE IT!'], spray: ['BRRRRRT!!', 'DAKKA DAKKA!!', 'MAG DUMP!!', 'SEND IT!!'], love: ['SO WHOLESOME!!', 'PEACE & LOVE!', 'KAWAII!!', 'MY HEART!!'], bleed: ['SLOW BURN!!', 'CLOCK RAN OUT!', 'DRAMATIC EXIT!', 'TOOK THEIR TIME!'], wall: ['THROUGH THE WALL?!', 'NOWHERE TO HIDE!!', 'THEY KNEW!!', 'COVER IS A STATE OF MIND!!'], ric: ['BANK SHOT!!', 'OFF THE WALL!!', 'GEOMETRY!!', 'DID THEY MEAN THAT?!'], boom: ['KABOOOM!!', 'SPICY!!', 'SPECIAL DELIVERY!!', 'NOWHERE TO RUN!!'], flash: ['MY EYES!!', 'LIGHTS OUT!!', 'SAY CHEESE!!', 'BLINDING!!'], armour: ['IT HELD!!', 'WORTH EVERY YEN!!', 'NOT TODAY!!', 'BLESS THAT PLATE!!'] };
  function presenters(g: CanvasRenderingContext2D, mood: string, t: number, line: string) {
    const bx = W - 300, by = H - 210, bw = 280, bh = 170;
    g.fillStyle = 'rgba(8,10,18,0.9)'; g.fillRect(bx, by, bw, bh);
    const sky = g.createLinearGradient(0, by, 0, by + bh); sky.addColorStop(0, '#ff5ac8'); sky.addColorStop(1, '#5a2aff'); g.fillStyle = sky; g.fillRect(bx + 4, by + 4, bw - 8, bh - 8);
    for (let i = 0; i < 2; i++) {
      const cx = bx + 75 + i * 130, cy = by + 100 + Math.sin(t * (mood === 'up' ? 18 : 6) + i * 2) * (mood === 'up' ? 6 : 2), skin = i ? '#f2c9a0' : '#e0b08a';
      g.fillStyle = i ? '#ff3a8a' : '#2a2adf'; g.fillRect(cx - 40, cy + 30, 80, 50); // the jacket
      g.fillStyle = skin; g.beginPath(); g.arc(cx, cy, 36, 0, 7); g.fill();
      g.fillStyle = i ? '#1a1018' : '#f4e04a'; g.beginPath(); g.arc(cx, cy - 18, 34, Math.PI, 0); g.fill(); // hair
      if (i) { g.beginPath(); g.arc(cx + 30, cy - 10, 12, 0, 7); g.fill(); g.beginPath(); g.arc(cx - 30, cy - 10, 12, 0, 7); g.fill(); }
      // eyes and mouth by mood
      g.fillStyle = '#fff'; g.strokeStyle = '#120a10'; g.lineWidth = 3;
      if (mood === 'shock') { for (const s of [-1, 1]) { g.beginPath(); g.arc(cx + s * 13, cy - 2, 11, 0, 7); g.fill(); g.stroke(); g.fillStyle = '#120a10'; g.beginPath(); g.arc(cx + s * 13, cy - 2, 3, 0, 7); g.fill(); g.fillStyle = '#fff'; } g.fillStyle = '#5a0a14'; g.beginPath(); g.ellipse(cx, cy + 20, 9, 13, 0, 0, 7); g.fill(); }
      else if (mood === 'sad') { for (const s of [-1, 1]) { g.beginPath(); g.arc(cx + s * 13, cy, 7, Math.PI * 1.1, Math.PI * 1.9); g.stroke(); g.fillStyle = '#5ac8ff'; g.fillRect(cx + s * 13 - 2, cy + 2, 4, 14 + (t * 40) % 20); } g.beginPath(); g.arc(cx, cy + 26, 10, Math.PI * 1.15, Math.PI * 1.85); g.stroke(); }
      else { for (const s of [-1, 1]) { g.beginPath(); g.arc(cx + s * 13, cy, 7, Math.PI * 1.1, Math.PI * 1.9); g.stroke(); } g.fillStyle = '#5a0a14'; g.beginPath(); g.arc(cx, cy + 12, 14, 0, Math.PI); g.fill(); g.fillStyle = '#fff'; g.fillRect(cx - 10, cy + 12, 20, 4); }
      if (mood === 'shock') { g.fillStyle = '#7ad8ff'; g.beginPath(); g.ellipse(cx + 34, cy - 20, 5, 9, 0.3, 0, 7); g.fill(); } // a sweat drop
    }
    text(g, 'DJ BANZAI & MIMI', bx + bw / 2, by + 16, 12, '#fff', 'center', '800');
    if (line) {
      const k = ease(t * 4), sc = 0.6 + 0.4 * k;
      g.save(); g.translate(bx + bw / 2, by - 34); g.scale(sc, sc); g.rotate(Math.sin(t * 10) * 0.05);
      g.fillStyle = '#fff'; g.strokeStyle = '#120a10'; g.lineWidth = 4; g.beginPath(); g.ellipse(0, 0, 130, 30, 0, 0, 7); g.fill(); g.stroke();
      text(g, line, 0, 2, 26, mood === 'sad' ? '#3a5aa8' : '#e8202a', 'center');
      g.restore();
    }
  }
  function slowmo(g: CanvasRenderingContext2D) {
    g.fillStyle = 'rgba(255,255,255,0.9)'; g.fillRect(W - 240, 72, 222, 34);
    text(g, '◀◀ SUPER SLO-MO', W - 129, 89, 17, '#e8202a', 'center');
    g.strokeStyle = 'rgba(255,255,255,0.18)'; g.lineWidth = 2;
    for (let i = 0; i < 18; i++) { const y = (i * 37 + P.time * 300) % H; g.beginPath(); g.moveTo(0, y); g.lineTo(80, y); g.moveTo(W - 80, (y * 1.7) % H); g.lineTo(W, (y * 1.7) % H); g.stroke(); }
  }
  // a wipe between angles: the team colour sweeping across with the logo
  function wipe(g: CanvasRenderingContext2D, k: number, col: string) {
    if (k <= 0 || k >= 1) return;
    const x = -W * 0.3 + k * W * 1.6;
    g.save(); g.fillStyle = col; g.beginPath(); g.moveTo(x - 260, 0); g.lineTo(x + 120, 0); g.lineTo(x - 20, H); g.lineTo(x - 400, H); g.closePath(); g.fill();
    text(g, 'BPS', x - 140, H / 2, 70, '#fff', 'center'); g.restore();
  }
  function paint(s: Seg) {
    const g = P.g, t = P.st;
    g.clearRect(0, 0, W, H);
    if (s.kind === 'open') {
      const gr = g.createLinearGradient(0, 0, W, H); gr.addColorStop(0, '#0a1a3a'); gr.addColorStop(1, '#3a0a2a'); g.fillStyle = gr; g.fillRect(0, 0, W, H);
      for (let i = 0; i < 12; i++) { g.fillStyle = `rgba(255,255,255,${0.04 + 0.03 * Math.sin(P.time * 3 + i)})`; g.fillRect((i * 97 + P.time * 120) % W, 0, 30, H); }
      g.save(); g.translate(W / 2, 110); g.scale(ease(t * 1.5), ease(t * 1.5)); text(g, 'BREACH PROTOCOL', 0, 0, 60, '#fff', 'center', '900', '#e8202a'); g.restore();
      text(g, `POST-RAID LIVE · LEVEL ${P.levelN}`, W / 2, 168, 22, '#ffd24a', 'center');
      text(g, 'TONIGHT\'S STARTING LINEUP', W / 2, 212, 18, '#9fdcff', 'center', '800');
      const offs = [...P.actors.entries()].filter(([, A]) => A.kind === 'p');
      offs.forEach(([k, A], i) => {
        const n = offs.length, cw = Math.min(210, (W - 80) / Math.max(1, n)), x = W / 2 - (n * cw) / 2 + i * cw + cw / 2, y = 340 + (1 - ease(t * 2 - i * 0.25)) * 300;
        g.fillStyle = 'rgba(8,12,24,0.85)'; g.fillRect(x - cw / 2 + 8, y - 90, cw - 16, 190); g.fillStyle = colOf(k); g.fillRect(x - cw / 2 + 8, y - 90, cw - 16, 8);
        if (A.animal) { g.save(); g.translate(x - 40, y - 74); Callsigns.draw(g, A.animal, 80, A.color!); g.restore(); }
        text(g, (A.name || '').toUpperCase(), x, y + 26, 20, '#fff', 'center');
        text(g, hype(k), x, y + 50, 10, '#ffd24a', 'center', '800');
        const st = (P.stats.get(k) || {}) as Partial<HlStat>; text(g, `${st.kills || 0} KILLS · ${st.hs || 0} HS`, x, y + 76, 13, '#9fdcff', 'center', '800');
      });
      ticker(g, 'HEROES OF THE CITY · ALL FORCE USED TONIGHT WAS, IN OUR OPINION, COMPLETELY FINE · STAY TUNED FOR HIGHLIGHTS · ');
      return;
    }
    if (s.kind === 'card') { // between a surrender and its arrest: the time skipped, on a sweep of pink
      const k = ease(t * 3), out = G_U.clamp((t - s.dur + 0.35) / 0.35, 0, 1), x = -W + (k - out) * W;
      const gr = g.createLinearGradient(0, 0, W, H); gr.addColorStop(0, '#ff9ad2'); gr.addColorStop(1, '#9a7aff');
      g.save(); g.translate(x, 0); g.fillStyle = gr; g.fillRect(0, 0, W, H); hearts(g, t, 8);
      text(g, 'MOMENTS LATER...', W / 2, H / 2 - 16, 58, '#fff', 'center', '900', '#3a1030');
      text(g, `${Math.round(s.gap!)} SECONDS OF COMPLIANCE`, W / 2, H / 2 + 40, 20, '#3a1030', 'center', '800');
      g.restore(); return;
    }
    if (s.kind === 'quiet') { g.fillStyle = '#0a1420'; g.fillRect(0, 0, W, H); text(g, 'A QUIET NIGHT IN THE CITY', W / 2, H / 2, 40, '#fff', 'center'); text(g, 'Nobody died. Ratings are down 94%.', W / 2, H / 2 + 46, 18, '#9fb6cc', 'center', '700'); bug(g); return; }
    if (s.kind === 'ad') { if (s.store) storeAd(g, s.store, t, s.dur); else advert(g, s.ad!, t, s.dur); return; }
    if (s.kind === 'gear') { gearRoom(g, s, t); return; }
    if (s.kind === 'sponsor') {
      const love = s.tone === 'love', gr = g.createLinearGradient(0, 0, W, 0); gr.addColorStop(0, s.tone === 'sad' ? '#1a2a4a' : love ? '#ff9ad2' : '#ffb21a'); gr.addColorStop(1, s.tone === 'sad' ? '#3a4a6a' : love ? '#9a7aff' : '#e8202a'); g.fillStyle = gr; g.fillRect(0, 0, W, H);
      if (love) hearts(g, t, 14);
      burst(g, W / 2, H / 2, 420 * ease(t * 2), s.tone === 'sad' ? 'rgba(255,255,255,0.08)' : 'rgba(255,255,255,0.18)', P.time);
      text(g, 'BROUGHT TO YOU BY', W / 2, H / 2 - 90, 18, '#fff', 'center', '800');
      g.save(); g.translate(W / 2, H / 2 - 30); const k = ease(t * 2.5); g.scale(k, k); text(g, s.sp[0], 0, 0, 58, '#fff', 'center', '900', '#14080a'); g.restore();
      text(g, s.sp[1], W / 2, H / 2 + 50, 30, s.tone === 'sad' ? '#bcd6ff' : '#14080a', 'center');
      return;
    }
    if (s.kind === 'table') {
      g.fillStyle = '#0a1426'; g.fillRect(0, 0, W, H);
      text(g, 'FINAL STANDINGS', W / 2, 70, 44, '#fff', 'center', '900', '#e8202a');
      const rank = (st: HlStat) => st.kills + (st.arrests || 0) - st.fouls * 2, rows = [...P.stats.entries()].filter(([k]) => k[0] === 'p').sort((a, b) => rank(b[1]) - rank(a[1]));
      text(g, 'OFFICER', 150, 130, 14, '#9fb6cc'); for (const [x, h] of [[470, 'KILLS'], [550, 'HS'], [630, 'BREACH'], [710, 'CUFFS'], [790, 'FOULS'], [870, 'DOWNED']] as [number, string][]) text(g, h, x, 130, 14, '#9fb6cc', 'center');
      rows.forEach(([k, st], i) => {
        const y = 175 + i * 64, x0 = -900 + ease(t * 2 - i * 0.2) * 900;
        g.save(); g.translate(x0, 0);
        g.fillStyle = i === 0 ? 'rgba(255,210,40,0.25)' : 'rgba(255,255,255,0.06)'; g.fillRect(90, y - 26, 820, 54); g.fillStyle = colOf(k); g.fillRect(90, y - 26, 8, 54);
        const A = P.actors.get(k); if (A && A.animal) { g.save(); g.translate(108, y - 22); Callsigns.draw(g, A.animal, 44, A.color!); g.restore(); }
        text(g, (nameOf(k)).toUpperCase() + (i === 0 ? '  ★ MVP' : ''), 160, y, 22, '#fff');
        for (const [x, v] of [[470, st.kills], [550, st.hs], [630, st.breach], [710, st.arrests], [790, st.fouls], [870, st.downs]]) text(g, String(v || 0), x, y, 24, '#fff', 'center');
        g.restore();
      });
      ticker(g, 'THAT\'S ALL FROM THE HANGAR · SEE YOU AFTER THE NEXT RAID · BREACH PROTOCOL SPORTS IS NOT RESPONSIBLE FOR ANY OF THIS · ');
      return;
    }
    const c = s.clip;
    if (s.kind === 'armour') { armourGraphics(g, s, t); return; }
    if (s.kind === 'xray') {
      const O = c.fl.o || {}, ORG = Ballistics.ORG, list = Object.entries(O).sort((a, b) => b[1] - a[1]);
      g.fillStyle = 'rgba(0,0,0,0)'; bug(g);
      g.fillStyle = 'rgba(4,16,30,0.85)'; g.fillRect(24, 90, 330, 60 + list.length * 34);
      text(g, 'KILL BREAKDOWN', 40, 112, 22, '#5ad8ff'); text(g, `${nameOf(c.v).toUpperCase()} · ${c.fl.d ? c.fl.d + ' M' : ''}`, 40, 136, 13, '#cfe2ff', 'left', '700');
      list.forEach(([id, pct], i) => {
        const y = 170 + i * 34, k = ease(t * 2 - i * 0.15), lab = ORG[id] ? ORG[id].label.toUpperCase() : id;
        text(g, lab, 40, y, 15, '#fff', 'left', '800');
        g.fillStyle = 'rgba(255,255,255,0.12)'; g.fillRect(200, y - 8, 140, 16); g.fillStyle = pct >= 100 ? '#ff2a2a' : '#ffb02a'; g.fillRect(200, y - 8, 140 * Math.min(1, pct / 100) * k, 16);
        text(g, pct >= 100 ? 'DESTROYED' : pct + '%', 336, y, 11, '#fff', 'right', '800');
      });
      // and the rounds: what each did, as it goes in
      const ry = 170 + list.length * 34 + 6;
      const groups: HlXtrack[][] = []; for (const k of P.xtracks || []) (groups[k.g] = groups[k.g] || []).push(k);
      groups.slice(0, 4).forEach((ks, i) => {
        const shown = t >= XT0 + i * XT + 0.5; if (!shown || !ks) return;
        const k = ks[0], r = k.r, tr = ks.flatMap((q) => q.trace), yawed = tr.some((q: any) => q.yawed), exp = tr.some((q: any) => q.expanded), am = k.fl.am && (AMMO as Record<string, any>)[k.fl.am] ? (AMMO as Record<string, any>)[k.fl.am].name : 'round', frags = ks.reduce((a: number, q: Rec) => a + q.frags.length, 0);
        const thru = ks.filter((q) => q.r.exitV > 0).length, armd = ks.filter((q) => q.r.stopped && !q.trace.length).length;
        const what = k.n > 1 ? `${k.n} PELLETS · ${ks.length} IN THEM · ${thru} THROUGH${armd ? ` · ${armd} ON ARMOUR` : ''}`
          : r.stopped && !k.trace.length ? 'STOPPED BY ARMOUR' : r.exitV > 0 ? `THROUGH, ${Math.round(r.exitV)} m/s out` : `STOPPED ${Math.round((k.endT - k.entryT) * 100)} cm in`;
        const how = [exp ? 'EXPANDED' : null, yawed ? 'TUMBLED' : null, frags ? `${frags} FRAGMENTS` : null].filter(Boolean).join(' · ');
        const via = [...(k.before || []), ...(r.log || []).map((q: any) => q.m)].slice(0, 9).join(' › '); // (what it really went through, layer by layer)
        g.fillStyle = 'rgba(4,16,30,0.85)'; g.fillRect(24, ry + i * 50 - 4, 330, 48);
        fit(g, `ROUND ${i + 1} · ${am} · ${Math.round(k.vIn)} m/s in`, 40, ry + i * 50 + 8, 300, 14, '#fff', 'left', '900');
        fit(g, what + (how ? ' · ' + how : ''), 40, ry + i * 50 + 24, 300, 12, how ? '#ffb02a' : '#9fdcff', 'left', '800');
        if (via) fit(g, via, 40, ry + i * 50 + 37, 300, 10, '#c8d8e4', 'left', '700');
      });
      const dead = list.filter(([, p]) => p >= 100).length;
      bigText(g, dead >= 2 ? `${dead} ORGANS DESTROYED!!` : dead ? 'ORGAN DESTROYED!' : 'FATAL BLEEDING', '#fff', t - 0.6, H * 0.84, W * 0.36, 40);
      presenters(g, 'up', t, t > 1 ? LINES.up[(c.n || 0) % LINES.up.length] : null);
      return;
    }
    // a clip: the live picture with its graphics
    bug(g);
    const k0 = c.a, kills = c.kind === 'kill', foul = kills && c.fl.why, killer = k0 && P.actors.get(k0);
    const w = defOf(c.gun || (c.guns && c.guns[k0]) || (killer && killer.gun));
    if (c.kind === 'seq') { seqGraphics(g, s, c, w); return; }
    if (c.kind === 'flash') { flashGraphics(g, s, c); return; }
    if (s.slow) slowmo(g);
    else { g.fillStyle = 'rgba(232,32,42,0.9)'; g.fillRect(18, 72, 90, 26); text(g, s.label, 63, 85, 14, '#fff', 'center'); }
    if (s.cam !== 'wide') { g.fillStyle = s.xr ? 'rgba(20,90,140,0.8)' : 'rgba(0,0,0,0.6)'; g.fillRect(18, 104, 200, 24); text(g, s.xr ? 'X-RAY CAM' : (({ helmet: 'HELMET CAM', gun: 'GUN CAM', ots: 'OVER THE SHOULDER', bullet: 'BULLET CAM', cuff: 'CUFF CAM', event: s.label, nade: 'GRENADE CAM' }) as Record<string, any>)[s.cam] + (s.who && s.who[0] === 'e' ? ' (SUSPECT)' : ''), 28, 116, 12, '#fff', 'left', '800'); }
    if (s.cam === 'nade' && c.boom) fragGraphics(g, s, c);
    if (s.cam === 'bullet' && c.killShot) bulletGraphics(g, s, c);
    if ((s.cam === 'bullet' || s.cam === 'event') && (c.fl.wb || c.fl.ric) && c.killShot) eventTags(g, s, c);
    // the x-ray cam's read-out: each organ as a round reaches it, sliding in on the right (under the slow-motion tag,
    // above the presenters: four rows, then how many more)
    if (s.xr && P.xo && P.xo.lit.length) {
      const ORG = Ballistics.ORG, rows = P.xo.lit.slice(0, 4), more = P.xo.lit.length - rows.length;
      if (more > 0) { g.fillStyle = 'rgba(4,16,30,0.85)'; g.fillRect(W - 268, 118 + 4 * 30, 250, 20); text(g, `+${more} MORE`, W - 28, 128 + 4 * 30, 12, '#ffd27a', 'right', '900'); }
      rows.forEach(({ o, t: lt }, i: number) => {
        const y = 118 + i * 30, k = ease((P.st - lt) * 4), x = W - 18 - 250 * k;
        g.fillStyle = 'rgba(4,16,30,0.85)'; g.fillRect(x, y, 250, 26); g.fillStyle = o.pct >= 100 ? '#ff2a2a' : '#ffb02a'; g.fillRect(x, y, 6, 26);
        text(g, ORG[o.id] ? ORG[o.id].label.toUpperCase() : o.id, x + 16, y + 13, 14, '#fff', 'left', '800');
        text(g, o.pct >= 100 ? 'DESTROYED' : o.pct + '%', x + 240, y + 13, 13, o.pct >= 100 ? '#ff6a5a' : '#ffd27a', 'right', '900');
      });
    }
    // (the moment: when the round got there; the graphics count from it in time on screen, the clip's rate not being fixed)
    const moment = s.tau >= momentT(c)!;
    if (moment && s.mSt == null) s.mSt = P.st;
    const nv = c.vs ? c.vs.length : 1; // (a grenade's: how many it killed)
    if (kills && c.boom) lowerThird(g, k0, foul ? `${nameOf(k0).toUpperCase()}` : `${nameOf(k0).toUpperCase()} · ${nv > 1 ? nv + ' KILLS' : 'KILL #' + c.n}`, `${hype(k0)} · FRAG GRENADE${nv > 1 ? ` · ${nv} DOWN` : c.fl.d ? ' · ' + c.fl.d + ' M' : ''}`, P.st);
    if (kills) {
      if (!c.boom) lowerThird(g, k0, foul ? `${nameOf(k0).toUpperCase()}` : `${nameOf(k0).toUpperCase()} · KILL #${c.n}`, c.fl.bo ? `${hype(k0)} · BLED OUT${c.fl.bt ? ' ' + c.fl.bt + ' S LATER' : ''}` : `${hype(k0)}${w ? ' · ' + w.name : ''}${c.fl.d ? ' · ' + c.fl.d + ' M' : ''}${c.fl.ric ? ' · OFF ' + c.fl.ric[0].toUpperCase() : c.fl.wb ? ' · THROUGH ' + c.fl.wb[0].toUpperCase() : ''}`, P.st);
      if (moment && c.fl.bo && !foul) { const tt = P.st - s.mSt!; flatline(g, tt, c.fl.bt!); presenters(g, 'shock', tt, LINES.bleed[(c.n + P.seg) % LINES.bleed.length]); }
      else if (moment) {
        const tags = foul ? [c.fl.why === 'civ' ? 'FOUL! CIVILIAN!' : 'FOUL! HE SURRENDERED!'] : [nv > 1 ? MULTI[Math.min(MULTI.length - 1, nv)] : null, c.boom ? 'FIRE IN THE HOLE!' : null, c.fl.fb ? 'LIGHTS OUT!' : null, c.fl.br ? 'BREACH & CLEAR!' : null, c.fl.hs ? 'HEADSHOT!!' : null, c.fl.ric ? 'RICOCHET KILL!' : null, c.fl.wb ? 'WALLBANG!' : null, c.fl.ap ? 'STRAIGHT THROUGH THE ARMOUR!' : null, c.fl.long ? `LONG SHOT! ${c.fl.d} M` : null, c.fl.spray ? `${c.fl.spray}-ROUND HOSE-DOWN!` : null, c.fl.sur ? 'SURPRISE PARTY!' : null, c.fl.ws ? 'TAP-OUT DENIED!' : null].filter(Boolean);
        const tt = P.st - s.mSt!, tg = tt - tagWait(s); // (the tagline once they've been seen to go down)
        // (smaller and to the left on the x-ray cam, off the body)
        if (tags.length && tg >= 0) bigText(g, tags[Math.min(tags.length - 1, Math.floor(tg / 1.1))]!, foul ? '#ffe23a' : '#fff', tg % 1.1, s.xr ? H * 0.62 : H * 0.42, s.xr ? W * 0.27 : W / 2, s.xr ? 40 : 74);
        const mood = foul ? 'sad' : c.boom ? 'shock' : c.fl.spray ? 'up' : c.fl.sur ? 'laugh' : c.fl.hs || c.fl.br || c.fl.long || c.fl.ap || c.fl.wb || c.fl.ric ? 'shock' : 'up', lines = foul ? LINES[mood] : c.boom ? LINES.boom : c.fl.ric ? LINES.ric : c.fl.wb ? LINES.wall : c.fl.spray ? LINES.spray : c.fl.fb ? LINES.flash : LINES[mood];
        presenters(g, mood, tt, lines[(c.n + P.seg) % lines.length]);
      }
    } else if (c.kind === 'arrest' && c.hands) { // the surrender before an arrest: hands up
      lowerThird(g, k0, `${nameOf(k0).toUpperCase()} · TALKED DOWN`, `${hype(k0)} · NOT A SHOT FIRED`, P.st, '#ff7ac8');
      if (moment) {
        const tt = P.st - s.mSt!;
        bigText(g, tt < 1.2 ? 'HANDS UP!' : 'DON\'T MOVE!', '#fff', tt % 1.2, H * 0.42, W / 2, 66);
        presenters(g, 'shock', tt, LINES.shock[(c.n + P.seg) % LINES.shock.length]);
      }
      return;
    } else if (c.kind === 'arrest') { // an arrest: hearts, peace and love
      lowerThird(g, k0, `${nameOf(k0).toUpperCase()} · ARREST`, `${hype(k0)} · NOBODY GOT HURT`, P.st, '#ff7ac8');
      if (moment) {
        const tt = P.st - s.mSt!;
        hearts(g, tt, 18);
        bigText(g, tt < 1.6 ? 'CUFFED, NOT STUFFED!' : 'PEACE & LOVE!', '#ff5ab4', tt % 1.6, H * 0.42, W / 2, 62);
        if (tt > 0.6) text(g, '♥  PEACE · LOVE · DUE PROCESS  ♥', W / 2, H * 0.42 + 78, 20, '#fff', 'center', '900', 'rgba(120,20,80,0.6)');
        presenters(g, 'up', tt, LINES.love[(c.n + P.seg) % LINES.love.length]);
      }
      ticker(g, 'NOBODY HAD TO DIE TODAY · THE SYSTEM WORKS · SOMETIMES · BROUGHT TO YOU BY SUNSET ACRES: GATED. VERY GATED. · ');
      wipe(g, P.st / 0.45, '#ff7ac8');
      return;
    } else if (c.kind === 'saved') { // an officer's armour stopping rounds: they're still up
      const n = c.fl.n || 1;
      lowerThird(g, c.v, `${nameOf(c.v).toUpperCase()} · SAVED BY THE ARMOUR`, `${n > 1 ? n + ' rounds' : 'a round'} from a ${nameOf(c.a).toLowerCase()} · stopped cold`, P.st, '#58b8ff');
      if (moment) { const tt = P.st - s.mSt!; bigText(g, tt < 1.3 ? (n > 1 ? `${n} ROUNDS STOPPED!` : 'STOPPED COLD!') : 'NOT TODAY!', '#9fe8ff', tt % 1.3); presenters(g, 'shock', tt, LINES.shock[(P.seg + n) % LINES.shock.length]); }
      ticker(g, 'BROUGHT TO YOU BY MERIDIAN ARMOR: STOPS WHAT YOUR FEELINGS CAN\'T · LEVEL III. LEVEL HEADS. · ');
      wipe(g, P.st / 0.45, '#58b8ff');
      return;
    } else { // an officer down
      lowerThird(g, c.v, `${nameOf(c.v).toUpperCase()} IS DOWN`, `taken out by a ${nameOf(c.a).toLowerCase()} · the crowd falls silent`, P.st, '#5a8aff');
      if (moment) { const tt = P.st - s.mSt!; bigText(g, 'MAN DOWN!', '#bcd6ff', tt); presenters(g, 'sad', tt, LINES.sad[P.seg % 4]); }
    }
    ticker(g, kills ? (foul ? 'THE LEAGUE WILL REVIEW THIS INCIDENT · THE LEAGUE HAS REVIEWED THIS INCIDENT · NO FURTHER ACTION · ' : c.boom ? `FRAG OUT · ${nv > 1 ? nv + ' FOR THE PRICE OF ONE · ' : ''}THE LEAGUE REMINDS VIEWERS THAT GRENADES ARE NOT A TOY · ` : c.fl.ric ? 'THE LEAGUE CONFIRMS THE ANGLE WAS LEGAL · PHYSICS: UNDEFEATED · ' : c.fl.wb ? 'COVER IS NOT CONCEALMENT · CONCEALMENT IS NOT COVER · THE WALL HAS BEEN NOTIFIED · ' : `${nameOf(k0).toUpperCase()} IS ON FIRE · ${(P.stats.get(k0) || {}).kills || 0} TONIGHT · `) : 'OUR THOUGHTS ARE WITH THE OFFICER\'S KNEECAPS · ');
    wipe(g, P.st / 0.45, colOf(k0));
  }
  // A bleed-out's moment: a heart monitor across the middle, its trace beating slower and weaker to a thready pulse, and
  // BLED OUT stamped over it (down from it: incapacitated), with how long after the last round they went down
  function flatline(g: CanvasRenderingContext2D, t: number, bt: number) {
    const x0 = W * 0.18, w = W * 0.64, y0 = H * 0.36, h = 110, k = ease(t * 3);
    g.save(); g.globalAlpha = k;
    g.fillStyle = 'rgba(2,14,10,0.88)'; g.fillRect(x0, y0 - h / 2, w, h); g.strokeStyle = '#1d5a3a'; g.lineWidth = 1;
    for (let i = 1; i < 8; i++) { g.beginPath(); g.moveTo(x0 + w * i / 8, y0 - h / 2); g.lineTo(x0 + w * i / 8, y0 + h / 2); g.stroke(); }
    // the trace, drawn up to now (sweeping across in 1.6 s): beats further apart and smaller, down to a thready pulse
    // (they're down, not dead: incapacitated by the blood loss)
    const sweep = Math.min(1, t / 1.6), beats = [0.06, 0.24, 0.45, 0.7, 0.96], amp = [1, 0.62, 0.38, 0.24, 0.16];
    g.strokeStyle = '#3aff8a'; g.lineWidth = 3; g.shadowColor = '#3aff8a'; g.shadowBlur = 10; g.beginPath();
    for (let i = 0; i <= 200 * sweep; i++) {
      const u = i / 200; let y = 0;
      beats.forEach((b, j) => { const d = (u - b) / 0.02; if (Math.abs(d) < 2) y += (d < 0 ? -1 : 1) * Math.exp(-d * d) * 40 * amp[j] * (Math.abs(d) < 0.6 ? -1.6 : 0.5); });
      const px = x0 + 12 + (w - 24) * u, py = y0 + y; if (i) g.lineTo(px, py); else g.moveTo(px, py);
    }
    g.stroke(); g.shadowBlur = 0;
    if (sweep >= 1) { g.fillStyle = '#3aff8a'; text(g, '34 BPM · WEAK', x0 + w - 16, y0 - h / 2 + 18, 14, '#3aff8a', 'right', '900'); }
    g.restore();
    if (t > 1.4) {
      const k2 = ease((t - 1.4) * 3);
      g.save(); g.translate(W / 2, y0 + 4); g.rotate(-0.05); g.scale(0.6 + 0.4 * k2, 0.6 + 0.4 * k2);
      text(g, 'BLED OUT', 0, 0, 64, '#ff3a3a', 'center', '900', '#14080a'); g.restore();
      if (bt) text(g, `DOWN ${bt} S AFTER THE LAST ROUND`, W / 2, y0 + h / 2 + 22, 18, '#fff', 'center', '900', 'rgba(0,0,0,0.6)');
    }
  }
  // hearts drifting up the screen (n of them, each its own speed and sway)
  function heart(g: CanvasRenderingContext2D, x: number, y: number, r: number, col: string) {
    g.fillStyle = col; g.beginPath(); g.moveTo(x, y + r * 0.9);
    g.bezierCurveTo(x - r * 1.6, y - r * 0.2, x - r * 0.7, y - r * 1.3, x, y - r * 0.45);
    g.bezierCurveTo(x + r * 0.7, y - r * 1.3, x + r * 1.6, y - r * 0.2, x, y + r * 0.9); g.fill();
  }
  function hearts(g: CanvasRenderingContext2D, t: number, n: number) {
    for (let i = 0; i < n; i++) {
      const sp = 60 + (i * 37) % 70, x = (i * 151 + 40) % W + Math.sin(t * 2 + i) * 18, y = H + 40 - ((t * sp + i * 83) % (H + 80)), r = 10 + (i * 7) % 14;
      heart(g, x, y, r, ['rgba(255,90,180,0.8)', 'rgba(255,150,210,0.75)', 'rgba(255,60,120,0.7)'][i % 3]);
    }
  }
  // a kill sequence's graphics: the count so far in a badge, and at each kill its name (and what made it special)
  const MULTI = ['', 'FIRST BLOOD!', 'DOUBLE KILL!', 'TRIPLE KILL!', 'QUAD KILL!', 'RAMPAGE!!', 'UNSTOPPABLE!!', 'GODLIKE!!!'];
  function seqGraphics(g: CanvasRenderingContext2D, s: Seg, c: Clip, w: ReturnType<typeof defOf>) {
    const k0 = c.a, n = c.kills.filter((q) => q.t <= s.tau).length, lastK = c.kills[n - 1];
    if (s.slow) slowmo(g); else { g.fillStyle = 'rgba(232,32,42,0.9)'; g.fillRect(18, 72, 90, 26); text(g, s.label, 63, 85, 14, '#fff', 'center'); }
    if (s.cam !== 'wide') { g.fillStyle = 'rgba(0,0,0,0.6)'; g.fillRect(18, 104, 200, 24); text(g, (({ helmet: 'HELMET CAM', gun: 'GUN CAM', ots: 'OVER THE SHOULDER', cuff: 'CUFF CAM' }) as Record<string, any>)[s.cam], 28, 116, 12, '#fff', 'left', '800'); }
    lowerThird(g, k0, `${nameOf(k0).toUpperCase()} · KILL STREAK`, `${hype(k0)}${w ? ' · ' + w.name : ''} · ${c.kills.length} IN ${Math.max(1, Math.round(c.kills[c.kills.length - 1].t - c.t))} SECONDS`, P.st);
    // the counter: one pip a kill, lit as they fall
    const bx = 30, by = 150;
    g.fillStyle = 'rgba(8,12,20,0.85)'; g.fillRect(bx - 12, by - 12, 34 + c.kills.length * 30, 60);
    text(g, `×${n}`, bx, by + 18, 34, n >= 2 ? '#ffd24a' : '#fff', 'left', '900', '#14080a');
    c.kills.forEach((q, i) => { g.fillStyle = i < n ? (q.fl.hs ? '#ff3a3a' : '#7dff9a') : 'rgba(255,255,255,0.2)'; g.beginPath(); g.arc(bx + 70 + i * 26, by + 18, 9, 0, 7); g.fill(); });
    if (lastK) {
      const tt = (s.tau - lastK.t) / s.rate;
      const tg = tt - 0.6; // (each kill seen before its tagline covers it: they can come quick, so a shorter wait)
      if (tg >= 0 && tg < 1.4) {
        const extra = [lastK.fl.hs ? 'HEADSHOT' : null, lastK.fl.ric ? 'RICOCHET' : null, lastK.fl.wb ? 'WALLBANG' : null, lastK.fl.br ? 'BREACH' : null, lastK.fl.sur ? 'SURPRISE' : null].filter(Boolean).join(' + ');
        bigText(g, MULTI[Math.min(MULTI.length - 1, n)], n >= 3 ? '#ffd24a' : '#fff', tg, H * 0.42, W / 2, n >= 2 ? 74 : 56);
        if (extra) text(g, '+ ' + extra, W / 2, H * 0.42 + 70, 22, '#fff', 'center', '900', '#14080a');
      }
      if (n >= 2) presenters(g, n >= 3 ? 'shock' : 'up', tt, (n >= 3 ? LINES.shock : LINES.up)[(n + P.seg) % 4]);
    }
    ticker(g, `${nameOf(k0).toUpperCase()} IS ON A TEAR · ${c.kills.length} DOWN IN ONE BREATH · SOMEBODY CHECK THAT HEART RATE ·`);
    wipe(g, P.st / 0.45, colOf(k0));
  }
  // A flashbang's segment: the picture whiting out as it goes off (and coming back), who threw it and how many it blinded, the hosts
  // covering their eyes
  function flashGraphics(g: CanvasRenderingContext2D, s: Seg, c: Clip) {
    const fx = c.fx!, k0 = fx.a, n = (s.vs || []).length, el = s.tau - fx.t;
    if (el >= 0) { g.fillStyle = `rgba(255,255,250,${G_U.clamp(1 - el / 0.45, 0, 1) * 0.92})`; g.fillRect(0, 0, W, H); } // (the flash, in clip time)
    bug(g); slowmo(g);
    g.fillStyle = 'rgba(0,0,0,0.6)'; g.fillRect(18, 104, 200, 24); text(g, 'FLASH CAM', 28, 116, 12, '#fff', 'left', '800');
    lowerThird(g, k0 || '', `${k0 ? nameOf(k0).toUpperCase() + ' · ' : ''}FLASHBANG`, `${k0 ? hype(k0) + ' · ' : ''}${n > 1 ? n + ' SUSPECTS' : 'A SUSPECT'} BLINDED · WHAT HAPPENS NEXT...`, P.st);
    if (el >= 0) {
      if (s.mSt == null) s.mSt = P.st;
      const tt = P.st - s.mSt!;
      if (tt > 0.5) bigText(g, n > 1 ? `${n} BLINDED!` : 'BLINDED!', '#fff', tt - 0.5, H * 0.42, W / 2, 70);
      presenters(g, 'shock', tt, LINES.flash[(P.seg + n) % LINES.flash.length]);
    }
    ticker(g, 'SPONSORED BY DR. PEBBLE\'S · SEE YOUR OPTICIAN · THE LEAGUE CONFIRMS A FLASHBANG IS NOT A FLASH PHOTOGRAPH · ');
    wipe(g, P.st / 0.45, '#fff');
  }
  // The grenade cam's read-out: the chips counted out from the burst as they get there (how many went into them, how many came out the
  // other side), with how far and how fast the hardest-hitting one was going
  function fragGraphics(g: CanvasRenderingContext2D, s: Seg, c: Clip) {
    const b = c.boom!, B = burstOf(c)!, el = s.tau - B.t;
    if (el < 0) return;
    let n = 0, thru = 0, vMax = 0, dMax = 0;
    for (const q of b.paths) for (const h of q.hit) {
      const pt = q.p[h[0]], d = pt ? Math.hypot(pt[0] - q.p[0][0], pt[1] - q.p[0][1], pt[2] - q.p[0][2]) : 0;
      if (d > el * 1350 + 0.05) continue; // (not there yet)
      n++; if (h[7]) thru++; if (h[2] > vMax) { vMax = h[2]; dMax = d; }
    }
    const bx = W - 300, by = 112;
    g.fillStyle = 'rgba(4,12,24,0.86)'; g.fillRect(bx, by, 282, 64); g.fillStyle = '#ffb21a'; g.fillRect(bx, by, 282, 4);
    text(g, `FRAGMENTS IN: ${n}${thru ? ` · ${thru} THROUGH` : ''}`, bx + 12, by + 22, 15, '#fff', 'left', '900');
    text(g, vMax ? `HARDEST: ${Math.round(vMax)} M/S AT ${dMax.toFixed(1)} M` : `+${(el * 1000).toFixed(1)} MS`, bx + 12, by + 46, 12, '#ffd24a', 'left', '800');
  }
  // The bullet cam's graphics: where the round is (metres out, its speed, the time since it left the muzzle) big across the
  // top, and the trajectory, drawn: its drop below the bore line (gravity, over its time of flight) and its speed bleeding
  // off, the whole way to where it hit, a dot moving along it; under it what it was carrying when it got there
  function bulletGraphics(g: CanvasRenderingContext2D, s: Seg, c: Clip) {
    const fl = flightOf(c.killShot!), el = G_U.clamp(s.tau - c.killShot!.t, 0, fl.tof), now = fl.at(el), x = el >= fl.tof ? fl.len : now.x;
    // (top right, under the slow-motion tag, compact enough to end above the presenters' speech bubble: the left and the
    // middle are the bullet's)
    const bx = W - 300, by = 112, bw = 282, bh = 156;
    g.fillStyle = 'rgba(4,12,24,0.86)'; g.fillRect(bx, by, bw, bh); g.fillStyle = '#ffb21a'; g.fillRect(bx, by, bw, 4);
    text(g, `TRAJECTORY ANALYSIS · ${fl.len.toFixed(1)} M`, bx + 10, by + 16, 12, '#fff', 'left', '900');
    g.fillStyle = '#ffb21a'; g.fillRect(bx + 10, by + 27, 5, 10); text(g, 'powered by SABLE RIDGE BALLISTICS', bx + 20, by + 32, 9, '#ffd24a', 'left', '800'); // (its sponsor)
    const px0 = bx + 38, py0 = by + 46, pw = bw - 50, ph = 54, maxDrop = Math.max(10, Math.ceil(fl.pts[fl.pts.length - 1].drop * 100 * 1.25 / 10) * 10), vTop = fl.v0 * 1.1;
    // the axes: distance along; the drop down the left (cm), the speed (m/s) in blue, from nothing
    g.strokeStyle = 'rgba(255,255,255,0.25)'; g.lineWidth = 1; g.strokeRect(px0, py0, pw, ph);
    text(g, '0', px0 - 5, py0 + 4, 9, '#9fb6cc', 'right', '700'); text(g, `${maxDrop} cm`, px0 - 5, py0 + ph, 9, '#9fb6cc', 'right', '700');
    text(g, `${fl.len.toFixed(0)} m`, px0 + pw, py0 + ph + 9, 9, '#9fb6cc', 'right', '700');
    g.setLineDash([4, 4]); g.strokeStyle = 'rgba(255,255,255,0.35)'; g.beginPath(); g.moveTo(px0, py0); g.lineTo(px0 + pw, py0); g.stroke(); g.setLineDash([]);
    const X = (d: number) => px0 + pw * d / fl.len, Yd = (dr: number) => py0 + ph * Math.min(1, dr * 100 / maxDrop), Yv = (v: number) => py0 + ph * (1 - v / vTop);
    g.strokeStyle = 'rgba(90,184,255,0.8)'; g.lineWidth = 2; g.beginPath(); fl.pts.forEach((p, i: number) => (i ? g.lineTo(X(p.x), Yv(p.v)) : g.moveTo(X(p.x), Yv(p.v)))); g.stroke();
    g.strokeStyle = '#ffd24a'; g.lineWidth = 3; g.beginPath(); fl.pts.forEach((p, i: number) => (i ? g.lineTo(X(p.x), Yd(p.drop)) : g.moveTo(X(p.x), Yd(p.drop)))); g.stroke();
    g.fillStyle = '#fff'; g.beginPath(); g.arc(X(x), Yd(now.drop), 4, 0, 7); g.fill();
    if (el >= fl.tof) { g.fillStyle = '#ff3a3a'; g.beginPath(); g.arc(X(fl.len), Yd(fl.pts[fl.pts.length - 1].drop), 6, 0, 7); g.fill(); }
    text(g, 'DROP', px0 + 4, py0 + ph - 7, 8, '#ffd24a', 'left', '900'); text(g, 'SPEED', px0 + pw - 4, Yv(fl.v0) + 9, 8, '#5ab8ff', 'right', '900');
    // what it carried there
    const end = fl.pts[fl.pts.length - 1], J = 0.5 * fl.m * end.v * end.v, am = fl.am && (AMMO as Record<string, any>)[fl.am] ? (AMMO as Record<string, any>)[fl.am].name : '';
    fit(g, `${fl.def ? fl.def.name : ''}${am ? ' · ' + am : ''}${J > 0 ? ' · ' + G_U.fmt(Math.round(J)) + ' J on arrival' : ''}`, bx + 10, by + bh - 28, bw - 20, 11, '#ffd24a', 'left', '800');
    fit(g, `${Math.round(fl.v0)} → ${Math.round(end.v)} m/s · ${(fl.tof * 1000).toFixed(0)} ms · drop ${(end.drop * 100).toFixed(1)} cm`, bx + 10, by + bh - 11, bw - 20, 11, '#fff', 'left', '800');
    // what it went through and off on the way
    const met = fl.events.filter((e) => e.k !== 'x' && e.x <= x + 0.01).map((e) => (e.k === 'r' ? 'OFF ' : 'THROUGH ') + e.name.toUpperCase());
    if (met.length) { g.fillStyle = 'rgba(4,12,24,0.86)'; g.fillRect(bx, by + bh, bw, 20); fit(g, met.slice(-3).join(' · '), bx + 10, by + bh + 14, bw - 20, 11, '#9fdcff', 'left', '800'); }
    // where it is, big
    if (s.tau >= c.killShot!.t - 0.02) {
      const live = el >= fl.tof ? 'IMPACT' : `${x.toFixed(1)} M  ·  ${Math.round(now.v)} M/S  ·  +${(el * 1000).toFixed(1)} MS`;
      g.fillStyle = 'rgba(0,0,0,0.55)'; g.fillRect(W / 2 - 230, 72, 460, 40);
      text(g, live, W / 2, 92, el >= fl.tof ? 26 : 22, el >= fl.tof ? '#ff3a3a' : '#fff', 'center', '900');
    }
  }
  // What the round went through or off, tagged where it happened on screen as it gets there: how fast in and out; how shallow
  // it came in and what it had left
  function eventTags(g: CanvasRenderingContext2D, s: Seg, c: Clip) {
    const fl = flightOf(c.killShot!), el = s.tau - c.killShot!.t, x = el >= fl.tof ? fl.len : fl.xAt(Math.max(0, el)), v = new T.Vector3();
    fl.events.forEach((e, i: number) => {
      if (e.k === 'x' || e.x > x + 0.01 || !e.name) return;
      v.copy(e.p).project(P.cam);
      if (G_R.behind(v, P.cam)) return;
      const out = fl.events.slice(i + 1).find((q) => q.k === 'x'), vIn = fl.pts[e.i].v, vOut = e.k === 'r' ? (fl.pts[e.i + 1] || fl.pts[e.i]).v : out ? fl.pts[out.i].v : vIn;
      const px = G_U.clamp((v.x + 1) / 2 * W, 150, W - 150), py = G_U.clamp((1 - v.y) / 2 * H - 44, 130, H - 130), ice = e.k === 'r';
      const inc = ice ? Math.round(Math.asin(Math.min(1, Math.abs(fl.dirAt(Math.max(0, e.x - 0.05)).dot(new T.Vector3(...e.n))))) * 180 / Math.PI) : 0;
      g.strokeStyle = ice ? '#ffd24a' : '#9fdcff'; g.lineWidth = 2; g.beginPath(); g.moveTo(px, py + 20); g.lineTo((v.x + 1) / 2 * W, (1 - v.y) / 2 * H); g.stroke();
      g.fillStyle = 'rgba(4,12,24,0.88)'; g.fillRect(px - 130, py - 20, 260, 40); g.fillStyle = ice ? '#ffd24a' : '#9fdcff'; g.fillRect(px - 130, py - 20, 4, 40);
      fit(g, (ice ? 'OFF ' : 'THROUGH ') + e.name.toUpperCase() + (ice ? ` AT ${inc}°` : ''), px - 118, py - 8, 240, 13, '#fff', 'left', '900');
      fit(g, `${Math.round(vIn)} → ${Math.round(vOut)} M/S · ${Math.round((1 - (vOut * vOut) / (vIn * vIn)) * 100)}% OF ITS ENERGY GONE`, px - 118, py + 9, 240, 11, ice ? '#ffd24a' : '#9fdcff', 'left', '800');
    });
  }
  // text shrunk to fit a width
  function fit(g: CanvasRenderingContext2D, s: string, x: number, y: number, maxW: number, size: number, col: string, align: CanvasTextAlign = 'left', weight = '900', stroke: string | null = null) {
    g.font = `${weight} ${size}px "Arial Black", Impact, sans-serif`;
    const w = g.measureText(s).width; text(g, s, x, y, w > maxW ? Math.floor(size * maxW / w) : size, col, align, weight, stroke);
  }
  // the gear room: the gun turning on the left (the picture), its file on the right
  function gearRoom(g: CanvasRenderingContext2D, s: Seg, t: number) {
    const k = s.k, def = s.def, A = (P.actors.get(k) || {}) as Actor, x0 = W * 0.55, slide = (1 - ease(t * 2)) * 460; // (the file slides in, and stays while the camera tours the parts)
    bug(g);
    g.fillStyle = 'rgba(232,32,42,0.92)'; g.fillRect(18, 72, 210, 28); text(g, 'THE GEAR ROOM', 123, 86, 15, '#fff', 'center');
    text(g, 'presented by IRONVALE ARMS', 22, 112, 11, '#ffd24a', 'left', '800');
    g.save(); g.translate(slide, 0);
    g.fillStyle = 'rgba(6,10,18,0.88)'; g.fillRect(x0, 70, W - x0 - 18, H - 140); g.fillStyle = colOf(k); g.fillRect(x0, 70, W - x0 - 18, 6);
    if (A.animal) { g.save(); g.translate(x0 + 12, 86); Callsigns.draw(g, A.animal, 44, A.color!); g.restore(); }
    fit(g, nameOf(k).toUpperCase() + '\'S LOADOUT', x0 + 64, 108, W - x0 - 100, 20, '#fff');
    fit(g, def.name.toUpperCase(), x0 + 16, 150, W - x0 - 50, 28, '#ffd24a', 'left', '900', '#14080a');
    const cal = calOf(def), amN = s.am && (AMMO as Record<string, any>)[s.am] ? (AMMO as Record<string, any>)[s.am].name : null;
    text(g, `${cal || ''}${amN ? ' · ' + amN : ''}${def.rpm ? ' · ' + def.rpm + ' RPM' : ''}${def.weight ? ' · ' + def.weight.toFixed(1) + ' KG' : ''}`, x0 + 16, 176, 12, '#9fdcff', 'left', '800');
    // the numbers, counting up
    const cnt = (v: number) => Math.round(v * ease(t * 1.2 - 0.3));
    const nums: [string, string | number][] = [['ROUNDS', cnt(s.rounds)], ['KILLS', cnt(s.kills)], ['PER KILL', s.kills ? (s.rounds / s.kills).toFixed(1) : '—'], ['HS', cnt(s.hs)]];
    nums.forEach(([lab, v], i) => { const x = x0 + 16 + i * ((W - x0 - 50) / 4); text(g, String(v), x, 212, 26, '#fff'); text(g, lab, x, 236, 10, '#9fb6cc', 'left', '800'); });
    // its build, then the kit
    let y = 266;
    const rows: string[][] = s.parts.slice(0, 4).concat(s.kit.slice(0, 3));
    if (!s.parts.length) { text(g, 'FACTORY SPEC · NO MODS', x0 + 16, y, 12, '#9fb6cc', 'left', '800'); y += 20; }
    rows.forEach(([lab, val], i) => { const k2 = ease(t * 2.5 - 0.6 - i * 0.12); if (k2 <= 0) return; g.globalAlpha = k2; text(g, lab, x0 + 16, y, 10, i < s.parts.slice(0, 4).length ? '#ffb21a' : '#7dff9a', 'left', '800'); fit(g, val, x0 + 110, y, W - x0 - 140, 13, '#fff', 'left', '800'); g.globalAlpha = 1; y += 19; });
    if (s.others.length) { y += 4; fit(g, 'ALSO: ' + s.others.map((o: any) => `${o.def.name} (${o.n} rds, ${o.kills} kills)`).join(' · '), x0 + 16, y, W - x0 - 50, 11, '#9fb6cc', 'left', '700'); }
    g.restore();
    // the verdict stamps, one after the other
    const vi = Math.min(s.verdicts.length - 1, Math.floor(Math.max(0, t - 2.5) / 3)), vt = t - 2.5 - vi * 3;
    if (t > 2.5) {
      const [head, line] = s.verdicts[vi], k2 = ease(vt * 3);
      g.save(); g.translate(W * 0.27, H * 0.73); g.rotate(-0.08); g.scale(0.6 + 0.4 * k2, 0.6 + 0.4 * k2);
      g.fillStyle = '#ffd24a'; g.fillRect(-200, -34, 400, 68); g.strokeStyle = '#14080a'; g.lineWidth = 5; g.strokeRect(-200, -34, 400, 68);
      fit(g, head, 0, 2, 370, 38, '#e8202a', 'center'); g.restore();
      text(g, line, W * 0.27, H * 0.73 + 56, 15, '#fff', 'center', '800', 'rgba(0,0,0,0.6)');
    }
    ticker(g, `THE GEAR ROOM · ${def.name.toUpperCase()} · ${s.rounds} ROUNDS DOWNRANGE TONIGHT · ALL THIS AND MORE AT VEX'S · `);
  }
  // an ad for something Vex is selling this visit: its icon big, what it is and costs, a line, how many are left
  function storeAd(g: CanvasRenderingContext2D, p: HlProduct, t: number, dur: number) {
    const gr = g.createRadialGradient(W * 0.3, H / 2, 40, W / 2, H / 2, W * 0.75); gr.addColorStop(0, '#ff9a2e'); gr.addColorStop(1, '#1d1c18'); g.fillStyle = gr; g.fillRect(0, 0, W, H);
    burst(g, W * 0.27, H * 0.52, 250, 'rgba(255,255,255,0.13)', P.time * 0.4);
    // the product
    g.save(); g.translate(W * 0.27, H * 0.52 + Math.sin(t * 2.6) * 8); g.rotate(Math.sin(t * 1.3) * 0.07); const k = ease(t * 2.2); g.scale(k, k);
    const pc = p.pic;
    const iw = pc && pc.im && pc.im.complete !== false ? pc.im.naturalWidth || pc.im.width : 0, ih = iw ? pc.im.naturalHeight || pc.im.height : 0;
    if (iw) {
      const sc = Math.min(300 / iw, 300 / ih);
      g.shadowColor = 'rgba(0,0,0,0.5)'; g.shadowBlur = 24; g.drawImage(pc.im, -iw * sc / 2, -ih * sc / 2, iw * sc, ih * sc); g.shadowBlur = 0;
    } else { // (a gun part: no icon: its slot on a tag)
      g.fillStyle = '#15171a'; g.fillRect(-150, -70, 300, 140); g.strokeStyle = '#ffb21a'; g.lineWidth = 6; g.strokeRect(-150, -70, 300, 140);
      fit(g, p.slot || 'PART', 0, 0, 270, 40, '#ffb21a', 'center');
    }
    g.restore();
    // what it is
    const tx = W * 0.72, k2 = ease(t * 2 - 0.3);
    text(g, 'NOW AT VEX\'S', tx, 92, 18, '#ffd24a', 'center', '900', '#14080a');
    text(g, (p.brand || '').toUpperCase(), tx, 130, 15, 'rgba(255,255,255,0.85)', 'center', '800');
    g.save(); g.translate(tx, 178); g.scale(k2, k2); fit(g, p.name.toUpperCase(), 0, 0, 470, 40, '#fff', 'center', '900', '#14080a'); g.restore();
    fit(g, PITCH[p.kind] || 'You need this. Probably.', tx, 232, 470, 19, '#fff', 'center', '800', 'rgba(0,0,0,0.5)');
    // the price, and then how many are left (live)
    g.save(); g.translate(tx - 90, 330); g.rotate(-0.1); g.scale(ease(t * 2 - 0.7), ease(t * 2 - 0.7));
    burst(g, 0, 0, 92, '#ffd24a', P.time * 0.8); text(g, '¢' + G_U.fmt(p.price), 0, 2, 30, '#e8202a', 'center', '900'); g.restore();
    if (t > dur * 0.4) {
      const left = p.left(), k3 = ease((t - dur * 0.4) * 3);
      g.save(); g.translate(tx + 110, 330); g.rotate(left ? 0.06 : -0.18); g.scale(k3, k3);
      if (!left) { g.strokeStyle = '#e8202a'; g.lineWidth = 8; g.strokeRect(-130, -36, 260, 72); text(g, 'SOLD OUT', 0, 2, 40, '#e8202a', 'center'); }
      else { g.fillStyle = '#e8202a'; g.fillRect(-130, -30, 260, 60); text(g, left === 1 ? 'ONLY ONE LEFT!' : left >= 99 ? 'IN STOCK NOW' : `${left} ${p.unit || 'LEFT'}!`.toUpperCase(), 0, 2, 22, '#fff', 'center'); }
      g.restore();
    }
    text(g, 'Available at Vex\'s, the hangar\'s finest (and only) quartermaster. No refunds. No questions. No weapons pointed at the counter.', W / 2, H - 20, 11, 'rgba(255,255,255,0.75)', 'center', '700');
    text(g, 'ADVERTISEMENT', W - 16, 18, 10, 'rgba(255,255,255,0.6)', 'right', '700');
  }
  // a fake advert: its colours, its product drawn big and turning, its line, small print
  function advert(g: CanvasRenderingContext2D, a: HlAdvert, t: number, dur: number) {
    const gr = g.createRadialGradient(W / 2, H / 2, 40, W / 2, H / 2, W * 0.7); gr.addColorStop(0, a.col[0]); gr.addColorStop(1, a.col[1]); g.fillStyle = gr; g.fillRect(0, 0, W, H);
    burst(g, W * 0.3, H * 0.5, 260, 'rgba(255,255,255,0.12)', P.time * 0.5);
    g.save(); g.translate(W * 0.3, H * 0.52 + Math.sin(t * 3) * 10); g.rotate(Math.sin(t * 1.4) * 0.12); g.scale(ease(t * 2), ease(t * 2));
    product(g, a.art, a.col); g.restore();
    g.save(); g.translate(W * 0.68, H * 0.36); const k = ease(t * 2 - 0.3); g.scale(k, k); text(g, a.brand, 0, 0, 52, '#fff', 'center', '900', '#14080a'); g.restore();
    text(g, a.line, W * 0.68, H * 0.52, 20, '#fff', 'center', '800', 'rgba(0,0,0,0.5)');
    if (t > dur * 0.5) { const k2 = ease((t - dur * 0.5) * 3); g.save(); g.translate(W * 0.68, H * 0.68); g.scale(k2, k2); g.rotate(-0.08); g.fillStyle = '#ffe23a'; g.fillRect(-120, -26, 240, 52); text(g, 'BUY NOW!', 0, 0, 30, '#e8202a', 'center'); g.restore(); }
    text(g, a.sub, W / 2, H - 20, 11, 'rgba(255,255,255,0.75)', 'center', '700');
    text(g, 'ADVERTISEMENT', W - 16, 18, 10, 'rgba(255,255,255,0.6)', 'right', '700');
  }
  function product(g: CanvasRenderingContext2D, art: string, col: string[]) {
    g.lineWidth = 5; g.strokeStyle = '#14080a';
    const rr = (x: number, y: number, w: number, h: number, c: string) => { g.fillStyle = c; g.fillRect(x, y, w, h); g.strokeRect(x, y, w, h); };
    if (art === 'box') { rr(-70, -110, 140, 200, col[1]); rr(-60, -90, 120, 60, '#fff'); text(g, 'CRUNCH', 0, -60, 24, col[1], 'center'); for (let i = 0; i < 6; i++) { g.fillStyle = col[0]; g.beginPath(); g.arc(-30 + (i % 3) * 30, 20 + Math.floor(i / 3) * 30, 11, 0, 7); g.fill(); } }
    else if (art === 'can') { rr(-50, -110, 100, 210, '#101418'); g.fillStyle = col[0]; g.fillRect(-50, -40, 100, 40); text(g, 'BRUH!', 0, -20, 30, '#101418', 'center'); g.fillStyle = '#aab'; g.fillRect(-46, -116, 92, 10); }
    else if (art === 'house') { rr(-90, -20, 180, 110, '#f4e8d8'); g.fillStyle = col[1]; g.beginPath(); g.moveTo(-110, -20); g.lineTo(0, -110); g.lineTo(110, -20); g.closePath(); g.fill(); g.stroke(); rr(-20, 30, 40, 60, '#6a4a2a'); }
    else if (art === 'mower') { rr(-90, -20, 180, 60, col[0]); for (const x of [-60, 60]) { g.fillStyle = '#14080a'; g.beginPath(); g.arc(x, 50, 24, 0, 7); g.fill(); } g.beginPath(); g.moveTo(70, -20); g.lineTo(120, -120); g.stroke(); }
    else if (art === 'tube') { g.save(); g.rotate(-0.4); rr(-110, -30, 200, 60, '#fff'); g.fillStyle = col[0]; g.fillRect(-90, -30, 60, 60); rr(90, -16, 30, 32, '#aaa'); g.restore(); }
    else if (art === 'plate') { g.fillStyle = col[0]; g.beginPath(); g.moveTo(-80, -100); g.lineTo(80, -100); g.lineTo(90, 90); g.lineTo(0, 120); g.lineTo(-90, 90); g.closePath(); g.fill(); g.stroke(); text(g, 'III', 0, 0, 60, col[1], 'center'); }
    else if (art === 'kit') { rr(-90, -70, 180, 140, col[0]); g.fillStyle = '#fff'; g.fillRect(-14, -40, 28, 80); g.fillRect(-40, -14, 80, 28); }
    else if (art === 'gum') { for (let i = 0; i < 5; i++) rr(-100 + i * 40, -60 + (i % 2) * 20, 36, 110, i % 2 ? col[0] : '#fff'); }
    else { g.fillStyle = '#1d1c18'; g.beginPath(); g.arc(0, -20, 80, 0, 7); g.fill(); g.fillStyle = '#101010'; g.fillRect(-60, -40, 120, 30); for (const x of [-25, 25]) { g.fillStyle = '#ff9a2e'; g.beginPath(); g.arc(x, -25, 9, 0, 7); g.fill(); } }
  }

  // ================================================================ sound: the crowd, the stingers, the presenters
  function audio(on: boolean) {
    const A = ReplayEnv.Audio!, c = A.ctx;
    if (!on) { if (P.au) { try { P.au.bed!.stop(); } catch (e) { /* stopped */ } P.au.out.disconnect(); P.au.mix.disconnect(); P.au = null; } return; }
    if (!c || P.au) return;
    const out = c.createGain(); out.gain.value = 0; out.connect(A.master);
    const len = c.sampleRate * 2, buf = c.createBuffer(1, len, c.sampleRate), d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1; // (for the whoosh and the drum roll)
    // (everything plays into mix: what a recording takes, at full; out is mix at how near a screen you are)
    const mix = c.createGain(); mix.connect(out);
    P.au = { out, mix, bed: null, buf };
    bedOn();
  }
  // under it all, a stadium's murmur on a loop (a recording: js/audio.ts crowd_bed), once it's loaded
  function bedOn() {
    const A = ReplayEnv.Audio!, buf = A.samples.crowd_bed;
    if (!P.au || P.au.bed || !buf) return;
    const bed = A.ctx.createBufferSource(), g = A.ctx.createGain(); bed.buffer = buf; bed.loop = true; g.gain.value = 0.12;
    bed.connect(g); g.connect(P.au.mix); bed.start(0, Math.random() * buf.duration);
    P.au.bed = bed;
  }
  function audioLevel(v: number) { if (P.au) { bedOn(); P.au.out.gain.setTargetAtTime(v * 0.9, ReplayEnv.Audio!.ctx.currentTime, 0.25); } }
  // Where a sound goes: live, into the TVs' mix now; or, while a video's being made, into its offline context at the
  // export's clock (AT.t; AT.d: how far ahead, for the reactions that come a moment later)
  const AT: any = { ctx: null, dest: null, t: 0, d: 0 };
  const actx = () => AT.ctx || ReplayEnv.Audio!.ctx, anow = () => (AT.ctx ? AT.t : ReplayEnv.Audio!.ctx.currentTime) + AT.d, adest = () => AT.dest || P.au!.mix;
  function later(d: number, f: () => void) { if (AT.ctx || AT.rec) { AT.d += d; try { f(); } finally { AT.d -= d; } } else setTimeout(f, d * 1000); }
  // a recorded crowd sound (js/audio.ts samples), into the TVs' sound; rate glides to rateEnd over the clip if given.
  // False when it isn't loaded (the synthesised one stands in)
  // (kept quiet and short for now: everything at QUIET, a recording faded out over its second half-second, no more than
  // `len` seconds of it; a synthesised sound no longer than SHORT)
  const QUIET = 0.35, SHORT = 0.8;
  function rec(name: string, gain = 1, rate = 1, rateEnd: number | null = null, delay = 0, len = 1.2) {
    const A = ReplayEnv.Audio!, buf = A.samples[name];
    if (!buf || !P.au) return false;
    const c = actx(), t = anow() + delay, s = c.createBufferSource(), g = c.createGain(), end = Math.min(len, buf.duration);
    s.buffer = buf; s.playbackRate.setValueAtTime(rate * (0.97 + Math.random() * 0.06), t);
    if (rateEnd) s.playbackRate.linearRampToValueAtTime(rateEnd, t + end);
    g.gain.setValueAtTime(gain * QUIET, t); g.gain.setValueAtTime(gain * QUIET, t + Math.max(0.05, end - 0.5)); g.gain.linearRampToValueAtTime(0, t + end);
    s.connect(g); g.connect(adest()); s.start(t); s.stop(t + end + 0.05);
    return true;
  }
  function noiseBurst(t: number, dur: number, f: number, q: number, gain: number, type: BiquadFilterType = 'bandpass', fEnd?: number | null) {
    dur = Math.min(dur, SHORT); gain *= QUIET;
    const c = actx(), s = c.createBufferSource(); s.buffer = P.au!.buf;
    const fl = c.createBiquadFilter(); fl.type = type; fl.frequency.setValueAtTime(f, t); if (fEnd) fl.frequency.exponentialRampToValueAtTime(fEnd, t + dur); fl.Q.value = q;
    const gn = c.createGain(); gn.gain.setValueAtTime(0.0001, t); gn.gain.exponentialRampToValueAtTime(gain, t + Math.min(0.25, dur * 0.3)); gn.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    s.connect(fl); fl.connect(gn); gn.connect(adest()); s.start(t, Math.random()); s.stop(t + dur + 0.05);
  }
  function tone(t: number, dur: number, f: number, type: OscillatorType, gain: number, fEnd?: number | null, filt?: number) {
    dur = Math.min(dur, SHORT); gain *= QUIET;
    const c = actx(), o = c.createOscillator(), gn = c.createGain(); o.type = type; o.frequency.setValueAtTime(f, t); if (fEnd) o.frequency.exponentialRampToValueAtTime(fEnd, t + dur);
    gn.gain.setValueAtTime(0.0001, t); gn.gain.exponentialRampToValueAtTime(gain, t + 0.02); gn.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    let n = o; if (filt) { const fl = c.createBiquadFilter(); fl.type = 'bandpass'; fl.frequency.value = filt; fl.Q.value = 1.5; o.connect(fl); n = fl; }
    n.connect(gn); gn.connect(adest()); o.start(t); o.stop(t + dur + 0.05);
  }
  const SFX: any = {
    // the crowd: recordings when they're loaded (a big moment gets the stadium going up on top)
    cheer(k = 1) {
      if (rec('crowd_cheer', 0.7 * k, 1, null, 0, 0.9 + 0.3 * k)) return;
      SFX.cheerSynth(k);
    },
    aww() { if (!rec('crowd_ooh', 0.85, 0.9, 0.68)) SFX.awwSynth(); }, // ("ohhh", sliding down: the sad one)
    awww() { if (rec('crowd_awww', 0.8, 1, null, 0, 2)) rec('crowd_awww', 0.55, 1.07, null, 0.07, 2); }, // (two of it, a touch apart: a crowd)
    wow() { rec('crowd_wow', 0.9, 1.0, 1.07, 0, 1.9); }, // ("OOOH!", rising: the impressed one, for the big moments)
    laugh(long = false) { if (!rec(long ? 'crowd_laugh_long' : 'crowd_laugh', 0.8, 1, null, 0, long ? 1.8 : 1.2)) SFX.laughSynth(); },
    cheerSynth(k = 1) { const t = anow(); noiseBurst(t, 3.2, 1400, 0.5, 0.35 * k); noiseBurst(t + 0.1, 2.6, 2600, 0.8, 0.12 * k); for (let i = 0; i < 6; i++) tone(t + Math.random() * 0.4, 0.9, 500 + Math.random() * 300, 'triangle', 0.025 * k, 900 + Math.random() * 400); },
    awwSynth() { const t = anow(); for (let i = 0; i < 9; i++) { const f = 170 + Math.random() * 120; tone(t + Math.random() * 0.15, 1.5, f, 'sawtooth', 0.03, f * 0.72, 800); } },
    laughSynth() { const t = anow(); for (let v = 0; v < 5; v++) { const f = 200 + Math.random() * 140, o = Math.random() * 0.3; for (let i = 0; i < 7; i++) { tone(t + o + i * 0.17, 0.11, f * (1 - i * 0.02), 'sawtooth', 0.03, null, 1000); noiseBurst(t + o + i * 0.17, 0.09, 1300, 2, 0.04); } } },
    horn() { const t = anow(); for (const f of [440, 554, 659]) tone(t, 0.75, f, 'sawtooth', 0.05, f * 0.97, 1600); },
    ding() { const t = anow(); tone(t, 0.5, 1568, 'sine', 0.12); tone(t + 0.14, 0.7, 2093, 'sine', 0.12); },
    boing() { const t = anow(); tone(t, 0.6, 180, 'sine', 0.15, 620); },
    whoosh() { noiseBurst(anow(), 0.45, 400, 1.2, 0.18, 'bandpass', 3500); },
    roll() { const t = anow(); for (let i = 0; i < 12; i++) noiseBurst(t + i * 0.04, 0.05, 2200, 1, 0.03 + i * 0.006); noiseBurst(t + 0.5, 0.4, 6000, 0.5, 0.12, 'highpass'); },
    trombone() { const t = anow(); [392, 370, 349, 330].forEach((f, i) => tone(t + i * 0.42, i === 3 ? 1.2 : 0.4, f, 'sawtooth', 0.06, i === 3 ? f * 0.94 : null, 900)); },
    jingle() { const t = anow(); [523, 659, 784, 1047, 784, 1047].forEach((f, i) => tone(t + i * 0.13, 0.22, f, 'square', 0.035)); },
    beep() { tone(anow(), 0.7, 988, 'sine', 0.06); }, // (the flatline's)
    bang() { const t = anow(); noiseBurst(t, 0.8, 160, 0.7, 0.7, 'lowpass', 60); tone(t, 0.6, 70, 'sine', 0.2, 35); }, // (a grenade, through the TV)
    pop() { const t = anow(); noiseBurst(t, 0.5, 5200, 0.6, 0.4, 'highpass'); tone(t + 0.05, 0.8, 3400, 'sine', 0.05); }, // (a flashbang, and the ringing after)
    chatter(up = true) { const t = anow(); let f0 = up ? 300 : 210; for (let i = 0; i < 8; i++) { const d = 0.08 + Math.random() * 0.06; f0 *= up ? 1.03 : 0.98; tone(t + i * 0.13, d, f0 * (0.9 + Math.random() * 0.25), 'sawtooth', 0.04, null, [700, 1100, 1500, 900][i % 4]); } },
  };
  // (an export hears it all, wherever you are)
  function sfx(name: string, ...a: any[]) { if (AT.rec) { AT.rec.push([AT.t + AT.d, 's', name, a]); return; } if (!P.au || (P.vol < 0.05 && !AT.ctx)) return; try { SFX[name](...a); } catch (e) { /* the context was suspended */ } }
  function sfxFor(s: Seg, at: string) {
    if (s.kind === 'ad' && at === 'start') sfx('jingle');
    if (s.kind === 'sponsor' && at === 'start') { sfx('whoosh'); if (s.tone === 'sad') sfx('trombone'); else if (s.tone === 'love') sfx('jingle'); else sfx('ding'); }
    if (s.kind === 'open' && at === 'start') { sfx('horn'); sfx('cheer', 1.2); }
    if (s.kind === 'table' && at === 'start') { sfx('roll'); later(1.1, () => sfx('cheer', 1.3)); }
    if (s.kind === 'gear' && at === 'start') { sfx('whoosh'); later(0.7, () => sfx('chatter', true)); later(2.6, () => sfx('horn')); }
    if (s.kind === 'xray' && at === 'start') { sfx('whoosh'); later(0.6, () => sfx('ding')); later(0.9, () => sfx('chatter', true)); }
    if (s.kind === 'card' && at === 'start') sfx('whoosh');
    if (s.kind === 'armour' && at === 'start') { // (each layer a knock as it gets there, the end of it the crowd)
      const pl = acPlan(s.ar);
      sfx('whoosh'); later(AC_INTRO, () => sfx('whoosh'));
      for (const r of pl.rows) if (!r.un && r.key) later(r.t0, () => sfx('ding'));
      later(pl.end, () => { sfx(pl.held ? 'wow' : 'cheer', 1.1); sfx('chatter', true); });
    }
    if (s.kind !== 'clip') return;
    const c = s.clip;
    if (at === 'start') { sfx('whoosh'); if (c.fl.br && s.cam === 'wide') sfx('roll'); }
    if (at === 'moment' && c.kind === 'seq') {
      const n = s.kn || 1, q = c.kills[n - 1];
      sfx('cheer', Math.min(1.6, 0.8 + n * 0.25)); if (n >= 2) { sfx('horn'); sfx('chatter', true); } if (q && q.fl.hs) sfx('ding'); if (n >= 3) sfx('wow');
      return;
    }
    if (at === 'moment' && c.kind === 'flash') { sfx('pop'); later(0.4, () => { sfx('wow'); sfx('chatter', true); }); return; }
    if (at === 'moment' && c.boom && !c.fl.why) { sfx('bang'); later(0.3, () => { sfx('cheer', 1.3); sfx('wow'); sfx('chatter', true); if (c.fl.multi! > 1) sfx('horn'); }); return; }
    if (at === 'moment' && c.kind === 'arrest' && c.hands) { sfx('wow'); sfx('chatter', true); return; }
    if (at === 'moment' && c.kind === 'arrest') { sfx('awww'); sfx('chatter', true); return; }
    if (at === 'moment' && c.fl.bo && !c.fl.why) { sfx('beep'); sfx('cheer', 0.7); return; }
    if (at === 'moment') {
      if (c.kind === 'down') { sfx('aww'); sfx('chatter', false); return; }
      if (c.kind === 'saved') { sfx('ding'); sfx('wow'); sfx('cheer', 0.9); sfx('chatter', true); return; }
      if (c.fl.why) { sfx('aww'); sfx('trombone'); sfx('chatter', false); return; }
      sfx('cheer', s.slow || c.fl.spray || c.fl.br ? 1.3 : 1); sfx('chatter', true);
      if (c.fl.hs) sfx('ding'); if (c.fl.hs || c.fl.long || c.fl.ap || c.fl.wb || c.fl.ric) sfx('wow'); if (c.fl.br) sfx('horn'); if (c.fl.spray) sfx('roll');
      if (c.fl.sur || c.fl.ws) later(0.5, () => sfx('laugh', !!c.fl.ws)); if (c.fl.ws) sfx('boing');
    }
  }

  // (step and draw: the broadcast moved on and drawn by hand, for checking a replay without standing at a TV)
  return { TVS, tourMoves: GT_MOVES, tourPath: gearPath, tick, shot, roundPath, glass, crack, door, laser, hitBy, kill, suspectDown, saved, incap, arrest, nade, stick, boom, fragPaths, flash, take, drop, mount, unmount, update, step, draw, warm, gearFor, reset, exportPack, renderPack, cancelRender, exportHere, muxHere, toJSON, fromJSON, R, P };
})();

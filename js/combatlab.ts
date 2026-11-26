'use strict';
import { Smoke } from './smoke.js';
import { ENEMIES, WEAPONS } from './data.js';
import { Doctrine } from './doctrine.js';
import { Level } from './level.js';
import { BarkSv } from './barksv.js';
// The combat lab (docs/combat-lab.md): scenarios that set the AI against itself or against you in one room (a liner's promenade court to
// start with), and a recording of everything each of them did, to retrace a fight afterwards and to judge how well they fought.
// Run on the server (js/server.ts calls it: handle, tick, and the hooks in fire and applyHit); asked for by a debug start's ?lab
// (js/labui.ts), or stepped in node by tools/combat_lab.mjs, many fights at once, with no browser.
//   handle(sv, m, from)  'lab' {sc, o}: set the scenario up in the level that's loaded (everyone aboard cleared, the sides put in);
//                        'labDump': the recording so far sent back ('labRec'); 'labStop'
//   tick(sv, dt)         each step: a frame of everyone every SAMPLE s, what changed as events, and whether it's over
//   shot / npcHit / hit / playerHit: the hooks (a round fired, settled between two sides, someone hit, an officer hit)
// A side is who's on it (types, how many), whose they are (wear: pirate, civil, navy: what they wear and what they're called), where
// they start (a stretch of the room's long axis, 0 one end, 1 the other), and what they're to do: hold (posted where they are), push
// (on to the other side's end, a raid's walk: on whatever they hear), or patrol (idle, ambling). Sides fight each other by side, not by
// whose they are (js/server.ts foesOf: side); you're on one side or none (pv: -1, and nobody's after you: watch, or walk among them).
export const CombatLab = (() => {
  type Role = 'hold' | 'push' | 'patrol' | 'breach'; // (breach: from outside the room, by a door of it, as a team sent in (js/server.ts dispatchGroup): their stack, and what they throw in first)
  interface SideSpec { name: string; wear: string; types: string[]; n: number; at: [number, number]; role: Role; alert?: boolean; slung?: boolean; skill?: number } // (skill: their doctrine's tier, 0-3: js/doctrine.ts; -1 none)
  interface Scenario { desc: string; sides: SideSpec[]; pv?: number; civ?: boolean; T?: number }
  const PIR = (n: number, role: Role, at: [number, number], o: Partial<SideSpec> = {}): SideSpec => Object.assign({ name: 'Pirates', wear: 'pirate', types: ['grunt', 'suspect', 'rusher'], n, at, role }, o);
  const SEC = (n: number, role: Role, at: [number, number], o: Partial<SideSpec> = {}): SideSpec => Object.assign({ name: 'Security', wear: 'civil', types: ['grunt'], n, at, role }, o);
  const SCENARIOS: Record<string, Scenario> = {
    entry: { desc: 'A pirate fireteam stacks on a door of the court and goes in; four of her security hold the far half. ?util=none|smoke|flash forces what they throw in first', sides: [PIR(4, 'breach', [0, 0.1], { skill: 2 }), SEC(4, 'hold', [0.5, 0.9])] },
    skirmish: { desc: 'Four pirates push in from one end; four of her security hold the other', sides: [PIR(4, 'push', [0.02, 0.22]), SEC(4, 'hold', [0.72, 0.95])] },
    meet: { desc: 'Two fireteams of pirates and security each push for the other end and meet in the middle', sides: [PIR(4, 'push', [0.02, 0.2]), SEC(4, 'push', [0.8, 0.98])] },
    duel: { desc: 'One gunman against one gunman, about 15 m apart, each walking on the other', sides: [PIR(1, 'push', [0.3, 0.34], { types: ['grunt'] }), SEC(1, 'push', [0.66, 0.7])] },
    far: { desc: 'Four and four holding the two ends of the court, 35 m and more apart: do they find each other at all', sides: [PIR(4, 'hold', [0.02, 0.15], { types: ['grunt'] }), SEC(4, 'hold', [0.85, 0.98])] },
    standoff: { desc: 'Three and three, both alert and holding, cases between them: who uses the cover', sides: [PIR(3, 'hold', [0.15, 0.3], { types: ['grunt'], alert: true }), SEC(3, 'hold', [0.7, 0.85], { alert: true })] },
    swarm: { desc: 'Eight pirates push on four of her security', sides: [PIR(8, 'push', [0.02, 0.3]), SEC(4, 'hold', [0.75, 0.95])] },
    shotguns: { desc: 'Four pirate shotgunners rush four security gunmen', sides: [PIR(4, 'push', [0.02, 0.2], { types: ['rusher'] }), SEC(4, 'hold', [0.75, 0.95])] },
    crowd: { desc: 'Pirates push on security with her passengers in the court between them', sides: [PIR(4, 'push', [0.02, 0.2]), SEC(4, 'hold', [0.78, 0.95])], civ: true },
    // against you (pv: the side you're on; -1 none)
    squad: { desc: 'You against a pirate fireteam on patrol at the far end: their contact drill', sides: [PIR(4, 'patrol', [0.7, 0.95])], pv: 1 },
    hold: { desc: 'You against four of her security holding the far end (on nobody\'s side but their own)', sides: [SEC(4, 'hold', [0.72, 0.95], { name: 'Guards' })], pv: 1 },
    rush: { desc: 'Four pirates push on you from the far end', sides: [PIR(4, 'push', [0.75, 0.98])], pv: 1 },
    elite: { desc: 'Four elite pirates (action heroes) push on four security operators (tier 1)', sides: [PIR(4, 'push', [0.02, 0.2], { skill: 3 }), SEC(4, 'hold', [0.75, 0.95], { skill: 3, name: 'Operators' })] },
    mismatch: { desc: 'Four elite pirates push on four guards', sides: [PIR(4, 'push', [0.02, 0.2], { skill: 3 }), SEC(4, 'hold', [0.75, 0.95], { skill: 0, name: 'Guards' })] },
    heroes: { desc: 'You against four elite pirates pushing from the far end', sides: [PIR(4, 'push', [0.75, 0.98], { skill: 3 })], pv: 1 },
    operators: { desc: 'You against four security operators holding the far end', sides: [SEC(4, 'hold', [0.72, 0.95], { skill: 3, name: 'Operators' })], pv: 1 },
    lone: { desc: 'You against one alert gunman holding the far end', sides: [PIR(1, 'hold', [0.8, 0.9], { types: ['grunt'], alert: true })], pv: 1 },
    assist: { desc: 'You with her security against a pirate push', sides: [PIR(4, 'push', [0.02, 0.2]), SEC(3, 'hold', [0.72, 0.9])], pv: 1 },
  };
  const SAMPLE = 0.1, AFTER = 3, KEEP_RUNS = 50;
  // a frame's flags (each person's, a bit each)
  const F = { alert: 1, see: 2, cover: 4, crouch: 8, peek: 16, aim: 32, reload: 64, down: 128, broken: 256, drawn: 512, supp: 1024, surprised: 2048, lean: 4096, shock: 8192, flash: 16384, moving: 32768, pinned: 65536 };
  const r2 = (v: number) => Math.round(v * 100) / 100;
  // a frame's columns: [t, [a row a person, in COLS], [a row an officer, in PCOLS]]
  const COLS = ['id', 'x', 'z', 'y', 'yaw', 'hp', 'flags', 'state', 'tgt', 'cover', 'morale', 'sup', 'mag', 'role', 'order', 'team', 'tgtD', 'heat'];
  const PCOLS = ['id', 'x', 'z', 'y', 'yaw', 'hp', 'flags'], PF = { crouch: 1, prone: 2, down: 4, dead: 8, lean: 16, seated: 32 };

  interface Ent { side: number; type: string; wear: string; name: string; doc: string; wpn: string; range: number; hp0: number; role: Role; x0: number; z0: number }
  interface Stat { shots: number; rounds: number; hitsN: number; dmg: number; kills: number; downs: number; sawAt: number | null; firstShot: number | null; alertAt: number | null; engAt: number | null; coverT: number; crouchT: number; moveD: number; aliveT: number; endAt: number | null; by: string | null; hitBy: number; dmgTaken: number; lastX: number; lastZ: number; fate: string; mvShots: number; pinT: number; near0: number | null; near: number; sk?: Record<string, number> }
  interface Run {
    i: number; sc: string; t: number; tNext: number; over: number | null; why: string | null; winner: number | null;
    ents: Record<string, Ent>; lastBy: Record<string, string | null>; out: Set<string>; frames: any[]; events: any[]; st: Record<string, Stat>; prev: Map<string, any>; shots: { t: number; e: number; tg: string; f: number[] }[];
    pv: number; sides: SideSpec[]; mapRef: any;
  }
  let entryDoor: { x: number; z: number } | null = null; // (the door a breaching side's to stack on: outside)
  let run: Run | null = null, runs: Run[] = [], spec: { sc: string; o: any; s: Scenario } | null = null, nRun = 0, loop = false;

  // the court: the largest of the ship's halls' rooms on her lower deck (a liner's promenade), else the largest room there is
  function court(map: LvMap) {
    const sp: any = map.sp; let best = -1, ba = 0;
    map.rooms.forEach((rm, i) => { const a = rm.w * rm.h, hall = sp && sp.roles && (sp.roles[i] === 'mall' || sp.roles[i] === sp.hall); if ((rm.fl || 0) === 0 && !rm.out && (hall ? a * 4 : a) > ba) { ba = hall ? a * 4 : a; best = i; } });
    return best;
  }
  // the room's free spots in a stretch of its long axis (fractions), at least `gap` cells apart
  function spots(map: LvMap, ri: number, at: [number, number], n: number, used: Set<string>) {
    const rm = map.rooms[ri], TS = Level.TS, lx = rm.w >= rm.h, fy = Level.floorMap(map, rm.fl || 0).fy || 0;
    const inRange = (x: number, z: number) => { const f = lx ? (x + 0.5 - rm.x) / rm.w : (z + 0.5 - rm.z) / rm.h; return f >= at[0] && f <= at[1]; };
    let c: number[][] = (map.enemySpots || []).filter(([x, z, f]: number[]) => (f || 0) === (rm.fl || 0) && x >= rm.x && x < rm.x + rm.w && z >= rm.z && z < rm.z + rm.h && inRange(x, z));
    if (c.length < n) for (let z = rm.z; z < rm.z + rm.h; z++) for (let x = rm.x; x < rm.x + rm.w; x++) if (map.t[z * map.W + x] === 0 && inRange(x, z) && !c.some((q) => q[0] === x && q[1] === z)) c.push([x, z, rm.fl || 0]);
    c = c.sort(() => Math.random() - 0.5);
    const out: { x: number; y: number; z: number }[] = [];
    for (const gap of [3, 2, 1, 0]) {
      for (const s of c) {
        if (out.length >= n) break;
        const k = s[0] + ',' + s[1]; if (used.has(k)) continue;
        if ([...used].some((u) => { const [ux, uz] = u.split(',').map(Number); return Math.abs(ux - s[0]) + Math.abs(uz - s[1]) < gap; })) continue;
        used.add(k); out.push({ x: (s[0] + 0.5) * TS, y: fy, z: (s[1] + 0.5) * TS });
      }
      if (out.length >= n) break;
    }
    return out;
  }
  // a team's start outside the room (role breach): the door of the room nearest its end `at` (shut: they come at it unseen, as an entry
  // does), and n free cells out past it, 3-10 cells from its outside, apart from each other, none in sight of the room's middle
  function outside(sv: any, map: LvMap, ri: number, at: [number, number], n: number, used: Set<string>) {
    const rm = map.rooms[ri], TS = Level.TS, W = map.W, fy = Level.floorMap(map, rm.fl || 0).fy || 0, end = centre(map, ri, at);
    const inR = (x: number, z: number) => x >= rm.x && x < rm.x + rm.w && z >= rm.z && z < rm.z + rm.h;
    let best: { ox: number; oz: number; d: number; id: number } | null = null;
    for (const d of map.doors) {
      if ((d.fl || 0) !== (rm.fl || 0) || d.kind === 'vault') continue;
      const tx = Math.floor(d.x / TS), tz = Math.floor(d.z / TS), nx = d.axis === 'x' ? 1 : 0, nz = 1 - nx;
      const a = inR(tx + nx, tz + nz), b = inR(tx - nx, tz - nz); if (a === b) continue;
      const ox = a ? tx - nx : tx + nx, oz = a ? tz - nz : tz + nz, dd = Math.hypot(d.x - end.x, d.z - end.z);
      if (map.t[oz * W + ox] !== 0) continue;
      if (!best || dd < best.d) best = { ox, oz, d: dd, id: d.id };
    }
    if (!best) return spots(map, ri, at, n, used);
    sv.setDoor(best.id, false); { const dr = map.doors.find((d) => d.id === best!.id); if (dr) entryDoor = { x: dr.x, z: dr.z };
      const pd = dr && sv.leafOf(dr); if (pd) sv.setDoor(pd.id, false); } // (a double door: both leaves shut)
    const mid = centre(map, ri, [0.5, 0.5]);
    const dist = new Map<number, number>(), Q = [best.oz * W + best.ox]; dist.set(Q[0], 0);
    for (let h = 0; h < Q.length; h++) { const i = Q[h], x = i % W, z = (i / W) | 0, di = dist.get(i)!; if (di >= 10) continue; for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const X = x + dx, Z = z + dz, j = Z * W + X; if (X < 0 || Z < 0 || X >= W || Z >= map.H || dist.has(j) || map.t[j] !== 0 || inR(X, Z)) continue; dist.set(j, di + 1); Q.push(j); } }
    const c = [...dist].filter(([i, d]) => d >= 3 && !Level.los(map, (i % W + 0.5) * TS, fy + 1.5, (((i / W) | 0) + 0.5) * TS, mid.x, fy + 1.5, mid.z)).map(([i]) => i).sort(() => Math.random() - 0.5), out: { x: number; y: number; z: number }[] = [];
    for (const gap of [2, 1, 0]) { for (const i of c) { if (out.length >= n) break; const x = i % W, z = (i / W) | 0, k = x + ',' + z; if (used.has(k) || [...used].some((u) => { const [ux, uz] = u.split(',').map(Number); return Math.abs(ux - x) + Math.abs(uz - z) < gap; })) continue; used.add(k); out.push({ x: (x + 0.5) * TS, y: fy, z: (z + 0.5) * TS }); } if (out.length >= n) break; }
    return out;
  }
  function centre(map: LvMap, ri: number, at: [number, number]) {
    const rm = map.rooms[ri], TS = Level.TS, f = (at[0] + at[1]) / 2, lx = rm.w >= rm.h;
    return { x: (lx ? rm.x + rm.w * f : rm.x + rm.w / 2) * TS, z: (lx ? rm.z + rm.h / 2 : rm.z + rm.h * f) * TS, y: Level.floorMap(map, rm.fl || 0).fy || 0 };
  }
  // the scenario, with what the URL changed (o: a, b how many on each side; ta, tb their types; ra, rb their roles; alert; civ; T; pv)
  function scenarioOf(sc: string, o: any): Scenario {
    const base = SCENARIOS[sc] || SCENARIOS.skirmish, s: Scenario = JSON.parse(JSON.stringify(base));
    const keys = ['a', 'b', 'c'];
    s.sides.forEach((sd, i) => {
      const k = keys[i];
      if (o[k] != null && +o[k] >= 0) sd.n = Math.min(16, +o[k] | 0);
      if (o['t' + k]) { const ts = String(o['t' + k]).split(',').filter((t) => (ENEMIES as any)[t] && !(ENEMIES as any)[t].civ); if (ts.length) sd.types = ts; }
      if (o['r' + k] && ['hold', 'push', 'patrol', 'breach'].includes(o['r' + k])) sd.role = o['r' + k];
      if (o['w' + k] && ['pirate', 'civil', 'navy'].includes(o['w' + k])) sd.wear = o['w' + k];
      if (o['k' + k] != null && o['k' + k] !== '') sd.skill = Math.max(-1, Math.min(3, +o['k' + k] | 0));
      else if (o.k != null && o.k !== '') sd.skill = Math.max(-1, Math.min(3, +o.k | 0));
      if (o.alert) sd.alert = true;
    });
    if (o.pv != null && o.pv !== '') s.pv = Math.max(-1, Math.min(s.sides.length, +o.pv | 0));
    if (o.civ != null) s.civ = !!+o.civ;
    if (o.T > 0) s.T = +o.T;
    return s;
  }

  function setup(sv: any, sc: string, o: any) {
    const map: LvMap = sv.map; if (!map || sv.phase !== 'level') return null;
    const s = scenarioOf(sc, o || {}), ri = court(map); if (ri < 0) return null;
    spec = { sc: SCENARIOS[sc] ? sc : 'skirmish', o: o || {}, s }; loop = !!(o && o.loop);
    // everyone aboard cleared (her passengers kept for a crowd), the dead too, nobody's orders or contacts left over
    for (const [id, e] of [...sv.enemies]) if (!(s.civ && e.def.civ)) sv.enemies.delete(id);
    sv.bodies.clear(); sv.contacts.clear(); sv.summons = 0; sv.teamT = 0;
    const used = new Set<string>(), pv = s.pv == null ? -1 : s.pv, cs = s.sides.map((sd) => centre(map, ri, sd.at));
    const R: Run = { i: nRun++, sc: spec.sc, t: 0, tNext: 0, over: null, why: null, winner: null, ents: {}, lastBy: {}, out: new Set(), frames: [], events: [], st: {}, prev: new Map(), shots: [], pv, sides: s.sides, mapRef: map };
    s.sides.forEach((sd, si) => {
      const ps = sd.role === 'breach' ? outside(sv, map, ri, sd.at, sd.n, used) : spots(map, ri, sd.at, sd.n, used), foe = cs.find((_, j) => j !== si) || cs[si];
      // (the other end, for a push: the other side's middle; with one side, the far end of the room from where they start)
      const to = s.sides.length > 1 ? foe : centre(map, ri, [1 - sd.at[1], 1 - sd.at[0]]);
      ps.forEach((p, k) => {
        const type = sd.types[k % sd.types.length], e = sv.addEnemy(type, p.x, p.z, p.y, sd.wear);
        e.wear = sd.wear; e.side = si;
        { const df = Doctrine.facOf(sd.wear), sk = sd.skill == null ? 1 : sd.skill; if (df && sk >= 0) Doctrine.apply(e, df, sk); else e.doc = null; } // (their way of fighting, at the side's skill: tier 1 unless it says) e.title = sv.titleOf(e); e.drawn = !sd.slung; e.yaw = Math.atan2(-(to.x - e.x), -(to.z - e.z));
        e.ally = si === pv; // (on your side: you're no target of theirs, and they're not a hostile left)
        e.home = { x: e.x, y: e.y || 0, z: e.z };
        if (sd.role === 'hold') { e.post = { x: e.x, y: e.y || 0, z: e.z, yaw: e.yaw }; }
        else if (sd.role === 'push') { const px = to.x + (Math.random() - 0.5) * 3, pz = to.z + (Math.random() - 0.5) * 3; e.raid = true; e.bold = true; e.post = { x: px, y: to.y, z: pz, yaw: e.yaw, flow: sv.flowTo(px, to.y, pz) }; e.home = { x: px, y: to.y, z: pz }; }
        if (sd.alert) sv.alertEnemy(e, false);
        R.ents[e.id] = { side: si, type, wear: sd.wear, name: e.title || e.def.name, doc: e.doc ? e.doc.name + ' ' + e.doc.tier : '', wpn: e.def.wpn, range: e.def.range, hp0: e.hp, role: sd.role, x0: r2(e.x), z0: r2(e.z) };
      });
    });
    // a side breaching: one team, its highest-ranked leading, sent into the room on the other side's middle (js/server.ts dispatchGroup:
    // a stack on a door of it, and what they throw in first: stackUtil, forced by ?util=none|smoke|flash)
    sv.utilForce = ['none', 'smoke', 'flash'].includes(o && o.util) ? o.util : null; sv.clock = sv.clock || 0; Smoke.clear(); sv.utilQ = []; // (the last fight's smoke gone with it)
    s.sides.forEach((sd, si) => {
      if (sd.role !== 'breach') return;
      const who = [...sv.enemies.values()].filter((e: any) => e.side === si && R.ents[e.id]); if (!who.length) return;
      const l = who.slice().sort((a: any, b: any) => (b.rank || 0) - (a.rank || 0))[0];
      for (const e of who) { e.team = l.id; e.post = null; }
      // (sent into the room by its door: a spot a few metres in past it, toward the room's middle, so it's that door they stack on (a
      // room's ways in are the doors near where they're sent: js/server.ts dispatchGroup), and from there the fight)
      const mid = centre(map, ri, [0.5, 0.5]), dd = entryDoor ? Math.hypot(mid.x - entryDoor.x, mid.z - entryDoor.z) || 1 : 1;
      const foe = entryDoor ? { x: entryDoor.x + (mid.x - entryDoor.x) / dd * 4, y: mid.y, z: entryDoor.z + (mid.z - entryDoor.z) / dd * 4 } : cs.find((_, j) => j !== si) || cs[si];
      sv.dispatchGroup(foe, who, l.id, (m: string) => sv.logCall(l, m), entryDoor);
    });
    // where you stand: your side's end of the room (or, with a side of your own and none of theirs, the near end), facing down it
    const pAt = pv >= 0 ? (pv < s.sides.length ? spots(map, ri, s.sides[pv].at, 1, used)[0] : spots(map, ri, [0.03, 0.12], 1, used)[0]) : null;
    const far = centre(map, ri, [0.5, 0.5]);
    const pl = pAt ? { x: r2(pAt.x), y: pAt.y, z: r2(pAt.z), yaw: r2(Math.atan2(-(far.x - pAt.x), -(far.z - pAt.z))) } : null;
    run = R; runs.push(R); if (runs.length > KEEP_RUNS) runs.shift();
    ev(R, 'start', { sc: R.sc, sides: s.sides.map((sd) => ({ name: sd.name, wear: sd.wear, n: sd.n, role: sd.role })), pv });
    return { sc: R.sc, desc: s.desc, i: R.i, pv, pl, sides: s.sides.map((sd, i) => ({ name: sd.name, wear: sd.wear, n: Object.values(R.ents).filter((q) => q.side === i).length, role: sd.role, skill: sd.skill == null ? 1 : sd.skill })), T: s.T || 120, room: roomOf(map, ri) };
  }
  // the room, for the replay's floor plan: its cells (walls 1), the furniture's boxes in it, its glass
  function roomOf(map: LvMap, ri: number) {
    const rm = map.rooms[ri], TS = Level.TS, M = 3, x0 = Math.max(0, rm.x - M), z0 = Math.max(0, rm.z - M), x1 = Math.min(map.W, rm.x + rm.w + M), z1 = Math.min(map.H, rm.z + rm.h + M);
    const cells: string[] = [];
    for (let z = z0; z < z1; z++) { let row = ''; for (let x = x0; x < x1; x++) { const v = map.t[z * map.W + x]; row += v === 1 ? '#' : v === 0 ? '.' : String(v % 10); } cells.push(row); }
    const boxes: number[][] = [];
    for (const p of map.propList || []) for (const b of p.boxes || []) if (b.cx >= x0 * TS && b.cx <= x1 * TS && b.cz >= z0 * TS && b.cz <= z1 * TS && b.y0 < 1.8) boxes.push([r2(b.cx), r2(b.cz), r2(b.hx), r2(b.hz), r2(b.y0), r2(b.h), /vitrine|case|glass/i.test(p.name) ? 1 : 0]);
    return { TS, x0, z0, x1, z1, cells, boxes, fy: Level.floorMap(map, rm.fl || 0).fy || 0, rm: [rm.x, rm.z, rm.w, rm.h], theme: map.theme && map.theme.name, seed: map.seed };
  }

  function ev(R: Run, k: string, d: any) { R.events.push([r2(R.t), k, d]); }
  function stat(R: Run, id: string | number): Stat {
    return R.st[id] || (R.st[id] = { shots: 0, rounds: 0, hitsN: 0, dmg: 0, kills: 0, downs: 0, sawAt: null, firstShot: null, alertAt: null, engAt: null, coverT: 0, crouchT: 0, moveD: 0, aliveT: 0, endAt: null, by: null, hitBy: 0, dmgTaken: 0, lastX: NaN, lastZ: NaN, fate: 'up', mvShots: 0, pinT: 0, near0: null, near: 1e9 });
  }
  const able = (e: any) => e && !e.down && e.hp > 0 && e.state !== 'surrender' && e.state !== 'cuffed' && e.state !== 'dead' && !(e.broken && e.fleeT > 0);

  // ---- the hooks (js/server.ts)
  // a round fired (fire: at tg, an officer's id or 'npc:<id>'; its chance, the share that'd land on a body; blind: at where they were)
  function shot(sv: any, e: any, tg: string, from: number[], to: number[], chance: number, blind: boolean, d: number, ks: number) {
    const R = run; if (!R || R.over != null || R.mapRef !== sv.map || !R.ents[e.id]) return;
    const s = stat(R, e.id); s.shots++; if (sv.clock - (e.movedAt ?? -9) < 0.15) s.mvShots++; s.rounds += e.def.pellets || 1; if (s.firstShot == null) s.firstShot = R.t;
    R.shots.push({ t: R.t, e: e.id, tg, f: from }); if (R.shots.length > 400) R.shots.shift();
    ev(R, 'fire', { e: e.id, tg, f: from.map(r2), to: to.map(r2), ch: r2(chance), d: r2(d), ks: r2(ks), bl: blind ? 1 : 0, mag: e.mag });
  }
  // one of doctrine's skills used (js/doctrine.ts sk: callout, preaim, displace, tacReload, bound, base, exploit, flank, flush): counted per side
  function skill(sv: any, e: any, k: string, d?: any) {
    BarkSv.skill(sv, e, k); // (what's said for it, in any level: js/barksv.ts)
    const R = run; if (!R || R.over != null || R.mapRef !== sv.map || !R.ents[e.id]) return;
    const s = stat(R, e.id); s.sk = s.sk || {}; s.sk[k] = (s.sk[k] || 0) + 1;
    ev(R, 'skill', Object.assign({ e: e.id, k }, d || {}));
  }
  // settled between two sides (fire's npc branch): how many pellets landed, whether the way to the chest was clear
  function npcHit(sv: any, e: any, o: any, n: number, clear: boolean) {
    const R = run; if (!R || R.over != null || R.mapRef !== sv.map) return;
    ev(R, 'roll', { e: e.id, o: o.id, n, clear: clear ? 1 : 0 });
    if (n && clear) stat(R, e.id).hitsN += n;
  }
  // someone hit (applyHit, before it's taken off them): by an officer (from), a round settled here (sh: its shooter), or their wounds (bo)
  // (after it's on their body: e.hp is what it's left them, dead its verdict; d, the points of a person it did. A round's hit is one
  // hit to whoever fired it, all its pellets in them together)
  function hit(sv: any, e: any, d: number, from: string | null, sh: number | null, bo: boolean, dead: boolean) {
    const R = run; if (!R || R.over != null || R.mapRef !== sv.map || !R.ents[e.id]) return;
    const by = sh != null ? String(sh) : from ? 'p:' + from : bo ? 'bleed' : null, dd = Math.max(0, d);
    const v = stat(R, e.id); v.dmgTaken += dd; if (!bo) v.hitBy++;
    if (by && by !== 'bleed') { const a = stat(R, by.startsWith('p:') ? by : +by); a.dmg += dd; a.hitsN++; }
    const kill = dead;
    if (by && by !== 'bleed') R.lastBy[e.id] = by;
    ev(R, bo ? 'bleed' : 'hit', { e: e.id, by, d: r2(dd), hp: r2(Math.max(0, e.hp)), k: kill ? 1 : 0 });
    if (kill) { v.fate = 'dead'; ev(R, 'dead', { e: e.id, by }); takedown(R, String(e.id)); }
  }
  // out of the fight (down, dead, given up, tied, run): once, the credit to whoever hit them last (kills: those, however it ended for them)
  function takedown(R: Run, id: string) {
    if (R.out.has(id)) return; R.out.add(id);
    const v = stat(R, id), by = R.lastBy[id] || null; v.endAt = R.t; v.by = by;
    if (by) stat(R, by.startsWith('p:') ? by : +by).kills++;
  }
  // an officer hit (js/labui.ts: their health before and after; from, where the round came from, to tell whose it was)
  function playerHit(sv: any, pid: string, d: number, hp: number, from: number[] | null, dead: boolean) {
    const R = run; if (!R || R.over != null) return;
    let best: any = null, bd = 1e9;
    for (let i = R.shots.length - 1; i >= 0; i--) { const q = R.shots[i]; if (R.t - q.t > 1.5) break; if (q.tg !== pid) continue; const dd = from ? Math.hypot(q.f[0] - from[0], q.f[2] - from[2]) : 0; if (dd < bd) { bd = dd; best = q; } }
    const by = best ? best.e : null, pk = 'p:' + pid, v = stat(R, pk); v.dmgTaken += d; v.hitBy++;
    if (by != null) { const a = stat(R, by); a.dmg += d; a.hitsN++; if (dead) a.kills++; }
    if (by != null) R.lastBy[pid] = String(by);
    ev(R, 'phit', { p: pid, by, d: r2(d), hp: r2(hp), k: dead ? 1 : 0 });
    if (dead) { v.endAt = R.t; v.by = by == null ? null : String(by); v.fate = 'down'; }
  }

  // ---- each step
  function tick(sv: any, dt: number) {
    const R = run; if (!R) return;
    if (sv.phase === 'shop' || sv.phase === 'lobby') { if (R.over == null) end(sv, R, 'level', null); run = null; return; } // (back to the hangar: it's gone)
    if (R.mapRef !== sv.map || sv.phase !== 'level') return; // (another level's step: the squad's ship's, a ship kept live; js/server.ts update)
    R.t += dt;
    const all = new Map<string, any>(); for (const e of sv.enemies.values()) if (R.ents[e.id]) all.set(String(e.id), e);
    // per person, this step: alive time, cover, crouch, ground covered
    for (const [id, e] of all) {
      const s = stat(R, id); if (e.hp <= 0) continue;
      if (!able(e)) continue;
      s.aliveT += dt; if (e.inCover) s.coverT += dt; if (e.crouch) s.crouchT += dt; if (e.pinned) s.pinT += dt;
      { let nd = 1e9; for (const [oid, o] of all) if (R.ents[oid].side !== R.ents[id].side && able(o)) nd = Math.min(nd, Math.hypot(o.x - e.x, o.z - e.z)); for (const p of sv.players.values()) if (R.pv >= 0 && R.pv !== R.ents[id].side && p.st && p.st.p && !p.st.se) nd = Math.min(nd, Math.hypot(p.st.p[0] - e.x, p.st.p[2] - e.z)); if (nd < 1e9) { if (s.near0 == null) s.near0 = nd; s.near = Math.min(s.near, nd); } } // (how near they got to anyone of the other side's: how far they closed)
      if (Number.isFinite(s.lastX)) s.moveD += Math.hypot(e.x - s.lastX, e.z - s.lastZ); s.lastX = e.x; s.lastZ = e.z;
    }
    if (R.t >= R.tNext) { R.tNext = R.t + SAMPLE; frame(sv, R, all); }
    if (R.over == null && Math.floor(R.t) !== Math.floor(R.t - dt)) { // (each second, how it stands, for the panel: js/labui.ts)
      const up = R.sides.map((_, i) => { let n = 0; for (const e of all.values()) if (R.ents[e.id].side === i && able(e)) n++; return n; });
      const sh = R.sides.map((_, i) => Object.entries(R.ents).reduce((a, [id, en]) => a + (en.side === i ? stat(R, id).shots : 0), 0));
      sv.net.broadcast({ t: 'labTk', i: R.i, at: r2(R.t), up, sh });
    }
    if (R.over == null) {
      const why = decided(sv, R, all); if (why) end(sv, R, why.why, why.winner);
    } else if (R.t - R.over > AFTER) {
      finish(sv, R);
      if (loop && spec) { const o = setup(sv, spec.sc, spec.o); if (o) sv.net.broadcast({ t: 'labOn', ...o }); }
    }
  }
  function frame(sv: any, R: Run, all: Map<string, any>) {
    const rows: any[] = [];
    for (const [id, e] of all) {
      const ct = e.team != null ? sv.contacts.get(e.team) : null, role = ct ? (ct.sup === e.id ? 'S' : ct.firedAt == null ? 'H' : 'M') : '';
      const fl = (e.alert ? F.alert : 0) | (e.canSee ? F.see : 0) | (e.inCover ? F.cover : 0) | (e.crouch ? F.crouch : 0) | (e.peek ? F.peek : 0) | (e.aiming ? F.aim : 0) | (e.reloadT > 0 ? F.reload : 0) | (e.down ? F.down : 0) | (e.broken ? F.broken : 0) | (e.drawn ? F.drawn : 0) | ((e.sup || 0) > 0.3 ? F.supp : 0) | (e.surprisedT > 0 ? F.surprised : 0) | (e.leanOut ? F.lean : 0) | ((e.shock || 0) > 0.3 ? F.shock : 0) | ((e.flashT || 0) > 0 ? F.flash : 0) | (sv.clock - (e.movedAt ?? -9) < 0.15 ? F.moving : 0) | (e.pinned ? F.pinned : 0);
      const cv = e.cover ? [r2(e.cover.x), r2(e.cover.z)] : 0;
      rows.push([+id, r2(e.x), r2(e.z), r2(e.y || 0), r2(e.yaw), r2(e.hp), fl, e.state, e.tgt || '', cv, r2(e.morale), r2(e.sup || 0), e.mag, role, e.order ? e.order.phase : '', e.team == null ? -1 : e.team, e.canSee ? r2(e.tgtD) : 0, r2(e.heat || 0)]);
      // what changed since the last frame, as events
      const p = R.prev.get(id) || {}, s = stat(R, id);
      if (e.alert && !p.alert) { s.alertAt = s.alertAt == null ? R.t : s.alertAt; ev(R, 'alert', { e: +id, tg: e.tgt || '' }); }
      if (e.alert && e.canSee && e.tgtD < e.def.range && s.engAt == null) s.engAt = R.t; // (in their weapon's range: they hold their fire past it)
      if (e.canSee && !p.see) { if (s.sawAt == null) s.sawAt = R.t; ev(R, 'see', { e: +id, tg: e.tgt || '', d: r2(e.tgtD) }); }
      if (!e.canSee && p.see) ev(R, 'lost', { e: +id, tg: p.tgt || '' });
      if ((e.tgt || '') !== (p.tgt || '') && e.tgt) ev(R, 'tgt', { e: +id, tg: e.tgt });
      const ck = cv ? cv.join(',') : ''; if (ck !== (p.cv || '')) ev(R, cv ? 'cover' : 'uncover', cv ? { e: +id, at: cv, lean: e.cover.lean || 0 } : { e: +id });
      if (e.state !== p.state && p.state) ev(R, 'state', { e: +id, s: e.state, was: p.state });
      if (e.reloadT > 0 && !p.rl) ev(R, 'reload', { e: +id });
      if (e.broken && !p.broken) ev(R, 'broken', { e: +id, m: r2(e.morale) });
      if (e.down && !p.down) { s.downs++; ev(R, 'down', { e: +id, by: R.lastBy[id] || null }); }
      const fate = e.hp <= 0 ? 'dead' : e.down ? 'down' : e.state === 'cuffed' ? 'cuffed' : e.state === 'surrender' ? 'surrendered' : e.broken && e.fleeT > 0 ? 'fled' : 'up';
      if (fate !== s.fate) { if (fate !== 'up') { if (s.fate === 'up') ev(R, 'out', { e: +id, fate, by: R.lastBy[id] || null }); takedown(R, id); } s.fate = fate; }
      if (role !== (p.role || '') && role) ev(R, 'contact', { e: +id, role, team: e.team });
      const op = e.order ? e.order.phase : ''; if (op !== (p.op || '')) ev(R, 'order', { e: +id, ph: op, role: e.order ? e.order.role : '' });
      R.prev.set(id, { alert: e.alert, see: e.canSee, tgt: e.tgt, cv: ck, state: e.state, rl: e.reloadT > 0, broken: e.broken, down: e.down, role, op });
    }
    for (const id of Object.keys(R.ents)) if (!all.has(id) && R.prev.has(id) && !R.prev.get(id).gone) { R.prev.get(id).gone = true; if (stat(R, id).fate === 'up') stat(R, id).fate = 'dead'; takedown(R, id); }
    const pls: any[] = [];
    for (const p of sv.players.values()) { const st = p.st; if (!st || !st.p) continue; pls.push([p.id, r2(st.p[0]), r2(st.p[2]), r2(st.p[1]), r2(st.yw || 0), r2(st.hp == null ? 100 : st.hp), (st.cr ? 1 : 0) | (st.pr ? 2 : 0) | (st.dn ? 4 : 0) | (st.dd ? 8 : 0) | (Math.abs(st.ln || 0) > 0.3 ? 16 : 0) | (st.se ? 32 : 0)]); }
    R.frames.push([r2(R.t), rows, pls]);
  }
  // over: a side with nobody left able (down, dead, given up, tied, running), you down or dead, or out of time
  function decided(sv: any, R: Run, all: Map<string, any>) {
    const T = (spec && spec.s.T) || 120;
    const up = R.sides.map((_, i) => { let n = 0; for (const e of all.values()) if (R.ents[e.id].side === i && able(e)) n++; return n; });
    if (R.pv >= 0) {
      const ps = [...sv.players.values()].filter((p: any) => p.st && !p.st.se);
      const pUp = ps.some((p: any) => !p.st.dd && !p.st.dn);
      if (ps.length && !pUp && R.t > 1.5) return { why: 'player down', /* (a moment first: your state stood up again takes that to come in) */ winner: R.sides.findIndex((_, i) => i !== R.pv && up[i] > 0) };
      if (R.pv >= R.sides.length) up.push(pUp ? 1 : 0); else if (pUp) up[R.pv]++;
    }
    const left = up.map((n, i) => (n > 0 ? i : -1)).filter((i) => i >= 0);
    if (left.length <= 1 && R.t > 0.5) return { why: left.length ? 'side out' : 'all out', winner: left.length ? left[0] : null };
    if (R.t >= T) return { why: 'time', winner: null };
    return null;
  }
  function end(sv: any, R: Run, why: string, winner: number | null) {
    R.over = R.t; R.why = why; R.winner = winner;
    ev(R, 'end', { why, winner });
    sv.net.broadcast({ t: 'labEnd', i: R.i, why, winner, name: winner == null ? null : winner < R.sides.length ? R.sides[winner].name : 'You', sum: summary(R) });
  }
  function finish(sv: any, R: Run) { if (run === R) run = null; }

  // ---- the fight's numbers: per person and per side
  function summary(R: Run) {
    const per: Record<string, any> = {}, sides = R.sides.map((sd, i) => ({ name: sd.name, n: 0, left: 0, shots: 0, rounds: 0, hits: 0, dmg: 0, kills: 0, react: [] as number[], cover: 0, alive: 0, mv: 0, pin: 0, closed: [] as number[], nearest: [] as number[], sk: {} as Record<string, number> }));
    for (const [id, en] of Object.entries(R.ents)) {
      const s = stat(R, id), react = s.engAt != null && s.firstShot != null && s.firstShot >= s.engAt - SAMPLE ? r2(Math.max(0, s.firstShot - s.engAt)) : null, spot = s.sawAt != null && s.alertAt != null && s.alertAt >= s.sawAt ? r2(s.alertAt - s.sawAt) : null; // (react: first seeing one of them in range while alert to their first round; spot: first sight of anyone to alert)
      per[id] = { side: en.side, type: en.type, name: en.name, wpn: en.wpn, role: en.role, shots: s.shots, rounds: s.rounds, hits: s.hitsN, acc: s.rounds ? r2(s.hitsN / s.rounds) : null, dmg: r2(s.dmg), kills: s.kills, sawAt: s.sawAt == null ? null : r2(s.sawAt), firstShot: s.firstShot == null ? null : r2(s.firstShot), react, spot, alertAt: s.alertAt == null ? null : r2(s.alertAt), fate: s.fate, mvK: s.shots ? r2(s.mvShots / s.shots) : null, pinK: s.aliveT ? r2(s.pinT / s.aliveT) : 0, closed: s.near0 == null ? null : r2(s.near0 - s.near), nearest: s.near < 1e9 ? r2(s.near) : null, coverK: s.aliveT ? r2(s.coverT / s.aliveT) : 0, crouchK: s.aliveT ? r2(s.crouchT / s.aliveT) : 0, moved: r2(s.moveD), alive: s.fate === 'up', endAt: s.endAt == null ? null : r2(s.endAt), by: s.by, taken: r2(s.dmgTaken), hitBy: s.hitBy };
      const sd = sides[en.side]; sd.n++; if (s.fate === 'up') sd.left++; sd.shots += s.shots; sd.rounds += s.rounds; sd.hits += s.hitsN; sd.dmg += s.dmg; sd.kills += s.kills; if (react != null) sd.react.push(react); sd.cover += s.coverT; sd.alive += s.aliveT; sd.mv += s.mvShots; sd.pin += s.pinT; if (s.near0 != null) { sd.closed.push(s.near0 - s.near); sd.nearest.push(s.near); } if (s.sk) for (const [k, n] of Object.entries<number>(s.sk)) sd.sk[k] = (sd.sk[k] || 0) + (n as number);
    }
    const pl: Record<string, any> = {};
    for (const [id, s] of Object.entries(R.st)) if (id.startsWith('p:')) pl[id] = { hits: s.hitsN, dmg: r2(s.dmg), kills: s.kills, taken: r2(s.dmgTaken), hitBy: s.hitBy, dead: s.endAt != null };
    return {
      t: r2(R.over == null ? R.t : R.over), why: R.why, winner: R.winner, players: pl, per,
      sides: sides.map((s) => ({ name: s.name, n: s.n, left: s.left, shots: s.shots, rounds: s.rounds, hits: s.hits, acc: s.rounds ? r2(s.hits / s.rounds) : null, dmg: r2(s.dmg), kills: s.kills, react: s.react.length ? r2(s.react.reduce((a, b) => a + b, 0) / s.react.length) : null, coverK: s.alive ? r2(s.cover / s.alive) : 0, mvK: s.shots ? r2(s.mv / s.shots) : null, pinK: s.alive ? r2(s.pin / s.alive) : 0, closed: s.closed.length ? r2(s.closed.reduce((a, b) => a + b, 0) / s.closed.length) : null, nearest: s.nearest.length ? r2(Math.min(...s.nearest)) : null, sk: s.sk })),
    };
  }
  function recOf(R: Run, room: any) { return { v: 1, i: R.i, sc: R.sc, o: spec ? spec.o : {}, sides: R.sides, pv: R.pv, room, ents: R.ents, flags: F, sample: SAMPLE, cols: COLS, pcols: PCOLS, pflags: PF, frames: R.frames, events: R.events, sum: summary(R), over: R.over, why: R.why, winner: R.winner }; }
  function dump(sv: any, which: 'last' | 'all') {
    const map = sv.map, ri = map ? court(map) : -1, room = ri >= 0 ? roomOf(map, ri) : null;
    const list = which === 'all' ? runs : runs.slice(-1);
    return { v: 1, made: Date.now(), weapons: Object.fromEntries([...new Set(list.flatMap((R) => Object.values(R.ents).map((e) => e.wpn)))].map((w) => [w, WEAPONS[w] ? WEAPONS[w].name : w])), runs: list.map((R) => recOf(R, room)) };
  }

  function handle(sv: any, m: any, from: string) {
    if (from !== sv.net.myId) return; // (the host's alone)
    if (m.t === 'lab') { const o = setup(sv, String(m.sc || 'skirmish'), m.o || {}); sv.net.sendTo(from, o ? { t: 'labOn', ...o } : { t: 'labOn', err: 'no level, or no room for it' }); }
    else if (m.t === 'labDump') sv.net.sendTo(from, { t: 'labRec', rec: dump(sv, m.all ? 'all' : 'last') });
    else if (m.t === 'labStop') { if (run && run.over == null) end(sv, run, 'stopped', null); loop = false; }
    else if (m.t === 'labPh' && Number.isFinite(m.d)) playerHit(sv, from, +m.d, +m.hp || 0, Array.isArray(m.f) ? m.f : null, !!m.k);
  }
  // while a level a fight against you's been set up in is live (loaded, or kept: the squad's ship's level steps too), no squad wipe (js/server.ts update)
  const holds = (sv: any) => { if (sv.phase === 'shop' || sv.phase === 'lobby') spec = null; const R = runs[runs.length - 1]; return !!spec && !!R && R.pv >= 0 && sv.phase === 'level'; }; // (back in the hangar: over)
  return { SCENARIOS, holds, handle, tick, shot, skill, npcHit, hit, playerHit, dump, setup, summary, get run() { return run; }, get runs() { return runs; }, get on() { return !!run; } };
})();

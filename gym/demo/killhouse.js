// The killhouse: the learned body controller (and, for comparison, the game's controller as it is today) taking a
// suspect through a plywood shoot house with pop-up steel targets, in the game's own engine: its level builder,
// renderer, rig, body physics and gun models. The page is the game's (index.html's markup, hidden; dist/js/main.js, so
// `npx tsc -p .` at the root first), booted as it boots but with its own loop stopped: the killhouse steps and draws. Each segment is one situation (a strength, a weapon, armour); the
// suspect walks the route, targets flip up, and they shoot them with the host's firing rule (js/server.js
// onTarget, kickOf, kickBack) from the simulated muzzle along the simulated bore, so what you see hit is what the
// body's aim earned. The game steps at a fixed 1/60 s; with ?record every other frame goes to gym/demo/record.js.
//   ?record          record the whole reel to gym/runs/video/killhouse.mp4
//   ?seg=3           just segment 3 (live, or recorded with ?record)
//   ?w=/path.json    the policy weights (default: /gym/runs/base/bodypolicy.json)
//   ?reel=mj         the MuJoCo body (js/mjsuspect.ts): rigid bodies and joint motors, nothing holding it up but its
//                    feet; ?mjw=/path.json its learned controller's weights (none yet: the hand-tuned motors)

// ---------------------------------------------------------------- the game, booted as index.html boots it
// (its markup, hidden: what its init reaches for; the model bundle's classic script, then the module game)
{
  const doc = new DOMParser().parseFromString(await (await fetch('/index.html')).text(), 'text/html'), host = document.getElementById('game');
  for (const n of [...doc.body.children]) if (n.tagName !== 'SCRIPT') host.appendChild(document.adoptNode(n));
  await new Promise((res, rej) => { const sc = document.createElement('script'); sc.src = '/dist/js/modelbundles.js'; sc.onload = res; sc.onerror = () => rej(new Error('no /dist/js/modelbundles.js: build the game (npx tsc -p .)')); document.head.appendChild(sc); });
  await import('/dist/js/main.js'); // (first: three before the files that read it, js/threeboot.ts)
  const { Game } = await import('/dist/js/game.js');
  // its own loop and the menu's turning level: not run (the killhouse draws), so nothing else moves the camera or draws
  Game.loop = () => {}; Game.menuBackdropSoon = () => {};
  if (document.readyState === 'complete') Game.init(); else await new Promise((r) => addEventListener('load', r)); // (its own load listener inits it, first)
  window.G.Audio.muted = true;
  Game.screen(null);
}
const G = window.G;
{
  const T = THREE, U = G.U, D2R = Math.PI / 180, Q = new URLSearchParams(location.search);
  const RECORD = Q.has('record'), ONLY = Q.has('seg') ? Q.get('seg').split(',').map(Number) : null;
  const W = 1280, H = 720, FPS = 30, DT = 1 / 60;
  const status = (s) => { document.getElementById('status').textContent = s; };
  const log = (s) => { console.log(s); if (RECORD) fetch('/rec/log', { method: 'POST', body: String(s) }).catch(() => {}); };

  // ---------------------------------------------------------------- the killhouse plan (2 m tiles)
  //   A entry, B first room, C the long corridor, F the big room off it, D and E back along the bottom
  const KW = 24, KH = 14;
  function layKillhouse() {
    const t = new Uint8Array(KW * KH).fill(1), rooms = [];
    const fill = (x0, z0, w, h) => { for (let z = z0; z < z0 + h; z++) for (let x = x0; x < x0 + w; x++) t[z * KW + x] = 0; };
    const room = (x, z, w, h, type) => { fill(x, z, w, h); const r = G.Level._room(x, z, w, h, { type }); rooms.push(r); return r; };
    const A = room(1, 1, 4, 5, 'hall'), B = room(6, 1, 6, 5, 'hall'), C = room(13, 1, 2, 12, 'hall'), F = room(16, 1, 7, 12, 'hall');
    const D = room(6, 8, 6, 5, 'hall'), E = room(1, 8, 4, 5, 'hall');
    for (const [x, z] of [[5, 3], [12, 2], [15, 6], [15, 10], [12, 10], [5, 10]]) t[z * KW + x] = 0; // doorways (open, no doors)
    return { W: KW, H: KH, t, rooms: [A, B, C, F, D, E], doors: [], spawn: A };
  }
  const m = (tx) => (tx + 0.5) * 2; // a tile's centre, in metres

  // ---------------------------------------------------------------- the reel: one situation a segment
  // route: waypoints (tile coords); targets: [tile x, tile z, delay s (from the segment start), facing toward (tile x, z)]
  const SEG = [
    { title: 'Full strength', sub: 'AK-47 · steel plate carrier + ballistic helmet', ctl: 'learned', str: 1, wpn: 'ak', vest: 'steel', helmet: 'ach',
      route: [[2.5, 3], [5, 3], [8, 3]], targets: [[10.5, 1.5, 2.2], [10.5, 4.5, 3.6], [7, 1.2, 5.2]], len: 13 },
    { title: 'Heavy gun, heavy armour', sub: 'PKM (8.5 kg) · assault armour + visor helmet', ctl: 'learned', str: 0.9, wpn: 'pkm', vest: 'assault', helmet: 'visor', style: 'armored',
      route: [[13.5, 5], [13.5, 6], [15, 6], [16.6, 6]], targets: [[21.5, 2, 2.6], [21.5, 9.5, 4.4], [20, 12, 6.4], [22, 6, 8.2]], len: 14 },
    { title: 'Weakened (55%): today\'s game', sub: 'SCAR-H · ceramic plates · hand-tuned muscles, aim by formula', ctl: 'formula', str: 0.55, wpn: 'scar', vest: 'ceramic', helmet: 'nohelm',
      route: [[2.5, 3], [5, 3], [7.5, 3]], targets: [[10.5, 1.5, 2.2], [10.5, 4.5, 4.4], [11, 3, 6.6]], len: 13 },
    { title: 'Weakened (55%): learned', sub: 'SCAR-H · ceramic plates · learned controller, held physically', ctl: 'learned', str: 0.55, wpn: 'scar', vest: 'ceramic', helmet: 'nohelm',
      route: [[2.5, 3], [5, 3], [7.5, 3]], targets: [[10.5, 1.5, 2.2], [10.5, 4.5, 4.4], [11, 3, 6.6]], len: 13 },
    { title: 'One-handed (35%): today\'s game', sub: 'Glock 19 · soft vest · the off hand props them up', ctl: 'formula', str: 0.35, wpn: 'g19', vest: 'soft', helmet: 'nohelm',
      route: [[13.5, 10], [12, 10], [10.5, 10]], targets: [[6.5, 8.5, 2.4], [6.5, 11.5, 4.6], [8, 12.4, 6.8]], len: 13 },
    { title: 'One-handed (35%): learned', sub: 'Glock 19 · soft vest · the off hand props them up', ctl: 'learned', str: 0.35, wpn: 'g19', vest: 'soft', helmet: 'nohelm',
      route: [[13.5, 10], [12, 10], [10.5, 10]], targets: [[6.5, 8.5, 2.4], [6.5, 11.5, 4.6], [8, 12.4, 6.8]], len: 13 },
    { title: 'Firing from cover', sub: 'MP5 · soft vest · crouched behind a barricade: up to fire, down between targets', ctl: 'learned', str: 0.85, wpn: 'mp5', vest: 'soft', helmet: 'nohelm',
      route: [[17.5, 12.2], [17.5, 11.1]], face: [36, 10], cover: true, targets: [[16.5, 3.5, 2.6], [19.5, 4.5, 6.0], [21, 6.75, 9.4]], len: 14 },
    { title: 'Peeking round a corner', sub: 'M4 · ceramic plates · leaning out past the door frame to see and shoot, back in between', ctl: 'learned', str: 0.8, wpn: 'm4', vest: 'ceramic', helmet: 'riflehelm',
      route: [[13.5, 3.5], [14.15, 5.15]], face: [40, 11.3], peek: 1, targets: [[19.5, 6.8, 2.6], [21.5, 7.5, 6.0], [20.5, 7, 9.4]], len: 14 },
    { title: 'Under fire: today\'s game', sub: 'AK-47 · steel plates · strength 75% · hit by rounds and shoved while shooting', ctl: 'formula', str: 0.75, wpn: 'ak', vest: 'steel', helmet: 'ach',
      route: [[2.5, 3], [5, 3], [8, 3]], targets: [[10.5, 1.5, 2.2], [10.5, 4.5, 4.6], [7, 1.2, 7.4]], hits: 1.1, shoves: [4.0, 8.2], len: 13 },
    { title: 'Under fire: learned', sub: 'AK-47 · steel plates · strength 75% · hit by rounds and shoved while shooting', ctl: 'learned', str: 0.75, wpn: 'ak', vest: 'steel', helmet: 'ach',
      route: [[2.5, 3], [5, 3], [8, 3]], targets: [[10.5, 1.5, 2.2], [10.5, 4.5, 4.6], [7, 1.2, 7.4]], hits: 1.1, shoves: [4.0, 8.2], len: 13 },
    { title: 'Bleeding out: collapse', sub: 'Pump shotgun · steel plates · strength draining 50% → 10%', ctl: 'learned', str: 0.5, bleed: 0.042, wpn: 'pump', vest: 'steel', helmet: 'ach',
      route: [[6.5, 10], [5, 10], [3.5, 10]], targets: [[1.5, 8.5, 2.0], [1.5, 11.8, 5.0], [4, 12.1, 8.0]], len: 14 },
  ];

  // The MuJoCo body's reel (?reel=mj). body 'mj': the rig is simulated in MuJoCo; assist: the training-wheel helper
  // that holds the hips up and upright (0: nothing but the motors and the feet); limbs: damage.
  const SEG_MJ = [
    { title: 'MuJoCo body: standing, no help', sub: 'AK-47 · steel plates · hand-tuned motors only: nothing holds it up but its feet', body: 'mj', ctl: 'mj-hand', assist: 0, str: 1, wpn: 'ak', vest: 'steel', helmet: 'ach',
      route: [[8, 3], [8, 3.01]], targets: [[10.5, 1.5, 1.5], [10.5, 4.5, 3.6], [11, 3, 5.6]], len: 10 },
    { title: 'MuJoCo body: shoved, no help', sub: 'AK-47 · steel plates · hit by rounds and shoved, hand-tuned motors only', body: 'mj', ctl: 'mj-hand', assist: 0, str: 1, wpn: 'ak', vest: 'steel', helmet: 'ach',
      route: [[8, 3], [8, 3.01]], targets: [[10.5, 1.5, 1.5], [10.5, 4.5, 3.6], [11, 3, 5.6]], hits: 1.0, shoves: [4.0, 7.0], shoveK: 14, len: 10 },
    { title: 'MuJoCo body: walking in, with the helper', sub: 'AK-47 · steel plates · the hand-tuned motors can\'t balance a walk alone yet: a helper holds the hips', body: 'mj', ctl: 'mj-hand', assist: 1, str: 1, wpn: 'ak', vest: 'steel', helmet: 'ach',
      route: [[2.5, 3], [5, 3], [8, 3]], targets: [[10.5, 1.5, 2.2], [10.5, 4.5, 3.6], [7, 1.2, 5.2]], len: 13 },
    { title: 'MuJoCo body: heavy gun', sub: 'PKM (8.5 kg) · assault armour · with the helper', body: 'mj', ctl: 'mj-hand', assist: 1, str: 0.9, wpn: 'pkm', vest: 'assault', helmet: 'visor', style: 'armored',
      route: [[13.5, 5], [13.5, 6], [15, 6], [16.6, 6]], targets: [[21.5, 2, 2.6], [21.5, 9.5, 4.4], [20, 12, 6.4], [22, 6, 8.2]], len: 14 },
    { title: 'MuJoCo body: a broken leg', sub: 'Glock 19 · the left shin is broken: the knee gives under the weight (no help)', body: 'mj', ctl: 'mj-hand', assist: 0, str: 0.8, wpn: 'g19', vest: 'none', helmet: 'nohelm', limbs: { shinL: 0.15 },
      route: [[10.5, 10], [10.5, 10.01]], targets: [[6.5, 8.5, 2.0], [6.5, 11.5, 4.0]], len: 9 },
    { title: 'MuJoCo body: weak and crouched, no help', sub: 'Glock 19 · strength 35%: told to crouch, can it hold it?', body: 'mj', ctl: 'mj-hand', assist: 0, str: 0.35, wpn: 'g19', vest: 'soft', helmet: 'nohelm',
      route: [[10.5, 10], [10.5, 10.01]], targets: [[6.5, 8.5, 2.0], [6.5, 11.5, 4.0]], len: 9 },
  ];
  // The MuJoCo body's learned controller (?reel=mjl; ?mjw= its weights): the particle reel's situations, and a broken
  // leg, with nothing holding it up but its feet. The first segment is the hand-tuned motors for comparison.
  const LEARNED = [0, 1, 3, 5, 6, 7, 9, 10].map((i) => Object.assign({}, SEG[i], { body: 'mj', ctl: 'mj-learned', assist: 0, title: 'MuJoCo, learned: ' + SEG[i].title.replace(/: learned$/, '') }));
  const SEG_MJL = [Object.assign({}, SEG_MJ[1], { title: 'MuJoCo, hand-tuned, no help (for comparison)' }), ...LEARNED.slice(0, 7),
    Object.assign({}, SEG_MJ[4], { ctl: 'mj-learned', title: 'MuJoCo, learned: a broken leg' }), LEARNED[7],
    // (in place: standing under hits and shoves, and the heaviest recoil in the game)
    Object.assign({}, SEG_MJ[1], { ctl: 'mj-learned', title: 'MuJoCo, learned: standing, shoved', sub: 'AK-47 · steel plates · hit by rounds and shoved, nothing holding it up but its feet' }),
    Object.assign({}, SEG_MJ[0], { ctl: 'mj-learned', title: 'MuJoCo, learned: heavy recoil', sub: 'Barrett (recoil 7) · steel plates · standing, firing', wpn: 'barrett' })];
  // unarmed (?reel=mjl, after the armed): civilians and a suspect who's given up, told to put their hands up, behind
  // their back, to kneel; and walking
  SEG_MJL.push(
    { title: 'MuJoCo, learned: civilian, hands up', sub: 'Unarmed · hands up, behind the back, kneeling, hands on the head, standing', body: 'mj', ctl: 'mj-learned', assist: 0, str: 1, wpn: null, vest: 'none', helmet: 'nohelm', style: 'civ',
      route: [[8, 3], [8, 3.01]], face: [16, 3], targets: [], poses: [[1.5, 'surrender'], [4.5, 'behind'], [7.5, 'handsup'], [10, 'cower'], [12, null]], len: 14 },
    { title: 'MuJoCo, learned: given up, weakened (45%)', sub: 'Unarmed · hands up, then behind the back, shoved twice', body: 'mj', ctl: 'mj-learned', assist: 0, str: 0.45, wpn: null, vest: 'soft', helmet: 'nohelm',
      route: [[8, 3], [8, 3.01]], face: [16, 3], targets: [], poses: [[0.5, 'surrender'], [5, 'behind']], shoves: [3.5, 7.5], shoveK: 6, len: 11 },
    { title: 'MuJoCo, learned: stand, kneel, stand', sub: 'AK-47 · steel plates · told to kneel and stand, shoved twice; no target', body: 'mj', ctl: 'mj-learned', assist: 0, str: 1, wpn: 'ak', vest: 'steel', helmet: 'ach',
      route: [[8, 3], [8, 3.01]], face: [16, 3], targets: [], kneels: [[2.5, true], [5.5, false], [8.5, true], [11, false]], shoves: [4, 12.5], shoveK: 5, len: 14 },
    { title: 'MuJoCo, learned: unarmed, stand and kneel', sub: 'Unarmed · strength 60% · told to kneel and stand, shoved twice', body: 'mj', ctl: 'mj-learned', assist: 0, str: 0.6, wpn: null, vest: 'none', helmet: 'nohelm', style: 'civ',
      route: [[8, 3], [8, 3.01]], face: [16, 3], targets: [], kneels: [[2.5, true], [5.5, false], [8.5, true], [11, false]], shoves: [4, 12.5], shoveK: 4, len: 14 },
    { title: 'MuJoCo, learned: civilian walking', sub: 'Unarmed · walking through the rooms', body: 'mj', ctl: 'mj-learned', assist: 0, str: 1, wpn: null, vest: 'none', helmet: 'nohelm', style: 'civ',
      route: [[2.5, 3], [5, 3], [8, 3], [8, 5]], targets: [], len: 12 });
  // The trainer's current stage (?reel=stage&cfg=<its settings, JSON>; bodygym/ppo_mj.py passes them with each progress
  // video): only what training has reached. The poses it trains, each held and shoved as hard as that stage shoves
  // (k up to shove_k, about 5.5 N s a unit), armed and unarmed; changing between them once it's on to that; walking
  // once it walks. No targets: aim and shooting come later.
  function stageReel(c) {
    const sk = c.shove_k || 6, hits = c.hits ? 1 / c.hits : 0, ns = (k) => (k * 5.5).toFixed(0);
    const poses = (c.poses || ['stand', 'kneel', 'hands up', 'behind back', 'hands up kneeling', 'cower']).filter((p) => ['stand', 'kneel', 'hands up', 'behind back', 'hands up kneeling', 'cower'].includes(p));
    const POSE = { 'hands up': 'surrender', 'behind back': 'behind', 'hands up kneeling': 'handsup', cower: 'cower' };
    const who = [{ wpn: 'ak', vest: 'steel', helmet: 'ach', style: 'suspect', str: 1, name: 'AK-47 · steel plates' }, { wpn: null, vest: 'none', helmet: 'nohelm', style: 'civ', str: 0.6, name: 'unarmed · strength 60%' }];
    // (already facing the way they'll stand: +x, toward face)
    const base = { body: 'mj', ctl: 'mj-learned', assist: 0, route: [[8, 3], [8.01, 3]], face: [40, 7], targets: [], hits, warm: true }; // (face: metres)
    const shoved = (a, b) => `shoved at ${ns(a)} and ${ns(b)} N s${hits ? ', hit by rounds' : ''}`;
    const out = [], stage = c.stage == null ? '' : `stage ${c.stage}: `;
    if (Q.has('unarmed')) who.shift(); // (the armed aren't trained yet)
    for (const w of who) for (const p of poses) {
      if (w.wpn && POSE[p]) continue; // (hands up, behind the back, cowering: the unarmed)
      const kneel = p === 'kneel', ps = POSE[p];
      out.push(Object.assign({}, base, w, { title: `MuJoCo, learned: ${stage}${p}, held`, sub: `${w.name} · ${shoved(0.4 * sk, 0.7 * sk)}`, kneels: kneel ? [[0, true]] : null, poses: ps ? [[0, ps]] : null,
        shoves: [3, 6.5], shoveKs: [0.4 * sk, 0.7 * sk], len: 10 }));
    }
    if (c.clips === 'still' || c.clips === 'all') for (const w of who) {
      out.push(Object.assign({}, base, w, { title: `MuJoCo, learned: ${stage}standing and kneeling in turn`, sub: `${w.name} · told to kneel and stand · ${shoved(0.4 * sk, 0.7 * sk)}`,
        kneels: [[2, true], [4.5, false], [7, true], [9.5, false], [12, true]], shoves: [5.5, 10.5], shoveKs: [0.4 * sk, 0.7 * sk], len: 14 }));
    }
    if (c.clips === 'all') for (const w of who) {
      out.push(Object.assign({}, base, w, { title: `MuJoCo, learned: ${stage}walking`, sub: `${w.name} · walking through the rooms`, route: [[2.5, 3], [5, 3], [8, 3], [8, 5]], face: null, hits: 0, len: 12 }));
    }
    return out;
  }
  const STAGE_REEL = Q.get('reel') === 'stage' ? stageReel(JSON.parse(Q.get('cfg') || '{}')) : null;
  const REEL = STAGE_REEL || (Q.get('reel') === 'mj' ? SEG_MJ : Q.get('reel') === 'mjl' ? SEG_MJL : SEG);

  // ---------------------------------------------------------------- the engine, set up as the game does
  // The level: the warehouse theme's, its layout the killhouse's (Level.generate lays it, plans it on the fine grid,
  // builds its solids, js/world.ts, and its description), no furniture. The game's map from then on (Game.map: what
  // the bodies stand on and bump into, js/body.ts Body.world.map), drawn by the game's renderer.
  let map, net = null;
  function buildLevel() {
    const th = G.THEMES.findIndex((t) => t.layout === 'warehouse');
    const lay = G.Level.layWarehouse, plan = G.Furniture.plan;
    G.Level.layWarehouse = () => layKillhouse();
    G.Furniture.plan = (c) => { c.props = new Map(); }; // a killhouse is bare plywood
    try { map = G.Level.generate(4242, 1, th); } finally { G.Level.layWarehouse = lay; G.Furniture.plan = plan; }
    map.theme = Object.assign({}, map.theme, { wall: '#b49a72', floor: '#5d5852', ceil: '#3a3632', fog: 0x16130f, light: 0xffe2b8, noFog: false, fogNear: 14, fogFar: 70 });
    G.Game.map = map;
    const r = G.R.renderer;
    r.setPixelRatio(1); r.setSize(W, H, false);
    G.R.camera.aspect = W / H; G.R.camera.fov = 62; G.R.camera.updateProjectionMatrix();
    G.R.resize = () => {};
    G.R.setLevel(map);
    addBarricade({ cx: 36, cz: 22, hx: 1.1, hz: 0.12, y0: 0, h: 1.2 });
    // (the case and cabinet the generator always puts in a level: out of the way)
    for (const k of ['weaponCase', 'case']) if (map[k]) map[k].x = map[k].z = -100;
  }

  // a plywood barricade: a solid in the level's world (js/world.ts: rays, sight, and the bodies' contacts all go by
  // those), and its mesh
  function addBarricade(b) {
    const Wd = G.World;
    Wd.add(map.world, Wd.box(b.cx - b.hx, b.y0, b.cz - b.hz, b.cx + b.hx, b.y0 + b.h, b.cz + b.hz, { kind: 'prop' }));
    const mesh = new T.Mesh(new T.BoxGeometry(b.hx * 2, b.h, b.hz * 2), new T.MeshLambertMaterial({ color: 0x9c8462 }));
    mesh.position.set(b.cx, b.h / 2, b.cz);
    const cap = new T.Mesh(new T.BoxGeometry(b.hx * 2 + 0.04, 0.04, b.hz * 2 + 0.06), new T.MeshLambertMaterial({ color: 0x6e5a40 })); cap.position.set(b.cx, b.h, b.cz);
    G.R.levelRoot.add(mesh, cap);
  }

  // ---------------------------------------------------------------- pop-up targets
  const plateM = new T.MeshLambertMaterial({ color: 0xd8d0bc }), hitM = new T.MeshLambertMaterial({ color: 0xff5030, emissive: 0x401000 }), postM = new T.MeshLambertMaterial({ color: 0x3a3a3a });
  function makeTarget(x, z, face) {
    const root = new T.Group(); root.position.set(x, 0, z);
    root.rotation.y = Math.atan2(face.x - x, face.z - z);
    const base = new T.Mesh(new T.BoxGeometry(0.5, 0.12, 0.3), postM); base.position.y = 0.06; root.add(base);
    const hinge = new T.Group(); hinge.position.y = 0.12; root.add(hinge);
    const post = new T.Mesh(new T.BoxGeometry(0.05, 0.62, 0.05), postM); post.position.y = 0.31; hinge.add(post);
    const body = new T.Mesh(new T.BoxGeometry(0.46, 0.62, 0.02), plateM); body.position.y = 0.93; hinge.add(body);
    const head = new T.Mesh(new T.CylinderGeometry(0.12, 0.12, 0.02, 20), plateM); head.rotation.x = Math.PI / 2; head.position.y = 1.4; hinge.add(head);
    hinge.rotation.x = -Math.PI / 2; // down
    G.R.dynRoot.add(root);
    return { root, hinge, plates: [body, head], up: 0, state: 'down', hits: 0, flash: 0, aim: new T.Vector3(x, 1.05, z) };
  }
  function targetsUpdate(tg, dt) {
    for (const t of tg) {
      const want = t.state === 'up' ? 1 : 0;
      t.up += Math.sign(want - t.up) * Math.min(Math.abs(want - t.up), dt / 0.25);
      t.hinge.rotation.x = -Math.PI / 2 * (1 - t.up);
      if (t.flash > 0) { t.flash -= dt; if (t.flash <= 0) t.plates.forEach((p) => (p.material = plateM)); }
    }
  }

  // ---------------------------------------------------------------- one segment
  const ray = new T.Raycaster();
  async function runSegment(seg, k, frameOut) {
    const KG = G.Body.GEAR_KG;
    const rig = G.Rig.create({ style: seg.style || 'suspect', seed: 1000 + k * 17, dressed: true });
    rig.powered = true; if (seg.wpn) rig.setGun(seg.wpn); // (none: a civilian, or a suspect who's given up)
    rig.setKit(G.Rig.armourKit(seg.vest === 'none' ? null : seg.vest, seg.helmet === 'nohelm' ? null : seg.helmet, seg.style === 'armored'));
    G.R.dynRoot.add(rig.root);
    const wdef = seg.wpn ? G.WEAPONS[seg.wpn] : { name: 'Unarmed', recoil: 0, rpm: 0, cls: '' }, build = seg.wpn ? G.Gunsmith.fromCode(seg.wpn) : { weight: 0 };
    const load = { vest: KG[seg.vest] || 0, helmet: KG[seg.helmet] || 0, gun: build.weight };
    if (seg.ctl === 'learned') { if (!net) throw new Error('no policy weights'); G.BodyPolicy.attach(rig, { recoil: wdef.recoil }, load); }
    if (seg.body === 'mj') { rig.mj = true; rig.assist = seg.assist || 0; rig.follow = seg.assist ? 1 : 0; rig.limbs = seg.limbs || null; rig.load = load; rig.wpn = { recoil: wdef.recoil }; if (seg.ctl === 'mj-learned') G.MjPolicy.attach(rig); }
    const route = seg.route.map(([x, z]) => new T.Vector3(m(x - 0.5) + 1, 0, m(z - 0.5) + 1));
    const pos = route[0].clone(), last = route[route.length - 1];
    const tgs = seg.targets.map(([x, z, delay]) => Object.assign(makeTarget(m(x - 0.5) + 1, m(z - 0.5) + 1, last), { delay }));
    let wi = 1, yaw = Math.atan2(-(route[1].x - pos.x), -(route[1].z - pos.z)), str = seg.str, lean = 0;
    let kick = 0, onWait = 0, cool = 0.4, burst = 0, cur = null, engT = 0, t = 0, f = 0;
    const st = { shots: 0, hits: 0, errSum: 0, errN: 0, err: NaN };
    const cam = { pos: null, look: new T.Vector3(), mode: 'chase', modeT: 0, since: 9 };
    const fire = () => {
      const k2 = rig.pol; if (!k2 || !k2.gun) return;
      const deg = wdef.recoil * 3 * (str < 0.4 ? 1.6 : 1) * (1 + 0.6 * (1 - str));
      // the round leaves the simulated muzzle along the simulated bore (a quarter-degree of the gun's own scatter)
      const dir = k2.bore.clone(), from = k2.muzzle.clone();
      dir.x += (Math.random() - 0.5) * 0.009; dir.y += (Math.random() - 0.5) * 0.009; dir.z += (Math.random() - 0.5) * 0.009; dir.normalize();
      const wall = G.Level.raycast(map, from.x, from.y, from.z, dir.x, dir.y, dir.z, 60);
      ray.set(from, dir); ray.far = wall.t;
      const hit = ray.intersectObjects(tgs.filter((q) => q.state === 'up' && q.up > 0.9).flatMap((q) => q.plates), false)[0];
      const to = hit ? hit.point : from.clone().addScaledVector(dir, wall.t);
      G.R.tracer(from, to); G.R.muzzleFlashAt(from); flash(from);
      if (hit) {
        const q = tgs.find((x) => x.plates.includes(hit.object)); q.hits++; st.hits++; q.flash = 0.12; q.plates.forEach((p) => (p.material = hitM));
        G.R.impact(to, null, 'armor'); G.R.particles(to, 6, 0xffd080, 3, 0.2, 9, 1);
        if (q.hits >= 2) q.state = 'dead';
      } else G.R.impact(to, wall.n ? [wall.n[0], wall.n[1], wall.n[2]] : null);
      rig.recoil(deg); kick += deg; onWait = 0; st.shots++;
      const gap = 60 / (wdef.rpm || 300), auto = (wdef.rpm || 0) >= 500 && !/PST|SG|SNP|DMR/.test(wdef.cls);
      if (auto && (burst = burst > 0 ? burst - 1 : 4) > 0) cool = gap; else { cool = Math.max(gap, 0.35); burst = 0; }
    };
    const frames = Math.round(seg.len / DT);
    // (seg.warm: a second of the animation first, so the body is built in the pose the segment starts in, as the
    // standing tests do: gym/test/standsuite.js)
    if (seg.warm) {
      let kn0 = false, ps0 = null;
      if (seg.kneels) for (const [ts, kn] of seg.kneels) if (ts <= 0) kn0 = kn;
      if (seg.poses) for (const [ts, ps] of seg.poses) if (ts <= 0) ps0 = ps;
      for (let i = 0; i < 60; i++) rig.update(DT, { pos: pos.clone(), yaw, pitch: 0, crouch: kn0 || str < 0.4, alert: !!seg.wpn, lean: 0, str: null, aimAt: null, pose: ps0 });
    }
    for (; f < frames; f++) {
      t += DT;
      if (seg.bleed) str = Math.max(0.1, seg.str - seg.bleed * t);
      for (const q of tgs) if (q.state === 'down' && t >= q.delay) q.state = 'up';
      // what's to shoot: the nearest standing target in sight
      // (sight from the simulated head: crouched behind cover, or leaned back in, they can't see past it)
      const head = rig.mjSim || rig.rd ? rig.head.localToWorld(new T.Vector3(0, 0.12, 0)) : new T.Vector3(pos.x, 1.5, pos.z);
      const anyUp = tgs.some((q) => q.state === 'up');
      const live = tgs.filter((q) => q.state === 'up' && q.up > 0.5 && G.Level.los(map, head.x, head.y, head.z, q.aim.x, q.aim.y, q.aim.z));
      if (!cur || cur.state !== 'up' || engT > 7) { cur = live.sort((a, b) => a.aim.distanceTo(pos) - b.aim.distanceTo(pos))[0] || null; engT = 0; }
      // walking the route when there's nothing to shoot (slower when weak; not at all once down)
      let moving = false;
      if (!cur && wi < route.length && str >= 0.3) {
        const goal = route[wi];
        const d = goal.clone().sub(pos).setY(0), dl = d.length(), sp = 1.25 * (str < 0.6 ? 0.4 + 0.6 * U.clamp(str / 0.6, 0, 1) : 1);
        if (dl < 0.08) wi++; else { pos.addScaledVector(d, Math.min(1, sp * DT / dl)); yaw += U.angDiff(yaw, Math.atan2(-d.x, -d.z)) * Math.min(1, DT * 6); moving = true; }
      }
      // facing: what they're shooting at; or a target they know has come up (they heard it) but can't see yet; or
      // where they're holding (cover, a corner)
      const atHold = wi >= route.length;
      const known = cur || (anyUp && atHold ? tgs.filter((q) => q.state === 'up').sort((a, b) => a.aim.distanceTo(pos) - b.aim.distanceTo(pos))[0] : null);
      const faceAt = known ? known.aim : atHold && seg.face ? new T.Vector3(seg.face[0], 0, seg.face[1]) : null;
      if (cur) engT += DT;
      if (faceAt) yaw += U.angDiff(yaw, Math.atan2(-(faceAt.x - pos.x), -(faceAt.z - pos.z))) * Math.min(1, DT * 5);
      // behind cover: down until there's something to shoot, then up over it; at a corner: leaned out to look and
      // shoot while targets are up, back in when they're down
      // (seg.kneels: [from s, kneeling], told to kneel and stand)
      let told = false;
      if (seg.kneels) for (const [ts, kn] of seg.kneels) if (t >= ts) told = kn;
      const crouch = str < 0.4 || (seg.cover && atHold && !anyUp) || told;
      lean += ((seg.peek && atHold && anyUp ? seg.peek : 0) - lean) * Math.min(1, DT * 6);
      // under fire: rounds strike them (the game's own hit: the upper body knocked the way the round went), and
      // twice a hard shove from the side
      if (seg.hits && t > 1.5 && Math.random() < DT / seg.hits) {
        const a = yaw + (Math.random() < 0.5 ? -1 : 1) * (0.3 + Math.random() * 0.6), from = new T.Vector3(pos.x - Math.sin(a) * 8, 1.3, pos.z - Math.cos(a) * 8);
        const dir = new T.Vector3(pos.x, 1.3, pos.z).sub(from).normalize();
        rig.hit(dir);
        G.R.impact(rig.chest.localToWorld(new T.Vector3(0, 0.14, 0)), null, 'blood');
        st.event = { text: 'HIT', t: 0.6 };
      }
      if (seg.shoves) for (const ts of seg.shoves) if (t - DT < ts && t >= ts && (rig.rd || rig.mjSim)) {
        const sd = ts === seg.shoves[0] ? 1 : -1, d = new T.Vector3(Math.cos(yaw) * sd, 0, -Math.sin(yaw) * sd);
        if (rig.mjSim) { G.MjSuspect.hit(rig, rig.mjSim, d, seg.shoveKs ? seg.shoveKs[seg.shoves.indexOf(ts)] : seg.shoveK || 10); st.event = { text: 'SHOVED', t: 0.8 }; continue; }
        for (const [i, w] of [[0, 0.6], [1, 0.5], [2, 0.5], [3, 1], [4, 1], [5, 1], [6, 1.1], [7, 1.2], [8, 0.8], [9, 0.8], [10, 0.7], [11, 0.7]]) rig.rd.prev[i].addScaledVector(d, -0.032 * w);
        st.event = { text: 'SHOVED', t: 0.8 };
      }
      if (st.event && (st.event.t -= DT) <= 0) st.event = null;
      const aimAt = cur && seg.wpn ? cur.aim.clone() : null;
      // told what to do: hands up, behind the back, kneel, cower (seg.poses: [from s, pose])
      let pose = null;
      if (seg.poses) for (const [ts, ps] of seg.poses) if (t >= ts) pose = ps;
      const pitch = aimAt ? Math.atan2(aimAt.y - 1.4 * rig.scale, Math.max(1, Math.hypot(aimAt.x - pos.x, aimAt.z - pos.z))) : 0;
      rig.update(DT, { pos: pos.clone(), yaw, pitch, crouch, alert: !!seg.wpn, lean: str < 0.4 ? 0 : lean, str, aimAt, pose });
      // the host's firing (js/server.js onTarget, kickOf, kickBack)
      const mm = U.clamp(str / 0.6, 0, 1);
      kick *= Math.exp(-(str >= 0.4 ? 7 : 4) * (0.4 + 0.6 * mm) * DT);
      cool -= DT;
      st.err = NaN;
      if (cur && rig.pol && rig.pol.gun && rig.pol.has) {
        const e = G.BodyPolicy.aimError(rig.pol).angle / D2R;
        st.err = e; if (rig.pol.gunAimW > 0.5) { st.errSum += e; st.errN++; }
        const facing = Math.abs(U.angDiff(yaw, Math.atan2(-(cur.aim.x - pos.x), -(cur.aim.z - pos.z)))) < 0.16;
        // (and the muzzle clear of whatever they're behind: nobody fires into their own cover coming up from it)
        const clear = G.Level.los(map, rig.pol.muzzle.x, rig.pol.muzzle.y, rig.pol.muzzle.z, cur.aim.x, cur.aim.y, cur.aim.z);
        const on = clear && facing && kick < 2.5 && e < 6 + (1 - mm) * 45 * 1.1;
        onWait = on ? 0 : onWait + DT;
        if (cool <= 0 && (on || (clear && onWait > 0.8)) && rig.pol.gunAimW > 0.3) fire();
      }
      // (down: the simulated head below 0.75 m, as the gyms count a fall)
      if (rig.mjSim && st.fellT == null && rig.mjSim.data.xpos[rig.mjSim.id.neck * 3 + 1] < 0.75) st.fellT = t;
      targetsUpdate(tgs, DT);
      G.R.update(DT);
      flashUpdate(DT);
      // the camera: over the shoulder walking in; from the side once they're shooting
      if (f % 2 === 0) {
        moveCam(cam, rig, pos, yaw, cur, DT * 2);
        boreLaser(rig, tgs);
        G.R.render();
        await frameOut(seg, k, { t, str, st, rig, load, wdef });
      }
    }
    // tidy away
    if (rig.mjSim) { st.resets = rig.mjSim.resets || 0; st.downHelp = +(rig.mjSim.downHelp || 0).toFixed(1); }
    G.R.dynRoot.remove(rig.root); rig.dispose(); G.BodyPolicy.detach(rig);
    for (const q of tgs) G.R.dynRoot.remove(q.root);
    return st;
  }

  // the camera: behind and over the right shoulder while walking; a three-quarter view from the side while
  // shooting (the arms, the gun and the targets all in frame); kept inside the walls
  function moveCam(cam, rig, pos, yaw, cur, dt) {
    const fx = -Math.sin(yaw), fz = -Math.cos(yaw), rx = Math.cos(yaw), rz = -Math.sin(yaw);
    cam.since = cur ? 0 : (cam.since || 0) + dt; // (stays on the shooter between targets, and while targets are still to come)
    const want = cam.since < 2.5 ? 'side' : 'chase';
    if (want !== cam.mode) { cam.modeT += dt; if (cam.modeT > 0.6) { cam.mode = want; cam.modeT = 0; } } else cam.modeT = 0;
    // anchored on the simulated body (the chest), not where its feet were put: a body that falls is followed down
    const c = rig.mjSim || rig.rd ? rig.chest.getWorldPosition(new T.Vector3()) : new T.Vector3(pos.x, 1.3, pos.z), ch = Math.max(0.35, c.y);
    // behind, over the shoulder; shooting, back and out to whichever side has more room (the shooter in the near
    // third of the frame, arms and gun side on, the targets beyond)
    if (cam.mode === 'side' && cam.side == null) {
      const room = (sd) => G.Level.raycast(map, c.x, 1.3, c.z, rx * sd - fx * 0.8, 0, rz * sd - fz * 0.8, 6).t;
      cam.side = room(1) >= room(-1) ? 1 : -1;
    }
    if (cam.mode === 'chase') cam.side = null;
    const off = cam.mode === 'chase' ? [-2.6, 0.8, 0.45] : [-1.7, 1.55 * cam.side, 0.25 + (ch < 0.9 ? 0.25 : 0)]; // [forward, right, up from the chest]
    const eye = new T.Vector3(c.x, ch, c.z);
    const d = new T.Vector3(fx * off[0] + rx * off[1], off[2], fz * off[0] + rz * off[1]);
    const dl = d.length(); d.normalize();
    const h = G.Level.raycast(map, eye.x, eye.y, eye.z, d.x, d.y, d.z, dl);
    const goal = eye.clone().addScaledVector(d, Math.max(0.5, Math.min(dl, h.t - 0.25)));
    goal.y = Math.max(0.45, goal.y); // (never under the floor, following a body down)
    const look = cur ? eye.clone().lerp(cur.aim, 0.28) : cam.mode === 'side' ? new T.Vector3(c.x + fx * 1.8, ch * 0.9, c.z + fz * 1.8) : new T.Vector3(c.x + fx * 2.5, 1.1, c.z + fz * 2.5);
    if (!cam.pos) { cam.pos = goal.clone(); cam.look.copy(look); }
    cam.pos.lerp(goal, Math.min(1, dt * 3)); cam.look.lerp(look, Math.min(1, dt * 4));
    G.R.camera.position.copy(cam.pos); G.R.camera.lookAt(cam.look);
  }
  // a laser along the simulated bore, from the muzzle to whatever it lands on (the game's weapon laser): where the
  // gun actually points, frame by frame
  function boreLaser(rig, tgs) {
    G.R.tacBegin();
    const k = rig.pol;
    if (k && k.gun && rig.gun && !rig.slung) {
      const from = k.muzzle, dir = k.bore, wall = G.Level.raycast(map, from.x, from.y, from.z, dir.x, dir.y, dir.z, 60);
      ray.set(from, dir); ray.far = wall.t;
      const hit = ray.intersectObjects(tgs.filter((q) => q.up > 0.5).flatMap((q) => q.plates), false)[0];
      G.R.tacLaser(from, hit ? hit.point : from.clone().addScaledVector(dir, wall.t - 0.01), false);
    }
    G.R.tacEnd();
  }
  // a muzzle flash you can see (the game lights the room with G.R.muzzleFlashAt; this is the flame)
  let fl = null;
  function flash(p) {
    if (!fl) { fl = new T.Mesh(new T.SphereGeometry(0.07, 8, 6), new T.MeshBasicMaterial({ color: 0xffd28a, transparent: true, opacity: 0.9, blending: T.AdditiveBlending, depthWrite: false })); G.R.scene.add(fl); }
    fl.position.copy(p); fl.visible = true; fl.userData.t = 0.04; fl.scale.setScalar(0.8 + Math.random() * 0.6);
  }
  function flashUpdate(dt) { if (fl && fl.visible && (fl.userData.t -= dt) <= 0) fl.visible = false; }

  // ---------------------------------------------------------------- the picture: the frame plus captions
  const out = document.getElementById('out'), ctx = out.getContext('2d');
  function compose(seg, k, s) {
    ctx.drawImage(G.R.renderer.domElement, 0, 0, W, H);
    const fade = Math.min(1, s.t / 0.5), tl = s.t < 2.6 ? 1 : Math.max(0, 1 - (s.t - 2.6) / 0.6);
    // a title card for the first seconds
    if (tl > 0) {
      ctx.fillStyle = `rgba(8,9,11,${0.72 * tl})`; ctx.fillRect(0, H - 150, W, 110);
      ctx.fillStyle = `rgba(255,190,90,${tl})`; ctx.font = '600 15px system-ui, sans-serif'; ctx.fillText(`SEGMENT ${k + 1} / ${REEL.length}`, 48, H - 116);
      ctx.fillStyle = `rgba(240,240,236,${tl})`; ctx.font = '700 34px system-ui, sans-serif'; ctx.fillText(seg.title, 48, H - 80);
      ctx.fillStyle = `rgba(200,200,196,${tl})`; ctx.font = '18px system-ui, sans-serif'; ctx.fillText(seg.sub, 48, H - 52);
    }
    // the readout
    const x = W - 330, y = 22;
    ctx.fillStyle = 'rgba(8,9,11,0.66)'; ctx.fillRect(x, y, 308, 168);
    ctx.font = '600 13px system-ui, sans-serif'; ctx.fillStyle = /learned/.test(seg.ctl) ? '#7fd38a' : seg.body === 'mj' ? '#8fb8e8' : '#e6a85a';
    ctx.fillText(seg.ctl === 'learned' ? 'LEARNED BODY CONTROLLER' : seg.ctl === 'mj-learned' ? 'MUJOCO BODY · LEARNED' : seg.body === 'mj' ? `MUJOCO BODY · HAND-TUNED${seg.assist ? ' + HELPER' : ''}` : 'TODAY\'S CONTROLLER (FORMULA AIM)', x + 14, y + 24);
    ctx.font = '14px system-ui, sans-serif'; ctx.fillStyle = '#ddd';
    const kg = s.load.gun + (seg.ctl === 'learned' ? s.load.vest + s.load.helmet : 0);
    const tier = s.str >= 0.7 ? 'strong' : s.str >= 0.4 ? 'weak' : s.str >= 0.3 ? 'one-handed' : 'collapsed';
    ctx.fillText(`strength ${(s.str * 100).toFixed(0)}%  (${tier})`, x + 14, y + 50);
    ctx.fillStyle = '#333'; ctx.fillRect(x + 14, y + 58, 280, 6); ctx.fillStyle = s.str >= 0.4 ? '#7fd38a' : s.str >= 0.3 ? '#e6c25a' : '#e0604a'; ctx.fillRect(x + 14, y + 58, 280 * s.str, 6);
    ctx.fillStyle = '#ddd';
    ctx.fillText(`${s.wdef.name} · ${s.load.gun.toFixed(1)} kg · recoil ${s.wdef.recoil}`, x + 14, y + 86);
    ctx.fillText(`armour ${(s.load.vest + s.load.helmet).toFixed(1)} kg${seg.ctl === 'learned' || seg.body === 'mj' ? '' : ' (not felt today)'}`, x + 14, y + 106);
    const e = s.st.err, avg = s.st.errN ? s.st.errSum / s.st.errN : NaN;
    ctx.fillText(`aim error ${isNaN(e) ? '-' : e.toFixed(1) + '°'}   mean ${isNaN(avg) ? '-' : avg.toFixed(1) + '°'}`, x + 14, y + 130);
    ctx.fillText(`hits ${s.st.hits} / ${s.st.shots} shots${s.st.shots ? `  (${Math.round(100 * s.st.hits / s.st.shots)}%)` : ''}`, x + 14, y + 152);
    void kg;
    if (s.st.event) {
      ctx.font = '800 44px system-ui, sans-serif'; ctx.textAlign = 'center';
      ctx.fillStyle = `rgba(255,${s.st.event.text === 'HIT' ? 70 : 170},60,${Math.min(1, s.st.event.t * 2.5)})`;
      ctx.fillText(s.st.event.text, W / 2, 90); ctx.textAlign = 'left';
    }
    if (fade < 1) { ctx.fillStyle = `rgba(0,0,0,${1 - fade})`; ctx.fillRect(0, 0, W, H); }
  }

  // ---------------------------------------------------------------- run the reel
  const sendFrame = async () => {
    const blob = await new Promise((r) => out.toBlob(r, 'image/jpeg', 0.92));
    await fetch('/rec/frame', { method: 'POST', body: blob });
  };
  async function main() {
    await waitModels();
    buildLevel();
    try {
      const url = Q.get('w') || '/gym/runs/base/bodypolicy.json';
      const j = await (await fetch(url)).json();
      G.BodyPolicy.setNet(j); net = j;
      log(`policy: ${url} ${JSON.stringify(j.meta)}`);
    } catch (e) { log('no policy weights: ' + e.message); }
    const name = Q.get('name') || 'killhouse';
    if (RECORD) await fetch(`/rec/start?name=${encodeURIComponent(name)}&fps=${FPS}`, { method: 'POST' });
    const t0 = performance.now(), results = [];
    let frames = 0;
    if (REEL === SEG_MJ || REEL === SEG_MJL || REEL === STAGE_REEL) { const { default: loader } = await import('/gym/node_modules/@mujoco/mujoco/mujoco.js'); await G.MjSuspect.load(loader); log('mujoco loaded'); }
    if (REEL === SEG_MJL || REEL === STAGE_REEL) { const u = Q.get('mjw') || '/gym/runs/mj/mjpolicy.json', j = await (await fetch(u)).json(); G.MjPolicy.setNet(j); log(`mj policy: ${u} ${JSON.stringify(j.meta)}`); }
    for (let k = 0; k < REEL.length; k++) {
      if (ONLY && !ONLY.includes(k + 1)) continue;
      const seg = REEL[k];
      const st = await runSegment(seg, k, async (sg, kk, s) => {
        compose(sg, kk, s); frames++;
        if (RECORD) await sendFrame();
        else await new Promise((r) => setTimeout(r, 0)); // (not requestAnimationFrame: a hidden pane throttles it)
        if (frames % 30 === 0) status(`segment ${kk + 1}/${REEL.length}  ${s.t.toFixed(1)} s  (${frames} frames, ${((performance.now() - t0) / 1000).toFixed(0)} s)`);
      });
      results.push({ seg: k + 1, title: seg.title, shots: st.shots, hits: st.hits, err: st.errN ? +(st.errSum / st.errN).toFixed(2) : null });
      log(`segment ${k + 1} ${seg.title}: ${seg.body === 'mj' ? (st.fellT == null ? 'stayed up' : `fell at ${st.fellT.toFixed(1)} s`) + ', ' : ''}${st.hits}/${st.shots} hits, mean aim error ${st.errN ? (st.errSum / st.errN).toFixed(1) : '-'} deg${st.resets != null ? `, snap resets ${st.resets}, follow push while down ${st.downHelp} N s` : ''}`);
    }
    if (RECORD) { const r = await (await fetch('/rec/end', { method: 'POST' })).text(); log('recorded ' + r); }
    window.killhouseDone = results;
    log('results ' + JSON.stringify(results));
    status('done');
  }
  // the models (the bundle: the bodies, the guns' packs), as the game waits for them before a level
  async function waitModels() {
    const B = G.Bundles;
    status('loading the models...');
    if (B.state().phase === 'idle' || B.state().phase === 'failed') B.start();
    await new Promise((r) => { const ok = () => B.state().phase !== 'loading' && B.state().phase !== 'idle'; if (ok()) return r(); B.onChange(() => { if (ok()) r(); }); });
    if (B.state().phase !== 'ready') log(`models: the bundle ${B.state().phase}`);
    await Promise.all(G.Humans.ids.map((id) => G.Humans.ensure(id)));
    await G.GunModels.preload(REEL.filter((s) => s.wpn).map((s) => G.Gunsmith.fromCode(s.wpn)));
  }
  main().catch((e) => { log('error ' + e.stack); status('error: ' + e.message); });
}

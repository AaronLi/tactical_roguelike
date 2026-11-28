// A torpedo's blast on the mission's ship (js/spaceserver.ts torpBlast, asked for straight: dbgTblast) against one of her breach
// sites from outside at 700 m/s, and what it did: the cells it tore out, the compartments vented, her people killed and
// stunned, the shrapnel's holes; views from outside before and after, and from inside.
//   node tools/space_shot.mjs "mute&board=medium&seed=3" tools/space_steps/torp_blast.mjs --out <dir> --gpu   (env SITE: which site)
import fs from 'node:fs'; import path from 'node:path';
export default async ({ ev, sleep, log }) => {
  const out = process.argv[process.argv.indexOf('--out') + 1];
  for (let i = 0; i < 40 && await ev(`!!(G.Space.S.ftl || !G.Space.S.hull)`); i++) await sleep(500);
  await sleep(1500);
  const view = async (name, from, at) => {
    const url = await ev(`(() => { const T = THREE, r = G.R.renderer, cam = new T.PerspectiveCamera(55, 16 / 9, 0.1, 4000); G.R.levelRoot.updateMatrixWorld(true); const M = G.R.levelRoot.matrixWorld;
      cam.position.set(${from.join(',')}).applyMatrix4(M); cam.up.set(0, 1, 0).transformDirection(M); cam.lookAt(new T.Vector3(${at.join(',')}).applyMatrix4(M)); cam.updateMatrixWorld(true);
      r.setRenderTarget(null); r.render(G.R.scene, cam); return r.domElement.toDataURL('image/png'); })()`);
    fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(url.split(',')[1], 'base64')); log('wrote ' + name);
  };
  const site = JSON.parse(await ev(`(() => { const map = G.Space.S.map, ss = G.ShipGen.sites(map).filter(s => s.nz !== 0), s = ss[(${+(process.env.SITE || 0)}) % ss.length]; return JSON.stringify({ x: s.x, z: s.z, nx: s.nx, nz: s.nz, n: ss.length }); })()`));
  log('site', JSON.stringify(site));
  const P = [site.x + site.nx * 2.5, 1.6, site.z + site.nz * 2.5], V = [-site.nx * 700, -20, -site.nz * 700];
  const out1 = [site.x + site.nx * 22 + 9, 7, site.z + site.nz * 22], in1 = [site.x - site.nx * 9 + 3, 1.7, site.z - site.nz * 9];
  const stat = `JSON.stringify((() => { const S = G.Space.S, map = S.map, es = [...G.Views.enemies.values()]; return { blasts: (map.sp.blasts || []).length, seals: (map.sp.blastSeal || []).length, alive: es.filter(e => e.alive).length, n: es.length, holes: map.dmg ? map.dmg.holes.length : 0, frag: G.Me.fragLogs.slice(-1)[0] || null, hullHoles: S.hull.holes.length, vac: S.state && S.state.vac }; })())`;
  log('before', await ev(stat));
  await view('out_before', out1, [site.x, 1.5, site.z]);
  await view('in_before', in1, [site.x, 1.5, site.z]);
  await ev(`(() => { window.__fe = []; const f0 = G.HUD.feed; G.HUD.feed = function (m, ...r) { window.__fe.push(m.replace(/<[^>]+>/g, '')); return f0.call(this, m, ...r); }; window.__tb = null; const o0 = G.Space.onMsg; G.Space.onMsg = function (m) { if (m && m.t === "dbgTb") window.__tb = m.r; return o0.call(this, m); }; G.Net.toHost({ t: 'dbgTblast', at: ${JSON.stringify(P)}, v: ${JSON.stringify(V)} }); return 1; })()`);
  await sleep(250); await view('out_boom', out1, [site.x, 1.5, site.z]);
  await sleep(3750);
  log('after', await ev(stat));
  log('feed', await ev(`JSON.stringify(window.__fe)`), 'host:', await ev('window.__tb'));
  await view('out_after', out1, [site.x, 1.5, site.z]);
  await view('in_after', in1, [site.x, 1.5, site.z]);
  const rc = JSON.parse(await ev(`(() => { const map = G.Space.S.map, TS = G.Level.TS, ri = G.ShipGen.roomAt(map, ${site.x}, ${site.z} - ${site.nz} * 2), rm = map.rooms[ri]; return JSON.stringify({ x: (rm.x + rm.w / 2) * TS, z: (rm.z + rm.h / 2) * TS, w: rm.w * TS, h: rm.h * TS }); })()`));
  log('room', JSON.stringify(rc));
  await view('in_room', [rc.x + 1.5, 1.7, site.z - site.nz * Math.max(3, rc.h * 0.9)], [site.x, 1.4, site.z]);
  await view('in_room2', [rc.x - rc.w * 0.3, 2.2, rc.z], [site.x + 1, 1.2, site.z]);
};

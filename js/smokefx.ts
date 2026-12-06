'use strict';
import { MatKind } from './matkind.js';
import { makeSmoke } from './smoke.js';
import { LightGrid } from './lightgrid.js';
import { R } from './render.js';
import { Audio } from './audio.js';
// Smoke grenades' clouds on this screen (js/smoke.ts: the same model the host's suspects see by, here on this screen's own clock). Each
// cloud is soft puffs, LAYERS of them over each cell of floor it's reached (floor to ceiling), turned to face the camera, as thick as the
// smoke there and lit as the light grid lights that cell (a cloud in a dark room is dark); and with the camera inside it, the screen's veiled
// as thickly as the smoke round the eye.
//   add(map, p)          a cloud from p, from now (the thrower's own as it goes off, js/player.ts smokeOff; the others' from the host, js/game.ts)
//   update(map, camera)  each frame, before it's drawn
//   clear()              the level's gone
//   S                    the clouds themselves (S.density, S.vis: what this screen's smoke is like where)
export const SmokeFx = (() => {
  const T = THREE, S = makeSmoke(), LAYERS = [0.5, 1.35, 2.25], PUFF = 1.45, ALPHA = 0.62, OUT = 1.1, VEIL = 0.35, SEE_IN = 2.2; // (SEE_IN: how far you see in thick smoke, m: the scene's fog pulled in to it)
  const t0 = performance.now();
  const clock = () => (performance.now() - t0) / 1000;
  let tex: THREE.Texture | null = null, veil: HTMLDivElement | null = null, lastMap: LvMap | null = null;
  let fog0: { near: number; far: number; color: THREE.Color } | null = null; // (the scene's own fog, while it's pulled in round you: put back as you come out)
  interface Draw { mesh: THREE.InstancedMesh; alpha: THREE.InstancedBufferAttribute; ver: number; light: Float32Array } // (light: by the level's cell, NaN till looked at)
  const draws = new Map<number, Draw>();
  function puffTex() {
    if (tex) return tex;
    const c = document.createElement('canvas'); c.width = c.height = 128; const g = c.getContext('2d')!;
    const gr = g.createRadialGradient(64, 64, 0, 64, 64, 64); gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.45, 'rgba(255,255,255,0.6)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = gr; g.fillRect(0, 0, 128, 128);
    // (a little lumpiness in it, so overlapping puffs don't read as discs)
    g.globalCompositeOperation = 'destination-out';
    let s = 7; const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < 40; i++) { const x = 20 + rnd() * 88, y = 20 + rnd() * 88, r = 6 + rnd() * 14, q = g.createRadialGradient(x, y, 0, x, y, r); q.addColorStop(0, 'rgba(0,0,0,0.35)'); q.addColorStop(1, 'rgba(0,0,0,0)'); g.fillStyle = q; g.fillRect(x - r, y - r, r * 2, r * 2); }
    tex = new T.CanvasTexture(c); tex.colorSpace = T.SRGBColorSpace;
    return tex;
  }
  MatKind.define('smokePuff', { patch: (sh) => { // (js/matkind.ts)
    sh.vertexShader = 'attribute float aAlpha;\nvarying float vAlpha;\n' + sh.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvAlpha = aAlpha;');
    sh.fragmentShader = 'varying float vAlpha;\n' + sh.fragmentShader.replace('#include <alphamap_fragment>', '#include <alphamap_fragment>\ndiffuseColor.a *= vAlpha;');
  } });
  function make(): Draw {
    const n = Math.ceil(S.C.CELLS * 1.6 + 4) * LAYERS.length, geo = new T.PlaneGeometry(1, 1);
    const alpha = new T.InstancedBufferAttribute(new Float32Array(n), 1); alpha.setUsage(T.DynamicDrawUsage); geo.setAttribute('aAlpha', alpha);
    const mat = new T.MeshBasicMaterial({ map: puffTex(), color: 0xd9d8d4, transparent: true, depthWrite: false, fog: false });
    MatKind.set(mat, 'smokePuff');
    const mesh = new T.InstancedMesh(geo, mat, n); mesh.instanceMatrix.setUsage(T.DynamicDrawUsage); mesh.frustumCulled = false; mesh.renderOrder = 4; mesh.count = 0;
    mesh.setColorAt(0, new T.Color(1, 1, 1)); mesh.instanceColor!.setUsage(T.DynamicDrawUsage);
    mesh.userData.prof = 'smoke';
    R.scene.add(mesh);
    return { mesh, alpha, ver: -1, light: new Float32Array(0) };
  }
  function drop(id: number) { const d = draws.get(id); if (!d) return; R.scene.remove(d.mesh); d.mesh.geometry.dispose(); (d.mesh.material as THREE.Material).dispose(); d.mesh.dispose(); draws.delete(id); }
  function add(map: LvMap, p: THREE.Vector3) { if (map !== lastMap) clear(); lastMap = map; S.add(map, p.x, p.y, p.z, clock()); Audio.smokeHiss(R.camera.position.distanceTo(p), S.C.GROW + 1); }
  // (a fixed scatter for the k-th cell's j-th puff: where in its cell, a turn, a size)
  const hash = (k: number, j: number, s: number) => { const x = Math.sin(k * 127.1 + j * 311.7 + s * 74.7) * 43758.5453; return x - Math.floor(x); };
  const m4 = new T.Matrix4(), q = new T.Quaternion(), qz = new T.Quaternion(), zAx = new T.Vector3(0, 0, 1), pos = new T.Vector3(), sc = new T.Vector3(), col = new T.Color(), lc = new T.Color();
  // (one puff always in the scene, too small to see: its shader's built with the level's, under the loading screen, not on the frame the
  // first smoke grenade goes off: js/render.ts warmup, as a thermobaric's fireball)
  let warm: Draw | null = null;
  function update(map: LvMap | null, camera: THREE.Camera) {
    if (!warm) { warm = make(); warm.mesh.setMatrixAt(0, new T.Matrix4().makeScale(1e-4, 1e-4, 1e-4)); warm.alpha.setX(0, 0); warm.mesh.count = 1; }
    if (map !== lastMap) { clear(); lastMap = map; if (map && (R.renderer as any).compileAsync) (R.renderer as any).compileAsync(warm.mesh, camera, R.scene).catch(() => {}); } // (and built now for this level's lights, in the background, in case the warm-up had already looked over the scene)
    if (!map || (!S.count && !draws.size)) { if (veil) veil.style.opacity = '0'; unfog(); return; }
    S.step(clock());
    const TS = 2 / 3, live = new Set<number>();
    camera.getWorldQuaternion(q);
    S.each((c) => {
      live.add(c.id);
      const d = draws.get(c.id) || (draws.set(c.id, make()), draws.get(c.id)!);
      const W = c.map.W;
      if (d.light.length !== W * c.map.H) d.light = new Float32Array(W * c.map.H).fill(NaN);
      // (a cell's light: the light grid at it, its brightness as a lit room's is 1; looked at once, as the cloud first reaches it)
      const lightOf = (i: number) => { let v = d.light[i]; if (v === v) return v; if (!LightGrid.built) v = 1; else { LightGrid.at((i % W + 0.5) * TS, c.fy + 1.4, (((i / W) | 0) + 0.5) * TS, lc, 0.5); v = Math.min(1, Math.max(0.1, (lc.r + lc.g + lc.b) / 3 / 0.15)); } return (d.light[i] = v); };
      const cap = d.alpha.count; let n = 0;
      for (const i of c.cells) {
        const dens = c.k(i); if (dens <= 0.01) continue;
        const cx = (i % W + 0.5) * TS, cz = (((i / W) | 0) + 0.5) * TS, fr = c.from[i], first = fr === i;
        // (where its smoke came from: the neighbour's cell it flowed on from, the grenade itself for the first)
        const fx = first ? c.x : (fr % W + 0.5) * TS, fz = first ? c.z : (((fr / W) | 0) + 0.5) * TS;
        for (let j = 0; j < LAYERS.length && n < cap; j++) {
          const h1 = hash(i, j, 1), h2 = hash(i, j, 2), h3 = hash(i, j, 3);
          // (each puff drifts on in from where its smoke came from, over OUT s from when it got there, growing as it goes)
          const f = Math.min(1, Math.max(0, (c.now - c.arr[i] + 0.25 * h2) / OUT)), e = 1 - (1 - f) ** 3;
          const px = cx + (h1 - 0.5) * TS * 0.9, py = c.fy + LAYERS[j] + (h2 - 0.5) * 0.35 + Math.sin(c.age * 0.4 + h3 * 6) * 0.06, pz = cz + (h3 - 0.5) * TS * 0.9;
          const sy = first ? c.y + 0.15 : py;
          pos.set(fx + (px - fx) * e, sy + (py - sy) * e, fz + (pz - fz) * e);
          const s = PUFF * (0.8 + 0.4 * h2) * (0.7 + 0.3 * Math.min(1, dens * 1.4)) * (1 + 0.15 * Math.min(1, c.age / 20)) * (first ? 0.3 + 0.7 * e : 0.6 + 0.4 * e); // (spreading a little as it hangs)
          qz.setFromAxisAngle(zAx, h1 * 6.283 + c.age * 0.06 * (h3 - 0.5)); sc.set(s, s, s);
          m4.compose(pos, q.clone().multiply(qz), sc); d.mesh.setMatrixAt(n, m4);
          const l = lightOf(i); col.setRGB(l, l, l); d.mesh.setColorAt(n, col);
          d.alpha.setX(n, ALPHA * Math.min(1, dens) * (j === 2 ? 0.85 : 1));
          n++;
        }
      }
      d.mesh.count = n; d.mesh.instanceMatrix.needsUpdate = true; if (d.mesh.instanceColor) d.mesh.instanceColor.needsUpdate = true; d.alpha.needsUpdate = true;
    });
    for (const id of [...draws.keys()]) if (!live.has(id)) drop(id);
    // the camera in it: the picture veiled as thickly as the smoke at the eye
    const cp = camera.getWorldPosition(pos), k = S.density(cp.x, cp.y, cp.z);
    if (!veil) { veil = document.createElement('div'); veil.id = 'smokeVeil'; Object.assign(veil.style, { position: 'fixed', inset: '0', pointerEvents: 'none', background: 'radial-gradient(ellipse at center, rgba(200,199,195,0.88) 0%, rgba(178,177,173,1) 75%)', opacity: '0', transition: 'opacity 0.25s linear' }); const cv = R.renderer.domElement; cv.parentNode!.insertBefore(veil, cv.nextSibling); }
    const l = LightGrid.built ? (LightGrid.at(cp.x, cp.y, cp.z, lc, 0.5), Math.min(1, Math.max(0.12, (lc.r + lc.g + lc.b) / 3 / 0.15))) : 1;
    veil.style.opacity = (VEIL * Math.min(1, k)).toFixed(3); veil.style.filter = `brightness(${l.toFixed(2)})`;
    // (and the fog: in thick smoke you see SEE_IN metres, thinner smoke further; its colour the smoke's, as lit where you are)
    const fog = R.scene.fog as THREE.Fog | null;
    if (fog) {
      if (k > 0.02) {
        if (!fog0) fog0 = { near: fog.near, far: fog.far, color: fog.color.clone() };
        const kk = Math.min(1, k), far = SEE_IN / Math.max(0.08, kk);
        fog.near = Math.min(fog0.near, 0.2); fog.far = Math.min(fog0.far, far + (fog0.far - far) * (1 - kk) ** 3);
        fog.color.setRGB(0.6 * l, 0.6 * l, 0.59 * l, T.SRGBColorSpace).lerp(fog0.color, (1 - kk) ** 2);
      } else unfog();
    }
  }
  function unfog() { const fog = R.scene.fog as THREE.Fog | null; if (fog && fog0) { fog.near = fog0.near; fog.far = fog0.far; fog.color.copy(fog0.color); } fog0 = null; }
  function clear() { unfog(); S.clear(); for (const id of [...draws.keys()]) drop(id); if (veil) veil.style.opacity = '0'; }
  return { S, add, update, clear };
})();

'use strict';
import { Audio } from './audio.js';
import { AudioEnv } from './audioenv.js';
import { Barks, type Bark } from './barks.js';
// The NPCs' callouts heard (docs/npc-audio-cues.md): the server's 'bark' (js/barksv.ts: who, what kind, the line's words and
// phonemes, whether it's by radio) said in the speaker's voice (js/barks.ts voxOf: their body's, their faction's accent, a question
// asked as one), rendered in a worker (js/voiceworker.ts) and kept (the same man says the same line the same way: rendered once),
// then played from where he is through the game's own 3D sound (js/audio.ts route: panned round you, quieter and duller with
// distance, through the rooms between, in his room's echo). A radio call from a man on your side (r) is in your ear, over the
// walkie-talkie, and heard in the air as well when he's near.
export const BarkPlay = (() => {
  const VOL = 0.5, RADIO_VOL = 0.3, NEAR_AIR = 20, KEEP = 160, STALE = 3, WORKERS = 2; // (a line rendered too late to be what he's saying now is dropped; two workers, so a burst of callouts isn't queued behind one)
  const ws: Worker[] = []; let failed = false, nid = 0, rr = 0;
  const wait = new Map<number, (r: { x?: Float32Array; sr?: number; err?: string }) => void>();
  const cache = new Map<string, Promise<AudioBuffer | null>>();
  const stats = { said: 0, rendered: 0, cached: 0, dropped: 0, errors: 0, lastMs: 0, maxMs: 0 };
  function worker(): Worker | null {
    if (failed) return null;
    if (ws.length < WORKERS) {
      try {
        const w = new Worker('dist/js/voiceworker.js', { type: 'module' });
        w.onmessage = (e) => { const m = e.data; const f = m && wait.get(m.id); if (f) { wait.delete(m.id); f(m); } };
        w.onerror = () => { failed = true; for (const f of wait.values()) f({ err: 'worker' }); wait.clear(); ws.length = 0; };
        ws.push(w);
      } catch (e) { if (!ws.length) { failed = true; return null; } }
    }
    return ws[rr++ % ws.length];
  }
  // the line in that voice, rendered once (the newest kept: a few minutes of a fight's worth)
  function line(key: string, ph: string, vox: any, radio: boolean, seed: number): Promise<AudioBuffer | null> {
    const got = cache.get(key); if (got) { cache.delete(key); cache.set(key, got); stats.cached++; return got; }
    const W = worker(); if (!W || !Audio.ctx) return Promise.resolve(null);
    const id = ++nid, t0 = performance.now(), p = new Promise<AudioBuffer | null>((res) => {
      wait.set(id, (r) => {
        stats.lastMs = Math.round(performance.now() - t0); stats.maxMs = Math.max(stats.maxMs, stats.lastMs);
        if (!r.x || !Audio.ctx) { stats.errors++; cache.delete(key); res(null); return; }
        const b = Audio.ctx.createBuffer(1, r.x.length, r.sr!); b.copyToChannel(r.x as Float32Array<ArrayBuffer>, 0); stats.rendered++; res(b);
      });
      W.postMessage({ t: 'say', id, ph, vox, radio, seed });
    });
    cache.set(key, p); if (cache.size > KEEP) cache.delete(cache.keys().next().value!);
    return p;
  }
  function play(b: AudioBuffer, at: { x: number; y: number; z: number } | null, vol: number) {
    const c = Audio.ctx, s = c.createBufferSource(); s.buffer = b;
    const cam = AudioEnv.R && AudioEnv.R.camera && AudioEnv.R.camera.position;
    const d = at && cam ? Math.hypot(at.x - cam.x, at.y - cam.y, at.z - cam.z) : 0;
    Audio.route(s, at, vol * Audio.far(d), vol * Audio.NEAR_PLACED);
    s.start();
    return d;
  }
  // m: the server's bark; posOf: where the speaker is now (his feet: the voice from his head)
  function say(m: any, posOf: () => { x: number; y: number; z: number } | null) {
    if (!Audio.ctx || !m || typeof m.ph !== 'string') return;
    const b: Bark = { t: 0, e: m.e, kind: m.k, text: String(m.x || ''), ph: m.ph, radio: !!m.r, loud: !!m.l, fac: m.f === 'sec' ? 'sec' : 'pir' };
    const vox = Barks.voxOf(b), t0 = performance.now(), key = `${m.e}|${m.ph}|${b.loud ? 1 : 0}|${vox.tune || ''}`, shout = b.loud ? 1 : 0.7;
    const head = () => { const p = posOf(); return p ? { x: p.x, y: p.y + 1.55, z: p.z } : null; };
    const late = () => performance.now() - t0 > STALE * 1000;
    stats.said++;
    if (b.radio) {
      line(key + '|r', b.ph, vox, true, m.e).then((ab) => { if (!ab || late()) { stats.dropped++; return; } play(ab, null, RADIO_VOL); });
      const at = head(), cam = AudioEnv.R && AudioEnv.R.camera && AudioEnv.R.camera.position;
      if (at && cam && Math.hypot(at.x - cam.x, at.z - cam.z) < NEAR_AIR) line(key, b.ph, vox, false, m.e).then((ab) => { if (ab && !late()) play(ab, head(), VOL * 0.8 * shout); });
      return;
    }
    line(key, b.ph, vox, false, m.e).then((ab) => { if (!ab || late()) { stats.dropped++; return; } play(ab, head(), VOL * shout); });
  }
  // the workers up and their code compiled before anyone speaks (at a level's start: done at the first callout, while the level
  // was still loading, the first lines took over 2 s and were dropped as late)
  function warm() { for (let i = 0; i < WORKERS; i++) { const W = worker(); if (W) W.postMessage({ t: 'say', id: -1, ph: "'a:0.05", vox: {}, radio: false }); } }
  // (and as soon as the page has loaded: the workers' code fetched before a level's downloads queue in front of it. Made at the
  // level's start, a worker waited behind them and answered its first line 50 s late)
  if (typeof window !== 'undefined' && typeof Worker !== 'undefined') { if (document.readyState === 'complete') setTimeout(warm, 0); else window.addEventListener('load', () => setTimeout(warm, 0), { once: true }); }
  return { say, warm, stats };
})();

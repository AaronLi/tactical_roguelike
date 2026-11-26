// The NPC voice (js/voice.ts, docs/npc-voice.md) in node: its phonemes rendered to WAVs, and its vowels measured.
//   node tools/voice_render.mjs [--out dir] [--pitch 105] [--tense 0.6]    every vowel held, every consonant between two a's (a p a,
//                                                                          a s a, ...): <out>/<name>.wav, all of them one after another in
//                                                                          <out>/all.wav, and a spectrogram of each (<name>.png, by ffmpeg)
//   node tools/voice_render.mjs --say "h E l o"                            one utterance (space-separated phonemes, ' before a stressed vowel): <out>/say.wav
//   --timing phoneme                                                       each sound its table length (the default, syllable: every syllable the same time)
//   --radio                                                                over a walkie-talkie (Voice.radio)
//   --rules "[n+coda+final] x3; aI [m] min0.09"                        timing rules on top of js/voice.ts RULES (; between them)
//   --accent southern                                                      in an accent (js/voice.ts ACCENTS: general, southern)
//   node tools/voice_render.mjs --formants                                 each vowel's resonances against the men's measured means
//   node tools/voice_render.mjs --fit                                      search the tongue and lips for each vowel's formants (paste into js/voice.ts PH)
// Run tsc first (it reads dist/js/voice.js).
import fs from 'node:fs'; import path from 'node:path'; import { spawnSync } from 'node:child_process';
import { Voice } from '../dist/js/voice.js';
const argv = process.argv.slice(2), arg = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);
const out = arg('--out', 'scratch/voice'), opts = { pitch: +arg('--pitch', 90), size: +arg('--size', 1.05), tense: +arg('--tense', 0.8), rate: +arg('--rate', 1.7), accent: arg('--accent', 'general'), timing: arg('--timing', 'syllable'), rules: Voice.rulesFrom((arg('--rules', '') || '').split(';').join('\n')) };
// Hillenbrand, Getty, Clark & Wheeler (1995), the men's means: F1, F2, F3 (Hz); the schwa a usual middle
const HILL = { i: [342, 2322, 3000], I: [427, 2034, 2684], e: [476, 2089, 2691], E: [580, 1799, 2605], ae: [588, 1952, 2601], a: [768, 1333, 2522], O: [652, 997, 2538], o: [497, 910, 2459], U: [469, 1122, 2434], u: [378, 997, 2343], V: [623, 1200, 2550], 3: [474, 1379, 1710], '@': [500, 1500, 2500] };
const LIPS = { u: [0.3, 0.7], U: [0.5, 0.9], o: [0.4, 0.8], O: [0.6, 1.0], 3: [0.6, 1.0] };
const bark = (f) => 13 * Math.atan(0.00076 * f) + 3.5 * Math.atan((f / 7500) ** 2);
const three = (pk) => pk.filter((f) => f > 180).slice(0, 3);
const err = (got, want) => [1, 1, 0.35].reduce((s, w, k) => s + w * (got[k] == null ? 9 : (bark(got[k]) - bark(want[k])) ** 2), 0);

function wav(file, x, sr) {
  const b = Buffer.alloc(44 + x.length * 2), s = (o, t) => b.write(t, o, 'ascii');
  s(0, 'RIFF'); b.writeUInt32LE(36 + x.length * 2, 4); s(8, 'WAVEfmt '); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); s(36, 'data'); b.writeUInt32LE(x.length * 2, 40);
  for (let i = 0; i < x.length; i++) b.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(x[i] * 32767))), 44 + i * 2);
  fs.writeFileSync(file, b);
}
const spectro = (w, png) => spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', w, '-lavfi', 'showspectrumpic=s=900x400:legend=1:scale=log:fscale=lin:stop=8000', png]);

if (argv.includes('--formants') || argv.includes('--fit')) {
  const fit = argv.includes('--fit');
  console.log('vowel  ti    td    lip    F1    F2    F3      want F1   F2   F3    err');
  for (const v of Voice.VOWELS) {
    const P = Voice.PH[v], want = HILL[v]; if (!want) continue; // (the diphthongs: glides, no one target)
    let best = { ti: P.ti, td: P.td, lip: P.lip, e: 1e9, f: [] };
    // (held to shapes a mouth makes: the tongue's hump at ti, a gap no wider than the tract (td <= 1.5, or the hump is a hollow and
    // the search finds the same sound with the tongue somewhere else); the rounded vowels' lips rounded, the rest spread; the r-coloured
    // vowel with the tip curled up behind the ridge, as r is)
    const [l0, l1] = LIPS[v] || [1.0, 1.6], cc = v === '3' ? P.c : null;
    const tryAt = (ti, td, lip) => { if (td < 0.2 || td > 1.5 || lip < l0 - 1e-6 || lip > l1 + 1e-6 || ti < 11 || ti > 31) return; const f = three(Voice.formants(ti, td, lip, 48000, 2048, 0, cc, { sub: v === '3' ? 1 : 0 })), e = err(f, want); if (e < best.e) best = { ti, td, lip, e, f }; };
    tryAt(P.ti, P.td, P.lip);
    if (fit) {
      for (let ti = 11; ti <= 31; ti += 1) for (let td = 0.25; td <= 1.5; td += 0.125) for (let lip = l0; lip <= l1 + 1e-6; lip += (l1 - l0) / 4) tryAt(ti, +td.toFixed(3), +lip.toFixed(3));
      const b0 = { ...best };
      for (let ti = b0.ti - 1; ti <= b0.ti + 1; ti += 0.25) for (let td = b0.td - 0.125; td <= b0.td + 0.125; td += 0.025) for (let lip = b0.lip - 0.1; lip <= b0.lip + 0.1; lip += 0.05) tryAt(+ti.toFixed(2), +td.toFixed(3), +lip.toFixed(2));
    }
    const f = best.f.map((x) => String(Math.round(x)).padStart(5));
    console.log(`${v.padEnd(5)} ${String(best.ti).padEnd(5)} ${String(best.td).padEnd(5)} ${String(best.lip).padEnd(5)} ${f.join(' ')}      ${want.map((x) => String(x).padStart(4)).join(' ')}   ${best.e.toFixed(2)}`);
  }
  process.exit(0);
}
fs.mkdirSync(out, { recursive: true });
if (argv.includes('--say')) {
  const r = Voice.render(arg('--say', 'a'), opts), f = path.join(out, 'say.wav'), x = argv.includes('--radio') ? Voice.radio(r.samples, r.sr) : r.samples; wav(f, x, r.sr); spectro(f, path.join(out, 'say.png'));
  console.log(f, (x.length / r.sr).toFixed(2) + ' s');
  process.exit(0);
}
// every phoneme: the vowels held, the consonants between a's
const items = [];
for (const v of Voice.VOWELS) items.push([v, [[v, 0.55]]]);
for (const [c, P] of Object.entries(Voice.PH)) if (P.kind !== 'vowel') items.push(['a' + c + 'a', [['a', 0.28], c, ['a', 0.3]]]);
// (file names: the case-insensitive disk can't tell E from e, so the capitals by name)
const SAFE = { I: 'ih', E: 'eh', O: 'aw', U: 'oo', V: 'uh', '3': 'er', '@': 'schwa', T: 'th', D: 'dh', S: 'sh', Z: 'zh', N: 'ng' }, names = items.map((x) => x[0]);
const all = [], gap = new Float32Array(Math.round(0.25 * 48000));
for (const [name, seq] of items) {
  const r = Voice.render(seq, opts), f = path.join(out, String(names.indexOf(name)).padStart(2, '0') + '-' + name.replace(/[A-Z@3]/g, (ch) => SAFE[ch]) + '.wav');
  if (r.samples.some((x) => !Number.isFinite(x))) { console.log(name + ': NOT FINITE'); continue; }
  wav(f, r.samples, r.sr); spectro(f, f.replace(/\.wav$/, '.png'));
  all.push(r.samples, gap);
}
const n = all.reduce((s, a) => s + a.length, 0), cat = new Float32Array(n); let o = 0; for (const a of all) { cat.set(a, o); o += a.length; }
wav(path.join(out, 'all.wav'), cat, 48000);
console.log(`${items.length} phonemes in ${out} (all.wav: ${(n / 48000).toFixed(1)} s)`);

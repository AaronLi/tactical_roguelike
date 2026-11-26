'use strict';
// A voice for the NPCs, synthesized from a model of the throat and mouth, the way Pink Trombone does it (a physical
// model, no recordings). Built a step at a time: one voice, and its phonemes first (docs/npc-voice.md); words and the
// barks (docs/npc-audio-cues.md) come after.
//
// The model:
//   the glottis   a train of glottal pulses (the Liljencrants-Fant model: the shape of one pulse of air through the vocal folds,
//                 its slope set by how tense the voice is), at the voice's pitch with a little wobble, plus breath
//                 noise (aspiration) for an h or a breathy voice
//   the tract     a tube from the glottis to the lips, 44 segments each with its own diameter, waves running both
//                 ways and scattering where the diameter changes (Kelly-Lochbaum). The shape: the tongue's body
//                 (where along the tract it's highest, and how close to the roof of the mouth), the lips, and a
//                 constriction where a consonant closes or narrows it (the lips, the teeth, the ridge behind them,
//                 the palate, the velum)
//   the nose      a second tube off the tract at the velum, open (m, n, ng) or shut
//   turbulence    noise where the air's forced through a narrow gap (s, sh, f), and a burst where a closure opens
//                 (p, t, k)
// The tract runs two steps per output sample (a 48 kHz output: 96,000 steps a second; 44 segments make a tract
// about 16 cm long, a man's). It's plain arithmetic, no Web Audio: render() fills a Float32Array, so the same
// code runs in the page (voice.html plays it) and in node (tools/voice_render.mjs writes WAVs, and measures it).
export type Place = 'lips' | 'labiodental' | 'dental' | 'alveolar' | 'postalveolar' | 'palatal' | 'velar';
// A target shape and sound source for a phoneme. A consonant leaves out the tongue's body (ti, td), and takes it from
// the vowel next to it: its neighbours colour it, as they do in speech (coarticulation).
export interface Pose {
  ti?: number; td?: number; // the tongue's body: its highest point (segment, 12 back .. 30 front) and the gap to the roof of the mouth there (diameter, cm)
  lip?: number;             // the lips' opening (diameter, cm: 0 closed, about 1.5 spread)
  vel?: number;             // the velum: 0 shut, 1 open (the nose)
  c?: [Place, number] | null; // a constriction: where, and the gap left (0: shut)
  voice?: number;           // voicing, 0..1
  asp?: number;             // breath noise at the glottis, 0..1
  fric?: number;            // how much a narrow gap hisses, 0..1 (scales the turbulence)
  burst?: number;           // a stop: the burst when it opens
  vot?: number;             // a voiceless stop: seconds of breath before the voice comes in after the release
}
// contour: the pitch over the utterance instead of its usual falling line and stresses, [share of the way through, times the pitch] points
// (a yell's rise and break, a moan's sag); amp: its loudness the same way; breath: how much air's in the voice (1 as it is)
// a timing rule (Voice.RULES, in voice.ts's plan): which sound, picked out by a pattern, and what's done to its length
export type Rule = { when: string; x?: number; min?: number; to?: string; why?: string }; // to: the sound said instead (phonemes, space-separated; '' drops it)
export interface VoiceOpts { rules?: Rule[]; baseRules?: Rule[]; loss?: [number, number][]; contour?: [number, number][]; amp?: [number, number][]; breath?: number; timing?: 'syllable' | 'phoneme'; sr?: number; size?: number; pitch?: number; tense?: number; loud?: number; seed?: number; rate?: number; accent?: string; } // rate: how fast it's said (1: a syllable 0.25 s; default 1.7, about 0.15 s: fast, clipped)
export const Voice = (() => {
  const N = 44, NOSE = 28, NOSE_AT = 17, NOSE_GAIN = 2.5; // tract segments, nose segments, where the nose branches off; the nostrils' sound against the lips' (at 1 an m or n was 13-15 dB under the vowel and lost in "I'm pinned"; 2.5: about 9)
  // the voice softened above about 5 kHz before it enters the tract (a lowpass on the glottis only, so an s keeps its hiss): the tract's
  // losses rise with frequency and a flat FADE has none of that, so every resonance up to 20 kHz rang as sharp as F1 and a held
  // vowel buzzed like a sawtooth (4-13 kHz nearly level, -33 to -37 dB; now -36, -40, -50). loss: [[Hz, Q], ...], [] for none
  const SOFT: [number, number][] = [[5000, 0.707]];
  const LIP0 = 40; // the lips: the last 4 segments
  const PLACE: Record<Place, [number, number]> = { // where along the tract, and how wide the constriction is (segments)
    lips: [42, 1.6], labiodental: [42, 1.2], dental: [39, 1.1], alveolar: [37, 1.3], postalveolar: [35, 1.8], palatal: [30, 2.6], velar: [24, 2.6],
  };
  // ---- the phonemes (an IPA-ish key: ascii for the awkward ones)
  //   vowels   i (heed) I (hid) e (hayed) E (head) ae (had) a (hod) O (hawed) o (hoed) U (hood) u (who'd) V (hud) @ (the schwa) 3 (heard)
  //   stops    p b t d k g     nasals  m n N (ng)     fricatives  f v T (thin) D (this) s z S (sh) Z (measure) h
  //   approximants  w j (yes) l r
  // The vowels' tongue and lips are fitted to a man's measured formants (tools/voice_render.mjs --fit: Hillenbrand et
  // al. 1995, the men's means), so they sound like the vowels they're named for.
  const V = (ti: number, td: number, lip: number): Pose => ({ ti, td, lip, vel: 0, c: null, voice: 1, asp: 0, fric: 0 });
  const PH: Record<string, Pose & { dur: number; kind: 'vowel' | 'stop' | 'nasal' | 'fric' | 'approx' }> = {
    i: { ...V(30.25, 0.7, 1.2), dur: 0.16, kind: 'vowel' },
    I: { ...V(30.25, 0.925, 1.05), dur: 0.12, kind: 'vowel' },
    e: { ...V(29.75, 1, 1.25), dur: 0.15, kind: 'vowel' },
    E: { ...V(27.25, 1.375, 1.25), dur: 0.13, kind: 'vowel' },
    ae: { ...V(28, 1.275, 1.5), dur: 0.17, kind: 'vowel' },
    a: { ...V(13, 0.775, 1.6), dur: 0.17, kind: 'vowel' },
    O: { ...V(14.75, 0.6, 1), dur: 0.17, kind: 'vowel' },
    o: { ...V(16.75, 0.575, 0.8), dur: 0.15, kind: 'vowel' },
    U: { ...V(11.5, 0.425, 0.9), dur: 0.12, kind: 'vowel' },
    u: { ...V(16.75, 0.675, 0.6), dur: 0.15, kind: 'vowel' },
    V: { ...V(11, 0.375, 1.5), dur: 0.12, kind: 'vowel' },
    '@': { ...V(11, 0.85, 1), dur: 0.08, kind: 'vowel' },
    '3': { ...V(11.75, 0.525, 1), c: ['postalveolar', 0.45], dur: 0.15, kind: 'vowel' },
    p: { lip: 0, voice: 0, asp: 0, fric: 0.4, burst: 0.9, vot: 0.05, dur: 0.08, kind: 'stop' },
    b: { lip: 0, voice: 0.6, asp: 0, fric: 0.3, burst: 0.5, dur: 0.07, kind: 'stop' },
    t: { c: ['alveolar', 0], voice: 0, fric: 0.6, burst: 1, vot: 0.06, dur: 0.07, kind: 'stop' },
    d: { c: ['alveolar', 0], voice: 0.6, fric: 0.4, burst: 0.6, dur: 0.06, kind: 'stop' },
    k: { ti: 24, td: 0.9, c: ['velar', 0], voice: 0, fric: 0.6, burst: 1, vot: 0.07, dur: 0.08, kind: 'stop' },
    g: { ti: 24, td: 0.9, c: ['velar', 0], voice: 0.6, fric: 0.4, burst: 0.6, dur: 0.07, kind: 'stop' },
    m: { lip: 0, vel: 1, voice: 1, dur: 0.08, kind: 'nasal' },
    n: { c: ['alveolar', 0], vel: 1, voice: 1, dur: 0.07, kind: 'nasal' },
    N: { ti: 24, td: 0.9, c: ['velar', 0], vel: 1, voice: 1, dur: 0.08, kind: 'nasal' },
    f: { lip: 0.22, c: ['labiodental', 0.22], voice: 0, fric: 0.35, dur: 0.11, kind: 'fric' },
    v: { lip: 0.25, c: ['labiodental', 0.25], voice: 1, fric: 0.25, dur: 0.07, kind: 'fric' },
    T: { c: ['dental', 0.22], voice: 0, fric: 0.2, dur: 0.11, kind: 'fric' },
    D: { c: ['dental', 0.3], voice: 1, fric: 0.35, dur: 0.06, kind: 'fric' },
    s: { c: ['alveolar', 0.2], voice: 0, fric: 0.55, dur: 0.13, kind: 'fric' },
    z: { c: ['alveolar', 0.22], voice: 1, fric: 0.2, dur: 0.09, kind: 'fric' },
    S: { ti: 28, td: 0.9, lip: 0.9, c: ['postalveolar', 0.28], voice: 0, fric: 1.6, dur: 0.13, kind: 'fric' },
    Z: { ti: 28, td: 0.9, lip: 0.9, c: ['postalveolar', 0.3], voice: 1, fric: 0.7, dur: 0.09, kind: 'fric' },
    h: { voice: 0, asp: 1, fric: 0, dur: 0.08, kind: 'fric' },
    w: { ti: 20, td: 0.7, lip: 0.3, voice: 1, dur: 0.07, kind: 'approx' },
    j: { ti: 29, td: 0.4, lip: 1.3, voice: 1, dur: 0.06, kind: 'approx' },
    l: { c: ['alveolar', 0.55], ti: 18, td: 1.3, voice: 1, dur: 0.07, kind: 'approx' },
    r: { ti: 25, td: 0.9, lip: 0.8, c: ['postalveolar', 0.6], voice: 1, dur: 0.08, kind: 'approx' },
  };
  // the diphthongs: glides from one vowel to another (each accent says how: ACCENTS below), I (eye) aU (cow) OI (boy)
  PH.aI = { ...PH.a, dur: 0.2, kind: 'vowel' }; PH.aU = { ...PH.a, dur: 0.2, kind: 'vowel' }; PH.OI = { ...PH.O, dur: 0.2, kind: 'vowel' };
  const SYLLABLE = 0.25, STRESS_K = 1.2; // syllable timing: a syllable's time at rate 1, seconds (at the default 1.7: 0.15 s, about seven a second), and a marked stress's share more
  const PAUSE = 0.32; // _ : a pause between words or phrases, seconds (or _:0.5)
  const VOWELS = Object.keys(PH).filter((k) => PH[k].kind === 'vowel');

  // ---- accents: what an accent does to the phonemes and the tune.
  //   rw      a vowel said as a glide through others: [phoneme, share of its time, the tongue and lips changed?]. Only where it's
  //           stressed, unless it's in always
  //   len     a stressed vowel's length (the drawl's long); an unstressed one is 0.8
  //   rate    the accent's pace
  //   twang   the velum left a little open on vowels: a nasal edge
  //   pa      the pitch accent on a stressed vowel: a rise and fall this big (a share of the pitch)
  // A stressed vowel is marked ' ("k 'O n t ae k t"); with no marks anywhere, every full vowel (not @) counts as stressed.
  // Southern (US): the drawl (stressed vowels long and broken into glides: "tact" as ta-yuhct, "bed" as beh-yuhd), the
  // Southern vowel shift (the front vowels gliding; i and e starting lower; u, U and o said further forward), "eye" as a long
  // "ah" (no glide), "aw" with an upglide (dawg as dah-oog), a nasal twang, and the pitch swinging wider and falling through
  // each long vowel.
  type Rw = [string, number, Partial<Pose>?][];
  interface Accent { rules?: Rule[]; len: number; rate: number; twang: number; pa: number; fall: number; rw: Record<string, Rw>; always: string[] }
  const UF: Partial<Pose> = { ti: 29, td: 0.75, lip: 0.65 }, UUF: Partial<Pose> = { ti: 25.5, td: 0.85, lip: 0.9 }; // (u and U fronted: F2 about 1450 and 1390, fitted)
  const GLIDES: Record<string, Rw> = { aI: [['a', 0.55], ['I', 0.45]], aU: [['a', 0.55], ['U', 0.45]], OI: [['O', 0.5], ['I', 0.5]] };
  const ACCENTS: Record<string, Accent> = {
    general: { len: 1.15, rate: 1, twang: 0, pa: 0.06, fall: 0, always: ['aI', 'aU', 'OI'], rw: GLIDES },
    // the factions' (js/barks.ts voiceOf):
    // security: drilled radio talk. Quick and level (a small pitch accent, vowels kept short), every sound said, a stop at the end
    // of a phrase cut short and crisp
    security: { len: 1.05, rate: 1.06, twang: 0, pa: 0.035, fall: 0, always: ['aI', 'aU', 'OI'], rw: GLIDES, rules: [
      { when: '[stop+coda+final]', x: 0.8, why: 'clipped: a final stop cut short' },
      { when: '[V+unstressed]', x: 0.9 },
    ] },
    // pirate: rough dockside talk. The g dropped from -ing ("takin'"), the h from the start of a syllable ("'is 'ead"), th said as t
    // or d ("dere", "somet'in'"), "eye" as a long "ah"; a slower drawl with a wider tune that falls through the long vowels, and an r
    // after a vowel leaned on
    pirate: {
      len: 1.3, rate: 0.95, twang: 0.05, pa: 0.1, fall: 0.06, always: ['aI', 'aU', 'OI'],
      rw: { aI: [['a', 0.85], ['ae', 0.15]], aU: [['ae', 0.5], ['U', 0.5]], OI: [['O', 0.5], ['I', 0.5]] },
      rules: [
        { when: 'I [N+unstressed]', to: 'n', why: "the g dropped: takin', somet'in'" },
        { when: '[h+onset]', to: '', why: "the h dropped: 'is 'ead" },
        { when: '[D]', to: 'd', why: 'dis, dere' }, { when: '[T]', to: 't', why: "somet'in'" },
        { when: 'V [r+coda]', x: 1.6, why: 'an r after a vowel leaned on' },
      ],
    },
    southern: {
      len: 1.45, rate: 0.92, twang: 0.12, pa: 0.11, fall: 0.07, always: ['o', 'u', 'U', 'aI', 'aU', 'OI'],
      rw: {
        ae: [['ae', 0.45], ['I', 0.2], ['@', 0.35]], E: [['E', 0.5], ['I', 0.2], ['@', 0.3]], I: [['I', 0.55], ['i', 0.15], ['@', 0.3]],
        i: [['I', 0.35], ['i', 0.65]], e: [['E', 0.4], ['i', 0.6]], O: [['a', 0.5], ['o', 0.5, UUF]],
        o: [['@', 0.45], ['U', 0.55, UUF]], u: [['U', 0.3, UUF], ['u', 0.7, UF]], U: [['U', 1, UUF]],
        aI: [['a', 0.8], ['ae', 0.2]], aU: [['ae', 0.5], ['U', 0.5, UUF]], OI: [['o', 0.5], ['I', 0.25], ['@', 0.25]],
      },
    },
  };

  // ---- the tract's shape: the rest (the glottis narrow, the pharynx, the mouth), the tongue's body on it, the lips, a constriction
  const REST = new Float64Array(N);
  for (let i = 0; i < N; i++) REST[i] = i < 6 ? 0.6 + i * 0.08 : i < 11 ? 1.1 + (i - 6) * 0.08 : 1.5;
  const TONGUE0 = 10, TONGUE1 = 39, SPAN = 13; // the tongue's body spans these segments; it's highest at ti, lowest SPAN segments away
  function shape(out: Float64Array, ti: number, td: number, lip: number, c: [Place, number] | null) {
    for (let i = 0; i < N; i++) {
      let d = REST[i];
      if (i >= TONGUE0 && i < TONGUE1) { // the tongue's body: a long hump, the gap td at its top and the tract wider by as much a span either side (pushed back into the pharynx, or down from the palate)
        const w = Math.min(1, (i - TONGUE0) / 3, (TONGUE1 - i) / 3), cc = Math.cos(Math.PI * Math.max(-1, Math.min(1, (i - ti) / SPAN)));
        d = d + (td - 1.5) * cc * w;
      }
      if (i >= LIP0) d = lip;
      if (c) { const [at, wd] = PLACE[c[0]], g = c[1] + ((i - at) / wd) ** 2 * 1.2; if (g < d) d = g; }
      out[i] = Math.max(0, Math.min(3.2, d));
    }
    return out;
  }

  // ---- the glottal pulse (the Liljencrants-Fant model's derivative: what the voice's flow does to the pressure), its shape from Rd
  function lfShape(tense: number) {
    const Rd = Math.max(0.5, Math.min(2.7, 3 * (1 - tense)));
    const Ra = -0.01 + 0.048 * Rd, Rk = 0.224 + 0.118 * Rd, Rg = (Rk / 4) * (0.5 + 1.2 * Rk) / (0.11 * Rd - Ra * (0.5 + 1.2 * Rk));
    const Ta = Ra, Tp = 1 / (2 * Rg), Te = Tp + Tp * Rk;
    const eps = 1 / Ta, shift = Math.exp(-eps * (1 - Te)), delta = 1 - shift;
    let rhs = (1 / eps) * (shift - 1) + (1 - Te) * shift; rhs /= delta;
    const lower = -(Te - Tp) / 2 + rhs, upper = -lower, om = Math.PI / Tp, s = Math.sin(om * Te);
    const y = (-Math.PI * s * upper) / (Tp * 2), alpha = Math.log(y) / (Tp / 2 - Te), E0 = -1 / (s * Math.exp(alpha * Te));
    return (t: number) => (t > Te ? (-Math.exp(-eps * (t - Te)) + shift) / delta : E0 * Math.exp(alpha * t) * Math.sin(om * t));
  }

  // ---- a little DSP: noise, a bandpass (RBJ biquad)
  function rng(seed: number) { let a = seed | 0 || 1; return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
  // a biquad of any of the usual kinds (RBJ's cookbook): lowpass, highpass, a peak (gain in dB)
  function biquad(sr: number, kind: 'lp' | 'hp' | 'peak', f: number, q: number, db = 0) {
    const w = (2 * Math.PI * f) / sr, cs = Math.cos(w), al = Math.sin(w) / (2 * q), A = Math.pow(10, db / 40);
    let b0: number, b1: number, b2: number, a0: number, a1: number, a2: number;
    if (kind === 'lp') { b0 = (1 - cs) / 2; b1 = 1 - cs; b2 = b0; a0 = 1 + al; a1 = -2 * cs; a2 = 1 - al; }
    else if (kind === 'hp') { b0 = (1 + cs) / 2; b1 = -(1 + cs); b2 = b0; a0 = 1 + al; a1 = -2 * cs; a2 = 1 - al; }
    else { b0 = 1 + al * A; b1 = -2 * cs; b2 = 1 - al * A; a0 = 1 + al / A; a1 = -2 * cs; a2 = 1 - al / A; }
    b0 /= a0; b1 /= a0; b2 /= a0; a1 /= a0; a2 /= a0;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    return (x: number) => { const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = x; y2 = y1; y1 = y; return y; };
  }
  function bandpass(sr: number, f: number, q: number) {
    const w = (2 * Math.PI * f) / sr, al = Math.sin(w) / (2 * q), a0 = 1 + al;
    const b0 = al / a0, b2 = -al / a0, a1 = (-2 * Math.cos(w)) / a0, a2 = (1 - al) / a0;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    return (x: number) => { const y = b0 * x + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = x; y2 = y1; y1 = y; return y; };
  }

  // ---- the tract itself: waves both ways, scattering at each junction, the nose at the velum
  function tract() {
    const R = new Float64Array(N), L = new Float64Array(N), jR = new Float64Array(N + 1), jL = new Float64Array(N + 1);
    const A = new Float64Array(N), K = new Float64Array(N + 1), d = new Float64Array(N);
    const nR = new Float64Array(NOSE), nL = new Float64Array(NOSE), njR = new Float64Array(NOSE + 1), njL = new Float64Array(NOSE + 1);
    const nA = new Float64Array(NOSE), nK = new Float64Array(NOSE + 1), nd = new Float64Array(NOSE);
    for (let i = 0; i < NOSE; i++) { const x = (2 * i) / NOSE, v = x < 1 ? 0.4 + 1.6 * x : 0.5 + 1.5 * (2 - x); nd[i] = Math.min(1.9, v); nA[i] = nd[i] ** 2; }
    for (let i = 1; i < NOSE; i++) nK[i] = (nA[i - 1] - nA[i]) / (nA[i - 1] + nA[i]);
    const GLOT = 0.75, NOSE_OUT = -0.85, FADE = 0.999, NFADE = 0.985; // (the nose: damped, its walls soft and its passages narrow and long)
    // The lips: an open end that sends the lows back into the mouth almost whole and lets the highs out (the radiation load:
    // small against the wavelength, the mouth reflects; large, it radiates). A flat reflection (it was 0.85 at every frequency)
    // lost a quarter of the energy at each bounce down low too, so the first resonance came out 160-180 Hz wide, twice a
    // voice's: a broad, weak F1, which is what a nasal vowel sounds like. Split at about 2.5 kHz: 0.96 below, 0.7 above.
    const LIP_LO = -0.96, LIP_HI = -0.7, kLip = 1 - Math.exp((-2 * Math.PI * 2500) / 96000);
    let kl = 0, kr = 0, kn = 0, lipOut = 0, noseOut = 0, lipLo = 0;
    const st = {
      d, nd, get lip() { return lipOut; }, get nose() { return noseOut; }, R, L,
      // after the diameters (d, and the velum's nd[0]) change: the junctions' coefficients
      areas() {
        for (let i = 0; i < N; i++) A[i] = d[i] * d[i];
        for (let i = 1; i < N; i++) K[i] = (A[i - 1] - A[i]) / (A[i - 1] + A[i] + 1e-9);
        nA[0] = nd[0] * nd[0];
        const sum = A[NOSE_AT - 1] + A[NOSE_AT] + nA[0] + 1e-9;
        kl = (2 * A[NOSE_AT - 1] - sum) / sum; kr = (2 * A[NOSE_AT] - sum) / sum; kn = (2 * nA[0] - sum) / sum;
        nK[1] = (nA[0] - nA[1]) / (nA[0] + nA[1]);
      },
      // one step: the glottis's flow in, noise put in at a segment (turbulence: half each way), the lips' and nose's out
      step(glot: number, at: number, noise: number, fwd = 0, fwdAt = -1) {
        lipLo += (R[N - 1] - lipLo) * kLip;
        jR[0] = L[0] * GLOT + glot; jL[N] = LIP_LO * lipLo + LIP_HI * (R[N - 1] - lipLo);
        for (let i = 1; i < N; i++) {
          if (i === NOSE_AT) {
            const r0 = R[i - 1], l0 = L[i], n0 = nL[0];
            jL[i] = kl * r0 + (1 + kl) * (n0 + l0); jR[i] = kr * l0 + (1 + kr) * (r0 + n0); njR[0] = kn * n0 + (1 + kn) * (l0 + r0);
            continue;
          }
          const r = K[i] * (R[i - 1] + L[i]); jR[i] = R[i - 1] - r; jL[i] = L[i] + r;
        }
        for (let i = 0; i < N; i++) { R[i] = jR[i] * FADE; L[i] = jL[i + 1] * FADE; }
        if (noise && at >= 0 && at < N) { R[at] += noise * 0.5; L[at] += noise * 0.5; }
        if (fwd && fwdAt >= 0 && fwdAt < N) R[fwdAt] += fwd; // (a burst: toward the lips only. Sent back too it rings the throat behind the closure, a low thump no burst has)
        lipOut = R[N - 1];
        // the nose
        njL[NOSE] = nR[NOSE - 1] * NOSE_OUT;
        for (let i = 1; i < NOSE; i++) { const r = nK[i] * (nR[i - 1] + nL[i]); njR[i] = nR[i - 1] - r; njL[i] = nL[i] + r; }
        for (let i = 0; i < NOSE; i++) { nR[i] = njR[i] * NFADE; nL[i] = njL[i + 1] * NFADE; }
        noseOut = nR[NOSE - 1];
        // (the tract's side of the velum gets what came back from the nose next step: jL/jR above)
      },
      reset() { R.fill(0); L.fill(0); nR.fill(0); nL.fill(0); lipLo = 0; },
    };
    return st;
  }

  // ---- timing rules: a filter over the phonemes. Each is a pattern and what it does to the length of the sound it picks out; every
  // rule that matches a sound applies (their factors multiply). After the syllables' timing, before the accent's glides. A pattern
  // is items in a row, one of them in [brackets] (the sound changed), the rest the sounds before and after it:
  //   an item     alternatives split by |, each features joined by + (all must hold), a feature negated by a leading !
  //   features    a phoneme (n, I, aI); V or C; vowel stop nasal fric approx; voiced unvoiced; onset nucleus coda (its place in its
  //               syllable); stressed unstressed (its syllable's vowel); final (in the phrase's last syllable, before a pause or the
  //               end); first (its first); * anything
  //   #           the edge of the phrase (its start or end, or a pause)
  // x multiplies the length; min (seconds) is a floor after. A length given in the string ("n:0.4") is left alone. Or to: what's said
  // instead (an accent's sounds: "I [N+unstressed]" to n is "takin'"; '' drops it), done first, before anything's timed.
  //   { when: '[n+coda+final]', x: 3 }       a phrase's last n held three times as long ("I'm pinnnned")
  //   { when: '[V] nasal', x: 1.2 }          a vowel before a nasal a little longer
  //   { when: 'aI [m]', min: 0.08 }          the m after "I" at least 80 ms
  const RULES: Rule[] = [
    { when: '[V] nasal+coda|stop+voiced+coda|fric+voiced+coda', x: 1.3, why: 'a vowel before a voiced consonant ending its syllable is longer: at the end of a word the length is most of what tells pinned from pint' },
    { when: '[V+final]', x: 1.2, why: "the phrase's last syllable is drawn out" },
    { when: '[nasal+coda+final]', x: 1.6, why: 'and its closing sounds most: a final nasal most of all ("I\'m pinned": its n 34 ms, heard as "I pit")' },
    { when: '[approx+coda+final]', x: 1.8 },
    { when: '[stop+coda+final|fric+coda+final]', x: 1.5 },
    { when: '[nasal+coda+!final]', x: 1.8, why: 'a nasal ending a syllable mid-phrase: the m in "I\'m pinned" ran into the p\'s closure, its murmur 40 ms and unheard' },
  ];
  type RTok = { ph: string; given: number | null; vowel: boolean; stressed: boolean; dur: number; pos: 'onset' | 'nucleus' | 'coda'; final: boolean; first: boolean; sylSt: boolean };
  // each sound's place in its syllable (one to a vowel; between two vowels a lone consonant starts the next, in a cluster the first ends
  // the one before; those before a phrase's first vowel and after its last are its own), and whether that's the phrase's last or first
  function syllabify(toks: RTok[]) {
    let w0 = 0;
    for (let k = 0; k <= toks.length; k++) {
      if (k < toks.length && toks[k].ph !== '_') continue;
      const W = toks.slice(w0, k), vi = W.map((x, i) => (x.vowel ? i : -1)).filter((i) => i >= 0);
      if (vi.length) {
        const cut = [0]; for (let j = 1; j < vi.length; j++) { const gap = vi[j] - vi[j - 1] - 1; cut.push(vi[j - 1] + 1 + (gap <= 1 ? 0 : 1)); } cut.push(W.length);
        for (let j = 0; j < vi.length; j++) for (let i = cut[j]; i < cut[j + 1]; i++) {
          const x = W[i]; x.pos = i < vi[j] ? 'onset' : i === vi[j] ? 'nucleus' : 'coda'; x.final = j === vi.length - 1; x.first = j === 0; x.sylSt = W[vi[j]].stressed;
        }
      }
      w0 = k + 1;
    }
  }
  const ruleCache = new Map<string, { items: string[][][]; at: number }>();
  function parseRule(when: string) {
    let r = ruleCache.get(when); if (r) return r;
    for (const f of when.replace(/[[\]|+!]/g, ' ').split(/\s+/)) if (f && !FEATS.has(f) && !PH[f]) throw new Error(`voice: no rule feature ${f} (in "${when}")`);
    const parts = when.trim().split(/\s+/); let at = parts.findIndex((p) => p.startsWith('['));
    if (at < 0) at = 0;
    const items = parts.map((p) => p.replace(/^\[|\]$/g, '').split('|').map((alt) => alt.split('+')));
    r = { items, at }; ruleCache.set(when, r); return r;
  }
  const FEATS = new Set(['*', '#', 'V', 'C', 'voiced', 'unvoiced', 'onset', 'nucleus', 'coda', 'stressed', 'unstressed', 'final', 'first', 'vowel', 'stop', 'nasal', 'fric', 'approx']);
  function feat(t: RTok | null, f: string): boolean {
    if (f.startsWith('!')) return !feat(t, f.slice(1));
    if (f === '#') return !t;
    if (!t) return false;
    const P = PH[t.ph];
    switch (f) {
      case '*': return true; case 'V': return t.vowel; case 'C': return !t.vowel;
      case 'voiced': return P.voice! > 0 && !t.vowel; case 'unvoiced': return !t.vowel && !(P.voice! > 0);
      case 'onset': case 'nucleus': case 'coda': return t.pos === f;
      case 'stressed': return t.sylSt; case 'unstressed': return !t.sylSt;
      case 'final': return t.final; case 'first': return t.first;
      case 'vowel': case 'stop': case 'nasal': case 'fric': case 'approx': return P.kind === f;
      default: return t.ph === f;
    }
  }
  // rules as text, one to a line: the pattern, then x<factor> and/or min<seconds>, or >ph (said instead: >n, >d,@ for two, >- dropped) ("[n+coda+final] x3", "aI [m] min0.09"); // a comment
  function rulesFrom(text: string): Rule[] {
    const out: Rule[] = [];
    for (const raw of text.split('\n')) {
      const line = raw.replace(/\/\/.*$/, '').trim(); if (!line) continue;
      const r: Rule = { when: '' }, pat: string[] = [];
      for (const w of line.split(/\s+/)) { const mx = /^[x×*](\d*\.?\d+)$/.exec(w), mn = /^min(\d*\.?\d+)$/.exec(w), to = /^>(.*)$/.exec(w); if (mx) r.x = +mx[1]; else if (mn) r.min = +mn[1]; else if (to) r.to = to[1] === '-' ? '' : to[1].split(',').join(' '); else pat.push(w); }
      if (r.to) for (const p of r.to.split(/\s+/)) if (p && !PH[p]) throw new Error('voice: no phoneme ' + p);
      r.when = pat.join(' '); parseRule(r.when); // (an unknown feature throws here)
      out.push(r);
    }
    return out;
  }
  // the rules that change the sounds (to): each sound the first that matches it, all matched against the sounds as they were
  function applySubs(toks: RTok[], rules: Rule[]): RTok[] {
    const subs = rules.filter((r) => r.to != null); if (!subs.length) return toks;
    syllabify(toks);
    const at = (k: number) => (k >= 0 && k < toks.length && toks[k].ph !== '_' ? toks[k] : null);
    const m = (t: RTok | null, item: string[][]) => item.some((alt) => alt.every((f) => feat(t, f)));
    const out: RTok[] = [];
    toks.forEach((t, k) => {
      const ru = t.ph === '_' ? null : subs.find((r) => { const { items, at: ti } = parseRule(r.when); return items.every((it, j) => m(at(k + j - ti), it)); });
      if (!ru) { out.push(t); return; }
      for (const p of ru.to!.split(/\s+/).filter(Boolean)) { const vowel = PH[p].kind === 'vowel'; out.push({ ...t, ph: p, vowel, stressed: vowel && t.stressed }); }
    });
    return out;
  }
  function applyRules(toks: RTok[], rules: Rule[]) {
    rules = rules.filter((r) => r.to == null);
    const at = (k: number) => (k >= 0 && k < toks.length && toks[k].ph !== '_' ? toks[k] : null); // (a pause or the ends: the phrase's edge, #)
    const m = (t: RTok | null, item: string[][]) => item.some((alt) => alt.every((f) => feat(t, f)));
    const mult = toks.map(() => 1), floor = toks.map(() => 0);
    for (const ru of rules) {
      const { items, at: ti } = parseRule(ru.when);
      for (let k = 0; k < toks.length; k++) {
        if (toks[k].ph === '_' || toks[k].given != null) continue;
        let ok = true;
        for (let j = 0; j < items.length && ok; j++) { ok = m(at(k + j - ti), items[j]); }
        if (ok) { mult[k] *= ru.x ?? 1; floor[k] = Math.max(floor[k], ru.min ?? 0); }
      }
    }
    toks.forEach((t, k) => { if (t.ph !== '_') t.dur = Math.max(floor[k], t.dur * mult[k]); });
  }

  // ---- what's to be said, as a timeline of targets: a list of phonemes (with their durations) becomes the pose to
  // head for at each moment; the consonants filled in from the vowels next to them
  interface Seg { ph: string; t0: number; t1: number; st: boolean; g: number; g0: number; g1: number; pose: Required<Omit<Pose, 'burst' | 'vot' | 'c'>> & { c: [Place, number] | null; burst: number; vot: number }; kind: string; }
  function plan(seq: (string | [string, number])[], rate = 1, acc: Accent = ACCENTS.general, timing: 'syllable' | 'phoneme' = 'syllable', lead = 0.06, tail = 0.12, o: { rules?: Rule[]; baseRules?: Rule[] } = {}) {
    // the stresses, the accent's lengths, its glides
    const marked = seq.some((s) => (Array.isArray(s) ? s[0] : s).startsWith("'"));
    type It = { ph: string; dur: number; over?: Partial<Pose>; st?: boolean; g?: number };
    const items: It[] = []; let g = 0;
    // the phonemes, their stresses
    type Tok = RTok;
    const allRules = [...(o.baseRules ?? RULES), ...(acc.rules || []), ...(o.rules || [])];
    let toks: Tok[] = seq.map((s) => {
      let ph = Array.isArray(s) ? s[0] : s; const given = Array.isArray(s) ? s[1] : null, st = ph.startsWith("'"); if (st) ph = ph.slice(1);
      if (!PH[ph] && ph !== '_') throw new Error('voice: no phoneme ' + ph);
      const vowel = !!PH[ph] && PH[ph].kind === 'vowel';
      return { ph, given, vowel, stressed: vowel && (marked ? st : ph !== '@'), dur: 0, pos: 'onset', final: false, first: false, sylSt: false };
    });
    toks = applySubs(toks, allRules); // (an accent's sounds first: what's said, then how long)
    const pace = rate * acc.rate;
    // each one's own length: the table's, a stressed vowel the accent's longer, an unstressed one shorter (phoneme timing, and what
    // syllable timing shares a syllable's time by)
    for (const k of toks) if (k.ph !== '_') k.dur = PH[k.ph].dur * (k.vowel ? (k.stressed ? acc.len : marked ? 0.8 : 1) : 1) / pace;
    syllabify(toks);
    if (timing === 'syllable') {
      // Syllable timing: every syllable the same time (a stressed one longer, an unstressed one shorter), shared among its sounds by
      // their own lengths, each kept to a floor (a crowded syllable stretches rather than crush a stop into a click). The syllables:
      // one to a vowel; the consonants between two vowels split, a lone one starting the next syllable and in a cluster the first
      // ending the one before (cat-tle, con-tact); those before a word's first vowel and after its last are its own. A pause ends a word.
      const SYL = SYLLABLE / pace, FLOOR: Record<string, number> = { vowel: 0.05, stop: 0.035, nasal: 0.035, fric: 0.045, approx: 0.03 };
      let w0 = 0;
      for (let k = 0; k <= toks.length; k++) {
        if (k < toks.length && toks[k].ph !== '_') continue;
        const W = toks.slice(w0, k), vi = W.map((x, i) => (x.vowel ? i : -1)).filter((i) => i >= 0);
        if (vi.length) {
          const cut = [0]; for (let j = 1; j < vi.length; j++) { const gap = vi[j] - vi[j - 1] - 1; cut.push(vi[j - 1] + 1 + (gap <= 1 ? 0 : 1)); } cut.push(W.length);
          for (let j = 0; j < vi.length; j++) {
            const sy = W.slice(cut[j], cut[j + 1]).filter((x) => x.given == null), v = W[vi[j]];
            const T = SYL * (marked ? (v.stressed ? STRESS_K : 0.8) : v.stressed ? 1 : 0.8) * (v.stressed ? acc.len / ACCENTS.general.len : 1), tot = sy.reduce((a, x) => a + x.dur, 0);
            for (const x of sy) x.dur = Math.max(FLOOR[PH[x.ph].kind] / Math.sqrt(pace), (x.dur / tot) * T);
          }
        }
        w0 = k + 1;
      }
    }
    // then the timing rules (RULES, the accent's, the caller's): a filter over the phonemes, each stretching what its pattern picks out
    applyRules(toks, allRules);
    for (const k of toks) {
      const ph = k.ph, dur = ph === '_' ? (k.given ?? PAUSE) : (k.given ?? k.dur); // (a pause is its own length, whatever the pace)
      const rw = k.vowel && acc.rw[ph] && (k.stressed || acc.always.includes(ph)) ? acc.rw[ph] : null;
      g++;
      if (rw) for (const [p, q, over] of rw) items.push({ ph: p, dur: dur * q, over, st: k.stressed, g });
      else items.push({ ph, dur, st: k.stressed, g });
    }
    const vow = (k: number, dir: number) => { for (let j = k; j >= 0 && j < items.length; j += dir) if (PH[items[j].ph] && PH[items[j].ph].kind === 'vowel') return PH[items[j].ph]; return null; };
    const segs: Seg[] = []; let t = lead;
    items.forEach((it, k) => {
      if (it.ph === '_') { t += it.dur; return; } // a pause
      const P = it.over ? { ...PH[it.ph], ...it.over } : PH[it.ph], nb = vow(k + 1, 1) || vow(k - 1, -1) || PH['@'];
      const pose = {
        ti: P.ti ?? nb.ti!, td: P.td ?? nb.td!, lip: P.lip ?? (P.kind === 'vowel' ? P.lip! : nb.lip!), vel: P.vel ?? (P.kind === 'vowel' ? acc.twang : 0), c: P.c ?? null,
        voice: P.voice ?? 1, asp: P.asp ?? 0, fric: P.fric ?? 0, burst: P.burst ?? 0, vot: P.vot ?? 0,
      };
      segs.push({ ph: it.ph, t0: t, t1: t + it.dur, pose, kind: P.kind, st: !!it.st, g: it.g || 0, g0: 0, g1: 0 }); t += it.dur;
    });
    for (const sg of segs) { const same = segs.filter((x) => x.g === sg.g); sg.g0 = same[0].t0; sg.g1 = same[same.length - 1].t1; } // (a glide's pieces: the vowel's whole time, for its pitch)
    return { segs, T: t + tail };
  }

  // a value along [u, v] points (u 0..1, in order), straight between them
  function lerpPts(p: [number, number][], u: number) { if (u <= p[0][0]) return p[0][1]; for (let i = 1; i < p.length; i++) if (u <= p[i][0]) { const [u0, v0] = p[i - 1], [u1, v1] = p[i]; return v0 + ((v1 - v0) * (u - u0)) / Math.max(1e-6, u1 - u0); } return p[p.length - 1][1]; }

  // ---- render: a phoneme string (space-separated: "a s a", or [ph, seconds] pairs) to samples
  function render(seq: string | (string | [string, number])[], o: VoiceOpts = {}) {
    // size: the tract's length against the 16 cm it's built for (1.08: a bigger man's, every resonance 8% lower). The 44 segments
    // stay; the tract is run that much slower and what it makes resampled to the output's rate, so the time and the pitch keep.
    const srOut = o.sr || 48000, size = o.size ?? 1.05, sr = srOut / size, f0 = o.pitch || 90, tense = o.tense ?? 0.8, loud = o.loud ?? 1, rnd = rng(o.seed ?? 7);
    const list = typeof seq === 'string' ? seq.trim().split(/\s+/).map((w): string | [string, number] => { const [p, d] = w.split(':'); return d ? [p, +d] : p; }) : seq; // ("a:0.4": a length given)
    const acc = ACCENTS[o.accent || 'general'] || ACCENTS.general, { segs, T } = plan(list, o.rate ?? 1.7, acc, o.timing || 'syllable', 0.06, 0.12, o);
    const n = Math.ceil(T * sr), out = new Float32Array(n);
    const tr = tract(), target = new Float64Array(N), breath = o.breath ?? 1;
    let lf = lfShape(tense), jit = 1, shim = 1; // (the pulse's shape, and this cycle's jitter and shimmer: set each cycle, below)
    const gauss = () => (rnd() + rnd() + rnd() + rnd() - 2) * 1.73; // (about a unit normal)
    const HB = [-0.0322, 0, 0.2822, 0.5, 0.2822, 0, -0.0322], hb = new Float64Array(7); // (a half-band low-pass: the tract runs at twice the output's rate, and what's above the output's Nyquist would fold back down as grit)
    const aspF = bandpass(sr * 2, 1800, 0.6), fricF = bandpass(sr * 2, 2500, 0.5), fricF2 = bandpass(sr * 2, 6000, 0.7), burstF = bandpass(sr * 2, 3500, 0.6);
    // Each phoneme's target is held through the middle of its time and lerped to the next one's across the boundary (eased in
    // and out): the whole word one continuous motion of the tongue, lips, velum and voice. How much of a phoneme is held: a
    // vowel its middle half; a stop from a third in to its end (it closes on the way in and opens at once: the burst); a
    // glide (w, j, l, r) hardly at all, it's mostly the movement. Before the first phoneme and after the last, the mouth at rest.
    const HOLD: Record<string, [number, number]> = { vowel: [0.25, 0.25], stop: [0.35, 0], nasal: [0.25, 0.25], fric: [0.2, 0.2], approx: [0.4, 0.4] };
    type Key = { h0: number; h1: number; d: Float64Array; voice: number; asp: number; fric: number; vel: number };
    const keys: Key[] = segs.map((g) => { const [a, b] = HOLD[g.kind], du = g.t1 - g.t0, P = g.pose; return { h0: g.t0 + a * du, h1: g.t1 - b * du, d: shape(new Float64Array(N), P.ti, P.td, P.lip, P.c), voice: P.voice, asp: P.asp, fric: g.kind === 'stop' ? 0 : P.fric, vel: P.vel }; }); // (a stop hisses as it opens, not as it shuts: below)
    const rest = (g: Seg | undefined, at: number): Key => ({ h0: at, h1: at, d: g ? shape(new Float64Array(N), g.pose.ti, g.pose.td, Math.max(g.pose.lip, 0.8), null) : shape(new Float64Array(N), 20, 1.5, 1.2, null), voice: 0, asp: 0, fric: 0, vel: 0 });
    // a pause: the voice stops and the mouth rests (shut lightly) through it, and starts again for the next word, not one long glide
    // across the gap with the voice still going
    for (let k = segs.length - 1; k > 0; k--) {
      const a = segs[k - 1], b = segs[k], gap = b.t0 - a.t1;
      if (gap > 0.02) { const r = rest(a, 0), m = Math.min(0.04, gap / 3); keys.splice(k, 0, { ...r, h0: a.t1 + m, h1: b.t0 - m }); }
    }
    if (segs.length) { keys.unshift({ ...keys[0], h0: segs[0].t0 - 0.04, h1: segs[0].t0 - 0.04, voice: 0, asp: 0, fric: 0 }); // (the mouth already in place for the first sound, silent)
      keys.push(rest(segs[segs.length - 1], segs[segs.length - 1].t1 + 0.06)); }
    const sm = (u: number) => { u = Math.max(0, Math.min(1, u)); return u * u * (3 - 2 * u); };
    // then eased a little more (a few ms: the corners rounded off, a closure pressed past touching so it shuts cleanly)
    const cur = { voice: 0, asp: 0, fric: 0, vel: 0 }; const dd = new Float64Array(N); shape(dd, 20, 1.5, 1.2, null);
    let phase = 0, burstAmp = 0, burstAt = -1, vib = 0, prevC: [Place, number] | null = null, prevLip = 1;
    let si = 0, ki = 0, hp = 0, hpx = 0, wall = 0, paS = 0; const LOSS: ((x: number) => number)[] = (o.loss ?? SOFT).map(([f, q]: [number, number]) => biquad(sr * 2, "lp", f, q));
    const kT = 1 - Math.exp(-1 / (0.008 * sr)), kFast = 1 - Math.exp(-1 / (0.005 * sr)), kSrc = 1 - Math.exp(-1 / (0.006 * sr));
    for (let s = 0; s < n; s++) {
      const t = s / sr;
      while (si < segs.length - 1 && t >= segs[si].t1) si++;
      const sg = segs.length ? segs[Math.min(si, segs.length - 1)] : null, inside = sg && t >= sg.t0 && t < sg.t1;
      const P = sg ? sg.pose : null;
      // the targets now: held, or between two keys
      let voiceT = 0, aspT = 0, fricT = 0, velT = 0;
      if (keys.length) {
        while (ki < keys.length - 1 && t >= keys[ki + 1].h0) ki++;
        const A = keys[ki], B = keys[Math.min(ki + 1, keys.length - 1)], u = t <= A.h1 || B === A ? 0 : sm((t - A.h1) / Math.max(1e-4, B.h0 - A.h1));
        for (let i = 0; i < N; i++) target[i] = A.d[i] + (B.d[i] - A.d[i]) * u;
        voiceT = A.voice + (B.voice - A.voice) * u; aspT = A.asp + (B.asp - A.asp) * u; fricT = A.fric + (B.fric - A.fric) * u; velT = A.vel + (B.vel - A.vel) * u;
      }
      const c = P && inside ? P.c : null;
      // a voiceless stop's release: breath, then the voice (the vowel after it, unvoiced for vot seconds)
      const prev = segs[si - 1];
      if (P && inside && prev && prev.pose.vot && t - prev.t1 < prev.pose.vot) { voiceT = 0; aspT = Math.max(aspT, 0.9); }
      if (P && inside && prev && prev.kind === 'stop' && t - prev.t1 < 0.03) fricT = Math.max(fricT, prev.pose.fric); // (the gap just opened: a hiss through it)
      // the release of a closure: a burst where it was
      const closedNow = !!(c && c[1] === 0) || (P && inside && P.lip === 0);
      if (!closedNow && (prevC || prevLip === 0) && prev && prev.pose.burst) { burstAmp = prev.pose.burst; burstAt = prevC ? Math.round(PLACE[prevC[0]][0]) : N - 2; }
      prevC = c && c[1] === 0 ? c : null; prevLip = P && inside ? P.lip : 1;
      for (let i = 0; i < N; i++) { const g = target[i], k = g < dd[i] || i >= LIP0 || g < 0.5 ? kFast : kT; dd[i] = Math.max(0, dd[i] + ((g <= 0.001 ? -0.25 : g) - dd[i]) * k); }
      for (let i = 0; i < N; i++) tr.d[i] = dd[i];
      cur.voice += (voiceT - cur.voice) * kSrc; cur.asp += (aspT - cur.asp) * kSrc; cur.fric += (fricT - cur.fric) * kFast; cur.vel += (velT - cur.vel) * kFast;
      tr.nd[0] = 0.01 + cur.vel * 0.45;
      tr.areas();
      // the glottis: the pitch (a falling line over the utterance, a slow wobble, a little jitter)
      vib += (rnd() - 0.5) * 0.002; vib *= 0.999;
      // (and on a stressed vowel the pitch accent: up and down again, the accent's size; a Southern one falling on through the vowel)
      let pa = 0; if (sg && inside && sg.st && sg.kind === 'vowel') { const u = (t - sg.g0) / Math.max(1e-3, sg.g1 - sg.g0); pa = acc.pa * Math.sin(Math.PI * Math.min(1, u * 1.4)) + acc.fall * (0.5 - u); }
      paS += (pa - paS) * kSrc;
      const f = o.contour ? f0 * (lerpPts(o.contour, t / T) + 0.006 * Math.sin(2 * Math.PI * 5.2 * t) + vib) : f0 * (1 + 0.12 * (1 - t / T) - 0.06 + paS + 0.006 * Math.sin(2 * Math.PI * 5.2 * t) + vib);
      const amp = o.amp ? lerpPts(o.amp, t / T) : 1;
      // the voice's onset and the utterance's envelope
      const env = Math.min(1, t / 0.03, (T - t) / 0.05);
      // turbulence: at the narrowest gap ahead of the glottis (wider than shut, narrower than ~0.5 cm)
      let mi = -1, md = 9; for (let i = 12; i < N; i++) if (dd[i] < md) { md = dd[i]; mi = i; }
      const turb = md > 0.01 && md < 0.6 ? Math.min(1, (0.6 - md) / 0.35) * Math.min(1, md / 0.05) : 0;
      // (a narrow mouth backs the air up behind it: less pressure across the folds, a weaker voice (z, v, the closure of b))
      const vg = 0.3 + 0.7 * Math.min(1, md / 0.7);
      const wk = Math.max(0, 1 - md / 0.3); // (the voice bar: only while the mouth's shut or nearly)
      let o2 = 0;
      for (let h = 0; h < 2; h++) {
        phase += (f * jit) / (sr * 2);
        if (phase >= 1) {
          // a new cycle: the folds are never quite regular. Jitter (its length, about 0.7%) and shimmer (its strength, about 5%); the
          // pulse a little tenser on a stressed vowel, laxer as the phrase dies away
          phase -= 1; jit = 1 + gauss() * 0.007; shim = Math.max(0.7, 1 + gauss() * 0.05);
          const tn = tense + (paS > 0.02 ? 0.04 : 0) - 0.15 * Math.max(0, (t / T - 0.7) / 0.3);
          lf = lfShape(Math.max(0, Math.min(0.95, tn)));
        }
        const g = lf(phase) * shim, nz = rnd() * 2 - 1;
        const asp = aspF(nz) * cur.asp * (0.4 + 0.6 * (1 - cur.voice)) * 0.01 + aspF(nz) * 0.004 * breath * cur.voice * Math.max(0, -g); // (breath, and some through each voiced pulse while the folds are open: air in the voice)
        let glot = (g * 0.12 * cur.voice * vg + asp) * loud * env * amp; for (const lp of LOSS) glot = lp(glot);
        const fn = (fricF(rnd() * 2 - 1) * 0.6 + fricF2(rnd() * 2 - 1) * 0.7) * (0.5 + 0.5 * (cur.voice > 0.3 ? Math.max(0, g + 0.3) : 1));
        let noise = fn * turb * cur.fric * 0.05 * loud * env;
        const bn = burstAmp > 0.001 ? burstF(rnd() * 2 - 1) * burstAmp * 0.05 * env : 0; // (a burst's noise: high, little below 1 kHz)
        tr.step(glot, mi + 1, noise, bn, burstAt + 1);
        wall += (g * cur.voice * vg - wall) * 0.03; // (the voice heard through the throat's and cheeks' walls: low, faint; what's left of a b's voice while the lips are shut)
        for (let j = 6; j > 0; j--) hb[j] = hb[j - 1];
        hb[0] = tr.lip + tr.nose * NOSE_GAIN + wall * 0.05 * wk;
      }
      for (let j = 0; j < 7; j++) o2 += hb[j] * HB[j];
      burstAmp *= Math.exp(-1 / (0.008 * sr));
      // radiation from the lips (a first difference: louder up the spectrum), a DC blocker
      const y = o2 - hpx; hpx = o2; hp = 0.995 * hp + y; out[s] = hp;
    }
    // normalised to a peak of 0.9
    let pk = 0; for (let i = 0; i < n; i++) pk = Math.max(pk, Math.abs(out[i]));
    if (pk > 0) for (let i = 0; i < n; i++) out[i] *= 0.9 / pk;
    // to the output's rate (Catmull-Rom between the tract's samples)
    let res = out;
    if (Math.abs(sr - srOut) > 1e-6) {
      const m = Math.floor((n / sr) * srOut); res = new Float32Array(m);
      const at = (i: number) => out[Math.max(0, Math.min(n - 1, i))];
      for (let j = 0; j < m; j++) { const x = (j * sr) / srOut, i = Math.floor(x), u = x - i, p0 = at(i - 1), p1 = at(i), p2 = at(i + 1), p3 = at(i + 2); res[j] = p1 + 0.5 * u * (p2 - p0 + u * (2 * p0 - 5 * p1 + 4 * p2 - p3 + u * (3 * (p1 - p2) + p3 - p0))); }
    }
    return { samples: res, sr: srOut, segs: segs.map((s) => ({ ph: s.ph, t0: s.t0, t1: s.t1 })) };
  }

  // ---- for the fitting (tools/voice_render.mjs --fit): a static shape's resonances, from the tract's impulse response
  function formants(ti: number, td: number, lip: number, sr = 48000, M = 4096, vel = 0, c: [Place, number] | null = null) {
    const tr = tract(); shape(tr.d, ti, td, lip, c); tr.nd[0] = 0.01 + vel * 0.45; tr.areas();
    const ir = new Float64Array(M);
    for (let s = 0; s < M; s++) { let o2 = 0; for (let h = 0; h < 2; h++) { tr.step(s === 0 && h === 0 ? 1 : 0, -1, 0); o2 += tr.lip + tr.nose; } ir[s] = o2; }
    // the magnitude spectrum to 5 kHz, by a plain DFT at 10 Hz steps (no FFT needed for this), its peaks
    const mags: number[] = [], fs: number[] = [];
    for (let f = 100; f <= 4000; f += 10) {
      let re = 0, im = 0, cr = 1, ci = 0; const w = (2 * Math.PI * f) / sr, wr = Math.cos(w), wi = -Math.sin(w);
      for (let s = 0; s < M; s++) { re += ir[s] * cr; im += ir[s] * ci; const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t; } // (e^-iws by rotation: no trig in the loop)
      mags.push(Math.hypot(re, im)); fs.push(f);
    }
    const pk: number[] & { bw?: number[] } = [], bw: number[] = [];
    for (let i = 1; i < mags.length - 1; i++) if (mags[i] > mags[i - 1] && mags[i] >= mags[i + 1]) {
      const a = mags[i - 1], b = mags[i], c = mags[i + 1], dx = (0.5 * (a - c)) / (a - 2 * b + c || 1); pk.push(fs[i] + dx * 10);
      let l = i, r = i; while (l > 0 && mags[l] > b / Math.SQRT2) l--; while (r < mags.length - 1 && mags[r] > b / Math.SQRT2) r++; bw.push((r - l) * 10); // (its bandwidth: the width 3 dB down)
    }
    pk.bw = bw;
    return pk;
  }
  // ---- the walkie-talkie: what's said, keyed up and sent over a cheap radio. The squelch of the key going down (a burst of
  // band-limited noise), the voice through the radio's band (steep below 350 Hz and above 2.8 kHz, a lift round 1.6 kHz where
  // the little speaker rings), overdriven (he's close to the mic and the set's cheap: soft-clipped, which also squashes it
  // level), coarse (an 8-bit-ish quantising), a hiss under it all while the key's down, and the squelch tail when he lets go.
  // As js/audio.ts radio does for its synthesized bark (the same bursts: 2.4 kHz at the key, 2 kHz at the release).
  function radio(x: Float32Array, sr: number, o: { drive?: number; hiss?: number; seed?: number } = {}) {
    const rnd = rng(o.seed ?? 11), drive = o.drive ?? 4, hiss = o.hiss ?? 0.03;
    const pre = 0.12, post = 0.11, n = Math.ceil((pre + post) * sr) + x.length, y = new Float32Array(n), off = Math.round(pre * sr);
    const band = [biquad(sr, 'hp', 350, 0.7), biquad(sr, 'hp', 350, 0.7), biquad(sr, 'lp', 2800, 0.7), biquad(sr, 'lp', 2800, 0.7), biquad(sr, 'peak', 1600, 1.2, 5)];
    const post2 = [biquad(sr, 'hp', 300, 0.7), biquad(sr, 'lp', 3200, 0.7)]; // (after the clipping: its harmonics band-limited again, as the set's own speaker would)
    const nzF = [biquad(sr, 'hp', 500, 0.7), biquad(sr, 'lp', 3500, 0.7)];
    const sq = (at: number, len: number, f: number, amp: number) => { const bp = bandpass(sr, f, 2), a = Math.round(at * sr), m = Math.round(len * sr); for (let i = 0; i < m && a + i < n; i++) { const e = Math.min(1, i / (0.004 * sr)) * Math.exp(-i / (len * sr * 0.45)); y[a + i] += bp(rnd() * 2 - 1) * amp * e * 3; } };
    const q = 1 / 96; // (the quantising step)
    for (let i = 0; i < n; i++) {
      const j = i - off; let v = j >= 0 && j < x.length ? x[j] : 0;
      for (const f of band) v = f(v);
      v = Math.tanh(v * drive) / Math.tanh(drive);
      const key = i > 0.06 * sr && i < n - 0.06 * sr ? 1 : 0; let h = rnd() * 2 - 1; for (const f of nzF) h = f(h);
      v = Math.round((v + h * hiss * key) / q) * q; // (coarse, then band-limited again: the grain stays in the radio's band)
      for (const f of post2) v = f(v);
      y[i] = v;
    }
    sq(0, 0.07, 2400, 0.35); sq((n / sr) - post + 0.01, 0.09, 2000, 0.3);
    let pk = 0; for (let i = 0; i < n; i++) pk = Math.max(pk, Math.abs(y[i]));
    if (pk > 0) for (let i = 0; i < n; i++) y[i] *= 0.9 / pk;
    return y;
  }
  return { RULES, rulesFrom, radio, render, plan, formants, shape, PH, VOWELS, PLACE, N, lfShape, ACCENTS };
})();

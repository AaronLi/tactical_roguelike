'use strict';
// A voice for the NPCs, synthesized from a physical model of the lungs, throat, mouth and nose, the way Pink Trombone does it
// (no recordings), and further: docs/npc-voice.md.
//
// The model:
//   the lungs      a steady pressure under the glottis (a shout pushes harder), through the windpipe (a tube of its own below)
//   the glottis    the vocal folds as an opening that vibrates at the voice's pitch (its shape from how tense the voice is) on top
//                  of how far apart they're held (shut for a glottal stop, a little open for a breathy voice, wide for h or a
//                  voiceless sound). The air through it comes from the pressure across it (Bernoulli), and that pressure includes the
//                  sound in the tubes either side: the voice and the throat act on each other, as they do
//   aerodynamics   the air pressure in the mouth, behind a constriction: it builds while the mouth's shut (and stops the voice, as
//                  it does in b, d, g), and lets go at the release. The hiss of a fricative and a stop's burst come from the air
//                  forced through the gap (turbulence, by its speed), at the gap or where its jet hits the teeth
//   the tract      a tube from the glottis to the lips, 44 segments (about 16 cm: a man's), waves running both ways and
//                  scattering where the diameter changes (Kelly-Lochbaum). Its walls give a little (the voice bar of a b), and it
//                  loses more of a wave the higher it is. Side cavities off it: the two small pockets beside the larynx, the
//                  hollow under a curled tongue tip (r), the channel round the sides of the tongue (l); and the nose, with a sinus
//   the articulators  the tongue's body, its tip, the lips (and how far they're pushed out), the jaw, the velum, the glottis: each
//                  heads for the targets the phonemes give it, at its own speed (the lips quicker than the tongue's body), and
//                  through the phonemes that leave it alone it moves from one target to the next (the k in "key" and "coo")
// The tract runs two steps per output sample. Plain arithmetic, no Web Audio: render() fills a Float32Array, so the same code
// runs in the page (voice.html) and in node (tools/voice_render.mjs).
export type Place = 'lips' | 'labiodental' | 'dental' | 'alveolar' | 'postalveolar' | 'palatal' | 'velar';
// A target shape and sound source for a phoneme. What a phoneme leaves out, its neighbours give (coarticulation).
export interface Pose {
  ti?: number; td?: number; // the tongue's body: its highest point (segment, 12 back .. 30 front) and the gap to the roof of the mouth there (diameter, cm)
  lip?: number;             // the lips' opening (diameter, cm: 0 closed, about 1.5 spread)
  pro?: number;             // the lips pushed out, 0..1 (w, r, sh): a longer, narrower lip tube
  vel?: number;             // the velum: 0 shut, 1 open (the nose)
  c?: [Place, number] | null; // a constriction: where, and the gap left (0: shut)
  voice?: number;           // voicing, 0..1
  asp?: number;             // breath at the glottis, 0..1 (h): the folds held apart
  abd?: number;             // how far apart the folds are held, given outright (0 together for the voice .. 1 wide; below 0 pressed shut)
  glot?: number;            // 1: a glottal stop, the folds pressed shut
  fric?: number;            // how much a narrow gap hisses (scales the turbulence)
  teeth?: number;           // a sibilant: its jet hits the teeth (s, sh)
  burst?: number;           // a stop's burst when it opens (now the air's own; kept as a scale)
  vot?: number;             // a voiceless stop: seconds of breath before the voice comes in after the release
  lat?: number;             // l: air round the sides of the tongue
  sub?: number;             // r, er: the hollow under the curled tongue tip
  aff?: string;             // an affricate: the fricative it opens into (tS: S)
  floor?: number;           // its own shortest length (a flap)
}
// a timing rule (Voice.RULES): which sound, picked out by a pattern, and what's done to it: its length (x a factor, min a floor),
// what's said instead (to: phonemes, '' to drop it), or its pose changed (pose)
export type Rule = { when: string; x?: number; min?: number; to?: string; pose?: Partial<Pose>; why?: string };
// contour: the pitch over the utterance instead of its usual line and stresses, [share of the way through, times the pitch] points
// (a yell's rise and break); amp: its loudness the same way; breath: air in the voice (1 as it is); tune: a statement's fall, a
// question's rise, or a phrase going on (a small rise); effort: 0 said .. 1 shouted (the lungs harder, the jaw wider, the voice
// pressed); creak: the voice going creaky as the phrase dies (0..1; the accent's if not given); push: the lungs' pressure against
// speaking's (a cry of pain 2-3: the belly squeezed hard); attack: how fast they get there (s; 0.05 speaking, a grunt's 0.01);
// rough: a harsh, strained voice (0..1: the folds irregular, cycles alternating, as they go under strain)
export interface VoiceOpts { push?: number; attack?: number; rough?: number; rules?: Rule[]; baseRules?: Rule[]; loss?: [number, number][]; contour?: [number, number][]; amp?: [number, number][]; breath?: number; tune?: 'statement' | 'question' | 'continue'; effort?: number; creak?: number; timing?: 'syllable' | 'phoneme'; sr?: number; size?: number; pitch?: number; tense?: number; loud?: number; seed?: number; rate?: number; accent?: string; } // rate: how fast it's said (1: a syllable 0.25 s; default 1.7, about 0.15 s: fast, clipped)
export const Voice = (() => {
  const N = 44, NOSE = 28, NOSE_AT = 17, NOSE_GAIN = 0.8, WALL_GAIN = 0.1; // tract segments, nose segments, where the nose branches off; the nostrils' sound against the lips' (at 1 an m or n was 13-15 dB under the vowel and lost in "I'm pinned"; 2.5: about 9)
  const LIP0 = 40; // the lips: the last 4 segments (6 pushed out)
  // the tone of what comes out (a lift round 2.8 kHz, on the output: in the voice's own loop any filter set it ringing): the folds as
  // modelled meet a little more gently than real ones, and without it a vowel's 2-4 kHz came out 8-12 dB under the voice it replaced
  const OUT_EQ: [number, number, number][] = [[2800, 0.6, 7]];
  // the folds closing: fast (the speed quotient) and suddenly (1 - u^4: they meet at speed): what gives the voice its highs, set to the
  // spectrum of the voice this replaced (for i, 1-3 kHz within 2 dB of it)
  const CLOSE_K = 4, SQ0 = 2, SQ1 = 4;
  const RHO = 0.00114, PS0 = 7840; // air (g/cm^3); the lungs' pressure speaking (8 cm of water, dyn/cm^2)
  const PLACE: Record<Place, [number, number]> = { // where along the tract, and how wide the constriction is (segments)
    lips: [42, 1.6], labiodental: [42, 1.2], dental: [39, 1.1], alveolar: [37, 1.3], postalveolar: [35, 1.8], palatal: [30, 2.6], velar: [24, 2.6],
  };
  // ---- the phonemes (an IPA-ish key: ascii for the awkward ones)
  //   vowels   i (heed) I (hid) e (hayed) E (head) ae (had) a (hod) O (hawed) o (hoed) U (hood) u (who'd) V (hud) @ (the schwa) 3 (heard)
  //   stops    p b t d k g, ? (the glottal stop: uh-oh), 4 (the flap: the t in water)     affricates  tS (church) dZ (judge)
  //   nasals   m n N (ng)     fricatives  f v T (thin) D (this) s z S (shoe) Z (measure) h     approximants  w j (yes) l L (the dark l: full) r
  // The vowels' tongue and lips are fitted to a man's measured formants (tools/voice_render.mjs --fit: Hillenbrand et
  // al. 1995, the men's means), so they sound like the vowels they're named for. Fitted again on this tract (its side cavities, walls and
  // losses move them about 5%); o, U and u kept as they were (as close, and the tongue back where theirs is).
  const V = (ti: number, td: number, lip: number): Pose => ({ ti, td, lip, vel: 0, c: null, voice: 1, asp: 0, fric: 0 });
  const PH: Record<string, Pose & { dur: number; kind: 'vowel' | 'stop' | 'nasal' | 'fric' | 'approx' }> = {
    i: { ...V(30.5, 0.625, 1), dur: 0.16, kind: 'vowel' },
    I: { ...V(30.75, 0.825, 1.4), dur: 0.12, kind: 'vowel' },
    e: { ...V(31, 0.925, 1.6), dur: 0.15, kind: 'vowel' },
    E: { ...V(31, 1.375, 1.55), dur: 0.13, kind: 'vowel' },
    ae: { ...V(29.75, 1.25, 1.6), dur: 0.17, kind: 'vowel' },
    a: { ...V(14, 0.925, 1.6), dur: 0.17, kind: 'vowel' },
    O: { ...V(17.75, 0.725, 1), dur: 0.17, kind: 'vowel' },
    o: { ...V(16.75, 0.575, 0.8), dur: 0.15, kind: 'vowel' },
    U: { ...V(11.5, 0.425, 0.9), dur: 0.12, kind: 'vowel' },
    u: { ...V(16.75, 0.675, 0.6), dur: 0.15, kind: 'vowel' },
    V: { ...V(11, 0.5, 1.5), dur: 0.12, kind: 'vowel' },
    '@': { ...V(23.75, 0.725, 1.55), dur: 0.08, kind: 'vowel' },
    '3': { ...V(12, 1, 0.7), c: ['postalveolar', 0.45], sub: 1, dur: 0.15, kind: 'vowel' },
    p: { lip: 0, voice: 0, fric: 0.4, burst: 0.9, vot: 0.05, dur: 0.08, kind: 'stop' },
    b: { lip: 0, voice: 1, fric: 0.3, burst: 0.5, dur: 0.07, kind: 'stop' },
    t: { c: ['alveolar', 0], voice: 0, fric: 0.4, burst: 1, vot: 0.06, dur: 0.07, kind: 'stop' },
    d: { c: ['alveolar', 0], voice: 1, fric: 0.4, burst: 0.6, dur: 0.06, kind: 'stop' },
    k: { ti: 24, td: 0.9, c: ['velar', 0], voice: 0, fric: 0.35, burst: 1, vot: 0.07, dur: 0.08, kind: 'stop' },
    g: { ti: 24, td: 0.9, c: ['velar', 0], voice: 1, fric: 0.4, burst: 0.6, dur: 0.07, kind: 'stop' },
    '?': { voice: 0, glot: 1, fric: 0, burst: 0, dur: 0.05, kind: 'stop' },
    '4': { c: ['alveolar', 0], voice: 1, fric: 0.1, burst: 0.15, dur: 0.022, floor: 0.016, kind: 'stop' },
    tS: { ti: 28, td: 0.9, lip: 0.9, pro: 0.4, c: ['postalveolar', 0], voice: 0, fric: 0.3, teeth: 1, burst: 0.6, aff: 'S', dur: 0.13, kind: 'stop' },
    dZ: { ti: 28, td: 0.9, lip: 0.9, pro: 0.4, c: ['postalveolar', 0], voice: 1, fric: 0.2, teeth: 1, burst: 0.4, aff: 'Z', dur: 0.11, kind: 'stop' },
    m: { lip: 0, vel: 1, voice: 1, dur: 0.08, kind: 'nasal' },
    n: { c: ['alveolar', 0], vel: 1, voice: 1, dur: 0.07, kind: 'nasal' },
    N: { ti: 24, td: 0.9, c: ['velar', 0], vel: 1, voice: 1, dur: 0.08, kind: 'nasal' },
    f: { lip: 0.22, c: ['labiodental', 0.22], voice: 0, fric: 0.35, dur: 0.11, kind: 'fric' },
    v: { lip: 0.25, c: ['labiodental', 0.25], voice: 1, fric: 0.25, dur: 0.07, kind: 'fric' },
    T: { c: ['dental', 0.22], voice: 0, fric: 0.02, dur: 0.11, kind: 'fric' },
    D: { c: ['dental', 0.3], voice: 1, fric: 0.15, dur: 0.06, kind: 'fric' },
    s: { c: ['alveolar', 0.2], voice: 0, fric: 0.3, teeth: 1, dur: 0.13, kind: 'fric' },
    z: { c: ['alveolar', 0.22], voice: 1, fric: 0.2, teeth: 1, dur: 0.09, kind: 'fric' },
    S: { ti: 28, td: 0.9, lip: 0.9, pro: 0.5, c: ['postalveolar', 0.28], voice: 0, fric: 0.3, teeth: 1, dur: 0.13, kind: 'fric' },
    Z: { ti: 28, td: 0.9, lip: 0.9, pro: 0.5, c: ['postalveolar', 0.3], voice: 1, fric: 0.25, teeth: 1, dur: 0.09, kind: 'fric' },
    h: { voice: 0, asp: 1, fric: 0, dur: 0.08, kind: 'fric' },
    w: { ti: 20, td: 0.7, lip: 0.3, pro: 1, voice: 1, dur: 0.07, kind: 'approx' },
    j: { ti: 29, td: 0.4, lip: 1.3, voice: 1, dur: 0.06, kind: 'approx' },
    l: { c: ['alveolar', 0.55], ti: 18, td: 1.3, lat: 1, voice: 1, dur: 0.07, kind: 'approx' },
    L: { c: ['alveolar', 0.5], ti: 13, td: 0.8, lat: 1, voice: 1, dur: 0.08, kind: 'approx' },
    r: { ti: 25, td: 0.9, lip: 0.8, pro: 0.5, c: ['postalveolar', 0.6], sub: 1, voice: 1, dur: 0.08, kind: 'approx' },
  };
  // the diphthongs: glides from one vowel to another (each accent says how: ACCENTS below), aI (eye) aU (cow) OI (boy)
  PH.aI = { ...PH.a, dur: 0.2, kind: 'vowel' }; PH.aU = { ...PH.a, dur: 0.2, kind: 'vowel' }; PH.OI = { ...PH.O, dur: 0.2, kind: 'vowel' };
  // each vowel's own pitch: the high ones a little higher (the tongue pulls the larynx up), the low ones lower
  const F0V: Record<string, number> = { i: 0.04, u: 0.04, I: 0.025, U: 0.025, e: 0.015, o: 0.015, '3': 0.01, '@': 0, E: 0, V: -0.01, O: -0.02, ae: -0.02, a: -0.03 };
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
  //   fall    the pitch falling on through each long vowel
  //   creak   the voice going creaky as a phrase dies away
  //   rules   its own timing rules, and the sounds it says differently (Rule.to)
  // A stressed vowel is marked ' ("k 'O n t ae k t"), an emphasised one '' ; with no marks anywhere, every full vowel (not @) counts as
  // stressed. Southern (US): the drawl (stressed vowels long and broken into glides: "tact" as ta-yuhct, "bed" as beh-yuhd), the
  // Southern vowel shift (the front vowels gliding; i and e starting lower; u, U and o said further forward), "eye" as a long
  // "ah" (no glide), "aw" with an upglide (dawg as dah-oog), a nasal twang, and the pitch swinging wider and falling through
  // each long vowel.
  type Rw = [string, number, Partial<Pose>?][];
  interface Accent { rules?: Rule[]; len: number; rate: number; twang: number; pa: number; fall: number; creak: number; rw: Record<string, Rw>; always: string[] }
  const UF: Partial<Pose> = { ti: 29, td: 0.75, lip: 0.65 }, UUF: Partial<Pose> = { ti: 25.5, td: 0.85, lip: 0.9 }; // (u and U fronted: F2 about 1450 and 1390, fitted)
  const GLIDES: Record<string, Rw> = { aI: [['a', 0.55], ['I', 0.45]], aU: [['a', 0.55], ['U', 0.45]], OI: [['O', 0.5], ['I', 0.5]] };
  const ACCENTS: Record<string, Accent> = {
    general: { len: 1.15, rate: 1, twang: 0, pa: 0.06, fall: 0, creak: 0.3, always: ['aI', 'aU', 'OI'], rw: GLIDES },
    // the factions' (js/barks.ts voiceOf):
    // security: drilled radio talk. Quick and level (a small pitch accent, vowels kept short), every sound said, a stop at the end
    // of a phrase cut short and crisp
    security: { len: 1.05, rate: 1.06, twang: 0, pa: 0.035, fall: 0, creak: 0.15, always: ['aI', 'aU', 'OI'], rw: GLIDES, rules: [
      { when: '[stop+coda+final]', x: 0.8, why: 'clipped: a final stop cut short' },
      { when: '[V+unstressed]', x: 0.9 },
    ] },
    // pirate: rough dockside talk. The g dropped from -ing ("takin'"), the h from the start of a syllable ("'is 'ead"), th said as t
    // or d ("dere", "somet'in'"), a t at a word's end caught in the throat ("ge' down"), "eye" as a long "ah"; a slower drawl with a
    // wider tune that falls through the long vowels, an r after a vowel leaned on, and a creak as he trails off
    pirate: {
      len: 1.3, rate: 0.95, twang: 0.05, pa: 0.1, fall: 0.06, creak: 0.55, always: ['aI', 'aU', 'OI'],
      rw: { aI: [['a', 0.85], ['ae', 0.15]], aU: [['ae', 0.5], ['U', 0.5]], OI: [['O', 0.5], ['I', 0.5]] },
      rules: [
        { when: 'I [N+unstressed]', to: 'n', why: "the g dropped: takin', somet'in'" },
        { when: '[h+onset]', to: '', why: "the h dropped: 'is 'ead" },
        { when: '[D]', to: 'd', why: 'dis, dere' }, { when: '[T]', to: 't', why: "somet'in'" },
        { when: 'V [t+wend] C', to: '?', why: "a word's last t caught in the throat: ge' down" },
        { when: 'V [r+coda]', x: 1.6, why: 'an r after a vowel leaned on' },
      ],
    },
    southern: {
      len: 1.45, rate: 0.92, twang: 0.12, pa: 0.11, fall: 0.07, creak: 0.3, always: ['o', 'u', 'U', 'aI', 'aU', 'OI'],
      rw: {
        ae: [['ae', 0.45], ['I', 0.2], ['@', 0.35]], E: [['E', 0.5], ['I', 0.2], ['@', 0.3]], I: [['I', 0.55], ['i', 0.15], ['@', 0.3]],
        i: [['I', 0.35], ['i', 0.65]], e: [['E', 0.4], ['i', 0.6]], O: [['a', 0.5], ['o', 0.5, UUF]],
        o: [['@', 0.45], ['U', 0.55, UUF]], u: [['U', 0.3, UUF], ['u', 0.7, UF]], U: [['U', 1, UUF]],
        aI: [['a', 0.8], ['ae', 0.2]], aU: [['ae', 0.5], ['U', 0.5, UUF]], OI: [['o', 0.5], ['I', 0.25], ['@', 0.25]],
      },
    },
  };

  // ---- the tract's shape, from the articulators: the rest (the glottis narrow, the pharynx, the mouth), the tongue's body on it,
  // the jaw, the lips (pushed out: a longer lip tube), the tongue tip's constriction
  const REST = new Float64Array(N);
  for (let i = 0; i < N; i++) REST[i] = i < 6 ? 0.6 + i * 0.08 : i < 11 ? 1.1 + (i - 6) * 0.08 : 1.5;
  const TONGUE0 = 10, TONGUE1 = 39, SPAN = 13; // the tongue's body spans these segments; it's highest at ti, lowest SPAN segments away
  type Arts = { ti: number; td: number; tAt: number; tGap: number; tWd: number; lip: number; pro: number; jaw: number };
  const TIP_OFF = 3; // a tip gap this wide or more: the tip down, out of the way
  function shapeArts(out: Float64Array, a: Arts) {
    const l0 = LIP0 - Math.round(Math.max(0, Math.min(1, a.pro)) * 2);
    for (let i = 0; i < N; i++) {
      let d = REST[i];
      if (i >= TONGUE0 && i < TONGUE1) { // the tongue's body: a long hump, the gap td at its top and the tract wider by as much a span either side (pushed back into the pharynx, or down from the palate)
        const w = Math.min(1, (i - TONGUE0) / 3, (TONGUE1 - i) / 3), cc = Math.cos(Math.PI * Math.max(-1, Math.min(1, (i - a.ti) / SPAN)));
        d = d + (a.td - 1.5) * cc * w;
      }
      if (a.jaw > 0 && i >= 26 && i < l0) d += a.jaw * 0.35 * Math.min(1, (i - 26) / 6); // (the jaw dropped: the front of the mouth opened)
      if (i >= l0) d = a.lip;
      if (a.tGap < TIP_OFF && i >= 28) { const g = a.tGap + ((i - a.tAt) / a.tWd) ** 2 * 1.2; if (g < d) d = g; }
      out[i] = Math.max(0, Math.min(3.2, d));
    }
    return out;
  }
  // the shape for a phoneme's own pose (voice.html draws it; the fitting measures it)
  function poseArts(ti: number, td: number, lip: number, c: [Place, number] | null, pro = 0): Arts {
    const a: Arts = { ti, td, tAt: 37, tGap: TIP_OFF + 1, tWd: 1.3, lip, pro, jaw: 0 };
    if (c) {
      const [at, wd] = PLACE[c[0]], g = c[1];
      if (c[0] === 'lips' || c[0] === 'labiodental') a.lip = Math.min(a.lip, g);
      else if (c[0] === 'palatal' || c[0] === 'velar') { a.ti = at === 24 ? ti : at; a.td = g; }
      else { a.tAt = at; a.tWd = wd; a.tGap = g; }
    }
    return a;
  }
  function shape(out: Float64Array, ti: number, td: number, lip: number, c: [Place, number] | null, pro = 0) { return shapeArts(out, poseArts(ti, td, lip, c, pro)); }

  // ---- the glottal opening over a cycle (0..1): opening, then closing faster (the speed quotient), shut for the rest (the open quotient)
  // sharp: how suddenly the folds meet (0: they ease shut, 1: they snap shut; the snap is what makes the voice's highs)
  function pulse(ph: number, oq: number, sq: number, sharp = 1) {
    if (ph >= oq) return 0;
    const tp = (oq * sq) / (1 + sq);
    if (ph < tp) return 0.5 - 0.5 * Math.cos((Math.PI * ph) / tp);
    const u = (ph - tp) / (oq - tp);
    return sharp * (1 - u ** CLOSE_K) + (1 - sharp) * (0.5 + 0.5 * Math.cos(Math.PI * u));
  }
  // (kept for the page and tools that drew it: the old pulse's shape, its derivative's, from tenseness)
  function lfShape(tense: number) { const oq = Math.max(0.35, Math.min(0.85, 0.85 - 0.5 * tense)), sq = 1.5 + 2.5 * tense; return (t: number) => pulse(t, oq, sq); }

  // ---- a little DSP: noise, a biquad (RBJ's cookbook)
  function rng(seed: number) { let a = seed | 0 || 1; return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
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

  // ---- the tubes: waves both ways (pressure), scattering at each junction (Kelly-Lochbaum, as Pink Trombone writes it), a side
  // tube at a junction (three ways: the nose, the side cavities), each segment losing a little, the highs more (BETA: a one-tap
  // low-pass on every pass through a segment, the tract's viscous and thermal losses that rise with frequency)
  type Tube = { n: number; A: Float64Array; R: Float64Array; L: Float64Array; jR: Float64Array; jL: Float64Array; pR: Float64Array; pL: Float64Array; fade: number; beta: number; endR: number; gate: number; inR: number; branches: { at: number; t: Tube }[]; out: number };
  function tube(n: number, d: ArrayLike<number> | number, fade: number, beta: number, endR: number): Tube {
    const A = new Float64Array(n); for (let i = 0; i < n; i++) { const x = typeof d === 'number' ? d : d[i]; A[i] = x * x; }
    return { n, A, R: new Float64Array(n), L: new Float64Array(n), jR: new Float64Array(n + 1), jL: new Float64Array(n + 1), pR: new Float64Array(n + 1), pL: new Float64Array(n + 1), fade, beta, endR, gate: 1, inR: 0, branches: [], out: 0 };
  }
  // one step of a tube: the wave coming in at its start (inR), its far end reflecting endR (or, the tract, the lips' own: lipEnd)
  function stepTube(T: Tube, inR: number, lipEnd?: (r: number) => number) {
    const { n, A, R, L, jR, jL, branches } = T;
    jR[0] = inR;
    let bi = 0;
    for (let i = 1; i < n; i++) {
      const b = bi < branches.length && branches[bi].at === i ? branches[bi++] : null;
      if (b) {
        const Ab = b.t.A[0] * b.t.gate, sum = A[i - 1] + A[i] + Ab + 1e-9, kl = (2 * A[i - 1] - sum) / sum, kr = (2 * A[i] - sum) / sum, kb = (2 * Ab - sum) / sum;
        const r0 = R[i - 1], l0 = L[i], b0 = b.t.L[0];
        jL[i] = kl * r0 + (1 + kl) * (b0 + l0); jR[i] = kr * l0 + (1 + kr) * (r0 + b0); b.t.inR = kb * b0 + (1 + kb) * (l0 + r0);
        continue;
      }
      const r = ((A[i - 1] - A[i]) / (A[i - 1] + A[i] + 1e-9)) * (R[i - 1] + L[i]); jR[i] = R[i - 1] - r; jL[i] = L[i] + r;
    }
    jL[n] = lipEnd ? lipEnd(R[n - 1]) : R[n - 1] * T.endR;
    const f = T.fade, be = T.beta, ae = 1 - be, pR = T.pR, pL = T.pL;
    for (let i = 0; i < n; i++) { R[i] = (ae * jR[i] + be * pR[i]) * f; pR[i] = jR[i]; L[i] = (ae * jL[i + 1] + be * pL[i + 1]) * f; pL[i + 1] = jL[i + 1]; }
    T.out = R[n - 1];
    for (const b of branches) stepTube(b.t, b.t.inR);
  }
  // ---- the tract: the main tube, its walls, its side cavities, the nose (and its sinus)
  const WALL0 = 6, WALL1 = 40;
  function tract() {
    const T = tube(N, 1.5, 0.999, 0.02, 0);
    const d = new Float64Array(N);
    // the nose: a damped tube off the velum, narrow and long, opening at the nostrils; the maxillary sinus off it
    const nd = new Float64Array(NOSE); for (let i = 0; i < NOSE; i++) { const x = (2 * i) / NOSE, v = x < 1 ? 0.4 + 1.6 * x : 0.5 + 1.5 * (2 - x); nd[i] = Math.min(1.9, v); }
    const nose = tube(NOSE, nd, 0.985, 0.05, -0.85), sinus = tube(6, 0.9, 0.96, 0.05, 1); sinus.gate = 0.15; nose.branches.push({ at: 10, t: sinus });
    // the piriform sinuses: two pockets beside the larynx, closed at the bottom (a dip in the spectrum about 4-5 kHz)
    const piri = tube(5, 0.8, 0.99, 0.03, 1); piri.gate = 0.6;
    // the hollow under a curled tongue tip (r, er) and the channel round the tongue's sides (l): closed little tubes, opened when used
    const subl = tube(4, 0.9, 0.99, 0.03, 1); subl.gate = 0;
    const later = tube(4, 0.7, 0.99, 0.03, 1); later.gate = 0;
    T.branches.push({ at: 2, t: piri }, { at: NOSE_AT, t: nose }, { at: 33, t: subl }, { at: 36, t: later });
    T.branches.sort((a, b) => a.at - b.at);
    // the walls: each segment's wall a damped mass on a spring, pushed by the pressure in it; it takes a little of the wave, and
    // what it does is heard faintly through the neck and cheeks (all that's left of a b's voice while the lips are shut)
    const wx = new Float64Array(N), wv = new Float64Array(N);
    // the lips: an open end that sends the lows back into the mouth almost whole and lets the highs out (0.96 below about 2.5 kHz,
    // 0.7 above: a flat 0.85 made every vowel's F1 twice a voice's width, which sounds nasal)
    const LIP_LO = -0.96, LIP_HI = -0.7, kLip = 1 - Math.exp((-2 * Math.PI * 2500) / 96000);
    let lipLo = 0, wallOut = 0;
    const lipEnd = (r: number) => { lipLo += (r - lipLo) * kLip; return LIP_LO * lipLo + LIP_HI * (r - lipLo); };
    const WK = 0.0001, WM = 1, WR = 0.004, WS = 0.000012; // (the wall's coupling, mass, damping, stiffness per step: the wall itself resonant near 50 Hz and heavily damped, as flesh is; it raises F1 a little, most where F1 is low (i: +7%), as real walls do)
    return {
      d, T, noseT: nose, sub: subl, lat: later, R: T.R, L: T.L, get lip() { return T.out; }, get nose() { return nose.out; }, get wall() { return wallOut; },
      // after the diameters (d, and the velum's opening) change
      areas(vel: number) { for (let i = 0; i < N; i++) T.A[i] = d[i] * d[i]; nose.gate = (0.01 + vel * 0.45) ** 2 / nose.A[0]; },
      // one step: the wave in at the glottis (rG: how much of what comes back it reflects), noise put in at a segment (half each way,
      // or forward only), the lips' and nose's out
      step(src: number, rG: number, at = -1, noise = 0, fat = -1, fnoise = 0) {
        stepTube(T, rG * T.L[0] + src, lipEnd);
        const R = T.R, L = T.L;
        if (noise && at >= 0 && at < N) { R[at] += noise * 0.5; L[at] += noise * 0.5; }
        if (fnoise && fat >= 0 && fat < N) R[fat] += fnoise;
        let wo = 0;
        for (let i = WALL0; i < WALL1; i++) { const p = R[i] + L[i], a = (p * WK - WS * wx[i] - WR * wv[i]) / WM; wv[i] += a; wx[i] += wv[i]; const q = wv[i] * 0.5; R[i] -= q; L[i] -= q; wo += wv[i]; }
        wallOut = wo;
      },
      reset() { for (const t of [T, nose, sinus, piri, subl, later]) { t.R.fill(0); t.L.fill(0); t.pR.fill(0); t.pL.fill(0); } wx.fill(0); wv.fill(0); lipLo = 0; },
    };
  }

  // ---- timing rules: a filter over the phonemes. Each is a pattern and what it does to the sound it picks out: its length (x a
  // factor, min a floor after; every length rule that matches applies, their factors multiplied), what's said instead (to; the first
  // that matches, before anything's timed), or its pose (pose). A pattern is items in a row, one of them in [brackets] (the sound
  // changed), the rest the sounds before and after it:
  //   an item     alternatives split by |, each features joined by + (all must hold), a feature negated by a leading !
  //   features    a phoneme (n, I, aI); V or C; vowel stop nasal fric approx; voiced unvoiced; onset nucleus coda (its place in its
  //               syllable); stressed unstressed emph (its syllable's vowel); final first (in the phrase's last or first syllable;
  //               a phrase ends at a pause or the end); wordfinal wordinitial (in its word's last or first syllable); wstart wend (its
  //               word's first or last sound); poly (in a word of more than one syllable); * anything
  //   #           the edge of the phrase (its start or end, or a pause)
  // Words are split by / in the string ("g 'E t / I m"); with none, the phrase is one word. A length given ("n:0.4") is left alone.
  //   { when: '[n+coda+final]', x: 3 }       a phrase's last n held three times as long ("I'm pinnnned")
  //   { when: 'aI [m]', min: 0.08 }          the m after "I" at least 80 ms
  //   { when: 'V [t+wend] C', to: '?' }      a word's last t before a consonant a glottal stop
  // Many are Klatt's (1979) duration rules, in this frame: the syllable timing first, then these.
  const RULES: Rule[] = [
    // what's said differently
    { when: 'V+stressed [t|d] V+unstressed', to: '4', why: 'the flap: the t in water, get it' },
    { when: '[l+coda]', to: 'L', why: 'the dark l at the end of a syllable: full, fall' },
    { when: 's [p|t|k]', pose: { vot: 0.008 }, why: 'no breath after s: spin, stop, sky' },
    { when: 'p|t|k [l|r|w|j]', pose: { voice: 0.4, abd: 0.3 }, why: 'l r w j partly voiceless after p t k: play, try, quick' },
    // the vowel by what closes its syllable
    { when: '[V] fric+voiced+coda', x: 1.45, why: 'a vowel before a voiced consonant ending its syllable is longer (most of what tells pinned from pint)' },
    { when: '[V] stop+voiced+coda|nasal+coda', x: 1.3 },
    { when: '[V+final] stop+unvoiced+coda|fric+unvoiced+coda', x: 0.85, why: 'and shorter before a voiceless one' },
    // the end of a phrase drawn out
    { when: '[V+final]', x: 1.2, why: "the phrase's last syllable is drawn out" },
    { when: '[nasal+coda+final]', x: 1.6, why: 'and its closing sounds most: a final nasal most of all ("I\'m pinned": its n 34 ms, heard as "I pit")' },
    { when: '[approx+coda+final]', x: 1.8 },
    { when: '[stop+coda+final|fric+coda+final]', x: 1.5 },
    { when: '[nasal+coda+!final]', x: 1.8, why: 'a nasal ending a syllable mid-phrase: the m in "I\'m pinned" ran into the p\'s closure, its murmur 40 ms and unheard' },
    // Klatt's: by the word, the cluster, the emphasis
    { when: '[V+!wordfinal]', x: 0.88, why: "a vowel not in its word's last syllable a little shorter" },
    { when: '[V+poly]', x: 0.92, why: 'and in a longer word' },
    { when: '[C+!wstart]', x: 0.92, why: "a consonant not starting its word a little shorter" },
    { when: 'C [C] C', x: 0.75, why: 'a consonant inside a cluster shorter' },
    { when: '[emph]', x: 1.35, why: 'an emphasised syllable longer' },
  ];
  type RTok = { syl?: number; ph: string; given: number | null; vowel: boolean; stressed: boolean; emph: boolean; dur: number; pos: 'onset' | 'nucleus' | 'coda'; final: boolean; first: boolean; sylSt: boolean; sylEm: boolean; w: number; wstart: boolean; wend: boolean; wfinal: boolean; winit: boolean; poly: boolean; over?: Partial<Pose> };
  // each sound's place in its syllable and word. A syllable to a vowel; in a word, between two vowels a lone consonant starts the
  // next syllable, in a cluster the first ends the one before (cat-tle, con-tact); before a word's first vowel and after its last are
  // its own (a word with no vowel joins the one before). Whether that's the phrase's last or first syllable, the word's.
  function syllabify(toks: RTok[]) {
    let w0 = 0, sid = 0;
    for (let k = 0; k <= toks.length; k++) {
      if (k < toks.length && toks[k].ph !== '_') continue;
      const W = toks.slice(w0, k);
      // the words, and in each the syllables: [start, vowel, end) for each
      const syl: [number, number, number][] = [];
      let i = 0;
      while (i < W.length) {
        let j = i; while (j < W.length && (j === i || W[j].w === W[i].w)) j++;
        const vi: number[] = []; for (let x = i; x < j; x++) if (W[x].vowel) vi.push(x);
        if (!vi.length) { if (syl.length) syl[syl.length - 1][2] = j; else syl.push([i, -1, j]); i = j; continue; }
        const cut = [i]; for (let q = 1; q < vi.length; q++) { const gap = vi[q] - vi[q - 1] - 1; cut.push(vi[q - 1] + 1 + (gap <= 1 ? 0 : 1)); } cut.push(j);
        for (let q = 0; q < vi.length; q++) syl.push([cut[q], vi[q], cut[q + 1]]);
        for (let x = i; x < j; x++) { W[x].wstart = x === i; W[x].wend = x === j - 1; W[x].poly = vi.length > 1; }
        i = j;
      }
      syl.forEach(([a, v, b], q) => {
        sid++;
        const wFirst = q === 0 || W[syl[q - 1][0]].w !== W[a].w, wLast = q === syl.length - 1 || W[syl[q + 1][0]].w !== W[a].w;
        for (let x = a; x < b; x++) {
          const t = W[x]; t.syl = sid; t.pos = v < 0 ? 'coda' : x < v ? 'onset' : x === v ? 'nucleus' : 'coda'; t.final = q === syl.length - 1; t.first = q === 0;
          t.sylSt = v >= 0 && W[v].stressed; t.sylEm = v >= 0 && W[v].emph; t.wfinal = wLast; t.winit = wFirst;
        }
      });
      w0 = k + 1;
    }
  }
  const ruleCache = new Map<string, { items: string[][][]; at: number }>();
  const FEATS = new Set(['*', '#', 'V', 'C', 'voiced', 'unvoiced', 'onset', 'nucleus', 'coda', 'stressed', 'unstressed', 'emph', 'final', 'first', 'wordfinal', 'wordinitial', 'wstart', 'wend', 'poly', 'vowel', 'stop', 'nasal', 'fric', 'approx']);
  function parseRule(when: string) {
    let r = ruleCache.get(when); if (r) return r;
    for (const f of when.replace(/[[\]|+!]/g, ' ').split(/\s+/)) if (f && !FEATS.has(f) && !PH[f]) throw new Error(`voice: no rule feature ${f} (in "${when}")`);
    const parts = when.trim().split(/\s+/); let at = parts.findIndex((p) => p.startsWith('['));
    if (at < 0) at = 0;
    const items = parts.map((p) => p.replace(/^\[|\]$/g, '').split('|').map((alt) => alt.split('+')));
    r = { items, at }; ruleCache.set(when, r); return r;
  }
  function feat(t: RTok | null, f: string): boolean {
    if (f.startsWith('!')) return !feat(t, f.slice(1));
    if (f === '#') return !t;
    if (!t) return false;
    const P = PH[t.ph];
    switch (f) {
      case '*': return true; case 'V': return t.vowel; case 'C': return !t.vowel;
      case 'voiced': return P.voice! > 0 && !t.vowel; case 'unvoiced': return !t.vowel && !(P.voice! > 0);
      case 'onset': case 'nucleus': case 'coda': return t.pos === f;
      case 'stressed': return t.sylSt; case 'unstressed': return !t.sylSt; case 'emph': return t.sylEm;
      case 'final': return t.final; case 'first': return t.first; case 'wordfinal': return t.wfinal; case 'wordinitial': return t.winit;
      case 'wstart': return t.wstart; case 'wend': return t.wend; case 'poly': return t.poly;
      case 'vowel': case 'stop': case 'nasal': case 'fric': case 'approx': return P.kind === f;
      default: return t.ph === f;
    }
  }
  // rules as text, one to a line: the pattern, then x<factor> and/or min<seconds>, or >ph (said instead: >n, >d,@ for two, >- dropped)
  // ("[n+coda+final] x3", "aI [m] min0.09"); // a comment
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
  const matcher = (toks: RTok[]) => {
    const at = (k: number) => (k >= 0 && k < toks.length && toks[k].ph !== '_' ? toks[k] : null); // (a pause or the ends: the phrase's edge, #)
    const m = (t: RTok | null, item: string[][]) => item.some((alt) => alt.every((f) => feat(t, f)));
    return (r: Rule, k: number) => { const { items, at: ti } = parseRule(r.when); return items.every((it, j) => m(at(k + j - ti), it)); };
  };
  // the rules that change the sounds (to) and their poses (pose): each sound the first sound-changing rule that matches it, all
  // matched against the sounds as they were
  function applySubs(toks: RTok[], rules: Rule[]): RTok[] {
    const subs = rules.filter((r) => r.to != null), poses = rules.filter((r) => r.pose && r.to == null); if (!subs.length && !poses.length) return toks;
    syllabify(toks);
    const hit = matcher(toks), out: RTok[] = [];
    toks.forEach((t, k) => {
      if (t.ph === '_') { out.push(t); return; }
      const ru = subs.find((r) => hit(r, k));
      const list = ru ? ru.to!.split(/\s+/).filter(Boolean).map((p) => { const vowel = PH[p].kind === 'vowel'; return { ...t, ph: p, vowel, stressed: vowel && t.stressed }; }) : [t];
      for (const r of poses) if (hit(r, k)) for (const x of list) x.over = { ...(x.over || {}), ...r.pose };
      out.push(...list);
    });
    return out;
  }
  function applyRules(toks: RTok[], rules: Rule[]) {
    rules = rules.filter((r) => r.to == null && (r.x != null || r.min != null));
    const hit = matcher(toks), mult = toks.map(() => 1), floor = toks.map(() => 0);
    for (const ru of rules) for (let k = 0; k < toks.length; k++) {
      if (toks[k].ph === '_' || toks[k].given != null) continue;
      if (hit(ru, k)) { mult[k] *= ru.x ?? 1; floor[k] = Math.max(floor[k], ru.min ?? 0); }
    }
    toks.forEach((t, k) => { if (t.ph !== '_' && t.given == null) t.dur = Math.max(floor[k], t.dur * mult[k]); });
  }

  // ---- what's to be said, as a timeline: each phoneme's span, its pose, its neighbours'
  interface Seg { ph: string; t0: number; t1: number; st: boolean; emph: boolean; g: number; g0: number; g1: number; pose: Pose & { kind: string }; kind: string; nb: Pose; prevVoiceless: boolean }
  function plan(seq: (string | [string, number])[], rate = 1, acc: Accent = ACCENTS.general, timing: 'syllable' | 'phoneme' = 'syllable', lead = 0.06, tail = 0.12, o: { rules?: Rule[]; baseRules?: Rule[] } = {}) {
    const name = (s: string | [string, number]) => (Array.isArray(s) ? s[0] : s);
    const marked = seq.some((s) => name(s).startsWith("'"));
    type It = { ph: string; dur: number; over?: Partial<Pose>; st?: boolean; emph?: boolean; g?: number };
    const items: It[] = []; let g = 0;
    // the phonemes, their stresses, their words
    const allRules = [...(o.baseRules ?? RULES), ...(acc.rules || []), ...(o.rules || [])];
    let toks: RTok[] = [], w = 0;
    for (const s of seq) {
      let ph = name(s); const given = Array.isArray(s) ? s[1] : null;
      if (ph === '/') { w++; continue; }
      const em = ph.startsWith("''"), st = ph.startsWith("'"); ph = ph.replace(/^'+/, '');
      if (!PH[ph] && ph !== '_') throw new Error('voice: no phoneme ' + ph);
      if (ph === '_') w++;
      const vowel = !!PH[ph] && PH[ph].kind === 'vowel';
      toks.push({ ph, given, vowel, stressed: vowel && (em || (marked ? st : ph !== '@')), emph: vowel && em, dur: 0, pos: 'onset', final: false, first: false, sylSt: false, sylEm: false, w, wstart: false, wend: false, wfinal: false, winit: false, poly: false });
      if (ph === '_') w++;
    }
    toks = applySubs(toks, allRules); // (an accent's sounds first: what's said, then how long)
    const pace = rate * acc.rate;
    // each one's own length: the table's, a stressed vowel the accent's longer, an unstressed one shorter (phoneme timing, and what
    // syllable timing shares a syllable's time by)
    for (const k of toks) if (k.ph !== '_') k.dur = PH[k.ph].dur * (k.vowel ? (k.stressed ? acc.len : marked ? 0.8 : 1) : 1) / pace;
    syllabify(toks);
    if (timing === 'syllable') {
      // Syllable timing: every syllable the same time (a stressed one longer, an unstressed one shorter), shared among its sounds by
      // their own lengths, each kept to a floor (a crowded syllable stretches rather than crush a stop into a click)
      const SYL = SYLLABLE / pace, FLOOR: Record<string, number> = { vowel: 0.05, stop: 0.035, nasal: 0.035, fric: 0.045, approx: 0.03 };
      const groups = new Map<number, RTok[]>();
      for (const t of toks) if (t.ph !== '_' && t.syl != null) { if (!groups.has(t.syl)) groups.set(t.syl, []); groups.get(t.syl)!.push(t); }
      for (const sy0 of groups.values()) {
        const v = sy0.find((x) => x.vowel); if (!v) continue;
        const sy = sy0.filter((x) => x.given == null);
        const T = SYL * (marked ? (v.stressed ? STRESS_K : 0.8) : v.stressed ? 1 : 0.8) * (v.stressed ? acc.len / ACCENTS.general.len : 1), tot = sy.reduce((a, x) => a + x.dur, 0);
        for (const x of sy) x.dur = Math.max((PH[x.ph].floor ?? FLOOR[PH[x.ph].kind]) / Math.sqrt(pace), (x.dur / tot) * T);
      }
    }
    // then the timing rules (RULES, the accent's, the caller's): a filter over the phonemes, each stretching what its pattern picks out
    applyRules(toks, allRules);
    for (const k of toks) {
      const ph = k.ph, dur = ph === '_' ? (k.given ?? PAUSE) : (k.given ?? k.dur); // (a pause is its own length, whatever the pace)
      const rw = k.vowel && acc.rw[ph] && (k.stressed || acc.always.includes(ph)) ? acc.rw[ph] : null;
      g++;
      if (rw) for (const [p, q, over] of rw) items.push({ ph: p, dur: dur * q, over: { ...(k.over || {}), ...(over || {}) }, st: k.stressed, emph: k.emph, g });
      else if (ph !== '_' && PH[ph].aff) { items.push({ ph, dur: dur * 0.55, over: k.over, st: false, g }); items.push({ ph: PH[ph].aff!, dur: dur * 0.45, over: { ...(k.over || {}), teeth: 1 }, st: false, g }); } // (an affricate: a closure, opening into its fricative)
      else items.push({ ph, dur, over: k.over, st: k.stressed, emph: k.emph, g });
    }
    const vow = (k: number, dir: number) => { for (let j = k; j >= 0 && j < items.length; j += dir) if (PH[items[j].ph] && PH[items[j].ph].kind === 'vowel') return PH[items[j].ph]; return null; };
    const segs: Seg[] = []; let t = lead;
    items.forEach((it, k) => {
      if (it.ph === '_') { t += it.dur; return; } // a pause
      const P = { ...PH[it.ph], ...(it.over || {}) }, nb = vow(k + 1, 1) || vow(k - 1, -1) || PH['@'];
      const pv = segs.length && segs[segs.length - 1].t1 >= t - 1e-6 ? segs[segs.length - 1] : null;
      segs.push({ ph: it.ph, t0: t, t1: t + it.dur, pose: P, kind: P.kind, st: !!it.st, emph: !!it.emph, g: it.g || 0, g0: 0, g1: 0, nb, prevVoiceless: !!pv && pv.kind !== 'vowel' && !(pv.pose.voice! > 0) });
      t += it.dur;
    });
    for (const sg of segs) { const same = segs.filter((x) => x.g === sg.g); sg.g0 = same[0].t0; sg.g1 = same[same.length - 1].t1; } // (a glide's pieces: the vowel's whole time, for its pitch)
    return { segs, T: t + tail };
  }

  // a value along [u, v] points (u 0..1, in order), straight between them
  function lerpPts(p: [number, number][], u: number) { if (u <= p[0][0]) return p[0][1]; for (let i = 1; i < p.length; i++) if (u <= p[i][0]) { const [u0, v0] = p[i - 1], [u1, v1] = p[i]; return v0 + ((v1 - v0) * (u - u0)) / Math.max(1e-6, u1 - u0); } return p[p.length - 1][1]; }

  // ---- the articulators: each its targets over time (what the phonemes that use it ask of it), and its own speed
  const ARTS = ['ti', 'td', 'tAt', 'tGap', 'tWd', 'lip', 'pro', 'jaw', 'vel', 'voice', 'abd', 'lat', 'sub', 'fric', 'teeth'] as const;
  type ArtK = (typeof ARTS)[number];
  // time constants (s) of a critically damped follow: the lips and the tip quick, the tongue's body slower, the jaw slower still
  const TAU: Record<ArtK, number> = { ti: 0.012, td: 0.007, tAt: 0.008, tGap: 0.0035, tWd: 0.008, lip: 0.0035, pro: 0.012, jaw: 0.014, vel: 0.008, voice: 0.003, abd: 0.005, lat: 0.006, sub: 0.008, fric: 0.003, teeth: 0.004 };
  const SHUT = -0.25; // (a closure's target: pressed past touching, so it shuts cleanly)
  // what a phoneme asks of each articulator (what it leaves out, it doesn't)
  function artsOf(sg: Seg, twang: number, effort: number, breath: number): Partial<Record<ArtK, number>> {
    const P = sg.pose, a: Partial<Record<ArtK, number>> = {}, vowel = sg.kind === 'vowel';
    if (vowel) { a.ti = P.ti; a.td = P.td! + effort * 0.12; a.lip = P.lip! * (1 + effort * 0.15); a.tGap = TIP_OFF + 1; a.jaw = effort * (P.td! > 0.9 ? 1 : 0.5); a.pro = P.pro ?? 0; }
    else {
      if (P.ti != null) { a.ti = P.ti; a.td = P.td; }
      if (P.lip != null) a.lip = P.lip === 0 ? SHUT : P.lip;
      if (P.pro != null) a.pro = P.pro;
    }
    if (P.c) {
      const [place, gap] = P.c, [at, wd] = PLACE[place], gg = gap === 0 ? SHUT : gap;
      if (place === 'lips' || place === 'labiodental') a.lip = gg;
      else if (place === 'palatal' || place === 'velar') { a.ti = place === 'velar' ? Math.max(19, Math.min(29, 0.45 * 24 + 0.55 * sg.nb.ti!)) : at; a.td = gg; } // (the k in "key" forward, in "coo" back)
      else { a.tAt = at; a.tWd = wd; a.tGap = gg; }
    }
    a.vel = P.vel ?? (vowel ? twang : 0);
    a.lat = P.lat ?? 0; a.sub = P.sub ?? 0; a.fric = P.fric ?? (vowel || sg.kind === 'approx' || sg.kind === 'nasal' ? 0.02 : 0.3); a.teeth = P.teeth ?? 0;
    // the glottis: together and vibrating for the voice, held apart for a voiceless sound (wide for h), pressed shut for a glottal stop
    if (P.glot) { a.voice = 0; a.abd = -0.2; }
    else {
      const v = P.voice ?? 1;
      a.voice = v > 0 ? Math.min(1, v + 0.4) : 0;
      a.abd = P.abd ?? (v > 0.5 ? 0.02 * breath : P.asp ? 0.7 : 0.5);
    }
    return a;
  }

  // ---- render: a phoneme string (space-separated: "a s a", or [ph, seconds] pairs; / between words) to samples
  function render(seq: string | (string | [string, number])[], o: VoiceOpts = {}) {
    // size: the tract's length against the 16 cm it's built for (1.08: a bigger man's, every resonance 8% lower). The 44 segments
    // stay; the tract is run that much slower and what it makes resampled to the output's rate, so the time and the pitch keep.
    const srOut = o.sr || 48000, size = o.size ?? 1.05, sr = srOut / size, f0 = o.pitch || 90, tense = o.tense ?? 0.8, loud = o.loud ?? 1, rnd = rng(o.seed ?? 7);
    const list = typeof seq === 'string' ? seq.trim().split(/\s+/).map((w): string | [string, number] => { const [p, d] = w.split(':'); return d ? [p, +d] : p; }) : seq; // ("a:0.4": a length given)
    const acc = ACCENTS[o.accent || 'general'] || ACCENTS.general, { segs, T } = plan(list, o.rate ?? 1.7, acc, o.timing || 'syllable', 0.06, 0.12, o);
    const push = Math.max(0.2, o.push ?? 1), attack = Math.max(0.003, o.attack ?? 0.05), rough = Math.max(0, Math.min(1, o.rough ?? 0)), effort = Math.max(0, Math.min(1, o.effort ?? 0)), breath = o.breath ?? 1, creak = o.creak ?? acc.creak, tune = o.tune || 'statement';
    const n = Math.ceil(T * sr), out = new Float32Array(n), dt = 1 / sr;
    const DBG: number[][] | undefined = (globalThis as any).__vdbg; // (a probe for the tuning tools: the source's state every 24 samples)
    const tr = tract(), dd = tr.d;
    const gauss = () => (rnd() + rnd() + rnd() + rnd() - 2) * 1.73; // (about a unit normal)
    const HB = [-0.0322, 0, 0.2822, 0.5, 0.2822, 0, -0.0322], hb = new Float64Array(7); // (a half-band low-pass: the tract runs at twice the output's rate, and what's above the output's Nyquist would fold back down as grit)
    const nzF = [biquad(sr * 2, 'hp', 400, 0.7), biquad(sr * 2, 'lp', 9000, 0.7)], aspF = bandpass(sr * 2, 2200, 0.5);
    const outLp = biquad(sr, 'lp', Math.min(9000, sr * 0.45), 0.6);
    // (and a shout brighter: the folds slam harder, and a shouted voice's 2-5 kHz comes up 8-10 dB on a said one's)
    const OEQ = [...OUT_EQ.map(([f, q, db]) => biquad(sr, 'peak', f, q, db + effort * 6)), biquad(sr, 'peak', 4200, 0.8, effort * 5 + rough * 3), ...(o.loss ?? []).map(([f, q]) => biquad(sr, 'lp', f, q))]; // (loss: low-passes on the output, [[Hz, Q], ...])
    // ---- the articulators' targets: each phoneme's held through the middle of its time (a vowel its middle half; a stop from a
    // third in to its end, so it closes on the way in and opens at once; a glide hardly at all, it's mostly movement), eased to the
    // next across the boundary; an articulator a phoneme leaves alone goes on from the last target to the next through it
    const HOLD: Record<string, [number, number]> = { vowel: [0.25, 0.25], stop: [0.35, 0], nasal: [0.25, 0.25], fric: [0.2, 0.2], approx: [0.4, 0.4] };
    type Key = { h0: number; h1: number; v: number };
    const keys: Record<ArtK, Key[]> = Object.fromEntries(ARTS.map((k) => [k, [] as Key[]])) as any;
    const restOf = (sg: Seg | null): Partial<Record<ArtK, number>> => ({ lip: sg ? Math.max(0.8, sg.pose.lip ?? sg.nb.lip ?? 1) : 1.2, tGap: TIP_OFF + 1, vel: 0.1, voice: 0, abd: -0.1, lat: 0, sub: 0, fric: 0, teeth: 0, jaw: 0, pro: 0 });
    // (the glottis, the velum and the noise change at a phoneme's edges, not across the whole glide from one to the next: their own,
    // longer holds)
    const QUICK: Partial<Record<ArtK, [number, number]>> = { voice: [0.08, 0.08], abd: [0.08, 0.08], fric: [0.1, 0.1], teeth: [0.1, 0.1], vel: [0.15, 0.15] };
    const put = (vals: Partial<Record<ArtK, number>>, h0: number, h1: number, sg?: Seg) => {
      for (const k of ARTS) if (vals[k] != null) {
        const q = sg && QUICK[k]; if (q) { const du = sg!.t1 - sg!.t0, qb = sg!.kind === 'stop' ? 0 : q[1]; keys[k].push({ h0: sg!.t0 + q[0] * du, h1: sg!.t1 - qb * du, v: vals[k]! }); }
        else keys[k].push({ h0, h1, v: vals[k]! });
      }
    };
    segs.forEach((sg, i) => {
      const [a, b] = HOLD[sg.kind], du = sg.t1 - sg.t0;
      if (i === 0) { const s = artsOf(sg, acc.twang, effort, breath); put({ ...s, voice: 0, abd: 0.12, fric: 0 }, sg.t0 - 0.05, sg.t0 - 0.05); } // (the mouth already in place, the folds about to close)
      put(artsOf(sg, acc.twang, effort, breath), sg.t0 + a * du, sg.t1 - b * du, sg);
      // a voiceless stop's release: the folds still apart for vot seconds (the breath after p, t, k), then together for the voice
      if (sg.kind === 'stop' && sg.pose.vot) put({ voice: 0, abd: 0.45 }, sg.t1, sg.t1 + sg.pose.vot * 0.6);
      const nx = segs[i + 1];
      // a stop opens at once at its end: whatever made the closure heads for the next sound's opening straight away (not eased across
      // the next sound's first quarter, as the rest are: that held a p shut 20 ms into the vowel)
      if (sg.kind === 'stop' && nx) {
        const me = artsOf(sg, acc.twang, effort, breath), na = artsOf(nx, acc.twang, effort, breath), open: Partial<Record<ArtK, number>> = {};
        if ((me.lip ?? 1) <= 0) open.lip = na.lip ?? Math.max(0.8, nx.nb.lip ?? 1.2);
        if ((me.tGap ?? 9) <= 0) open.tGap = na.tGap ?? TIP_OFF + 1;
        if ((me.td ?? 9) <= 0) open.td = na.td ?? nx.nb.td ?? 1;
        put(open, sg.t1 + 0.012, sg.t1 + 0.012);
      }
      if (nx && nx.t0 - sg.t1 > 0.02) { const m = Math.min(0.04, (nx.t0 - sg.t1) / 3); put(restOf(sg), sg.t1 + m, nx.t0 - m); } // (a pause: the voice stops, the mouth rests, the folds held shut)
      if (!nx) put(restOf(sg), sg.t1 + 0.06, sg.t1 + 0.06);
    });
    for (const k of ARTS) keys[k].sort((x, y) => x.h0 - y.h0);
    const sm = (u: number) => { u = Math.max(0, Math.min(1, u)); return u * u * (3 - 2 * u); };
    const kIdx: Record<string, number> = {};
    const targetOf = (k: ArtK, t: number, def: number) => {
      const K = keys[k]; if (!K.length) return def;
      let i = kIdx[k] || 0; while (i < K.length - 1 && t >= K[i + 1].h0) i++; kIdx[k] = i;
      const A = K[i]; if (t < A.h0) return A.v; if (t <= A.h1 || i === K.length - 1) return A.v;
      const B = K[i + 1]; return A.v + (B.v - A.v) * sm((t - A.h1) / Math.max(1e-4, B.h0 - A.h1));
    };
    // the articulators now (position and speed), starting where they're first asked to be
    const DEF: Record<ArtK, number> = { ti: 20, td: 1.5, tAt: 37, tGap: TIP_OFF + 1, tWd: 1.3, lip: 1.2, pro: 0, jaw: 0, vel: 0, voice: 0, abd: 0.12, lat: 0, sub: 0, fric: 0, teeth: 0 };
    const X: Record<ArtK, number> = {} as any, Vv: Record<ArtK, number> = {} as any;
    for (const k of ARTS) { X[k] = targetOf(k, -1, DEF[k]); Vv[k] = 0; kIdx[k] = 0; }
    const arts: Arts = { ti: 0, td: 0, tAt: 0, tGap: 0, tWd: 0, lip: 0, pro: 0, jaw: 0 };
    // ---- the source's state
    let ltLo = 0, usLo = 0, phase = 0, jit = 1, shim = 1, cyc = 0, vib = 0, Po = 0, Ug = 0, UgLo = 0, hpx = 0, hp = 0, mp = 0, paS = 0;
    const kUg = 0.6, kLo = 1 - Math.exp((-2 * Math.PI * 40) / (sr * 2)); // (the glottal flow eased a little: the air in the glottis has mass; its slow part, kept out of the tubes)
    // the windpipe: a wide tube below the glottis, open into the lungs at its far end (which mostly absorb)
    const SUBN = 22, sub = tube(SUBN, 1.8, 0.995, 0.03, -0.3);
    const Zt = (RHO * 35000) / (Math.PI / 4 * 0.6 * 0.6), Zs = (RHO * 35000) / (Math.PI / 4 * 1.8 * 1.8); // (the tubes' impedance at the glottis: flow to pressure)
    const KG = 2.2e-4, KC = 1e-3, RE_C = 400, RE_G = 1200; // (the turbulence's strength at the glottis and at a gap, and where it starts)
    const SHARP = 1, MU = 1.86e-4; // (air's viscosity; the glottis 1.4 cm long, 0.3 cm thick, in its resistance) // (how much the sound either side of the glottis pushes back on the flow through it)
    const oqOf = (tn: number) => Math.max(0.3, Math.min(0.85, 0.85 - 0.5 * tn)), sqOf = (tn: number) => SQ0 + SQ1 * tn;
    let oq = oqOf(tense), sq = sqOf(tense);
    // the pitch's tune: the line falling over a statement, rising at a question's end
    const tuneAt = (u: number) => tune === 'question' ? 0.06 - 0.08 * u + 0.32 * sm((u - 0.62) / 0.38) : tune === 'continue' ? 0.04 - 0.06 * u + 0.08 * sm((u - 0.75) / 0.25) : 0.12 * (1 - u) - 0.06;
    let si = 0, mi = -1, md = 9, Ac = 1, Aout = 1, Ps = 0, Amean = 0, Aosc = 0, Uc = 0; const NA = ARTS.length;
    for (let s = 0; s < n; s++) {
      const t = s / sr;
      while (si < segs.length - 1 && t >= segs[si].t1) si++;
      const sg = segs.length ? segs[Math.min(si, segs.length - 1)] : null, inside = !!sg && t >= sg.t0 && t < sg.t1;
      // the articulators (each after its target, critically damped), the shape they make, and the air in it: every 4th sample (they
      // move at under 100 Hz; done every sample it was most of the cost)
      if ((s & 3) === 0) {
        const dt4 = dt * 4;
        for (let j = 0; j < NA; j++) { const k = ARTS[j], w = 1 / TAU[k], tg = targetOf(k, t, DEF[k]), acc2 = w * w * (tg - X[k]) - 2 * w * Vv[k]; Vv[k] += acc2 * dt4; X[k] += Vv[k] * dt4; }
        arts.ti = X.ti; arts.td = X.td; arts.tAt = X.tAt; arts.tGap = X.tGap; arts.tWd = Math.max(0.6, X.tWd); arts.lip = X.lip; arts.pro = X.pro; arts.jaw = Math.max(0, X.jaw);
        shapeArts(dd, arts);
        tr.areas(Math.max(0, Math.min(1, X.vel)));
        tr.sub.gate = Math.max(0, Math.min(1, X.sub)); tr.lat.gate = Math.max(0, Math.min(1, X.lat)) * 0.8;
        mi = -1; md = 9; for (let i = 12; i < N; i++) if (dd[i] < md) { md = dd[i]; mi = i; }
        // ---- the air: the mouth's pressure behind its narrowest gap (built while it's shut, let go at the release)
        Ac = (Math.PI / 4) * md * md; const An = (Math.PI / 4) * (0.01 + Math.max(0, X.vel) * 0.45) ** 2; Aout = Ac + An + 0.0015;
        const ampC = o.amp ? lerpPts(o.amp, t / T) : 1, lungs = Math.min(1, (t + 0.02) / attack, Math.max(0, (T - t) / 0.06));
        Ps = PS0 * push * (1 + effort * 0.9) * (0.75 + 0.25 * loud) * ampC * lungs;
        const voicing = Math.max(0, Math.min(1, X.voice)) * Math.max(0, 1 - Math.max(0, X.abd) * 1.6); // (folds held wide apart can't vibrate)
        Amean = Math.max(0, X.abd) * 0.5 + 0.006 * breath * voicing; Aosc = 0.17 * voicing;
        const AgDC = Amean + Aosc * oq * 0.45;
        const Cw = 0.0006 * (1 + 1.5 * Math.max(0, Math.min(1, X.voice))); // (the cavity's give: more for a voiced stop, the throat widened to keep the air flowing)
        const PoEq = Ps * AgDC * AgDC / (AgDC * AgDC + Aout * Aout + 1e-12), dn = Aout / Math.sqrt(2 * RHO * Math.max(Po, 50)) + AgDC / Math.sqrt(2 * RHO * Math.max(Ps - Po, 50)), tau = Cw / Math.max(1e-9, dn); Po += (PoEq - Po) * (1 - Math.exp(-dt4 / tau));
        Uc = Ac * Math.sqrt((2 * Math.max(0, Po)) / RHO); // the flow through the gap (cm^3/s)
      }
      // ---- the pitch: the tune, the stresses, each vowel's own, the consonants' pull (down in b, d, z; up after p, t, s), a wobble
      vib += (rnd() - 0.5) * 0.002; vib *= 0.999;
      let pa = 0, mpT = 0;
      if (sg && inside && sg.kind === 'vowel') {
        const u = (t - sg.g0) / Math.max(1e-3, sg.g1 - sg.g0);
        if (sg.st) pa = acc.pa * (sg.emph ? 2.2 : 1) * Math.sin(Math.PI * Math.min(1, u * 1.4)) + acc.fall * (0.5 - u);
        mpT = (F0V[sg.ph] ?? 0) + (sg.prevVoiceless ? 0.07 * Math.max(0, 1 - (t - sg.t0) / 0.06) : 0);
      } else if (sg && inside && (sg.kind === 'stop' || sg.kind === 'fric') && sg.pose.voice! > 0) mpT = -0.05;
      paS += (pa - paS) * 0.002; mp += (mpT - mp) * 0.004;
      const uT = t / T, end = Math.max(0, (uT - 0.75) / 0.25) * creak;
      const f = o.contour ? f0 * (lerpPts(o.contour, uT) + 0.006 * Math.sin(2 * Math.PI * 5.2 * t) + vib + mp * 0.5) : f0 * (1 + tuneAt(uT) + paS + mp + 0.006 * Math.sin(2 * Math.PI * 5.2 * t) + vib) * (1 - 0.22 * end);
      // ---- the noise sources: the air through the glottis (breath, h) and through the gap (hiss, the burst), by how fast it goes
      let o2 = 0;
      for (let h = 0; h < 2; h++) {
        phase += (f * jit) / (sr * 2);
        if (phase >= 1) {
          // a new cycle: the folds are never quite regular. Jitter (its length, about 0.7%) and shimmer (its strength, about 5%); the
          // voice a little tenser on a stressed vowel, laxer as the phrase dies away; creaky at its very end (cycles alternating
          // long and short, strong and weak, the folds shut longer)
          phase -= 1; cyc++;
          const alt = cyc % 2 ? 1 : -1;
          jit = 1 + gauss() * (0.007 + 0.035 * rough) + alt * (0.18 * end + 0.1 * rough); shim = Math.max(0.4, 1 + gauss() * (0.05 + 0.2 * rough) + alt * (0.35 * end + 0.3 * rough)); // (strain: the folds irregular, cycles alternating long and short, strong and weak)
          const tn = Math.max(0, Math.min(0.95, tense + (paS > 0.02 ? 0.04 : 0) + effort * 0.08 - 0.15 * Math.max(0, (uT - 0.7) / 0.3) + 0.3 * end));
          oq = oqOf(tn) * (1 - 0.35 * end); sq = sqOf(tn);
        }
        const Ag = Amean + Aosc * shim * pulse(phase, oq, sq, SHARP);
        // the flow through the glottis, solved together with the tubes either side of it: the pressure across it (the lungs' less the
        // mouth's, and what the waves arriving at it from above and below add) is what the flow loses to the air's viscosity (Rv U)
        // and its speed (Bernoulli: rho/2 (U/A)^2), less what the flow itself sends into the tubes (their impedances Zt and Zs). A
        // quadratic in U, solved outright: so the voice and the tubes act on each other each step without the loop running away (as
        // a pressure fed back from the step before did). The tubes' impedance holds back only what the flow does beyond the steady
        // flow through the folds' held-open part (Udc: an h's, a voiceless sound's), and the slow part of the pressure is the
        // aerodynamics' (Po); the tubes get the rest, the sound
        const Lt = tr.L[0], Us = sub.R[SUBN - 1]; ltLo += (Lt - ltLo) * kLo; usLo += (Us - usLo) * kLo;
        const Udc = Amean * Math.sqrt((2 * Math.max(0, Ps - Po)) / RHO), B = Ps - Po + 2 * ((Us - usLo) - (Lt - ltLo)) + (Zt + Zs) * Udc, AgS = Math.max(Ag, 1e-5), qa = RHO / 2 / (AgS * AgS), qb = 12 * MU * 0.3 * 1.96 / (AgS * AgS * AgS) + Zt + Zs;
        const Ub = Ag <= 1e-5 ? 0 : Math.sign(B) * (-qb + Math.sqrt(qb * qb + 4 * qa * Math.abs(B))) / (2 * qa);
        Ug += (Ub - Ug) * kUg; const dU = Ug - Udc; UgLo += (dU - UgLo) * kLo;
        const Uac = dU - UgLo;
        // turbulence at the glottis: breath (h, the air after p, t, k, a breathy voice)
        // (the noise's pressure as turbulence makes it: rho U^3 / A^2.5, once the flow's fast enough to be turbulent: its Reynolds
        // number, U / sqrt(A) here, past a threshold)
        const AgN = Math.max(Ag, 0.004), Ugp = Math.max(0, Ug), Reg = Ugp / Math.sqrt(AgN), nzG = KG * RHO * Ugp ** 3 / AgN ** 2.5 * sm((Reg - RE_G) / RE_G);
        let ng = 0; if (nzG > 0) { let z = rnd() * 2 - 1; z = aspF(z); ng = z * nzG; }
        // turbulence at the gap: the hiss of a fricative, a stop's burst (the air let go), where the jet hits the teeth for a sibilant
        const AcN = Math.max(Ac, 0.002), Ucn = Math.max(0, Uc + Uac * (Ac / Aout)), Rec = Ucn / Math.sqrt(AcN), nzC = KC * RHO * Ucn ** 3 / AcN ** 2.5 * sm((Rec - RE_C) / RE_C) * Math.max(0.05, X.fric);
        let nc = 0; if (nzC > 0 && mi >= 0) { let z = rnd() * 2 - 1; for (const fl of nzF) z = fl(z); nc = z * Math.min(nzC, 1.5e4); }
        const teeth = Math.max(0, Math.min(1, X.teeth));
        const src = Zt * Uac;
        tr.step(src, 1, mi + 1, nc * (1 - teeth), teeth > 0.01 ? 41 : -1, nc * teeth);
        if (DBG && h === 0 && s % 24 === 0) DBG.push([t, Po, Uc, Ug, nc, ng, Ac, Ag, X.abd, X.voice, X.tGap, src]);
        if (ng) { tr.R[1] += ng * 0.5; tr.L[1] += ng * 0.5; }
        // the windpipe: the flow drawn from its top
        subStep(sub, Zs * Uac);
        for (let j = 6; j > 0; j--) hb[j] = hb[j - 1];
        hb[0] = tr.lip + tr.nose * NOSE_GAIN + tr.wall * WALL_GAIN;
      }
      for (let j = 0; j < 7; j++) o2 += hb[j] * HB[j];
      o2 = outLp(o2); for (const q of OEQ) o2 = q(o2); // (a gentle roll-off above 9 kHz, outside the voice's loop: what's up there is mostly the tube's own ringing)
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
  // the windpipe's step: its top is the glottis (index SUBN-1 here: the wave going up arrives there), its bottom the lungs. The flow
  // into the glottis leaves it as a wave going down (src, negative), and what comes up reflects off the glottis by its opening
  function subStep(T: Tube, src: number) {
    // (laid out bottom (0) to top (n-1): R runs up toward the glottis, L down toward the lungs; the glottis's own resistance is in the
    // flow's solution, so here its top is a closed end the flow is drawn from)
    const n = T.n, { R, L } = T, rTop = 1;
    const up = R[n - 1], down0 = L[0];
    for (let i = n - 1; i > 0; i--) R[i] = R[i - 1] * T.fade;
    R[0] = down0 * T.endR * T.fade;
    for (let i = 0; i < n - 1; i++) L[i] = L[i + 1] * T.fade;
    L[n - 1] = (rTop * up - src) * T.fade;
  }

  // ---- for the fitting (tools/voice_render.mjs --fit): a static shape's resonances, from the tract's impulse response
  function formants(ti: number, td: number, lip: number, sr = 48000, M = 4096, vel = 0, c: [Place, number] | null = null, x: { sub?: number; lat?: number; pro?: number } = {}) {
    const tr = tract(); shape(tr.d, ti, td, lip, c, x.pro ?? 0); tr.areas(vel); tr.sub.gate = x.sub ?? 0; tr.lat.gate = (x.lat ?? 0) * 0.8;
    const ir = new Float64Array(M);
    for (let s = 0; s < M; s++) { let o2 = 0; for (let h = 0; h < 2; h++) { tr.step(s === 0 && h === 0 ? 1 : 0, 0.9); o2 += tr.lip + tr.nose; } ir[s] = o2; }
    // the magnitude spectrum to 4 kHz, by a plain DFT at 10 Hz steps (no FFT needed for this), its peaks
    const mags: number[] = [], fs: number[] = [];
    for (let f = 100; f <= 4000; f += 10) {
      let re = 0, im = 0, cr = 1, ci = 0; const w = (2 * Math.PI * f) / sr, wr = Math.cos(w), wi = -Math.sin(w);
      for (let s = 0; s < M; s++) { re += ir[s] * cr; im += ir[s] * ci; const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t; } // (e^-iws by rotation: no trig in the loop)
      mags.push(Math.hypot(re, im)); fs.push(f);
    }
    const pk: number[] & { bw?: number[] } = [], bw: number[] = [];
    for (let i = 1; i < mags.length - 1; i++) if (mags[i] > mags[i - 1] && mags[i] >= mags[i + 1]) {
      const a = mags[i - 1], b = mags[i], c2 = mags[i + 1], dx = (0.5 * (a - c2)) / (a - 2 * b + c2 || 1); pk.push(fs[i] + dx * 10);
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

'use strict';
// What NPCs say in a fight (docs/npc-audio-cues.md): the moments the AI decides something, each a kind of bark, a few lines of each
// in each faction's voice and register, who says it, and how often (cooldowns, so a fight isn't a wall of shouting). Said in the
// synthesized voice (js/voice.ts). Nothing here plays anything: pick() says what's said when, voiceOf() in whose voice, and
// fromRec() reads a combat-lab recording (js/combatlab.ts) into the barks of the fight, for tools/lab_film.mjs's soundtrack.
// The game's own hookup (the server raising them as they happen) comes after.
//
// The lines are written in the voice's phonemes (js/voice.ts PH: ' before a stressed vowel, _ a pause), with their English beside them.
// Tiers sound different: thugs and guards, raiders and officers shout, and say a lot; the better ones (tactical and operator,
// veteran and elite) are terse, quieter and say less; an elite's flank is silent. Security are procedural; pirates taunt and swear
// (mildly). Security pass contacts and positions over the radio; pirates shout.
import { HumanPick } from './humanpick.js';
import type { VoiceOpts } from './voice.js';
export type BarkKind = 'contact' | 'callout' | 'cover' | 'moving' | 'reload' | 'rush' | 'grenade' | 'mandown' | 'pinned' | 'relocate' | 'fallback' | 'moveup' | 'lost' | 'alert' | 'broken' | PainKind;
// the sounds of being hurt: never on the radio, never thinned by tier (nobody chooses to cry out)
export type PainKind = 'grunt' | 'yell' | 'death' | 'moan';
type Line = [string, string]; // [English, phonemes]
type Lines = Partial<Record<BarkKind, Line[]>>;
export interface Bark { t: number; e: number; kind: BarkKind; text: string; ph: string; radio: boolean; loud: boolean; fac: 'sec' | 'pir'; vox?: VoiceOpts }
export const Barks = (() => {
  // each kind: its priority (1: the player should hear it), the chance it's said when it comes up, and its cooldowns: the same speaker
  // (s), anyone on the same side (side)
  const KIND: Record<BarkKind, { pri: number; p: number; cd: number; side: number }> = {
    contact: { pri: 1, p: 1, cd: 8, side: 3 }, callout: { pri: 1, p: 0.45, cd: 6, side: 4 }, cover: { pri: 1, p: 0.8, cd: 5, side: 2 },
    moving: { pri: 1, p: 0.6, cd: 4, side: 1.5 }, reload: { pri: 1, p: 0.75, cd: 4, side: 1.5 }, rush: { pri: 1, p: 0.9, cd: 5, side: 2 },
    grenade: { pri: 1, p: 1, cd: 3, side: 1 }, mandown: { pri: 2, p: 0.9, cd: 4, side: 2 }, pinned: { pri: 2, p: 0.6, cd: 8, side: 3 },
    relocate: { pri: 2, p: 0.5, cd: 6, side: 3 }, fallback: { pri: 2, p: 0.8, cd: 6, side: 3 }, moveup: { pri: 2, p: 0.5, cd: 6, side: 3 },
    lost: { pri: 2, p: 0.6, cd: 8, side: 4 }, alert: { pri: 3, p: 0.4, cd: 20, side: 5 }, broken: { pri: 2, p: 0.9, cd: 20, side: 2 },
    grunt: { pri: 1, p: 1, cd: 0.7, side: 0 }, yell: { pri: 1, p: 1, cd: 1.2, side: 0 }, death: { pri: 1, p: 1, cd: 9, side: 0 }, moan: { pri: 2, p: 1, cd: 3.5, side: 0 },
  };
  const TALK = [1, 0.9, 0.65, 0.45]; // how much each tier talks (0: thugs and guards .. 3: elites and operators)
  const L = (s: string): Line[] => s.split('|').map((x) => { const [en, ph] = x.split('=').map((y) => y.trim()); return [en, ph]; });
  // ---- the lines: [faction][register], register 'loud' for tiers 0-1, 'terse' for 2-3
  const LINES: Record<'sec' | 'pir', Record<'loud' | 'terse', Lines>> = {
    sec: {
      loud: {
        contact: L("Contact! = k 'a n t ae k t | Contact front! = k 'a n t ae k t _:0.05 f r 'V n t | He's here! = h i z / h 'I r"),
        callout: L("Left side! = l 'E f t / s 'aI d | Right side! = r 'aI t / s 'aI d | Over there! = o v @ r / D 'E r | He's by the bar! = h i z / b aI / D @ / b 'a r"),
        cover: L("Covering! = k 'V v @ r I N | Got you covered! = g 'a t / j u / k 'V v @ r d"),
        moving: L("Moving! = m 'u v I N"),
        reload: L("Reloading! = r i l 'o d I N | Cover me, reloading! = k 'V v @ r / m i _:0.05 r i l 'o d I N"),
        rush: L("Push! = p 'U S | Move in! = m 'u v / 'I n"),
        grenade: L("Frag out! = f r 'ae g / 'aU t | Grenade! = g r @ n 'e d"),
        mandown: L("Man down! = m 'ae n / d 'aU n | Officer down! = 'O f @ s @ r / d 'aU n"),
        pinned: L("Taking fire! = t 'e k I N / f 'aI r | I'm pinned! = aI m / p 'I n d"),
        relocate: L("Moving! = m 'u v I N"),
        fallback: L("Fall back! = f 'O l / b 'ae k | Falling back! = f 'O l I N / b 'ae k"),
        moveup: L("Moving up! = m 'u v I N / 'V p | Pushing up! = p 'U S I N / 'V p"),
        lost: L("Lost him! = l 'O s t / I m | Where'd he go? = w 'E r d / i / g 'o"),
        alert: L("Heard something. = h '3 r d / s 'V m T I N | What was that? = w 'V t / w @ z / D 'ae t"),
        broken: L("I'm hit! = aI m / h 'I t | I'm out, I'm out! = aI m / 'aU t _:0.05 aI m / 'aU t"),
      },
      terse: {
        contact: L("Contact. = k 'a n t ae k t"),
        callout: L("One, left. = w 'V n _:0.04 l 'E f t | One, right. = w 'V n _:0.04 r 'aI t | Upstairs. = 'V p s t 'E r z"),
        cover: L("Covering. = k 'V v @ r I N"),
        moving: L("Moving. = m 'u v I N"),
        reload: L("Changing. = tS 'e n dZ I N"),
        rush: L("Push. = p 'U S"),
        grenade: L("Frag out. = f r 'ae g / 'aU t"),
        mandown: L("Man down. = m 'ae n / d 'aU n"),
        pinned: L("Pinned. = p 'I n d"),
        relocate: L("Relocating. = r i l 'o k e t I N"),
        fallback: L("Falling back. = f 'O l I N / b 'ae k"),
        moveup: L("Moving up. = m 'u v I N / 'V p"),
        lost: L("Lost him. = l 'O s t / I m | Eyes on? = 'aI z / 'a n"),
        broken: L("I'm hit. = aI m / h 'I t"),
      },
    },
    pir: {
      loud: {
        contact: L("There he is! = D 'E r / h i / 'I z | There he is, get him! = D 'E r / h i / 'I z _:0.05 g 'E t / I m"),
        callout: L("Over here! = o v 3 / h 'I r | He's by the bar! = h i z / b aI / D @ / b 'a r | He's right there! = h i z / r 'aI t / D 'E r"),
        cover: L("Keep his head down! = k 'i p / h I z / h 'E d / d 'aU n | Shoot! Shoot! = S 'u t _:0.06 S 'u t"),
        moving: L("Going! = g 'o I N | Go, go, go! = g 'o _:0.04 g 'o _:0.04 g 'o"),
        reload: L("I'm dry! = aI m / d r 'aI | Cover me! = k 'V v @ r / m i"),
        rush: L("He's dry, get him! = h i z / d r 'aI _:0.05 g 'E t / I m | Get him! = g 'E t / I m"),
        grenade: L("Grenade! = g r @ n 'e d | Eat this! = 'i t / D 'I s"),
        mandown: L("They got Rico! = D e / g 'a t / r 'i k o | They got him! = D e / g 'a t / I m"),
        pinned: L("I'm pinned! = aI m / p 'I n d | Can't move! = k 'ae n t / m 'u v"),
        relocate: L("Moving! = m 'u v I N"),
        fallback: L("Back, back! = b 'ae k _:0.04 b 'ae k"),
        moveup: L("Go go! = g 'o / g 'o"),
        lost: L("Where'd he go? = w 'E r d / i / g 'o | Where is he? = w 'E r / I z / h 'i"),
        alert: L("What was that? = w 'V t / w @ z / D 'ae t"),
        broken: L("Screw this! = s k r 'u / D 'I s | I'm out of here! = aI m / 'aU t / @ v / h 'I r"),
      },
      terse: {
        contact: L("There. = D 'E r"),
        callout: L("Over here. = o v 3 / h 'I r"),
        cover: L("Cover. = k 'V v @ r"),
        moving: L("Going. = g 'o I N"),
        reload: L("Dry. = d r 'aI"),
        rush: L("Now. = n 'aU"),
        grenade: L("Frag. = f r 'ae g"),
        mandown: L("Man down. = m 'ae n / d 'aU n"),
        lost: L("Where? = w 'E r"),
        broken: L("Screw this. = s k r 'u / D 'I s"),
      },
    },
  };
  // ---- each speaker's voice: their body's (the one the rig draws them with, js/humanpick.ts), so a woman sounds like one and a big
  // man like one. Per body: pitch (Hz), size (the tract's length against a man's 16 cm: shorter is higher in every resonance),
  // tenseness and breath (air in the voice). Women's voices an octave-ish up, their tracts 8-16% shorter, more breath in them; the
  // older ones lower and rougher. Then a little of each person's own (from their id: two of a body aren't the same man), and the
  // faction's: pirates laxer and quicker. A shout higher and tenser.
  const BODY: Record<string, [number, number, number, number]> = {
    m01: [102, 1.06, 0.78, 1], m02: [92, 1.12, 0.76, 1.1], m03: [98, 1.13, 0.8, 1], m04: [88, 1.1, 0.82, 0.9], m05: [110, 1.0, 0.8, 1],
    m06: [115, 1.02, 0.76, 1.1], m07: [86, 1.08, 0.68, 1.7], m08: [120, 1.0, 0.82, 1], m09: [82, 1.16, 0.78, 1.1], m10: [105, 1.08, 0.8, 1],
    f01: [195, 0.88, 0.72, 1.5], f02: [185, 0.9, 0.76, 1.3], f03: [215, 0.84, 0.7, 1.6], f04: [170, 0.92, 0.78, 1.2], f05: [180, 0.93, 0.74, 1.4],
    f06: [200, 0.88, 0.7, 1.5], f07: [172, 0.9, 0.66, 1.9], f08: [178, 0.9, 0.8, 1.2], f09: [205, 0.86, 0.74, 1.4], f10: [210, 0.86, 0.72, 1.5],
  };
  function hash(n: number) { let h = (n * 2654435761) >>> 0; h ^= h >>> 15; h = Math.imul(h, 2246822519) >>> 0; h ^= h >>> 13; return (h >>> 0) / 4294967296; }
  const bodyOf = (id: number) => HumanPick.npc(id);
  const sexOf = (id: number): 'm' | 'f' => (bodyOf(id).startsWith('f') ? 'f' : 'm');
  function voiceOf(id: number, fac: 'sec' | 'pir', loud: boolean): VoiceOpts {
    const [p0, z0, t0, br] = BODY[bodyOf(id)] || BODY.m01, a = hash(id), b = hash(id + 7919), c = hash(id + 104729);
    const pitch = p0 * (0.95 + a * 0.1), size = z0 * (0.98 + b * 0.04), tense = t0 + (c - 0.5) * 0.06 - (fac === 'pir' ? 0.05 : 0);
    return { pitch: loud ? pitch * 1.18 : pitch, size, tense: loud ? Math.min(0.92, tense + 0.08) : tense, breath: br, rate: fac === 'pir' ? 1.85 : 1.75, accent: fac === 'pir' ? 'pirate' : 'security', effort: loud ? 0.6 : 0.1, seed: id };
  }
  // ---- the sounds of being hurt, a few of each (one picked by who and when), as a voice makes them: a vowel or a hum with its own
  // pitch and loudness over it (the contour and amp points, js/voice.ts), whoever's voice it is (a woman's cry is hers). The
  // subtitle says what it is.
  type Pain = { ph: string; contour: [number, number][]; amp: [number, number][]; tense?: number; breath?: number; loud?: number };
  const PAIN: Record<PainKind, { sub: string; v: Pain[] }> = {
    grunt: { sub: '[grunts]', v: [
      { ph: "h 'V:0.09", contour: [[0, 1.25], [0.4, 1.38], [1, 1.0]], amp: [[0, 1], [0.6, 0.8], [1, 0]], tense: 0.1 },
      { ph: "?:0.03 'V:0.1", contour: [[0, 1.3], [0.3, 1.4], [1, 0.95]], amp: [[0, 0.9], [0.5, 1], [1, 0]], tense: 0.12 },
      { ph: "?:0.03 'a:0.08 h:0.05", contour: [[0, 1.35], [0.5, 1.3], [1, 1.0]], amp: [[0, 1], [0.6, 0.7], [1, 0]], tense: 0.1, breath: 2 },
      { ph: "N:0.11", contour: [[0, 1.15], [0.4, 1.3], [1, 0.95]], amp: [[0, 0.8], [0.4, 1], [1, 0]], tense: 0.08 },
    ] },
    yell: { sub: '[cries out]', v: [
      { ph: "?:0.02 'a:0.34", contour: [[0, 1.3], [0.25, 1.65], [0.6, 1.45], [1, 1.0]], amp: [[0, 0.6], [0.2, 1], [0.8, 0.85], [1, 0]], tense: 0.15, loud: 1.2 },
      { ph: "?:0.02 'ae:0.3", contour: [[0, 1.4], [0.3, 1.7], [1, 1.1]], amp: [[0, 0.7], [0.2, 1], [0.85, 0.8], [1, 0]], tense: 0.15, loud: 1.2 },
      { ph: "'a:0.16 _:0.05 'a:0.26", contour: [[0, 1.4], [0.3, 1.55], [0.45, 1.3], [0.7, 1.6], [1, 1.0]], amp: [[0, 1], [0.35, 0.8], [0.5, 0.9], [0.9, 0.7], [1, 0]], tense: 0.15, loud: 1.2 },
      { ph: "'O:0.3 h:0.08", contour: [[0, 1.35], [0.3, 1.55], [1, 0.95]], amp: [[0, 0.8], [0.25, 1], [0.8, 0.7], [1, 0]], tense: 0.12, breath: 2 },
    ] },
    death: { sub: '[death cry]', v: [
      { ph: "'a:0.45 h:0.15", contour: [[0, 1.4], [0.3, 1.25], [1, 0.7]], amp: [[0, 1], [0.5, 0.7], [1, 0]], tense: 0.05, breath: 2.5 },
      { ph: "'o:0.4 h:0.12", contour: [[0, 1.3], [0.2, 1.35], [1, 0.65]], amp: [[0, 0.9], [0.4, 0.75], [1, 0]], tense: 0.02, breath: 2.5 },
      { ph: "'V:0.3 h:0.2", contour: [[0, 1.2], [1, 0.6]], amp: [[0, 1], [0.3, 0.6], [1, 0]], tense: -0.05, breath: 3 },
    ] },
    moan: { sub: '[moans]', v: [
      { ph: "'V:0.55 N:0.3", contour: [[0, 0.95], [0.5, 1.05], [1, 0.8]], amp: [[0, 0], [0.2, 0.6], [0.7, 0.5], [1, 0]], tense: -0.18, breath: 2.5, loud: 0.5 },
      { ph: "'o:0.6", contour: [[0, 1.0], [0.4, 1.08], [1, 0.82]], amp: [[0, 0], [0.25, 0.55], [0.75, 0.45], [1, 0]], tense: -0.2, breath: 3, loud: 0.5 },
      { ph: "h 'V:0.45 h:0.1", contour: [[0, 0.9], [0.5, 1.0], [1, 0.78]], amp: [[0, 0], [0.3, 0.55], [1, 0]], tense: -0.2, breath: 3, loud: 0.45 },
    ] },
  };
  // how a body makes them: the lungs squeezed hard and fast (a grunt's push is the belly's, sudden), the voice pressed and strained
  // (rough), the folds shut tight first and bursting open (the glottal stop at the start of a grunt or a cry)
  const STRAIN: Record<PainKind, { push: number; attack: number; rough: number; effort: number }> = {
    grunt: { push: 2.4, attack: 0.008, rough: 0.45, effort: 0.8 },
    yell: { push: 3.2, attack: 0.015, rough: 0.5, effort: 1 },
    death: { push: 2.6, attack: 0.02, rough: 0.6, effort: 0.9 },
    moan: { push: 1.4, attack: 0.08, rough: 0.3, effort: 0.2 },
  };
  function painOf(kind: PainKind, e: number, t: number, fac: 'sec' | 'pir'): Bark {
    const set = PAIN[kind], P = set.v[Math.floor(hash(e * 31 + Math.round(t * 10)) * set.v.length)], v = voiceOf(e, fac, false);
    const K = STRAIN[kind];
    const vox: VoiceOpts = { ...v, contour: P.contour, amp: P.amp, tense: Math.max(0.3, Math.min(0.95, (v.tense ?? 0.75) + (P.tense || 0))), breath: (v.breath ?? 1) * (P.breath || 1), loud: P.loud ?? 1, rate: 1, accent: 'general', effort: K.effort, push: K.push, attack: K.attack, rough: K.rough, creak: kind === 'moan' || kind === 'death' ? 0.7 : 0 }; // (a cry has no accent: its h kept)
    return { t, e, kind, text: set.sub, ph: P.ph, radio: false, loud: kind === 'yell' || kind === 'death', fac, vox };
  }
  const facOf = (wear: string): 'sec' | 'pir' => (wear === 'pirate' ? 'pir' : 'sec');
  const tierOf = (doc: string) => { const m = /(\d+)\s*$/.exec(doc || ''); return m ? Math.max(0, Math.min(3, +m[1])) : 1; };
  // ---- the picker: a bark of this kind from this speaker now, or null (the chance, the cooldowns, someone else already saying it)
  function picker(seed = 1) {
    let a = seed | 0 || 1; const rnd = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const lastS = new Map<string, number>(), lastSide = new Map<string, number>(), busy = new Map<number, number>(), lastLine = new Map<string, number>();
    return (t: number, e: number, side: number, fac: 'sec' | 'pir', tier: number, kind: BarkKind): Bark | null => {
      const K = KIND[kind], reg = tier >= 2 ? 'terse' : 'loud', set = LINES[fac][reg][kind];
      if (!set || !set.length) return null; // (nothing to say: an elite's silence)
      if ((busy.get(e) ?? -9) > t) return null; // (still saying the last one)
      if (t - (lastS.get(e + ':' + kind) ?? -99) < K.cd || t - (lastSide.get(side + ':' + kind) ?? -99) < K.side) return null;
      if (rnd() > K.p * TALK[tier]) return null;
      let i = Math.floor(rnd() * set.length); const k = fac + reg + kind; if (set.length > 1 && i === lastLine.get(k)) i = (i + 1) % set.length; lastLine.set(k, i); // (not the same line twice running)
      const [text, ph] = set[i], words = ph.split(/\s+/).filter((x) => /'?[aeiouIEOUV@3]/.test(x)).length; // (roughly its syllables, for how long it takes)
      lastS.set(e + ':' + kind, t); lastSide.set(side + ':' + kind, t); busy.set(e, t + 0.25 + words * 0.16);
      return { t, e, kind, text, ph, radio: fac === 'sec' && (kind === 'contact' || kind === 'callout' || kind === 'mandown'), loud: reg === 'loud', fac };
    };
  }
  // ---- a combat-lab recording's barks: its events (and the frames, for who's near and who's pinned) through the picker, in order
  function fromRec(rec: any, seed = 1): Bark[] {
    const pick = picker(seed), out: Bark[] = [], ents = rec.ents || {}, C = rec.cols as string[], ix = (k: string) => C.indexOf(k);
    const iId = ix('id'), iX = ix('x'), iZ = ix('z'), iFl = ix('flags'), FL = rec.flags || {};
    const frames = rec.frames as any[];
    const frameAt = (t: number) => { let lo = 0, hi = frames.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (frames[m][0] <= t) lo = m; else hi = m - 1; } return frames[lo]; };
    const able = (row: any) => !(row[iFl] & ((FL.down || 128) | (FL.broken || 256)));
    const who = (e: number) => ents[e] || ents[String(e)];
    const cand: [number, number, BarkKind][] = []; // [t, speaker, kind]
    const SK: Record<string, BarkKind | null> = { callout: 'callout', cover: 'cover', covered: 'moving', hop: 'moving', tacReload: null, exploit: 'rush', flush: 'grenade', displace: 'relocate', fallback: 'fallback', reach: 'moveup', bound: 'moveup', flank: null, preaim: null };
    const evs = rec.events as any[];
    for (let k = 0; k < evs.length; k++) {
      const [t, kind, d] = evs[k]; if (!d || d.e == null) continue;
      if (kind === 'contact' && d.role === 'S') cand.push([t, d.e, 'contact']);
      else if (kind === 'skill' && SK[d.k]) cand.push([t, d.e, SK[d.k]!]);
      else if (kind === 'reload') cand.push([t, d.e, 'reload']);
      else if (kind === 'broken') cand.push([t, d.e, 'broken']);
      else if (kind === 'lost') { const back = evs.some((q, j) => j > k && q[0] - t < 2 && q[1] === 'see' && q[2] && q[2].e === d.e); if (!back) cand.push([t + 2, d.e, 'lost']); } // (lost a while: not a blink)
      else if (kind === 'alert') { const sees = evs.some((q, j) => j > k && q[0] - t < 0.6 && q[1] === 'see' && q[2] && q[2].e === d.e); if (!sees) cand.push([t + 0.4, d.e, 'alert']); }
      else if (kind === 'out' && (d.fate === 'down' || d.fate === 'dead')) { // (man down: the nearest of theirs still up within 15 m says it)
        const f = frameAt(t), me = f[1].find((r: any) => r[iId] === d.e), side = who(d.e) && who(d.e).side;
        if (me) { let best = null, bd = 15; for (const r of f[1]) { if (r[iId] === d.e || !who(r[iId]) || who(r[iId]).side !== side || !able(r)) continue; const dd = Math.hypot(r[iX] - me[iX], r[iZ] - me[iZ]); if (dd < bd) { bd = dd; best = r[iId]; } } if (best != null) cand.push([t + 0.3, best, 'mandown']); }
      }
    }
    // hurt: a hit's grunt (a light one) or cry (a heavy one), a death cry, and moans while down and bleeding
    const pain: [number, number, PainKind][] = [], lastPain = new Map<number, number>();
    for (const [t, kind, d] of evs) {
      if (!d || d.e == null) continue;
      if (kind === 'hit') pain.push([t, d.e, d.k ? 'death' : d.d >= 18 ? 'yell' : 'grunt']);
      else if (kind === 'out' && d.fate === 'down') pain.push([t + 0.05, d.e, 'yell']);
    }
    { const downF = FL.down || 128, since = new Map<number, number>(), next = new Map<number, number>(), nM = new Map<number, number>(); // (at most four each, 6-12 s apart)
      for (const f of frames) for (const r of f[1]) {
        const id = r[iId], dn = !!(r[iFl] & downF) && r[C.indexOf('hp')] > 0;
        if (!dn) { since.delete(id); continue; }
        if (!since.has(id)) { since.set(id, f[0]); next.set(id, f[0] + 2.5 + hash(id) * 2); }
        if (f[0] >= (next.get(id) as number) && (nM.get(id) || 0) < 4) { pain.push([f[0], id, 'moan']); nM.set(id, (nM.get(id) || 0) + 1); next.set(id, f[0] + 6 + hash(id + Math.round(f[0])) * 6); }
      } }
    pain.sort((a, b) => a[0] - b[0]);
    for (const [t, e, kind] of pain) { const en = who(e); if (!en) continue; if (t - (lastPain.get(e) ?? -9) < KIND[kind].cd && kind !== 'death') continue; lastPain.set(e, t); out.push(painOf(kind, e, t, facOf(en.wear))); }
    // pinned: going to ground under fire (the frames' pinned flag coming on)
    const pinF = FL.pinned || 65536, was = new Map<number, boolean>();
    for (const f of frames) for (const r of f[1]) { const p = !!(r[iFl] & pinF); if (p && !was.get(r[iId])) cand.push([f[0], r[iId], 'pinned']); was.set(r[iId], p); }
    cand.sort((a, b) => a[0] - b[0] || KIND[a[2]].pri - KIND[b[2]].pri);
    for (const [t, e, kind] of cand) {
      const en = who(e); if (!en) continue;
      // (not a man who's down or out by then, save the one who breaks)
      if (kind !== 'broken') { const f = frameAt(t), r = f[1].find((q: any) => q[iId] === e); if (!r || !able(r)) continue; }
      const b = pick(t, e, en.side, facOf(en.wear), tierOf(en.doc), kind); if (b) out.push(b);
    }
    return out.sort((a, b) => a.t - b.t);
  }
  // what a bark's said with: its own (a cry's), or its speaker's voice; a question asked as one (the pitch rising at its end)
  function voxOf(b: Bark): VoiceOpts { const v = b.vox || voiceOf(b.e, b.fac, b.loud); return /\?\s*$/.test(b.text) ? { ...v, tune: 'question' } : v; }
  return { KIND, LINES, TALK, PAIN, BODY, voiceOf, voxOf, painOf, picker, fromRec, facOf, tierOf, bodyOf, sexOf };
})();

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
export type BarkKind = 'contact' | 'callout' | 'cover' | 'moving' | 'reload' | 'rush' | 'grenade' | 'mandown' | 'pinned' | 'relocate' | 'fallback' | 'moveup' | 'lost' | 'alert' | 'broken';
type Line = [string, string]; // [English, phonemes]
type Lines = Partial<Record<BarkKind, Line[]>>;
export interface Bark { t: number; e: number; kind: BarkKind; text: string; ph: string; radio: boolean; loud: boolean; fac: 'sec' | 'pir' }
export const Barks = (() => {
  // each kind: its priority (1: the player should hear it), the chance it's said when it comes up, and its cooldowns: the same speaker
  // (s), anyone on the same side (side)
  const KIND: Record<BarkKind, { pri: number; p: number; cd: number; side: number }> = {
    contact: { pri: 1, p: 1, cd: 8, side: 3 }, callout: { pri: 1, p: 0.45, cd: 6, side: 4 }, cover: { pri: 1, p: 0.8, cd: 5, side: 2 },
    moving: { pri: 1, p: 0.6, cd: 4, side: 1.5 }, reload: { pri: 1, p: 0.75, cd: 4, side: 1.5 }, rush: { pri: 1, p: 0.9, cd: 5, side: 2 },
    grenade: { pri: 1, p: 1, cd: 3, side: 1 }, mandown: { pri: 2, p: 0.9, cd: 4, side: 2 }, pinned: { pri: 2, p: 0.6, cd: 8, side: 3 },
    relocate: { pri: 2, p: 0.5, cd: 6, side: 3 }, fallback: { pri: 2, p: 0.8, cd: 6, side: 3 }, moveup: { pri: 2, p: 0.5, cd: 6, side: 3 },
    lost: { pri: 2, p: 0.6, cd: 8, side: 4 }, alert: { pri: 3, p: 0.4, cd: 20, side: 5 }, broken: { pri: 2, p: 0.9, cd: 20, side: 2 },
  };
  const TALK = [1, 0.9, 0.65, 0.45]; // how much each tier talks (0: thugs and guards .. 3: elites and operators)
  const L = (s: string): Line[] => s.split('|').map((x) => { const [en, ph] = x.split('=').map((y) => y.trim()); return [en, ph]; });
  // ---- the lines: [faction][register], register 'loud' for tiers 0-1, 'terse' for 2-3
  const LINES: Record<'sec' | 'pir', Record<'loud' | 'terse', Lines>> = {
    sec: {
      loud: {
        contact: L("Contact! = k 'a n t ae k t | Contact front! = k 'a n t ae k t _:0.05 f r 'V n t | He's here! = h i z h 'I r"),
        callout: L("Left side! = l 'E f t s 'aI d | Right side! = r 'aI t s 'aI d | Over there! = o v @ r D 'E r | He's by the bar! = h i z b aI D @ b 'a r"),
        cover: L("Covering! = k 'V v @ r I N | Got you covered! = g 'a t j u k 'V v @ r d"),
        moving: L("Moving! = m 'u v I N"),
        reload: L("Reloading! = r i l 'o d I N | Cover me, reloading! = k 'V v @ r m i _:0.05 r i l 'o d I N"),
        rush: L("Push! = p 'U S | Move in! = m 'u v 'I n"),
        grenade: L("Frag out! = f r 'ae g 'aU t | Grenade! = g r @ n 'e d"),
        mandown: L("Man down! = m 'ae n d 'aU n | Officer down! = 'O f @ s @ r d 'aU n"),
        pinned: L("Taking fire! = t 'e k I N f 'aI r | I'm pinned! = aI m p 'I n d"),
        relocate: L("Moving! = m 'u v I N"),
        fallback: L("Fall back! = f 'O l b 'ae k | Falling back! = f 'O l I N b 'ae k"),
        moveup: L("Moving up! = m 'u v I N 'V p | Pushing up! = p 'U S I N 'V p"),
        lost: L("Lost him! = l 'O s t I m | Where'd he go? = w 'E r d i g 'o"),
        alert: L("Heard something. = h '3 r d s 'V m T I N | What was that? = w 'V t w @ z D 'ae t"),
        broken: L("I'm hit! = aI m h 'I t | I'm out, I'm out! = aI m 'aU t _:0.05 aI m 'aU t"),
      },
      terse: {
        contact: L("Contact. = k 'a n t ae k t"),
        callout: L("One, left. = w 'V n _:0.04 l 'E f t | One, right. = w 'V n _:0.04 r 'aI t | Upstairs. = 'V p s t 'E r z"),
        cover: L("Covering. = k 'V v @ r I N"),
        moving: L("Moving. = m 'u v I N"),
        reload: L("Changing. = t S 'e n d Z I N"),
        rush: L("Push. = p 'U S"),
        grenade: L("Frag out. = f r 'ae g 'aU t"),
        mandown: L("Man down. = m 'ae n d 'aU n"),
        pinned: L("Pinned. = p 'I n d"),
        relocate: L("Relocating. = r i l 'o k e t I N"),
        fallback: L("Falling back. = f 'O l I N b 'ae k"),
        moveup: L("Moving up. = m 'u v I N 'V p"),
        lost: L("Lost him. = l 'O s t I m | Eyes on? = 'aI z 'a n"),
        broken: L("I'm hit. = aI m h 'I t"),
      },
    },
    pir: {
      loud: {
        contact: L("There he is! = D 'E r h i 'I z | There he is, get him! = D 'E r h i 'I z _:0.05 g 'E t I m"),
        callout: L("Over here! = o v 3 h 'I r | He's by the bar! = h i z b aI D @ b 'a r | He's right there! = h i z r 'aI t D 'E r"),
        cover: L("Keep his head down! = k 'i p h I z h 'E d d 'aU n | Shoot! Shoot! = S 'u t _:0.06 S 'u t"),
        moving: L("Going! = g 'o I N | Go, go, go! = g 'o _:0.04 g 'o _:0.04 g 'o"),
        reload: L("I'm dry! = aI m d r 'aI | Cover me! = k 'V v @ r m i"),
        rush: L("He's dry, get him! = h i z d r 'aI _:0.05 g 'E t I m | Get him! = g 'E t I m"),
        grenade: L("Grenade! = g r @ n 'e d | Eat this! = 'i t D 'I s"),
        mandown: L("They got Rico! = D e g 'a t r 'i k o | They got him! = D e g 'a t I m"),
        pinned: L("I'm pinned! = aI m p 'I n d | Can't move! = k 'ae n t m 'u v"),
        relocate: L("Moving! = m 'u v I N"),
        fallback: L("Back, back! = b 'ae k _:0.04 b 'ae k"),
        moveup: L("Go go! = g 'o g 'o"),
        lost: L("Where'd he go? = w 'E r d i g 'o | Where is he? = w 'E r I z h 'i"),
        alert: L("What was that? = w 'V t w @ z D 'ae t"),
        broken: L("Screw this! = s k r 'u D 'I s | I'm out of here! = aI m 'aU t @ v h 'I r"),
      },
      terse: {
        contact: L("There. = D 'E r"),
        callout: L("Over here. = o v 3 h 'I r"),
        cover: L("Cover. = k 'V v @ r"),
        moving: L("Going. = g 'o I N"),
        reload: L("Dry. = d r 'aI"),
        rush: L("Now. = n 'aU"),
        grenade: L("Frag. = f r 'ae g"),
        mandown: L("Man down. = m 'ae n d 'aU n"),
        lost: L("Where? = w 'E r"),
        broken: L("Screw this. = s k r 'u D 'I s"),
      },
    },
  };
  // each speaker's voice, the same every time (from their id): pitch, size, tenseness, pace; a shout higher and tenser. Pirates
  // rougher (laxer) and a touch faster
  function hash(n: number) { let h = (n * 2654435761) >>> 0; h ^= h >>> 15; h = Math.imul(h, 2246822519) >>> 0; h ^= h >>> 13; return (h >>> 0) / 4294967296; }
  function voiceOf(id: number, fac: 'sec' | 'pir', loud: boolean) {
    const a = hash(id), b = hash(id + 7919), c = hash(id + 104729);
    const pitch = 78 + a * 34, size = 1.0 + b * 0.14, tense = (fac === 'pir' ? 0.68 : 0.76) + c * 0.1;
    return { pitch: loud ? pitch * 1.18 : pitch, size, tense: loud ? Math.min(0.92, tense + 0.08) : tense, rate: fac === 'pir' ? 1.85 : 1.75, seed: id };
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
    return out;
  }
  return { KIND, LINES, TALK, voiceOf, picker, fromRec, facOf, tierOf };
})();

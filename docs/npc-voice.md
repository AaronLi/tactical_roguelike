# The NPC voice

A synthesized voice for the NPCs' barks (docs/npc-audio-cues.md). It comes from a physical model of the throat, mouth and nose, the way Pink Trombone does it, not from recordings. Built in steps:
1. One voice, and its phonemes on their own. **Done.**
2. Phonemes chained into words.
3. The barks themselves.
4. More voices: faction, tier, size.

## The model (`js/voice.ts`)

- **The glottis.** Glottal pulses (the Liljencrants-Fant pulse shape) at the voice's pitch, with a slow wobble and a little jitter, and the pitch falling over the utterance. Tenseness sets the pulse's shape: lax is breathy, tense is pressed. Breath noise is added for an h, and for the breath after a p, t or k.
- **What keeps it from sounding like a Speak & Spell:**
  - *Tenseness at 0.8 by default.* At 0.6 the pulse's harmonics fell away so fast (−39 dB at 1.7 kHz, −51 at 3.4 kHz) that the upper resonances hardly sounded: a dark, muffled buzz. At 0.8 they're about where a speaking voice's are, and so is a vowel's spectrum (for a: 1–2 kHz −10 dB and 2–4 kHz −29, against −21 and −40 before). The pulse is a little tenser on a stressed vowel and laxer as the phrase dies away.
  - *Jitter and shimmer.* Each cycle's length varies about 0.7% and its strength about 5%, as real vocal folds do. A perfectly regular pulse is what sounds like a machine.
  - *Air in the voice:* breath noise through each pulse while the folds are open.
  - *The voice softened above 5 kHz* (`loss`, a lowpass on the glottis only, so an s or sh keeps its hiss). The tract loses the same share of a wave at every frequency, where a real one loses more and more up the spectrum. So every resonance up to 20 kHz rang as sharply as the first, and a held vowel buzzed like a sawtooth: for i, the bands from 4 to 13 kHz were nearly level (−33 to −37 dB against the whole). Now they're −36, −40 and −50.
  - *A half-band filter.* The tract runs at twice the output's rate, and what's above the output's Nyquist frequency is filtered off before every other step is kept. Kept raw, it folded back down as grit.
- **The tract.** A tube of 44 segments from the glottis to the lips, about 16 cm long (a man's). Waves run both ways and scatter where the diameter changes (Kelly-Lochbaum). It runs at two steps per sample of a 48 kHz output.
- **The shape.** It's set by:
  - the tongue's body: where it's highest (`ti`, segment 11 at the back to 31 at the front), and the gap to the roof of the mouth there (`td`). The tract widens by as much a span either side;
  - the lips (`lip`);
  - a consonant's constriction: lips, labiodental, dental, alveolar, postalveolar, palatal or velar, and the gap it leaves.
- **The lips.** An open end that sends the lows back into the mouth almost whole (reflection 0.96 below about 2.5 kHz) and lets the highs out (0.7 above). A flat 0.85 at every frequency, as it was, made every vowel's first resonance 160–180 Hz wide, twice a voice's. A broad, weak F1 is what a nasal vowel sounds like, so the voice sounded nasal with the nose shut. It's 60–110 Hz now, and the vowels were fitted again.
- **The nose.** A damped second tube off the tract at the velum, opened for m, n and ng.
- **Turbulence.** Noise is put in just past the narrowest gap when it's narrow but open (s, sh, f, th, and a stop as it opens), plus a short burst where a closure opens.
- **What a narrow mouth does to the voice.** The air backs up behind the constriction, so the voice is weaker in z and v, and down to a faint voice bar while b, d or g is shut. That bar is heard through the walls of the throat and cheeks.

**A word is one continuous motion.** Each phoneme's settings are held through the middle of its time and lerped (eased in and out) to the next phoneme's across the boundary: every diameter of the tract, the velum, the voicing, the breath and the hiss. How much of each is held:
- a vowel or nasal: its middle half;
- a stop: from a third of the way in to its end. It closes on the way in, and opens at once into the next sound, with the burst;
- a fricative: its middle 60%;
- a glide (w, j, l, r): only its middle fifth, since it's mostly movement.

On top of that the articulators ease by a few ms, which rounds off the corners. A closure is pressed past touching, so it shuts cleanly. A stop hisses only as it opens (for 30 ms), not as it closes. Before the first sound the mouth is already in place, silent.

`rate` sets how fast it's said: 1 is a syllable of 0.25 s, and the default is 1.7, fast and clipped (a syllable 0.15 s). "contact" takes 0.35 s at the default, 0.46 s at 1.3 and 0.30 s at 2.

A consonant leaves out the tongue's body and takes it from the next vowel. That's coarticulation: the k in "key" and in "coo" are made in different places.

`Voice.render(seq, { pitch, tense })` returns samples. It's plain arithmetic with no Web Audio, so the same code runs in the page and in node. A one-second utterance takes about 100 ms to render.

## Timing: by the syllable

`timing: 'syllable'` (the default) paces speech by syllables, not phonemes. Every syllable gets the same time: 0.25 s at rate 1, so 0.15 s at the default 1.7, about seven a second. A marked stress gets 1.2 times that, an unstressed syllable 0.8, and the accent's drawl stretches a stressed one further. The time is shared among the syllable's sounds by their table lengths, each kept above a floor (stops and nasals 35 ms, fricatives 45, vowels 50), so a crowded syllable stretches rather than crushing a stop into a click.

The syllables: one to a vowel. A single consonant between two vowels starts the next syllable; in a cluster, the first consonant ends the syllable before (cat-tle, con-tact). Consonants before a word's first vowel and after its last belong to it. A pause ends a word.

## Timing rules: a filter over the phonemes

After the syllables are timed, a list of rules runs over the phonemes. Each rule is a pattern and what it does to the length of the sound the pattern picks out. Every rule that matches a sound applies, and their factors multiply. A length given in the string (`n:0.4`) is left alone.

A pattern is items in a row. The one in `[brackets]` is the sound changed; the others are the sounds before and after it. An item is features joined by `+` (all must hold), with `|` between alternatives and `!` for not.

| Feature | Matches |
|---|---|
| a phoneme (`n`, `I`, `aI`) | that sound |
| `V`, `C` | a vowel, a consonant |
| `vowel` `stop` `nasal` `fric` `approx` | its kind |
| `voiced`, `unvoiced` | a consonant's voicing |
| `onset`, `nucleus`, `coda` | its place in its syllable |
| `stressed`, `unstressed` | its syllable's vowel |
| `final`, `first` | in the phrase's last (first) syllable: a phrase ends at a pause or the end |
| `*` | anything |
| `#` | the edge of the phrase |

Then `x` (a factor) and/or `min` (a floor, seconds), or `to`: the sound said instead (as text `>n`, `>d,@` for two, `>-` to drop it). Those change what's said, before anything's timed; an accent's sounds are made this way. The built-in rules (`Voice.RULES`), as speech has them:

| Rule | Why |
|---|---|
| `[V] nasal+coda\|stop+voiced+coda\|fric+voiced+coda` x1.3 | a vowel is longer before a voiced consonant ending its syllable: at the end of a word, that's most of what tells pinned from pint |
| `[V+final]` x1.2 | the phrase's last syllable is drawn out |
| `[nasal+coda+final]` x1.6 | and its closing sounds most, a nasal most of all |
| `[approx+coda+final]` x1.8 | |
| `[stop+coda+final\|fric+coda+final]` x1.5 | |
| `[nasal+coda+!final]` x1.8 | a nasal ending a syllable mid-phrase: the m in "I'm pinned" ran into the p's closure, 38 ms and unheard |

Without them, "I'm pinned" had an m of 38 ms, an n of 34 and a d of 30, and was heard as "I pit". Now they're 69, 55 and 44 (the n was 76 at first, a little long).

More rules come on top: an accent's (`rules` in ACCENTS) and the caller's (`VoiceOpts.rules`; `baseRules` replaces the built-in ones, `[]` for none). As text, one to a line (`Voice.rulesFrom`): `[n+coda+final] x3` holds a phrase's last n three times as long ("I'm pinnnned"); `aI [m] min0.09` keeps the m after "I" at least 90 ms. They go in the box under Say in `voice.html`, and in the tool as `--rules "[n+coda+final] x3; aI [m] min0.09"`.

`timing: 'phoneme'` is the old way: each sound its own table length, so a word's length was the sum of its sounds, and "contact" (7 sounds) took 585 ms against 462 for "right here" by syllables.

## How low

- **`pitch`** is the voice's fundamental, 90 Hz by default (a low man's; it was 105).
- **`size`** is the tract's length against the 16 cm it's built for: 1.05 by default (every resonance 5% lower, a bigger man's), 1.1 to 1.15 for a big one. The tract keeps its 44 segments: it's run that much slower and resampled to the output's rate, so durations and pitch don't change with it.

Both have sliders in `voice.html` and flags in the tool (`--pitch`, `--size`).

## Contours

Three more options shape a single sound rather than a sentence: `contour` (the pitch over the utterance, as `[share of the way through, times the pitch]` points, in place of the usual falling line and stresses), `amp` (its loudness the same way) and `breath` (how much air is in the voice, 1 as it is). The sounds of being hurt are made with them (js/barks.ts PAIN): a grunt's sharp peak, a yell's rise and break, a death cry's long fall into breath, a moan's sag.

## Pauses and the walkie-talkie

`_` is a pause of 0.32 s, its own length whatever the pace (`_:0.5` for another). A length after a colon works in the tool's `--say` too.

`Voice.radio(samples, sr)` is a line said over a cheap walkie-talkie, in the style of the game's `Audio.radio`:
- the squelch of the key going down (noise round 2.4 kHz), and its tail when he lets go (2 kHz);
- the voice through the radio's band: steep below 350 Hz and above 2.8 kHz, with a lift round 1.6 kHz where the little speaker rings;
- overdriven (he's close to the mic and the set's cheap), which also squashes it level;
- a hiss under it while the key's down;
- coarse quantising, band-limited again so the grain stays in the radio's band.

It's on a checkbox in `voice.html`, and `--radio` in the tool.

## Accents

`accent` (`js/voice.ts` ACCENTS) is what an accent does to the phonemes and the tune. Mark a stressed vowel with `'` (`k 'O n t 'ae k t`); with no marks, every full vowel counts as stressed.

- **general:** stressed vowels a little long (×1.15), unstressed ×0.8, a pitch accent on each stressed vowel (a 6% rise and fall). The diphthongs glide: aI as a to I, aU as a to U, OI as O to I.
- **security** (the security faction's, js/barks.ts voiceOf): drilled radio talk. Quick (×1.06) and level (a 3.5% pitch accent), vowels kept short (stressed ×1.05, unstressed a further ×0.9), and a stop at the end of a phrase cut short (×0.8): "contact" in 0.33 s against general's 0.39.
- **pirate** (the pirates'): rough dockside talk, mostly as rules that change the sounds (below):
  - the g dropped from -ing: `I [N+unstressed] >n` ("takin'");
  - the h dropped from a syllable's start: `[h+onset] >-` ("keep 'is 'ead down", "dere 'e is");
  - th said as t or d: `[D] >d`, `[T] >t` ("somet'in'");
  - "eye" nearly a plain "ah";
  - an r after a vowel leaned on (×1.6);
  - a slower drawl (stressed vowels ×1.3, pace ×0.95) with a wider tune (10%) falling through the long vowels, and a touch of twang.

A cry or moan has no accent (its h kept).
- **southern** (US):
  - the drawl: stressed vowels ×1.45, and the front ones broken into glides ("tact" as ta-yuhct, "bed" as beh-yuhd, "hid" as hi-yuhd);
  - i and e start lower (I-i, E-i);
  - u, U and o said further forward ("oo" with the tongue forward, fitted to F2 about 1450; o as uh-oo);
  - aw with an upglide ("dawg" as dah-oog);
  - "eye" as a long "ah", with no glide;
  - a nasal twang (the velum a little open on vowels);
  - a wider pitch accent (11%) falling on through each long vowel;
  - a slower pace (×0.92).

## Phonemes

| Kind | Symbols |
|---|---|
| Vowels | i (heed), I (hid), e (hayed), E (head), ae (had), a (hod), O (hawed), o (hoed), U (hood), u (who'd), V (hud), @ (sofa), 3 (heard) |
| Stops | p b t d k g |
| Nasals | m n N (sing) |
| Fricatives | f v T (thin) D (this) s z S (shoe) Z (measure) h |
| Approximants | w j (yes) l r |
| Diphthongs | aI (eye) aU (cow) OI (boy) |

## The vowels: fitted to measured formants

The tongue and lips for each vowel came from a search (`tools/voice_render.mjs --fit`). The search compares the tract's resonances, taken from its impulse response, with Hillenbrand et al. (1995), the men's means. It was held to shapes a mouth makes: the hump really a hump, rounded vowels' lips rounded, the rest spread.

| Vowel | F1 | F2 | F3 | Wanted |
|---|---|---|---|---|
| i | 374 | 2265 | 2679 | 342 2322 3000 |
| I | 430 | 2029 | 2673 | 427 2034 2684 |
| e | 475 | 2083 | 2725 | 476 2089 2691 |
| E | 570 | 1798 | 2831 | 580 1799 2605 |
| ae | 577 | 1947 | 2844 | 588 1952 2601 |
| a | 685 | 1344 | 2925 | 768 1333 2522 |
| O | 541 | 1024 | 3003 | 652 997 2538 |
| o | 474 | 917 | 2171 | 497 910 2459 |
| U | 458 | 1123 | 2650 | 469 1122 2434 |
| u | 385 | 981 | 2143 | 378 997 2343 |
| V | 618 | 1197 | 2721 | 623 1200 2550 |
| @ | 527 | 1474 | 2676 | 500 1500 2500 |
| 3 | 388 | 1210 | 1939 | 474 1379 1710 |

F1 and F2 are close for all but 3 (heard). F3 runs 200–300 Hz high on most; it matters less. The r-colouring of 3 needs the tongue tip curled behind the ridge. A plain hump can't make it, so 3 has a postalveolar constriction, and it's still the roughest vowel.

## The consonants' levels

Measured against the vowel next to them (10 ms frames, `a_a`):

| Sound | Level |
|---|---|
| m, n, ng | about −9 dB (the nose's sound raised 2.5 times: it was 13–15 dB under, and lost) |
| s, sh | about −7 dB |
| v, w | about −6 to −10 dB at the narrowest |
| f, th | about −17 dB |
| h | about −15 dB |
| Breath after p, t, k | about −18 dB, for 50–70 ms |
| b, d, g closure (the voice bar) | about −24 dB |
| p, t, k closure | silent |
| Bursts | about level with the vowel, for 10 ms |

## Listening and measuring

- **`/voice.html`** (`npm run dev`, or any running `node serve.js`):
  - every vowel held, and every consonant between two a's;
  - a box for any phoneme string, with `_` for a pause and `a:0.4` for a length;
  - pitch and tenseness;
  - the tract's shape, and the waveform.
- **`node tools/voice_render.mjs`** writes the same set as WAVs, with a spectrogram of each, into `scratch/voice/`, and all of them in a row in `all.wav`. Other flags:
  - `--say "k O n t ae k t"`: one utterance;
  - `--formants`: the vowels against the measured means;
  - `--fit`: the vowel search again.

## Next

- **Words.** Durations by stress and position. A word's pitch (a rise on the stressed syllable, the fall at the end of a phrase, a rise on a question). Consonant clusters (the "kt" in "contact").
- **The barks.** A word list for each line in docs/npc-audio-cues.md, rendered ahead of time and cached (the barks are short and fixed). Played at the speaker through the game's spatial audio, and through `Audio.radio`'s band on the radio.
- **More voices.** Tract length (a bigger man's is longer), pitch and tenseness by faction and tier: pirates rougher and laxer, security clipped.

# The NPC voice

A synthesized voice for the NPCs' barks (docs/npc-audio-cues.md). It comes from a physical model of the lungs, throat, mouth and nose, the way Pink Trombone does it and further, not from recordings. Built in steps:
1. One voice, and its phonemes on their own. **Done.**
2. Phonemes chained into words. **Done.**
3. The barks themselves. **Done** (in the combat lab's films; not yet in the game).
4. More voices: by body, faction and accent. **Done.**
5. A fuller physical model (lungs, aerodynamics, an interactive glottis, the articulators). **Done.**

## The model (`js/voice.ts`)

A physical model of the lungs, the glottis, the throat, mouth and nose, and the articulators that shape them. It's the second version: the first (Pink Trombone's design, taken further) is described under "What the first version had" below, with what each part replaced.

- **The lungs.** A steady pressure under the glottis (8 cm of water; a shout pushes up to 1.9 times as hard), through the windpipe: a wide tube of its own below the glottis, its far end into the lungs mostly absorbing.
- **The glottis.** The vocal folds as an opening, in cm², not a waveform:
  - how far apart they're held: pressed shut for a glottal stop, together for the voice, a little open for a breathy one, wide for h or a voiceless sound;
  - on top of that, the opening's vibration at the voice's pitch: it opens, then closes faster than it opened (the speed quotient), and the folds meet at speed (closing as 1 − u⁴, which is what gives a voice its highs). It's shut for the rest of the cycle (the open quotient: longer shut the tenser the voice);
  - jitter and shimmer (each cycle's length varies about 0.7%, its strength about 5%); a little tenser on a stressed vowel, laxer as the phrase dies away; and at a phrase's very end the creak (`creak`, the accent's by default): cycles alternating long and short, strong and weak, the folds shut longer, the pitch sagging.
- **The flow through it** is solved each step together with the tubes either side. The pressure across the glottis (the lungs' less the mouth's, plus what the waves arriving from above and below add) is what the flow loses to the air's viscosity and its speed (Bernoulli), less what the flow itself sends into the two tubes. That's a quadratic in the flow, solved outright. So the voice and the throat act on each other: the flow's pulses skew and ripple with the resonances above them, and the resonances are damped more while the glottis is open.
  - Two first tries rang. A pressure fed back from the step before made a loop that sang at 7 kHz on "i", and Bernoulli alone has an infinite gain at no pressure, so with the mouth shut and its pressure up to the lungs' the least sound kept the flow swinging. Solving it outright, with the viscosity in, has neither.
  - The tubes' impedance acts only on what the flow does beyond the steady flow through the folds' held-open part. Without that split an h's flow was held to 50 cm³/s, and the steady part following the flow at 40 Hz surged after every voiceless sound.
- **Aerodynamics.** The air pressure in the mouth behind its narrowest gap: it builds while the mouth's shut and lets go at the release. The mouth gives a little as the pressure builds (more for a voiced stop: the throat is widened to keep the air flowing), and the pressure's what the voice works against. So:
  - the voice dies away by itself through the closure of a b, d or g, to a faint voice bar;
  - a stop's burst is the air let go: how loud it is and how long it lasts come from the pressure built up behind it;
  - the breath after p, t, k is the folds still apart for a moment after the release (`vot`).
- **Turbulence.** Where the air's forced through a narrow gap fast enough to be turbulent (its Reynolds number past a threshold), it hisses with a pressure of ρU³/A^2.5: so it's the flow's speed that sets it, not a table. At the gap for most sounds, where its jet hits the teeth for s, z, sh, zh and the affricates (`teeth`), and at the glottis for h and breath. Each phoneme's `fric` scales how much a gap hisses.
- **The tract.** A tube of 44 segments from the glottis to the lips, about 16 cm long (a man's). Waves run both ways and scatter where the diameter changes (Kelly-Lochbaum), at two steps per sample of a 48 kHz output.
  - **Losses that rise with frequency:** every pass through a segment is a little low-pass, as the air's viscous and thermal losses are. A flat loss, the same share at every frequency, made every resonance up to 20 kHz ring as sharply as the first: a held vowel buzzed like a sawtooth.
  - **Walls that give:** each segment's wall is a heavily damped mass on a spring (resonant near 50 Hz, as flesh is), pushed by the pressure in it. It raises F1 a little, most where F1 is low (i: +7%), and what it does is heard faintly through the neck and cheeks: all that's left of a b's voice while the lips are shut.
  - **Side cavities:** the piriform sinuses (two small pockets beside the larynx, closed at the bottom: a dip in the spectrum about 4–5 kHz); the hollow under a curled tongue tip (r, er: `sub`); the channel round the sides of the tongue (l: `lat`).
  - **The lips:** an open end that sends the lows back into the mouth almost whole (reflection 0.96 below about 2.5 kHz) and lets the highs out (0.7 above). A flat 0.85 made every vowel's F1 twice a voice's width, which sounds nasal.
  - **The nose:** a damped tube off the velum, opened for m, n and ng, with the maxillary sinus off it.
- **The articulators.** The tongue's body (where it's highest, `ti`, and the gap there, `td`), its tip (where it is along the ridge, how wide, its gap), the lips (their opening, and how far they're pushed out: a longer lip tube, for w, r and sh), the jaw (dropped by effort), the velum, and the glottis's two (how far apart, and voicing). Each heads for the targets the phonemes give it, critically damped, at its own speed: the lips and the tip in a few ms, the tongue's body slower, the jaw slower still. Fast speech undershoots, as it does.
  - An articulator a phoneme leaves alone goes on from the last target to the next through it. That's coarticulation: the tongue's body glides vowel to vowel through a t, and the lips round through the s of "soon". A velar stop's body is half its own place and half the next vowel's: the k in "key" is forward, in "coo" back.
  - Each phoneme's target is held through the middle of its time: a vowel or nasal its middle half, a stop from a third in to its end, a fricative its middle 60%, a glide (w, j, l, r) its middle fifth. The glottis, the velum and the noise hold almost their whole time instead, and change at the edges. Eased across the whole glide, a voiceless sound's breath ran 30 ms into the vowel after it.
  - A stop opens at once at its end: whatever made the closure heads for the next sound's opening straight away. A closure is pressed past touching, so it shuts cleanly.
- **The output:** the lips' and the nostrils' sound and the walls', through a half-band filter (the tract runs at twice the output's rate, and what's above the output's Nyquist would fold back down as grit), a first difference (radiation), a gentle roll-off above 9 kHz and a lift round 2.8 kHz.
  - The lift is on the output because in the voice's own loop any filter set it ringing (an h went 40 dB too loud). The folds as modelled meet a little more gently than real ones, and without it a vowel's 2–4 kHz came out 8–12 dB under the voice it replaced.

`rate` sets how fast it's said: 1 is a syllable of 0.25 s, and the default is 1.7, fast and clipped (a syllable 0.15 s).

`Voice.render(seq, opts)` returns samples. It's plain arithmetic with no Web Audio, so the same code runs in the page and in node. A one-second utterance takes about 200 ms to render (the first version, 100). The barks are short and rendered once, ahead of time.

### What the first version had

| Part | First version | Now |
|---|---|---|
| Voice source | A fixed pulse shape (Liljencrants-Fant's) added into the tract | The folds' opening, the flow solved with both tubes |
| Below the glottis | Nothing | The windpipe |
| Pressure in the mouth | None: a narrow gap weakened the voice by a formula | The aerodynamics |
| Hiss and bursts | Filtered noise at fixed levels, a burst added at a release | Turbulence from the flow (ρU³/A^2.5) |
| Losses | The same at every frequency, and a 5 kHz low-pass on the voice to make up | Rising with frequency in every segment |
| Walls | A faint low hum added while shut | Walls that give |
| Side cavities | Only the nose | The piriform sinuses, under the tongue, round its sides, the nose's sinus |
| Articulators | The tract's diameters lerped between phonemes, eased by a few ms | Each articulator its own targets and speed |
| A consonant's tongue | Taken from the next vowel | Gliding between its neighbours |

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
| `stressed`, `unstressed`, `emph` | its syllable's vowel |
| `final`, `first` | in the phrase's last (first) syllable: a phrase ends at a pause or the end |
| `wordfinal`, `wordinitial` | in its word's last (first) syllable |
| `wstart`, `wend` | its word's first (last) sound |
| `poly` | in a word of more than one syllable |
| `*` | anything |
| `#` | the edge of the phrase |

Then `x` (a factor) and/or `min` (a floor, seconds), or `to`: the sound said instead (as text `>n`, `>d,@` for two, `>-` to drop it), or `pose`: some of its pose changed. `to` and `pose` change what's said, before anything's timed; an accent's sounds are made this way.

Words are split by `/` in the string (`g 'E t / I m`); with none, the whole phrase is one word. Every bark line has them.

The built-in rules (`Voice.RULES`), as speech has them. Many are Klatt's (1979) duration rules, in this frame: the syllable timing first, then these.

| Rule | Why |
|---|---|
| `V+stressed [t\|d] V+unstressed` >4 | the flap: the t in "water", "get it" |
| `[l+coda]` >L | the dark l at the end of a syllable: "full", "fall" |
| `s [p\|t\|k]` vot 8 ms | no breath after s: "spin", "stop", "sky" |
| `p\|t\|k [l\|r\|w\|j]` partly voiceless | "play", "try", "quick" |
| `[V] fric+voiced+coda` x1.45 | a vowel before a voiced consonant ending its syllable is longer: at the end of a word, that's most of what tells pinned from pint |
| `[V] stop+voiced+coda\|nasal+coda` x1.3 | |
| `[V+final] stop+unvoiced+coda\|fric+unvoiced+coda` x0.85 | and shorter before a voiceless one |
| `[V+final]` x1.2 | the phrase's last syllable is drawn out |
| `[nasal+coda+final]` x1.6 | and its closing sounds most, a nasal most of all |
| `[approx+coda+final]` x1.8 | |
| `[stop+coda+final\|fric+coda+final]` x1.5 | |
| `[nasal+coda+!final]` x1.8 | a nasal ending a syllable mid-phrase: the m in "I'm pinned" ran into the p's closure, 38 ms and unheard |
| `[V+!wordfinal]` x0.88 | a vowel not in its word's last syllable a little shorter |
| `[V+poly]` x0.92 | and in a longer word |
| `[C+!wstart]` x0.92 | a consonant not starting its word a little shorter |
| `C [C] C` x0.75 | a consonant inside a cluster shorter |
| `[emph]` x1.35 | an emphasised syllable longer (`''` before its vowel) |

Without the lengthenings, "I'm pinned" had an m of 38 ms, an n of 34 and a d of 30, and was heard as "I pit". Now they're 63, 51 and 41.

More rules come on top: an accent's (`rules` in ACCENTS) and the caller's (`VoiceOpts.rules`; `baseRules` replaces the built-in ones, `[]` for none). As text, one to a line (`Voice.rulesFrom`): `[n+coda+final] x3` holds a phrase's last n three times as long ("I'm pinnnned"); `aI [m] min0.09` keeps the m after "I" at least 90 ms. They go in the box under Say in `voice.html`, and in the tool as `--rules "[n+coda+final] x3; aI [m] min0.09"`.

`timing: 'phoneme'` is the old way: each sound its own table length, so a word's length was the sum of its sounds, and "contact" (7 sounds) took 585 ms against 462 for "right here" by syllables.

## How low

- **`pitch`** is the voice's fundamental, 90 Hz by default (a low man's; it was 105).
- **`size`** is the tract's length against the 16 cm it's built for: 1.05 by default (every resonance 5% lower, a bigger man's), 1.1 to 1.15 for a big one. The tract keeps its 44 segments: it's run that much slower and resampled to the output's rate, so durations and pitch don't change with it.

Both have sliders in `voice.html` and flags in the tool (`--pitch`, `--size`).

## Contours

Three more options shape a single sound rather than a sentence: `contour` (the pitch over the utterance, as `[share of the way through, times the pitch]` points, in place of the usual falling line and stresses), `amp` (its loudness the same way) and `breath` (how much air is in the voice, 1 as it is). The sounds of being hurt are made with them (js/barks.ts PAIN): a grunt's sharp peak, a yell's rise and break, a death cry's long fall into breath, a moan's sag.

## The tune

The pitch over a phrase:
- **`tune`:** a statement falls through it (the default); a `question` rises at its end, by about 20%; `continue` (a phrase going on) rises a little. A bark line ending in a question mark is asked as one (js/barks.ts voxOf).
- **The pitch accent** on each stressed vowel (the accent's size), twice as big on an emphasised one (`''`).
- **Each vowel's own pitch:** the high ones (i, u) about 4% higher, the low ones (a) 3% lower.
- **The consonants' pull:** down about 5% through a voiced stop or fricative (b, d, z), up about 7% at the start of a vowel after a voiceless one (p, t, s), fading in 60 ms.
- **The creak** as a phrase dies (`creak`; the accent's: general 0.3, security 0.15, pirates 0.55, a moan or a death cry 0.7).
- **`effort`** (0 said .. 1 shouted): the lungs harder, the jaw dropped and the mouth wider (F1 up), the voice pressed and brighter (2–5 kHz up to 10 dB, on the output). The barks shout at 0.6 and say at 0.1.

## Being hurt: strain

A cry of pain is made the way a body makes one (js/barks.ts STRAIN), with three more options:
- **`push`:** the lungs' pressure against speaking's. A grunt 2.4, a cry 3.2, a death cry 2.6, a moan 1.4. They were 1.3–1.9, which is a raised voice, not a hurt one.
- **`attack`:** how fast the lungs get there. A grunt 8 ms (the belly squeezed all at once), a cry 15, a moan 80; speaking is 50.
- **`rough`:** a harsh, strained voice. The folds go irregular under strain: their cycles vary 4% in length and 25% in strength, and alternate long and short, strong and weak. A grunt 0.45, a cry 0.5, a death cry 0.6, a moan 0.3.

A grunt or a cry starts with a glottal stop: the folds are shut tight while the pressure builds, then burst open. A grunt now reaches half its peak in about 30 ms. A cry's 1–4 kHz is about 10 dB up on what it was.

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
  - a word's last t before a consonant caught in the throat: `V [t+wend] C >?` ("ge' down");
  - "eye" nearly a plain "ah";
  - an r after a vowel leaned on (×1.6);
  - a slower drawl (stressed vowels ×1.3, pace ×0.95) with a wider tune (10%) falling through the long vowels, a touch of twang, and a creak as he trails off.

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
| Stops | p b t d k g, ? (the glottal stop: uh-oh), 4 (the flap: the t in water) |
| Affricates | tS (church), dZ (judge): a closure opening into its fricative |
| Nasals | m n N (sing) |
| Fricatives | f v T (thin) D (this) s z S (shoe) Z (measure) h |
| Approximants | w j (yes) l L (the dark l: full) r |
| Diphthongs | aI (eye) aU (cow) OI (boy) |

## The vowels: fitted to measured formants

The tongue and lips for each vowel came from a search (`tools/voice_render.mjs --fit`). The search compares the tract's resonances, taken from its impulse response, with Hillenbrand et al. (1995), the men's means. It was held to shapes a mouth makes: the hump really a hump, rounded vowels' lips rounded, the rest spread. Fitted again on the second version's tract (its side cavities, walls and losses moved them about 5%); o, U and u kept as they were, as close and with the tongue back where theirs is.

| Vowel | F1 | F2 | F3 | Wanted |
|---|---|---|---|---|
| i | 355 | 2190 | 3471 | 342 2322 3000 |
| I | 432 | 2089 | 2532 | 427 2034 2684 |
| e | 469 | 2062 | 2660 | 476 2089 2691 |
| E | 583 | 1805 | 2569 | 580 1799 2605 |
| ae | 563 | 1896 | 2531 | 588 1952 2601 |
| a | 675 | 1332 | 2793 | 768 1333 2522 |
| O | 552 | 1031 | 2809 | 652 997 2538 |
| o | 477 | 875 | 2928 | 497 910 2459 |
| U | 468 | 1035 | 2586 | 469 1122 2434 |
| u | 400 | 927 | 1946 | 378 997 2343 |
| V | 624 | 1205 | 2652 | 623 1200 2550 |
| @ | 506 | 1496 | 2409 | 500 1500 2500 |
| 3 | 378 | 1356 | 2251 | 474 1379 1710 |

F1 and F2 are close for all but a, O and 3 (heard). The r-colouring of 3 needs the tongue tip curled behind the ridge with the hollow under it open; it's still the roughest vowel, its F3 500 Hz high.

## The consonants' levels

Measured against the vowel next to them (10 ms frames, `a_a`; scratch/voice/old/cons.mjs measures them, the first version's beside):

| Sound | Level |
|---|---|
| m, n, ng | about −11 dB |
| s | about −12 dB; sh −8 |
| z, zh, v, w | −4 to −9 dB at the narrowest |
| f, th | about −23 to −27 dB |
| h | about −17 dB |
| Breath after p, t, k | about −15 dB, for 30–50 ms |
| b, d, g closure (the voice bar) | about −22 to −27 dB |
| p, t, k closure | silent (−90 dB and below) |
| Bursts | 10–15 dB under the vowel, for 10 ms |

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

- **Cheaper:** the articulators and the shape at a quarter of the rate (they move at under 100 Hz), back near the first version's 100 ms a second.
- **A self-oscillating glottis** (two masses, Ishizaka-Flanagan): voice breaks and the voice's own registers come out of it. Not done here: its pitch has to be steered through the folds' tension, which the barks' contours need direct.
- **The consonants' spectra** checked against recordings (where an s and an sh peak), as the vowels were against Hillenbrand's.

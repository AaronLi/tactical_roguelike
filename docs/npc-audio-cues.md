# NPC audio cues and callouts

The moments in a fight where an NPC should be heard, either as a sound or as words to their own side. Each one marks something the AI decides (`js/server.ts`, `js/doctrine.ts`). Hearing it tells the player what is about to happen, and what the NPCs know. The first part is built: `js/barks.ts` has the kinds, the lines (each faction, loud and terse), each speaker's voice and the thinning, and reads a combat-lab recording into a fight's barks. `tools/lab_film.mjs` puts them on its films (docs/combat-lab.md, Films). The game itself doesn't raise them yet (the server's `bark` broadcast, below).

## What's there now

- **Radio call-in:** a leader calling it in (`callIn`) broadcasts `radio`. The client plays `Audio.radio`: a squelch, then a gruff bark of three clipped syllables, band-limited. It's synthesized; there are no voice samples.
- **Reloading:** `startReload` broadcasts `ereload` (with the shell count for tube guns), and the client plays the reload's sound.
- **Shots:** `eshot` / `eround` carry every NPC round.
- **The player's own shouts:** "POLICE!" and commands (`shout`). Shouts *at* NPCs, not from them.

There is nothing for one NPC talking to another.

## How it would hook in

Most of the targets below already raise a combat-lab event at exactly the right point: `CombatLab.skill(sv, e, kind)`, or `ev(R, kind)` in `js/combatlab.ts`. A single server call, say `bark(e, kind, data)`, placed beside each of them could broadcast `{ t: 'bark', e, k, d }`. The client would then pick a line by the speaker's faction (`wear`) and doctrine tier, and play it at their position. Who it's meant for (their team, their side within some radius) matters to the AI. To the player, it's simply audible within hearing range.

Each kind needs its own cooldown (per speaker and per team), so a fight doesn't become a wall of shouting. The counts per fight from the lab give a feel for how often each comes up: callouts happen 20–30 times a fight, so they need the most thinning.

## Voices: by body

Each NPC speaks with their body's voice (`js/barks.ts` BODY): the body the rig draws them with (`js/humanpick.ts`, from their id), ten men's and ten women's. Per body: pitch, size (the tract's length), tenseness and breath. Women's voices are near an octave up, with tracts 8–16% shorter and more breath; older bodies are lower and rougher; big ones deeper. Then a little of each person's own from their id, so two NPCs with the same body don't sound the same, and the faction's (pirates laxer and quicker). Half the NPCs come out women. Each faction has its accent (docs/npc-voice.md Accents): security's clipped and level, the pirates' rough, dropping their g's and h's and saying th as t or d.

## Being hurt

Not barks but the same voice, and never on the radio or thinned by tier: a grunt for a light hit (under 18 points), a cry for a heavy one or for going down, a death cry for a killing hit, and moans while down and alive (from 2.5–4.5 s after going down, then every 6–12 s, at most four). A few of each, picked by who and when, each with its own pitch and loudness contour (docs/npc-voice.md, Contours). The subtitles show them as [grunts], [cries out], [death cry], [moans].

## Tiers should sound different

Skill should be audible as well as visible:
- **Thugs and guards** shout a lot, loudly and late, and give their intentions away ("Get him! Go go go!").
- **Raiders and officers** call the basics: contact, reloading, man down.
- **Veterans and tacticals** are short and functional: "Moving." "Covering." "Changing."
- **Elites and operators** are terse and often quiet: radio clicks, hand signals, a word. The player hears less from the better units, which is unsettling in itself. The elites' flanking should stay silent: the player learns of it when shot from the side.

Pirate and security voices should also differ in register and words. Pirates are profane, mocking and taunting. Security are procedural ("Contact, centre court!").

## The targets

Priority: **1** means the player should hear it, because it changes what they do next. **2** gives the fight texture. **3** is flavour.

| # | Moment | Where in the code (lab event) | Who it's for | What it tells the player | Security, e.g. | Pirates, e.g. | Priority |
|---|---|---|---|---|---|---|---|
| 1 | First sight of the enemy: the team's suppressor about to open up | `contactOf`, the suppressor chosen (`contact`, role S) | team | Fire is coming *now* | "Contact!" / "Contact, front!" | "There he is!" | 1 |
| 2 | Telling the others where he is | `callout` (`skill:callout`) | side within 25 m | They know where you are, even the ones who can't see you | "One, left side, by the planters." | "Over here! He's by the bar!" | 1 (thinned hard) |
| 3 | Covering fire put on | `teamTick`, a new coverer (`skill:cover`) | team | Heavy fire is about to pin you; someone's about to move | "Covering!" / "Got you covered." | "Keep his head down!" | 1 |
| 4 | Leaving cover once covered | `hopStep`, after the wait (`skill:covered`); a new bound (`skill:hop`) | team | Someone's crossing, so there's a shot to be had | "Moving!" | "Going!" | 1 |
| 5 | Reloading | `startReload` (the `ereload` broadcast); top-ups (`skill:tacReload`) | team | A gap in their fire: push or shoot now | "Reloading!" / "Changing!" (tier 2+: quieter) | "Cover me, I'm dry!" | 1 |
| 6 | The enemy's reloading or pinned: a rush | `exposed` / rush in think (`skill:exploit`) | team | They heard *your* reload: they're coming | "Push, he's down!" (security don't use it yet) | "He's dry, get him!" | 1 |
| 7 | A grenade thrown | `tryNade`; a flush (`skill:flush`) | everyone near | Move, now | "Frag out!" | "Grenade!" / "Eat this!" | 1 |
| 8 | Someone of theirs down | `down` in think (`heatNear`) (`down`) | side within 15 m | You got one; the rest are rattled (heat) | "Man down!" | "They got Rico!" | 2 |
| 9 | Their leader down: the next takes over | `teamCheck` (`order`/`contact` changes) | team | They're disorganised for a moment | "Lead's down, I have it." | "Boss is down!" | 2 |
| 10 | Pinned: gone to ground under fire | think, `e.pinned` set (frame flag `pinned`) | team | Your suppression is working | "Taking fire!" | "I'm pinned!" / "Can't move!" | 2 |
| 11 | Off a spot the enemy has zeroed | `displace` in the cover branch (`skill:displace`) | team | They're moving: the spot you were aiming at is empty | "Relocating." | — | 2 |
| 12 | Falling back to farther cover | `fallback` (`skill:fallback`) | team | They're giving ground | "Falling back!" | — | 2 |
| 13 | Moving up on him (security's reach, operators' advance) | `skill:reach`; `boundTurn` (`skill:bound`) | team | They're coming to you | "Moving up." (operators: a radio click only) | — | 2 |
| 14 | Lost sight of him / guessing by ear | `e.lostT` passes a few seconds; the pushers' guess (`nearFoe`) | team | They don't know where you are: a chance to reposition | "Lost him." / "Eyes on?" | "Where'd he go?!" / "He's over there somewhere." | 2 |
| 15 | Seen again where they were waiting | the reacquire in think (`skill:preaim`) | — | (no line: the shot comes first) | — | — | — |
| 16 | Came awake to a noise or a callout | `pendingAlert` running out (`alert`) | self | They're onto you | "Heard something." | "What was that?" | 3 |
| 17 | Breaking: fleeing | `e.broken` set (`broken`) | anyone near | One's out of the fight | "I'm hit, I'm out!" | "Screw this!" | 2 |
| 18 | Taunts in a lull | pirates, `engaged` false, the enemy known nearby | the player | Where they are, and that they're cocky | — | "Come out, come out…" | 3 |
| 19 | Flanking | `hopCover` with a flank angle (`skill:flank`) | team | Deliberately nothing: elites flank silently | — | — | — |

## Notes for building it

- Lines need a direction or a place now and then: "left side", "by the bar", "upstairs". The room roles (`meta.roles`) and the furniture near the target could name the place.
- A callout from someone the player can't see still gives their position away. That's a fair trade, and part of the point.
- On the radio (a leader's call-in, a sweep's orders), the bark goes through `Audio.radio`'s band. Face to face, it's a plain shout.
- The combat lab can count barks per fight, as it counts skills (a `bark` event in the recording). That's how to check the thinning, and that the better tiers really are quieter.

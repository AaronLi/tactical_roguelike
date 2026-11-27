'use strict';
import { Barks } from './barks.js';
// The NPCs' callouts, live (docs/npc-audio-cues.md): on the server, what each of them is doing and deciding (the same signals the
// combat lab records: a contact drill's first man, doctrine's skills, a reload, morale breaking, losing sight of the enemy, hearing
// something, going to ground, a mate going down) put through js/barks.ts's picker (each kind's chance, the cooldowns, the tier's
// talkativeness), and what's to be said sent to everyone ('bark'). The page says it in the speaker's voice where the speaker is
// (js/barkplay.ts). js/server.ts calls tick each step, and skill from js/combatlab.ts's hook (every skill's call goes through it).
// The sounds of being hurt are left out for now (Barks.fromRec's pain: the films have them).
export const BarkSv = (() => {
  // doctrine's skills and what's said for each (none for a flank, a pre-aim or a magazine topped up: done quietly)
  const SK: Record<string, string | null> = { callout: 'callout', cover: 'cover', covered: 'moving', hop: 'moving', tacReload: null, exploit: 'rush', flush: 'grenade', displace: 'relocate', fallback: 'fallback', reach: 'moveup', bound: 'moveup', flank: null, preaim: null };
  const STEP = 0.1, MANDOWN_R = 15;
  let pick = Barks.picker(1), mapRef: any = null, acc = 0;
  const prev = new Map<number, { alert: boolean; see: boolean; rl: boolean; broken: boolean; pinned: boolean; out: boolean; sup: boolean }>();
  let pend: { t: number; e: number; k: string; unlessSeen?: boolean }[] = [];
  // whose lines: a pirate's, a ship's people's (her security, a navy's); anyone else armed and not a civilian talks as a criminal (a
  // suspect's lines are the pirates'); a civilian says nothing
  const facOf = (e: any): 'sec' | 'pir' | null => (e.def && e.def.civ ? null : e.wear === 'pirate' || !e.wear ? 'pir' : 'sec');
  const tierOf = (e: any) => (e.doc && Number.isFinite(e.doc.tier) ? Math.max(0, Math.min(3, e.doc.tier)) : 1);
  const able = (e: any) => e && !e.down && e.hp > 0 && e.state !== 'surrender' && e.state !== 'cuffed' && e.state !== 'dead' && !(e.broken && e.fleeT > 0);
  const out = (e: any) => !e || e.hp <= 0 || e.down || e.state === 'cuffed' || e.state === 'surrender';
  let nReset = 0;
  function reset(sv: any) { pick = Barks.picker(0x5eed + ++nReset * 7919); // (its own dice: not the simulation's Math.random, or saying a line would change what everyone does after)
    prev.clear(); pend = []; mapRef = sv.map; acc = 0; }
  function say(sv: any, e: any, k: string) {
    const fac = facOf(e); if (!fac || !e.def) return;
    const b = pick(sv.clock, e.id, fac === 'pir' ? 0 : 1, fac, tierOf(e), k as any); if (!b) return;
    // (the radio in your ear only for a man on your side: one of hers working with you, ally; else you hear him say it where he is)
    sv.net.broadcast({ t: 'bark', e: e.id, k, x: b.text, ph: b.ph, l: b.loud ? 1 : 0, r: b.radio && e.ally ? 1 : 0, f: fac });
  }
  // a doctrine skill used (js/combatlab.ts skill: called for every one, the lab running or not)
  function skill(sv: any, e: any, k: string) { if (sv.phase !== 'level' || !e || !SK[k] || !able(e)) return; say(sv, e, SK[k]!); }
  function tick(sv: any, dt: number) {
    if (sv.phase !== 'level' || !sv.enemies) return;
    if (sv.map !== mapRef) reset(sv);
    acc += dt; if (acc < STEP) return; acc = 0;
    const now = sv.clock;
    for (const e of sv.enemies.values() as Iterable<any>) {
      if (!facOf(e)) continue;
      const ct = e.team != null && sv.contacts ? sv.contacts.get(e.team) : null, sup = !!ct && ct.sup === e.id;
      const p = prev.get(e.id), o = out(e);
      const cur = { alert: !!e.alert, see: !!e.canSee, rl: e.reloadT > 0, broken: !!e.broken, pinned: !!e.pinned, out: o, sup };
      if (p) {
        if (cur.sup && !p.sup) say(sv, e, 'contact'); // (the contact drill's first man, who calls it)
        if (cur.rl && !p.rl && able(e)) say(sv, e, 'reload');
        if (cur.broken && !p.broken) say(sv, e, 'broken');
        if (cur.pinned && !p.pinned && able(e)) say(sv, e, 'pinned');
        if (!cur.see && p.see) pend.push({ t: now + 2, e: e.id, k: 'lost', unlessSeen: true }); // (lost a while: not a blink)
        if (cur.alert && !p.alert && !cur.see) pend.push({ t: now + 0.4, e: e.id, k: 'alert', unlessSeen: true }); // (heard, not seen)
        if (cur.out && !p.out) { // man down: the nearest of theirs still up within 15 m says it
          let best: any = null, bd = MANDOWN_R;
          for (const q of sv.enemies.values() as Iterable<any>) { if (q === e || facOf(q) !== facOf(e) || !!q.ally !== !!e.ally || !able(q)) continue; const d = Math.hypot(q.x - e.x, q.z - e.z); if (d < bd) { bd = d; best = q; } }
          if (best) pend.push({ t: now + 0.3, e: best.id, k: 'mandown' });
        }
      }
      prev.set(e.id, cur);
    }
    if (pend.length) {
      const due = pend.filter((q) => q.t <= now); pend = pend.filter((q) => q.t > now);
      for (const q of due) {
        const e = sv.enemies.get(q.e); if (!e || !able(e)) continue;
        if (q.unlessSeen && e.canSee) continue; // (he's found them again, or he's seen what he heard: nothing to say)
        say(sv, e, q.k);
      }
    }
  }
  return { tick, skill, reset };
})();

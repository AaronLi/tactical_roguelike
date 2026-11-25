'use strict';
// How a ship's people fight (docs/combat-lab.md, doctrine): her security and the pirates who come aboard her, each at a skill tier (0-3).
// The numbers go onto their def (it's their own: js/server.ts equip lays the kit over the type), so the rest of the AI reads them as it
// always has: how well they shoot, how fast they move, how steady their nerve, how long a reload takes, how quick they are on the
// trigger. The behaviour is read in js/server.ts think (doc):
//   security: calm. Into cover at once and fighting from it; down on a knee where there's none; controlled fire. They hold, and at the
//             better tiers tell each other where he is, have their guns on where he'll come from, move off a spot he's zeroed, and at
//             the top (operators) move up on him cover to cover, one at a time, the rest watching.
//   pirates:  aggressive. While they can see their man they push him (a weave, not a straight line), firing as they go; lose sight and they
//             keep coming, the better of them putting fire where he went as they do. When it gets hot (rounds past them, hits, friends
//             dropping: heat) they go to ground in cover till it cools, then push again. The better ones push in turns behind one
//             putting fire on him, bound cover to cover, rush him when he's reloading; the top tier (action heroes) come at him from two
//             ways and grenade him out of where he's gone to ground.
// Who has which: js/combatlab.ts (a side's skill), js/spaceserver.ts (by the run's level: tierOf).
import { WEAPONS } from './data.js';
export type DocFac = 'sec' | 'pir';
// What the better of them know to do (think reads these: js/server.ts). The numbers between tiers differ only a little; what sets a
// veteran apart from a thug is what he does.
//   callout   tells the rest of his side near him where the enemy is (they turn to it, know it, come awake)
//   preaim    out of sight of him, his gun stays on where he'll come from (or where he's been called out): seen there, he fires at once
//             (the rest take a moment, and the first time, the moment it takes to come awake to it)
//   displace  fights from one spot a few bursts, or is hit there, and moves to another (the enemy has it zeroed)
//   tacReload tops up in every lull, not only when half spent, and not while the man beside him is reloading
//   bound     moves up on the enemy cover to cover, one at a time, the rest watching (security's advance; pirates' push), and
//             in a fireteam doesn't leave cover till one of the team's putting fire on the enemy
//   focus     picks the target who can't shoot back just now (reloading, hurt) and the one his side's already on
//   cover     covering fire, a fireteam's: one of a team moving in the open or reloading, another of it who can see the enemy (the
//             best placed, the longest gun) stops and puts long bursts on him till it's done (js/server.ts teamTick)
//   reach     fights where their gun works: pushers close to their gun's distance (an SMG right in, a long gun not at all), cover's
//             chosen at it, security with a short gun move up when the enemy's past it, and nobody wastes rounds far past it
//   exploit   the enemy reloading or pinned: on him now, whatever the heat
//   flank     every other one bounds to cover off to the side of the line the rest come in on: he's shot at from two ways
//   flush     carries grenades and puts one where the enemy's gone to ground
//   fallback  no cover to be had near him: back to some farther off, not down on a knee in the open
export type DocSkill = 'reach' | 'callout' | 'preaim' | 'displace' | 'tacReload' | 'bound' | 'focus' | 'cover' | 'exploit' | 'flank' | 'flush' | 'fallback';
export interface Doc {
  fac: DocFac; tier: number; name: string;
  acc: number; tempo: number; speed: number; reload: number; spot: number; steady: number; // (on their def: aim, the trigger's tempo, pace, reloads, how fast they spot, nerve)
  cover: number; kneel: boolean; // (security: how soon to cover (the seconds before they look for it: 0 at once); a knee in the open)
  push: boolean; close: number; pushSp: number; weave: number; // (pirates: push while they see him, to `close` m, at pushSp of their pace, weaving)
  heatPin: number; heatGo: number; pinMax: number; // (to ground at heatPin, up again under heatGo, or after pinMax seconds whatever it's like)
  moveFire: number; // (their aim on the move: 1 as if standing)
  supMove: number; // (seconds after losing him they keep putting fire where he went, on the move; 0 none)
  advance: number; // (security at the top tiers: seconds of quiet after which they move up on where the enemy was, cover to cover; 0 never)
  burst: number; // (bursts: times the type's)
  firstShot: boolean; range: number; // (security, the better ones: seen in the open, a burst from where they stand before they move for cover; their range, times the type's)
  sk: Record<DocSkill, boolean>; // (what they know to do: above)
}
export const Doctrine = (() => {
  const SEC: (Partial<Doc> & { k: DocSkill[] })[] = [
    { name: 'Guard', acc: 0.92, tempo: 1.1, speed: 1.0, reload: 1.08, spot: 0.95, steady: 1.0, cover: 0.8, kneel: true, moveFire: 0.6, burst: 1, advance: 0, k: [] },
    { name: 'Officer', acc: 0.97, tempo: 1.03, speed: 1.0, reload: 1.02, spot: 1.0, steady: 0.9, cover: 0.4, kneel: true, moveFire: 0.62, burst: 1, advance: 0, k: ['callout', 'reach'] },
    { name: 'Tactical', acc: 1.03, tempo: 0.97, speed: 1.02, reload: 0.95, spot: 1.05, steady: 0.8, cover: 0, kneel: true, moveFire: 0.66, burst: 1, advance: 0, firstShot: true, k: ['callout', 'cover', 'reach', 'preaim', 'displace', 'tacReload', 'fallback'] },
    { name: 'Operator', acc: 1.08, tempo: 0.92, speed: 1.05, reload: 0.9, spot: 1.1, steady: 0.7, cover: 0, kneel: true, moveFire: 0.7, burst: 1, advance: 6, firstShot: true, k: ['callout', 'cover', 'reach', 'preaim', 'displace', 'tacReload', 'fallback', 'bound', 'focus'] },
  ];
  const PIR: (Partial<Doc> & { k: DocSkill[] })[] = [
    { name: 'Thug', acc: 0.92, tempo: 1.08, speed: 1.0, reload: 1.08, spot: 0.95, steady: 1.05, close: 8, pushSp: 0.8, weave: 0.4, heatPin: 1.0, heatGo: 0.4, pinMax: 7, moveFire: 0.55, supMove: 0, burst: 1.2, k: [] },
    { name: 'Raider', acc: 0.97, tempo: 1.03, speed: 1.02, reload: 1.02, spot: 1.0, steady: 0.95, close: 7, pushSp: 0.85, weave: 0.45, heatPin: 1.15, heatGo: 0.45, pinMax: 6, moveFire: 0.58, supMove: 1.5, burst: 1.2, k: ['callout', 'cover', 'reach'] },
    { name: 'Veteran', acc: 1.03, tempo: 0.97, speed: 1.04, reload: 0.95, spot: 1.05, steady: 0.85, close: 6, pushSp: 0.9, weave: 0.5, heatPin: 1.3, heatGo: 0.5, pinMax: 5, moveFire: 0.62, supMove: 2, burst: 1.25, k: ['callout', 'cover', 'reach', 'bound', 'exploit', 'tacReload'] },
    { name: 'Elite', acc: 1.08, tempo: 0.92, speed: 1.08, reload: 0.9, spot: 1.1, steady: 0.75, close: 5, pushSp: 0.95, weave: 0.55, heatPin: 1.45, heatGo: 0.55, pinMax: 4, moveFire: 0.66, supMove: 2.5, burst: 1.3, k: ['callout', 'cover', 'reach', 'bound', 'exploit', 'tacReload', 'flank', 'flush', 'focus'] },
  ];
  const ALL: DocSkill[] = ['reach', 'callout', 'preaim', 'displace', 'tacReload', 'bound', 'focus', 'cover', 'exploit', 'flank', 'flush', 'fallback'];
  function of(fac: DocFac, tier: number): Doc {
    const t = Math.max(0, Math.min(3, tier | 0)), { k, ...b } = (fac === 'sec' ? SEC : PIR)[t];
    const sk = Object.fromEntries(ALL.map((n) => [n, k.includes(n)])) as Record<DocSkill, boolean>;
    return Object.assign({ fac, tier: t, push: fac === 'pir', cover: 0, kneel: false, close: 0, pushSp: 0, weave: 0, heatPin: 9, heatGo: 0, pinMax: 99, supMove: 0, advance: 0, firstShot: false, range: 1, sk }, b) as Doc;
  }
  // who fights by which: a ship's own people (civil, navy) by security's, pirates by theirs; anyone else by none
  const facOf = (wear: string | null | undefined): DocFac | null => (wear === 'pirate' ? 'pir' : wear === 'civil' || wear === 'navy' ? 'sec' : null);
  // the tier for a run's level: thugs and guards early, the best from level 10 on
  const tierOf = (level: number) => (level >= 10 ? 3 : level >= 7 ? 2 : level >= 4 ? 1 : 0);
  // on someone (addEnemy's, their kit on): the numbers onto their def, the doctrine kept on them for think
  function apply(e: any, fac: DocFac, tier: number) {
    if (!e || e.def.civ) return;
    const D = of(fac, tier), d = (e.def = Object.create(e.def)); // (a layer of their own over it: a type with no kit to roll has the archetype itself as its def)
    d.acc = (d.acc || 1) * D.acc; d.range = d.range * D.range; d.speed = d.speed * D.speed; d.steady = (d.steady || 1) * D.steady;
    if (d.pause) d.pause = [d.pause[0] * D.tempo, d.pause[1] * D.tempo];
    if (d.aimTime) d.aimTime *= D.tempo;
    if (d.draw) d.draw *= Math.min(1, D.tempo);
    if (d.burst && d.burst[1] > 1) d.burst = [Math.max(1, Math.round(d.burst[0] * D.burst)), Math.max(1, Math.round(d.burst[1] * D.burst))];
    if (D.fac === 'pir' && d.hunt == null) d.hunt = true;
    if (D.sk.flush && d.pellets <= 1) d.nades = true; // (the best of the pirates carry grenades)
    if (D.fac === 'pir' && d.pellets > 1) { D.sk.bound = true; D.close = Math.min(D.close, Math.max(2.5, d.range * 0.4)); } // (a shotgun's no use across a room: any pirate with one goes cover to cover, and right in)
    if (d.eff == null) { const w = WEAPONS[d.wpn]; d.eff = Math.max(4, Math.min(40, (w && w.range ? w.range : d.range) * 0.6)); }
    d.range = Math.min(d.range, Math.max(d.eff * 2.5, 9)); // (and how far it reaches at all: the gun's, not only the type's (an SMG on a rifleman's type)) // (where their gun works: how far, as they'd reckon it)
    if (D.tier >= 3) kitUp(d, e.wear);
    e.doc = D; e.heat = 0;
  }
  // The top tier's own kit, by whose they are (over what the level rolled them: nothing taken away). The look that goes with it is drawn
  // from their doctrine tier (the kit's last field: js/rig.ts create, o.tier).
  //   navy (a boarding team): plates, a rifle helmet with a mandible guard, shoulder and groin protection, a light and a green laser
  //   civil (a liner's response team): plates, a light helmet, a light and a laser
  //   pirate (action heroes): military plates they've taken, over the jacket; no helmet (the face shows), a red laser
  const VESTS = ['none', 'soft2', 'soft', 'steel', 'ceramic', 'assault'], HELMS = ['nohelm', 'ach', 'riflehelm'];
  const atLeast = (list: string[], have: string | undefined, want: string) => (list.indexOf(have || list[0]) >= list.indexOf(want) ? have : want);
  function kitUp(d: any, wear: string | null | undefined) {
    if (wear === 'navy') {
      d.vest = atLeast(VESTS, d.vest, 'ceramic'); d.helmet = atLeast(HELMS, d.helmet, 'riflehelm'); if (!d.face) d.face = 'f.mandible';
      const SH = ['s.deltoid', 's.axil', 's.plate'], GR = ['g.flap', 'g.pelvis', 'g.plate'], ex: string[] = (d.ex || []).slice();
      for (const [list, want] of [[SH, 's.deltoid'], [GR, 'g.flap']] as [string[], string][]) { const i = ex.findIndex((x) => list.includes(x)); if (i < 0) ex.push(want); else ex[i] = atLeast(list, ex[i], want)!; } // (theirs, if it's better)
      d.ex = ex;
      d.tac = (d.tac || 0) | 1 | 2 | 4;
    } else if (wear === 'civil') {
      d.vest = atLeast(VESTS, d.vest, 'ceramic'); d.helmet = atLeast(HELMS, d.helmet, 'ach'); d.tac = (d.tac || 0) | 1 | 2;
    } else if (wear === 'pirate') {
      d.vest = atLeast(VESTS, d.vest, 'ceramic'); d.helmet = 'nohelm'; d.face = 0; d.tac = (d.tac || 0) | 2;
    }
  }
  return { of, apply, facOf, tierOf, SEC, PIR, ALL };
})();

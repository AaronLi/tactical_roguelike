'use strict';
// How a ship's people fight (docs/combat-lab.md, doctrine): her security and the pirates who come aboard her, each at a skill tier (0-3).
// The numbers go onto their def (it's their own: js/server.ts equip lays the kit over the type), so the rest of the AI reads them as it
// always has: how well they shoot, how fast they move, how steady their nerve, how long a reload takes, how quick they are on the
// trigger. The behaviour is read in js/server.ts think (doc):
//   security: calm. Into cover at once and fighting from it; down on a knee where there's none; controlled fire. They hold, and at the
//             top tier (operators) move up on the enemy cover to cover when it's quiet, and their fire's quick and sure.
//   pirates:  aggressive. While they can see their man they push him (a weave, not a straight line), firing as they go; lose sight and they
//             keep coming, the better of them putting fire where he went as they do. When it gets hot (rounds past them, hits, friends
//             dropping: heat) they go to ground in cover till it cools, then push again. The top tier (action heroes) move fast, shoot
//             well on the move and close to a few metres.
// Who has which: js/combatlab.ts (a side's skill), js/spaceserver.ts (by the run's level: tierOf).
export type DocFac = 'sec' | 'pir';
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
}
export const Doctrine = (() => {
  const SEC: Partial<Doc>[] = [
    { name: 'Guard', acc: 0.85, tempo: 1.2, speed: 0.95, reload: 1.15, spot: 0.9, steady: 1.0, cover: 1.0, kneel: true, moveFire: 0.55, burst: 1, advance: 0 },
    { name: 'Officer', acc: 1.0, tempo: 1.0, speed: 1.0, reload: 1.0, spot: 1.0, steady: 0.8, cover: 0.4, kneel: true, moveFire: 0.6, burst: 1, advance: 0 },
    { name: 'Tactical', acc: 1.15, tempo: 0.85, speed: 1.05, reload: 0.85, spot: 1.2, steady: 0.55, cover: 0, kneel: true, moveFire: 0.7, burst: 0.8, advance: 0, firstShot: true, range: 1.1 },
    { name: 'Operator', acc: 1.35, tempo: 0.6, speed: 1.15, reload: 0.65, spot: 1.5, steady: 0.3, cover: 0, kneel: true, moveFire: 0.85, burst: 0.6, advance: 6, firstShot: true, range: 1.25 },
  ];
  const PIR: Partial<Doc>[] = [
    { name: 'Thug', acc: 0.8, tempo: 1.15, speed: 1.0, reload: 1.2, spot: 0.9, steady: 1.1, close: 9, pushSp: 0.75, weave: 0.35, heatPin: 0.9, heatGo: 0.35, pinMax: 9, moveFire: 0.5, supMove: 0, burst: 1.2 },
    { name: 'Raider', acc: 0.95, tempo: 1.0, speed: 1.05, reload: 1.0, spot: 1.0, steady: 0.9, close: 8, pushSp: 0.8, weave: 0.45, heatPin: 1.1, heatGo: 0.4, pinMax: 7, moveFire: 0.6, supMove: 1.5, burst: 1.2 },
    { name: 'Veteran', acc: 1.05, tempo: 0.85, speed: 1.15, reload: 0.85, spot: 1.15, steady: 0.7, close: 6, pushSp: 0.9, weave: 0.55, heatPin: 1.4, heatGo: 0.5, pinMax: 5, moveFire: 0.75, supMove: 2.5, burst: 1.3 },
    { name: 'Elite', acc: 1.2, tempo: 0.7, speed: 1.3, reload: 0.7, spot: 1.3, steady: 0.45, close: 4, pushSp: 1.0, weave: 0.6, heatPin: 1.8, heatGo: 0.6, pinMax: 3.5, moveFire: 0.9, supMove: 3.5, burst: 1.5 },
  ];
  function of(fac: DocFac, tier: number): Doc {
    const t = Math.max(0, Math.min(3, tier | 0)), b = (fac === 'sec' ? SEC : PIR)[t];
    return Object.assign({ fac, tier: t, push: fac === 'pir', cover: 0, kneel: false, close: 0, pushSp: 0, weave: 0, heatPin: 9, heatGo: 0, pinMax: 99, supMove: 0, advance: 0, firstShot: false, range: 1 }, b) as Doc;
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
    e.doc = D; e.heat = 0;
  }
  return { of, apply, facOf, tierOf, SEC, PIR };
})();

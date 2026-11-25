'use strict';
import { HumanData } from './humandata.js';
// Which of the bodies (js/humandata.ts) a person with this seed has: the rig's choice (js/humans.ts pick), here on its own (no
// models, no three) so what isn't drawn can know it too: an NPC's voice follows their body's sex and build (js/barks.ts).
// An NPC's seed is id * 7919 + 13 (js/views.ts).
const ids = Object.keys(HumanData);
const mix = (x: number) => (Math.imul(x >>> 0, 2654435761) >>> 0) >>> 7;
export const HumanPick = {
  ids,
  bySeed: (seed: number) => ids[mix(seed >>> 0) % ids.length],
  npc: (id: number) => ids[mix((id * 7919 + 13) >>> 0) % ids.length],
  def: (id: string) => HumanData[id] || null,
};

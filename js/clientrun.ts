'use strict';
import { HUD } from './hud.js';
import { Space } from './space.js';
import { SpaceData } from './spacedata.js';
// The page's side of a run (js/runrules.ts is the host's): what's one run's alone, made new when one starts (the host's 'mode',
// sent as startRun begins it; or the welcome, joining one under way: js/game.ts onMsg), and its game's rules on the page, asked
// wherever the two games differ. What's yours for the run (credits, kit, stickers) is still js/player.ts newRun's; the space side's
// pictures are js/space.ts's, reset as the lobby comes up.
export interface ClientRules {
  kind: 'classic' | 'space';
  // the whole loadout (ranks, points, a primary, throwables) picked before the run; on the ground, the sidearm alone, taken at once
  loadout: boolean;
  // the run starts at the sidearm picker with no route under it (js/spaceserver.ts startRun sends none)
  armsFirst: boolean;
  // the level's clean bonus paid as you come out (in space a mission's fee is paid instead, when it's done: js/space.ts mdone)
  extractBonus: boolean;
  // the hangar's own: the base in space (the squad's ship, the board, the rock), coming home (by the jump: no veil), what's said there
  jumping(): boolean;
  enterHub(map: any, spc: any): void;
  hubToast(level: number, spc: any): void;
  debrief(): void;
}
const classic: ClientRules = {
  kind: 'classic', loadout: false, armsFirst: false, extractBonus: true,
  jumping: () => false,
  enterHub: () => {},
  hubToast: (level) => HUD.toast('THE HANGAR', `Level ${level} cleared · look at what you want and press <b>F</b>`, 4),
  debrief: () => {},
};
const space: ClientRules = {
  kind: 'space', loadout: true, armsFirst: true, extractBonus: false,
  jumping: () => Space.jumping(),
  enterHub: (map, spc) => Space.enterHub(map, spc),
  hubToast: (_level, spc) => { if (!spc || !spc.ship || spc.ship.docked) HUD.toast('THE BASE', 'The missions board is by the pad · your ship is on it', 4); },
  debrief: () => Space.debrief(),
};
export const ClientModes = { classic, space };
export function makeClientRun(kind: 'classic' | 'space') {
  SpaceData.setOn(kind === 'space'); // (what the hangar's and the ambience's builders read: js/hangar.ts, js/ambience.ts)
  return {
    mode: ClientModes[kind],
    arms: undefined as Record<string, string> | undefined, // (each player's sidearm pick)
    armSel: undefined as string | null | undefined,
    tGrid: undefined as GGrid | null | undefined, // (the team locker's grid)
    routeMap: undefined as ReturnType<typeof import('./route.js').Route.gen> | undefined,
    routeSt: undefined as { path: number[]; votes: Record<string, number> } | undefined,
  };
}
export type ClientRun = ReturnType<typeof makeClientRun>;

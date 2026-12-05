'use strict';
import { makeSpaceSv } from './spaceserver.js';
import type { ServerRoute } from './server.js';
import type { Route } from './route.js';
// What's particular to each game a run can be (the host picks it in the lobby: js/game.ts modePick), on the server: terrestrial ops
// (the route map, the helicopter, paid by the kill and the level) or maritime security (the base, missions off its board, flown to
// in the squad's ship: js/spaceserver.ts, paid by the mission). js/server.ts holds the run's (run), picked in startRun, and asks it
// wherever the two games differ; what they share (the fight, the AI, wounds, the levels) asks nothing. A run's own state is the Run
// (makeRun, below): made new for every run.
export interface RunRules {
  kind: 'classic' | 'space';
  // the run's first steps (the level, the squad's kit and sidearms, the first phase)
  begin(sv: any): void;
  // what a kill, an arrest, evidence or a body pays as it's done (cr: what it's worth; negative: a fine)
  pay(sv: any, cr: number): number;
  // the credits off for a civilian killed, to whoever killed them (on the ground; in space none: it's to cost reputation, still to come; counted in the report either way)
  civCost(level: number): number;
  // what a player joining is told of the run besides the server's own (welcome's sp), and what the shop's phase carries
  joinMsg(sv: any): any;
  shopReport(sv: any): any;
  shopSp(sv: any): any;
  // the run starts on everyone's sidearm alone, and goes on to the base when the squad has them (js/server.ts checkArms)
  armsFirst: boolean;
  // somewhere this one of the crew may not go (a ship's shelter, ...)
  offLimits(sv: any, e: any, x: number, z: number): boolean;
}
const classic: RunRules = {
  kind: 'classic',
  begin(sv) {
    sv.level = 1; sv.team = { ver: 0, items: [] }; sv.run.arms = {}; // (the sidearms picked: each player's own)
    sv.net.broadcast({ t: 'newrun' });
    sv.toRoute();
  },
  pay: (_sv, cr) => cr,
  civCost: (level) => 400 + 50 * level,
  joinMsg: () => undefined,
  shopReport: (sv) => sv.report,
  shopSp: () => undefined,
  armsFirst: false,
  offLimits: () => false,
};
const space: RunRules = {
  kind: 'space',
  begin(sv) { const dbg = !!sv.dbgNext, f = sv.dbgNext && sv.dbgNext.fleet; sv.dbgNext = null; sv.run.sp.startRun(f, dbg); }, // (a debug start: no sidearm picker, js/debugstart.ts)
  pay: (sv, cr) => (sv.run.sp.st.M && cr > 0 ? 0 : cr), // (on a mission nothing's paid for a kill, an arrest or evidence: its fee is, when it's done)
  civCost: () => 0,
  joinMsg: (sv) => (sv.phase === 'shop' ? sv.run.sp.shopMsg() : sv.phase === 'level' ? sv.run.sp.levelMsg() : undefined),
  shopReport: () => null,
  shopSp: (sv) => sv.run.sp.shopMsg(),
  armsFirst: true,
  offLimits: (sv, e, x, z) => sv.run.sp.offLimits(e, x, z),
};
export const Runs = { classic, space };

// A run: everything that's one run's alone, made new when it starts (js/server.ts startRun), so nothing of the last is left in it
// whatever it was left in. Only the squad's ships (the host's fleet) are carried over from the run before (prev).
export function makeRun(kind: 'classic' | 'space', prev?: { sp: { st: { fleet: any } } } | null) {
  return {
    mode: Runs[kind] as RunRules, // (its game's rules)
    sp: makeSpaceSv(prev ? { fleet: prev.sp.st.fleet } : undefined), // (the space side: the board, the mission, the zone, the ship; inert in a terrestrial run)
    route: undefined as ServerRoute | null | undefined, // (terrestrial: the route's seed, the path taken, the votes; js/route.ts)
    routeMap: undefined as ReturnType<typeof Route.gen> | null | undefined,
    arms: undefined as Record<string, string> | undefined, // (each player's sidearm, picked as it starts)
    stock: undefined as unknown as ShopStock, // (the shop's, and the seed it was rolled from)
    shopSeed: 0,
    ctxs: new Map<number, any>(), // (the levels beside the loaded one: zone ships, by which; js/spaceserver.ts)
  };
}
export type Run = ReturnType<typeof makeRun>;

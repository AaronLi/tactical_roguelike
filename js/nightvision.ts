'use strict';
import { R } from './render.js';
import { Rig } from './rig.js';
import { U } from './util.js';
import { ReplayEnv } from './replayenv.js';
// Night vision and thermal: what the module (wasm/bevyrender/src/nv.rs, thermal.rs) is told to show the frame as through the tubes or
// a thermal sight, and their state. What they're told (R.nv: the goggles down, how far) is the renderer's.
export const NV = {
  nvOver: 0, // (a flashbang's glare through the tubes, 1 a whiteout, fading: flashOver)
  nvFrame: 0, _nvT: 0, // (frames through the tubes since they came down; the last one's time)
  // ------------------------------------------------------------ night vision
  // A flashbang or a fireball where the tubes can take it in (js/game.ts onFlash, fireball): k 1 is a whiteout; the tubes'
  // bright-source protection cuts in and the picture comes back over a second or two.
  flashOver(k: number) { if (R.nv && R.nv.k > 0.9) this.nvOver = Math.max(this.nvOver, U.clamp(k, 0, 1)); },
  // Night vision is image intensification: it amplifies the light there is (moonlight through a window, a streetlamp down
  // the road, an exit sign, a lamp left on), and makes none: a sealed room with the power off stays black, but for the
  // goggles' own IR illuminator if it's switched on (js/lightgrid.ts lgNv: a cone of light from the head that only this
  // frame, drawn for the tubes, has in it; others with goggles see its source glaring at them: js/player.ts nvStep).
  // The module draws it (wasm/bevyrender/src/nv.rs, nv.wesl: the frame, a picture of distance from its depth, the gain eased in a
  // 1x1 target, the halos at a sixteenth of the size, then one pass onto the screen), from the numbers bevy() sends, as the tubes
  // show it:
  //   - the tubes' fields: each a circle (spec.tubes: so many degrees off straight ahead, so many across, measured in the
  //     view's own unzoomed width, so aiming in magnifies the picture and not the eyepieces), the picture inside their
  //     union, a dark rim round each (the eyepiece's edge), and round them the plain view as far as the housing leaves it
  //     (spec.rest: a monocular all of the other eye's, binoculars and panoramics little); flipping down, they swing down
  //     into place from above, and the picture comes up once they're there;
  //   - the photocathode: no colour, only how bright (weighted to the red end: it's into the near infrared), shown in the
  //     phosphor's colour (spec.phos: green P43 on the cheaper tubes, white P45 on the panoramics), saturating softly (x / (1 + x));
  //   - automatic gain: the frame's average light (a small mipmap, read at sixteen points) brought up to a set level, as far as the tube can go
  //     (spec.gain) and never below GAIN_MIN: a lamp in view, a weapon light's patch, a muzzle flash turn it down and the
  //     rest goes dark round them; a lit room or daylight washes out (a night tool). Not at once: as a tube's automatic
  //     brightness control does, it cuts back fast on a bright light (protection: GAIN_FALL, most of the way in a tenth
  //     to a fifth of a second) and comes back slowly (GAIN_RISE, most of the way in under a second): a muzzle flash
  //     blooms for a frame or two and the room dims round it, then creeps back up (kept frame to frame);
  //   - halos: what's over-bright spreads into a glow with a soft ring round it (a blurred mipmap's bright part, read where
  //     it is and on a ring round it, worked out at a sixteenth of the size: nvHalo); a flash or a fireball whites it out (nvOver);
  //   - scintillation: speckle drawn afresh every frame, more the higher the gain (the darker it is) and the fainter the spot,
  //     and the odd bright sparkle in the dark; the fibre-optic plate's honeycomb, fixed to the tube, very faint;
  //   - the optics: soft toward each tube's edge (a blurrier mipmap), a little pincushioned and dimmer there; focused at
  //     about 25 m to infinity, so what's close is soft (the distance picture): a wall at arm's length, and
  //     the gun in your hands a little (a reflex sight's window is sharp: its dot's at infinity; a magnified scope, prism or
  //     magnifier's lens is soft, its picture unusable through the goggles, as it is in life; a 1x one is fine);
  //   - persistence: the phosphor's afterglow, the last frame's picture lingering a moment (two targets, in turn): a
  //     smear on fast turns, trails behind bright lights;
  //   - a fused thermal channel (spec.thermal): heat, not light (heatItems; wasm/bevyrender/src/thermal.rs: as a sensor's picture: the warm bodies, the fresh muzzle flashes and
  //     fireballs, everything else cold; smoke and haze aren't drawn in it, so it sees through them; glass is, as
  //     opaque, cold, so it doesn't see through windows; walls stop it), run through edge detection and laid over the
  //     intensified picture as amber outlines, stronger the hotter against what's behind: a warm body in a black room
  //     or in smoke is a crisp outline where the picture has nothing.
  // What the suspects see is the host's business and the same as ever: night vision only helps you see.
  GAIN_MIN: 14, NV_TARGET: 0.1, NV_DIM: 0.1, HEAT_LAYER: 3, GAIN_FALL: 0.05, GAIN_RISE: 0.3,
  // A thermal sight's screen (js/viewmodel.ts thermalLens; wasm/bevyrender/src/sh.wesl's thermal program): the sensor's picture (the
  // module's scope camera's heat, its pixels kept square, nearest), the middle of it zoomed (digital zoom: coarser as it goes), levelled
  // from the room's temperature to a body's, in a palette (0 white-hot, 1 black-hot, 2 ironbow), a red cross with a gap and a dot,
  // the windage ticks (pmil: a mil's share at the sensor's widest), the readout over it (osd), a faint scanline; and as far faded in as
  // you're looking into it (live), dimmed for night vision (dim)
  thermalMaterial(osd: THREE.Texture) {
    const m = new THREE.ShaderMaterial({ toneMapped: false,
      uniforms: { map: { value: null }, osd: { value: osd }, live: { value: 0 }, eye: { value: new THREE.Vector2() }, pmil: { value: 1 }, zoom: { value: 1 }, pal: { value: 0 }, dim: { value: 1 } } });
    m.userData.bevy = 'thermal'; // (js/bevyview.ts SH_PROGS)
    return m;
  },
  // The frame's (js/render.ts drawFrame): the goggles' numbers for wasm/bevyrender/src/nv.rs (its Nv, in order, after an on),
  // and the IR illuminator as a spotlight (where, which way, how bright: three's lgNv term as a light), or null with them up; with a
  // thermal channel, what's warm (each body's meshes on the heat layer, in tenths of warmth) and the hot spots (x, y, z, radius)
  bevy(dbs: THREE.Vector2): { u: number[]; ir: number[] | null; heat: [THREE.Mesh, number][] | null; spots: number[][] | null } | null {
    const nv = R.nv && R.nv.k > 0.01 && ReplayEnv.Game && ReplayEnv.Game.phase === 'level' && dbs.x >= 16 && dbs.y >= 16 ? R.nv : null;
    if (!nv) { this.nvFrame = 0; return null; }
    const sp = nv.spec, now = performance.now(), dt = this.nvFrame ? Math.min(0.25, (now - this._nvT) / 1000) : 0; this._nvT = now;
    const tv = Math.tan(THREE.MathUtils.degToRad(nv.fov) / 2), asp = dbs.x / dbs.y;
    const u = [1];
    for (let i = 0; i < 4; i++) { const t = sp.tubes[i]; u.push(t ? t[0] : 0, t ? t[1] : 0, t ? t[2] : 1, 0); }
    u.push(sp.tubes.length, nv.k, this.nvOver, this.nvFrame % 997);
    u.push(sp.gain, this.GAIN_MIN, sp.grain, sp.rest);
    u.push(sp.thermal ? 1 : 0, this.nvFrame > 1 ? (sp.persist || 0.5) : 0, dt, this.nvFrame ? 0 : 1);
    u.push(tv * asp, tv, dbs.x, dbs.y);
    u.push(sp.phos[0], sp.phos[1], sp.phos[2], 0);
    u.push(this.NV_TARGET, this.GAIN_FALL, this.GAIN_RISE, 1 / Math.ceil(dbs.x / 2));
    u.push(1 / Math.ceil(dbs.y / 2), 0, 0, 0);
    this.nvFrame++;
    const w = nv.ir ? nv.spec.ir * THREE.MathUtils.smoothstep(nv.k, 0.75, 1) : 0;
    let ir: number[] | null = null;
    if (w > 0) { const cp = R.camera.position, fw = R._eyeD.set(0, 0, -1).applyQuaternion(R.camera.quaternion); ir = [cp.x, cp.y, cp.z, fw.x, fw.y, fw.z, w]; }
    const hw = sp.thermal ? this.heatItems() : null;
    return { u, ir, heat: hw && hw.heat, spots: hw && hw.spots };
  },
  // what's warm, for the module (night vision's thermal channel, a thermal sight: wasm/bevyrender/src/thermal.rs): each body's meshes
  // on the heat layer (HEAT_LAYER), in tenths of warmth (a living body 1, a dead one cooling to the room's over minutes), and the hot spots (x, y, z, radius)
  heatItems(): { heat: [THREE.Mesh, number][]; spots: number[][] } {
    const heat: [THREE.Mesh, number][] = [], HL = this.HEAT_LAYER, spots: number[][] = [];
    for (const rig of Rig.live) {
      if (rig.cold || !rig.root.visible) continue;
      const hi = Math.round((rig.state === 'dead' ? Math.max(0.35, 1 - (rig.deadT || 0) / 420) : 1) * 10);
      rig.root.traverseVisible((o: any) => { if (o.isMesh && o.layers.isEnabled(HL)) heat.push([o, hi]); });
    }
    for (const L of [R.muzzleLights, R.blastLights]) for (const l of L) if (l.intensity > 0 && spots.length < 6) spots.push([l.position.x, l.position.y, l.position.z, L === R.blastLights ? 0.6 + l.intensity * 0.25 : 0.1]);
    return { heat, spots };
  },
};

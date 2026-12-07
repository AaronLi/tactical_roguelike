'use strict';
import { R } from './render.js';
import { PostFx } from './postfx.js';
import { Rig } from './rig.js';
import { U } from './util.js';
import { LightGrid } from './lightgrid.js';
import { ReplayEnv } from './replayenv.js';
// Night vision and thermal: the frame as the tubes or a thermal sight show it, the passes after the level's drawn (js/render.ts
// render calls them: nvSetup, _nvComposite, _heatPass, _heatVm), and what they need of their own (targets, materials, the
// heat scene). Their state is here; what they're told (R.nv: the goggles down, how far) and what they draw from (R.scene,
// R.renderer) is the renderer's.
export const NV = {
  nvOver: 0, // (a flashbang's glare through the tubes, 1 a whiteout, fading: flashOver)
  nvRT: undefined as THREE.WebGLRenderTarget | undefined,
  nvQuad: undefined as THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial> | undefined,
  nvScene: undefined as THREE.Scene | undefined,
  // ------------------------------------------------------------ night vision
  // A flashbang or a fireball where the tubes can take it in (js/game.ts onFlash, fireball): k 1 is a whiteout; the tubes'
  // bright-source protection cuts in and the picture comes back over a second or two.
  flashOver(k: number) { if (R.nv && R.nv.k > 0.9) this.nvOver = Math.max(this.nvOver, U.clamp(k, 0, 1)); },
  // Night vision is image intensification: it amplifies the light there is (moonlight through a window, a streetlamp down
  // the road, an exit sign, a lamp left on), and makes none: a sealed room with the power off stays black, but for the
  // goggles' own IR illuminator if it's switched on (js/lightgrid.ts lgNv: a cone of light from the head that only this
  // frame, drawn for the tubes, has in it; others with goggles see its source glaring at them: js/player.ts nvStep).
  // The frame (the level and the gun in your hands) is drawn into a half-float texture (nvRT, its mipmaps made once it's
  // all in: blurs at every scale for free; no multisampling: the tubes' own softness and speckle hide the steps, and a
  // multisampled half-float target's resolve, its depth and stencil with it, cost more than the rest of the goggles put
  // together), a picture of distance at half the size (_nvDist: from the level's depth as it's drawn, then the gun in
  // your hands' focus marks over it), a few tiny passes (_nvComposite: the gain, eased, in a 1x1 target; the halos, at a
  // sixteenth of the size), and one pass (nvMaterial) puts it on the screen as the tubes show it:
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
  //     blooms for a frame or two and the room dims round it, then creeps back up (nvGainMaterial, kept frame to frame in nvGain);
  //   - halos: what's over-bright spreads into a glow with a soft ring round it (a blurred mipmap's bright part, read where
  //     it is and on a ring round it, worked out at a sixteenth of the size: nvHalo); a flash or a fireball whites it out (nvOver);
  //   - scintillation: speckle drawn afresh every frame, more the higher the gain (the darker it is) and the fainter the spot,
  //     and the odd bright sparkle in the dark; the fibre-optic plate's honeycomb, fixed to the tube, very faint;
  //   - the optics: soft toward each tube's edge (a blurrier mipmap), a little pincushioned and dimmer there; focused at
  //     about 25 m to infinity, so what's close is soft (the distance picture, nvDist): a wall at arm's length, and
  //     the gun in your hands a little (a reflex sight's window is sharp: its dot's at infinity; a magnified scope, prism or
  //     magnifier's lens is soft, its picture unusable through the goggles, as it is in life; a 1x one is fine);
  //   - persistence: the phosphor's afterglow, the last frame's picture lingering a moment (ping-pong targets nvOut): a
  //     smear on fast turns, trails behind bright lights;
  //   - a fused thermal channel (spec.thermal): heat, not light (_heatPass, at half the size and every other frame, as a
  //     sensor's slower picture: the warm bodies, the fresh muzzle flashes and
  //     fireballs, everything else cold; smoke and haze aren't drawn in it, so it sees through them; glass is, as
  //     opaque, cold, so it doesn't see through windows; walls stop it), run through edge detection and laid over the
  //     intensified picture as amber outlines, stronger the hotter against what's behind: a warm body in a black room
  //     or in smoke is a crisp outline where the picture has nothing.
  // What the suspects see is the host's business and the same as ever: night vision only helps you see.
  GAIN_MIN: 14, NV_TARGET: 0.1, NV_DIM: 0.1, NV_VM_D: 1.1, NV_LENS_D: 0.04, HEAT_LAYER: 3, GAIN_FALL: 0.05, GAIN_RISE: 0.3,
  // (the frame drawn at 0.8 of the screen's size each way, the picture made at the full size from it: the tubes' own
  // softness hides it, and it's two thirds of the pixels; its blurs a mip level as wide on the screen as they'd be at
  // the full size, by the bias log2(NV_SCALE))
  NV_SCALE: 0.8,
  _nvTubes: [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()],
  NV_VS: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
  NV_CATH: 'float cath(vec3 c) { return dot(c, vec3(0.42, 0.45, 0.13)); }',
  // the gain (r), eased toward the frame's own (its average light: sixteen reads of an eighth-size-or-so mipmap, a true
  // average where the last, 1x1 one of a frame that isn't a power of two in size is a few pixels'; brought to target), in log steps: down
  // fast, up slowly (GAIN_FALL, GAIN_RISE: time constants, s); reset straight to it when the goggles come down
  nvGainMaterial() {
    return new THREE.ShaderMaterial({ depthTest: false, depthWrite: false, toneMapped: false,
      uniforms: { map: { value: null }, prev: { value: null }, lod: { value: 10 }, gMax: { value: 300 }, gMin: { value: this.GAIN_MIN }, target: { value: this.NV_TARGET }, dt: { value: 0.016 }, reset: { value: 1 }, fall: { value: this.GAIN_FALL }, rise: { value: this.GAIN_RISE } },
      vertexShader: this.NV_VS,
      fragmentShader: this.NV_CATH + `
        uniform sampler2D map, prev; uniform float lod, gMax, gMin, target, dt, reset, fall, rise;
        void main() {
          float avg = 0.0; for (int i = 0; i < 16; i++) avg += cath(textureLod(map, (vec2(float(i - (i / 4) * 4), float(i / 4)) + 0.5) / 4.0, lod).rgb);
          avg = max(avg / 16.0, 1e-6); float want = clamp(target / avg, gMin, gMax);
          float g = texture2D(prev, vec2(0.5)).r;
          if (reset < 0.5 && g > 0.0) g = exp(mix(log(g), log(want), 1.0 - exp(-dt / (want < g ? fall : rise)))); else g = want;
          gl_FragColor = vec4(g, 0.0, 0.0, 1.0);
        }` });
  },
  // the halos (see above), at a sixteenth of the size: the blurred frame's over-bright part where it is, and on a ring
  // round it (the soft edge), at the gain the picture's shown at
  nvHaloMaterial() {
    return new THREE.ShaderMaterial({ depthTest: false, depthWrite: false, toneMapped: false,
      uniforms: { map: { value: null }, gainMap: { value: null }, px: { value: new THREE.Vector2(1e-3, 1e-3) }, lodBias: { value: 0 } },
      vertexShader: this.NV_VS,
      fragmentShader: this.NV_CATH + `
        uniform sampler2D map, gainMap; uniform vec2 px; uniform float lodBias; varying vec2 vUv;
        void main() {
          float gain = texture2D(gainMap, vec2(0.5)).r;
          float hc = max(0.0, cath(textureLod(map, vUv, 4.5 + lodBias).rgb) * gain - 1.2), h = 0.0;
          for (int j = 0; j < 6; j++) { float an = float(j) * 1.0472 + 0.26; h += max(0.0, cath(textureLod(map, vUv + vec2(cos(an), sin(an)) * px * 34.0, 5.5 + lodBias).rgb) * gain - 1.5); }
          gl_FragColor = vec4(hc * 0.3 + h / 6.0 * 0.25, 0.0, 0.0, 1.0);
        }` });
  },
  // the distance picture (g: 1 / (1 + d), 0 far off, as the heat pass's) from the level's depth as it was drawn (nvRT's
  // depth texture: before the gun in your hands is drawn over it, with the depth cleared)
  nvDistMaterial() {
    return new THREE.ShaderMaterial({ depthTest: false, depthWrite: false, toneMapped: false,
      uniforms: { depth: { value: null }, tanC: { value: new THREE.Vector2(1, 1) }, near: { value: 0.03 }, far: { value: 280 }, rev: { value: 0 } },
      vertexShader: this.NV_VS,
      fragmentShader: `uniform sampler2D depth; uniform vec2 tanC; uniform float near, far, rev; varying vec2 vUv;
        void main() {
          float d = texture2D(depth, vUv).r, s = rev > 0.5 ? d : 1.0 - d; // (s: 0 far off; a reversed depth buffer has the near plane at 1, the far at 0)
          float z = near * far / (near + s * (far - near)), dist = z * length(vec3((vUv * 2.0 - 1.0) * tanC, 1.0));
          gl_FragColor = vec4(0.0, s > 0.0 ? 1.0 / (1.0 + dist) : 0.0, 0.0, 1.0);
        }` });
  },
  nvMaterial() {
    return new THREE.ShaderMaterial({ depthTest: false, depthWrite: false, toneMapped: false,
      uniforms: { map: { value: null }, distMap: { value: null }, heatMap: { value: null }, gainMap: { value: null }, haloMap: { value: null }, prev: { value: null }, tanB: { value: new THREE.Vector2(1, 1) }, tubes: { value: this._nvTubes }, nt: { value: 1 },
        phos: { value: new THREE.Vector3(0.3, 1, 0.45) }, gMax: { value: 300 }, gMin: { value: this.GAIN_MIN }, k: { value: 1 }, over: { value: 0 }, frame: { value: 0 },
        grain: { value: 1 }, rest: { value: 0.2 }, thermal: { value: 0 }, hpx: { value: new THREE.Vector2(3e-3, 3e-3) }, res: { value: new THREE.Vector2(1, 1) }, persist: { value: 0.5 }, lodBias: { value: 0 } },
      vertexShader: this.NV_VS,
      fragmentShader: R.TONE + this.NV_CATH + `
        uniform sampler2D map, distMap, heatMap, gainMap, haloMap, prev; uniform vec2 tanB; uniform vec3 tubes[4]; uniform int nt; uniform vec3 phos;
        uniform float gMax, gMin, k, over, frame, grain, rest, thermal, persist, lodBias; uniform vec2 hpx, res; varying vec2 vUv;
        float hash(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
        float heat(vec2 uv) { return texture2D(heatMap, uv).r; }
        void main() {
          vec3 ray = normalize(vec3((vUv * 2.0 - 1.0) * tanB, -1.0));
          float lift = (1.0 - k) * (1.0 - k) * 1.3 + (1.0 - k) * 0.25; // (swung up out of the view, flipping)
          float e = 9.0; vec2 ctr = vec2(0.5); // (the nearest tube's field: how far off its centre, in its radius, under 1 inside; its centre on the screen)
          for (int i = 0; i < 4; i++) { if (i >= nt) break; vec3 t = tubes[i]; float ax = radians(t.x), ay = radians(t.y) + lift;
            vec3 dir = vec3(sin(ax) * cos(ay), sin(ay), -cos(ax) * cos(ay)); float q = acos(clamp(dot(ray, dir), -1.0, 1.0)) / radians(t.z);
            if (q < e) { e = q; ctr = (dir.xy / max(-dir.z, 0.05)) / tanB * 0.5 + 0.5; } }
          float inside = smoothstep(1.0, 0.988, e), rim = smoothstep(1.0, 1.07, e);
          vec3 plain = textureLod(map, vUv, 0.0).rgb * rest * rim;
          if (inside <= 0.0) { gl_FragColor = sRGBTransferOETF(vec4(bpTone(plain), 1.0)); return; }
          vec2 uv = ctr + (vUv - ctr) * (1.0 - 0.035 * e * e); // (pincushioned toward the edge)
          float dq = texture2D(distMap, uv).g, dist = dq > 0.0 ? 1.0 / dq - 1.0 : 1e4; // (distance: 1 / (1 + d))
          float blur = smoothstep(0.45, 1.0, e) * 2.2 + clamp(1.35 / max(dist, 0.05) - 0.12, 0.0, 2.6) + (dist < 0.07 ? 3.4 : 0.0); // (under 7 cm: a magnified scope's lens, NV_LENS_D, nothing else that near: past use)
          float gain = texture2D(gainMap, vec2(0.5)).r;
          float L = cath(textureLod(map, uv, max(blur + lodBias, 0.0)).rgb) * gain;
          float ve = L + texture2D(haloMap, uv).r, v = ve / (1.0 + ve); // (the halos: nvHaloMaterial; saturating softly: a bright screen or lamp keeps some of its detail)
          // scintillation: fresh every frame, more the darker it is and the fainter the spot; sparkles in the dark
          float dk = clamp(log(gain / gMin) / log(max(gMax / gMin, 1.01)), 0.0, 1.0);
          vec2 cell = floor(vUv * res / 1.5), fo = vec2(frame * 37.0, frame * 71.0);
          v *= 1.0 + (hash(cell + fo) - 0.5) * grain * (0.15 + 0.7 * dk) / (0.6 + 2.0 * sqrt(max(v, 0.0)));
          v += (hash(cell + fo + 513.0) - 0.5) * grain * 0.05 * dk;
          if (hash(cell + fo + 1029.0) > 1.0 - 0.0035 * dk * grain) v += 0.55;
          // the fibre-optic plate's honeycomb, fixed to the tube
          vec2 hp = (vUv - ctr) * res / 5.0; vec2 hr = vec2(1.0, 1.732), ha = mod(hp, hr) - hr * 0.5, hb = mod(hp - hr * 0.5, hr) - hr * 0.5;
          float hx = min(dot(ha, ha), dot(hb, hb)); v *= 1.0 - 0.035 * smoothstep(0.16, 0.25, hx);
          vec3 col = phos * max(v, 0.0);
          // the thermal channel: its edges, by how sharply the heat changes (a body against the cooler room behind it)
          if (thermal > 0.5) {
            float tl = heat(uv + vec2(-hpx.x, hpx.y)), tc = heat(uv + vec2(0.0, hpx.y)), tr = heat(uv + hpx), ml = heat(uv - vec2(hpx.x, 0.0)), mr = heat(uv + vec2(hpx.x, 0.0)), bl = heat(uv - hpx), bc = heat(uv - vec2(0.0, hpx.y)), br = heat(uv + vec2(hpx.x, -hpx.y));
            float gx = (tr + 2.0 * mr + br) - (tl + 2.0 * ml + bl), gy = (tl + 2.0 * tc + tr) - (bl + 2.0 * bc + br);
            float edge = smoothstep(0.35, 1.1, length(vec2(gx, gy))); // (a body against a room: about 3; a wall against the floor, a few tenths)
            col += vec3(1.0, 0.58, 0.16) * edge * 1.3;
          }
          col = mix(col, phos * 1.15 + 0.1, over);
          col *= smoothstep(0.75, 1.0, k) * mix(1.0, 0.62, smoothstep(0.5, 1.0, e)); // (on once it's down; dimmer toward the edge)
          // the phosphor's afterglow: the last frame lingering (its output, as it was shown)
          vec3 pv = pow(texture2D(prev, vUv).rgb, vec3(2.2));
          col = max(col, pv * persist * 0.85) * (1.0 - 0.18 * persist) + pv * 0.18 * persist;
          gl_FragColor = sRGBTransferOETF(vec4(bpTone(mix(plain, col, inside)), 1.0)); // (into a target: encoded here, copied to the screen as it is)
        }` });
  },
  // The heat (r) and distance (g: 1 / (1 + d), 0 far off) picture (for night vision's focus and thermal channel, and a
  // thermal sight's picture: js/viewmodel.ts), from cam into rt: everything solid drawn plain and cold (glass too: it's
  // opaque to heat; smoke, haze, glows, particles and beams left out: heat goes through them); then the warm things over it,
  // on HEAT_LAYER (js/rig.ts heatMark: a living body's warm, a dead one cooling), and the hot spots (the muzzle flashes and
  // fireballs this moment); then, with vm, the gun in your hands (near, at the room's temperature: but a reflex sight's window far, its dot
  // being at infinity, and a 1x scope's lens likewise)
  heatMats: null as null | { cold: THREE.ShaderMaterial; near: THREE.ShaderMaterial; lens: THREE.ShaderMaterial; far: THREE.ShaderMaterial; warm: THREE.ShaderMaterial[] },
  heatFx: null as null | { scene: THREE.Scene; spots: THREE.Mesh[] },
  // (heat < 0: the room's own temperature, as the cold things are: a little warmer facing up (the warm air under the ceiling,
  // the floor's own), a slow mottle over it, so a thermal picture has walls and floors to it)
  // (one program for all of them, instanced, batched or skinned: the heat and a fixed distance are uniforms, dq < 0 the real distance)
  _heatMat(heat: number, d: number | null, opts: THREE.ShaderMaterialParameters = {}) {
    return new THREE.ShaderMaterial(Object.assign({ toneMapped: false, fog: false,
      uniforms: { heat: { value: heat }, dq: { value: d == null ? -1 : d === Infinity ? 0 : 1 / (1 + d) } },
      vertexShader: `#include <batching_pars_vertex>
        #include <skinning_pars_vertex>
        varying float vD; varying vec3 vW; varying float vN; void main() { vec3 transformed = position, objectNormal = normal;
        #include <skinbase_vertex>
        #include <skinnormal_vertex>
        #include <skinning_vertex>
        vec4 p = vec4(transformed, 1.0); vec3 n = objectNormal; // (a skinned body as it's posed, not standing in its bind pose: js/rig.ts)
        #include <batching_vertex>
        #ifdef USE_BATCHING
        p = batchingMatrix * p; n = mat3(batchingMatrix) * n;
        #endif
        #ifdef USE_INSTANCING
        p = instanceMatrix * p; n = mat3(instanceMatrix) * n;
        #endif
        vec4 wp = modelMatrix * p; vW = wp.xyz; vN = normalize(mat3(modelMatrix) * n).y; vD = distance(wp.xyz, cameraPosition); gl_Position = projectionMatrix * viewMatrix * wp; }`,
      fragmentShader: `uniform float heat, dq; varying float vD; varying vec3 vW; varying float vN; void main() {
        float h = heat < 0.0 ? 0.16 + 0.04 * vN + 0.02 * sin(vW.x * 1.7 + vW.y * 0.9) * sin(vW.z * 1.3 - vW.y * 0.7) : heat;
        gl_FragColor = vec4(h, dq < 0.0 ? 1.0 / (1.0 + vD) : dq, 0.0, 1.0); }` }, opts));
  },
  _heatMats() {
    return this.heatMats || (this.heatMats = { cold: this._heatMat(-1, null), near: this._heatMat(-1, this.NV_VM_D), lens: this._heatMat(-1, this.NV_LENS_D), far: this._heatMat(-1, Infinity, { depthTest: false, depthWrite: false, side: THREE.DoubleSide }), warm: Array.from({ length: 11 }, (_, i) => this._heatMat(i / 10, null)) });
  },
  // A thermal sight's screen (js/viewmodel.ts thermalLens): the sensor's picture (map: _heatPass's heat, its pixels kept square,
  // nearest), the middle of it zoomed (digital zoom: coarser as it goes), levelled from the room's temperature to a body's, in a
  // palette (0 white-hot, 1 black-hot, 2 ironbow), a red cross with a gap and a dot, the readout over it (osd), a faint
  // scanline; and as far faded in as you're looking into it (live)
  thermalMaterial(osd: THREE.Texture) {
    const m = new THREE.ShaderMaterial({ toneMapped: false,
      uniforms: { map: { value: null }, osd: { value: osd }, live: { value: 0 }, eye: { value: new THREE.Vector2() }, pmil: { value: 1 }, zoom: { value: 1 }, pal: { value: 0 }, dim: { value: 1 } },
      vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: `uniform sampler2D map, osd; uniform float live, zoom, dim, pmil; uniform int pal; varying vec2 vUv;
        vec3 iron(float t) { return clamp(vec3(1.6 * t - 0.1, 2.2 * t * t - 0.25, 0.55 * sin(3.1416 * t * 1.25) + max(0.0, t - 0.85) * 4.0), 0.0, 1.0); }
        void main() {
          vec2 p = vUv * 2.0 - 1.0;
          float h = texture2D(map, 0.5 + (vUv - 0.5) / zoom).r, t = clamp((h - 0.06) / 0.7, 0.0, 1.0); // (the room a dark grey, a body full scale)
          t = pow(t, 0.75);
          vec3 c = pal == 1 ? vec3(1.0 - t) * 0.92 : pal == 2 ? iron(t) : vec3(t) * 0.95;
          c *= 0.94 + 0.06 * step(0.5, fract(vUv.y * 144.0));
          float ax = abs(p.x), ay = abs(p.y), w = 0.008;
          float cr = (ax < w && ay > 0.06 && ay < 0.5) || (ay < w && ax > 0.06 && ax < 0.5) || length(p) < 0.014 ? 1.0 : 0.0;
          // windage ticks under the horizontal bars (every scope over 4×, js/viewmodel.ts windage): a tick a mil, longer every 5, out to 10,
          // in the picture's mils (pmil at the sensor's widest, times the digital zoom); the short ones left out where they'd crowd (a low power)
          float ms = pmil * zoom, mk = floor(p.x / ms + 0.5), mbig = step(abs(mod(mk, 5.0)), 0.5), mx = abs(p.x - mk * ms);
          if ((mbig > 0.5 || ms > 0.012) && abs(mk) > 0.5 && abs(mk) <= 10.0 && abs(mk * ms) > 0.06 && abs(mk * ms) < 0.5 && mx < w * 0.6 && p.y < 0.0 && -p.y < (mbig > 0.5 ? 0.05 : 0.025)) cr = max(cr, mix(0.6, 1.0, mbig));
          c = mix(c, vec3(1.0, 0.16, 0.12), cr);
          vec4 o = texture2D(osd, vUv); c = mix(c, o.rgb, o.a);
          gl_FragColor = vec4(c * live * dim, 1.0); // (a screen: its own levels, as they are; dimmed for night vision)
        }` });
    m.userData.bevy = 'thermal'; // (?gfx=bevy: wasm/bevyrender/src/sh.wesl's thermal program, js/bevyview.ts)
    return m;
  },
  // (what the heat picture leaves out: a glow, a particle, a beam, a see-through thing that isn't glass; worked out with
  // no arrays made, every frame: a material can turn transparent as it fades)
  _heatHid: [] as THREE.Object3D[], _heatSw: [] as (THREE.Mesh | THREE.Material | THREE.Material[])[], _heatCc: new THREE.Color(),
  _heatSkips(o: any) {
    if (o.isPoints || o.isLine || o.isSprite) return true;
    const m = o.material;
    if (!m) return false;
    if (Array.isArray(m)) { for (const x of m) if (this._heatSkipM(x)) return true; return false; }
    return this._heatSkipM(m);
  },
  _heatSkipM(m: THREE.Material) { return (m.transparent && !(m as any).isMeshStandardMaterial) || m.blending === THREE.AdditiveBlending || m.colorWrite === false; },
  _heatPass(cam: THREE.Camera, rt: THREE.WebGLRenderTarget, vm: boolean) {
    const r = R.renderer, sc = R.scene, bg = sc.background, hid = this._heatHid, sw = this._heatSw;
    const H = this._heatMats();
    const cc = r.getClearColor(this._heatCc), ca = r.getClearAlpha();
    r.setRenderTarget(rt); r.setClearColor(0x000000, 1); r.clear();
    sc.background = null;
    hid.length = 0;
    sc.traverseVisible((o: any) => { if (this._heatSkips(o)) hid.push(o); });
    for (const o of hid) o.visible = false;
    sc.overrideMaterial = H.cold; R.drawLevel(cam); sc.overrideMaterial = null;
    // the warm: each body's meshes on the heat layer drawn in its warmth (a living body 1, a dead one cooling to the room's over minutes)
    sw.length = 0;
    const HL = this.HEAT_LAYER;
    for (const rig of Rig.live) {
      if (rig.cold || !rig.root.visible) continue;
      const w = rig.state === 'dead' ? Math.max(0.35, 1 - (rig.deadT || 0) / 420) : 1, mat = H.warm[Math.round(w * 10)];
      rig.root.traverse((o: any) => { if (o.isMesh && o.layers.isEnabled(HL)) { sw.push(o, o.material); o.material = mat; } });
    }
    const L0 = cam.layers.mask;
    cam.layers.set(HL); R.drawLevel(cam); cam.layers.mask = L0;
    for (let i = 0; i < sw.length; i += 2) (sw[i] as THREE.Mesh).material = sw[i + 1] as THREE.Material;
    for (const o of hid) o.visible = true;
    hid.length = 0; sw.length = 0;
    sc.background = bg;
    // the hot spots: a muzzle flash's (the gas, the muzzle a moment), a fireball's
    if (!this.heatFx) { const s = new THREE.Scene(), spots = Array.from({ length: 6 }, () => { const m = new THREE.Mesh(new THREE.SphereGeometry(1, 10, 8), this._heatMat(1, null)); s.add(m); return m; }); this.heatFx = { scene: s, spots }; }
    const spots = this.heatFx.spots;
    let n = 0;
    for (const L of [R.muzzleLights, R.blastLights]) for (const l of L) { if (!(l.intensity > 0) || n >= spots.length) continue; const m = spots[n++]; m.visible = true; m.position.copy(l.position); m.scale.setScalar(L === R.blastLights ? 0.6 + l.intensity * 0.25 : 0.1); }
    for (let i = n; i < spots.length; i++) spots[i].visible = false;
    if (n) r.render(this.heatFx.scene, cam);
    if (vm) this._heatVm(cam);
    r.setClearColor(cc, ca);
  },
  // the gun in your hands into the heat or distance picture (over what's there, the depth cleared): near, at the room's
  // temperature; a reflex sight's window far (its dot's at infinity), a 1x scope's lens and a thermal sight's screen
  // likewise; a magnified scope's lens nearer than anything real (NV_LENS_D: blurred past use)
  _heatVm(cam: THREE.Camera) {
    const r = R.renderer, H = this._heatMats(), sw = this._heatSw, vh = this._heatHid;
    r.clearDepth();
    const pip = R.vm && R.vm.userData.pip;
    sw.length = 0; vh.length = 0;
    R.vmRoot.traverseVisible((o: any) => {
      if (!o.isMesh) { if (o.isSprite || o.isPoints || o.isLine) vh.push(o); return; }
      const m = o.material;
      if (pip && o === pip.disk) { sw.push(o, m); o.material = pip.mag <= 1.05 || pip.thermal ? H.far : H.lens; return; } // (a 1x scope, and a thermal sight's screen, in focus; magnified glass far out of it: its picture's a smear through the goggles, NV_LENS_D)
      if (m.colorWrite === false && m.stencilWrite) { sw.push(o, m); o.material = H.far; return; } // (a reflex sight's window)
      if (m.stencilWrite || m.transparent || m.blending === THREE.AdditiveBlending) { vh.push(o); return; } // (its reticle, a flash, glass)
      sw.push(o, m); o.material = H.near;
    });
    for (const o of vh) o.visible = false;
    r.render(R.vmScene, cam);
    for (const o of vh) o.visible = true;
    for (let i = 0; i < sw.length; i += 2) (sw[i] as THREE.Mesh).material = sw[i + 1] as THREE.Material;
    sw.length = 0; vh.length = 0;
  },
  // the night vision's targets and passes, made once (and again at a new size): nvRT the frame (with its depth, for the
  // distance), nvDist the distance at half the size, nvHeat the thermal channel's heat (half, the fused set only), nvGain
  // the gain (1x1, two: last frame's read, this frame's written), nvHalo the halos (a sixteenth), nvOut the picture shown
  // (two: last frame's for the afterglow)
  nvDist: undefined as THREE.WebGLRenderTarget | undefined, nvHalo: undefined as THREE.WebGLRenderTarget | undefined, nvGain: null as null | THREE.WebGLRenderTarget[],
  nvMats: null as null | { comp: THREE.ShaderMaterial; gain: THREE.ShaderMaterial; halo: THREE.ShaderMaterial; dist: THREE.ShaderMaterial; copy: THREE.ShaderMaterial },
  nvHeatAt: -1, _nvT: 0,
  nvSetup() {
    if (!this.nvMats) {
      this.nvMats = { comp: this.nvMaterial(), gain: this.nvGainMaterial(), halo: this.nvHaloMaterial(), dist: this.nvDistMaterial(),
        copy: new THREE.ShaderMaterial({ depthTest: false, depthWrite: false, toneMapped: false, uniforms: { map: { value: null } }, vertexShader: this.NV_VS, fragmentShader: 'uniform sampler2D map; varying vec2 vUv; void main() { gl_FragColor = texture2D(map, vUv); }' }) };
      this.nvQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.nvMats.comp); this.nvQuad.frustumCulled = false;
      this.nvScene = new THREE.Scene(); this.nvScene.add(this.nvQuad);
      if (!PostFx.fishCam) PostFx.fishCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    }
    return this.nvMats;
  },
  _nvTargets(w: number, h: number) {
    if (this.nvOut && this.nvOut[0].width === w && this.nvOut[0].height === h && this.nvRT!.width === Math.round(w * this.NV_SCALE)) return;
    for (const t of [this.nvRT, this.nvDist, this.nvHeat, this.nvHalo, ...(this.nvGain || []), ...(this.nvOut || [])]) if (t) t.dispose();
    const HF = THREE.HalfFloatType, sw = Math.max(16, Math.round(w * this.NV_SCALE)), sh = Math.max(16, Math.round(h * this.NV_SCALE)), hw = Math.ceil(sw / 2), hh = Math.ceil(sh / 2);
    const dt = new THREE.DepthTexture(sw, sh, THREE.UnsignedInt248Type); dt.format = THREE.DepthStencilFormat;
    this.nvRT = new THREE.WebGLRenderTarget(sw, sh, { stencilBuffer: true, depthTexture: dt, type: HF, minFilter: THREE.LinearMipmapLinearFilter, generateMipmaps: false }); // (half float: the faint light of a dark room kept, to be amplified)
    this.nvDist = new THREE.WebGLRenderTarget(hw, hh, { type: HF });
    this.nvHeat = new THREE.WebGLRenderTarget(hw, hh, { type: HF });
    this.nvHalo = new THREE.WebGLRenderTarget(Math.ceil(w / 16), Math.ceil(h / 16), { type: HF, depthBuffer: false });
    this.nvGain = [0, 1].map(() => new THREE.WebGLRenderTarget(1, 1, { type: HF, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter }));
    this.nvOut = [0, 1].map(() => new THREE.WebGLRenderTarget(w, h, { depthBuffer: false }));
    this.nvFrame = 0; this.nvHeatAt = -1;
  },
  _nvPass(mat: THREE.ShaderMaterial, rt: THREE.WebGLRenderTarget | null) {
    this.nvQuad!.material = mat;
    R.renderer.setRenderTarget(rt); R.renderer.render(this.nvScene!, PostFx.fishCam!);
  },
  // the distance picture (see above): the level's, from its depth, then the gun in your hands' focus marks over it; drawn
  // between the level and the gun (whose drawing clears the depth), and back into the frame after
  _nvDist() {
    const M = this.nvSetup(), cam = R.camera, u = M.dist.uniforms, P = cam.projectionMatrix.elements;
    u.depth.value = this.nvRT!.depthTexture; u.near.value = cam.near; u.far.value = cam.far; u.tanC.value.set(1 / P[0], 1 / P[5]); u.rev.value = R.renderer.capabilities.reversedDepthBuffer ? 1 : 0;
    this._nvPass(M.dist, this.nvDist!);
    this._heatVm(cam);
    R.renderer.setRenderTarget(this.nvRT!);
  },
  // the night vision's picture (see above), into the next of the two out targets, then onto the screen
  nvOut: null as null | THREE.WebGLRenderTarget[], nvFrame: 0, nvHeat: undefined as THREE.WebGLRenderTarget | undefined,
  _nvComposite() {
    const nv = R.nv!, sp = nv.spec, rt = this.nvRT!, W = this.nvOut![0].width, Hh = this.nvOut![0].height, M = this.nvSetup(), bias = Math.log2(rt.width / W); // (W x Hh: the screen's size; rt the frame's, smaller)
    const now = performance.now(), dt = this.nvFrame ? Math.min(0.25, (now - this._nvT) / 1000) : 0; this._nvT = now;
    // the thermal channel's heat: every other frame (a sensor's slower picture; the scope's thermal sight takes the others)
    if (sp.thermal && (this.nvHeatAt < 0 || R.frameNo & 1)) { this._heatPass(R.camera, this.nvHeat!, true); this.nvHeatAt = R.frameNo; }
    // the gain, eased
    const gIn = this.nvGain![(this.nvFrame + 1) & 1], gOut = this.nvGain![this.nvFrame & 1], g = M.gain.uniforms;
    g.map.value = rt.texture; g.prev.value = gIn.texture; g.lod.value = Math.max(0, Math.floor(Math.log2(Math.max(rt.width, rt.height))) - 3); g.gMax.value = sp.gain; g.dt.value = dt; g.reset.value = this.nvFrame ? 0 : 1; // (lod: each read a texel of about an eighth of the frame)
    this._nvPass(M.gain, gOut);
    // the halos
    const h = M.halo.uniforms; h.map.value = rt.texture; h.gainMap.value = gOut.texture; h.px.value.set(1 / W, 1 / Hh); h.lodBias.value = bias;
    this._nvPass(M.halo, this.nvHalo!);
    // the picture
    const out = this.nvOut![this.nvFrame & 1], prev = this.nvOut![(this.nvFrame + 1) & 1];
    const u = M.comp.uniforms, tv = Math.tan(THREE.MathUtils.degToRad(nv.fov) / 2), asp = W / Hh;
    u.map.value = rt.texture; u.distMap.value = this.nvDist!.texture; u.heatMap.value = this.nvHeat!.texture; u.gainMap.value = gOut.texture; u.haloMap.value = this.nvHalo!.texture; u.prev.value = prev.texture;
    u.tanB.value.set(tv * asp, tv); u.hpx.value.set(1 / this.nvHeat!.width, 1 / this.nvHeat!.height); u.res.value.set(W, Hh); u.lodBias.value = bias;
    for (let i = 0; i < sp.tubes.length; i++) { const t = sp.tubes[i]; this._nvTubes[i].set(t[0], t[1], t[2]); } u.nt.value = sp.tubes.length;
    u.phos.value.set(sp.phos[0], sp.phos[1], sp.phos[2]); u.gMax.value = sp.gain; u.grain.value = sp.grain; u.rest.value = sp.rest; u.thermal.value = sp.thermal ? 1 : 0;
    u.k.value = nv.k; u.over.value = this.nvOver; u.frame.value = this.nvFrame % 997; u.persist.value = this.nvFrame > 1 ? (sp.persist || 0.5) : 0;
    this._nvPass(M.comp, out);
    M.copy.uniforms.map.value = out.texture;
    this._nvPass(M.copy, null);
    this.nvQuad!.material = M.comp;
    this.nvFrame++;
  },
  // night vision's part of the start of a frame (js/render.ts render): whether the frame goes through the tubes (R.nv down, in a level,
  // into a window big enough), the IR illuminator's cone, its targets; the goggles' state, or null
  begin(dbs: THREE.Vector2) {
    // night vision down (or on its way): the frame goes into a texture for its pass (nvMaterial), the goggles' IR illuminator on
    // in it if it's switched on (js/lightgrid.ts: from before the scope's picture is drawn, which is seen through them too)
    const nv = R.nv && R.nv.k > 0.01 && ReplayEnv.Game && ReplayEnv.Game.phase === 'level' && dbs.x >= 16 && dbs.y >= 16 ? R.nv : null, // (not into a window that isn't shown: nothing to draw into)
      LU = LightGrid.U;
    if (nv) {
      const cp = R.camera.position, fw = R._eyeD.set(0, 0, -1).applyQuaternion(R.camera.quaternion);
      LU.lgNv.value.set(cp.x, cp.y, cp.z, nv.ir ? nv.spec.ir * THREE.MathUtils.smoothstep(nv.k, 0.75, 1) : 0); LU.lgNvD.value.set(fw.x, fw.y, fw.z, Math.cos(0.5));
      const sz = R.renderer.getDrawingBufferSize(R._fsz || (R._fsz = new THREE.Vector2()));
      this._nvTargets(sz.x, sz.y);
      this.nvRT!.texture.generateMipmaps = false; // (made once, after the last of the frame's drawn into it)
    } else { this.nvFrame = 0; this.nvHeatAt = -1; }
    return nv;
  },
  // Under ?gfx=bevy (js/render.ts drawBevy): the goggles' numbers for wasm/bevyrender/src/nv.rs (its Nv, in order, after an on),
  // and the IR illuminator as a spotlight (where, which way, how bright: three's lgNv term as a light), or null with them up; with a
  // thermal channel, what's warm (_heatPass's: each body's meshes on the heat layer, in tenths of warmth) and the hot spots (x, y, z, radius)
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
  // what's warm, for the module (?gfx=bevy: night vision's thermal channel, a thermal sight): each body's meshes on the heat layer, in
  // tenths of warmth (_heatPass's), and the hot spots (x, y, z, radius)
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
  // and its end, after the gun in your hands is drawn: the tubes' picture onto the screen
  end() { LightGrid.U.lgNv.value.w = 0; this._nvComposite(); },
};

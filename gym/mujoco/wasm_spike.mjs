// The MuJoCo body spike, on the WebAssembly build the browser runs (@mujoco/mujoco, here in Node): the same body
// (js/mjbody.js) standing, lifted and pushed, and what a step costs. Several bodies in one model, as a level with
// several suspects in range would have.
//   node gym/mujoco/wasm_spike.mjs
import loadMujoco from '@mujoco/mujoco';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { MjBody } = require('../../dist/js/mjbody.js');

const mj = await loadMujoco();
function run(o = {}) {
  const model = mj.MjModel.from_xml_string(MjBody.xml());
  const data = new mj.MjData(model);
  if (o.lift) data.qpos[2] += o.lift;
  mj.mj_forward(model, data);
  const chest = 3; // (body ids: world 0, pelvis 1, abdomen 2, chest 3, head 4)
  const steps = Math.round((o.secs || 6) / model.opt.timestep);
  const t0 = performance.now();
  let low = 9;
  for (let i = 0; i < steps; i++) {
    const xf = data.xfrc_applied;
    xf.fill(0);
    if (o.push && data.time >= 1 && data.time < 1.1) xf[chest * 6 + 1] = o.push;
    mj.mj_step(model, data);
    low = Math.min(low, data.xpos[4 * 3 + 2] + 0.19);
  }
  const us = (performance.now() - t0) / steps * 1000;
  const r = { pelvis: data.xpos[1 * 3 + 2], head: data.xpos[4 * 3 + 2] + 0.19, low, us };
  data.delete(); model.delete();
  return r;
}
const f = (r) => `pelvis ${r.pelvis.toFixed(2)} m  head ${r.head.toFixed(2)} m (lowest ${r.low.toFixed(2)})  ${r.us.toFixed(0)} us/step`;
console.log('standing          ', f(run()));
console.log('lifted 0.5 m      ', f(run({ lift: 0.5 })));
console.log('pushed 150 N      ', f(run({ push: 150 })));
// the cost in a game frame: 4 ms steps, so 4 or so per 60 fps frame
const r = run({ secs: 10 });
console.log(`per 60 fps frame (${(1 / 60 / 0.004).toFixed(1)} steps): ${(r.us * (1 / 60 / 0.004) / 1000).toFixed(2)} ms per suspect`);

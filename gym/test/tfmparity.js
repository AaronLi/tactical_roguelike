'use strict';
// The Transformer's forward pass in js/bodypolicy.js against bodygym/tfm.py's (test/tfmparity.py writes the weights, the
// observations and what the trainer's network says; this reads them and prints the largest difference)
const fs = require('fs');
const { context } = require('../js/load.js');
const G = context({ seed: 1 }).G;
const { json, obs, want, n, act } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const net = G.BodyPolicy.fromJSON(json), O = obs.length / n;
let worst = 0;
for (let i = 0; i < n; i++) {
  const a = G.BodyPolicy.forward(net, Float32Array.from(obs.slice(i * O, (i + 1) * O)));
  for (let k = 0; k < act; k++) worst = Math.max(worst, Math.abs(a[k] - want[i * act + k]));
}
const t0 = process.hrtime.bigint(), o0 = Float32Array.from(obs.slice(0, O));
for (let i = 0; i < 200; i++) G.BodyPolicy.forward(net, o0);
console.log(`${(Number(process.hrtime.bigint() - t0) / 2e8).toFixed(2)} ms a forward pass`);
console.log(`max difference ${worst.toExponential(2)}`);
process.exit(worst < 2e-4 ? 0 : 1);

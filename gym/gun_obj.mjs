// The game's gun, assembled by the game's own assembler from the baked parts, written as OBJ files for the gym's clips
// (one per colour, the magazine's and the bolt carrier's with its handle apart, in the gun's frame: x right, y up, -z ahead, the origin the receiver's rear on the bore line).
//   node gym/gun_obj.mjs ak gym/mujoco/guns
import fs from 'node:fs'; import path from 'node:path';
import { loadGameWithModels } from '../tools/model_env.mjs';
import { defOf } from '../tools/model_sweep.mjs';
const [id, out] = process.argv.slice(2);
const G = await loadGameWithModels(); await G.Models.preloadPlatform(id); const def = defOf(G, id, { ...G.Gunsmith.PLATFORMS[id].defaults }), asm = G.Models.assemble(def);
if (!asm || asm.approx) throw new Error('not assembled: ' + (asm && asm.approx));
const root = asm.group || asm.scene || asm.object || asm; root.updateMatrixWorld(true);
const by = {};
root.traverse((o) => {
  if (!o.isMesh || !o.visible) return; const g = o.geometry, p = g.attributes.position, e = o.matrixWorld.elements, mt = Array.isArray(o.material) ? o.material[0] : o.material; let q = o, grp = 'gun_'; while (q) { if (q.name === 'part_mag') grp = 'mag_'; if (q.name === 'part_carrier' || q.name === 'part_handle') grp = 'bolt_'; q = q.parent; } const nm = grp + (mt.color ? mt.color.getHexString() : '333333');
  const B = by[nm] = by[nm] || { v: [], f: [], hex: mt.color ? mt.color.getHexString() : '333333' };
  const base = B.v.length;
  for (let i = 0; i < p.count; i++) { const x = p.getX(i), y = p.getY(i), z = p.getZ(i); B.v.push([e[0] * x + e[4] * y + e[8] * z + e[12], e[1] * x + e[5] * y + e[9] * z + e[13], e[2] * x + e[6] * y + e[10] * z + e[14]]); }
  const n = g.index ? g.index.count : p.count, at = (i) => (g.index ? g.index.getX(i) : i) + base + 1;
  for (let i = 0; i < n; i += 3) B.f.push([at(i), at(i + 1), at(i + 2)]);
});
fs.mkdirSync(out, { recursive: true }); const list = [];
for (const [nm, B] of Object.entries(by)) {
  const f = `${id}_${nm.replace(/[^a-z0-9]+/gi, '_')}.obj`; fs.writeFileSync(path.join(out, f), B.v.map((v) => 'v ' + v.map((x) => x.toFixed(5)).join(' ')).join('\n') + '\n' + B.f.map((t) => 'f ' + t.join(' ')).join('\n') + '\n');
  const c = [0, 2, 4].map((k) => +(parseInt(B.hex.slice(k, k + 2), 16) / 255).toFixed(3)); list.push({ file: f, material: nm, rgb: c, tris: B.f.length });
  const lo = [0, 1, 2].map((k) => Math.min(...B.v.map((v) => v[k]))), hi = [0, 1, 2].map((k) => Math.max(...B.v.map((v) => v[k])));
  console.log(f, B.f.length, 'tris', 'x', lo[0].toFixed(3), hi[0].toFixed(3), 'y', lo[1].toFixed(3), hi[1].toFixed(3), 'ahead', (-hi[2]).toFixed(3), (-lo[2]).toFixed(3), 'rgb', c.join(' '));
}
fs.writeFileSync(path.join(out, id + '.json'), JSON.stringify(list, null, 1) + '\n');

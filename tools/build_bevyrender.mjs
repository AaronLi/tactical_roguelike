// Builds the Bevy renderer's module (wasm/bevyrender, docs/bevy-render.md) into assets/wasm/bevyrender/: cargo for
// wasm32-unknown-unknown, then wasm-bindgen (--target web; the CLI's version must be the crate's, 0.2.130:
// `cargo install wasm-bindgen-cli --version 0.2.130`). The game's renderer: not a step of `npm run build` (it needs Rust), so run it after a change to wasm/bevyrender.
//   node tools/build_bevyrender.mjs [--web]   (--web: the small, slow-to-build profile: lto, opt-level s)
import { spawnSync } from 'node:child_process'; import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), crate = path.join(ROOT, 'wasm/bevyrender');
const prof = process.argv.includes('--web') ? 'web' : 'release', out = path.join(ROOT, 'assets/wasm/bevyrender');
const run = (cmd, args, cwd) => { const r = spawnSync(cmd, args, { cwd, stdio: 'inherit' }); if (r.status !== 0) { console.error(`build_bevyrender: ${cmd} failed`); process.exit(r.status || 1); } };
const t0 = Date.now();
run('cargo', ['build', '--profile', prof, '--target', 'wasm32-unknown-unknown'], crate);
fs.rmSync(out, { recursive: true, force: true }); fs.mkdirSync(out, { recursive: true });
run('wasm-bindgen', ['--target', 'web', '--no-typescript', '--out-dir', out, path.join(crate, `target/wasm32-unknown-unknown/${prof}/bevyrender.wasm`)], ROOT);
for (const f of fs.readdirSync(out)) console.log(`assets/wasm/bevyrender/${f} ${(fs.statSync(path.join(out, f)).size / 1e6).toFixed(1)} MB`);
console.log(`(${((Date.now() - t0) / 1000).toFixed(0)} s)`);

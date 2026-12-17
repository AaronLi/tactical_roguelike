// (tools/bevy_programs.mjs's steps: wait for the warm-up, a while more for what follows it, then the programs into $OUT)
import fs from 'fs';
export default async ({ ev, sleep }) => {
  for (let i = 0; i < 240; i++) { if (await ev(`(async () => !!(await import('/dist/js/render.js')).R.warmStats)()`).catch(() => false)) break; await sleep(500); }
  await sleep(3000);
  fs.writeFileSync(process.env.OUT, await ev('JSON.stringify(window.__progs)'));
};

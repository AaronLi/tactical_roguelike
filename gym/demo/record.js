'use strict';
// The killhouse demo's server: the repository's files (so gym/demo/killhouse.html runs the game's own scripts), and
// a recorder the page sends its frames to, which ffmpeg turns into a video. Frame-exact: the page steps the game
// at a fixed 1/60 s and sends every other frame, however long each takes to draw, so the video plays at true speed.
//   node gym/demo/record.js [port]       then open http://localhost:8090/gym/demo/killhouse.html?record
//   node gym/demo/record.js --render [--port 8091] [--query "seg=1,2&name=x"] [--out gym/progress/run]
//                                        the same, rendered in a headless Edge or Chrome (no background throttling,
//                                        so it runs flat out), exiting once the video's written
//   POST /rec/start?name=x&fps=30   POST /rec/frame (a JPEG)   POST /rec/end  ->  gym/runs/video/x.mp4
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), { spawn } = require('child_process');
const argv = process.argv.slice(2), opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const ROOT = path.resolve(__dirname, '..', '..'), OUT = path.resolve(ROOT, opt('--out', path.join('gym', 'runs', 'video'))); // (--out: where videos go)
const RENDER = argv.includes('--render');
const PORT = parseInt(opt('--port', RENDER ? '8091' : argv.find((a) => /^\d+$/.test(a)) || process.env.PORT || '8090'), 10);
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.wasm': 'application/wasm', '.mjs': 'text/javascript' };
let rec = null, browser = null;

function body(req) { return new Promise((res, rej) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => res(Buffer.concat(c))); req.on('error', rej); }); }
const write = (stream, buf) => new Promise((res) => (stream.write(buf) ? res() : stream.once('drain', res)));

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (req.method === 'POST' && u.pathname === '/rec/start') {
      fs.mkdirSync(OUT, { recursive: true });
      const name = (u.searchParams.get('name') || 'killhouse').replace(/[^\w.-]/g, '_'), fps = u.searchParams.get('fps') || '30';
      const file = path.join(OUT, name + '.mp4');
      if (rec) rec.ff.stdin.end(); // (a recording left running by a page that went away)
      const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', fps, '-c:v', 'mjpeg', '-i', '-', '-c:v', 'libx264', '-preset', 'medium', '-crf', '19', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file], { stdio: ['pipe', 'inherit', 'inherit'] });
      rec = { ff, file, n: 0, done: new Promise((r) => ff.on('close', r)) };
      console.log(`[rec] recording ${file}`);
      return res.end('ok');
    }
    if (req.method === 'POST' && u.pathname === '/rec/frame') {
      const b = await body(req);
      if (!rec) { res.statusCode = 409; return res.end('not recording'); }
      await write(rec.ff.stdin, b); rec.n++;
      if (rec.n % 150 === 0) console.log(`[rec] ${rec.n} frames (${(rec.n / 30).toFixed(0)} s)`);
      return res.end('ok');
    }
    if (req.method === 'POST' && u.pathname === '/rec/end') {
      if (!rec) return res.end('not recording');
      const r = rec; rec = null;
      r.ff.stdin.end(); const code = await r.done;
      console.log(`[rec] done: ${r.n} frames -> ${r.file} (ffmpeg ${code})`);
      res.end(JSON.stringify({ file: r.file, frames: r.n, code }));
      if (RENDER) setTimeout(() => { if (browser) browser.kill(); process.exit(code ? 1 : 0); }, 300);
      return;
    }
    if (req.method === 'POST' && u.pathname === '/rec/log') {
      const msg = (await body(req)).toString().slice(0, 2000);
      console.log('[page]', msg);
      res.end('ok');
      // rendering headless, a page that's failed won't finish: say so and stop, rather than wait forever
      if (RENDER && /^error /.test(msg)) { console.error('[rec] the page failed; stopping'); if (rec) rec.ff.stdin.end(); if (browser) browser.kill(); process.exit(1); }
      return;
    }
    // the repository's files
    let p = decodeURIComponent(u.pathname);
    if (p === '/') p = '/gym/demo/killhouse.html';
    const f = path.normalize(path.join(ROOT, p));
    if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.statusCode = 404; return res.end('not found'); }
    res.setHeader('Content-Type', TYPES[path.extname(f)] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    fs.createReadStream(f).pipe(res);
  } catch (e) { res.statusCode = 500; res.end(String(e)); }
}).listen(PORT, () => {
  const url = `http://localhost:${PORT}/gym/demo/killhouse.html`;
  console.log(`killhouse demo: ${url}`);
  if (!RENDER) return;
  // a headless Chromium (Edge on Windows, or Chrome), with timers and drawing kept at full speed in the background
  const exe = [process.env.BROWSER, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/microsoft-edge']
    .filter(Boolean).find((c) => fs.existsSync(c));
  if (!exe) { console.error('no Edge or Chrome found (set BROWSER to one)'); process.exit(1); }
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'killhouse-')), q = opt('--query', '');
  browser = spawn(exe, ['--headless=new', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    '--enable-gpu', '--ignore-gpu-blocklist', '--mute-audio', '--no-first-run', '--window-size=1280,800', `--user-data-dir=${prof}`, `${url}?record${q ? '&' + q : ''}`], { stdio: 'ignore' });
  browser.on('exit', (c) => { if (rec || c) console.log(`[rec] browser exited (${c})`); });
  console.log(`[rec] rendering in ${path.basename(exe)}, headless`);
});

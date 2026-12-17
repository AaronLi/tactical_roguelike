// The renderer's shader programs, compiled in the background from the page's start, before the renderer asks for them.
//
// Bevy (wgpu's WebGL2 backend) links each program the moment a pipeline's made and asks for the result straight away; the browser
// (ANGLE, on Windows Direct3D's compiler) then stops the page until it's compiled: seconds for the largest lit ones. Compiled here
// first, with KHR_parallel_shader_compile (the browser's compiler threads, nothing waited on), the same program's link later is the
// browser's cache: tens of milliseconds, whichever context asks. The list (assets/shaders/bevy_programs.json.gz: each program's two
// sources and the attribute locations bound before its link) is recorded by tools/bevy_programs.mjs; a program it misses is compiled
// when it's asked for, as without it. The warm-up (js/render.ts warmStep) waits for these before it draws.
// ?noprecompile: none of this, to compare.

const URL_ = 'assets/shaders/bevy_programs.json.gz';
type Rec = [number, number, [number, string][]];

export const Precompile = {
  total: 0,
  done: 0,
  failed: '' as string,
  finished: false,
  t0: performance.now(),
  ms: 0,
  _gl: null as WebGL2RenderingContext | null,
  _pending: [] as WebGLProgram[],
  _kept: [] as WebGLProgram[], // (the compiled ones, kept while the page is: the cache may be the browser's memory of them)

  // whether the warm-up should still wait: programs still compiling (never longer than `cap` ms from the page's start)
  waiting(cap = 90000) {
    if (this.finished) return false;
    this.poll();
    if (!this.finished && performance.now() - this.t0 > cap) { this.failed = 'timed out'; this._finish(); }
    return !this.finished;
  },

  // (how many have finished: KHR_parallel_shader_compile's COMPLETION_STATUS, which never waits)
  poll() {
    const gl = this._gl;
    if (!gl || this.finished) return;
    const ext = gl.getExtension('KHR_parallel_shader_compile') as any;
    // (a finished one's result read, which costs nothing then: the browser keeps a program in its cache only once its link is resolved)
    this._pending = this._pending.filter((p) => { if (!gl.getProgramParameter(p, ext.COMPLETION_STATUS_KHR)) return true; gl.getProgramParameter(p, gl.LINK_STATUS); this._kept.push(p); return false; });
    this.done = this.total - this._pending.length;
    if (this.total && !this._pending.length) this._finish();
  },

  _finish() {
    this.finished = true;
    this.ms = Math.round(performance.now() - this.t0);
    const gl = this._gl;
    // (any still compiling when it timed out: let go)
    if (gl) { for (const p of this._pending) gl.deleteProgram(p); this._pending = []; }
  },

  _list: null as Promise<{ sources: string[]; programs: Rec[] }> | null,

  // the list fetched from the page's start (main.ts imports this first)
  fetchList() {
    if (/[?&]noprecompile\b/.test(location.search)) { this.failed = 'off (?noprecompile)'; this._finish(); return; }
    this._list = (async () => {
      const res = await fetch(URL_);
      if (!res.ok || !res.body) throw new Error('no program list (' + res.status + ')');
      return JSON.parse(await new Response(res.body.pipeThrough(new DecompressionStream('gzip'))).text());
    })();
    this._list.catch(() => { /* (start's) */ });
  },

  // compiled on the renderer's own context (js/bevyview.ts, once it's made one): the browser's cache of a compiled program is matched
  // on the context's attributes and extensions as well as the sources, so a context of our own made a copy Bevy's links didn't find.
  // Making and linking programs changes nothing wgpu has bound (no useProgram).
  async start(gl: WebGL2RenderingContext | null) {
    if (this.finished || this._gl || !this._list) return;
    try {
      // (without the extension every link here would stop the page as Bevy's do: better not to)
      if (!gl || !gl.getExtension('KHR_parallel_shader_compile')) throw new Error('no KHR_parallel_shader_compile');
      this.t0 = performance.now();
      const { sources, programs } = await this._list;
      this._gl = gl;
      this.total = programs.length;
      // (each source compiled once, shared by the programs that use it)
      const shaders = new Map<number, WebGLShader>();
      const shader = (i: number, type: number) => {
        let s = shaders.get(i);
        if (!s) { s = gl.createShader(type)!; gl.shaderSource(s, sources[i]); gl.compileShader(s); shaders.set(i, s); }
        return s;
      };
      for (const [vs, fs, attrs] of programs) {
        const p = gl.createProgram()!;
        gl.attachShader(p, shader(vs, gl.VERTEX_SHADER));
        gl.attachShader(p, shader(fs, gl.FRAGMENT_SHADER));
        for (const [loc, name] of attrs) gl.bindAttribLocation(p, loc, name);
        gl.linkProgram(p);
        this._pending.push(p);
      }
      for (const s of shaders.values()) gl.deleteShader(s); // (attached: kept until their programs go)
      this.poll();
    } catch (e: any) {
      this.failed = String((e && e.message) || e);
      this._finish();
    }
  },
};

Precompile.fetchList();

// (run in the page before its own scripts, by tools/bevy_programs.mjs: every program linked, its two sources and the attribute locations
// bound before the link, into window.__progs)
(() => {
  const P = WebGL2RenderingContext.prototype, src = new WeakMap(), attrs = new WeakMap(), seen = new Set();
  window.__progs = [];
  const shaderSource = P.shaderSource, bindAttribLocation = P.bindAttribLocation, linkProgram = P.linkProgram;
  P.shaderSource = function (s, text) { src.set(s, text); return shaderSource.call(this, s, text); };
  P.bindAttribLocation = function (p, i, name) { (attrs.get(p) || attrs.set(p, []).get(p)).push([i, name]); return bindAttribLocation.call(this, p, i, name); };
  P.linkProgram = function (p) {
    const sh = this.getAttachedShaders(p) || [];
    const vs = sh.find((s) => this.getShaderParameter(s, this.SHADER_TYPE) === this.VERTEX_SHADER), fs = sh.find((s) => s !== vs);
    const rec = [src.get(vs) || '', src.get(fs) || '', attrs.get(p) || []], key = JSON.stringify(rec);
    if (!seen.has(key)) { seen.add(key); window.__progs.push(rec); }
    return linkProgram.call(this, p);
  };
})();

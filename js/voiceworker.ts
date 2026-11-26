'use strict';
// The NPCs' voices said off the main thread (js/barkplay.ts starts this, a module worker): a line's phonemes in a voice
// (js/voice.ts render: about 200 ms a second of speech, too long to take from a frame), and over the walkie-talkie if it's sent by
// radio. What goes back is the samples, handed over (not copied).
import { Voice } from './voice.js';
self.onmessage = (e: MessageEvent) => {
  const m = e.data; if (!m || m.t !== 'say') return;
  try {
    const r = Voice.render(m.ph, m.vox || {}), x = m.radio ? Voice.radio(r.samples, r.sr, { seed: m.seed || 11 }) : r.samples;
    (self as any).postMessage({ t: 'said', id: m.id, x, sr: r.sr }, [x.buffer]);
  } catch (err: any) { (self as any).postMessage({ t: 'said', id: m.id, err: String((err && err.stack) || err).slice(0, 500) }); }
};

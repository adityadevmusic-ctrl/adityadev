/* Standard MIDI File writer + WAV encoder. */
(function (root) {
  function vlq(n) {
    const out = [n & 0x7f];
    while ((n >>= 7)) out.unshift((n & 0x7f) | 0x80);
    return out;
  }
  const u32 = n => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const str = s => [...s].map(c => c.charCodeAt(0));

  // notes: [{start, dur, midi, vel}] in seconds. Expressive pitch → pitch-bend events (±2 semitones).
  function midiFile(notes, { bpm = 100, program = 0, name = 'Melody', bends = false } = {}) {
    const PPQ = 480, tick = s => Math.round(s * bpm / 60 * PPQ);
    const ev = [];
    for (const n of notes) {
      const a = tick(n.start), b = Math.max(a + 1, tick(n.start + n.dur));
      ev.push([a, 2, [0x90, n.midi, Math.max(1, Math.min(127, n.vel | 0))]]);
      ev.push([b, 0, [0x80, n.midi, 0]]);
      if (bends && n.curve && n.curve.length) {
        let last = null;
        for (const [t, c] of n.curve) {
          const v = Math.max(0, Math.min(16383, Math.round(8192 + c / 200 * 8191)));
          if (last !== null && Math.abs(v - last) < 80) continue;
          last = v;
          ev.push([Math.min(b - 1, a + tick(t)), 1, [0xe0, v & 127, v >> 7]]);
        }
        ev.push([b, 1, [0xe0, 0, 64]]);
      }
    }
    ev.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    const usPerQ = Math.round(60e6 / bpm);
    let trk = [0, 0xff, 0x03, ...vlq(name.length), ...str(name),
      0, 0xff, 0x51, 3, (usPerQ >> 16) & 255, (usPerQ >> 8) & 255, usPerQ & 255,
      0, 0xff, 0x58, 4, 4, 2, 24, 8,
      0, 0xc0, program & 127,
      0, 0xb0, 101, 0, 0, 0xb0, 100, 0, 0, 0xb0, 6, 2]; // pitch-bend range = 2 semitones
    let now = 0;
    for (const [t, , bytes] of ev) { trk.push(...vlq(t - now), ...bytes); now = t; }
    trk.push(0, 0xff, 0x2f, 0);
    const bytes = [...str('MThd'), ...u32(6), 0, 0, 0, 1, PPQ >> 8, PPQ & 255, ...str('MTrk'), ...u32(trk.length), ...trk];
    return new Blob([new Uint8Array(bytes)], { type: 'audio/midi' });
  }

  function wav(buffer) {
    const ch = buffer.numberOfChannels, sr = buffer.sampleRate, n = buffer.length;
    const out = new DataView(new ArrayBuffer(44 + n * ch * 2));
    const w = (o, s) => [...s].forEach((c, i) => out.setUint8(o + i, c.charCodeAt(0)));
    w(0, 'RIFF'); out.setUint32(4, 36 + n * ch * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
    out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, ch, true);
    out.setUint32(24, sr, true); out.setUint32(28, sr * ch * 2, true); out.setUint16(32, ch * 2, true);
    out.setUint16(34, 16, true); w(36, 'data'); out.setUint32(40, n * ch * 2, true);
    const data = [...Array(ch)].map((_, c) => buffer.getChannelData(c));
    let o = 44;
    for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) {
      const s = Math.max(-1, Math.min(1, data[c][i]));
      out.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true); o += 2;
    }
    return new Blob([out], { type: 'audio/wav' });
  }

  function download(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }

  root.Exporter = { midiFile, wav, download };
})(window);

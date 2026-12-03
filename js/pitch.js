/* Pitch engine: YIN pitch tracking + note segmentation.
   Works in the browser (window.Pitch) and in Node (module.exports) for tests. */
(function (root) {
  const SR = 16000;      // analysis rate: plenty for voice, keeps YIN fast
  const FRAME = 1024;    // 64 ms window (down to ~60 Hz)
  const HOP = 160;       // 10 ms hop

  // Box-filter + decimate to the analysis rate.
  function resample(x, from, to = SR) {
    if (from === to) return Float32Array.from(x);
    const r = from / to, n = Math.floor(x.length / r), y = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const a = Math.floor(i * r), b = Math.max(a + 1, Math.floor((i + 1) * r));
      let s = 0;
      for (let j = a; j < b && j < x.length; j++) s += x[j];
      y[i] = s / (b - a);
    }
    return y;
  }

  // YIN (de Cheveigné & Kawahara) with parabolic interpolation.
  function yin(buf, sr, thresh = 0.15, minF = 60, maxF = 1400) {
    const W = buf.length >> 1;
    const maxTau = Math.min(W - 1, Math.floor(sr / minF));
    const minTau = Math.max(2, Math.floor(sr / maxF));
    const d = new Float32Array(maxTau + 2);
    for (let tau = 1; tau <= maxTau + 1; tau++) {
      let s = 0;
      for (let i = 0; i < W; i++) { const v = buf[i] - buf[i + tau]; s += v * v; }
      d[tau] = s;
    }
    d[0] = 1;
    let run = 0;
    for (let tau = 1; tau <= maxTau + 1; tau++) { run += d[tau]; d[tau] = run ? d[tau] * tau / run : 1; }
    let tau = -1;
    for (let t = minTau; t <= maxTau; t++) {
      if (d[t] < thresh) { while (t + 1 <= maxTau && d[t + 1] < d[t]) t++; tau = t; break; }
    }
    if (tau < 0) return { f0: 0, conf: 0 };
    let bt = tau;
    const a = d[tau - 1], b = d[tau], c = d[tau + 1], den = a + c - 2 * b;
    if (den > 0) bt = tau + (a - c) / (2 * den);
    return { f0: sr / bt, conf: 1 - b };
  }

  const hzToMidi = f => 69 + 12 * Math.log2(f / 440);
  const midiToHz = m => 440 * Math.pow(2, (m - 69) / 12);

  // Frame-by-frame pitch track: [{t, m (float midi or 0), rms}]
  function track(samples, sampleRate, onProgress) {
    const x = resample(samples, sampleRate);
    const frames = [];
    let peak = 0;
    for (let p = 0; p + FRAME <= x.length; p += HOP) {
      const fr = x.subarray(p, p + FRAME);
      let e = 0;
      for (let i = 0; i < FRAME; i++) e += fr[i] * fr[i];
      const rms = Math.sqrt(e / FRAME);
      if (rms > peak) peak = rms;
      frames.push({ t: (p + FRAME / 2) / SR, rms, fr: p });
    }
    const gate = Math.max(0.004, peak * 0.06);
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      if (f.rms < gate) { f.m = 0; } else {
        const r = yin(x.subarray(f.fr, f.fr + FRAME), SR);
        f.m = r.f0 && r.conf > 0.5 ? hzToMidi(r.f0) : 0;
      }
      delete f.fr;
      if (onProgress && i % 400 === 0) onProgress(i / frames.length);
    }
    // Median-smooth voiced frames (kills octave blips), then drop 1-frame islands.
    const m = frames.map(f => f.m);
    for (let i = 0; i < frames.length; i++) {
      if (!m[i]) continue;
      const w = [];
      for (let k = -2; k <= 2; k++) if (m[i + k]) w.push(m[i + k]);
      w.sort((p, q) => p - q);
      frames[i].m = w[w.length >> 1];
    }
    for (let i = 1; i < frames.length - 1; i++)
      if (frames[i].m && !frames[i - 1].m && !frames[i + 1].m) frames[i].m = 0;
    return { frames, peak, hop: HOP / SR };
  }

  // Scale helpers. key: 0..11 (C..B), scale name.
  const SCALES = {
    chromatic: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    major: [0, 2, 4, 5, 7, 9, 11],
    minor: [0, 2, 3, 5, 7, 8, 10],
    'harmonic minor': [0, 2, 3, 5, 7, 8, 11],
    'major pentatonic': [0, 2, 4, 7, 9],
    'minor pentatonic': [0, 3, 5, 7, 10],
    blues: [0, 3, 5, 6, 7, 10],
    dorian: [0, 2, 3, 5, 7, 9, 10],
    'bhairav (raag)': [0, 1, 4, 5, 7, 8, 11],
    'yaman (raag)': [0, 2, 4, 6, 7, 9, 11]
  };
  function snapper(key = 0, scale = 'chromatic') {
    const deg = SCALES[scale] || SCALES.chromatic;
    return m => {
      let best = Math.round(m), bd = 99;
      for (let n = Math.floor(m) - 2; n <= Math.ceil(m) + 2; n++) {
        if (!deg.includes(((n - key) % 12 + 12) % 12)) continue;
        const dd = Math.abs(n - m);
        if (dd < bd) { bd = dd; best = n; }
      }
      return best;
    };
  }

  // Turn a pitch track into notes: {start, dur, midi, vel, curve:[[t,cents]...]}
  function segment(trk, opts = {}) {
    const { frames, peak, hop } = trk;
    const snap = opts.snap || (m => Math.round(m));
    const minDur = opts.minDur ?? 0.07, gapTol = opts.gapTol ?? 0.04, settle = opts.settle ?? 4;
    const notes = [];
    let cur = null, pend = null, pendStart = -1, pendCount = 0;
    const open = (n, i) => ({ midi: n, i0: i, i1: i });
    const close = () => {
      if (!cur) return;
      const fs = frames.slice(cur.i0, cur.i1 + 1).filter(f => f.m);
      const start = frames[cur.i0].t - hop / 2, dur = frames[cur.i1].t + hop / 2 - start;
      if (dur >= minDur && fs.length) {
        const avg = fs.reduce((s, f) => s + f.rms, 0) / fs.length;
        // Note value = snapped median of its own frames (robust to scoops).
        const med = fs.map(f => f.m).sort((a, b) => a - b)[fs.length >> 1];
        const midi = snap(med);
        const curve = [];
        for (let k = 0; k < fs.length; k += 2) curve.push([+(fs[k].t - start).toFixed(3), Math.round((fs[k].m - midi) * 100)]);
        notes.push({ start: +start.toFixed(3), dur: +dur.toFixed(3), midi,
          vel: Math.round(Math.min(127, 45 + 82 * Math.sqrt(avg / (peak || 1)))), curve });
      }
      cur = null; pend = null; pendCount = 0;
    };
    let lastVoiced = -1;
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      if (!f.m) {
        if (cur && (f.t - frames[lastVoiced].t) > gapTol) close();
        continue;
      }
      const n = Math.round(f.m);
      if (!cur) { cur = open(n, i); lastVoiced = i; continue; }
      // Re-articulation on the same pitch: a sharp energy rise after a dip.
      let lo = Infinity;
      for (let k = Math.max(cur.i0, i - 6); k < i; k++) lo = Math.min(lo, frames[k].rms);
      if (i - cur.i0 > 10 && f.rms > lo * 2.5 && lo < peak * 0.25) { close(); cur = open(n, i); lastVoiced = i; continue; }
      if (n === cur.midi) { pend = null; pendCount = 0; }
      else if (n === pend) pendCount++;
      else { pend = n; pendStart = i; pendCount = 1; }
      cur.i1 = i; lastVoiced = i;
      if (pendCount >= settle) {
        cur.i1 = pendStart - 1;
        const nn = pend; close(); cur = open(nn, pendStart); cur.i1 = i;
      }
    }
    close();
    return notes;
  }

  const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const noteName = m => NAMES[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);

  const api = { SR, FRAME, HOP, resample, yin, track, segment, snapper, SCALES, NAMES, noteName, hzToMidi, midiToHz };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Pitch = api;
})(typeof window !== 'undefined' ? window : globalThis);

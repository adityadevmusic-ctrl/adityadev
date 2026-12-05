/* AI tone transfer (voice → violin, flute, trumpet, tenor sax), like ACE Studio's instrument conversion.
   Runs Google Magenta's DDSP models directly with TensorFlow.js (WebGL). Pitch and loudness curves come
   from this app's own pitch tracker. The model re-synthesises the whole performance, so slides, swells,
   vibrato and breaths carry over. Feature normalisation follows Magenta's Tone Transfer exactly.
   Magenta's own post-processing (which mislabels sample rates and adds a fixed reverb) is skipped:
   the raw 16 kHz model output is used and the app's own mixer adds the room sound. */
(function (root) {
  const CKPT = id => `https://storage.googleapis.com/magentadata/js/checkpoints/ddsp/${id}`;
  const MODELS = [
    { id: 'violin', label: 'Violin', note: 'Bowed, singing tone', c: '#d9843b' },
    { id: 'flute', label: 'Flute', note: 'Airy and pure', c: '#4fe0c6' },
    { id: 'trumpet', label: 'Trumpet', note: 'Bright brass', c: '#ffd166' },
    { id: 'tenor_saxophone', label: 'Tenor sax', note: 'Warm and breathy', c: '#ff9ac1' },
    { id: 'sarangi', label: 'Sarangi', note: 'Our own recordings · works offline', c: '#e0a04f' }
  ];
  const SR = 16000, HOP = 64, FPS = SR / HOP, WIN = 1024;   // 250 frames per second
  const CHUNK = 1250, XFADE = SR;                            // 5 s per model pass, 1 s crossfade
  const LOWEST_LD = -120, LD_CONF_REDUCTION = -25, CONF_SMOOTH = 100, CONF_THRESHOLD = 0.7;

  let libs = null;
  const models = {};
  const label = id => (MODELS.find(m => m.id === id) || { label: id }).label;
  const hz = m => 440 * Math.pow(2, (m - 69) / 12);
  const midi = f => (f > 0 ? 69 + 12 * Math.log2(f / 440) : 0);

  function script(src) {
    return new Promise((ok, bad) => {
      const s = document.createElement('script');
      s.src = src; s.onload = ok; s.onerror = () => bad(new Error('Could not load ' + src));
      document.head.appendChild(s);
    });
  }
  function ready(onStatus) {
    if (!libs) {
      libs = (async () => {
        onStatus && onStatus('Loading the AI engine…');
        if (!root.tf) await script('vendor/tf.min.js');
        const tf = root.tf;
        // Custom op used by the DDSP graphs (same definition as Magenta's).
        tf.registerOp('Roll', node => {
          const parts = tf.split(node.inputs[0], 2, 2);
          const out = tf.concat([parts[1], parts[0]], 2);
          parts.forEach(t => t.dispose());
          return out;
        });
        let ok = false;
        try { ok = await tf.setBackend('webgl'); } catch (e) {}
        if (ok) {
          tf.env().set('WEBGL_PACK', false);
          tf.env().set('WEBGL_CONV_IM2COL', false);
        } else await tf.setBackend('cpu');
        await tf.ready();
        return tf.getBackend();
      })();
      libs.catch(() => { libs = null; });
    }
    return libs;
  }
  function model(id, onStatus) {
    if (!models[id]) {
      models[id] = (async () => {
        onStatus && onStatus(`Downloading the ${label(id)} model…`);
        const [graph, settings] = await Promise.all([
          root.tf.loadGraphModel(`${CKPT(id)}/model.json`),
          fetch(`${CKPT(id)}/settings.json`).then(r => r.json())
        ]);
        return { graph, settings };
      })();
      models[id].catch(() => { delete models[id]; });
    }
    return models[id];
  }

  /* ---------- features: f0 (Hz), loudness (dB) and confidence, all at 250 frames/s ---------- */
  function loudness(x16) {
    const N = x16.length, L = Math.ceil(N / HOP), cs = new Float64Array(N + 1), out = new Float32Array(L);
    for (let i = 0; i < N; i++) cs[i + 1] = cs[i] + x16[i] * x16[i];
    for (let i = 0; i < L; i++) {
      const c = i * HOP, a = Math.max(0, c - WIN / 2), b = Math.min(N, c + WIN / 2);
      out[i] = Math.max(LOWEST_LD, 20 * Math.log10(Math.max(1e-20, Math.sqrt((cs[b] - cs[a]) / WIN))) - 20.7);
    }
    return out;
  }
  function fromAudio(x, sr) {
    const P = root.Pitch;
    const x16 = P.resample(x, sr, SR), ld = loudness(x16), L = ld.length;
    const trk = P.track(x, sr), fr = trk.frames, hop = trk.hop;
    const f0 = new Float32Array(L), conf = new Float32Array(L);
    let last = 0;
    for (const f of fr) if (f.m) { last = f.m; break; }
    if (!last) last = 60;
    for (let k = 0; k < L; k++) {
      // Interpolate the 100 Hz pitch track onto the 250 Hz model frames.
      const pos = (k / FPS - (P.FRAME / 2) / SR) / hop, i = Math.floor(pos), u = pos - i;
      const a = fr[Math.max(0, Math.min(fr.length - 1, i))], b = fr[Math.max(0, Math.min(fr.length - 1, i + 1))];
      let m = 0;
      if (a && a.m && b && b.m) m = a.m + (b.m - a.m) * u; else if (a && a.m && u < 0.5) m = a.m; else if (b && b.m && u >= 0.5) m = b.m;
      if (m) { last = m; f0[k] = hz(m); conf[k] = 0.95; } else { f0[k] = hz(last); conf[k] = 0.05; }
    }
    return { f0, ld, conf, N: x16.length };
  }
  // From piano-roll notes: legato notes slur, detached notes re-articulate.
  function fromNotes(notes, opts = {}) {
    const list = notes.slice().sort((a, b) => a.start - b.start);
    const end = list.reduce((e, n) => Math.max(e, n.start + n.dur), 0) + 1.2;
    const N = Math.ceil(end * SR), L = Math.ceil(N / HOP);
    const ld = new Float32Array(L).fill(LOWEST_LD), f0 = new Float32Array(L), conf = new Float32Array(L).fill(0.05);
    const ATT = 0.06, REL = 0.12;
    for (const n of list) {
      const peak = -24 - (1 - n.vel / 127) * 14;
      const a = Math.floor(n.start * FPS), b = Math.min(L - 1, Math.ceil((n.start + n.dur + REL) * FPS));
      for (let i = a; i <= b; i++) {
        const t = i / FPS - n.start;
        const v = t < ATT ? -70 + (peak + 70) * (t / ATT) : t < n.dur ? peak - 3 * (t - ATT) / Math.max(0.5, n.dur) : peak - 3 - 90 * ((t - n.dur) / REL);
        if (v > ld[i]) ld[i] = v;
      }
    }
    let last = list.length ? list[0].midi : 60, j = 0;
    for (let k = 0; k < L; k++) {
      const t = k / FPS;
      while (j + 1 < list.length && list[j + 1].start <= t) j++;
      const n = list[j];
      if (n && t >= n.start && t < n.start + n.dur + 0.02) {
        let c = 0;
        if (opts.expr && n.curve && n.curve.length) {
          const tt = t - n.start;
          let p = n.curve[0];
          for (const q of n.curve) { if (q[0] > tt) break; p = q; }
          c = p[1];
        }
        last = n.midi + c / 100; conf[k] = 0.95;
      }
      f0[k] = hz(last);
    }
    return { f0, ld, conf, N };
  }

  // Expression shaping, ACE-style, applied before the instrument plays:
  //  vibrato 0..2: pitch wobble around the smoothed melody line (0 none, 1 as sung, 2 exaggerated)
  //  dynamics 0..2: loudness swells around the phrase level (0 flat, 1 as sung, 2 exaggerated)
  //  glide 0..1: 1 keeps slides as sung; lower values pull the melody line onto the key's notes
  function shape(F, { vibrato = 1, dynamics = 1, glide = 1, snap } = {}) {
    const n = F.f0.length, m = Array.from(F.f0, midi);
    const w = Math.round(FPS * 0.09), cs = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) cs[i + 1] = cs[i] + m[i];
    const f0 = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - w), b = Math.min(n, i + w + 1), line = (cs[b] - cs[a]) / (b - a);
      let base = line;
      if (glide < 1 && snap) { const t = snap(line); base = t + (line - t) * glide; }
      f0[i] = hz(base + (m[i] - line) * vibrato);
    }
    let ld = F.ld;
    if (dynamics !== 1) {
      let s = 0, c = 0;
      for (const v of ld) if (v > -80) { s += v; c++; }
      const mean = c ? s / c : -40;
      ld = ld.map(v => (v > -80 ? mean + (v - mean) * dynamics : v));
    }
    return { ...F, f0, ld };
  }

  /* ---------- Magenta Tone Transfer normalisation (ported from @magenta/music ddsp.js) ---------- */
  function normalize(F, s) {
    const L = F.ld.length;
    let mx = -Infinity;
    for (const v of F.ld) mx = Math.max(mx, v);
    const shifted = Array.from(F.ld, v => v + (s.averageMaxLoudness - mx));
    const ldMean = shifted.reduce((a, b) => a + b, 0) / L;
    const clipped = shifted.map(v => Math.min(s.averageMaxLoudness, Math.max(LOWEST_LD, v + (s.meanLoudness - ldMean))));
    const oldMin = Math.min(...clipped);
    const ldFinal = clipped.map(v => ((v - oldMin) / (ldMean - oldMin)) * (s.meanLoudness - LOWEST_LD) + LOWEST_LD);
    // Smooth confidence over 0.4 s; quiet it down where there's no clear pitch.
    const cs = new Float64Array(L + 1);
    for (let i = 0; i < L; i++) cs[i + 1] = cs[i] + F.conf[i];
    const h = CONF_SMOOTH / 2, ld = new Float32Array(L);
    for (let i = 0; i < L; i++) {
      const a = Math.max(0, i - h), b = Math.min(L, i + h);
      const sm = (cs[b] - cs[a]) / (b - a);
      ld[i] = Math.max(LOWEST_LD, ldFinal[i] + (sm <= CONF_THRESHOLD ? LD_CONF_REDUCTION : 0));
    }
    // Octave-shift the melody into the instrument's home range.
    let ps = 0, pc = 0;
    for (let i = 0; i < L; i++) if (F.conf[i] <= CONF_THRESHOLD || ld[i] > s.loudnessThreshold) { ps += midi(F.f0[i]); pc++; }
    const oct = Math.round((s.meanPitch - (pc ? ps / pc : 60)) / 12);
    const top = hz(110), f0 = new Float32Array(L);
    for (let i = 0; i < L; i++) f0[i] = Math.min(top, Math.max(0, F.f0[i] * Math.pow(2, oct)));
    return { f0, ld, oct };
  }

  // octave: 'auto' (instrument's home range) or a shift in octaves from the performed pitch.
  async function render(id, F, { octave = 'auto', style = true, onStatus } = {}) {
    // Our own Sarangi model: full 48 kHz, made on this device (js/sarangi.js). The AI engine only speeds it up.
    if (id === 'sarangi') { await ready(onStatus).catch(() => null); return root.SarangiAI.render(F, { octave, style, onStatus }); }
    const backend = await ready(onStatus);
    const { graph, settings } = await model(id, onStatus);
    const tf = root.tf;
    const s = { ...settings };
    if (octave !== 'auto') {
      let ps = 0;
      for (const f of F.f0) ps += midi(f);
      s.meanPitch = ps / F.f0.length + 12 * octave;
    }
    const norm = normalize(F, s), L = norm.f0.length;
    const step = CHUNK - XFADE / HOP, chunks = [];
    const total = Math.max(1, Math.ceil(Math.max(0, L - XFADE / HOP) / step));
    for (let c = 0, a = 0; a < L || c === 0; c++, a += step) {
      onStatus && onStatus(`The ${label(id)} is playing your part… ${Math.min(100, Math.round((c / total) * 100))}%${backend === 'cpu' ? ' (no WebGL, slow)' : ''}`);
      const f = new Float32Array(CHUNK).fill(-1), l = new Float32Array(CHUNK).fill(LOWEST_LD);
      for (let i = 0; i < CHUNK && a + i < L; i++) { f[i] = norm.f0[a + i]; l[i] = norm.ld[a + i]; }
      const ft = tf.tensor1d(f), lt = tf.tensor1d(l);
      const out = graph.execute({ f0_hz: ft, loudness_db: lt });
      const t = Array.isArray(out) ? out[0] : out;
      chunks.push(await t.data());
      tf.dispose([ft, lt, out]);
      await new Promise(r => setTimeout(r, 0));
      if (a + CHUNK >= L) break;
    }
    // Join chunks with linear crossfades, trim to the input length, apply the model's output gain.
    const outLen = F.N, y = new Float32Array(outLen), stepS = step * HOP, gain = s.postGain || 1;
    chunks.forEach((d, c) => {
      const off = c * stepS;
      for (let i = 0; i < d.length && off + i < outLen; i++) {
        const fadeIn = c > 0 && i < XFADE ? i / XFADE : 1;
        const fadeOut = c < chunks.length - 1 && i >= d.length - XFADE ? (d.length - i) / XFADE : 1;
        y[off + i] += d[i] * Math.min(fadeIn, fadeOut) * gain;
      }
    });
    // Short fades at the edges and a soft limiter.
    for (let i = 0; i < Math.min(160, outLen); i++) { y[i] *= i / 160; y[outLen - 1 - i] *= i / 160; }
    for (let i = 0; i < outLen; i++) y[i] = Math.tanh(y[i] * 1.2) / Math.tanh(1.2);
    return { data: y, sampleRate: SR, backend, oct: norm.oct };
  }

  root.AITone = { MODELS, ready, render, fromAudio, fromNotes, shape, label };
})(window);

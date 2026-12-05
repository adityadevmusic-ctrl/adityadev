/* Sarangi: our own tone model, trained on our own recordings. Runs on this device, no internet or GPU needed.
   A small network turns the pitch and loudness curves (250 frames a second) into the level of 120 harmonics
   and a noise colour for the bow; this file then builds the sound from them at 48 kHz and adds the learned
   body-and-room tail. Files: models/sarangi/manifest.json, weights.bin, reverb.bin (and texture.bin when present). */
(function (root) {
  const BASE = 'models/sarangi/';
  const SR = 48000, HOP = 192, NH = 120, NB = 129, H = 512, E = 16, FIR = 2 * (NB - 1);
  let loaded = null;

  /* ---------- loading ---------- */
  function half(u16) {   // float16 -> float32
    const out = new Float32Array(u16.length);
    for (let i = 0; i < u16.length; i++) {
      const h = u16[i], s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, f = h & 1023;
      out[i] = e === 0 ? s * f * 5.960464477539063e-8 : e === 31 ? (f ? NaN : s * Infinity) : s * (1 + f / 1024) * Math.pow(2, e - 15);
    }
    return out;
  }
  function unpack(manifest, weights, reverb) {
    const all = half(new Uint16Array(weights)), W = {};
    for (const [name, t] of Object.entries(manifest.tensors)) {
      const n = t.shape.reduce((a, b) => a * b, 1);
      W[name] = all.subarray(t.offset / 2, t.offset / 2 + n);
    }
    return { manifest, W, reverb: reverb ? new Float32Array(reverb) : null, texture: null };
  }
  function load(onStatus) {
    if (!loaded) {
      loaded = (async () => {
        onStatus && onStatus('Loading the Sarangi model…');
        const get = (f, type) => fetch(BASE + f).then(r => { if (!r.ok) throw new Error('Could not load ' + f); return r[type](); });
        const [manifest, weights, reverb] = await Promise.all([get('manifest.json', 'json'), get('weights.bin', 'arrayBuffer'), get('reverb.bin', 'arrayBuffer')]);
        const M = unpack(manifest, weights, reverb);
        if (manifest.texture) try { M.texture = new Int16Array(await get('texture.bin', 'arrayBuffer')); } catch (e) {}
        return M;
      })();
      loaded.catch(() => { loaded = null; });
    }
    return loaded;
  }

  /* ---------- the network ---------- */
  // Y[t] = W · X[t] + b for every frame t. W is (nout × nin), row by row.
  const cache = new WeakMap();   // weight array -> engine tensors
  function denseFast(tf, X, T, nin, W, b, nout) {
    let c = cache.get(W);
    if (!c) { c = { w: tf.tensor2d(W, [nout, nin]), b: tf.tensor1d(b) }; cache.set(W, c); }
    const Y = new Float32Array(T * nout), STEP = 500;
    for (let a = 0; a < T; a += STEP) {
      const n = Math.min(STEP, T - a);
      const y = tf.tidy(() => tf.matMul(tf.tensor2d(X.subarray(a * nin, (a + n) * nin), [n, nin]), c.w, false, true).add(c.b));
      Y.set(y.dataSync(), a * nout); y.dispose();
    }
    return Y;
  }
  function dense(X, T, nin, W, b, nout) {
    if (root.tf && root.tf.matMul && nin >= 64 && T >= 16 && !dense.slow) { try { return denseFast(root.tf, X, T, nin, W, b, nout); } catch (e) { dense.slow = true; } }
    const Y = new Float32Array(T * nout);
    for (let t = 0; t < T; t++) {
      const xo = t * nin, yo = t * nout;
      for (let o = 0; o < nout; o++) {
        const wo = o * nin;
        let s0 = 0, s1 = 0, s2 = 0, s3 = 0, i = 0;
        for (; i + 3 < nin; i += 4) {
          s0 += W[wo + i] * X[xo + i]; s1 += W[wo + i + 1] * X[xo + i + 1];
          s2 += W[wo + i + 2] * X[xo + i + 2]; s3 += W[wo + i + 3] * X[xo + i + 3];
        }
        for (; i < nin; i++) s0 += W[wo + i] * X[xo + i];
        Y[yo + o] = s0 + s1 + s2 + s3 + b[o];
      }
    }
    return Y;
  }
  function normAct(Y, T, n, g, b) {   // layer norm, then leaky ReLU
    for (let t = 0; t < T; t++) {
      const o = t * n;
      let m = 0, v = 0;
      for (let i = 0; i < n; i++) m += Y[o + i];
      m /= n;
      for (let i = 0; i < n; i++) { const d = Y[o + i] - m; v += d * d; }
      const sd = 1 / Math.sqrt(v / n + 1e-5);
      for (let i = 0; i < n; i++) { const z = (Y[o + i] - m) * sd * g[i] + b[i]; Y[o + i] = z > 0 ? z : 0.01 * z; }
    }
    return Y;
  }
  function mlp(W, name, X, T, nin) {
    let Y = X, n = nin;
    for (const k of [0, 3, 6]) {
      Y = normAct(dense(Y, T, n, W[`${name}.${k}.weight`], W[`${name}.${k}.bias`], H), T, H, W[`${name}.${k + 1}.weight`], W[`${name}.${k + 1}.bias`]);
      n = H;
    }
    return Y;
  }
  const sig = x => 1 / (1 + Math.exp(-x));
  const expSig = x => 2 * Math.pow(sig(x), Math.LN10) + 1e-7;

  // Pitch (Hz) and loudness (dB, the model's own scale) per frame -> harmonic levels, bow-noise colour, bow jitter.
  async function controls(M, f0, ld, src, tick) {
    const W = M.W, T = f0.length;
    const xf = new Float32Array(T), xl = new Float32Array(T);
    for (let t = 0; t < T; t++) { xf[t] = (69 + 12 * Math.log2(Math.max(20, f0[t]) / 440)) / 127; xl[t] = (ld[t] + 80) / 80; }
    const a = mlp(W, 'mf', xf, T, 1), b = mlp(W, 'ml', xl, T, 1);
    tick && await tick(0.1);
    const emb = W['emb.weight'].subarray(src * E, src * E + E), IN = 2 * H + E, G = 3 * H;
    const xin = new Float32Array(T * IN);
    for (let t = 0; t < T; t++) { xin.set(a.subarray(t * H, t * H + H), t * IN); xin.set(b.subarray(t * H, t * H + H), t * IN + H); xin.set(emb, t * IN + 2 * H); }
    const gi = dense(xin, T, IN, W['gru.weight_ih_l0'], W['gru.bias_ih_l0'], G);
    tick && await tick(0.35);
    // the recurrent part runs frame by frame
    const Whh = W['gru.weight_hh_l0'], bhh = W['gru.bias_hh_l0'], g = new Float32Array(T * H), h = new Float32Array(H), gh = new Float32Array(G);
    for (let t = 0; t < T; t++) {
      for (let o = 0; o < G; o++) {
        const wo = o * H;
        let s0 = 0, s1 = 0, s2 = 0, s3 = 0;
        for (let i = 0; i < H; i += 4) { s0 += Whh[wo + i] * h[i]; s1 += Whh[wo + i + 1] * h[i + 1]; s2 += Whh[wo + i + 2] * h[i + 2]; s3 += Whh[wo + i + 3] * h[i + 3]; }
        gh[o] = s0 + s1 + s2 + s3 + bhh[o];
      }
      const io = t * G;
      for (let i = 0; i < H; i++) {
        const r = sig(gi[io + i] + gh[i]), z = sig(gi[io + H + i] + gh[H + i]), n = Math.tanh(gi[io + 2 * H + i] + r * gh[2 * H + i]);
        h[i] = (1 - z) * n + z * h[i];
      }
      g.set(h, t * H);
      if (tick && t % 250 === 249) await tick(0.35 + 0.3 * t / T);
    }
    const ZIN = 3 * H + E, zin = new Float32Array(T * ZIN);
    for (let t = 0; t < T; t++) { zin.set(g.subarray(t * H, t * H + H), t * ZIN); zin.set(xin.subarray(t * IN, t * IN + IN), t * ZIN + H); }
    const z = mlp(W, 'mo', zin, T, ZIN);
    tick && await tick(0.85);
    const NO = 1 + NH + NB, o = dense(z, T, H, W['out.weight'], W['out.bias'], NO), o2 = dense(z, T, H, W['out2.weight'], W['out2.bias'], 2);
    const ha = new Float32Array(T * NH), nz = new Float32Array(T * NB), jit = new Float32Array(T);
    for (let t = 0; t < T; t++) {
      const amp = expSig(o[t * NO]);
      let sum = 1e-7;
      for (let k = 0; k < NH; k++) { const v = f0[t] * (k + 1) < SR * 0.47 ? expSig(o[t * NO + 1 + k]) : 0; ha[t * NH + k] = v; sum += v; }
      for (let k = 0; k < NH; k++) ha[t * NH + k] *= amp / sum;
      for (let k = 0; k < NB; k++) nz[t * NB + k] = expSig(o[t * NO + 1 + NH + k] - 5);
      jit[t] = sig(o2[t * 2]) * 40;   // cents
    }
    return { ha, nz, jit };
  }

  /* ---------- building the sound ---------- */
  function gauss() { let u = 0; while (!u) u = Math.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * Math.random()); }

  function harmonics(f0, ha, jit, natural) {
    const T = f0.length, N = T * HOP, y = new Float32Array(N), f = new Float32Array(T);
    for (let t = 0; t < T; t++) f[t] = f0[t] * Math.pow(2, natural * jit[t] * gauss() / 1200);   // the bow's slight unsteadiness
    let ph = 0;
    const TWO = 2 * Math.PI;
    for (let i = 0; i < N; i++) {
      // frame values sit at the middle of each hop; in between they are joined by straight lines
      let p = (i + 0.5) / HOP - 0.5;
      if (p < 0) p = 0; else if (p > T - 1) p = T - 1;
      const j = Math.floor(p), u = p - j, j1 = j + 1 < T ? j + 1 : j;
      const fi = f[j] + (f[j1] - f[j]) * u;
      ph += TWO * fi / SR; if (ph > TWO) ph -= TWO;
      const K = Math.min(NH, Math.floor(SR * 0.47 / fi)), a0 = j * NH, a1 = j1 * NH, c2 = 2 * Math.cos(ph);
      let s1 = Math.sin(ph), s0 = 0, out = 0;   // sin(k·ph) by recurrence
      for (let k = 0; k < K; k++) {
        const amp = ha[a0 + k] + (ha[a1 + k] - ha[a0 + k]) * u;
        out += amp * s1;
        const s2 = c2 * s1 - s0; s0 = s1; s1 = s2;
      }
      y[i] = out;
    }
    return y;
  }

  let cosT = null, hann = null;
  function bowNoise(nz, y) {
    const T = nz.length / NB, N = T * HOP;
    if (!cosT) {
      cosT = new Float32Array(FIR); hann = new Float32Array(FIR);
      for (let n = 0; n < FIR; n++) { cosT[n] = Math.cos(2 * Math.PI * n / FIR); hann[n] = 0.5 - 0.5 * Math.cos(2 * Math.PI * n / FIR); }
    }
    const ir = new Float32Array(FIR), fr = new Float32Array(HOP), acc = new Float32Array(N + FIR + HOP);
    for (let t = 0; t < T; t++) {
      const m = nz.subarray(t * NB, t * NB + NB);
      // a zero-phase filter with this frame's noise colour
      for (let n = 0; n < FIR; n++) {
        let s = m[0] + m[NB - 1] * (n & 1 ? -1 : 1);
        for (let k = 1; k < NB - 1; k++) s += 2 * m[k] * cosT[(k * n) % FIR];
        ir[(n + FIR / 2) % FIR] = s / FIR;
      }
      for (let n = 0; n < FIR; n++) ir[n] *= hann[n];
      for (let i = 0; i < HOP; i++) fr[i] = Math.random() * 2 - 1;
      const off = t * HOP;
      for (let i = 0; i < HOP; i++) { const v = fr[i]; for (let n = 0; n < FIR; n++) acc[off + i + n] += v * ir[n]; }
    }
    for (let i = 0; i < N; i++) y[i] += acc[i + FIR / 2];
    return y;
  }

  // The learned body-and-room tail, added to the dry sound.
  async function tail(M, y, src) {
    const Ctx = root.OfflineAudioContext || root.webkitOfflineAudioContext, L = M.manifest.reverbLength;
    if (!Ctx || !M.reverb) return y;
    const ctx = new Ctx(1, y.length, SR), dry = ctx.createBuffer(1, y.length, SR), ir = ctx.createBuffer(1, L, SR);
    dry.copyToChannel(y, 0); ir.copyToChannel(M.reverb.subarray(src * L, src * L + L), 0);
    const s = ctx.createBufferSource(), c = ctx.createConvolver();
    c.normalize = false; c.buffer = ir; s.buffer = dry; s.connect(c); c.connect(ctx.destination); s.connect(ctx.destination); s.start();
    return (await ctx.startRendering()).getChannelData(0);
  }

  // What the harmonics cannot make: the bow's grain and the instrument's own ring, taken from the real held notes
  // (one short loop per recorded note). It follows the nearest note slowly, so a meend never makes it jump.
  function grain(M, f0, y, level) {
    const tx = M.manifest.texture, bank = M.texture;
    if (!tx || !bank || level <= 0) return y;
    const T = f0.length, R = tx.roots, LEN = tx.length, K = SR / tx.sampleRate, sc = 1 / (32767 * tx.scale);
    const m = new Float32Array(T), near = new Int16Array(T), duck = new Float32Array(T), env = new Float32Array(T);
    for (let t = 0; t < T; t++) m[t] = 69 + 12 * Math.log2(f0[t] / 440);
    const W = 40, tmp = [];
    for (let t = 0; t < T; t++) {
      tmp.length = 0;
      for (let i = Math.max(0, t - W); i < Math.min(T, t + W + 1); i += 4) tmp.push(m[i]);
      tmp.sort((a, b) => a - b);
      const med = tmp[tmp.length >> 1];
      let bi = 0;
      for (let i = 1; i < R.length; i++) if (Math.abs(R[i] - med) < Math.abs(R[bi] - med)) bi = i;
      near[t] = bi;
      const slope = Math.abs(m[Math.min(T - 1, t + 5)] - m[Math.max(0, t - 5)]) * 25;   // semitones per second
      duck[t] = slope > 8 ? 0.5 : 1;
      let e = 0;
      for (let i = t * HOP; i < (t + 1) * HOP; i++) e += y[i] * y[i];
      env[t] = Math.sqrt(e / HOP);
    }
    // each note's loop fades in and out over about 150 ms
    const g = new Float32Array(R.length), a = 1 - Math.exp(-1 / (0.15 * 250)), pos = new Float64Array(R.length), amp = Math.pow(10, level / 20);
    let es = 0, ds = 1;
    for (let t = 0; t < T; t++) {
      es += (env[t] - es) * 0.2; ds += (duck[t] - ds) * 0.1;
      const base = es * ds * amp;
      for (let r = 0; r < R.length; r++) {
        g[r] += ((near[t] === r ? 1 : 0) - g[r]) * a;
        if (g[r] < 1e-3) continue;
        const o = r * LEN, gg = g[r] * base * sc;
        let p = pos[r];
        for (let i = t * HOP; i < (t + 1) * HOP; i++) {
          const j = Math.floor(p), u = p - j, s0 = bank[o + j % LEN], s1 = bank[o + (j + 1) % LEN];
          y[i] += (s0 + (s1 - s0) * u) * gg;
          p += 1 / K;
        }
        pos[r] = p % LEN;
      }
    }
    return y;
  }

  /* ---------- from the app's performance curves ---------- */
  const midi = f => 69 + 12 * Math.log2(f / 440);
  /* ---------- playing written notes the way a sarangi player would ---------- */
  // Notes from the piano roll or MIDI are bare steps. A player joins touching notes with a meend, re-bows
  // separate ones, leans into a held note with a slow andolan, and sometimes arrives through a kan (grace note).
  // Returns the same curves the voice reader makes: pitch (Hz) and loudness (the model's own dB) at 250 frames/s.
  function perform(notes, opts = {}) {
    const FPS = 250, list = notes.slice().sort((a, b) => a.start - b.start).map(n => ({ ...n }));
    const end = list.reduce((e, n) => Math.max(e, n.start + n.dur), 0) + 1.2, N = Math.ceil(end * 16000), L = Math.ceil(N / 64);
    const f0 = new Float32Array(L).fill(261.6), ld = new Float32Array(L).fill(-95), conf = new Float32Array(L).fill(0.05);
    if (!list.length) return { f0, ld, conf, N, direct: true };
    const rnd = (i, k) => { const x = Math.sin(i * 127.1 + k * 311.7) * 43758.5453; return x - Math.floor(x); };   // same every time for the same note
    const S = u => (u <= 0 ? 0 : u >= 1 ? 1 : 0.5 - 0.5 * Math.cos(Math.PI * u));
    list.forEach((n, i) => {
      const nx = list[i + 1], pv = list[i - 1];
      n.e = nx ? Math.min(n.start + n.dur, Math.max(n.start + 0.03, nx.start)) : n.start + n.dur;   // one string: a new note ends the old one
      n.in = !!pv && n.start - pv.e < 0.04 && pv.midi !== n.midi;                                    // joined to the note before: meend
      n.g = n.in ? Math.min(0.22, 0.06 + 0.025 * Math.abs(n.midi - pv.midi)) : 0;                    // wider leaps take longer
      n.lvl = -24 - (1 - (n.vel ?? 96) / 127) * 12;
      const own = opts.expr && n.curve && n.curve.length;
      n.kan = !own && !n.in && n.dur > 0.35 && rnd(i, 1) < 0.45 ? (pv && pv.midi !== n.midi && Math.abs(pv.midi - n.midi) <= 3 ? pv.midi - n.midi : -1) : 0;
      n.vib = !own && n.e - n.start > 0.6 ? { on: 0.28 + 0.2 * rnd(i, 2), rate: 4.8 + 0.8 * rnd(i, 3), depth: 0.10 + 0.08 * rnd(i, 4) } : null;
      n.own = own;
    });
    list.forEach((n, i) => { n.out = !!list[i + 1] && list[i + 1].in; });
    const body = (n, i, t) => {   // the note's own pitch at time t (semitones)
      const tt = t - n.start;
      let p = n.midi + 0.03 * Math.sin(2 * Math.PI * 0.7 * t + 6.28 * rnd(i, 5));   // the hand is never perfectly still
      if (n.own) { let c = n.curve[0]; for (const q of n.curve) { if (q[0] > tt) break; c = q; } p += c[1] / 100; }
      if (n.kan) p += n.kan * (1 - S(tt / 0.05));
      if (n.vib && tt > n.vib.on) {
        const grow = Math.min(1, (tt - n.vib.on) / 0.4), fade = n.out ? Math.min(1, Math.max(0, (n.e - t) / 0.15)) : 1;
        p += n.vib.depth * grow * fade * Math.sin(2 * Math.PI * n.vib.rate * (tt - n.vib.on));
      }
      return p;
    };
    let j = 0;
    for (let k = 0; k < L; k++) {
      const t = k / FPS;
      while (j + 1 < list.length && list[j + 1].start <= t) j++;
      const n = list[j], nx = list[j + 1];
      let p = body(n, j, Math.min(t, n.e));
      if (n.in && t < n.start + 0.65 * n.g) { const pv = list[j - 1], from = body(pv, j - 1, pv.e); p = from + (p - from) * S((t - (n.start - 0.35 * n.g)) / n.g); }
      else if (nx && nx.in && t >= nx.start - 0.35 * nx.g) p = p + (nx.midi - p) * S((t - (nx.start - 0.35 * nx.g)) / nx.g);   // already leaning into the next note
      f0[k] = 440 * Math.pow(2, (p - 69) / 12);
      // the bow: a soft start on a fresh stroke, a gentle swell through the note, a release when the phrase ends
      const tt = t - n.start, d = Math.max(0.05, n.e - n.start);
      let v = -95;
      if (t >= n.start && t < n.e) {
        v = n.lvl + 1.5 * Math.sin(Math.PI * Math.min(1, tt / d)) - 1.0 * Math.min(1, tt / Math.max(1.5, d));
        if (!n.in && tt < 0.07) v = -70 + (v + 70) * (tt / 0.07);
        if (n.in) v -= 1.5 * Math.exp(-Math.pow(tt / 0.04, 2));
        if (n.out) v -= 1.5 * Math.exp(-Math.pow((n.e - t) / 0.04, 2));
        conf[k] = 0.95;
      } else if (t >= n.e && !n.out) { const r = (t - n.e) / 0.14; if (r < 1) { v = n.lvl - 2 - 60 * r; conf[k] = 0.95; } }
      ld[k] = v;
    }
    return { f0, ld, conf, N, direct: true };
  }

  // The app's loudness (dB, -120 for silence) -> the model's scale: a comfortable bow level around -29 dB.
  function mapFeatures(F, octave) {
    const L = F.f0.length, v = [];
    for (let i = 0; i < L; i++) if (F.ld[i] > -80 && (!F.conf || F.conf[i] > 0.5)) v.push(i);
    const lds = v.map(i => F.ld[i]).sort((a, b) => a - b), ms = v.map(i => midi(F.f0[i])).sort((a, b) => a - b);
    const med = lds.length ? lds[lds.length >> 1] : -30, mm = ms.length ? ms[ms.length >> 1] : 64;
    let oct = 0;
    if (octave === 'auto' || octave == null) { while (mm + 12 * oct > 77) oct--; while (mm + 12 * oct < 57) oct++; } else oct = octave;
    if (F.direct) {   // written notes, already in the model's own loudness
      const f0 = new Float32Array(L), ld = new Float32Array(L);
      for (let i = 0; i < L; i++) { f0[i] = Math.min(1900, Math.max(60, F.f0[i] * Math.pow(2, oct))); ld[i] = Math.min(-15, Math.max(-95, (F.ld[Math.max(0, i - 1)] + F.ld[i] + F.ld[Math.min(L - 1, i + 1)]) / 3)); }
      return { f0, ld, oct };
    }
    // A sung line is followed exactly as it was sung: the level tracks the voice and unpitched moments are silent.
    const f0 = new Float32Array(L), raw = new Float32Array(L);
    for (let i = 0; i < L; i++) {
      f0[i] = Math.min(1900, Math.max(60, F.f0[i] * Math.pow(2, oct)));
      const sounding = F.ld[i] > -80 && (!F.conf || F.conf[i] > 0.5);
      raw[i] = sounding ? Math.min(-14, Math.max(-58, -29 + (F.ld[i] - med) * 0.9)) : -95;
    }
    const ld = new Float32Array(L);   // soften the edges a little (12 ms)
    for (let i = 0; i < L; i++) ld[i] = (raw[Math.max(0, i - 1)] + raw[i] + raw[Math.min(L - 1, i + 1)]) / 3;
    return { f0, ld, oct };
  }

  /* ---------- a sung line, played the way a sarangi player would play it ---------- */
  // A voice jumps from note to note in a few milliseconds, wobbles widely on long notes and breaks at consonants.
  // A sarangi rests steady on each note, slides between them and keeps the bow moving. This takes the sung
  // notes and plays them that way: every note sits on its own sung pitch, notes of a phrase are joined by a
  // meend (as long as the two notes allow), and long notes lean into a gentle andolan. The level stays the singer's.
  function median(a) { const b = Array.from(a).sort((x, y) => x - y), n = b.length; return n % 2 ? b[n >> 1] : (b[n / 2 - 1] + b[n / 2]) / 2; }
  function replay(X) {
    const L = X.f0.length, FPS = 250, m = new Float64Array(L), snd = new Uint8Array(L), ms = new Float64Array(L);
    for (let i = 0; i < L; i++) { m[i] = 69 + 12 * Math.log2(X.f0[i] / 440); snd[i] = X.ld[i] > -60 ? 1 : 0; }
    for (let i = 0; i < L; i++) { const w = []; for (let k = -4; k <= 4; k++) w.push(m[Math.min(L - 1, Math.max(0, i + k))]); ms[i] = median(w); }
    const segs = [];   // steady stretches while sounding = the sung notes
    for (let i = 0; i < L;) {
      if (!snd[i]) { i++; continue; }
      let j = i;
      const vals = [ms[i]];
      while (j + 1 < L && snd[j + 1] && Math.abs(ms[j + 1] - median(vals)) < 0.6) { j++; vals.push(ms[j]); }
      if (j - i + 1 >= 15) { const a = i + Math.floor(0.2 * (j - i)), b = j - Math.floor(0.2 * (j - i)); segs.push([i, j, median(ms.subarray(a, b + 1))]); }
      i = j + 1;
    }
    if (segs.length < 1) return X;
    const p = Float64Array.from(m), own = new Int32Array(L).fill(-1), bridge = new Uint8Array(L);
    segs.forEach(([i, j, c], k) => { for (let t = i; t <= j; t++) { p[t] = c; own[t] = k; } });
    for (let t = 0, k = 0; t < L; t++) {   // frames between notes take the nearer note
      if (own[t] >= 0) continue;
      while (k + 1 < segs.length && segs[k + 1][0] <= t) k++;
      const a = segs[k], b = segs[k + 1];
      if (t < a[0]) p[t] = a[2]; else if (!b) p[t] = a[2]; else p[t] = t - a[1] <= b[0] - t ? a[2] : b[2];
    }
    const S = u => 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, u)));
    for (let k = 0; k + 1 < segs.length; k++) {
      const a = segs[k], b = segs[k + 1], gap = b[0] - a[1] - 1, iv = b[2] - a[2];
      if (gap > 40 || Math.abs(iv) < 0.5) continue;
      const la = a[1] - a[0] + 1, lb = b[1] - b[0] + 1;
      const W = Math.max(12, Math.floor(Math.min(FPS * (0.12 + 0.025 * Math.abs(iv)), 0.6 * Math.min(la, lb) + gap, FPS * 0.32)));
      const c = Math.floor((a[1] + b[0]) / 2), s0 = c - Math.floor(W / 2);
      for (let t = Math.max(0, s0); t < Math.min(L, s0 + W); t++) p[t] = a[2] + iv * S((t - s0 + 0.5) / W);
      for (let t = a[1] + 1; t < b[0]; t++) bridge[t] = 1;
    }
    for (const [i, j] of segs) {
      const n = j - i + 1;
      if (n < 150) continue;
      for (let q = 0; q < n; q++) {
        const t = q / FPS, g = Math.min(1, Math.max(0, (t - 0.3) / 0.4)) * Math.min(1, Math.max(0, (n / FPS - t) / 0.15));
        p[i + q] += 0.12 * g * Math.sin(2 * Math.PI * 4.6 * (t - 0.3));
      }
    }
    const raw = Float64Array.from(X.ld);   // the bow carries across the short gap inside a meend
    for (let i = 0; i < L;) {
      if (!bridge[i]) { i++; continue; }
      let j = i;
      while (j < L && bridge[j]) j++;
      const lo = Math.max(X.ld[Math.max(0, i - 1)], -45), hi = Math.max(X.ld[Math.min(L - 1, j)], -45);
      for (let t = i; t < j; t++) raw[t] = lo + (hi - lo) * (t - i + 1) / (j - i + 1);
      i = j;
    }
    const f0 = new Float32Array(L), ld = new Float32Array(L);
    for (let i = 0; i < L; i++) {
      f0[i] = 440 * Math.pow(2, (p[i] - 69) / 12);
      let s = 0;
      for (let k = -2; k <= 2; k++) s += raw[Math.min(L - 1, Math.max(0, i + k))];
      ld[i] = s / 5;
    }
    return { f0, ld, oct: X.oct };
  }

  // F: {f0 (Hz), ld (dB), conf} at 250 frames per second, as the app's AI panel makes them.
  async function render(F, { octave = 'auto', source = 0, natural = 1, grainDb = -18, style = true, onStatus } = {}) {
    const M = await load(onStatus), X0 = mapFeatures(F, octave), X = style && !F.direct ? replay(X0) : X0;   // written notes are already played by perform()
    const say = p => { onStatus && onStatus(`The Sarangi is playing your part… ${Math.round(p * 100)}%`); return new Promise(r => setTimeout(r, 0)); };
    const C = await controls(M, X.f0, X.ld, source, p => say(p * 0.7));
    await say(0.7);
    let y = harmonics(X.f0, C.ha, C.jit, natural);
    await say(0.85);
    bowNoise(C.nz, y);
    await say(0.95);
    y = await tail(M, y, source);
    const out = grain(M, X.f0, Float32Array.from(y), grainDb), n = out.length, edge = Math.min(480, n >> 1);
    for (let i = 0; i < edge; i++) { out[i] *= i / edge; out[n - 1 - i] *= i / edge; }
    for (let i = 0; i < n; i++) out[i] = Math.tanh(out[i] * 3.5);   // lift to a normal playing level, with a soft ceiling
    return { data: out, sampleRate: SR, backend: 'this device', oct: X.oct };
  }

  root.SarangiAI = { load, render, perform, replay, controls, harmonics, bowNoise, grain, mapFeatures, unpack, SR, HOP, NH, NB };
})(typeof window !== 'undefined' ? window : globalThis);

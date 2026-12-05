/* Instruments: sampled General-MIDI instruments (FluidR3 soundfont, loaded on demand)
   plus built-in synths that work offline. Every instrument exposes
   play(ctx, dest, midi, when, dur, vel, curve) and noteOn(ctx, dest, midi, vel) -> {stop()} */
(function (root) {
  const SF_URL = n => `https://gleitz.github.io/midi-js-soundfonts/FluidR3_GM/${n}-mp3.js`;

  // id, label, family, GM program, sustained?, attack, release
  const LIST = [
    ['acoustic_grand_piano', 'Grand piano', 'Keys', 0, false, .002, .35],
    ['electric_piano_1', 'Electric piano', 'Keys', 4, false, .002, .3],
    ['violin', 'Violin', 'Strings', 40, true, .05, .25],
    ['cello', 'Cello', 'Strings', 42, true, .06, .3],
    ['string_ensemble_1', 'String section', 'Strings', 48, true, .09, .45],
    ['flute', 'Flute', 'Winds', 73, true, .04, .2],
    ['clarinet', 'Clarinet', 'Winds', 71, true, .03, .2],
    ['alto_sax', 'Alto sax', 'Winds', 65, true, .02, .18],
    ['trumpet', 'Trumpet', 'Brass', 56, true, .02, .15],
    ['french_horn', 'French horn', 'Brass', 60, true, .05, .3],
    ['acoustic_guitar_nylon', 'Nylon guitar', 'Plucked', 24, false, .002, .3],
    ['electric_guitar_clean', 'Clean guitar', 'Plucked', 27, false, .002, .3],
    ['sitar', 'Sitar', 'World', 104, false, .002, .5],
    ['shanai', 'Shehnai', 'World', 111, true, .03, .2],
    ['pan_flute', 'Pan flute', 'World', 75, true, .05, .25],
    ['marimba', 'Marimba', 'Percussion', 12, false, .001, .3],
    ['choir_aahs', 'Choir', 'Voices', 52, true, .1, .5],
    ['harmonica', 'Harmonica', 'Winds', 22, true, .02, .15],
    ['oboe', 'Oboe', 'Winds', 68, true, .03, .2],
    ['tenor_sax', 'Tenor sax', 'Winds', 66, true, .02, .18],
    ['kalimba', 'Kalimba', 'Percussion', 108, false, .001, .4],
    ['synth:lead', 'Analog lead', 'Synth (offline)', 81, true, .01, .12],
    ['synth:pad', 'Warm pad', 'Synth (offline)', 89, true, .25, .8],
    ['synth:pluck', 'Synth pluck', 'Synth (offline)', 84, false, .002, .25]
  ].map(([id, label, family, program, sustain, attack, release]) => ({ id, label, family, program, sustain, attack, release }));

  const cache = {};   // id -> Promise<{midi: AudioBuffer}>

  function parseName(k) {
    const m = /^([A-G])(b?)(-?\d)$/.exec(k);
    if (!m) return null;
    const pc = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[m[1]] - (m[2] ? 1 : 0);
    return 12 * (+m[3] + 1) + pc;
  }
  function b64ToBuf(b64) {
    const bin = atob(b64), u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return u.buffer;
  }

  async function fetchWithProgress(url, onProgress) {
    const res = await fetch(url);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    if (!res.body || !res.body.getReader) return res.text();
    const reader = res.body.getReader(), chunks = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); got += value.length;
      onProgress && onProgress(got);
    }
    const all = new Uint8Array(got);
    let o = 0;
    for (const c of chunks) { all.set(c, o); o += c.length; }
    return new TextDecoder().decode(all);
  }

  // Parse the soundfont JS as data (regex), never eval it.
  function load(ctx, inst, onProgress) {
    if (inst.id.startsWith('synth:')) return Promise.resolve({});
    if (inst.pack && !cache[inst.id]) {
      cache[inst.id] = Packs.load(ctx, inst.pack, p => onProgress && onProgress(p));
      cache[inst.id].catch(() => delete cache[inst.id]);
    }
    if (!cache[inst.id]) {
      cache[inst.id] = (async () => {
        const txt = await fetchWithProgress(SF_URL(inst.id), b => onProgress && onProgress(`${(b / 1048576).toFixed(1)} MB`));
        const re = /"([A-G]b?-?\d)"\s*:\s*"data:audio\/[a-z0-9]+;base64,([A-Za-z0-9+/=]+)"/g;
        const jobs = [];
        let m;
        while ((m = re.exec(txt))) {
          const midi = parseName(m[1]);
          if (midi == null) continue;
          const buf = b64ToBuf(m[2]);
          jobs.push(new Promise(ok => ctx.decodeAudioData(buf, b => ok([midi, b]), () => ok(null))));
        }
        onProgress && onProgress('decoding');
        const out = {};
        for (const r of await Promise.all(jobs)) if (r) out[r[0]] = r[1];
        if (!Object.keys(out).length) throw new Error('no samples');
        return out;
      })();
      cache[inst.id].catch(() => delete cache[inst.id]);
    }
    return cache[inst.id];
  }
  const isLoaded = inst => inst.id.startsWith('synth:') || !!cache[inst.id];

  function nearest(samples, midi) {
    if (samples[midi]) return [samples[midi], midi];
    let best = null, bd = 1e9;
    for (const k in samples) { const d = Math.abs(k - midi); if (d < bd) { bd = d; best = +k; } }
    return [samples[best], best];
  }

  // Detune automation from a note's pitch curve (expressive mode).
  function applyCurve(param, when, base, curve, dur) {
    param.setValueAtTime(base + (curve.length ? curve[0][1] : 0), when);
    let last = -1;
    for (const [t, c] of curve) {
      if (t > dur || t - last < 0.02) continue;
      param.linearRampToValueAtTime(base + c, when + t);
      last = t;
    }
  }

  function synthVoice(ctx, dest, inst, midi, when, vel) {
    const f = 440 * Math.pow(2, (midi - 69) / 12);
    const g = ctx.createGain(), lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    const oscs = [];
    const kind = inst.id.slice(6);
    const mk = (type, det) => { const o = ctx.createOscillator(); o.type = type; o.frequency.value = f; o.detune.value = det; o.connect(lp); oscs.push(o); };
    if (kind === 'lead') { mk('sawtooth', -6); mk('square', 6); lp.frequency.value = Math.min(9000, f * 6); lp.Q.value = 3; }
    else if (kind === 'pad') { mk('sawtooth', -12); mk('sawtooth', 0); mk('sawtooth', 12); lp.frequency.value = Math.min(4000, f * 3); }
    else { mk('triangle', 0); mk('sawtooth', 3); lp.frequency.setValueAtTime(Math.min(12000, f * 12), when); lp.frequency.exponentialRampToValueAtTime(Math.max(200, f * 1.5), when + .3); }
    lp.connect(g); g.connect(dest);
    const peak = (vel / 127) * (kind === 'pad' ? .16 : .2);
    return { g, peak, oscs, detune: oscs.map(o => o.detune), start: t => oscs.forEach(o => o.start(t)), stopAt: t => oscs.forEach(o => o.stop(t)) };
  }

  function sampleVoice(ctx, dest, inst, samples, midi, when, vel, dur) {
    const [buf, root] = nearest(samples, midi);
    const src = ctx.createBufferSource(), g = ctx.createGain();
    src.buffer = buf;
    src.detune.value = (midi - root) * 100;
    // Sustained instruments: loop the steady middle of the sample if the note outlasts it.
    if (inst.sustain && dur != null && dur > buf.duration - 0.15) {
      src.loop = true; src.loopStart = buf.duration * 0.45; src.loopEnd = buf.duration * 0.85;
    }
    src.connect(g); g.connect(dest);
    const peak = Math.pow(vel / 127, 1.4) * .9;
    return { g, peak, src, detune: [src.detune], base: (midi - root) * 100, start: t => src.start(t), stopAt: t => src.stop(t) };
  }

  // Schedule one note. Returns a handle with cancel().
  function play(ctx, dest, inst, samples, midi, when, dur, vel, curve) {
    if (inst.pack) { const [h] = Packs.schedule(ctx, dest, samples, [{ start: when, dur, midi, vel, curve }]); return h; }
    const v = inst.id.startsWith('synth:') ? synthVoice(ctx, dest, inst, midi, when, vel) : sampleVoice(ctx, dest, inst, samples, midi, when, vel, dur);
    const att = inst.attack, rel = inst.release, end = when + dur;
    v.g.gain.setValueAtTime(0, when);
    v.g.gain.linearRampToValueAtTime(v.peak, when + att);
    if (!inst.sustain) v.g.gain.setTargetAtTime(v.peak * .55, when + att, .6);
    v.g.gain.setValueAtTime(v.peak * (inst.sustain ? 1 : .5), Math.max(when + att, end));
    v.g.gain.setTargetAtTime(0, Math.max(when + att, end), rel / 4);
    if (curve && curve.length) v.detune.forEach(p => applyCurve(p, when, v.base || p.value, curve, dur));
    v.start(when);
    v.stopAt(end + rel * 2 + .05);
    return { cancel: () => { try { v.g.gain.cancelScheduledValues(0); v.g.gain.value = 0; v.stopAt(0); } catch (e) {} } };
  }

  // Live note (MIDI / keyboard / voice monitor).
  function noteOn(ctx, dest, inst, samples, midi, vel) {
    if (inst.pack) return Packs.noteOn(ctx, dest, samples, midi, vel);
    const now = ctx.currentTime;
    const v = inst.id.startsWith('synth:') ? synthVoice(ctx, dest, inst, midi, now, vel) : sampleVoice(ctx, dest, inst, samples, midi, now, vel, inst.sustain ? 99 : null);
    v.g.gain.setValueAtTime(0, now);
    v.g.gain.linearRampToValueAtTime(v.peak, now + inst.attack);
    if (!inst.sustain) v.g.gain.setTargetAtTime(v.peak * .5, now + inst.attack, .6);
    v.start(now);
    return {
      bend: cents => v.detune.forEach(p => p.setTargetAtTime((v.base || 0) + cents, ctx.currentTime, .02)),
      stop: () => {
        const t = ctx.currentTime;
        v.g.gain.cancelScheduledValues(t);
        v.g.gain.setValueAtTime(v.g.gain.value, t);
        v.g.gain.setTargetAtTime(0, t, inst.release / 4);
        v.stopAt(t + inst.release * 2 + .05);
      }
    };
  }

  // Simple algorithmic reverb impulse.
  function impulse(ctx, secs = 2.4, decay = 3) {
    const len = Math.floor(ctx.sampleRate * secs), b = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let c = 0; c < 2; c++) {
      const d = b.getChannelData(c);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
    }
    return b;
  }

  // Register a sound pack (from Packs.scan) as an instrument; replaces one with the same name.
  function addPack(pack) {
    const id = 'pack:' + pack.name, old = LIST.findIndex(i => i.id === id);
    const s = pack.sound, inst = { id, label: pack.name, family: 'Sound packs', program: pack.program, sustain: true, attack: s.attack, release: s.release, pack };
    delete cache[id];
    if (old >= 0) LIST[old] = inst; else LIST.unshift(inst);
    return inst;
  }

  root.Instruments = { LIST, load, isLoaded, play, noteOn, impulse, addPack };
})(window);

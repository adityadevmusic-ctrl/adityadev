/* Sound packs: a legato sample engine for instrument folders laid out as
     <Name>/map.json            banks[0].samples: [{file, root, loopStart, loopEnd}]
     <Name>/Presets/<Name>.json sound: {attack, decay, sustain, release, mono, legato,
                                xLegato, xLegatoFade, portamento, glideRate, transpose, gainDb}
     <Name>/Samples/*.wav
   Packs are read from a folder or a .zip the user picks. Nothing is uploaded anywhere.
   The realism comes from how notes connect: one voice at a time, the pitch glides
   into the next note while the two samples cross-fade, and the sung pitch curve
   (vibrato, meend) drives the pitch on top. */
(function (root) {
  const DEFAULT = { attack: 0.005, decay: 0.1, sustain: 1, release: 0.12, mono: true, legato: true, xLegato: true,
    xLegatoFade: 0.04, portamento: true, glideRate: 0.06, transpose: 0, gainDb: 0 };
  const LEGATO_GAP = 0.04;     // notes this close are played connected
  const STACCATO = 0.2;        // shorter notes use the staccato samples when the pack has them
  const GLIDE = 1.8;           // a preset's glideRate covers the middle of the slide; the whole S-shaped slide takes about this much longer
  const PROGRAM = { sarangi: 110, violin: 40, cello: 42, bansuri: 73, flute: 73, nadaswaram: 111, shehnai: 111, shanai: 111,
    veena: 104, sitar: 104, sarod: 104, santoor: 15, harmonium: 21, esraj: 110, dilruba: 110 };

  /* ---------- reading files ---------- */
  const base = p => p.split('/').pop();
  const dir = p => p.split('/').slice(0, -1).join('/');
  const junk = p => /(^|\/)(__MACOSX|\.)/.test(p) || /(^|\/)\._/.test(p);

  // Minimal .zip reader (stored or deflated entries) using the browser's DecompressionStream.
  async function unzip(file) {
    const u8 = new Uint8Array(await file.arrayBuffer()), dv = new DataView(u8.buffer);
    let e = u8.length - 22;
    while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
    if (e < 0) throw new Error('Not a zip file');
    const count = dv.getUint16(e + 10, true);
    let p = dv.getUint32(e + 16, true);
    const out = [], dec = new TextDecoder();
    for (let i = 0; i < count; i++) {
      if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('Damaged zip');
      const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
      const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
      const lho = dv.getUint32(p + 42, true), name = dec.decode(u8.subarray(p + 46, p + 46 + nlen));
      p += 46 + nlen + xlen + clen;
      if (name.endsWith('/') || junk(name)) continue;
      const start = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
      const raw = u8.subarray(start, start + csize);
      out.push({ path: name, blob: () => method === 0 ? Promise.resolve(new Blob([raw]))
        : new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob() });
    }
    return out;
  }
  // Folder pick (webkitdirectory) or a list of files.
  const fromFiles = files => [...files].map(f => ({ path: f.webkitRelativePath || f.name, blob: () => Promise.resolve(f) }))
    .filter(e => !junk(e.path));

  // Find every instrument (a map.json) among the entries. Reads only the small JSON files.
  async function scan(entries) {
    const packs = [];
    for (const m of entries.filter(e => base(e.path).toLowerCase() === 'map.json')) {
      const d = dir(m.path), inDir = e => dir(e.path) === d || dir(e.path).startsWith(d ? d + '/' : '');
      let map;
      try { map = JSON.parse(await (await m.blob()).text()); } catch (e) { continue; }
      const bank = map && map.banks && map.banks[0];
      if (!bank || !Array.isArray(bank.samples) || !bank.samples.length) continue;
      const pe = entries.find(e => inDir(e) && /\/presets\/[^/]+\.json$/i.test('/' + e.path));
      let sound = {};
      if (pe) try { sound = (JSON.parse(await (await pe.blob()).text()).sound) || {}; } catch (e) {}
      const name = (bank.name ? bank.name[0] + bank.name.slice(1).toLowerCase() : '') || base(d) || 'Sound pack';
      const wavs = new Map(entries.filter(e => inDir(e) && /\.wav$/i.test(e.path)).map(e => [base(e.path), e]));
      packs.push({ name, bank, sound: Object.assign({}, DEFAULT, sound), wavs, program: PROGRAM[name.toLowerCase()] ?? 0 });
    }
    return packs;
  }

  // Sample rate from the WAV header (decodeAudioData resamples, loop points are in source frames).
  function wavRate(buf) {
    const dv = new DataView(buf);
    for (let p = 12; p + 8 <= dv.byteLength;) {
      const id = String.fromCharCode(dv.getUint8(p), dv.getUint8(p + 1), dv.getUint8(p + 2), dv.getUint8(p + 3)), len = dv.getUint32(p + 4, true);
      if (id === 'fmt ') return dv.getUint32(p + 12, true);
      p += 8 + len + (len & 1);
    }
    return 44100;
  }

  async function decode(ctx, entry) {
    const ab = await (await entry.blob()).arrayBuffer(), sr = wavRate(ab);
    const buf = await new Promise((ok, no) => ctx.decodeAudioData(ab, ok, no));
    return { buf, sr };
  }

  // Decode a pack's samples. Staccato files ("<Name> Stc <note>.wav") share the root of the matching sustained file.
  async function load(ctx, pack, onProgress) {
    const zones = [], stc = [];
    const jobs = [];
    let done = 0;
    const total = pack.bank.samples.length;
    for (const s of pack.bank.samples) {
      const e = pack.wavs.get(s.file);
      if (!e) continue;
      jobs.push(decode(ctx, e).then(({ buf, sr }) => {
        const ls = s.loopStart / sr, le = s.loopEnd / sr;
        zones.push({ root: s.root, buf, ls, le, loop: le > ls + 0.05 && le <= buf.duration + 1e-3 });
        onProgress && onProgress(`${++done}/${total}`);
      }).catch(() => {}));
      const tok = s.file.replace(/\.wav$/i, '').split(' ').pop();
      const st = [...pack.wavs.keys()].find(k => / stc /i.test(k) && k.replace(/\.wav$/i, '').split(' ').pop() === tok);
      if (st) jobs.push(decode(ctx, pack.wavs.get(st)).then(({ buf }) => stc.push({ root: s.root, buf, loop: false })).catch(() => {}));
    }
    await Promise.all(jobs);
    if (!zones.length) throw new Error('No samples could be read');
    zones.sort((a, b) => a.root - b.root); stc.sort((a, b) => a.root - b.root);
    return { name: pack.name, sound: pack.sound, zones, stc };
  }

  /* ---------- voices ---------- */
  function nearest(list, midi) {
    let best = list[0];
    for (const z of list) if (Math.abs(z.root - midi) < Math.abs(best.root - midi)) best = z;
    return best;
  }
  const lin = db => Math.pow(10, db / 20);
  function valueAt(curve, t) {
    if (!curve || !curve.length) return 0;
    if (t <= curve[0][0]) return curve[0][1];
    for (let i = 1; i < curve.length; i++) if (curve[i][0] >= t) {
      const [t0, c0] = curve[i - 1], [t1, c1] = curve[i];
      return c0 + (c1 - c0) * (t - t0) / Math.max(1e-6, t1 - t0);
    }
    return curve[curve.length - 1][1];
  }

  function voice(ctx, dest, D, midi, vel, when, { short, offset = 0 }) {
    const pool = short && D.stc.length ? D.stc : D.zones;
    const z = nearest(pool, midi);
    const src = ctx.createBufferSource(), lp = ctx.createBiquadFilter(), g = ctx.createGain();
    src.buffer = z.buf;
    if (z.loop) { src.loop = true; src.loopStart = z.ls; src.loopEnd = z.le; }
    lp.type = 'lowpass'; lp.Q.value = 0.5;
    lp.frequency.value = 2800 + Math.pow(vel / 127, 2) * 17000;   // softer notes are a little darker
    src.connect(lp); lp.connect(g); g.connect(dest);
    g.gain.value = 0;
    const off = Math.min(offset, Math.max(0, z.buf.duration - 0.05));
    src.start(when, off);
    const peak = lin(D.sound.gainDb || 0) * Math.pow(vel / 127, 1.3) * 2.2;   // pack samples are recorded with headroom
    return { src, g, z, root: z.root, peak, t0: when, off, level: peak * Math.min(1, D.sound.sustain ?? 1),
      stop: t => { try { src.stop(t); } catch (e) {} } };
  }

  // An S-shaped glide between two pitches (in cents), like a finger sliding along a string.
  function slide(param, from, to, when, dur) {
    const n = 24, c = new Float32Array(n);
    for (let i = 0; i < n; i++) c[i] = from + (to - from) * (0.5 - 0.5 * Math.cos(Math.PI * i / (n - 1)));
    try { param.setValueCurveAtTime(c, when, dur); }
    catch (e) { param.setValueAtTime(from, when); param.linearRampToValueAtTime(to, when + dur); }
  }
  // Pitch: optional glide from the previous note, then the note's own pitch curve.
  function pitch(v, when, midi, curve, dur, fromMidi, glide) {
    const p = v.src.detune, b = (midi - v.root) * 100;
    let t0 = 0;
    if (fromMidi != null && glide > 0) {
      slide(p, (fromMidi - v.root) * 100, b + valueAt(curve, glide), when, glide);
      t0 = glide;
    } else p.setValueAtTime(b + valueAt(curve, 0), when);
    if (!curve) return;
    let last = t0;
    for (const [t, c] of curve) {
      if (t <= t0 || t > dur) continue;
      if (t - last < 0.01) continue;
      p.linearRampToValueAtTime(b + c, when + t); last = t;
    }
  }
  // Fade a voice out from time t. Holds whatever level the envelope has reached at t.
  function release(v, t, rel) {
    const p = v.g.gain;
    if (p.cancelAndHoldAtTime) p.cancelAndHoldAtTime(t);
    else { p.cancelScheduledValues(t); p.setValueAtTime(t <= v.g.context.currentTime + 0.01 ? p.value : v.level, t); }
    v.g.gain.setTargetAtTime(0, t, Math.max(0.005, rel) / 3);
    v.stop(t + Math.max(0.005, rel) * 5 + 0.05);
  }
  function attack(v, when, s) {
    const a = Math.max(0.003, s.attack), pk = v.peak;
    v.g.gain.setValueAtTime(0, when);
    v.g.gain.linearRampToValueAtTime(pk, when + a);
    if (s.sustain < 1) v.g.gain.setTargetAtTime(pk * s.sustain, when + a, Math.max(0.01, s.decay) / 3);
  }

  /* Schedule a whole melody: notes [{start (ctx time), dur, midi, vel, curve}]. Returns cancel handles. */
  function schedule(ctx, dest, D, notes) {
    const s = D.sound, tr = s.transpose || 0, list = notes.slice().sort((a, b) => a.start - b.start);
    const handles = [];
    let prev = null;   // {v, midi (sounding pitch at its end), end}
    for (let i = 0; i < list.length; i++) {
      const n = list[i], nx = list[i + 1], midi = n.midi + tr;
      let end = n.start + n.dur;
      if (s.mono && nx && nx.start < end) end = Math.max(n.start + 0.02, nx.start);   // one voice at a time
      const dur = end - n.start, curve = n.curve && n.curve.length ? n.curve : null;
      const short = dur < STACCATO && D.stc.length > 0;
      const connected = prev && s.mono && !short && n.start - prev.end < LEGATO_GAP && prev.note !== midi;
      if (prev && !connected) release(prev.v, Math.min(prev.end, n.start), s.release);
      const fade = Math.max(0.006, s.xLegatoFade || 0.03);
      const v = voice(ctx, dest, D, midi, n.vel ?? 96, n.start, { short, offset: connected && s.legato ? v0offset(prev.v, D, midi, n.start) : 0 });
      if (connected) {
        const glide = s.portamento ? Math.max(0, s.glideRate) * GLIDE : 0;
        pitch(v, n.start, midi, curve, dur, prev.midi, glide);
        // old voice glides along and fades out, new voice fades in
        const o = prev.v, target = midi + valueAt(curve, glide) / 100;
        // hold the old pitch until the join, otherwise the ramp starts at the note's beginning and the whole note drifts
        if (glide > 0) slide(o.src.detune, (prev.midi - o.root) * 100, (target - o.root) * 100, n.start, glide);
        o.g.gain.setValueAtTime(o.peak, n.start);
        o.g.gain.linearRampToValueAtTime(0, n.start + (s.xLegato ? fade : 0.006));
        o.stop(n.start + Math.max(fade, glide) + 0.05);
        v.g.gain.setValueAtTime(0, n.start);
        v.g.gain.linearRampToValueAtTime(v.peak, n.start + (s.xLegato ? fade : 0.006));
      } else {
        pitch(v, n.start, midi, curve, dur, null, 0);
        attack(v, n.start, s);
      }
      if (short) { release(v, end + 0.12, Math.max(s.release, 0.25)); prev = null; }
      else prev = { v, note: midi, midi: midi + valueAt(curve, dur) / 100, end };
      handles.push({ cancel: () => { try { v.g.gain.cancelScheduledValues(0); v.g.gain.value = 0; v.stop(0); } catch (e) {} } });
    }
    if (prev) release(prev.v, prev.end, s.release);
    return handles;
  }
  // Legato notes skip the new sample's attack. Looped (bowed, blown) samples start in their sustained part.
  // Unlooped (plucked) samples carry on from where the old note had got to, so the one pluck keeps dying
  // away across the slide instead of jumping back up in level.
  function v0offset(old, D, midi, t) {
    const z = nearest(D.zones, midi);
    if (z.loop) return z.ls;
    return old ? Math.max(0.05, old.off + (t - old.t0)) : 0.25;
  }

  /* Live playing (keys, MIDI, voice monitor): monophonic, a new note glides from the held one. */
  const held = new WeakMap();   // dest -> {v, midi}
  function noteOn(ctx, dest, D, midi0, vel) {
    const s = D.sound, midi = midi0 + (s.transpose || 0), now = ctx.currentTime, cur = held.get(dest);
    const connected = cur && s.mono;
    const v = voice(ctx, dest, D, midi, vel, now, { offset: connected && s.legato ? v0offset(cur.v, D, midi, now) : 0 });
    const fade = Math.max(0.006, s.xLegatoFade || 0.03), glide = s.portamento ? Math.max(0, s.glideRate) * GLIDE : 0;
    if (connected) {
      const o = cur.v;
      pitch(v, now, midi, null, 9, cur.midi, glide);
      o.src.detune.cancelScheduledValues(now);
      o.src.detune.setTargetAtTime((midi - o.root) * 100, now, Math.max(0.005, glide) / 3);
      o.g.gain.cancelScheduledValues(now);
      o.g.gain.setValueAtTime(o.g.gain.value, now);
      o.g.gain.linearRampToValueAtTime(0, now + fade);
      o.stop(now + Math.max(fade, glide) + 0.05);
      v.g.gain.setValueAtTime(0, now);
      v.g.gain.linearRampToValueAtTime(v.peak, now + fade);
    } else { pitch(v, now, midi, null, 9, null, 0); attack(v, now, s); }
    const me = { v, midi };
    held.set(dest, me);
    return {
      bend: c => { v.src.detune.cancelScheduledValues(ctx.currentTime); v.src.detune.setTargetAtTime((midi - v.root) * 100 + c, ctx.currentTime, 0.02); me.midi = midi + c / 100; },
      stop: () => { if (held.get(dest) === me) { held.delete(dest); release(v, ctx.currentTime, s.release); } }
    };
  }

  root.Packs = { unzip, fromFiles, scan, load, schedule, noteOn };
})(window);

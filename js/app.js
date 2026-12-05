{
const $ = id => document.getElementById(id);
const P = window.Pitch, I = window.Instruments, X = window.Exporter, PK = window.Packs;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

const S = {
  notes: [], sel: new Set(), undo: [], redo: [],
  bpm: 96, inst: I.LIST[0], samples: null, loadingId: null,
  src: 'voice', key: 0, scale: 'major', grid: 0.5, expr: true, loop: false, click: false,
  cursor: 0, pos: null, playing: null, rec: null, counting: false, recEnd: 0,
  voiceBuf: null, peaks: null, ai: null, aiPeaks: null, aiModel: 'violin', zoom: 1, trace: [], drag: null, kbo: 0
};
let nid = 1;
const mkNote = n => ({ id: nid++, start: n.start, dur: n.dur, midi: n.midi, vel: n.vel ?? 96, curve: n.curve || [] });
const spb = () => 60 / S.bpm;
const byId = id => S.notes.find(n => n.id === id);
const targets = () => S.sel.size ? S.notes.filter(n => S.sel.has(n.id)) : S.notes;

/* ---------- UI helpers ---------- */
let toastT = 0;
function toast(msg) { const t = $('toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 2600); }
const status = msg => { $('status').textContent = msg; };
function fmtTime(s) { const m = Math.floor(s / 60), r = Math.floor(s % 60); return `${m}:${String(r).padStart(2, '0')}`; }
function clock(pos) {
  const beats = Math.max(0, pos) / spb();
  $('clock').textContent = `${Math.floor(beats / 4) + 1}.${Math.floor(beats % 4) + 1}.${String(Math.floor((beats % 1) * 100)).padStart(2, '0')}`;
}
function info() {
  const n = S.notes.length;
  $('empty').style.display = n || S.rec ? 'none' : 'grid';
  aiBadge();
  if (!n) { $('info').textContent = '0 notes'; return; }
  let lo = 127, hi = 0, end = 0;
  for (const x of S.notes) { lo = Math.min(lo, x.midi); hi = Math.max(hi, x.midi); end = Math.max(end, x.start + x.dur); }
  $('info').textContent = `${n} note${n === 1 ? '' : 's'} · ${P.noteName(lo)}–${P.noteName(hi)} · ${fmtTime(end)}${S.sel.size ? ` · ${S.sel.size} selected` : ''}`;
}

/* ---------- persistence & undo ---------- */
let saveT = 0;
function save() {
  info();
  clearTimeout(saveT);
  saveT = setTimeout(() => {
    try {
      localStorage.setItem('amm', JSON.stringify({ notes: S.notes.map(({ id, ...r }) => r), bpm: S.bpm, inst: S.inst.id, key: S.key, scale: S.scale, grid: S.grid, expr: S.expr }));
    } catch (e) {}
  }, 300);
}
const snap = () => JSON.stringify(S.notes);
function commit() { S.undo.push(snap()); if (S.undo.length > 150) S.undo.shift(); S.redo = []; }
function undo() { if (!S.undo.length) return; S.redo.push(snap()); S.notes = JSON.parse(S.undo.pop()); S.sel.clear(); save(); draw(); }
function redo() { if (!S.redo.length) return; S.undo.push(snap()); S.notes = JSON.parse(S.redo.pop()); S.sel.clear(); save(); draw(); }

/* ---------- audio graph ---------- */
let ac = null, bus = null;
function chain(c) {
  const ai = c.createGain(), inp = c.createGain(), dry = c.createGain(), wet = c.createGain(), conv = c.createConvolver(), master = c.createGain(), vox = c.createGain(), comp = c.createDynamicsCompressor();
  conv.buffer = I.impulse(c);
  inp.connect(dry); inp.connect(conv); conv.connect(wet); dry.connect(master); wet.connect(master); vox.connect(master);
  // AI path: a touch of room, plus an "air" exciter. The AI models stop at 8 kHz, so the exciter
  // distorts the 2.5-8 kHz band gently and keeps only the new harmonics above 5 kHz (bow and string sheen).
  const aiWet = c.createGain(), hp1 = c.createBiquadFilter(), drive = c.createGain(), shp = c.createWaveShaper(), hp2 = c.createBiquadFilter(), hp3 = c.createBiquadFilter(), air = c.createGain();
  ai.connect(master); ai.connect(aiWet); aiWet.connect(conv);
  hp1.type = hp2.type = hp3.type = 'highpass'; hp1.frequency.value = 2500; hp2.frequency.value = 5000; hp3.frequency.value = 5000;
  drive.gain.value = 6;
  const k = new Float32Array(2048);
  for (let i = 0; i < k.length; i++) { const x = i / 1023.5 - 1; k[i] = Math.tanh(3 * x) / Math.tanh(3); }
  shp.curve = k; shp.oversample = '4x';
  ai.connect(hp1); hp1.connect(drive); drive.connect(shp); shp.connect(hp2); hp2.connect(hp3); hp3.connect(air); air.connect(master);
  // Hybrid layer: the real sampled instrument plays the notes under the AI performance.
  const layer = c.createGain(); layer.connect(inp);
  comp.threshold.value = -10; comp.ratio.value = 4;
  master.connect(comp); comp.connect(c.destination);
  const b = { c, inp, dry, wet, vox, ai, aiWet, air, layer };
  mix(b);
  return b;
}
function mix(b = bus) {
  for (const id of ['vol', 'verb', 'vox', 'ailvl', 'aitune', 'aivib', 'aidyn', 'aiair', 'ailay']) $(id + 'o').textContent = $(id).value;
  if (!b) return;
  const v = $('vol').value / 100, r = $('verb').value / 100, x = $('vox').value / 100;
  b.inp.gain.value = v; b.wet.gain.value = r * 0.9; b.dry.gain.value = 1 - r * 0.35; b.vox.gain.value = x; b.ai.gain.value = $('ailvl').value / 100;
  b.aiWet.gain.value = r * 0.5; b.air.gain.value = (S.ai && S.ai.model === 'sarangi' ? 0 : $('aiair').value / 100) * 0.5;   // the Sarangi model is full-range already b.layer.gain.value = $('ailay').value / 100;
}
function audio() {
  if (!ac) { ac = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' }); bus = chain(ac); }
  if (ac.state === 'suspended') ac.resume();
  return ac;
}

/* ---------- instruments ---------- */
function renderInsts() {
  const C = { Keys: '#f6efe6', Strings: '#d9843b', Winds: '#4fe0c6', Brass: '#ffd166', Plucked: '#c9935a', World: '#ff6a4d', Percussion: '#b58cff', Voices: '#ff9ac1', 'Synth (offline)': '#5aa8ff', 'Sound packs': '#ffd166' };
  const esc = t => String(t).replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);   // pack names come from files
  $('insts').innerHTML = I.LIST.map(i => `<button class="inst" style="--c:${C[i.family] || '#ff6a4d'}" data-id="${esc(i.id)}" aria-pressed="${i.id === S.inst.id}"><b>${esc(i.label)}</b><small>${esc(i.family)}</small></button>`).join('');
}
async function pickInst(inst, quiet) {
  const prev = S.inst, log = $('ilog');
  S.inst = inst; S.samples = null; S.loadingId = inst.id; renderInsts();
  log.textContent = I.isLoaded(inst) ? '' : `Loading ${inst.label}…`;
  try {
    const s = await I.load(audio(), inst, p => { if (S.loadingId === inst.id) log.textContent = `Loading ${inst.label}… ${p}`; });
    if (S.loadingId !== inst.id) return;
    S.samples = s; log.textContent = `${inst.label} ready`;
    save();
    if (!quiet) audition(S.notes[0] ? S.notes[0].midi : 60, 0.6);
  } catch (e) {
    if (S.loadingId !== inst.id) return;
    const fb = prev.id !== inst.id && I.isLoaded(prev) ? prev : I.LIST.find(i => i.id === 'synth:lead');
    S.inst = fb; S.samples = await I.load(audio(), fb).catch(() => null); renderInsts();
    log.textContent = `Couldn't download the ${inst.label} samples (offline?). Using ${fb.label}; the synth instruments work without internet.`;
  }
}
// Sound packs: pick a folder or a .zip; every map.json inside becomes an instrument.
async function loadPacks(entries, label) {
  const log = $('ilog');
  try {
    log.textContent = `Reading ${label}…`;
    const packs = await PK.scan(entries);
    if (!packs.length) { log.textContent = `No instrument found in ${label}. A pack needs a map.json, a Presets folder and a Samples folder.`; return; }
    const insts = packs.map(p => I.addPack(p));
    renderInsts();
    toast(`Added ${insts.map(i => i.label).join(', ')}`);
    await pickInst(insts[0]);
  } catch (e) { log.textContent = `Couldn't read ${label}: ${e.message}`; }
}
function audition(midi, dur = 0.35) {
  if (!S.samples || S.playing) return;
  const c = audio();
  I.play(c, bus.inp, S.inst, S.samples, midi, c.currentTime + 0.01, dur, 96, null);
}

/* ---------- metronome ---------- */
function clickAt(c, dest, t, accent) {
  const o = c.createOscillator(), g = c.createGain();
  o.frequency.value = accent ? 1760 : 1175;
  g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(accent ? 0.5 : 0.3, t + 0.002); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.05);
  o.connect(g); g.connect(dest); o.start(t); o.stop(t + 0.06);
}
let metro = 0;
function startMetro(t0, from) {
  stopMetro();
  let b = Math.ceil(from / spb() - 1e-6);
  metro = setInterval(() => {
    for (;;) {
      const t = t0 + b * spb() - from;
      if (t > ac.currentTime + 0.15) break;
      if (t >= ac.currentTime - 0.01) clickAt(ac, ac.destination, t, b % 4 === 0);
      b++;
    }
  }, 25);
}
function stopMetro() { clearInterval(metro); metro = 0; }

/* ---------- playback ---------- */
let sched = [], voiceSrc = null;
// Schedule notes at ctx time t0 (+ offset from 'from'). Sound packs get the whole phrase so notes can connect legato.
function playNotes(c, dest, t0, from, shift = 0) {
  const list = S.notes.filter(n => n.start >= from - 0.005)
    .map(n => ({ start: t0 + n.start - from, dur: n.dur, midi: n.midi + shift, vel: n.vel, curve: S.expr ? n.curve : null }));
  if (S.inst.pack) return PK.schedule(c, dest, S.samples, list);
  return list.map(n => I.play(c, dest, S.inst, S.samples, n.midi, n.start, n.dur, n.vel, n.curve));
}
function notesEnd() { let e = 0; for (const n of S.notes) e = Math.max(e, n.start + n.dur); return e; }
const useAI = () => !!(S.ai && $('aiuse').checked);
const LAYER = { violin: 'violin', flute: 'flute', trumpet: 'trumpet', tenor_saxophone: 'tenor_sax' };
// Only layer the matching recorded instrument, never a stand-in.
const layerOn = () => useAI() && $('ailayon').checked && !!S.samples && S.notes.length > 0 && S.inst.id === LAYER[S.ai.model];
function endTime() { let e = useAI() ? S.ai.buf.duration : notesEnd(); if (S.voiceBuf && +$('vox').value > 0) e = Math.max(e, S.voiceBuf.duration); return e; }
function play(from = S.cursor) {
  if (S.rec || S.counting) return;
  if (!S.samples) return toast('The instrument is still loading');
  const c = audio();
  stopPlay();
  const end = endTime();
  if (end <= 0) return toast('Nothing to play yet. Record a melody first.');
  if (from >= end - 0.01) from = 0;
  const t0 = c.currentTime + 0.06;
  if (useAI()) {
    const s = c.createBufferSource(); s.buffer = S.ai.buf; s.connect(bus.ai);
    if (from < S.ai.buf.duration) s.start(t0, from);
    sched.push({ cancel: () => { try { s.stop(); } catch (e) {} } });
    if (layerOn()) sched.push(...playNotes(c, bus.layer, t0, from, 12 * S.ai.oct));
  }
  else sched.push(...playNotes(c, bus.inp, t0, from));
  if (S.voiceBuf && from < S.voiceBuf.duration) {
    voiceSrc = c.createBufferSource(); voiceSrc.buffer = S.voiceBuf; voiceSrc.connect(bus.vox); voiceSrc.start(t0, from);
  }
  if (S.click) startMetro(t0, from);
  S.playing = { t0, from, end };
  playBtn(); loop();
}
function stopPlay() {
  sched.forEach(h => h.cancel()); sched = [];
  if (voiceSrc) { try { voiceSrc.stop(); } catch (e) {} voiceSrc = null; }
  stopMetro();
  if (S.playing) { S.playing = null; S.pos = null; lit.play = new Set(); refreshLit(); }
  playBtn();
}
function pause() { if (S.playing) { S.cursor = S.pos ?? S.cursor; stopPlay(); draw(); clock(S.cursor); } }
function playBtn() {
  const b = $('play');
  b.setAttribute('aria-label', S.playing ? 'Pause' : 'Play');
  b.innerHTML = S.playing ? '<svg viewBox="0 0 20 20"><rect x="5" y="4" width="3.5" height="12"/><rect x="11.5" y="4" width="3.5" height="12"/></svg>' : '<svg viewBox="0 0 20 20"><path d="M6 4l11 6-11 6z"/></svg>';
}

/* ---------- live notes: MIDI, computer keys, on-screen keys ---------- */
const live = {};
const lit = { live: new Set(), mic: null, play: new Set() };
function refreshLit() {
  const on = new Set([...lit.live, ...lit.play]);
  if (lit.mic != null) on.add(lit.mic);
  for (const k of $('keys').children) k.classList.toggle('on', on.has(+k.dataset.m));
}
function liveOn(m, vel = 100) {
  if (m < 21 || m > 108) return;
  if (!S.samples) { toast('The instrument is still loading'); return; }
  const c = audio();
  if (live[m]) live[m].stop();
  live[m] = I.noteOn(c, bus.inp, S.inst, S.samples, m, vel);
  lit.live.add(m); refreshLit();
  if (S.rec && !S.rec.voice) S.rec.open[m] = { start: c.currentTime - S.rec.t0, vel };
}
function liveOff(m) {
  if (live[m]) { live[m].stop(); delete live[m]; }
  lit.live.delete(m); refreshLit();
  if (S.rec && !S.rec.voice && S.rec.open[m]) {
    const o = S.rec.open[m]; delete S.rec.open[m];
    S.rec.notes.push({ start: Math.max(0, o.start), dur: Math.max(0.04, ac.currentTime - S.rec.t0 - o.start), midi: m, vel: o.vel });
  }
}

let midiAcc = null;
async function initMidi() {
  if (midiAcc) return;
  const st = $('midistate');
  if (!navigator.requestMIDIAccess) { st.textContent = 'This browser has no Web MIDI (use Chrome or Edge for a MIDI keyboard). The computer keys still work.'; return; }
  try {
    midiAcc = await navigator.requestMIDIAccess();
    const hook = () => {
      const names = [];
      midiAcc.inputs.forEach(i => { i.onmidimessage = onMidi; names.push(i.name); });
      st.textContent = names.length ? `Connected: ${names.join(', ')}` : 'No MIDI device found. Plug one in, or use the computer keys.';
    };
    hook(); midiAcc.onstatechange = hook;
  } catch (e) { st.textContent = 'MIDI access was blocked. Allow it in the address bar, or use the computer keys.'; }
}
function onMidi(e) {
  const [s, d1, d2] = e.data, cmd = s & 0xf0;
  if (cmd === 0x90 && d2 > 0) liveOn(d1, d2);
  else if (cmd === 0x80 || (cmd === 0x90 && d2 === 0)) liveOff(d1);
}

function renderKeys() {
  const el = $('keys'), w = el.clientWidth || 600;
  const octs = w < 520 ? 1 : w < 900 ? 2 : 3;
  const base = clamp(60 - 12 * Math.floor(octs / 2) + 12 * S.kbo, 24, 96 - 12 * octs);
  const whites = [];
  for (let m = base; m <= base + 12 * octs; m++) if (![1, 3, 6, 8, 10].includes(m % 12)) whites.push(m);
  const ww = 100 / whites.length;
  let html = '';
  whites.forEach((m, i) => { html += `<div class="w" data-m="${m}" style="left:${i * ww}%;width:${ww}%">${m % 12 === 0 ? `<span>${P.noteName(m)}</span>` : ''}</div>`; });
  whites.forEach((m, i) => {
    const b = m + 1;
    if (i < whites.length - 1 && [1, 3, 6, 8, 10].includes(b % 12)) html += `<div class="b" data-m="${b}" style="left:${(i + 1) * ww - ww * 0.31}%;width:${ww * 0.62}%"></div>`;
  });
  el.innerHTML = html;
  refreshLit();
}
{
  const el = $('keys');
  let held = null;
  const keyAt = e => { const k = document.elementFromPoint(e.clientX, e.clientY); return k && k.parentNode === el ? +k.dataset.m : null; };
  el.addEventListener('pointerdown', e => { const m = keyAt(e); if (m == null) return; el.setPointerCapture(e.pointerId); held = m; liveOn(m, 100); });
  el.addEventListener('pointermove', e => { if (held == null) return; const m = keyAt(e); if (m != null && m !== held) { liveOff(held); held = m; liveOn(m, 100); } });
  const up = () => { if (held != null) { liveOff(held); held = null; } };
  el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
}
const QWERTY = { a: 0, w: 1, s: 2, e: 3, d: 4, f: 5, t: 6, g: 7, y: 8, h: 9, u: 10, j: 11, k: 12, o: 13, l: 14, p: 15, ';': 16 };

/* ---------- microphone: tuner, live monitor, capture ---------- */
let mic = null;
async function startMic() {
  if (mic) return true;
  const c = audio();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    const src = c.createMediaStreamSource(stream), an = c.createAnalyser(), sp = c.createScriptProcessor(4096, 1, 1), z = c.createGain();
    an.fftSize = 2048; z.gain.value = 0;
    src.connect(an); src.connect(sp); sp.connect(z); z.connect(c.destination);
    sp.onaudioprocess = e => { if (S.rec && S.rec.voice) S.rec.chunks.push(new Float32Array(e.inputBuffer.getChannelData(0))); };
    mic = { stream, src, an, sp, z, buf: new Float32Array(2048), hist: [], live: null, note: null, cand: null, candN: 0, quiet: 0 };
    $('mic').textContent = 'Stop microphone';
    $('thz').textContent = 'Listening…';
    loop();
    return true;
  } catch (e) {
    status('Microphone blocked or unavailable. Allow mic access in the address bar. The page must be opened from https:// or localhost.');
    return false;
  }
}
function stopMic() {
  if (!mic) return;
  monitorOff();
  mic.stream.getTracks().forEach(t => t.stop());
  mic.sp.onaudioprocess = null;
  [mic.src, mic.an, mic.sp, mic.z].forEach(n => n.disconnect());
  mic = null;
  $('mic').textContent = 'Start microphone';
  $('tnote').textContent = '–'; $('thz').textContent = 'Microphone off'; $('tlevel').style.width = '0';
}
function monitorOff() { if (mic && mic.live) { mic.live.stop(); mic.live = null; } if (mic) mic.note = null; lit.mic = null; refreshLit(); }
function tunerStep() {
  const c = ac;
  mic.an.getFloatTimeDomainData(mic.buf);
  let e = 0;
  for (let i = 0; i < mic.buf.length; i++) e += mic.buf[i] * mic.buf[i];
  const rms = Math.sqrt(e / mic.buf.length);
  $('tlevel').style.width = Math.min(100, rms * 500) + '%';
  let m = 0;
  if (rms > 0.008) {
    const r = P.yin(P.resample(mic.buf, c.sampleRate), P.SR, 0.15);
    if (r.f0 && r.conf > 0.5) m = P.hzToMidi(r.f0);
  }
  mic.hist.push(m); if (mic.hist.length > 3) mic.hist.shift();
  const v = mic.hist.filter(Boolean).sort((a, b) => a - b);
  const mm = v.length >= 2 ? v[v.length >> 1] : 0;
  if (mm) {
    const n = Math.round(mm), cents = Math.round((mm - n) * 100);
    $('tnote').textContent = P.noteName(n);
    $('thz').textContent = `${P.midiToHz(mm).toFixed(1)} Hz · ${cents > 0 ? '+' : ''}${cents} cents`;
    $('tneedle').style.left = (50 + cents) + '%';
  }
  if (S.rec && S.rec.voice) S.trace.push([c.currentTime - S.rec.t0, mm]);
  monitorStep(mm);
}
function monitorStep(mm) {
  const on = $('monitor').checked && S.samples && S.src === 'voice';
  if (!on) { if (mic.live) monitorOff(); return; }
  if (!mm) { if (++mic.quiet > 4 && mic.live) monitorOff(); return; }
  mic.quiet = 0;
  const n = $('snapkey').checked ? P.snapper(S.key, S.scale)(mm) : Math.round(mm);
  if (n !== mic.note) {
    if (n === mic.cand) mic.candN++; else { mic.cand = n; mic.candN = 1; }
    if (mic.candN >= 3 || mic.note == null) {
      const old = mic.live;
      mic.live = I.noteOn(ac, bus.inp, S.inst, S.samples, n, 100);
      if (old) old.stop();
      mic.note = n; mic.cand = null; lit.mic = n; refreshLit();
    }
  } else mic.cand = null;
  if (mic.live && S.expr) mic.live.bend((mm - mic.note) * 100);
}

/* ---------- recording ---------- */
const wait = ms => new Promise(r => setTimeout(r, ms));
async function toggleRec() {
  if (S.rec) return finishRec();
  if (S.counting) { S.counting = false; recBtn(false); status('Recording cancelled'); return; }
  if (S.src === 'file') { toast('Choose Voice or MIDI / keys to record'); return; }
  const c = audio();
  stopPlay(); S.cursor = 0;
  if (S.src === 'voice' && !(await startMic())) return;
  recBtn(true);
  let tStart = c.currentTime + 0.1;
  if ($('countin').checked) {
    S.counting = true;
    for (let i = 0; i < 4; i++) clickAt(c, c.destination, tStart + i * spb(), i === 0);
    for (let i = 0; i < 4; i++) {
      status(`Count-in: ${4 - i}`);
      await wait(Math.max(0, (tStart + i * spb() - c.currentTime) * 1000));
      if (!S.counting) return;
    }
    tStart += 4 * spb();
    await wait(Math.max(0, (tStart - c.currentTime) * 1000 - 5));
    if (!S.counting) return;
    S.counting = false;
  }
  S.rec = { t0: c.currentTime, voice: S.src === 'voice', chunks: [], notes: [], open: {} };
  S.trace = []; S.recEnd = 0; S.sel.clear();
  if (S.click) startMetro(S.rec.t0, 0);
  status(S.rec.voice ? 'Recording. Sing your melody, then press Record again (or R) to finish.' : 'Recording. Play your melody, then press Record again (or R) to finish.');
  info(); loop();
}
function recBtn(on) { $('rec').classList.toggle('on', on); $('rec').querySelector('span').textContent = on ? 'Stop' : 'Record'; }
async function finishRec() {
  const r = S.rec; S.rec = null; stopMetro(); recBtn(false);
  if (r.voice) {
    let len = 0; for (const ch of r.chunks) len += ch.length;
    const x = new Float32Array(len); let o = 0;
    for (const ch of r.chunks) { x.set(ch, o); o += ch.length; }
    S.trace = [];
    if (len < ac.sampleRate * 0.3) { status('That was too short. Try again.'); draw(); info(); return; }
    await analyzeAudio(x, ac.sampleRate, 'your recording', $('keepvoice').checked);
  } else {
    const now = ac.currentTime - r.t0;
    for (const m in r.open) r.notes.push({ start: r.open[m].start, dur: Math.max(0.04, now - r.open[m].start), midi: +m, vel: r.open[m].vel });
    if (!r.notes.length) { status('No notes were played.'); draw(); info(); return; }
    commit();
    S.notes = r.notes.sort((a, b) => a.start - b.start).map(mkNote);
    S.voiceBuf = null; S.peaks = null; $('aisrc').value = 'notes'; aiSrcChanged();
    status(`Recorded ${S.notes.length} notes. Quantize to tighten the timing, or press Play.`);
  }
  S.zoom = 1; roll.scrollLeft = 0; draw(); save();
}
function guessKey(notes) {
  let best = null;
  for (let k = 0; k < 12; k++) for (const sc of ['major', 'minor']) {
    const deg = P.SCALES[sc]; let s = 0;
    for (const n of notes) {
      const pc = ((n.midi - k) % 12 + 12) % 12;
      if (deg.includes(pc)) s += n.dur;
      if (pc === 0) s += n.dur * 0.6;
      if (pc === 7) s += n.dur * 0.2;
    }
    if (!best || s > best.s + 1e-9) best = { k, sc, s };
  }
  return best;
}
async function analyzeAudio(x, sr, label, keep) {
  status('Analysing pitch…');
  await wait(30);
  const trk = P.track(x, sr);
  const notes = P.segment(trk, { snap: $('snapkey').checked ? P.snapper(S.key, S.scale) : undefined });
  if (!notes.length) { status('No clear pitch found. Sing a little louder or closer to the mic, on a vowel like “la”.'); draw(); info(); return false; }
  commit();
  S.notes = notes.map(mkNote); S.sel.clear();
  clearAI(); $('aisrc').value = keep ? 'voice' : 'notes'; aiSrcChanged();
  if (keep) {
    const b = ac.createBuffer(1, x.length, sr); b.copyToChannel(x, 0); S.voiceBuf = b; peaks();
  } else { S.voiceBuf = null; S.peaks = null; }
  const g = guessKey(S.notes);
  S.key = g.k; S.scale = g.sc; $('key').value = g.k; $('scale').value = g.sc;
  status(`Found ${notes.length} notes in ${label}. It sounds like ${P.NAMES[g.k]} ${g.sc}. Pick an instrument and press Play.`);
  return true;
}
function peaks() { S.peaks = peaksOf(S.voiceBuf); }
function peaksOf(buf) {
  const d = buf.getChannelData(0), N = 3000, step = Math.max(1, Math.floor(d.length / N)), out = new Float32Array(Math.ceil(d.length / step));
  let mx = 1e-6;
  for (let i = 0; i < out.length; i++) { let p = 0; for (let j = i * step; j < Math.min(d.length, (i + 1) * step); j++) p = Math.max(p, Math.abs(d[j])); out[i] = p; mx = Math.max(mx, p); }
  for (let i = 0; i < out.length; i++) out[i] /= mx;
  return { data: out, dur: buf.duration };
}
async function loadFile(f) {
  if (!f) return;
  stopPlay();
  status(`Reading ${f.name}…`);
  try {
    const c = audio();
    const b = await c.decodeAudioData(await f.arrayBuffer());
    if (b.duration > 360) { status('That file is over 6 minutes. Trim it to the melody you want and try again.'); return; }
    const x = new Float32Array(b.length);
    for (let ch = 0; ch < b.numberOfChannels; ch++) { const d = b.getChannelData(ch); for (let i = 0; i < x.length; i++) x[i] += d[i] / b.numberOfChannels; }
    if (await analyzeAudio(x, b.sampleRate, f.name, true)) { S.zoom = 1; roll.scrollLeft = 0; draw(); save(); }
  } catch (e) { status("Couldn't read that file. Try WAV or MP3."); }
}

/* ---------- piano roll ---------- */
const roll = $('roll'), cv = $('cv'), g = cv.getContext('2d');
let L = { W: 0, H: 0, pps: 100, lo: 55, hi: 79, rowH: 12, top: 22, total: 8, dpr: 1 };
const PAD = 44, BLACK = [1, 3, 6, 8, 10];
const xOf = t => PAD + t * L.pps, yOf = m => L.top + (L.hi - m) * L.rowH;
function layout() {
  const cw = roll.clientWidth, ch = roll.clientHeight, bar = 4 * spb();
  let end = Math.max(notesEnd(), S.voiceBuf ? S.voiceBuf.duration : 0, S.ai ? S.ai.buf.duration : 0, S.rec ? S.recEnd + bar : 0);
  const total = Math.max(2 * bar, Math.ceil((end + 0.25) / bar) * bar);
  const pps = Math.max((cw - PAD * 2) / total * S.zoom, 24);
  const W = Math.max(cw, Math.ceil(total * pps + PAD * 2));
  let lo = L.lo, hi = L.hi;
  if (!S.drag) {
    const ms = S.notes.map(n => n.midi);
    if (S.rec) { for (const [, m] of S.trace) if (m) ms.push(Math.round(m)); for (const n of S.rec.notes) ms.push(n.midi); for (const m in S.rec.open) ms.push(+m); }
    if (ms.length) { lo = Math.min(...ms) - 3; hi = Math.max(...ms) + 3; } else { lo = 55; hi = 79; }
    while (hi - lo < 18) { lo--; hi++; }
    lo = clamp(lo, 21, 100); hi = clamp(hi, lo + 8, 108);
  }
  const dpr = window.devicePixelRatio || 1;
  if (W !== L.W || ch !== L.H || dpr !== L.dpr) { cv.width = W * dpr; cv.height = ch * dpr; cv.style.width = W + 'px'; }
  L = { W, H: ch, pps, lo, hi, top: 22, rowH: (ch - 22) / (hi - lo + 1), total, dpr };
}
function rr(x, y, w, h, r) { g.beginPath(); if (g.roundRect) g.roundRect(x, y, w, h, r); else g.rect(x, y, w, h); }
function draw() {
  layout();
  const { W, H, rowH, top, total, pps } = L;
  g.setTransform(L.dpr, 0, 0, L.dpr, 0, 0);
  const bgg = g.createLinearGradient(0, 0, 0, H);
  bgg.addColorStop(0, '#120e18'); bgg.addColorStop(1, '#08070b');
  g.fillStyle = bgg; g.fillRect(0, 0, W, H);
  for (let m = L.lo; m <= L.hi; m++) {
    const y = yOf(m);
    if (BLACK.includes(m % 12)) { g.fillStyle = '#131017'; g.fillRect(0, y, W, rowH); }
    if (m % 12 === 0) { g.fillStyle = '#2c2433'; g.fillRect(0, y + rowH - 1, W, 1); }
  }
  // beat grid
  const beat = spb(), gs = S.grid * beat;
  if (gs && gs * pps > 10) { g.fillStyle = '#18141d'; for (let t = 0; t <= total + 1e-6; t += gs) g.fillRect(Math.round(xOf(t)), top, 1, H - top); }
  for (let b = 0; b * beat <= total + 1e-6; b++) { g.fillStyle = b % 4 ? '#221c29' : '#3b3146'; g.fillRect(Math.round(xOf(b * beat)), top, 1, H - top); }
  // ruler
  g.fillStyle = '#17121c'; g.fillRect(0, 0, W, top);
  g.fillStyle = '#b3a7bd'; g.font = '600 11px Inter, sans-serif'; g.textBaseline = 'middle';
  for (let b = 0; b * beat * 4 < total - 1e-6; b++) g.fillText(String(b + 1), xOf(b * beat * 4) + 4, top / 2);
  // waveforms: your voice (aqua) and the AI performance (coral)
  const wave = (p, col, hh, base) => {
    g.fillStyle = col; g.beginPath(); g.moveTo(xOf(0), base);
    const n = p.data.length;
    for (let px = 0; px <= p.dur * pps; px += 2) g.lineTo(PAD + px, base - p.data[Math.min(n - 1, Math.floor(px / (p.dur * pps) * n))] * hh);
    g.lineTo(xOf(p.dur), base); g.closePath(); g.fill();
  };
  const hh = Math.min(40, (H - top) * 0.18);
  if (S.peaks && S.voiceBuf) wave(S.peaks, 'rgba(79,224,198,.14)', hh, H - 2);
  if (S.ai && S.aiPeaks) wave(S.aiPeaks, useAI() ? 'rgba(255,106,77,.22)' : 'rgba(255,106,77,.08)', hh, H - 2);
  // notes
  const showNotes = !S.rec;
  const list = showNotes ? S.notes : [];
  const pos = S.pos;
  const dep = Math.max(2, Math.min(5, rowH * 0.28));   // extrusion depth
  for (const n of list) {
    const x = xOf(n.start), w = Math.max(4, n.dur * pps), y = yOf(n.midi) + 1, h = Math.max(3, rowH - 2 - dep * 0.5), sel = S.sel.has(n.id);
    const on = pos != null && pos >= n.start && pos < n.start + n.dur;
    const top = sel ? ['#ffe39a', '#ffc23d'] : on ? ['#ffd2c4', '#ff8a6c'] : ['#ff9a80', '#ff5a3a'];
    const side = sel ? '#a67a12' : on ? '#d35a3f' : '#9c2e1c';
    g.globalAlpha = 0.7 + 0.3 * n.vel / 127;
    // cast shadow + extruded side
    g.fillStyle = 'rgba(0,0,0,.45)'; rr(x + dep + 1, y + dep + 2, w - 1, h, 3); g.fill();
    g.fillStyle = side; rr(x + dep * 0.6, y + dep * 0.6, w - 1, h, 3); g.fill();
    // top face with light from above-left
    if (on) { g.shadowColor = '#ff6a4d'; g.shadowBlur = 18; }
    const tg = g.createLinearGradient(0, y, 0, y + h); tg.addColorStop(0, top[0]); tg.addColorStop(1, top[1]);
    g.fillStyle = tg; rr(x, y, w - 1, h, 3); g.fill();
    g.shadowBlur = 0;
    g.globalAlpha = 1;
    g.fillStyle = 'rgba(255,255,255,.55)'; g.fillRect(x + 2, y + 1, Math.max(0, w - 5), 1);
    if (w > 30 && rowH >= 13) { g.fillStyle = '#2a0e08'; g.font = `600 ${Math.min(12, rowH - 4)}px Inter, sans-serif`; g.fillText(P.noteName(n.midi), x + 6, y + h / 2 + 0.5); }
  }
  // sung pitch traces
  g.lineWidth = 2; g.lineJoin = 'round'; g.strokeStyle = '#4fe0c6'; g.shadowColor = '#4fe0c6'; g.shadowBlur = 8;
  g.globalAlpha = S.expr ? 0.95 : 0.35;
  for (const n of list) {
    if (!n.curve.length) continue;
    g.beginPath();
    n.curve.forEach(([t, c], i) => { if (t > n.dur) return; const x = xOf(n.start + t), y = L.top + (L.hi - (n.midi + c / 100) + 0.5) * rowH; i ? g.lineTo(x, y) : g.moveTo(x, y); });
    g.stroke();
  }
  g.globalAlpha = 1;
  g.shadowBlur = 0;
  if (S.rec) {
    g.beginPath(); let pen = false;
    for (const [t, m] of S.trace) { if (!m) { pen = false; continue; } const x = xOf(t), y = L.top + (L.hi - m + 0.5) * rowH; pen ? g.lineTo(x, y) : g.moveTo(x, y); pen = true; }
    g.stroke();
    g.fillStyle = '#ff6a4d';
    const now = S.recEnd;
    for (const n of S.rec.notes) { rr(xOf(n.start), yOf(n.midi) + 1, Math.max(3, n.dur * pps), rowH - 2, 3); g.fill(); }
    for (const m in S.rec.open) { const o = S.rec.open[m]; rr(xOf(o.start), yOf(+m) + 1, Math.max(3, (now - o.start) * pps), rowH - 2, 3); g.fill(); }
  }
  // playhead / cursor
  const ph = S.rec ? S.recEnd : S.pos ?? S.cursor;
  const px = Math.round(xOf(ph));
  g.fillStyle = S.rec ? '#ff3b3b' : S.pos != null ? '#f4ede4' : 'rgba(244,237,228,.45)';
  g.fillRect(px, top, 2, H - top);
  g.beginPath(); g.moveTo(px - 6, 4); g.lineTo(px + 7, 4); g.lineTo(px + 1, top - 2); g.closePath(); g.fill();
  // pitch labels pinned to the visible left edge
  const sl = roll.scrollLeft;
  g.font = `600 ${clamp(rowH - 3, 9, 12)}px Inter, sans-serif`;
  for (let m = L.lo; m <= L.hi; m++) {
    if (m % 12 && rowH < 15) continue;
    const t = P.noteName(m), y = yOf(m) + rowH / 2, w = g.measureText(t).width + 8;
    g.fillStyle = 'rgba(11,9,14,.85)'; g.fillRect(sl, y - 8, w, 16);
    g.fillStyle = m % 12 ? '#7d7187' : '#f4ede4'; g.fillText(t, sl + 4, y);
  }
  info();
}
function follow(pos) {
  const x = xOf(pos), cw = roll.clientWidth;
  if (x > roll.scrollLeft + cw * 0.85 || x < roll.scrollLeft) roll.scrollLeft = x - cw * 0.15;
}

function pt(e) { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
function hit(x, y) {
  for (let i = S.notes.length - 1; i >= 0; i--) {
    const n = S.notes[i], x0 = xOf(n.start), x1 = x0 + Math.max(3, n.dur * L.pps), y0 = yOf(n.midi);
    if (x >= x0 && x <= x1 + 2 && y >= y0 && y <= y0 + L.rowH) return { n, edge: x1 - x < 8 && x1 - x0 > 14 };
  }
  return null;
}
cv.addEventListener('pointerdown', e => {
  if (S.rec) return;
  const { x, y } = pt(e);
  if (y < L.top) { S.cursor = Math.max(0, (x - PAD) / L.pps); if (S.playing) play(S.cursor); draw(); clock(S.cursor); return; }
  const h = hit(x, y);
  cv.setPointerCapture(e.pointerId);
  if (!h) { if (!e.shiftKey) S.sel.clear(); S.drag = { mode: 'pan', cx: e.clientX, sl: roll.scrollLeft }; draw(); return; }
  if (e.shiftKey) { S.sel.has(h.n.id) ? S.sel.delete(h.n.id) : S.sel.add(h.n.id); draw(); return; }
  if (!S.sel.has(h.n.id)) { S.sel.clear(); S.sel.add(h.n.id); }
  const orig = new Map();
  for (const n of S.notes) if (S.sel.has(n.id)) orig.set(n.id, { start: n.start, dur: n.dur, midi: n.midi });
  S.drag = { mode: h.edge ? 'size' : 'move', x0: x, y0: y, anchor: h.n, before: snap(), orig, moved: false, dm: 0 };
  audition(h.n.midi);
  draw();
});
cv.addEventListener('pointermove', e => {
  const d = S.drag, { x, y } = pt(e);
  if (!d) { const h = !S.rec && y >= L.top && hit(x, y); cv.style.cursor = h ? (h.edge ? 'ew-resize' : 'grab') : y < L.top ? 'pointer' : 'default'; return; }
  if (d.mode === 'pan') { roll.scrollLeft = d.sl - (e.clientX - d.cx); return; }
  const dt = (x - d.x0) / L.pps, dm = Math.round((d.y0 - y) / L.rowH), gs = S.grid * spb();
  if (Math.abs(x - d.x0) > 3 || dm) d.moved = true;
  if (!d.moved) return;
  if (d.mode === 'move') {
    const o = d.orig.get(d.anchor.id);
    let ns = o.start + dt; if (gs) ns = Math.round(ns / gs) * gs;
    let shift = ns - o.start;
    for (const v of d.orig.values()) shift = Math.max(shift, -v.start);
    for (const [id, v] of d.orig) { const n = byId(id); n.start = +(v.start + shift).toFixed(4); n.midi = clamp(v.midi + dm, 21, 108); }
    if (dm !== d.dm) { d.dm = dm; audition(d.anchor.midi, 0.25); }
  } else {
    for (const [id, v] of d.orig) { const n = byId(id); let end = v.start + v.dur + dt; if (gs) end = Math.round(end / gs) * gs; n.dur = +Math.max(gs || 0.05, end - v.start).toFixed(4); }
  }
  draw();
});
const endDrag = () => {
  const d = S.drag; S.drag = null;
  if (d && d.mode !== 'pan' && d.moved) { S.undo.push(d.before); S.redo = []; S.notes.sort((a, b) => a.start - b.start); save(); }
  draw();
};
cv.addEventListener('pointerup', endDrag); cv.addEventListener('pointercancel', endDrag);
cv.addEventListener('dblclick', e => {
  const { x, y } = pt(e);
  if (S.rec || y < L.top || hit(x, y)) return;
  const gs = S.grid * spb() || spb() / 2, t = Math.max(0, Math.floor((x - PAD) / L.pps / gs) * gs), m = L.hi - Math.floor((y - L.top) / L.rowH);
  commit();
  const n = mkNote({ start: +t.toFixed(4), dur: +gs.toFixed(4), midi: m, vel: 96 });
  S.notes.push(n); S.notes.sort((a, b) => a.start - b.start);
  S.sel = new Set([n.id]); audition(m); save(); draw();
});
roll.addEventListener('scroll', () => draw());
roll.addEventListener('wheel', e => { if (!e.ctrlKey && !e.metaKey) return; e.preventDefault(); zoom(e.deltaY < 0 ? 1.25 : 0.8); }, { passive: false });
function zoom(f) { const c = (roll.scrollLeft + roll.clientWidth / 2) / L.W; S.zoom = clamp(S.zoom * f, 1, 16); draw(); roll.scrollLeft = c * L.W - roll.clientWidth / 2; draw(); }

/* ---------- frame loop ---------- */
let raf = 0;
function loop() { if (!raf) raf = requestAnimationFrame(frame); }
function frame() {
  raf = 0;
  if (mic) tunerStep();
  if (S.playing) {
    const p = S.playing, bar = 4 * spb();
    const pos = Math.max(p.from, p.from + ac.currentTime - p.t0);
    const stopAt = S.loop ? Math.max(bar, Math.ceil(p.end / bar - 1e-6) * bar) : p.end + 0.2;
    if (pos >= stopAt) {
      if (S.loop) play(0); else { stopPlay(); S.cursor = 0; draw(); clock(0); }
    } else {
      S.pos = pos;
      const on = new Set();
      for (const n of S.notes) if (pos >= n.start && pos < n.start + n.dur) on.add(n.midi);
      if ([...on].join() !== [...lit.play].join()) { lit.play = on; refreshLit(); }
      follow(pos); draw(); clock(pos);
    }
  }
  if (S.rec) { S.recEnd = ac.currentTime - S.rec.t0; follow(S.recEnd); draw(); clock(S.recEnd); }
  if (mic || S.playing || S.rec) loop();
}

/* ---------- editing tools ---------- */
function transpose(k) {
  const ts = targets(); if (!ts.length) return;
  commit(); for (const n of ts) n.midi = clamp(n.midi + k, 21, 108);
  if (ts.length === 1) audition(ts[0].midi, 0.3);
  save(); draw();
}
function quantize() {
  const gs = S.grid * spb(); if (!gs) return toast('Choose a grid first (1/8 is a good start)');
  const ts = targets(); if (!ts.length) return;
  commit();
  for (const n of ts) {
    const s = Math.round(n.start / gs) * gs;
    let e = Math.round((n.start + n.dur) / gs) * gs; if (e <= s) e = s + gs;
    n.start = +s.toFixed(4); n.dur = +(e - s).toFixed(4);
  }
  // Remove exact overlaps on the same pitch created by snapping.
  S.notes.sort((a, b) => a.start - b.start || a.midi - b.midi);
  S.notes = S.notes.filter((n, i, a) => !(i && a[i - 1].start === n.start && a[i - 1].midi === n.midi));
  save(); draw(); toast(`Quantized ${ts.length} notes to ${$('grid').selectedOptions[0].text}`);
}
function correct() {
  const ts = targets(); if (!ts.length) return;
  const f = P.snapper(S.key, S.scale);
  let moved = 0;
  commit();
  for (const n of ts) { const m = f(n.midi); if (m !== n.midi) { n.midi = m; moved++; } }
  save(); draw();
  toast(moved ? `Moved ${moved} note${moved === 1 ? '' : 's'} into ${P.NAMES[S.key]} ${S.scale}` : `Everything is already in ${P.NAMES[S.key]} ${S.scale}`);
}
function del() { if (!S.sel.size) return; commit(); S.notes = S.notes.filter(n => !S.sel.has(n.id)); S.sel.clear(); save(); draw(); }

/* ---------- export ---------- */
function exportMidi() {
  if (!S.notes.length) return toast('Nothing to export yet');
  X.download(X.midiFile(S.notes, { bpm: S.bpm, program: S.inst.program, name: 'Ace Melody Master', bends: S.expr }), 'melody.mid');
  toast('Saved melody.mid');
}
async function exportWav() {
  if (!S.notes.length && !useAI()) return toast('Nothing to export yet');
  if (!S.samples && !useAI()) return toast('The instrument is still loading');
  toast('Rendering audio…');
  const sr = 44100, len = endTime() + 2.5;
  const oc = new OfflineAudioContext(2, Math.ceil(len * sr), sr), b = chain(oc);
  if (useAI()) {
    const s = oc.createBufferSource(); s.buffer = S.ai.buf; s.connect(b.ai); s.start(0.05);
    if (layerOn()) playNotes(oc, b.layer, 0.05, 0, 12 * S.ai.oct);
  }
  else playNotes(oc, b.inp, 0.05, 0);
  if (S.voiceBuf && +$('vox').value > 0) { const s = oc.createBufferSource(); s.buffer = S.voiceBuf; s.connect(b.vox); s.start(0.05); }
  const out = await oc.startRendering();
  const nm = useAI() ? `melody-ai-${S.ai.model}.wav` : 'melody.wav';
  X.download(X.wav(out), nm);
  toast('Saved ' + nm);
}

/* ---------- sample melody (shown on first visit) ---------- */
function demo() {
  const beat = 60 / 96;
  const tune = [[0, .5, 67], [.5, .5, 69], [1, 1, 72], [2, .5, 71], [2.5, .5, 69], [3, 1, 67], [4, .75, 64], [4.75, .25, 65], [5, 1, 67], [6, 2, 69],
    [8, .5, 72], [8.5, .5, 74], [9, 1, 76], [10, .5, 74], [10.5, .5, 72], [11, 1, 69], [12, .5, 67], [12.5, .5, 69], [13, .5, 72], [13.5, .5, 71], [14, 2, 72]];
  return tune.map(([b, l, m], i) => {
    const dur = l * beat * 0.94, curve = [];
    const leap = i && Math.abs(m - tune[i - 1][2]) >= 3;
    for (let t = 0; t <= dur; t += 0.02) {
      let c = leap && t < 0.09 ? -70 * (1 - t / 0.09) : 0;
      if (dur > 0.6 && t > 0.25) c += 28 * Math.min(1, (t - 0.25) / 0.3) * Math.sin(2 * Math.PI * 5.4 * t);
      curve.push([+t.toFixed(3), Math.round(c)]);
    }
    return { start: +(b * beat).toFixed(3), dur: +dur.toFixed(3), midi: m, vel: 84 + (i % 4 === 0 ? 20 : 0), curve };
  });
}

/* ---------- AI tone transfer ---------- */
const A = window.AITone;
function renderAIModels() {
  const mi = I.LIST.find(i => i.id === LAYER[S.aiModel]);
  $('laylabel').textContent = mi ? mi.label.toLowerCase() : 'instrument';
  $('aistylewrap').style.display = S.aiModel === 'sarangi' ? '' : 'none';
  $('aimodels').innerHTML = A.MODELS.map(m => `<button class="aimodel" style="--c:${m.c}" data-id="${m.id}" aria-pressed="${m.id === S.aiModel}"><b>${m.label}</b><small>${m.note}</small></button>`).join('');
}
function aiSrcChanged() {
  aiBadge();
}
function clearAI() { S.ai = null; S.aiPeaks = null; $('airesult').hidden = true; aiBadge(); }
function aiBadge() {
  const b = $('aibadge');
  if (!b) return;
  let msg = '';
  if (S.ai && S.ai.src === 'notes' && S.ai.stamp !== snap()) msg = 'Notes changed: transform again';
  else if (S.ai && (S.ai.model !== S.aiModel || S.ai.src !== $('aisrc').value)) msg = 'Settings changed: transform again';
  else if (S.ai) msg = `${A.label(S.ai.model)} ready`;
  b.hidden = !msg; b.textContent = msg;
}
let aiBusy = false;
async function aiGo() {
  if (aiBusy) return;
  const src = $('aisrc').value;
  if (src === 'voice' && !S.voiceBuf) { toast('Record or upload your voice first, or choose “Notes on the roll”'); return; }
  if (src === 'notes' && !S.notes.length) { toast('There are no notes yet'); return; }
  const c = audio();
  stopPlay();
  aiBusy = true; $('aigo').disabled = true; $('aiprog').hidden = false;
  const say = t => { $('aistat').textContent = t; };
  try {
    say('Reading your performance…');
    await wait(30);
    const raw = src === 'voice'
      ? A.fromAudio(S.voiceBuf.getChannelData(0), S.voiceBuf.sampleRate)
      : S.aiModel === 'sarangi' ? window.SarangiAI.perform(S.notes, { expr: S.expr })   // meend, kan, andolan and bowing for written notes
      : A.fromNotes(S.notes, { expr: S.expr });
    const feats = A.shape(raw, { snap: P.snapper(S.key, S.scale), glide: 1 - $('aitune').value / 100, vibrato: $('aivib').value / 100, dynamics: $('aidyn').value / 100 });
    const oct = $('aioct').value;
    const r = await A.render(S.aiModel, feats, { octave: oct === 'auto' ? 'auto' : +oct, style: $('aistyle').checked, onStatus: say });
    const data = r.data instanceof Float32Array ? r.data : Float32Array.from(r.data);
    const buf = c.createBuffer(1, data.length, r.sampleRate);
    buf.copyToChannel(data, 0);
    S.ai = { buf, model: S.aiModel, src, stamp: src === 'notes' ? snap() : null, oct: r.oct || 0 };
    mix();
    // Hybrid: put the matching real instrument recording in the rack, so it can play under the AI.
    const mi = I.LIST.find(i => i.id === LAYER[S.aiModel]);
    if ($('ailayon').checked && mi && S.inst.id !== mi.id) { say(`Loading the recorded ${mi.label.toLowerCase()} to layer underneath…`); await pickInst(mi, true); }
    if ($('ailayon').checked && mi && S.inst.id !== mi.id) toast(`Couldn't load the recorded ${mi.label.toLowerCase()}, so the AI plays alone`);
    S.aiPeaks = peaksOf(buf);
    $('airesult').hidden = false; $('aiuse').checked = true;
    status(`Your part is now played by the AI ${A.label(S.aiModel).toLowerCase()}. Raise “My voice” to compare.`);
    draw(); aiBadge();
    S.cursor = 0; play(0);
  } catch (e) {
    console.error(e);
    status(/fetch|load|network/i.test(String(e)) ? 'Could not download the AI engine or model. Check your internet connection and try again.' : `The AI render failed: ${e.message || e}. A browser with WebGL (Chrome, Edge, Safari) works best.`);
  } finally {
    aiBusy = false; $('aigo').disabled = false; $('aiprog').hidden = true;
  }
}

/* ---------- wiring ---------- */
$('aimodels').onclick = e => { const b = e.target.closest('.aimodel'); if (!b) return; S.aiModel = b.dataset.id; renderAIModels(); aiBadge(); };
$('aigo').onclick = aiGo;
$('aisrc').onchange = aiSrcChanged;
$('aioct').onchange = aiBadge;
$('aiuse').onchange = () => { if (S.playing) play(S.pos); draw(); };
$('aitune').oninput = $('aivib').oninput = $('aidyn').oninput = () => { mix(); if (S.ai) { $('aibadge').hidden = false; $('aibadge').textContent = 'Settings changed: transform again'; } };
$('ailvl').oninput = $('aiair').oninput = $('ailay').oninput = () => mix();
$('ailayon').onchange = () => { if (S.playing) play(S.pos); };
$('aistyle').onchange = () => { if (S.ai) { $('aibadge').hidden = false; $('aibadge').textContent = 'Settings changed: transform again'; } };
$('key').innerHTML = P.NAMES.map((n, i) => `<option value="${i}">${n}</option>`).join('');
$('scale').innerHTML = Object.keys(P.SCALES).map(s => `<option value="${s}">${s[0].toUpperCase() + s.slice(1)}</option>`).join('');

$('rec').onclick = toggleRec;
$('play').onclick = () => S.playing ? pause() : play();
$('stop').onclick = () => { stopPlay(); S.cursor = 0; roll.scrollLeft = 0; draw(); clock(0); };
$('loop').onclick = () => { S.loop = !S.loop; $('loop').setAttribute('aria-pressed', S.loop); };
$('click').onclick = () => { S.click = !S.click; $('click').setAttribute('aria-pressed', S.click); if (S.playing) play(S.pos); };
$('bpm').onchange = () => { S.bpm = clamp(+$('bpm').value || 96, 40, 240); $('bpm').value = S.bpm; if (S.playing) play(S.pos); save(); draw(); };
$('mic').onclick = () => mic ? stopMic() : startMic();
$('expr').onchange = () => { S.expr = $('expr').checked; save(); draw(); };
$('key').onchange = () => { S.key = +$('key').value; save(); };
$('scale').onchange = () => { S.scale = $('scale').value; save(); };
$('grid').onchange = () => { S.grid = +$('grid').value; save(); draw(); };
$('quant').onclick = quantize;
$('correct').onclick = correct;
$('up1').onclick = () => transpose(1); $('dn1').onclick = () => transpose(-1);
$('up12').onclick = () => transpose(12); $('dn12').onclick = () => transpose(-12);
$('undo').onclick = undo; $('redo').onclick = redo; $('del').onclick = del;
$('clear').onclick = () => { if (!S.notes.length) return; commit(); S.notes = []; S.sel.clear(); S.voiceBuf = null; S.peaks = null; S.cursor = 0; stopPlay(); save(); draw(); status('Cleared. Undo brings the notes back.'); };
$('zin').onclick = () => zoom(1.5); $('zout').onclick = () => zoom(1 / 1.5);
for (const id of ['vol', 'verb', 'vox']) $(id).oninput = () => mix();
$('xmid').onclick = exportMidi; $('xwav').onclick = exportWav;
$('packdir').onclick = () => $('packdirf').click();
$('packzip').onclick = () => $('packzipf').click();
$('packdirf').onchange = e => { const f = e.target.files; if (f.length) loadPacks(PK.fromFiles(f), 'the folder'); e.target.value = ''; };
$('packzipf').onchange = async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  if (!window.DecompressionStream) return toast('This browser cannot open .zip files. Unzip it and pick the folder instead.');
  try { loadPacks(await PK.unzip(f), f.name); } catch (err) { $('ilog').textContent = `Couldn't open ${f.name}: ${err.message}`; }
};
$('insts').onclick = e => { const b = e.target.closest('.inst'); if (b) pickInst(I.LIST.find(i => i.id === b.dataset.id)); };
document.querySelectorAll('.seg button').forEach(b => b.onclick = () => {
  S.src = b.dataset.src;
  document.querySelectorAll('.seg button').forEach(x => x.setAttribute('aria-pressed', x === b));
  for (const s of ['voice', 'midi', 'file']) $('src-' + s).hidden = s !== S.src;
  if (S.src !== 'voice') monitorOff();
  if (S.src === 'midi') initMidi();
});
$('file').onchange = e => { loadFile(e.target.files[0]); e.target.value = ''; };
{
  const d = $('drop');
  d.addEventListener('dragover', e => { e.preventDefault(); d.classList.add('over'); });
  d.addEventListener('dragleave', () => d.classList.remove('over'));
  d.addEventListener('drop', e => { e.preventDefault(); d.classList.remove('over'); loadFile(e.dataTransfer.files[0]); });
}

const down = new Set();
document.addEventListener('keydown', e => {
  const tag = e.target.tagName;
  if (tag === 'INPUT' && e.target.type !== 'checkbox' && e.target.type !== 'range' || tag === 'SELECT') return;
  const k = e.key.toLowerCase(), mod = e.ctrlKey || e.metaKey;
  if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (mod && k === 'y') { e.preventDefault(); redo(); return; }
  if (mod && k === 'a') { e.preventDefault(); S.sel = new Set(S.notes.map(n => n.id)); draw(); return; }
  if (mod || e.altKey) return;
  if (k === ' ') { e.preventDefault(); S.playing ? pause() : play(); return; }
  if (k === 'r' && !e.repeat) { toggleRec(); return; }
  if (k === 'delete' || k === 'backspace') { e.preventDefault(); del(); return; }
  if (k === 'arrowup' || k === 'arrowdown') { if (!S.sel.size) return; e.preventDefault(); transpose((k === 'arrowup' ? 1 : -1) * (e.shiftKey ? 12 : 1)); return; }
  if (k === 'escape') { S.sel.clear(); draw(); return; }
  if (k === 'z' || k === 'x') { S.kbo = clamp(S.kbo + (k === 'x' ? 1 : -1), -3, 3); renderKeys(); toast(`Keyboard from ${P.noteName(60 + 12 * S.kbo)}`); return; }
  if (k in QWERTY && !e.repeat) { const m = 60 + 12 * S.kbo + QWERTY[k]; down.add(k + ':' + m); liveOn(m, 100); }
});
document.addEventListener('keyup', e => {
  const k = e.key.toLowerCase();
  for (const v of [...down]) if (v.startsWith(k + ':')) { down.delete(v); liveOff(+v.split(':')[1]); }
});
window.addEventListener('blur', () => { for (const v of down) liveOff(+v.split(':')[1]); down.clear(); });

const ro = new ResizeObserver(() => { renderKeys(); draw(); });
ro.observe(roll);

/* ---------- boot ---------- */
let saved = null;
try { saved = JSON.parse(localStorage.getItem('amm') || 'null'); } catch (e) {}
if (saved && saved.notes) {
  S.notes = saved.notes.map(mkNote);
  S.bpm = saved.bpm || 96; S.key = saved.key ?? 0; S.scale = saved.scale || 'major'; S.grid = saved.grid ?? 0.5; S.expr = saved.expr ?? true;
  S.inst = I.LIST.find(i => i.id === saved.inst) || I.LIST[0];
  status(S.notes.length ? 'Welcome back. Your last melody is loaded.' : '');
} else {
  S.notes = demo().map(mkNote);
  status('A sample melody is loaded so you can hear it. Record your own to replace it.');
}
$('bpm').value = S.bpm; $('key').value = S.key; $('scale').value = S.scale; $('grid').value = String(S.grid); $('expr').checked = S.expr;
if ($('grid').value === '') $('grid').value = '0.5';
renderInsts(); renderAIModels(); $('aisrc').value = 'notes'; aiSrcChanged(); renderKeys(); mix(); playBtn(); draw(); clock(0);
pickInst(S.inst, true);
}

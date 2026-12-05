# Ace Melody Master

Sing, hum, or play a melody, then hear it on real instruments. A browser app in the spirit of vocal-to-MIDI tools.

## What it does

- **AI voice → instrument (like ACE Studio).** Your sung performance is re-played by an AI violin, flute, trumpet or tenor sax. These are Google Magenta's DDSP models, running in the browser on your GPU. Every slide, swell, breath and vibrato carries over, because the model re-synthesises the whole performance instead of triggering samples. ACE-style controls: Pitch fix (tunes the melody to the key and keeps your vibrato), Vibrato (0–200%), Dynamics (0–200%) and Octave. **Air** adds back the high-frequency bow and string sheen the 16 kHz models lack, and **Layer** plays the matching real recorded instrument quietly underneath for true timbre. It can also perform the notes on the roll (from MIDI or edits).

- **Sarangi (our own model, offline).** The fifth AI instrument is a Sarangi trained on our own recordings. It runs on the device, with no internet and no GPU: a small network turns the pitch and loudness curves into 120 harmonics and bow noise at 48 kHz, the learned body-and-room tail is added, and a quiet layer of real bow grain from the recorded notes sits underneath. The model files are in `models/sarangi/`.

- **Sound packs (legato sample engine).** Load your own instrument folder or `.zip` (a `map.json`, a `Presets/` folder and a `Samples/` folder of WAVs). Notes play one at a time: each new note glides in from the last one while the two samples cross-fade, so phrases connect like a real bowed or blown instrument. Your sung vibrato and slides drive the pitch on top. Glide time, cross-fade, envelope and level come from the preset, and short notes use staccato samples when the pack has them (`<Name> Stc <note>.wav`). The files are read in your browser and never uploaded.
- **Voice → notes.** Record with the mic (or drop in a vocal recording). YIN pitch tracking turns your voice into notes on a piano roll. It keeps your slides and vibrato as a pitch curve.
- **Live monitor.** Hear the chosen instrument follow your voice in real time while you sing (use headphones).
- **MIDI / keys.** Play a USB MIDI keyboard (Chrome/Edge), your computer keys (`A`–`K`, `W E T Y U`, `Z`/`X` for octave), or the on-screen keyboard.
- **24 instruments.** Piano, violin, cello, strings, flute, sax, trumpet, guitar, sitar, shehnai, choir and more, from the FluidR3 General MIDI soundfont, loaded on demand. Three built-in synths work offline.
- **Edit.** Drag notes to move them, drag the right edge to resize, double-click to add. Transpose, quantize (1/4, 1/8, 1/16, triplets), fix to key (major, minor, pentatonic, blues, dorian, Bhairav, Yaman…), undo/redo. The key is detected automatically.
- **Compare.** Blend your original voice with the instrument ("My voice" slider).
- **Export.** Standard MIDI file (with pitch bend for vocal expression) for ACE Studio, FL Studio, Ableton, Logic and others, or a rendered WAV.

## Run it

The microphone only works on `https://` or `localhost`, so serve the folder:

```bash
python3 -m http.server 8000
# open http://localhost:8000
```

Or enable GitHub Pages for this repo (Settings → Pages → deploy from branch) and open the Pages URL.

The instrument samples download from `gleitz.github.io` the first time you pick each instrument. The AI models (~0.4 MB each) download from Google's Magenta storage the first time you use each one. Both need internet. The AI runs fastest in Chrome, Edge or Safari with hardware graphics.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | Layout and styles |
| `js/pitch.js` | YIN pitch detection, note segmentation, scales (also runs in Node for tests) |
| `js/packs.js` | Sound-pack reader (folder or .zip) and legato engine: glide, cross-fade, loops, pitch curves |
| `js/instruments.js` | Soundfont loader and sampler, synths, reverb |
| `js/export.js` | MIDI file writer, WAV encoder |
| `js/ai.js` | AI tone transfer: feature extraction, expression shaping, DDSP inference |
| `js/sarangi.js` | Our own Sarangi model: network, harmonic and bow-noise synthesis, real bow-grain layer |
| `models/sarangi/` | Sarangi model weights, learned tail and bow-grain loops |
| `vendor/tf.min.js` | TensorFlow.js 2.7.0 (Apache-2.0), loaded only when you use the AI |
| `js/app.js` | Recording, live monitor, piano roll editor, playback, export |

## Tips for clean results

Sing one note at a time, on "la", "da" or "doo", close to the mic, in a quiet room. A dry solo vocal works much better than a mixed song.

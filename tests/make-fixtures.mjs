// Builds deterministic test audio from tests/assets/speech.wav (a local TTS clip):
//   music.wav  — 24 s of synthesized stereo instrumental
//   mix.wav    — music + speech at 0 dB SNR, speech starting at 0.8 s
//   meta.json  — alignment and level facts used by the end-to-end test
// Usage: node tests/make-fixtures.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = path.join(HERE, 'assets');
const SR = 48000;
const DURATION = 24;
const LEAD = 0.8;
const SNR_DB = 0; // music RMS equals speech RMS

function readWavMono(file) {
  const buf = fs.readFileSync(file);
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error(`${file} is not a WAV file`);
  }
  let pos = 12;
  let fmt = null;
  let data = null;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === 'fmt ') {
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      data = buf.subarray(body, body + size);
    }
    pos = body + size + (size % 2);
  }
  if (!fmt || !data) throw new Error(`${file}: missing fmt/data chunk`);
  if (fmt.format !== 1 || fmt.bits !== 16) throw new Error(`${file}: expected 16-bit PCM`);
  if (fmt.sampleRate !== SR) throw new Error(`${file}: expected ${SR} Hz, got ${fmt.sampleRate}`);
  const frames = data.length / (2 * fmt.channels);
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < fmt.channels; c++) sum += data.readInt16LE((i * fmt.channels + c) * 2) / 32768;
    mono[i] = sum / fmt.channels;
  }
  return mono;
}

function writeWav(file, left, right) {
  const channels = right ? 2 : 1;
  const frames = left.length;
  const data = Buffer.alloc(frames * channels * 2);
  for (let i = 0; i < frames; i++) {
    data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(left[i] * 32767))), i * channels * 2);
    if (right) data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(right[i] * 32767))), (i * channels + 1) * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(SR, 24);
  header.writeUInt32LE(SR * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([header, data]));
  return { frames, channels };
}

const rms = (arr, from = 0, to = arr.length) => {
  let sum = 0;
  for (let i = from; i < to; i++) sum += arr[i] * arr[i];
  return Math.sqrt(sum / Math.max(1, to - from));
};
const db = (x) => 20 * Math.log10(x + 1e-12);
const midi = (n) => 440 * 2 ** ((n - 69) / 12);

// ── Synthesize an instrumental loop ─────────────────────────────────────────
function makeMusic() {
  const N = DURATION * SR;
  const L = new Float32Array(N);
  const R = new Float32Array(N);
  const add = (i, l, r, pan = 0) => {
    if (i < 0 || i >= N) return;
    const gl = pan <= 0 ? 1 : 1 - pan;
    const gr = pan >= 0 ? 1 : 1 + pan;
    L[i] += l * gl;
    R[i] += r * gr;
  };

  // Am | F | C | G, 2 seconds each, at 120 BPM.
  const chords = [
    { root: 45, notes: [57, 60, 64, 69] }, // A2, A3 C4 E4 A4
    { root: 41, notes: [57, 60, 65, 69] }, // F2, A3 C4 F4 A4
    { root: 48, notes: [55, 60, 64, 67] }, // C3, G3 C4 E4 G4
    { root: 43, notes: [55, 59, 62, 67] }, // G2, G3 B3 D4 G4
  ];
  const barLen = 2.0;

  for (let bar = 0; bar * barLen < DURATION; bar++) {
    const chord = chords[bar % chords.length];
    const barStart = bar * barLen;

    // Warm pad, slightly detuned between ears.
    for (const note of chord.notes) {
      const f = midi(note);
      const start = Math.round(barStart * SR);
      const len = Math.min(N - start, Math.round((barLen + 0.25) * SR));
      for (let i = 0; i < len; i++) {
        const t = i / SR;
        const env = Math.min(1, t / 0.25) * Math.min(1, Math.max(0, (barLen + 0.25 - t) / 0.35));
        const sig = (x, detune) => {
          const p = 2 * Math.PI * f * detune * (i / SR);
          return (Math.sin(p) + 0.28 * Math.sin(2 * p) + 0.1 * Math.sin(3 * p)) * 0.045 * env;
        };
        L[start + i] += sig(0, 0.9985);
        R[start + i] += sig(0, 1.0015);
      }
    }

    // Plucked arpeggio, 8th notes, bouncing across the stereo field.
    const pattern = [0, 2, 1, 3, 2, 1, 3, 2];
    for (let step = 0; step < 8; step++) {
      const t0 = barStart + step * 0.25;
      const start = Math.round(t0 * SR);
      const note = chord.notes[pattern[step]] + 12;
      const f = midi(note);
      const len = Math.min(N - start, Math.round(0.4 * SR));
      const pan = step % 2 ? 0.45 : -0.45;
      for (let i = 0; i < len; i++) {
        const t = i / SR;
        const env = Math.min(1, t / 0.004) * Math.exp(-t / 0.11);
        const p = 2 * Math.PI * f * t;
        const sig = (Math.sin(p) + 0.35 * Math.sin(2 * p) + 0.12 * Math.sin(3 * p)) * 0.085 * env;
        add(start + i, sig, sig, pan);
      }
    }

    // Bass: one note per beat.
    for (let beat = 0; beat < 4; beat++) {
      const start = Math.round((barStart + beat * 0.5) * SR);
      const f = midi(chord.root);
      const len = Math.min(N - start, Math.round(0.46 * SR));
      for (let i = 0; i < len; i++) {
        const t = i / SR;
        const env = Math.min(1, t / 0.012) * Math.exp(-t / 0.26);
        const p = 2 * Math.PI * f * t;
        const sig = (Math.sin(p) + 0.22 * Math.sin(2 * p) + 0.08 * Math.sin(3 * p)) * 0.16 * env;
        add(start + i, sig, sig, 0);
      }
    }

    // Kick on beats 1 and 3.
    for (const beat of [0, 2]) {
      const start = Math.round((barStart + beat * 0.5) * SR);
      const len = Math.min(N - start, Math.round(0.28 * SR));
      let phase = 0;
      for (let i = 0; i < len; i++) {
        const t = i / SR;
        const f = 46 + 90 * Math.exp(-t / 0.035);
        phase += (2 * Math.PI * f) / SR;
        const env = Math.exp(-t / 0.075);
        const sig = Math.sin(phase) * 0.42 * env;
        add(start + i, sig, sig, 0);
      }
    }

    // Snare / clap on beats 2 and 4.
    let seed = 12345 + bar * 7;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return (seed / 0xFFFFFFFF) * 2 - 1;
    };
    for (const beat of [1, 3]) {
      const start = Math.round((barStart + beat * 0.5) * SR);
      const len = Math.min(N - start, Math.round(0.2 * SR));
      let prev = 0;
      for (let i = 0; i < len; i++) {
        const t = i / SR;
        const n = rand();
        const hp = n - prev; // crude high-pass
        prev = n;
        const env = Math.exp(-t / 0.055);
        const sig = (hp * 0.085 + Math.sin(2 * Math.PI * 185 * t) * 0.06) * env;
        add(start + i, sig, sig, 0.1);
      }
    }

    // Closed hats on 8ths, accents on off-beats.
    for (let step = 0; step < 8; step++) {
      const start = Math.round((barStart + step * 0.25) * SR);
      const len = Math.min(N - start, Math.round(0.06 * SR));
      let prev = 0;
      for (let i = 0; i < len; i++) {
        const t = i / SR;
        const n = rand();
        const hp = n - prev;
        prev = n;
        const env = Math.exp(-t / 0.012);
        const sig = hp * 0.035 * env * (step % 2 ? 1.15 : 0.8);
        add(start + i, sig, sig, step % 2 ? 0.3 : -0.3);
      }
    }
  }

  // Gentle fade in/out and bounded peak.
  for (let i = 0; i < N; i++) {
    const t = i / SR;
    const fade = Math.min(1, t / 0.15) * Math.min(1, Math.max(0, (DURATION - t) / 0.4));
    L[i] = Math.tanh(L[i] * 1.15) * fade;
    R[i] = Math.tanh(R[i] * 1.15) * fade;
  }
  return { L, R };
}

// ── Assemble stems and mix ──────────────────────────────────────────────────
const speechIn = readWavMono(path.join(ASSETS, 'speech_source.wav'));
const speechDur = speechIn.length / SR;
const totalFrames = DURATION * SR;
const speechStartFrame = Math.round(LEAD * SR);

// Normalize speech to -20 dBFS RMS over its active part.
let speechSum = 0;
for (let i = 0; i < speechIn.length; i++) speechSum += speechIn[i] * speechIn[i];
const speechRmsRaw = Math.sqrt(speechSum / speechIn.length);
const speechGain = 10 ** (-20 / 20) / speechRmsRaw;
const speechDry = new Float32Array(speechIn.length);
for (let i = 0; i < speechIn.length; i++) speechDry[i] = speechIn[i] * speechGain;

const speechStemL = new Float32Array(totalFrames);
const speechStemR = new Float32Array(totalFrames);
for (let i = 0; i < speechDry.length; i++) {
  const at = speechStartFrame + i;
  if (at < totalFrames) {
    speechStemL[at] = speechDry[i];
    speechStemR[at] = speechDry[i];
  }
}

const music = makeMusic();
const musicRawRms = Math.sqrt((rms(music.L) ** 2 + rms(music.R) ** 2) / 2);
const speechRms = rms(speechStemL, speechStartFrame, speechStartFrame + speechDry.length);
const musicGain = (speechRms / 10 ** (SNR_DB / 20)) / musicRawRms;
for (let i = 0; i < totalFrames; i++) {
  music.L[i] *= musicGain;
  music.R[i] *= musicGain;
}

// If the sum exceeds the ceiling, trim both stems together so SNR is unchanged.
const mixL = new Float32Array(totalFrames);
const mixR = new Float32Array(totalFrames);
let peak = 0;
for (let i = 0; i < totalFrames; i++) {
  mixL[i] = speechStemL[i] + music.L[i];
  mixR[i] = speechStemR[i] + music.R[i];
  peak = Math.max(peak, Math.abs(mixL[i]), Math.abs(mixR[i]));
}
const trim = peak > 0.94 ? 0.94 / peak : 1;
for (let i = 0; i < totalFrames; i++) {
  speechStemL[i] *= trim; speechStemR[i] *= trim; music.L[i] *= trim; music.R[i] *= trim;
  mixL[i] = speechStemL[i] + music.L[i]; mixR[i] = speechStemR[i] + music.R[i];
}

writeWav(path.join(ASSETS, 'music.wav'), music.L, music.R);
writeWav(path.join(ASSETS, 'mix.wav'), mixL, mixR);
// Keep speech.wav a clean mono stem that matches the mix's gain exactly.
writeWav(path.join(ASSETS, 'speech.wav'), speechStemL.subarray(speechStartFrame, speechStartFrame + speechDry.length));

const meta = {
  sampleRate: SR,
  durationSec: DURATION,
  speechStartSec: LEAD,
  speechDurationSec: speechDur,
  snrDb: SNR_DB,
  peakTrim: trim,
  speechRmsDb: db(rms(speechStemL, speechStartFrame, speechStartFrame + speechDry.length)),
  musicRmsDb: db(Math.sqrt((rms(music.L) ** 2 + rms(music.R) ** 2) / 2)),
  mixPeak: peak * trim,
  note: 'speech.wav is the exact clean stem at the same gain as in mix.wav',
};
fs.writeFileSync(path.join(ASSETS, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
console.log(JSON.stringify(meta, null, 2));

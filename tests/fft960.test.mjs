// Unit checks for the pure-JS 960-point mixed-radix RFFT/IRFFT + Vorbis COLA window.
import assert from 'node:assert/strict';
import { FFT960, WIN_LEN, HOP_SIZE, FREQ_BINS, makeVorbisWindow } from '../vendor/dpdfnet/fft960.js';

const fft = new FFT960();
const win = makeVorbisWindow(WIN_LEN);

// 1. Vorbis window satisfies 50%-overlap COLA: w[n]^2 + w[n + 480]^2 === 1.
let maxColaErr = 0;
for (let i = 0; i < HOP_SIZE; i++) {
  const err = Math.abs(win[i] * win[i] + win[i + HOP_SIZE] * win[i + HOP_SIZE] - 1);
  if (err > maxColaErr) maxColaErr = err;
}
assert(maxColaErr < 1e-6, `Vorbis COLA error too large: ${maxColaErr}`);

// 2. Impulse -> flat real spectrum of all 1s.
const x = new Float32Array(WIN_LEN);
x[0] = 1;
const spec = new Float32Array(FREQ_BINS * 2);
fft.rfft(x, spec);
for (let k = 0; k < FREQ_BINS; k++) {
  assert(Math.abs(spec[2 * k] - 1) < 1e-5, `impulse real[${k}] = ${spec[2 * k]}`);
  assert(Math.abs(spec[2 * k + 1]) < 1e-5, `impulse imag[${k}] = ${spec[2 * k + 1]}`);
}

// 3. Pure cosine at exact bin k=37 -> peak N/2 = 480 at bin 37, ~0 elsewhere.
const kBin = 37;
for (let n = 0; n < WIN_LEN; n++) x[n] = Math.cos((2 * Math.PI * kBin * n) / WIN_LEN);
fft.rfft(x, spec);
assert(Math.abs(spec[2 * kBin] - WIN_LEN / 2) < 1e-3, `cos bin peak = ${spec[2 * kBin]}`);
assert(Math.abs(spec[2 * kBin + 1]) < 1e-3, `cos bin imag = ${spec[2 * kBin + 1]}`);
for (let k = 0; k < FREQ_BINS; k++) {
  if (k === kBin) continue;
  const mag = Math.hypot(spec[2 * k], spec[2 * k + 1]);
  assert(mag < 1e-3, `cos leakage at bin ${k}: ${mag}`);
}

// 4. Deterministic pseudo-random signal: RFFT -> IRFFT round-trip error < 1e-5.
let seed = 1234567;
for (let n = 0; n < WIN_LEN; n++) {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  x[n] = (seed / 0xffffffff) * 2 - 1;
}
fft.rfft(x, spec);
const y = new Float32Array(WIN_LEN);
fft.irfft(spec, y);
let maxRtErr = 0;
for (let n = 0; n < WIN_LEN; n++) {
  const err = Math.abs(x[n] - y[n]);
  if (err > maxRtErr) maxRtErr = err;
}
assert(maxRtErr < 1e-5, `RFFT->IRFFT round-trip error: ${maxRtErr}`);

// 5. Overlap-add streaming STFT->ISTFT round-trip matches input shifted by 480 samples.
const sigLen = HOP_SIZE * 10;
const sig = new Float32Array(sigLen);
for (let n = 0; n < sigLen; n++) sig[n] = Math.sin(0.03 * n) * 0.6 + Math.cos(0.17 * n) * 0.3;
const frame = new Float32Array(WIN_LEN);
const wframe = new Float32Array(WIN_LEN);
const ola = new Float32Array(WIN_LEN);
const out = new Float32Array(sigLen);
for (let h = 0; h < 10; h++) {
  frame.copyWithin(0, HOP_SIZE);
  frame.set(sig.subarray(h * HOP_SIZE, (h + 1) * HOP_SIZE), HOP_SIZE);
  for (let i = 0; i < WIN_LEN; i++) wframe[i] = frame[i] * win[i];
  fft.rfft(wframe, spec);
  fft.irfft(spec, y);
  for (let i = 0; i < WIN_LEN; i++) ola[i] += y[i] * win[i];
  out.set(ola.subarray(0, HOP_SIZE), h * HOP_SIZE);
  ola.copyWithin(0, HOP_SIZE);
  ola.fill(0, HOP_SIZE);
}
// After 2 hops of ramp-in, out[n] === sig[n - 480]
let maxOlaErr = 0;
for (let n = WIN_LEN; n < sigLen; n++) {
  const err = Math.abs(out[n] - sig[n - HOP_SIZE]);
  if (err > maxOlaErr) maxOlaErr = err;
}
assert(maxOlaErr < 1e-5, `OLA round-trip error: ${maxOlaErr}`);

console.log(`fft960 tests OK — COLA=${maxColaErr.toExponential(1)}, roundTrip=${maxRtErr.toExponential(1)}, OLA=${maxOlaErr.toExponential(1)}`);

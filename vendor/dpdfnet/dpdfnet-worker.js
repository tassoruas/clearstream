// ClearStream Studio AI worker: runs DPDFNet-2 48 kHz HR (Dual-Path RNN + DeepFilterNet2)
// in WebAssembly SIMD via ONNX Runtime Web, bridged to Web Audio through SharedArrayBuffer
// ring buffers (same protocol as ring-buffer-audio-processor.js).
//
// Features:
//  - Native 48 kHz full-band STFT/ISTFT (960-sample Vorbis window, 480-sample / 10 ms hop)
//  - 4-hop (40 ms) phase-aligned noisy spectrum reference for:
//      (1) Perceptual spectral post-filter (polishes low-gain noise/fan/hiss bins without touching speech)
//      (2) Zero-comb-filter dry/wet blending for the Music removal slider (40-100%)
//  - Mono dedup: runs a single neural stream when L === R (dual-mono speech path)

import * as ort from '../ort/ort.wasm.min.mjs';
import { FFT960, WIN_LEN, HOP_SIZE, FREQ_BINS, makeVorbisWindow } from './fft960.js';

const CHANNEL_COUNT = 2;
const NOISY_ALIGN_HOPS = 4; // DPDFNet-2 48 kHz algorithmic lookahead (40 ms)
const SIDE_ALIGN_HOPS = NOISY_ALIGN_HOPS + 1; // +1 hop for Vorbis overlap-add synthesis (exact dry latency)
const REVERB_DELAY_HOPS = 3; // 30 ms direct-sound protection before late-reverb tail estimation
const WET_STEP_PER_HOP = 0.08;
const MAX_WAIT_MS = 20;

class RingBuffer {
  constructor(sab, type) {
    this._type = type;
    this._capacity = (sab.byteLength - 8) / type.BYTES_PER_ELEMENT;
    this.buf = sab;
    this.write_ptr = new Uint32Array(this.buf, 0, 1);
    this.read_ptr = new Uint32Array(this.buf, 4, 1);
    this.storage = new type(this.buf, 8, this._capacity);
  }
  push(elements, length, offset) {
    const actualOffset = offset || 0;
    const rd = Atomics.load(this.read_ptr, 0);
    const wr = Atomics.load(this.write_ptr, 0);
    if ((wr + 1) % this._capacity === rd) return 0;
    const len = length !== undefined ? length : elements.length;
    const avail = (this._capacity - 1) - ((wr + this._capacity - rd) % this._capacity);
    const toWrite = Math.min(avail, len);
    const first = Math.min(this._capacity - wr, toWrite);
    const second = toWrite - first;
    for (let i = 0; i < first; i++) this.storage[wr + i] = elements[actualOffset + i];
    for (let i = 0; i < second; i++) this.storage[i] = elements[actualOffset + first + i];
    Atomics.store(this.write_ptr, 0, (wr + toWrite) % this._capacity);
    return toWrite;
  }
  pop(elements, length, offset) {
    const actualOffset = offset || 0;
    const rd = Atomics.load(this.read_ptr, 0);
    const wr = Atomics.load(this.write_ptr, 0);
    if (wr === rd) return 0;
    const len = length !== undefined ? length : elements.length;
    const avail = (wr + this._capacity - rd) % this._capacity;
    const toRead = Math.min(avail, len);
    const first = Math.min(this._capacity - rd, toRead);
    const second = toRead - first;
    for (let i = 0; i < first; i++) elements[actualOffset + i] = this.storage[rd + i];
    for (let i = 0; i < second; i++) elements[actualOffset + first + i] = this.storage[i];
    Atomics.store(this.read_ptr, 0, (rd + toRead) % this._capacity);
    return toRead;
  }
  availableRead() {
    const rd = Atomics.load(this.read_ptr, 0);
    const wr = Atomics.load(this.write_ptr, 0);
    return (wr + this._capacity - rd) % this._capacity;
  }
}

const fft = new FFT960();
const vorbisWin = makeVorbisWindow(WIN_LEN);

let session = null;
let inSpecName = 'spec';
let inStateName = 'state_in';
let outSpecName = 'spec_e';
let outStateName = 'state_out';
let initStateTemplate = null;

let reader = null;
let writer = null;
let rawWritePtr = null;
let loopToken = 0;
let timerId = null;
let draining = false;

let currentWet = 1;
let targetWet = 1;
let stereoDry = true;
let currentSideGain = 0;
let pfBeta = 0.525; // postFilter 75% -> 0.525; 75-100% ramps smoothly up to 0.98
let pfKnee = 0.45;  // postFilter <=75% -> 0.45; 75-100% ramps up to 0.56 for loud harmonic bleed
let pfFrameConf = 1; // smoothed sparse-bleed confidence damping
let deReverbAlpha = 0; // deReverb 0–100% -> 0–0.85 late-tail subtraction weight

function setPostFilterParams(pct) {
  const p = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 75));
  const extra = Math.max(0, (p - 75) / 25); // 0 at <=75%, 1 at 100%
  pfBeta = (p / 100) * 0.70 + extra * 0.28;
  pfKnee = 0.45 + extra * 0.11;
}
let perfAvgMs = 0;
let perfHops = 0;

let pendingOutputFrame = null;
let pendingOutputOffset = 0;

// Persistent streaming STFT / overlap-add / RNN state for mono stream
let rnnState = null;
const inWindow = new Float32Array(WIN_LEN);
const windowed = new Float32Array(WIN_LEN);
const outOverlap = new Float32Array(WIN_LEN);
const specIn = new Float32Array(FREQ_BINS * 2);
const specOut = new Float32Array(FREQ_BINS * 2);
const timeFrame = new Float32Array(WIN_LEN);

// 4-hop delay ring of raw noisy complex spectra aligned to DPDFNet's 40 ms lookahead
const noisyRing = Array.from({ length: NOISY_ALIGN_HOPS }, () => new Float32Array(FREQ_BINS * 2));
let noisyRingIdx = 0;

// 5-hop delay ring of raw stereo Side channel (0.5*(L-R)) aligned sample-exact with dry Mid
const sideRing = Array.from({ length: SIDE_ALIGN_HOPS }, () => new Float32Array(HOP_SIZE));
const delayedSide = new Float32Array(HOP_SIZE);
let sideRingIdx = 0;

// Late-reverb power estimator (30 ms delayed tail + smoothed per-bin gain)
const revDelayRing = Array.from({ length: REVERB_DELAY_HOPS }, () => new Float32Array(FREQ_BINS));
let revDelayIdx = 0;
const revTail = new Float32Array(FREQ_BINS);
const revGain = new Float32Array(FREQ_BINS).fill(1);

const stereoInput = new Float32Array(HOP_SIZE * CHANNEL_COUNT);
const stereoOutput = new Float32Array(HOP_SIZE * CHANNEL_COUNT);

function resetRingPointers(rb) {
  Atomics.store(rb.write_ptr, 0, 0);
  Atomics.store(rb.read_ptr, 0, 0);
}

function resetState() {
  inWindow.fill(0);
  outOverlap.fill(0);
  specIn.fill(0);
  specOut.fill(0);
  for (const buf of noisyRing) buf.fill(0);
  noisyRingIdx = 0;
  for (const buf of sideRing) buf.fill(0);
  delayedSide.fill(0);
  sideRingIdx = 0;
  for (const buf of revDelayRing) buf.fill(0);
  revDelayIdx = 0;
  revTail.fill(0);
  revGain.fill(1);
  pfFrameConf = 1;
  perfAvgMs = 0;
  perfHops = 0;
  stereoInput.fill(0);
  stereoOutput.fill(0);
  pendingOutputFrame = null;
  pendingOutputOffset = 0;
  currentWet = targetWet;
  currentSideGain = stereoDry ? (1 - targetWet) : 0;
  if (initStateTemplate) {
    rnnState = new Float32Array(initStateTemplate);
  }
  if (reader) resetRingPointers(reader);
  if (writer) resetRingPointers(writer);
}

async function ensureSession(modelUrl, initStateUrl) {
  if (session && initStateTemplate) return;

  ort.env.wasm.wasmPaths = new URL('../ort/', import.meta.url).href;
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.simd = true;
  ort.env.wasm.proxy = false;

  const [modelBuf, initJson] = await Promise.all([
    fetch(modelUrl).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status} loading DPDFNet model`);
      return r.arrayBuffer();
    }),
    fetch(initStateUrl).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status} loading DPDFNet initial state`);
      return r.json();
    }),
  ]);

  const st = new Float32Array(initJson.state_size);
  st.set(initJson.erb_norm_init, 0);
  st.set(initJson.spec_norm_init, initJson.erb_norm_state_size);
  initStateTemplate = st;

  session = await ort.InferenceSession.create(modelBuf, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });
  inSpecName = session.inputNames[0];
  inStateName = session.inputNames[1];
  outSpecName = session.outputNames[0];
  outStateName = session.outputNames[1];
}

function flushPendingOutput() {
  if (!pendingOutputFrame) return true;
  const remaining = pendingOutputFrame.length - pendingOutputOffset;
  const written = writer.push(pendingOutputFrame, remaining, pendingOutputOffset);
  if (written <= 0) return false;
  pendingOutputOffset += written;
  if (pendingOutputOffset >= pendingOutputFrame.length) {
    pendingOutputFrame = null;
    pendingOutputOffset = 0;
    return true;
  }
  return false;
}

async function processHop(trackPerf = true) {
  const t0 = trackPerf ? performance.now() : 0;
  // Smoothly ramp wet/dry mix across 10 ms hops.
  if (currentWet !== targetWet) {
    const delta = targetWet - currentWet;
    currentWet += Math.max(-WET_STEP_PER_HOP, Math.min(WET_STEP_PER_HOP, delta));
  }

  // Shift sliding 960-sample analysis window by one 480-sample hop.
  // Process Mid = 0.5*(L+R) through the neural net; delay Side = 0.5*(L-R)
  // sample-exact so dry ambience keeps its original stereo width below 100% removal.
  inWindow.copyWithin(0, HOP_SIZE);
  const sideSlot = sideRing[sideRingIdx];
  for (let i = 0; i < HOP_SIZE; i++) {
    const base = i * CHANNEL_COUNT;
    const l = stereoInput[base];
    const r = stereoInput[base + 1];
    inWindow[HOP_SIZE + i] = 0.5 * (l + r);
    delayedSide[i] = sideSlot[i];
    sideSlot[i] = 0.5 * (l - r);
  }
  sideRingIdx = (sideRingIdx + 1) % SIDE_ALIGN_HOPS;

  for (let i = 0; i < WIN_LEN; i++) windowed[i] = inWindow[i] * vorbisWin[i];
  fft.rfft(windowed, specIn);

  // Save current noisy spectrum into 4-hop delay ring and fetch the 40ms-delayed reference
  // that aligns in phase with DPDFNet-2's enhanced output frame.
  const delayedNoisy = noisyRing[noisyRingIdx];
  const prevNoisy = new Float32Array(delayedNoisy); // tiny 962-float copy before overwriting slot
  delayedNoisy.set(specIn);
  noisyRingIdx = (noisyRingIdx + 1) % NOISY_ALIGN_HOPS;

  const specTensor = new ort.Tensor('float32', specIn, [1, 1, FREQ_BINS, 2]);
  const stateTensor = new ort.Tensor('float32', rnnState, [rnnState.length]);

  const outputs = await session.run({
    [inSpecName]: specTensor,
    [inStateName]: stateTensor,
  });

  const enhData = outputs[outSpecName].data;
  const nextState = outputs[outStateName].data;
  rnnState.set(nextState);

  // Perceptual spectral post-filter + sparse-bleed frame damping + optional
  // late-reverb suppression + phase-aligned wet/dry blend.
  const beta = pfBeta;
  const knee = pfKnee;
  const revAlpha = deReverbAlpha;
  const revSlot = revDelayRing[revDelayIdx];
  revDelayIdx = (revDelayIdx + 1) % REVERB_DELAY_HOPS;
  const wet = currentWet;
  const dry = 1 - wet;

  // Compute speech-band (150–4200 Hz, bins 3..84) retention and active-bin density
  // so isolated harmonic bleed (e.g. jazz sax/guitar notes during pauses where >98%
  // of input power was rejected) gets cleanly damped without touching real speech.
  let frameScale = 1;
  if (beta > 0) {
    let speechInPow = 0;
    let speechOutPow = 0;
    let activeBins = 0;
    const binLo = 3;
    const binHi = 84;
    for (let k = binLo; k <= binHi; k++) {
      const idx = k << 1;
      const nP = prevNoisy[idx] * prevNoisy[idx] + prevNoisy[idx + 1] * prevNoisy[idx + 1];
      const eP = enhData[idx] * enhData[idx] + enhData[idx + 1] * enhData[idx + 1];
      speechInPow += nP;
      speechOutPow += eP;
      if (nP > 1e-9 && eP > nP * 0.27) activeBins++; // gain > 0.52
    }
    const frameGain = Math.sqrt(speechOutPow / (speechInPow + 1e-10));
    const activeFrac = activeBins / (binHi - binLo + 1);
    let targetConf = 1;
    if (speechInPow > 1e-7 && frameGain < 0.14 && activeFrac < 0.10) {
      const gNorm = Math.max(frameGain / 0.14, 0.05);
      targetConf = Math.max(0.10, Math.pow(gNorm, beta * 0.95));
    }
    // Instant attack on voice onset (0.65), smooth release into pauses (0.28).
    const cAlpha = targetConf > pfFrameConf ? 0.65 : 0.28;
    pfFrameConf += (targetConf - pfFrameConf) * cAlpha;
    frameScale = pfFrameConf;
  } else {
    pfFrameConf = 1;
  }

  for (let k = 0; k < FREQ_BINS; k++) {
    const idx = k << 1;
    const eRe = enhData[idx];
    const eIm = enhData[idx + 1];
    const nRe = prevNoisy[idx];
    const nIm = prevNoisy[idx + 1];

    let pRe = eRe;
    let pIm = eIm;
    if (beta > 0) {
      const magIn = Math.hypot(nRe, nIm);
      const magOut = Math.hypot(eRe, eIm);
      const g = Math.min(1, magOut / (magIn + 1e-7));
      let scale = frameScale;
      if (g < knee) {
        const ratio = Math.max(g / knee, 1e-4);
        scale *= Math.pow(ratio, beta);
      }
      if (scale < 0.999) {
        pRe = eRe * scale;
        pIm = eIm * scale;
      }
    }

    const mag2 = pRe * pRe + pIm * pIm;
    const oldPow = revSlot[k];
    revSlot[k] = mag2;
    revTail[k] = 0.84 * revTail[k] + 0.16 * oldPow;
    if (revAlpha > 0) {
      const targetG = Math.sqrt(Math.max(0.06, Math.min(1, (mag2 - revAlpha * revTail[k]) / (mag2 + 1e-10))));
      revGain[k] = 0.45 * revGain[k] + 0.55 * targetG;
      pRe *= revGain[k];
      pIm *= revGain[k];
    } else if (revGain[k] !== 1) {
      revGain[k] = 1;
    }

    specOut[idx] = dry * nRe + wet * pRe;
    specOut[idx + 1] = dry * nIm + wet * pIm;
  }

  fft.irfft(specOut, timeFrame);

  // Vorbis synthesis window + 50% overlap-add (COLA: w[n]^2 + w[n+480]^2 === 1).
  for (let i = 0; i < WIN_LEN; i++) outOverlap[i] += timeFrame[i] * vorbisWin[i];

  // Emit committed 480-sample hop: mono isolated speech + optional stereo dry Side.
  const targetSideGain = stereoDry ? (1 - currentWet) : 0;
  if (currentSideGain !== targetSideGain) {
    const delta = targetSideGain - currentSideGain;
    currentSideGain += Math.max(-WET_STEP_PER_HOP, Math.min(WET_STEP_PER_HOP, delta));
  }
  const sideMix = currentSideGain > 1e-6 ? currentSideGain : 0;
  for (let i = 0; i < HOP_SIZE; i++) {
    const mid = outOverlap[i];
    const side = sideMix > 0 ? delayedSide[i] * sideMix : 0;
    const base = i * CHANNEL_COUNT;
    stereoOutput[base] = mid + side;
    stereoOutput[base + 1] = mid - side;
  }

  outOverlap.copyWithin(0, HOP_SIZE);
  outOverlap.fill(0, HOP_SIZE);

  if (trackPerf) {
    const dt = performance.now() - t0;
    perfAvgMs = perfAvgMs === 0 ? dt : perfAvgMs * 0.9 + dt * 0.1;
    if (++perfHops >= 50) {
      perfHops = 0;
      self.postMessage({ type: 'PERF', avgMs: +perfAvgMs.toFixed(2), budgetMs: 10 });
    }
  }
  return stereoOutput;
}

async function drain(token) {
  if (!reader || !writer || !session || draining) return true;
  draining = true;
  try {
    while (token === loopToken) {
      if (!flushPendingOutput()) return false;
      if (reader.availableRead() < HOP_SIZE * CHANNEL_COUNT) return true;
      reader.pop(stereoInput, HOP_SIZE * CHANNEL_COUNT, 0);
      const processed = await processHop();
      if (token !== loopToken) return true;
      const written = writer.push(processed, processed.length, 0);
      if (written < processed.length) {
        pendingOutputFrame = new Float32Array(processed);
        pendingOutputOffset = written;
        return false;
      }
    }
    return true;
  } catch (err) {
    self.postMessage({ type: 'ERROR', error: err?.message || String(err) });
    return true;
  } finally {
    draining = false;
  }
}

async function runLoop(token) {
  while (token === loopToken) {
    await drain(token);
    if (token !== loopToken) return;
    const seen = Atomics.load(rawWritePtr, 0);
    if (reader.availableRead() >= HOP_SIZE * CHANNEL_COUNT && !pendingOutputFrame) continue;
    const res = Atomics.waitAsync(rawWritePtr, 0, seen, MAX_WAIT_MS);
    if (res.async) await res.value;
  }
}

function startProcessing() {
  stopProcessing();
  const token = ++loopToken;
  if (typeof Atomics.waitAsync === 'function') {
    runLoop(token).catch((err) => self.postMessage({ type: 'ERROR', error: err?.message || String(err) }));
  } else {
    timerId = setInterval(() => { drain(token); }, 4);
  }
}

function stopProcessing() {
  loopToken++;
  if (timerId !== null) {
    clearInterval(timerId);
    timerId = null;
  }
  if (rawWritePtr) Atomics.notify(rawWritePtr, 0);
}

self.onmessage = async (event) => {
  const data = event.data || {};
  switch (data.command) {
    case 'init': {
      try {
        reader = new RingBuffer(data.rawSab, Float32Array);
        writer = new RingBuffer(data.denoisedSab, Float32Array);
        rawWritePtr = new Int32Array(data.rawSab, 0, 1);
        currentWet = Math.max(0, Math.min(1, (data.suppressionLevel ?? 100) / 100));
        targetWet = currentWet;
        stereoDry = data.stereoAmbience !== false;
        currentSideGain = stereoDry ? (1 - targetWet) : 0;
        setPostFilterParams(data.postFilter ?? 75);
        const revPct = Math.max(0, Math.min(100, Number(data.deReverb ?? 0)));
        deReverbAlpha = (revPct / 100) * 0.85;

        await ensureSession(data.modelUrl, data.initStateUrl);
        resetState();

        // Warm up 3 silent frames so WASM JIT tiers up before live audio starts.
        for (let i = 0; i < 3; i++) await processHop(false);
        resetState();

        startProcessing();
        self.postMessage({ type: 'SETUP_AWP', variant: 'dpdfnet2_48khz_hr' });
      } catch (err) {
        self.postMessage({ type: 'ERROR', error: err?.message || String(err) });
      }
      break;
    }
    case 'set_suppression_level': {
      const level = typeof data.level === 'number' ? data.level : 100;
      targetWet = Math.max(0, Math.min(1, level / 100));
      break;
    }
    case 'set_post_filter': {
      setPostFilterParams(data.postFilter);
      break;
    }
    case 'set_de_reverb': {
      const pct = Number.isFinite(data.deReverb) ? Math.max(0, Math.min(100, data.deReverb)) : 0;
      deReverbAlpha = (pct / 100) * 0.85;
      break;
    }
    case 'set_stereo_ambience': {
      stereoDry = data.enabled !== false;
      break;
    }
    case 'RESET_BUFFERS': {
      resetState();
      break;
    }
    case 'stop': {
      stopProcessing();
      resetState();
      if (session) {
        const s = session;
        session = null;
        try { await s.release(); } catch {}
      }
      break;
    }
  }
};

self.postMessage({ type: 'FETCH_WASM' });

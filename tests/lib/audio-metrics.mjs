// Pure-JS audio measurement helpers for the end-to-end test.
// They align a recording of the filtered output with the clean speech stem,
// then compare residual-error energy to the unfiltered mix.

import fs from 'node:fs';

export function readWavMono(file) {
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
  const frames = data.length / (2 * fmt.channels);
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < fmt.channels; c++) sum += data.readInt16LE((i * fmt.channels + c) * 2) / 32768;
    mono[i] = sum / fmt.channels;
  }
  return { sampleRate: fmt.sampleRate, channels: fmt.channels, samples: mono };
}

export function readRawF32(file) {
  const buf = fs.readFileSync(file);
  return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
}

export const rms = (arr, from = 0, to = arr.length) => {
  let sum = 0;
  for (let i = from; i < to; i++) sum += arr[i] * arr[i];
  return Math.sqrt(sum / Math.max(1, to - from));
};
export const db = (x) => 20 * Math.log10(x + 1e-12);

/** RMS envelope over 40 ms windows, one value every 10 ms. */
export function envelope(samples, sampleRate, winMs = 40, hopMs = 10) {
  const win = Math.round((winMs / 1000) * sampleRate);
  const hop = Math.round((hopMs / 1000) * sampleRate);
  const out = [];
  let acc = 0;
  let count = 0;
  for (let i = 0; i < samples.length; i++) {
    acc += samples[i] * samples[i];
    count++;
    if (count === win) {
      out.push(Math.sqrt(Math.max(0, acc / win)));
      // Slide by `hop`: subtract samples that leave the window.
      for (let k = 0; k < hop; k++) acc -= samples[i - win + 1 + k] ** 2;
      count -= hop;
    }
  }
  return out;
}

/**
 * Finds d such that rec[j] ≈ gain * speech[j - d]: `d` is the index in the
 * recording where speech sample 0 would sit. d may be negative.
 */
export function alignRecordingToSpeech(rec, speech, sampleRate) {
  const winMs = 40;
  const hopMs = 10;
  const hop = Math.round((hopMs / 1000) * sampleRate);
  const win = Math.round((winMs / 1000) * sampleRate);
  const recEnv = envelope(rec, sampleRate, winMs, hopMs);
  const speechEnv = envelope(speech, sampleRate, winMs, hopMs);
  // envelope()[i] covers samples [i*hop, i*hop+win).
  const halfWinFrames = 0; // window starts line up with hop multiples

  const minOverlap = Math.round(0.75 / (hopMs / 1000)); // 0.75 s
  let best = { score: -Infinity, dEnv: 0 };
  for (let dEnv = -recEnv.length + minOverlap; dEnv <= speechEnv.length - minOverlap; dEnv++) {
    const i0 = Math.max(0, dEnv);
    const i1 = Math.min(recEnv.length, dEnv + speechEnv.length);
    const n = i1 - i0;
    if (n < minOverlap) continue;
    let sr = 0; let ss = 0; let rr = 0;
    for (let i = i0; i < i1; i++) {
      const r = recEnv[i];
      const s = speechEnv[i - dEnv];
      sr += r * s; ss += s * s; rr += r * r;
    }
    const score = sr / Math.sqrt(ss * rr + 1e-20);
    if (score > best.score) best = { score, dEnv };
  }

  // Coarse envelope lag (10 ms quantised) → fine sample alignment.
  // Search ±2 envelope hops at 1/8 sample rate, then refine ±8 samples at
  // full rate over the most energetic 1.5 s window in the overlap.
  const coarse = best.dEnv * hop;
  const step = 8;
  const recDown = new Float32Array(Math.floor(rec.length / step));
  const speechDown = new Float32Array(Math.floor(speech.length / step));
  for (let i = 0; i < recDown.length; i++) recDown[i] = rec[i * step];
  for (let i = 0; i < speechDown.length; i++) speechDown[i] = speech[i * step];

  const scoreDown = (d) => {
    const ds = Math.round(d / step);
    const i0 = Math.max(0, ds);
    const i1 = Math.min(recDown.length, ds + speechDown.length);
    if (i1 - i0 < 400) return -Infinity;
    let sr = 0; let ss = 0; let rr = 0;
    for (let i = i0; i < i1; i++) {
      const r = recDown[i];
      const s = speechDown[i - ds];
      sr += r * s; ss += s * s; rr += r * r;
    }
    return sr / Math.sqrt(ss * rr + 1e-20);
  };

  let bestStepD = coarse;
  let bestStepScore = -Infinity;
  for (let d = coarse - hop * 2; d <= coarse + hop * 2; d += step) {
    const sc = scoreDown(d);
    if (sc > bestStepScore) { bestStepScore = sc; bestStepD = d; }
  }

  // Most energetic 1.5 s window inside the overlap, at the step-aligned lag.
  const overlapStart = Math.max(0, bestStepD) + 2400;
  const overlapEnd = Math.min(rec.length, bestStepD + speech.length) - 2400;
  const winLen = Math.min(Math.round(1.5 * sampleRate), Math.max(2400, overlapEnd - overlapStart));
  let windowStart = Math.max(overlapStart, Math.min(overlapStart, overlapEnd - winLen));
  if (overlapEnd - overlapStart > winLen) {
    let bestEnergy = -1;
    const probeHop = Math.round(0.05 * sampleRate);
    for (let start = overlapStart; start + winLen <= overlapEnd; start += probeHop) {
      let e = 0;
      for (let i = start; i < start + winLen; i += 16) e += rec[i] * rec[i];
      if (e > bestEnergy) { bestEnergy = e; windowStart = start; }
    }
  }
  const windowEnd = windowStart + winLen;

  let refinedD = bestStepD;
  let refinedScore = -Infinity;
  for (let d = bestStepD - step; d <= bestStepD + step; d++) {
    const i0 = Math.max(windowStart, d);
    const i1 = Math.min(windowEnd, d + speech.length);
    if (i1 - i0 < 4800) continue;
    let sr = 0; let ss = 0; let rr = 0;
    for (let i = i0; i < i1; i++) {
      const r = rec[i];
      const s = speech[i - d];
      sr += r * s; ss += s * s; rr += r * r;
    }
    const sc = sr / Math.sqrt(ss * rr + 1e-20);
    if (sc > refinedScore) { refinedScore = sc; refinedD = d; }
  }
  return { d: refinedD, envelopeScore: best.score, stepScore: bestStepScore, fineScore: refinedScore, dEnv: best.dEnv };
}

/** Speech fit stats for y[j] vs speech[j-d] over the overlap (optionally trimmed). */
export function speechFit(rec, speech, d, { trimMs = 150 } = {}) {
  const trim = Math.round((trimMs / 1000) * 48000);
  const i0 = Math.max(0, d) + trim;
  const i1 = Math.min(rec.length, d + speech.length) - trim;
  let sy = 0; let ss = 0; let yy = 0;
  for (let j = i0; j < i1; j++) {
    const s = speech[j - d]; const y = rec[j];
    sy += s * y; ss += s * s; yy += y * y;
  }
  const g = sy / ss;
  let err = 0; let sig = 0;
  for (let j = i0; j < i1; j++) {
    const s = g * speech[j - d]; const y = rec[j];
    err += (y - s) ** 2; sig += s * s;
  }
  return {
    n: i1 - i0,
    gainDb: db(Math.abs(g)),
    corr: sy / Math.sqrt(ss * yy + 1e-20),
    speechToResidualDb: 10 * Math.log10(sig / (err + 1e-20)),
  };
}

/**
 * Task-relevant isolation metrics:
 *  - envelope correlation: does the output follow speech on/off timing?
 *  - speech retention: output level during speech vs clean speech and input mix
 *  - music suppression: output level during clean-speech gaps vs the input mix
 *  - waveform fit: reference only (nonlinear enhancers reduce sample correlation)
 */
export function evaluateIsolation({ rec, speech, mixMono, meta, align, sampleRate = 48000 }) {
  const d = align.d;
  const frame = Math.round(0.02 * sampleRate);
  const hop = Math.round(0.01 * sampleRate);
  const start = Math.round(meta.speechStartSec * sampleRate);
  const end = Math.min(rec.length, d + speech.length);
  const jStart = Math.max(0, d) + Math.round(0.05 * sampleRate);

  let actClean = 0, actMix = 0, actOut = 0, actN = 0;
  let silMix = 0, silOut = 0, silN = 0;
  for (let j = jStart; j + frame <= end; j += hop) {
    const t = j - d;
    let eClean = 0, eMix = 0, eOut = 0;
    for (let k = 0; k < frame; k++) {
      eClean += speech[t + k] ** 2;
      eMix += mixMono[start + t + k] ** 2;
      eOut += rec[j + k] ** 2;
    }
    const sDb = 10 * Math.log10(eClean / frame + 1e-20);
    const mDb = 10 * Math.log10(eMix / frame + 1e-20);
    if (sDb > -40) {
      actClean += eClean; actMix += eMix; actOut += eOut; actN++;
    } else if (sDb < -65 && mDb > -45) {
      silMix += eMix; silOut += eOut; silN++;
    }
  }

  const eHop = Math.round(0.01 * sampleRate);
  const recEnv = envelope(rec, sampleRate, 20, 10);
  const speechEnv = envelope(speech, sampleRate, 20, 10);
  const dEnv = Math.round(d / eHop);
  let sumR = 0, sumS = 0, sumRR = 0, sumSS = 0, sumRS = 0, envN = 0;
  for (let i = Math.max(0, dEnv); i < Math.min(recEnv.length, dEnv + speechEnv.length); i++) {
    const r = recEnv[i]; const s = speechEnv[i - dEnv];
    sumR += r; sumS += s; sumRR += r * r; sumSS += s * s; sumRS += r * s; envN++;
  }
  const envCorr = (sumRS - (sumR * sumS) / envN) /
    Math.sqrt((sumRR - (sumR * sumR) / envN) * (sumSS - (sumS * sumS) / envN) + 1e-20);

  const frameAvgDb = (energy, n) => 10 * Math.log10(energy / Math.max(1, n) / frame + 1e-20);
  const activeCleanDb = frameAvgDb(actClean, actN);
  const activeMixDb = frameAvgDb(actMix, actN);
  const activeOutDb = frameAvgDb(actOut, actN);
  const silentMixDb = frameAvgDb(silMix, silN);
  const silentOutDb = frameAvgDb(silOut, silN);

  let peak = 0;
  for (let i = 0; i < rec.length; i++) peak = Math.max(peak, Math.abs(rec[i]));

  return {
    alignment: align,
    envelopeCorrelation: envCorr,
    envelopeFrames: envN,
    activeFrames: actN,
    silentFrames: silN,
    activeCleanDb,
    activeMixDb,
    activeOutDb,
    speechBoostVsCleanDb: activeOutDb - activeCleanDb,
    speechBoostVsMixDb: activeOutDb - activeMixDb,
    silentMixDb,
    silentOutDb,
    musicSuppressionDb: silentMixDb - silentOutDb,
    outputRmsDb: 10 * Math.log10(rms(rec) ** 2 + 1e-20),
    outputPeak: peak,
    waveform: {
      filtered: speechFit(rec, speech, d),
      inputMix: mixtureFit(mixMono, speech, d, rec.length, start),
    },
  };
}

/** Same fit for the unfiltered mono mix on the speech indices used above. */
export function mixtureFit(mixMono, speech, d, recLength, speechStartSample, { trimMs = 150 } = {}) {
  const trim = Math.round((trimMs / 1000) * 48000);
  // Reconstruct the same speech-index range used by speechFit: j from max(0,d)+trim to min(recLen, d+speechLen)-trim.
  const j0 = Math.max(0, d) + trim;
  const j1 = Math.min(recLength, d + speech.length) - trim;
  let sy = 0; let ss = 0; let yy = 0;
  for (let j = j0; j < j1; j++) {
    const t = j - d; // speech index
    const m = mixMono[speechStartSample + t];
    const s = speech[t];
    sy += s * m; ss += s * s; yy += m * m;
  }
  const g = sy / ss;
  let err = 0; let sig = 0;
  for (let j = j0; j < j1; j++) {
    const t = j - d;
    const m = mixMono[speechStartSample + t];
    const s = g * speech[t];
    err += (m - s) ** 2; sig += s * s;
  }
  return {
    n: j1 - j0,
    gainDb: db(Math.abs(g)),
    corr: sy / Math.sqrt(ss * yy + 1e-20),
    speechToResidualDb: 10 * Math.log10(sig / (err + 1e-20)),
  };
}

// On-device acoustic Auto-Tuner v2. Pure, deterministic DSP analysis of live
// 48 kHz pre/post spectral frames and worklet telemetry sampled by audio-engine.js.
// Zero network calls, zero extra models — separates sustained voice from leaked
// background music/combat bursts and builds a clean, bleed-safe ClearStream profile.

import { DEFAULTS, normalizeSettings } from './settings.js';

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, (sorted.length - 1) * p));
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

const median = (values) => percentile(values, 0.5);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * Compute band-average energy in dBFS from an AnalyserNode float frequency array.
 * `binHz = sampleRate / fftSize` (23.4375 Hz at 48 kHz / 2048 FFT).
 */
export function bandDb(freqBins, sampleRate, fftSize, loHz, hiHz) {
  const binHz = sampleRate / fftSize;
  const start = Math.max(1, Math.floor(loHz / binHz));
  const end = Math.min(freqBins.length - 1, Math.ceil(hiHz / binHz));
  if (end < start) return -120;
  let linSum = 0;
  let count = 0;
  for (let i = start; i <= end; i++) {
    const db = freqBins[i];
    if (Number.isFinite(db) && db > -140) {
      linSum += 10 ** (db / 10);
    }
    count++;
  }
  return 10 * Math.log10(linSum / Math.max(1, count) + 1e-12);
}

function normalizeFrames(frames, cur) {
  const boostOffsetDb = cur.boost > 0 ? 20 * Math.log10(cur.boost / 100) : 0;
  return frames.map((f) => {
    const agcDb = Number(f.agcGainDb) || 0;
    const postOffset = boostOffsetDb + agcDb;
    return {
      preDb: Number(f.preDb) || -120,
      postDb: (Number(f.postDb) || -120) - postOffset,
      preSubDb: Number(f.preSubDb) || -120,
      subDb: (Number(f.subDb) || -120) - postOffset,
      warmDb: (Number(f.warmDb) || -120) - postOffset - cur.warmthDb,
      midDb: (Number(f.midDb) || -120) - postOffset,
      presDb: (Number(f.presDb) || -120) - postOffset - cur.clarityDb,
      sibDb: (Number(f.sibDb) || -120) - postOffset,
      clickDuckDb: Number(f.clickDuckDb) || 0,
      perfAvgMs: Number(f.perfAvgMs) || 0,
      perfUnderruns: Number(f.perfUnderruns) || 0,
    };
  });
}

/**
 * Peak-anchored bimodal segmentation of sustained speech frames vs. background /
 * bleed pauses. Requires contiguous >=100 ms speech runs so brief 50 ms clicks,
 * slams, or vocal combat grunts aren't mistaken for streamer voice.
 */
function segmentFrames(norm) {
  const preDbs = norm.map((f) => f.preDb);
  const postDbs = norm.map((f) => f.postDb);
  const maxPreDb = preDbs.length ? Math.max(...preDbs) : -120;
  const audible = norm.filter((f) => f.preDb > -52);
  const speechPeakDb = percentile(postDbs, 0.92);
  const speechFloorDb = Math.max(-46, speechPeakDb - 14);

  // Note: AnalyserNode per-bin band averages sit ~18–26 dB below broadband RMS,
  // so a soft −32 dBFS voice has midDb around −56 to −64 dBFS.
  const isCand = norm.map((f) => f.postDb >= speechFloorDb && f.midDb > -76);
  const isSpeech = isCand.map((c, i) => c && (Boolean(isCand[i - 1]) || Boolean(isCand[i + 1])));

  const speechFrames = [];
  const pauseFrames = [];
  const nonSpeechAudible = [];
  for (let i = 0; i < norm.length; i++) {
    const f = norm[i];
    if (isSpeech[i]) {
      speechFrames.push(f);
    } else {
      pauseFrames.push(f);
      if (f.preDb > -52) nonSpeechAudible.push(f);
    }
  }

  return {
    maxPreDb,
    audible,
    speechPeakDb,
    speechFloorDb,
    speechFrames,
    pauseFrames,
    nonSpeechAudible,
  };
}

/**
 * Used by audio-engine.js during adaptive listening to decide whether we have
 * already captured enough sustained voice + background contrast to finish early.
 */
export function hasEnoughAcousticData(frames = [], currentSettings = DEFAULTS, elapsedMs = 0) {
  if (!Array.isArray(frames) || frames.length < 20) return false;
  const cur = normalizeSettings(currentSettings);
  const norm = normalizeFrames(frames, cur);
  const seg = segmentFrames(norm);
  if (seg.speechPeakDb < -46 || seg.speechFrames.length < 12) return false;
  if (seg.nonSpeechAudible.length >= 6 || seg.pauseFrames.length >= 8) return true;
  return elapsedMs >= 4500;
}

/**
 * Analyze a window of sampled 50 ms acoustic frames and recommend ClearStream
 * voice-isolation settings. Compensates for current EQ/boost/AGC settings so
 * running Auto-Tune repeatedly converges cleanly instead of double-counting.
 */
export function recommendTuning(frames = [], currentSettings = DEFAULTS) {
  const cur = normalizeSettings(currentSettings);
  if (!Array.isArray(frames) || frames.length < 6) {
    return {
      ok: false,
      reason: 'too-short',
      message: 'Listening window was interrupted. Try Auto-tune again.',
    };
  }

  const norm = normalizeFrames(frames, cur);
  const seg = segmentFrames(norm);
  const {
    maxPreDb,
    audible,
    speechPeakDb,
    speechFrames,
    pauseFrames,
    nonSpeechAudible,
  } = seg;

  if (maxPreDb < -52 || audible.length < 4) {
    return {
      ok: false,
      reason: 'no-audio',
      message: 'No audio heard yet — play the stream while someone is talking and try Auto-tune again.',
    };
  }

  // Never fall back to silenced music/noise frames when nobody spoke.
  if (speechPeakDb < -46 || speechFrames.length < 4) {
    return {
      ok: false,
      reason: 'no-speech',
      message: 'Only background audio was heard — wait until someone is speaking and run Auto-tune again.',
    };
  }

  const tags = [];
  const next = { ...cur };

  // Measure residual music/SFX bleed during audible non-speech pauses.
  const bleedPool = nonSpeechAudible.length >= 4 ? nonSpeechAudible : pauseFrames;
  const hasBleedSample = nonSpeechAudible.length >= 4;
  const bleedMedDb = bleedPool.length ? median(bleedPool.map((f) => f.postDb)) : -120;
  const bleedP90Db = bleedPool.length ? percentile(bleedPool.map((f) => f.postDb), 0.9) : -120;
  const bleedBurstFrac = hasBleedSample
    ? nonSpeechAudible.filter((f) => f.postDb > -54).length / nonSpeechAudible.length
    : 0;
  const hasModerateBleed = hasBleedSample && (bleedP90Db > -55 || bleedMedDb > -60);
  const hasHeavyBleed = hasBleedSample && (bleedP90Db > -47 || bleedBurstFrac >= 0.25 || bleedMedDb > -52);

  // Measure background density across audible frames (and non-speech pauses when present).
  const audibleCutDb = median(audible.map((f) => Math.max(0, f.preDb - f.postDb)));
  const pauseCutDb = hasBleedSample
    ? median(nonSpeechAudible.map((f) => Math.max(0, f.preDb - f.postDb)))
    : 0;
  const bgCutDb = Math.max(audibleCutDb, pauseCutDb);

  // 1. AI engine selection: downgrade Studio -> Lite on genuine CPU overload,
  //    or automatically upgrade Lite -> Studio when loud music/bleed needs DPDFNet-2.
  const maxAvgMs = Math.max(...norm.map((f) => f.perfAvgMs));
  const maxUnderruns = Math.max(...norm.map((f) => f.perfUnderruns));
  const cpuOverloaded = maxUnderruns >= 3 || maxAvgMs > 8.5;
  if (cur.aiModel === 'studio' && cpuOverloaded) {
    next.aiModel = 'lite';
    next.lowLatency = false;
    tags.push('Lite AI (CPU)');
  } else if (cur.aiModel === 'lite' && !cpuOverloaded && (bgCutDb >= 6 || hasModerateBleed)) {
    next.aiModel = 'studio';
    tags.push('Studio AI');
  }

  // 2. Background music / noise density -> removal, Extra cleanup (GTCRN), post-filter.
  next.removal = 100;
  if (hasHeavyBleed) {
    next.cleanup = true;
    next.cleanupAmount = 100;
    next.postFilter = 100;
    tags.push('Max isolation');
  } else if (bgCutDb >= 8 || hasModerateBleed) {
    next.cleanup = true;
    next.cleanupAmount = 100;
    next.postFilter = hasModerateBleed ? 90 : 85;
    tags.push('Heavy background');
  } else if (bgCutDb >= 3.5) {
    next.cleanup = true;
    next.cleanupAmount = 75;
    next.postFilter = 75;
    tags.push('Moderate noise');
  } else {
    next.cleanup = false;
    next.cleanupAmount = 100;
    next.postFilter = 55;
    tags.push('Clean voice');
  }

  // 3. Spectral voice shaping (strictly measured on sustained active speech).
  const speechLevels = speechFrames.map((f) => f.postDb);
  const speechMedDb = median(speechLevels);
  const speechP20Db = percentile(speechLevels, 0.2);
  const rumbleRatio = median(speechFrames.map((f) => f.preSubDb - f.midDb));
  const pauseBassRatio = hasBleedSample
    ? median(nonSpeechAudible.map((f) => f.preSubDb)) - speechMedDb
    : -20;
  const warmRatio = median(speechFrames.map((f) => f.warmDb - f.midDb));
  const presRatio = median(speechFrames.map((f) => f.presDb - f.midDb));
  const sibPeakRatio = percentile(speechFrames.map((f) => f.sibDb - f.midDb), 0.9);

  // Low cut (40–240 Hz) — cut bass-heavy jazz/kick/rumble before isolation.
  if (rumbleRatio > 4 || pauseBassRatio > 4) {
    next.lowCutHz = 140;
    tags.push('Rumble cut');
  } else if (hasHeavyBleed) {
    next.lowCutHz = 120;
  } else if (rumbleRatio > -1) {
    next.lowCutHz = 100;
  } else {
    next.lowCutHz = 80;
  }

  // Warmth (−4 to +6 dB around 180 Hz)
  if (warmRatio < -8) {
    next.warmthDb = 2.5;
    tags.push('Warmth +2.5 dB');
  } else if (warmRatio > 4) {
    next.warmthDb = -2.0;
    tags.push('Less mud');
  } else {
    next.warmthDb = 0;
  }

  // Clarity (0 to 8 dB around 3 kHz)
  if (presRatio < -16) {
    next.clarityDb = 4.5;
    tags.push('Clarity boost');
  } else if (presRatio > -6) {
    next.clarityDb = 1.0;
    tags.push('Bright mic');
  } else {
    next.clarityDb = 2.5;
  }

  // Dynamic De-esser (0–100 %)
  if (sibPeakRatio > -10) {
    next.deEsser = 65;
    tags.push('De-esser 65%');
  } else if (sibPeakRatio > -14) {
    next.deEsser = 40;
    tags.push('De-esser 40%');
  } else {
    next.deEsser = 0;
  }

  // 4. Room echo & harmonic music tail reduction.
  const decaySlopes = [];
  for (let i = 0; i < norm.length - 2; i++) {
    if (norm[i].postDb > -42 && norm[i].midDb > -72 && norm[i + 1].midDb < norm[i].midDb - 2 && norm[i + 2].midDb < norm[i + 1].midDb) {
      decaySlopes.push(norm[i].midDb - norm[i + 2].midDb);
    }
  }
  if (decaySlopes.length >= 2) {
    const medDrop = median(decaySlopes);
    if (medDrop < 5.5) {
      next.deReverb = 65;
      tags.push('Room echo cut');
    } else if (medDrop < 8.5) {
      next.deReverb = 40;
      tags.push('Light de-reverb');
    } else {
      next.deReverb = 0;
    }
  } else {
    next.deReverb = 0;
  }
  if (hasHeavyBleed && next.deReverb < 40) {
    next.deReverb = 40;
    tags.push('Tail trim');
  }

  // 5. Gap-targeted Residual Gate (targets both steady noise beds AND
  //    intermittent loud-jazz/combat bursts safely below quiet speech).
  if (hasHeavyBleed) {
    const safeThresh = Math.min(speechP20Db - 6, bleedP90Db + 3);
    next.gateStrength = 75;
    next.gateThresholdDb = Math.round(clamp(safeThresh, -62, -36));
    tags.splice(Math.min(2, tags.length), 0, 'Bleed gate');
  } else if (hasModerateBleed) {
    const safeThresh = Math.min(speechP20Db - 6, bleedP90Db + 3);
    next.gateStrength = bleedP90Db > -50 ? 55 : 40;
    next.gateThresholdDb = Math.round(clamp(safeThresh, -65, -36));
    tags.splice(Math.min(2, tags.length), 0, 'Residual gate');
  } else if (pauseFrames.length >= 4) {
    const pauseFloorDb = percentile(pauseFrames.map((f) => f.postDb), 0.25);
    if (pauseFloorDb > -58 && pauseFloorDb < -38) {
      next.gateStrength = 40;
      next.gateThresholdDb = Math.round(clamp(Math.min(speechP20Db - 6, pauseFloorDb + 4), -70, -36));
      tags.splice(Math.min(2, tags.length), 0, 'Residual gate');
    } else {
      next.gateStrength = 0;
      next.gateThresholdDb = DEFAULTS.gateThresholdDb;
    }
  } else {
    next.gateStrength = 0;
    next.gateThresholdDb = DEFAULTS.gateThresholdDb;
  }

  // 6. Click guard sensitivity based on observed click triggers during the window.
  let clickEvents = 0;
  let wasDucking = false;
  for (const f of norm) {
    const isDucking = f.clickDuckDb >= 3;
    if (isDucking && !wasDucking) clickEvents++;
    wasDucking = isDucking;
  }
  next.clickGuard = true;
  if (clickEvents >= 2) {
    next.clickGuardSensitivity = 3.2;
    next.clickGuardStrength = 115;
    tags.push('Clicks detected');
  } else {
    next.clickGuardSensitivity = DEFAULTS.clickGuardSensitivity;
    next.clickGuardStrength = DEFAULTS.clickGuardStrength;
  }

  // 7. Bleed-safe Loudness: never engage Auto-level when heavy background bleed
  //    is leaking in pauses (it would boost leaked jazz/SFX between words).
  const dynSpread = percentile(speechLevels, 0.9) - percentile(speechLevels, 0.25);
  if (!hasHeavyBleed && (dynSpread > 12 || speechMedDb < -29)) {
    next.autoLevel = true;
    next.boost = 100;
    tags.push('Auto-level on');
  } else if (speechMedDb < -23) {
    next.autoLevel = false;
    next.boost = Math.round(clamp(100 + (-19 - speechMedDb) * 6, 110, 145) / 5) * 5;
    tags.push(`Boost ${next.boost}%`);
  } else if (speechMedDb > -12) {
    next.autoLevel = false;
    next.boost = 85;
    tags.push('Hot mic tamed');
  } else {
    next.autoLevel = false;
    next.boost = 100;
  }

  return {
    ok: true,
    settings: normalizeSettings(next),
    tags: tags.slice(0, 4),
    metrics: {
      frames: frames.length,
      activeFrames: speechFrames.length,
      pauseFrames: nonSpeechAudible.length,
      bgCutDb: +bgCutDb.toFixed(1),
      bleedP90Db: +bleedP90Db.toFixed(1),
      speechMedDb: +speechMedDb.toFixed(1),
      clickEvents,
    },
  };
}

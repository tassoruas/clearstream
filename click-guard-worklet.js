// Click Guard v2: split-band, speech-aware look-ahead transient suppressor.
// Runs after speech isolation and before the residual gate / tone stage.
//
// Five upgrades over v1:
//  1. Click-gated 40 ms slow baseline: during a detected click (up to 22 ms),
//     the spike is replaced with the pre-click level in the slow window so
//     rapid typing bursts and double-clicks stay caught without blinding.
//  2. Dual-band sidechain (2 ms broadband + 1 ms 2.8 kHz HPF): catches sharp
//     mouse/key clicks even mid-sentence while ignoring low vocal plosives.
//  3. Speech-aware LR4 split-band ducking (950 Hz crossover, 0 dB flat sum):
//     in silence, ducks full-band (including low mechanical thock); during
//     speech, ducks > 950 Hz heavily while keeping the vocal body intact.
//  4. Proportional soft-knee attenuation (6 dB knee): borderline consonants
//     only get a light touch while sharp clicks receive full configured depth.
//  5. Tightened 4 ms look-ahead + 0.6 ms attack + 18 ms hold: saves 6 ms of
//     latency, avoids muting preceding syllables, and covers keycap tails.

const PARAMS = {
  lookMs: 4,
  fastMs: 2,
  fastHiMs: 1,
  slowMs: 40,
  maxFreezeMs: 14,
  ratio: 3.5,
  hiRatioScale: 1.15,
  kneeDb: 8,
  floorDb: -50,
  hiFloorDb: -36,
  holdMs: 15,
  releaseMs: 18,
  attackMs: 0.6,
  depthDb: 26,
  crossoverHz: 950,
  sidechainHpHz: 5500,
  voiceLowDb: -42,
  voiceHighDb: -28,
  voiceLowDuckScale: 0.15, // during speech, duck < 950 Hz by only 15% of dB cut
};

function butterworthLP(fc, sr) {
  const w0 = (2 * Math.PI * fc) / sr;
  const cos = Math.cos(w0);
  const sin = Math.sin(w0);
  const alpha = sin / Math.SQRT2;
  const a0 = 1 + alpha;
  return {
    b0: ((1 - cos) * 0.5) / a0,
    b1: (1 - cos) / a0,
    b2: ((1 - cos) * 0.5) / a0,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha) / a0,
  };
}

function butterworthHP(fc, sr) {
  const w0 = (2 * Math.PI * fc) / sr;
  const cos = Math.cos(w0);
  const sin = Math.sin(w0);
  const alpha = sin / Math.SQRT2;
  const a0 = 1 + alpha;
  return {
    b0: ((1 + cos) * 0.5) / a0,
    b1: -(1 + cos) / a0,
    b2: ((1 + cos) * 0.5) / a0,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha) / a0,
  };
}

function makeBiquadState() {
  return { z1: 0, z2: 0 };
}

function runBiquad(x, c, s) {
  const y = c.b0 * x + s.z1;
  s.z1 = c.b1 * x - c.a1 * y + s.z2;
  s.z2 = c.b2 * x - c.a2 * y;
  return y;
}

class ClickGuardProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = { ...PARAMS, ...(options.processorOptions || {}) };
    this.enabled = o.enabled !== false;
    this.look = Math.max(1, Math.round((sampleRate * o.lookMs) / 1000));
    this.F = Math.max(2, Math.round((sampleRate * o.fastMs) / 1000));
    this.FHi = Math.max(2, Math.round((sampleRate * o.fastHiMs) / 1000));
    this.S = Math.max(this.F + 8, Math.round((sampleRate * o.slowMs) / 1000));

    let size = 1;
    while (size < this.S + this.look + 32) size <<= 1;
    this.mask = size - 1;
    this.rawL = new Float32Array(size);
    this.rawR = new Float32Array(size);
    this.fastBbSq = new Float32Array(size);
    this.fastHiSq = new Float32Array(size);
    this.slowBbSq = new Float32Array(size);
    this.slowHiSq = new Float32Array(size);
    this.slowLowSq = new Float32Array(size);
    this.w = 0;
    this.fastBbSum = 0;
    this.fastHiSum = 0;
    this.slowBbSum = 0;
    this.slowHiSum = 0;
    this.slowLowSum = 0;
    this.freezeSamples = 0;
    this.maxFreezeSamples = Math.round((sampleRate * o.maxFreezeMs) / 1000);

    // Sidechain filters (mono detection path): 4th-order 5.5 kHz HPF for clicks
    // (rejects voiced speech formants up to ~4 kHz while catching broadband click
    // impulses mid-sentence), and 950 Hz LPF for pre-click voice presence.
    this.scHpCoeff = butterworthHP(o.sidechainHpHz, sampleRate);
    this.scHpState1 = makeBiquadState();
    this.scHpState2 = makeBiquadState();
    this.scLpCoeff = butterworthLP(o.crossoverHz, sampleRate);
    this.scLpState = makeBiquadState();

    // LR4 crossover (cascaded 2nd-order Butterworth LP & HP at 950 Hz) per output channel.
    // |LP4(jw) + HP4(jw)| === 1.0000 at every frequency.
    this.xoLp = butterworthLP(o.crossoverHz, sampleRate);
    this.xoHp = butterworthHP(o.crossoverHz, sampleRate);
    this.lpL1 = makeBiquadState();
    this.lpL2 = makeBiquadState();
    this.hpL1 = makeBiquadState();
    this.hpL2 = makeBiquadState();
    this.lpR1 = makeBiquadState();
    this.lpR2 = makeBiquadState();
    this.hpR1 = makeBiquadState();
    this.hpR2 = makeBiquadState();

    this.counter = 0;
    this.gainHigh = 1;
    this.gainLow = 1;
    this.hold = 0;
    this.holdHighDb = 0;
    this.holdLowDb = 0;
    this.minGain = 1;
    this.telemetrySamples = 0;
    this.telemetryInterval = Math.max(256, Math.round(sampleRate * 0.05));
    this.lastReportedActive = false;

    this.floor = 10 ** (o.floorDb / 20);
    this.hiFloor = 10 ** (o.hiFloorDb / 20);
    this.ratio = o.ratio ?? PARAMS.ratio;
    this.hiRatioScale = o.hiRatioScale ?? PARAMS.hiRatioScale;
    this.kneeDb = o.kneeDb ?? PARAMS.kneeDb;
    this.depthDb = Math.max(0, Math.min(36, o.depthDb ?? PARAMS.depthDb));
    this.voiceLowDb = o.voiceLowDb;
    this.voiceSpanDb = Math.max(1, o.voiceHighDb - o.voiceLowDb);
    this.voiceLowDuckScale = o.voiceLowDuckScale;
    this.holdSamples = Math.round((sampleRate * o.holdMs) / 1000);
    this.aAtt = Math.exp(-1 / ((o.attackMs * sampleRate) / 1000));
    this.aRel = Math.exp(-1 / ((o.releaseMs * sampleRate) / 1000));

    this.port.onmessage = (event) => {
      const data = event.data;
      if (!data) return;
      if (data.type === 'SET_ENABLED') this.enabled = data.enabled !== false;
      if (data.type === 'SET_PARAMS') {
        if (Number.isFinite(data.ratio)) this.ratio = Math.max(1.5, Math.min(8, data.ratio));
        if (Number.isFinite(data.depthDb)) {
          this.depthDb = Math.max(0, Math.min(36, data.depthDb));
        }
      }
    };
    this.port.postMessage({ type: 'PROCESSOR_READY' });
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || !output[0]) return true;
    const outL = output[0];
    const outR = output[1];
    const inpL = input && input[0];
    const inpR = input && input[1];
    if (!inpL) {
      outL.fill(0);
      if (outR) outR.fill(0);
      return true;
    }

    const {
      mask, F, FHi, S, look, rawL, rawR,
      fastBbSq, fastHiSq, slowBbSq, slowHiSq, slowLowSq,
      scHpCoeff, scHpState1, scHpState2, scLpCoeff, scLpState,
      xoLp, xoHp, lpL1, lpL2, hpL1, hpL2, lpR1, lpR2, hpR1, hpR2,
      maxFreezeSamples, floor, hiFloor, ratio, hiRatioScale, kneeDb, depthDb,
      voiceLowDb, voiceSpanDb, voiceLowDuckScale,
      holdSamples, aAtt, aRel, enabled,
    } = this;

    let {
      w, fastBbSum, fastHiSum, slowBbSum, slowHiSum, slowLowSum, freezeSamples,
      gainHigh, gainLow, hold, holdHighDb, holdLowDb, minGain,
    } = this;
    const hasStereoIn = !!inpR;
    const warmup = S + 4;

    for (let i = 0; i < outL.length; i++) {
      const l = inpL[i];
      const r = hasStereoIn ? inpR[i] : l;
      const x = hasStereoIn ? 0.5 * (l + r) : l;

      // Sidechain band extraction on incoming (pre-delay) mono sum.
      const xHi = runBiquad(runBiquad(x, scHpCoeff, scHpState1), scHpCoeff, scHpState2);
      const xLo = runBiquad(x, scLpCoeff, scLpState);
      const bbSq = x * x;
      const hiSq = xHi * xHi;
      const loSq = xLo * xLo;

      w = (w + 1) & mask;
      rawL[w] = l;
      if (outR) rawR[w] = r;

      fastBbSq[w] = bbSq;
      fastHiSq[w] = hiSq;
      fastBbSum += bbSq - fastBbSq[(w - F) & mask];
      fastHiSum += hiSq - fastHiSq[(w - FHi) & mask];
      if (fastBbSum < 0) fastBbSum = 0;
      if (fastHiSum < 0) fastHiSum = 0;

      // Current slow baseline RMS before inserting this sample.
      const curSlowBbMean = slowBbSum / S;
      const curSlowHiMean = slowHiSum / S;
      const curSlowLowMean = slowLowSum / S;
      const slowBbR = Math.sqrt(curSlowBbMean);
      const slowHiR = Math.sqrt(curSlowHiMean);

      const fastBbR = Math.sqrt(fastBbSum / F);
      const fastHiR = Math.sqrt(fastHiSum / FHi);

      const bbRatio = fastBbR > floor ? fastBbR / Math.max(slowBbR, 1e-7) : 0;
      const hiRatio = fastHiR > hiFloor ? (fastHiR / Math.max(slowHiR, 1e-7)) / hiRatioScale : 0;
      const peakRatio = bbRatio > hiRatio ? bbRatio : hiRatio;

      this.counter++;
      const ready = this.counter >= warmup;
      const spiking = ready && peakRatio > ratio;

      if (enabled && spiking && depthDb > 0 && (hold === 0 || freezeSamples < maxFreezeSamples)) {
        // Proportional soft-knee ducking: 0% at threshold, 100% at +kneeDb over threshold.
        const overDb = 20 * Math.log10(peakRatio / ratio);
        const severity = Math.min(1, overDb / kneeDb);
        const cutHighDb = depthDb * severity;

        // Speech-aware split-band: if pre-click low-band vocal energy is present,
        // keep < 950 Hz vocal body mostly intact while ducking > 950 Hz click heavily.
        const slowLowDb = 10 * Math.log10(curSlowLowMean + 1e-14);
        const speechPresence = Math.max(0, Math.min(1, (slowLowDb - voiceLowDb) / voiceSpanDb));
        const lowScale = 1 - speechPresence * (1 - voiceLowDuckScale);
        const cutLowDb = cutHighDb * lowScale;

        // Rising-edge hold: start a single hold window on trigger and allow peak
        // depth updates during the transient, without extending hold onto speech onsets.
        if (hold === 0) {
          hold = holdSamples;
          holdHighDb = cutHighDb;
          holdLowDb = cutLowDb;
        } else {
          if (cutHighDb > holdHighDb) holdHighDb = cutHighDb;
          if (cutLowDb > holdLowDb) holdLowDb = cutLowDb;
        }
      }

      // Click-gated slow baseline: while a click is actively held (bounded by
      // maxFreezeSamples = 22 ms), cap the sample inserted into the 40 ms slow
      // ring at the current clean baseline so consecutive rapid keystrokes don't
      // inflate the reference floor, while sustained speech adapts right after 22 ms.
      const gatingSlow = ready && hold > 0;
      if (!gatingSlow) freezeSamples = 0;
      let insBb = bbSq;
      let insHi = hiSq;
      let insLo = loSq;
      if (gatingSlow && freezeSamples < maxFreezeSamples) {
        freezeSamples++;
        if (insBb > curSlowBbMean) insBb = curSlowBbMean;
        if (insHi > curSlowHiMean) insHi = curSlowHiMean;
        if (insLo > curSlowLowMean) insLo = curSlowLowMean;
      }
      const oldIdx = (w - S) & mask;
      slowBbSum += insBb - slowBbSq[oldIdx];
      slowHiSum += insHi - slowHiSq[oldIdx];
      slowLowSum += insLo - slowLowSq[oldIdx];
      slowBbSq[w] = insBb;
      slowHiSq[w] = insHi;
      slowLowSq[w] = insLo;
      if (slowBbSum < 0) slowBbSum = 0;
      if (slowHiSum < 0) slowHiSum = 0;
      if (slowLowSum < 0) slowLowSum = 0;

      if (hold > 0) {
        hold--;
        if (hold === 0) {
          holdHighDb = 0;
          holdLowDb = 0;
        }
      }

      const targetHigh = enabled && hold > 0 ? 10 ** (-holdHighDb / 20) : 1;
      const targetLow = enabled && hold > 0 ? 10 ** (-holdLowDb / 20) : 1;
      gainHigh = targetHigh < gainHigh
        ? targetHigh + (gainHigh - targetHigh) * aAtt
        : targetHigh + (gainHigh - targetHigh) * aRel;
      gainLow = targetLow < gainLow
        ? targetLow + (gainLow - targetLow) * aAtt
        : targetLow + (gainLow - targetLow) * aRel;

      if (gainHigh < minGain) minGain = gainHigh;

      // Apply LR4 split-band crossover to the look-ahead delayed stereo audio.
      const readIdx = (w - look) & mask;
      const dL = rawL[readIdx];
      const lowL = runBiquad(runBiquad(dL, xoLp, lpL1), xoLp, lpL2);
      const highL = runBiquad(runBiquad(dL, xoHp, hpL1), xoHp, hpL2);
      outL[i] = lowL * gainLow + highL * gainHigh;

      if (outR) {
        const dR = rawR[readIdx];
        const lowR = runBiquad(runBiquad(dR, xoLp, lpR1), xoLp, lpR2);
        const highR = runBiquad(runBiquad(dR, xoHp, hpR1), xoHp, hpR2);
        outR[i] = lowR * gainLow + highR * gainHigh;
      }
    }

    this.w = w;
    this.fastBbSum = fastBbSum;
    this.fastHiSum = fastHiSum;
    this.slowBbSum = slowBbSum;
    this.slowHiSum = slowHiSum;
    this.slowLowSum = slowLowSum;
    this.freezeSamples = freezeSamples;
    this.gainHigh = gainHigh;
    this.gainLow = gainLow;
    this.hold = hold;
    this.holdHighDb = holdHighDb;
    this.holdLowDb = holdLowDb;
    this.minGain = minGain;

    this.telemetrySamples += outL.length;
    if (this.telemetrySamples >= this.telemetryInterval) {
      const reductionDb = this.enabled && this.minGain < 0.995
        ? -20 * Math.log10(Math.max(this.minGain, 1e-4))
        : 0;
      const active = reductionDb > 0.25;
      if (active || this.lastReportedActive) {
        this.port.postMessage({ type: 'TELEMETRY', reductionDb });
        this.lastReportedActive = active;
      }
      this.minGain = 1;
      this.telemetrySamples = 0;
    }
    return true;
  }
}

registerProcessor('click-guard-processor', ClickGuardProcessor);

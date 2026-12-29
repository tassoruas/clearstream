// Dynamic split-band de-esser. Extracts the vocal sibilance band (~5–9.5 kHz,
// centered at 6.8 kHz via a unity-peak bandpass biquad) and dynamically ducks
// only that band when high-frequency sibilance spikes relative to broadband
// speech energy. Stereo-linked detection keeps L/R imaging centered while
// leaving vowels and warmth completely untouched. Amount 0 = pure unity bypass.

const DEFAULTS = {
  amount: 0, // 0–100 %; 100 % = up to 12 dB dynamic sibilance cut
  centerHz: 6800,
  q: 1.4,
  floorDb: -46,
  attackMs: 1.5,
  releaseMs: 25,
  sibAttackMs: 1.5,
  sibReleaseMs: 18,
  fullAttackMs: 3,
  fullReleaseMs: 35,
};

class DeEsserProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = { ...DEFAULTS, ...(options.processorOptions || {}) };
    this.amount = Math.max(0, Math.min(100, Number(o.amount) || 0));

    // Constant-0 dB-peak RBJ bandpass biquad: H(f0) = 1 with 0° phase shift,
    // so out = x - (1 - g) * bp(x) yields a guaranteed stable dynamic notch.
    const w0 = (2 * Math.PI * o.centerHz) / sampleRate;
    const alpha = Math.sin(w0) / (2 * o.q);
    const a0 = 1 + alpha;
    this.b0 = alpha / a0;
    this.b2 = -alpha / a0;
    this.a1 = (-2 * Math.cos(w0)) / a0;
    this.a2 = (1 - alpha) / a0;

    // Transposed Direct Form II state per channel.
    this.z1L = 0;
    this.z2L = 0;
    this.z1R = 0;
    this.z2R = 0;

    this.floor = 10 ** (o.floorDb / 20);
    this.aAtt = Math.exp(-1 / ((o.attackMs * sampleRate) / 1000));
    this.aRel = Math.exp(-1 / ((o.releaseMs * sampleRate) / 1000));
    this.aSibAtt = 1 - Math.exp(-1 / ((o.sibAttackMs * sampleRate) / 1000));
    this.aSibRel = 1 - Math.exp(-1 / ((o.sibReleaseMs * sampleRate) / 1000));
    this.aFullAtt = 1 - Math.exp(-1 / ((o.fullAttackMs * sampleRate) / 1000));
    this.aFullRel = 1 - Math.exp(-1 / ((o.fullReleaseMs * sampleRate) / 1000));

    this.sibEnvSq = 0;
    this.fullEnvSq = 0;
    this.gain = 1;
    this.minGain = 1;
    this.telemetrySamples = 0;
    this.telemetryInterval = Math.max(256, Math.round(sampleRate * 0.05));
    this.lastReportedActive = false;

    this.port.onmessage = (event) => {
      const data = event.data;
      if (!data || data.type !== 'SET_PARAMS') return;
      if (Number.isFinite(data.amount)) {
        this.amount = Math.max(0, Math.min(100, data.amount));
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

    const amount = this.amount;
    if (amount <= 0) {
      outL.set(inpL);
      if (outR) outR.set(inpR || inpL);
      this.gain = 1;
      this.minGain = 1;
      this.telemetrySamples += outL.length;
      if (this.telemetrySamples >= this.telemetryInterval) {
        if (this.lastReportedActive) {
          this.port.postMessage({ type: 'TELEMETRY', reductionDb: 0 });
          this.lastReportedActive = false;
        }
        this.telemetrySamples = 0;
      }
      return true;
    }

    const { b0, b2, a1, a2, floor, aAtt, aRel, aSibAtt, aSibRel, aFullAtt, aFullRel } = this;
    const frac = amount / 100;
    const maxCutDb = 12 * frac;
    const threshRatio = 0.28 - 0.10 * frac;
    const hasStereoIn = !!inpR;
    let { z1L, z2L, z1R, z2R, sibEnvSq, fullEnvSq, gain, minGain } = this;

    for (let i = 0; i < outL.length; i++) {
      const l = inpL[i];
      const r = hasStereoIn ? inpR[i] : l;

      const sibL = b0 * l + z1L;
      z1L = z2L - a1 * sibL;
      z2L = b2 * l - a2 * sibL;

      let sibR = sibL;
      if (hasStereoIn) {
        sibR = b0 * r + z1R;
        z1R = z2R - a1 * sibR;
        z2R = b2 * r - a2 * sibR;
      }

      const fullM = hasStereoIn ? 0.5 * (l + r) : l;
      const sibM = hasStereoIn ? 0.5 * (sibL + sibR) : sibL;
      const sibSq = sibM * sibM;
      const fullSq = fullM * fullM;

      sibEnvSq += (sibSq - sibEnvSq) * (sibSq > sibEnvSq ? aSibAtt : aSibRel);
      fullEnvSq += (fullSq - fullEnvSq) * (fullSq > fullEnvSq ? aFullAtt : aFullRel);

      const sibRms = Math.sqrt(sibEnvSq);
      const fullRms = Math.sqrt(fullEnvSq);
      let reductionDb = 0;
      if (sibRms > floor) {
        const ratio = sibRms / (fullRms + 1e-6);
        if (ratio > threshRatio) {
          const excess = Math.min(1, (ratio - threshRatio) / 0.35);
          reductionDb = excess * maxCutDb;
        }
      }

      const target = 10 ** (-reductionDb / 20);
      gain = target < gain ? target + (gain - target) * aAtt : target + (gain - target) * aRel;
      if (gain < minGain) minGain = gain;

      const cut = 1 - gain;
      outL[i] = l - cut * sibL;
      if (outR) outR[i] = r - cut * sibR;
    }

    this.z1L = z1L;
    this.z2L = z2L;
    this.z1R = z1R;
    this.z2R = z2R;
    this.sibEnvSq = sibEnvSq;
    this.fullEnvSq = fullEnvSq;
    this.gain = gain;
    this.minGain = minGain;

    this.telemetrySamples += outL.length;
    if (this.telemetrySamples >= this.telemetryInterval) {
      const reductionDb = this.minGain < 0.995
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

registerProcessor('de-esser-processor', DeEsserProcessor);

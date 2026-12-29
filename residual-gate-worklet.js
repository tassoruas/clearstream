// Residual gate: an optional downward expander after the isolators and click
// guard. It smoothly attenuates material that sits below a user-set level, so
// quiet background beds, room tone or faint voices in pauses can be pushed
// further down. Strength 0 = pure bypass (unity gain). Because a high threshold
// can also clip quiet speech tails, this stage is off by default and exposed
// only as an advanced control.

const DEFAULTS = {
  strength: 0, // 0–100 %; 100 % = up to 24 dB of attenuation under the threshold
  thresholdDb: -55, // −75…−30 dBFS
  kneeDb: 6,
  holdMs: 14, // brief syllable-tail hold so soft endings stay natural while closing crisply in pauses
  closeMs: 18, // smooth gain reduction when a signal falls under the threshold
  openMs: 6, // quick gain recovery when speech returns so word onsets stay intact
  envAttackMs: 2,
  envReleaseMs: 12,
};

class ResidualGateProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = { ...DEFAULTS, ...(options.processorOptions || {}) };
    this.strength = Math.max(0, Math.min(100, o.strength));
    this.thresholdDb = Math.max(-90, Math.min(-10, o.thresholdDb));
    this.kneeDb = o.kneeDb;
    this.holdSamples = Math.round((o.holdMs * sampleRate) / 1000);
    this.holdRemaining = 0;
    this.aClose = Math.exp(-1 / ((o.closeMs * sampleRate) / 1000));
    this.aOpen = Math.exp(-1 / ((o.openMs * sampleRate) / 1000));
    this.aEnvAttack = 1 - Math.exp(-1 / ((o.envAttackMs * sampleRate) / 1000));
    this.aEnvRelease = Math.exp(-1 / ((o.envReleaseMs * sampleRate) / 1000));
    this.envSq = 0;
    this.gain = 1;
    this.telemetrySamples = 0;
    this.telemetryInterval = Math.max(256, Math.round(sampleRate * 0.05));
    this.lastReportedActive = false;
    this.port.onmessage = (event) => {
      const data = event.data;
      if (!data || data.type !== 'SET_PARAMS') return;
      if (Number.isFinite(data.strength)) this.strength = Math.max(0, Math.min(100, data.strength));
      if (Number.isFinite(data.thresholdDb)) this.thresholdDb = Math.max(-90, Math.min(-10, data.thresholdDb));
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
    const maxDepthDb = (24 * this.strength) / 100;
    const knee = this.kneeDb;
    const threshold = this.thresholdDb;
    const holdSamples = this.holdSamples;
    const hasStereoIn = !!inpR;
    let { envSq, gain, holdRemaining } = this;
    for (let i = 0; i < outL.length; i++) {
      const l = inpL[i];
      const r = hasStereoIn ? inpR[i] : l;
      const x = hasStereoIn ? 0.5 * (l + r) : l;
      const sq = x * x;
      // One-pole RMS envelope: quick to follow consonants, slow to fall.
      envSq = sq > envSq
        ? envSq + (sq - envSq) * this.aEnvAttack
        : envSq + (sq - envSq) * (1 - this.aEnvRelease);
      let reductionDb = 0;
      if (maxDepthDb > 0 && envSq > 0) {
        const levelDb = 10 * Math.log10(envSq + 1e-20);
        if (levelDb >= threshold + knee) {
          holdRemaining = holdSamples;
          reductionDb = 0;
        } else if (holdRemaining > 0) {
          holdRemaining--;
          reductionDb = 0;
        } else if (levelDb <= threshold - knee) {
          reductionDb = maxDepthDb;
        } else {
          reductionDb = ((threshold + knee - levelDb) / (2 * knee)) * maxDepthDb;
        }
      }
      const target = 10 ** (-reductionDb / 20);
      gain = target < gain ? target + (gain - target) * this.aClose : target + (gain - target) * this.aOpen;
      outL[i] = l * gain;
      if (outR) outR[i] = r * gain;
    }
    this.envSq = envSq;
    this.gain = gain;
    this.holdRemaining = holdRemaining;

    this.telemetrySamples += outL.length;
    if (this.telemetrySamples >= this.telemetryInterval) {
      const reductionDb = maxDepthDb > 0 && gain < 0.995
        ? -20 * Math.log10(Math.max(gain, 1e-4))
        : 0;
      const active = reductionDb > 0.25;
      if (active || this.lastReportedActive) {
        this.port.postMessage({ type: 'TELEMETRY', reductionDb });
        this.lastReportedActive = active;
      }
      this.telemetrySamples = 0;
    }
    return true;
  }
}

registerProcessor('residual-gate-processor', ResidualGateProcessor);

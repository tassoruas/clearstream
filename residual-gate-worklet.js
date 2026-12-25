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
    this.aClose = Math.exp(-1 / ((o.closeMs * sampleRate) / 1000));
    this.aOpen = Math.exp(-1 / ((o.openMs * sampleRate) / 1000));
    this.aEnvAttack = 1 - Math.exp(-1 / ((o.envAttackMs * sampleRate) / 1000));
    this.aEnvRelease = Math.exp(-1 / ((o.envReleaseMs * sampleRate) / 1000));
    this.envSq = 0;
    this.gain = 1;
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
    const out = output[0];
    const inp = input && input[0];
    if (!inp) {
      out.fill(0);
      return true;
    }
    const maxDepthDb = (24 * this.strength) / 100;
    const knee = this.kneeDb;
    const threshold = this.thresholdDb;
    let { envSq, gain } = this;
    for (let i = 0; i < out.length; i++) {
      const x = inp[i];
      const sq = x * x;
      // One-pole RMS envelope: quick to follow consonants, slow to fall.
      envSq = sq > envSq
        ? envSq + (sq - envSq) * this.aEnvAttack
        : envSq + (sq - envSq) * (1 - this.aEnvRelease);
      let reductionDb = 0;
      if (maxDepthDb > 0 && envSq > 0) {
        const levelDb = 10 * Math.log10(envSq + 1e-20);
        if (levelDb <= threshold - knee) reductionDb = maxDepthDb;
        else if (levelDb < threshold + knee) reductionDb = ((threshold + knee - levelDb) / (2 * knee)) * maxDepthDb;
      }
      const target = 10 ** (-reductionDb / 20);
      gain = target < gain ? target + (gain - target) * this.aClose : target + (gain - target) * this.aOpen;
      out[i] = x * gain;
    }
    this.envSq = envSq;
    this.gain = gain;
    return true;
  }
}

registerProcessor('residual-gate-processor', ResidualGateProcessor);

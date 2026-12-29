// Speech-gated Auto-Leveler (Night Mode AGC). Runs after voice EQ and before
// the manual Voice boost + limiter stage. It measures broadband speech RMS and
// smoothly rides gain toward a consistent −18 dBFS target (+12 dB max boost for
// quiet speakers, −12 dB max cut for loud shouts/alerts). Below −40 dBFS
// (speech pauses), gain freezes instead of boosting background noise. Stereo-
// linked detection preserves L/R balance. Disabled = pure unity bypass.

const DEFAULTS = {
  enabled: false,
  targetDb: -18,
  gateDb: -40,
  maxBoostDb: 12,
  maxCutDb: -12,
  envAttackMs: 35,
  envReleaseMs: 220,
  gainAttackMs: 80,
  gainReleaseMs: 450,
  idleBoostReturnMs: 1200,
  idleReturnMs: 3000,
  bypassFadeMs: 40,
};

class AutoLevelerProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = { ...DEFAULTS, ...(options.processorOptions || {}) };
    this.enabled = o.enabled === true;
    this.targetDb = o.targetDb;
    this.gateDb = o.gateDb;
    this.maxBoostDb = o.maxBoostDb;
    this.maxCutDb = o.maxCutDb;

    this.aEnvAtt = 1 - Math.exp(-1 / ((o.envAttackMs * sampleRate) / 1000));
    this.aEnvRel = 1 - Math.exp(-1 / ((o.envReleaseMs * sampleRate) / 1000));
    this.aGainAtt = Math.exp(-1 / ((o.gainAttackMs * sampleRate) / 1000));
    this.aGainRel = Math.exp(-1 / ((o.gainReleaseMs * sampleRate) / 1000));
    this.aIdleBoostRet = Math.exp(-1 / ((o.idleBoostReturnMs * sampleRate) / 1000));
    this.aIdleRet = Math.exp(-1 / ((o.idleReturnMs * sampleRate) / 1000));
    this.aBypass = Math.exp(-1 / ((o.bypassFadeMs * sampleRate) / 1000));

    this.envSq = 0;
    this.gainDb = 0;
    this.telemetrySamples = 0;
    this.telemetryInterval = Math.max(256, Math.round(sampleRate * 0.1));
    this.lastReported = 0;

    this.port.onmessage = (event) => {
      const data = event.data;
      if (!data) return;
      if (data.type === 'SET_ENABLED') this.enabled = data.enabled === true;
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

    const enabled = this.enabled;
    if (!enabled && Math.abs(this.gainDb) < 0.02) {
      outL.set(inpL);
      if (outR) outR.set(inpR || inpL);
      this.gainDb = 0;
      this.telemetrySamples += outL.length;
      if (this.telemetrySamples >= this.telemetryInterval) {
        if (this.lastReported !== 0) {
          this.port.postMessage({ type: 'TELEMETRY', gainDb: 0 });
          this.lastReported = 0;
        }
        this.telemetrySamples = 0;
      }
      return true;
    }

    const {
      targetDb, gateDb, maxBoostDb, maxCutDb,
      aEnvAtt, aEnvRel, aGainAtt, aGainRel, aIdleBoostRet, aIdleRet, aBypass,
    } = this;
    const hasStereoIn = !!inpR;
    let { envSq, gainDb } = this;

    for (let i = 0; i < outL.length; i++) {
      const l = inpL[i];
      const r = hasStereoIn ? inpR[i] : l;
      const x = hasStereoIn ? 0.5 * (l + r) : l;
      const sq = x * x;

      envSq += (sq - envSq) * (sq > envSq ? aEnvAtt : aEnvRel);

      if (!enabled) {
        gainDb *= aBypass;
      } else {
        const levelDb = 10 * Math.log10(envSq + 1e-12);
        if (levelDb >= gateDb) {
          const desiredDb = Math.max(maxCutDb, Math.min(maxBoostDb, targetDb - levelDb));
          const coeff = desiredDb < gainDb ? aGainAtt : aGainRel;
          gainDb = desiredDb + (gainDb - desiredDb) * coeff;
        } else {
          // Speech pause: drift positive boost back toward 0 dB faster so residual
          // background bursts between sentences aren't amplified by lingering boost.
          gainDb *= gainDb > 0 ? aIdleBoostRet : aIdleRet;
        }
      }

      const g = 10 ** (gainDb / 20);
      outL[i] = l * g;
      if (outR) outR[i] = r * g;
    }

    this.envSq = envSq;
    this.gainDb = gainDb;

    this.telemetrySamples += outL.length;
    if (this.telemetrySamples >= this.telemetryInterval) {
      const reported = enabled && Math.abs(gainDb) >= 0.3 ? +gainDb.toFixed(1) : 0;
      if (reported !== this.lastReported) {
        this.port.postMessage({ type: 'TELEMETRY', gainDb: reported });
        this.lastReported = reported;
      }
      this.telemetrySamples = 0;
    }
    return true;
  }
}

registerProcessor('auto-leveler-processor', AutoLevelerProcessor);

// Click / keystroke transient guard. Runs after speech isolation and before the
// tone stage. It compares a 2 ms RMS window with a 40 ms RMS window; a short
// spike that towers over the recent level ducks the output for a few tens of
// milliseconds. A 10 ms look-ahead gives the gain time to close before the
// transient reaches the output, and the slow 40 ms baseline ignores steady
// ambience and voiced speech. When disabled it still delays by lookMs so the
// graph latency is constant across the toggle.

const PARAMS = {
  lookMs: 10,
  fastMs: 2,
  slowMs: 40,
  ratio: 3.5,
  floorDb: -50,
  holdMs: 14,
  releaseMs: 20,
  attackMs: 0.2,
  depthDb: 26,
};

class ClickGuardProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = { ...PARAMS, ...(options.processorOptions || {}) };
    this.enabled = o.enabled !== false;
    this.look = Math.max(1, Math.round((sampleRate * o.lookMs) / 1000));
    this.F = Math.max(2, Math.round((sampleRate * o.fastMs) / 1000));
    this.S = Math.max(this.F + 8, Math.round((sampleRate * o.slowMs) / 1000));
    let size = 1;
    while (size < this.S + this.look + 32) size <<= 1;
    this.mask = size - 1;
    this.raw = new Float32Array(size);
    this.fastSq = new Float32Array(size);
    this.slowSq = new Float32Array(size);
    this.w = 0;
    this.fastSum = 0;
    this.slowSum = 0;
    this.counter = 0;
    this.gain = 1;
    this.hold = 0;
    this.floor = 10 ** (o.floorDb / 20);
    this.ratio = o.ratio ?? PARAMS.ratio;
    const depthDb = Math.max(0, Math.min(36, o.depthDb ?? PARAMS.depthDb));
    this.depth = 10 ** (-depthDb / 20);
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
          const d = Math.max(0, Math.min(36, data.depthDb));
          this.depth = 10 ** (-d / 20);
        }
      }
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

    const { mask, F, S, look, raw, fastSq, slowSq } = this;
    let { w, fastSum, slowSum, gain, hold } = this;
    for (let i = 0; i < out.length; i++) {
      const x = inp[i];
      const sq = x * x;
      w = (w + 1) & mask;
      raw[w] = x;
      fastSq[w] = sq;
      slowSq[w] = sq;
      fastSum += sq;
      slowSum += sq;
      fastSum -= fastSq[(w - F) & mask];
      slowSum -= slowSq[(w - S) & mask];
      if (fastSum < 0) fastSum = 0;
      if (slowSum < 0) slowSum = 0;

      this.counter++;
      if ((this.counter & 7) === 0 && this.counter >= S + 4) {
        const fastR = Math.sqrt(fastSum / F);
        const slowR = Math.sqrt(slowSum / S);
        if (this.enabled && fastR > this.floor && fastR > slowR * this.ratio) {
          hold = this.holdSamples;
        }
      }
      if (hold > 0) hold--;
      const target = this.enabled && hold > 0 ? this.depth : 1;
      gain = target < gain ? target + (gain - target) * this.aAtt : target + (gain - target) * this.aRel;
      out[i] = raw[(w - look) & mask] * gain;
    }
    this.w = w;
    this.fastSum = fastSum;
    this.slowSum = slowSum;
    this.gain = gain;
    this.hold = hold;
    return true;
  }
}

registerProcessor('click-guard-processor', ClickGuardProcessor);

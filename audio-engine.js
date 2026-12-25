// Real-time speech/noise filter graph, hosted in the hidden offscreen document.
//
//   stereo tab audio ─▶ mono downmix ─▶ low-cut high-pass (80 Hz default, 40–240 Hz)
//     ─▶ Primary Neural Isolator (48 kHz):
//          • Studio AI (default): DPDFNet-2 48 kHz HR (Dual-Path RNN + DeepFilterNet2)
//            with 4-hop phase-aligned perceptual spectral post-filter & wet/dry blend
//          • Lite AI (optional): FastEnhancer_S (ultra-light 48 kHz WASM)
//     ─┬─▶ dry path ───────────────────────────────────────────────┐
//      └─▶ GTCRN second speech pass (optional extra cleanup) ─────┴─▶ afterIsolation
//     ─▶ click guard (look-ahead transient ducker, optional) ─▶ residual gate (optional)
//     ─▶ presence EQ ─▶ gentle compressor ─▶ voice boost ─▶ limiter ─▶ safety ceiling ─▶ fade in/out ─▶ speakers
//
// The primary isolator runs in a dedicated Web Worker over SharedArrayBuffer ring
// buffers, bridged by ring-buffer-audio-processor.js. The speech path is deliberately
// mono so both ears stay phase-coherent without stereo warble. Switching between Studio AI
// and Lite AI hot-swaps the primary worker with a short fade without dropping tab capture.

import { normalizeSettings } from './settings.js';

const SAMPLE_RATE = 48000;
const CHANNELS = 2;
const FE_HOP = 512;
const DPDF_HOP = 480; // 10 ms at 48 kHz
const PREFILL_FRAMES = Math.round(0.048 * SAMPLE_RATE); // 48 ms jitter cushion
const CLEANUP_MAKEUP_STUDIO = 1.05; // +0.4 dB: DPDFNet-2 → GTCRN preserves voice level closely
const CLEANUP_MAKEUP_LITE = 1.19; // +1.5 dB: offsets the voice level GTCRN removes after FastEnhancer
const CLICK_GUARD_MAKEUP = 1.0;
const clickDepthDb = (strength) => Math.min(36, Math.max(0, (26 * (Number(strength) || 0)) / 100));
const RING_MS = 160;
const RING_FRAMES = Math.ceil((SAMPLE_RATE * CHANNELS * RING_MS) / 1000);
const RING_BYTES = RING_FRAMES * Float32Array.BYTES_PER_ELEMENT + 8;

const here = (path) => new URL(path, import.meta.url).href;

const URLS = {
  ringWorklet: here('./vendor/fastenhancer/ring-buffer-audio-processor.js'),
  gtcrnWorklet: here('./vendor/gtcrn/gtcrn-worklet.js'),
  clickGuardWorklet: here('./click-guard-worklet.js'),
  gateWorklet: here('./residual-gate-worklet.js'),
  // Studio AI (DPDFNet-2 48 kHz HR via ONNX Runtime Web WASM SIMD)
  dpdfWorker: here('./vendor/dpdfnet/dpdfnet-worker.js'),
  dpdfModel: here('./vendor/dpdfnet/dpdfnet2_48khz_hr.onnx'),
  dpdfInitState: here('./vendor/dpdfnet/dpdfnet2_init_state.json'),
  // Lite AI (FastEnhancer_S standalone WASM)
  feWorker: here('./vendor/fastenhancer/fastenhancer-worker.js'),
  feModel: here('./vendor/fastenhancer/fastenhancer_s.wasm'),
  // Second pass
  gtcrnWasm: here('./vendor/gtcrn/gtcrn.wasm'),
};

const bytesCache = new Map();
function fetchBytes(url) {
  let pending = bytesCache.get(url);
  if (!pending) {
    pending = fetch(url)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status} loading ${url.split('/').pop()}`);
        return res.arrayBuffer();
      })
      .catch((err) => {
        bytesCache.delete(url);
        throw err;
      });
    bytesCache.set(url, pending);
  }
  return pending;
}

function waitForProcessor(node, label, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} did not become ready`)), timeoutMs);
    node.port.onmessage = (event) => {
      if (event.data?.type !== 'PROCESSOR_READY') return;
      clearTimeout(timer);
      node.port.onmessage = null;
      resolve();
    };
    node.onprocessorerror = (event) => {
      clearTimeout(timer);
      reject(new Error(event?.message || `${label} failed to start`));
    };
  });
}

async function startPrimaryIsolator(ctx, settings, onFatal) {
  const isStudio = settings.aiModel !== 'lite';
  const hop = isStudio ? DPDF_HOP : FE_HOP;
  const label = isStudio ? 'Studio AI (DPDFNet-2)' : 'Lite AI (FastEnhancer)';
  const rawSab = new SharedArrayBuffer(RING_BYTES);
  const denoisedSab = new SharedArrayBuffer(RING_BYTES);

  const ring = new AudioWorkletNode(ctx, 'ring-buffer-audio-processor', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: CHANNELS,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
    outputChannelCount: [CHANNELS],
    processorOptions: {
      rawSab,
      denoisedSab,
      notifyThreshold: hop * CHANNELS,
      prefillFloats: PREFILL_FRAMES * CHANNELS,
    },
  });
  await waitForProcessor(ring, `${label} audio processor`);

  const worker = isStudio
    ? new Worker(URLS.dpdfWorker, { type: 'module' })
    : new Worker(URLS.feWorker);

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label} timed out while loading`)), 30000);
      worker.onmessage = (event) => {
        const data = event.data || {};
        if (data.type === 'FETCH_WASM') {
          if (isStudio) {
            worker.postMessage({
              command: 'init',
              rawSab,
              denoisedSab,
              modelUrl: URLS.dpdfModel,
              initStateUrl: URLS.dpdfInitState,
              suppressionLevel: settings.removal,
              postFilter: settings.postFilter,
            });
          } else {
            worker.postMessage({
              command: 'init',
              rawSab,
              denoisedSab,
              modelUrl: URLS.feModel,
              suppressionLevel: settings.removal,
            });
          }
        } else if (data.type === 'SETUP_AWP') {
          clearTimeout(timer);
          resolve();
        } else if (data.type === 'ERROR') {
          clearTimeout(timer);
          reject(new Error(data.error || `${label} failed to load`));
        }
      };
      worker.onerror = (event) => {
        clearTimeout(timer);
        reject(new Error(event?.message || `${label} worker crashed`));
      };
    });
  } catch (err) {
    try { worker.postMessage({ command: 'stop' }); } catch {}
    try { worker.terminate(); } catch {}
    try { ring.disconnect(); } catch {}
    throw err;
  }

  const handle = {
    aiModel: isStudio ? 'studio' : 'lite',
    ring,
    worker,
    rawSab,
    denoisedSab,
    alive: true,
  };
  worker.onmessage = (event) => {
    if (handle.alive && event.data?.type === 'ERROR') {
      onFatal?.(new Error(event.data.error || `${label} error`));
    }
  };
  worker.onerror = (event) => {
    if (handle.alive) onFatal?.(new Error(event?.message || `${label} worker crashed`));
  };
  ring.onprocessorerror = (event) => {
    if (handle.alive) onFatal?.(new Error(event?.message || `${label} audio processor crashed`));
  };

  return handle;
}

function stopPrimaryIsolator(iso) {
  if (!iso || !iso.alive) return;
  iso.alive = false;
  try { iso.ring.disconnect(); } catch {}
  try { iso.worker.postMessage({ command: 'stop' }); } catch {}
  setTimeout(() => { try { iso.worker.terminate(); } catch {} }, 80);
}

async function buildCleanupChain(ctx) {
  const wasmBinary = await fetchBytes(URLS.gtcrnWasm);
  const splitter = ctx.createChannelSplitter(CHANNELS);
  const merger = ctx.createChannelMerger(CHANNELS);

  // The speech path is dual-mono, so one GTCRN instance handles mono and its
  // output is copied to both ears. The processor initialises asynchronously and
  // emits silence until ready (no PROCESSOR_READY handshake in this worklet).
  const node = new AudioWorkletNode(ctx, '@sapphi-red/web-noise-suppressor/gtcrn', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 1,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
    outputChannelCount: [1],
    processorOptions: { maxChannels: 1, wasmBinary },
  });
  splitter.connect(node, 0, 0);
  node.connect(merger, 0, 0);
  node.connect(merger, 0, 1);

  return { splitter, merger, nodes: [node] };
}

async function buildClickGuard(ctx, settings, fatal) {
  const node = new AudioWorkletNode(ctx, 'click-guard-processor', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 1,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
    outputChannelCount: [1],
    processorOptions: {
      enabled: settings.clickGuard,
      ratio: settings.clickGuardSensitivity,
      depthDb: clickDepthDb(settings.clickGuardStrength),
    },
  });
  await waitForProcessor(node, 'Click guard');
  node.onprocessorerror = (event) => fatal(new Error(event?.message || 'Click guard processor crashed'));
  return node;
}

async function buildResidualGate(ctx, settings, fatal) {
  const node = new AudioWorkletNode(ctx, 'residual-gate-processor', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 1,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
    outputChannelCount: [1],
    processorOptions: {
      strength: settings.gateStrength,
      thresholdDb: settings.gateThresholdDb,
    },
  });
  await waitForProcessor(node, 'Residual gate');
  node.onprocessorerror = (event) => fatal(new Error(event?.message || 'Residual gate processor crashed'));
  return node;
}

function rmsDb(analyser, buffer) {
  analyser.getFloatTimeDomainData(buffer);
  let sum = 0;
  for (let i = 0; i < buffer.length; i++) sum += buffer[i] * buffer[i];
  return 10 * Math.log10(sum / buffer.length + 1e-12);
}

const cleanupMakeupFor = (aiModel, mix) => {
  const maxMakeup = aiModel === 'lite' ? CLEANUP_MAKEUP_LITE : CLEANUP_MAKEUP_STUDIO;
  return 1 + (maxMakeup - 1) * mix;
};

export async function createEngine(ctx, initialSettings = {}, { onFatal } = {}) {
  if (ctx.sampleRate !== SAMPLE_RATE) {
    throw new Error(`Audio engine needs a 48 kHz context (got ${ctx.sampleRate} Hz)`);
  }

  let settings = normalizeSettings(initialSettings);

  await Promise.all([
    ctx.audioWorklet.addModule(URLS.ringWorklet),
    ctx.audioWorklet.addModule(URLS.gtcrnWorklet),
    ctx.audioWorklet.addModule(URLS.clickGuardWorklet),
    ctx.audioWorklet.addModule(URLS.gateWorklet),
  ]);

  // Input and tone-shaping nodes. A 1-channel explicit GainNode down-mixes the
  // captured stereo tab (speakers rule: 0.5·L + 0.5·R) before the enhancer.
  const input = new GainNode(ctx, {
    channelCount: 1,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
  });
  const highpass = new BiquadFilterNode(ctx, { type: 'highpass', frequency: settings.lowCutHz, Q: 0.707 });
  const swapGate = new GainNode(ctx, { gain: 1 });
  const afterIsolation = new GainNode(ctx);
  const cleanupMix = settings.cleanup ? settings.cleanupAmount / 100 : 0;
  const dryPath = new GainNode(ctx, { gain: 1 - cleanupMix });
  const cleanupPath = new GainNode(ctx, { gain: cleanupMix });
  const cleanupMakeup = new GainNode(ctx, { gain: cleanupMakeupFor(settings.aiModel, cleanupMix) });
  const clickGuardMakeup = new GainNode(ctx, { gain: settings.clickGuard ? CLICK_GUARD_MAKEUP : 1 });
  const presence = new BiquadFilterNode(ctx, {
    type: 'peaking',
    frequency: 3000,
    Q: 0.85,
    gain: settings.clarityDb,
  });
  const leveler = new DynamicsCompressorNode(ctx, {
    threshold: -14,
    knee: 10,
    ratio: 1.8,
    attack: 0.008,
    release: 0.25,
  });
  const boost = new GainNode(ctx, { gain: settings.boost / 100 });
  const limiter = new DynamicsCompressorNode(ctx, {
    threshold: -2.5,
    knee: 0,
    ratio: 20,
    attack: 0.001,
    release: 0.08,
  });
  // Safety ceiling: transparent below -1.7 dBFS, then a soft knee.
  const safety = new WaveShaperNode(ctx, { oversample: '2x' });
  const safetyCurve = new Float32Array(2049);
  for (let i = 0; i < safetyCurve.length; i++) {
    const x = -1 + (2 * i) / (safetyCurve.length - 1);
    const a = Math.abs(x);
    const y = a <= 0.82 ? a : 0.82 + 0.18 * Math.tanh((a - 0.82) / 0.18);
    safetyCurve[i] = Math.sign(x) * y;
  }
  safety.curve = safetyCurve;
  const output = new GainNode(ctx, { gain: 0 });

  const preMeter = new AnalyserNode(ctx, { fftSize: 2048 });
  const postMeter = new AnalyserNode(ctx, { fftSize: 2048 });
  const meterSink = new GainNode(ctx, { gain: 0 });

  let reportedFatal = false;
  let destroyed = false;
  const fatal = (err) => {
    if (reportedFatal || destroyed) return;
    reportedFatal = true;
    onFatal?.(err);
  };

  let primary;
  let rn;
  let clickGuardNode;
  let gateNode;
  try {
    primary = await startPrimaryIsolator(ctx, settings, fatal);
    rn = await buildCleanupChain(ctx);
    clickGuardNode = await buildClickGuard(ctx, settings, fatal);
    gateNode = await buildResidualGate(ctx, settings, fatal);
  } catch (err) {
    stopPrimaryIsolator(primary);
    for (const node of rn?.nodes || []) {
      try { node.port.postMessage('destroy'); } catch {}
    }
    try { clickGuardNode?.disconnect(); } catch {}
    try { gateNode?.disconnect(); } catch {}
    throw err;
  }
  for (const node of rn.nodes) {
    node.onprocessorerror = (event) => fatal(new Error(event?.message || 'GTCRN cleanup processor crashed'));
  }

  function wirePrimary(iso) {
    highpass.connect(iso.ring);
    iso.ring.connect(swapGate);
  }

  // Wire the graph once.
  input.connect(highpass);
  wirePrimary(primary);
  swapGate.connect(dryPath).connect(afterIsolation);
  swapGate.connect(rn.splitter);
  rn.merger.connect(cleanupPath).connect(cleanupMakeup).connect(afterIsolation);
  afterIsolation.connect(clickGuardNode).connect(clickGuardMakeup).connect(gateNode).connect(presence).connect(leveler).connect(boost).connect(limiter).connect(safety).connect(output);
  output.connect(ctx.destination);

  input.connect(preMeter);
  output.connect(postMeter);
  preMeter.connect(meterSink);
  postMeter.connect(meterSink);
  meterSink.connect(ctx.destination);

  const meterBuffer = new Float32Array(2048);

  // Hot-swap primary AI engine ('studio' <-> 'lite') without dropping tab capture.
  let swapToken = 0;
  async function swapPrimaryModel(targetModel) {
    const token = ++swapToken;
    try {
      const next = await startPrimaryIsolator(ctx, { ...settings, aiModel: targetModel }, fatal);
      if (destroyed || token !== swapToken) {
        stopPrimaryIsolator(next);
        return;
      }
      const prev = primary;
      const t = ctx.currentTime;
      swapGate.gain.cancelScheduledValues(t);
      swapGate.gain.setValueAtTime(swapGate.gain.value, t);
      swapGate.gain.linearRampToValueAtTime(0, t + 0.035);
      await new Promise((r) => setTimeout(r, 45));
      if (destroyed || token !== swapToken) {
        stopPrimaryIsolator(next);
        return;
      }
      try { highpass.disconnect(prev.ring); } catch {}
      try { prev.ring.disconnect(swapGate); } catch {}
      primary = next;
      wirePrimary(primary);
      // Sync latest live settings to the freshly booted worker.
      primary.worker.postMessage({ command: 'set_suppression_level', level: settings.removal });
      if (primary.aiModel === 'studio') {
        primary.worker.postMessage({ command: 'set_post_filter', postFilter: settings.postFilter });
      }
      stopPrimaryIsolator(prev);
      const t2 = ctx.currentTime;
      swapGate.gain.cancelScheduledValues(t2);
      swapGate.gain.setValueAtTime(0, t2);
      swapGate.gain.linearRampToValueAtTime(1, t2 + 0.06);
    } catch (err) {
      fatal(err);
    }
  }

  function start() {
    const t = ctx.currentTime;
    output.gain.cancelScheduledValues(t);
    output.gain.setValueAtTime(0, t);
    output.gain.linearRampToValueAtTime(1, t + 0.14);
  }

  function fadeOut(seconds = 0.08) {
    return new Promise((resolve) => {
      try {
        const t = ctx.currentTime;
        if (typeof output.gain.cancelAndHoldAtTime === 'function') {
          output.gain.cancelAndHoldAtTime(t);
        } else {
          output.gain.cancelScheduledValues(t);
          output.gain.setValueAtTime(output.gain.value, t);
        }
        output.gain.linearRampToValueAtTime(0, t + seconds);
      } catch { /* context may already be closing */ }
      setTimeout(resolve, seconds * 1000 + 25);
    });
  }

  function update(partial) {
    const prevModel = settings.aiModel;
    settings = normalizeSettings({ ...settings, ...partial });
    const t = ctx.currentTime;

    if (settings.aiModel !== prevModel && !destroyed) {
      swapPrimaryModel(settings.aiModel);
    } else if (primary?.alive) {
      primary.worker.postMessage({ command: 'set_suppression_level', level: settings.removal });
      if (primary.aiModel === 'studio') {
        primary.worker.postMessage({ command: 'set_post_filter', postFilter: settings.postFilter });
      }
    }

    highpass.frequency.setTargetAtTime(settings.lowCutHz, t, 0.05);
    presence.gain.setTargetAtTime(settings.clarityDb, t, 0.05);
    boost.gain.setTargetAtTime(settings.boost / 100, t, 0.05);
    // 30 ms cross-fades. Both paths stay connected; only their gains move.
    const mix = settings.cleanup ? settings.cleanupAmount / 100 : 0;
    dryPath.gain.setTargetAtTime(1 - mix, t, 0.03);
    cleanupPath.gain.setTargetAtTime(mix, t, 0.03);
    cleanupMakeup.gain.setTargetAtTime(cleanupMakeupFor(settings.aiModel, mix), t, 0.03);
    clickGuardNode.port.postMessage({
      type: 'SET_PARAMS',
      ratio: settings.clickGuardSensitivity,
      depthDb: clickDepthDb(settings.clickGuardStrength),
    });
    clickGuardNode.port.postMessage({ type: 'SET_ENABLED', enabled: settings.clickGuard });
    clickGuardMakeup.gain.setTargetAtTime(settings.clickGuard ? CLICK_GUARD_MAKEUP : 1, t, 0.03);
    gateNode.port.postMessage({
      type: 'SET_PARAMS',
      strength: settings.gateStrength,
      thresholdDb: settings.gateThresholdDb,
    });
    return settings;
  }

  function levels() {
    return {
      inDb: rmsDb(preMeter, meterBuffer),
      outDb: rmsDb(postMeter, meterBuffer),
    };
  }

  function reset() {
    if (primary?.alive) primary.worker.postMessage({ command: 'RESET_BUFFERS' });
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    swapToken++;
    stopPrimaryIsolator(primary);
    for (const node of rn.nodes) {
      try { node.port.postMessage('destroy'); } catch {}
    }
    const all = [
      input, highpass, swapGate, afterIsolation, dryPath, cleanupPath, cleanupMakeup, clickGuardNode, clickGuardMakeup, gateNode, presence, leveler, boost, limiter, safety,
      output, preMeter, postMeter, meterSink, rn.splitter, rn.merger, ...rn.nodes,
    ];
    for (const node of all) {
      try { node.disconnect(); } catch {}
    }
  }

  function debugState() {
    return {
      destroyed,
      aiModel: settings.aiModel,
      activeAiModel: primary?.aiModel || settings.aiModel,
      postFilter: settings.postFilter,
      cleanup: settings.cleanup,
      clickGuard: settings.clickGuard,
      removal: settings.removal,
      clarityDb: settings.clarityDb,
      lowCutHz: settings.lowCutHz,
      cleanupAmount: settings.cleanupAmount,
      clickGuardSensitivity: settings.clickGuardSensitivity,
      clickGuardStrength: settings.clickGuardStrength,
      gateStrength: settings.gateStrength,
      gateThresholdDb: settings.gateThresholdDb,
      clickGuardDepthDb: +clickDepthDb(settings.clickGuardStrength).toFixed(1),
      highpassHz: highpass.frequency.value,
      clickGuardMakeup: clickGuardMakeup.gain.value,
      presenceGain: presence.gain.value,
      boostGain: boost.gain.value,
      outputGain: output.gain.value,
      dryGain: dryPath.gain.value,
      cleanupGain: cleanupPath.gain.value,
      cleanupMakeup: cleanupMakeup.gain.value,
      limiterReduction: limiter.reduction,
      levelerReduction: leveler.reduction,
    };
  }

  return {
    input,
    output,
    start,
    fadeOut,
    update,
    levels,
    reset,
    destroy,
    debugState,
    get settings() { return settings; },
  };
}

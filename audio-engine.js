// Real-time speech/noise filter graph, hosted in the hidden offscreen document.
//
//   stereo tab audio ─▶ low-cut high-pass (80 Hz default, 40–240 Hz)
//     ─▶ Primary Neural Isolator (48 kHz, Mid/Side):
//          • Studio AI (default): DPDFNet-2 48 kHz HR (Dual-Path RNN + DeepFilterNet2)
//            with 4-hop phase-aligned perceptual spectral post-filter & stereo dry-mix
//          • Lite AI (optional): FastEnhancer_S (ultra-light 48 kHz WASM) + stereo dry-mix
//     ─┬─▶ dry path ───────────────────────────────────────────────┐
//      └─▶ GTCRN second speech pass (optional extra cleanup) ─────┴─▶ afterIsolation
//     ─▶ click guard (stereo-linked look-ahead ducker) ─▶ residual gate (optional)
//     ─▶ warmth EQ ─▶ presence EQ ─▶ dynamic de-esser ─▶ gentle compressor ─▶ voice boost ─▶ limiter ─▶ safety ceiling ─▶ fade in/out ─▶ speakers
//
// The primary isolator runs in a dedicated Web Worker over SharedArrayBuffer ring
// buffers, bridged by ring-buffer-audio-processor.js. The isolated speech path is
// mono (Mid) so both ears stay phase-coherent without stereo warble, while the dry
// ambience below 100% Music removal can preserve the original stereo Side channel.

import { normalizeSettings } from './settings.js';
import { bandDb, hasEnoughAcousticData, recommendTuning } from './auto-tuner.js';

const SAMPLE_RATE = 48000;
const CHANNELS = 2;
const FE_HOP = 512;
const DPDF_HOP = 480; // 10 ms at 48 kHz
const PREFILL_STANDARD_MS = 48;
const PREFILL_LOW_LATENCY_MS = 24;
const GTCRN_SIDE_DELAY_SEC = 0.032; // matches GTCRN 48 kHz framing + STFT overlap
const prefillFramesFor = (lowLatency) => Math.round(((lowLatency ? PREFILL_LOW_LATENCY_MS : PREFILL_STANDARD_MS) / 1000) * SAMPLE_RATE);
const bypassDelayFor = (settings) => {
  const prefill = (settings.lowLatency ? PREFILL_LOW_LATENCY_MS : PREFILL_STANDARD_MS) / 1000;
  const model = settings.aiModel === 'lite' ? FE_HOP / SAMPLE_RATE : (5 * DPDF_HOP) / SAMPLE_RATE;
  const gtcrn = settings.cleanup && settings.cleanupAmount > 0 ? GTCRN_SIDE_DELAY_SEC * 0.5 : 0;
  return Math.min(0.45, prefill + model + gtcrn + 0.004);
};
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
  deEsserWorklet: here('./de-esser-worklet.js'),
  autoLevelerWorklet: here('./auto-leveler-worklet.js'),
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

async function startPrimaryIsolator(ctx, settings, onFatal, onPerf) {
  const isStudio = settings.aiModel !== 'lite';
  const hop = isStudio ? DPDF_HOP : FE_HOP;
  const prefillFrames = prefillFramesFor(settings.lowLatency);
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
      prefillFloats: prefillFrames * CHANNELS,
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
              deReverb: settings.deReverb,
              stereoAmbience: settings.stereoAmbience,
            });
          } else {
            worker.postMessage({
              command: 'init',
              rawSab,
              denoisedSab,
              modelUrl: URLS.feModel,
              suppressionLevel: settings.removal,
              stereoAmbience: settings.stereoAmbience,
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
    lowLatency: !!settings.lowLatency,
    ring,
    worker,
    rawSab,
    denoisedSab,
    alive: true,
  };
  worker.onmessage = (event) => {
    if (!handle.alive) return;
    if (event.data?.type === 'ERROR') {
      onFatal?.(new Error(event.data.error || `${label} error`));
    } else if (event.data?.type === 'PERF') {
      onPerf?.({ avgMs: event.data.avgMs, budgetMs: event.data.budgetMs });
    }
  };
  ring.port.onmessage = (event) => {
    if (!handle.alive) return;
    if (event.data?.type === 'PERF') {
      onPerf?.({ underruns: event.data.underruns });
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
  const monoIn = new GainNode(ctx, {
    channelCount: 1,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
  });
  const merger = ctx.createChannelMerger(CHANNELS);

  // Feed Mid = 0.5*(L+R) into one GTCRN instance and copy its mono speech
  // output to both ears. In parallel, extract the stereo dry Side = 0.5*(L-R),
  // delay-match GTCRN's 32 ms latency, and re-inject (+S, -S) so stereo dry
  // ambience stays intact even when Extra cleanup is enabled below 100% removal.
  const node = new AudioWorkletNode(ctx, '@sapphi-red/web-noise-suppressor/gtcrn', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 1,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
    outputChannelCount: [1],
    processorOptions: { maxChannels: 1, wasmBinary },
  });
  monoIn.connect(node);
  node.connect(merger, 0, 0);
  node.connect(merger, 0, 1);

  const sideSplitter = ctx.createChannelSplitter(CHANNELS);
  const sideL = new GainNode(ctx, { gain: 0.5 });
  const sideR = new GainNode(ctx, { gain: -0.5 });
  const sideSum = new GainNode(ctx);
  const sideDelay = new DelayNode(ctx, { maxDelayTime: 0.1, delayTime: GTCRN_SIDE_DELAY_SEC });
  const sideInv = new GainNode(ctx, { gain: -1 });
  const sideMerger = ctx.createChannelMerger(CHANNELS);

  sideSplitter.connect(sideL, 0);
  sideSplitter.connect(sideR, 1);
  sideL.connect(sideSum);
  sideR.connect(sideSum);
  sideSum.connect(sideDelay);
  sideDelay.connect(sideMerger, 0, 0);
  sideDelay.connect(sideInv);
  sideInv.connect(sideMerger, 0, 1);

  return {
    monoIn,
    merger,
    sideSplitter,
    sideMerger,
    sideNodes: [sideSplitter, sideL, sideR, sideSum, sideDelay, sideInv, sideMerger],
    nodes: [node],
  };
}

async function buildClickGuard(ctx, settings, fatal, onTelemetry) {
  const node = new AudioWorkletNode(ctx, 'click-guard-processor', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: CHANNELS,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
    outputChannelCount: [CHANNELS],
    processorOptions: {
      enabled: settings.clickGuard,
      ratio: settings.clickGuardSensitivity,
      depthDb: clickDepthDb(settings.clickGuardStrength),
    },
  });
  await waitForProcessor(node, 'Click guard');
  node.port.onmessage = (event) => {
    if (event.data?.type === 'TELEMETRY') onTelemetry?.(event.data.reductionDb || 0);
  };
  node.onprocessorerror = (event) => fatal(new Error(event?.message || 'Click guard processor crashed'));
  return node;
}

async function buildResidualGate(ctx, settings, fatal, onTelemetry) {
  const node = new AudioWorkletNode(ctx, 'residual-gate-processor', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: CHANNELS,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
    outputChannelCount: [CHANNELS],
    processorOptions: {
      strength: settings.gateStrength,
      thresholdDb: settings.gateThresholdDb,
    },
  });
  await waitForProcessor(node, 'Residual gate');
  node.port.onmessage = (event) => {
    if (event.data?.type === 'TELEMETRY') onTelemetry?.(event.data.reductionDb || 0);
  };
  node.onprocessorerror = (event) => fatal(new Error(event?.message || 'Residual gate processor crashed'));
  return node;
}

async function buildDeEsser(ctx, settings, fatal, onTelemetry) {
  const node = new AudioWorkletNode(ctx, 'de-esser-processor', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: CHANNELS,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
    outputChannelCount: [CHANNELS],
    processorOptions: {
      amount: settings.deEsser,
    },
  });
  await waitForProcessor(node, 'De-esser');
  node.port.onmessage = (event) => {
    if (event.data?.type === 'TELEMETRY') onTelemetry?.(event.data.reductionDb || 0);
  };
  node.onprocessorerror = (event) => fatal(new Error(event?.message || 'De-esser processor crashed'));
  return node;
}

async function buildAutoLeveler(ctx, settings, fatal, onTelemetry) {
  const node = new AudioWorkletNode(ctx, 'auto-leveler-processor', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: CHANNELS,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
    outputChannelCount: [CHANNELS],
    processorOptions: {
      enabled: settings.autoLevel,
    },
  });
  await waitForProcessor(node, 'Auto-leveler');
  node.port.onmessage = (event) => {
    if (event.data?.type === 'TELEMETRY') onTelemetry?.(event.data.gainDb || 0);
  };
  node.onprocessorerror = (event) => fatal(new Error(event?.message || 'Auto-leveler processor crashed'));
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
    ctx.audioWorklet.addModule(URLS.deEsserWorklet),
    ctx.audioWorklet.addModule(URLS.autoLevelerWorklet),
  ]);

  // Keep captured tab audio in explicit stereo so the primary worker can isolate
  // mono Mid speech while preserving the stereo Side channel on the dry mix.
  const input = new GainNode(ctx, {
    channelCount: CHANNELS,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
  });
  const highpass = new BiquadFilterNode(ctx, { type: 'highpass', frequency: settings.lowCutHz, Q: 0.707 });
  const swapGate = new GainNode(ctx, { gain: 1 });
  const afterIsolation = new GainNode(ctx);
  const cleanupMix = settings.cleanup ? settings.cleanupAmount / 100 : 0;
  const dryPath = new GainNode(ctx, { gain: 1 - cleanupMix });
  const cleanupPath = new GainNode(ctx, { gain: cleanupMix });
  const cleanupSidePath = new GainNode(ctx, { gain: cleanupMix });
  const cleanupMakeup = new GainNode(ctx, { gain: cleanupMakeupFor(settings.aiModel, cleanupMix) });
  const clickGuardMakeup = new GainNode(ctx, { gain: settings.clickGuard ? CLICK_GUARD_MAKEUP : 1 });
  const warmth = new BiquadFilterNode(ctx, {
    type: 'peaking',
    frequency: 180,
    Q: 0.75,
    gain: settings.warmthDb,
  });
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
  const processedPath = new GainNode(ctx, { gain: 1 });
  const bypassDelay = new DelayNode(ctx, { maxDelayTime: 0.5, delayTime: bypassDelayFor(settings) });
  const bypassPath = new GainNode(ctx, { gain: 0 });
  const output = new GainNode(ctx, { gain: 0 });
  let bypassed = false;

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

  // Live worklet + worker telemetry with visual peak-hold for fast transients.
  let clickDuckDb = 0;
  let clickDuckAt = 0;
  let gateCutDb = 0;
  let deEssCutDb = 0;
  let deEssAt = 0;
  let agcGainDb = 0;
  const perf = { avgMs: 0, budgetMs: 10, underruns: 0 };
  const onPerf = (patch) => {
    if (Number.isFinite(patch?.avgMs)) perf.avgMs = patch.avgMs;
    if (Number.isFinite(patch?.budgetMs)) perf.budgetMs = patch.budgetMs;
    if (Number.isFinite(patch?.underruns)) perf.underruns = patch.underruns;
  };

  let primary;
  let rn;
  let clickGuardNode;
  let gateNode;
  let deEsserNode;
  let autoLevelerNode;
  try {
    primary = await startPrimaryIsolator(ctx, settings, fatal, onPerf);
    rn = await buildCleanupChain(ctx);
    clickGuardNode = await buildClickGuard(ctx, settings, fatal, (db) => {
      const now = performance.now();
      if (db > 0.25) {
        if (db >= clickDuckDb || now - clickDuckAt > 420) clickDuckDb = db;
        clickDuckAt = now;
      } else if (now - clickDuckAt > 420) {
        clickDuckDb = 0;
      }
    });
    gateNode = await buildResidualGate(ctx, settings, fatal, (db) => {
      gateCutDb = db > 0.25 ? db : 0;
    });
    deEsserNode = await buildDeEsser(ctx, settings, fatal, (db) => {
      const now = performance.now();
      if (db > 0.25) {
        if (db >= deEssCutDb || now - deEssAt > 350) deEssCutDb = db;
        deEssAt = now;
      } else if (now - deEssAt > 350) {
        deEssCutDb = 0;
      }
    });
    autoLevelerNode = await buildAutoLeveler(ctx, settings, fatal, (db) => {
      agcGainDb = Math.abs(db) >= 0.3 ? db : 0;
    });
  } catch (err) {
    stopPrimaryIsolator(primary);
    for (const node of rn?.nodes || []) {
      try { node.port.postMessage('destroy'); } catch {}
    }
    try { clickGuardNode?.disconnect(); } catch {}
    try { gateNode?.disconnect(); } catch {}
    try { deEsserNode?.disconnect(); } catch {}
    try { autoLevelerNode?.disconnect(); } catch {}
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
  swapGate.connect(rn.monoIn);
  swapGate.connect(rn.sideSplitter);
  rn.merger.connect(cleanupPath).connect(cleanupMakeup).connect(afterIsolation);
  rn.sideMerger.connect(cleanupSidePath).connect(afterIsolation);
  afterIsolation
    .connect(clickGuardNode)
    .connect(clickGuardMakeup)
    .connect(gateNode)
    .connect(warmth)
    .connect(presence)
    .connect(deEsserNode)
    .connect(autoLevelerNode)
    .connect(leveler)
    .connect(boost)
    .connect(limiter)
    .connect(safety)
    .connect(processedPath)
    .connect(output);
  input.connect(bypassDelay).connect(bypassPath).connect(output);
  output.connect(ctx.destination);

  input.connect(preMeter);
  output.connect(postMeter);
  preMeter.connect(meterSink);
  postMeter.connect(meterSink);
  meterSink.connect(ctx.destination);

  const meterBuffer = new Float32Array(2048);
  const preFreqBuffer = new Float32Array(preMeter.frequencyBinCount);
  const postFreqBuffer = new Float32Array(postMeter.frequencyBinCount);
  let activeTuneCancel = null;

  // Hot-swap primary AI engine ('studio' <-> 'lite' or low-latency buffer change) without dropping tab capture.
  let swapToken = 0;
  async function swapPrimaryModel(targetModel, targetLowLatency = settings.lowLatency) {
    const token = ++swapToken;
    try {
      perf.avgMs = 0;
      perf.underruns = 0;
      perf.budgetMs = targetModel === 'lite' ? 10.67 : 10;
      const next = await startPrimaryIsolator(
        ctx,
        { ...settings, aiModel: targetModel, lowLatency: targetLowLatency },
        fatal,
        onPerf,
      );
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
      primary.worker.postMessage({ command: 'set_stereo_ambience', enabled: settings.stereoAmbience });
      if (primary.aiModel === 'studio') {
        primary.worker.postMessage({ command: 'set_post_filter', postFilter: settings.postFilter });
        primary.worker.postMessage({ command: 'set_de_reverb', deReverb: settings.deReverb });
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

  function setBypass(next) {
    bypassed = !!next;
    const t = ctx.currentTime;
    processedPath.gain.setTargetAtTime(bypassed ? 0 : 1, t, 0.012);
    bypassPath.gain.setTargetAtTime(bypassed ? 1 : 0, t, 0.012);
    return bypassed;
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
    const prevLowLat = settings.lowLatency;
    settings = normalizeSettings({ ...settings, ...partial });
    const t = ctx.currentTime;

    if ((settings.aiModel !== prevModel || settings.lowLatency !== prevLowLat) && !destroyed) {
      swapPrimaryModel(settings.aiModel, settings.lowLatency);
    } else if (primary?.alive) {
      primary.worker.postMessage({ command: 'set_suppression_level', level: settings.removal });
      primary.worker.postMessage({ command: 'set_stereo_ambience', enabled: settings.stereoAmbience });
      if (primary.aiModel === 'studio') {
        primary.worker.postMessage({ command: 'set_post_filter', postFilter: settings.postFilter });
        primary.worker.postMessage({ command: 'set_de_reverb', deReverb: settings.deReverb });
      }
    }

    bypassDelay.delayTime.setTargetAtTime(bypassDelayFor(settings), t, 0.05);
    highpass.frequency.setTargetAtTime(settings.lowCutHz, t, 0.05);
    warmth.gain.setTargetAtTime(settings.warmthDb, t, 0.05);
    presence.gain.setTargetAtTime(settings.clarityDb, t, 0.05);
    deEsserNode.port.postMessage({ type: 'SET_PARAMS', amount: settings.deEsser });
    if (settings.deEsser === 0) deEssCutDb = 0;
    autoLevelerNode.port.postMessage({ type: 'SET_ENABLED', enabled: settings.autoLevel });
    if (!settings.autoLevel) agcGainDb = 0;
    boost.gain.setTargetAtTime(settings.boost / 100, t, 0.05);
    // 30 ms cross-fades. Both paths stay connected; only their gains move.
    const mix = settings.cleanup ? settings.cleanupAmount / 100 : 0;
    dryPath.gain.setTargetAtTime(1 - mix, t, 0.03);
    cleanupPath.gain.setTargetAtTime(mix, t, 0.03);
    cleanupSidePath.gain.setTargetAtTime(mix, t, 0.03);
    cleanupMakeup.gain.setTargetAtTime(cleanupMakeupFor(settings.aiModel, mix), t, 0.03);
    clickGuardNode.port.postMessage({
      type: 'SET_PARAMS',
      ratio: settings.clickGuardSensitivity,
      depthDb: clickDepthDb(settings.clickGuardStrength),
    });
    clickGuardNode.port.postMessage({ type: 'SET_ENABLED', enabled: settings.clickGuard });
    if (!settings.clickGuard) clickDuckDb = 0;
    clickGuardMakeup.gain.setTargetAtTime(settings.clickGuard ? CLICK_GUARD_MAKEUP : 1, t, 0.03);
    gateNode.port.postMessage({
      type: 'SET_PARAMS',
      strength: settings.gateStrength,
      thresholdDb: settings.gateThresholdDb,
    });
    if (settings.gateStrength === 0) gateCutDb = 0;
    return settings;
  }

  function perfSnapshot() {
    const loadPct = perf.budgetMs > 0 ? Math.min(200, Math.round((perf.avgMs / perf.budgetMs) * 100)) : 0;
    const activeModel = primary?.aiModel || settings.aiModel;
    const overloaded = activeModel === 'studio' && (perf.underruns >= 3 || perf.avgMs > 8.5);
    return {
      avgMs: +perf.avgMs.toFixed(1),
      budgetMs: perf.budgetMs,
      loadPct,
      underruns: perf.underruns,
      overloaded,
    };
  }

  function levels() {
    const now = performance.now();
    const clickNow = settings.clickGuard && now - clickDuckAt <= 420 ? clickDuckDb : 0;
    const gateNow = settings.gateStrength > 0 ? gateCutDb : 0;
    const deEssNow = settings.deEsser > 0 && now - deEssAt <= 350 ? deEssCutDb : 0;
    const agcNow = settings.autoLevel ? agcGainDb : 0;
    return {
      inDb: rmsDb(preMeter, meterBuffer),
      outDb: rmsDb(postMeter, meterBuffer),
      clickDuckDb: +clickNow.toFixed(1),
      gateCutDb: +gateNow.toFixed(1),
      deEssCutDb: +deEssNow.toFixed(1),
      agcGainDb: +agcNow.toFixed(1),
      bypassed,
      perf: perfSnapshot(),
    };
  }

  function sampleAcousticFrame() {
    const inDb = rmsDb(preMeter, meterBuffer);
    const outDb = rmsDb(postMeter, meterBuffer);
    preMeter.getFloatFrequencyData(preFreqBuffer);
    postMeter.getFloatFrequencyData(postFreqBuffer);
    const now = performance.now();
    const clickNow = settings.clickGuard && now - clickDuckAt <= 420 ? clickDuckDb : 0;
    const agcNow = settings.autoLevel ? agcGainDb : 0;
    return {
      preDb: inDb,
      postDb: outDb,
      preSubDb: bandDb(preFreqBuffer, SAMPLE_RATE, preMeter.fftSize, 40, 140),
      subDb: bandDb(postFreqBuffer, SAMPLE_RATE, postMeter.fftSize, 40, 140),
      warmDb: bandDb(postFreqBuffer, SAMPLE_RATE, postMeter.fftSize, 140, 320),
      midDb: bandDb(postFreqBuffer, SAMPLE_RATE, postMeter.fftSize, 320, 1600),
      presDb: bandDb(postFreqBuffer, SAMPLE_RATE, postMeter.fftSize, 2000, 4200),
      sibDb: bandDb(postFreqBuffer, SAMPLE_RATE, postMeter.fftSize, 5500, 9500),
      clickDuckDb: clickNow,
      agcGainDb: agcNow,
      perfAvgMs: perf.avgMs,
      perfUnderruns: perf.underruns,
    };
  }

  function autoTune({ durationMs, adaptive = false, minMs = 3000, maxMs = 6500, probeClean = true } = {}) {
    if (destroyed) return Promise.resolve({ ok: false, reason: 'stopped', message: 'Filtering is not running.' });
    if (activeTuneCancel) activeTuneCancel();
    if (bypassed) setBypass(false);

    const useAdaptive = adaptive === true && !durationMs;
    const targetMaxMs = useAdaptive
      ? Math.max(2000, Math.min(8000, Number(maxMs) || 6500))
      : Math.max(800, Math.min(8000, Number(durationMs) || 3500));
    const targetMinMs = useAdaptive ? Math.min(targetMaxMs, Math.max(1500, Number(minMs) || 3000)) : targetMaxMs;

    const snapshotSettings = { ...settings };
    // Temporarily probe at clean 100% isolation with gate/AGC off so Auto-tune
    // measures true isolated speech + true residual bleed instead of being fooled
    // by a weak dry-mix (Balanced) or previously misconfigured gate/AGC.
    const needsProbe = probeClean && (
      snapshotSettings.removal < 100
      || !snapshotSettings.cleanup
      || snapshotSettings.cleanupAmount < 100
      || snapshotSettings.gateStrength > 0
      || snapshotSettings.autoLevel
    );
    const probeSettings = needsProbe
      ? normalizeSettings({
          ...snapshotSettings,
          removal: 100,
          cleanup: true,
          cleanupAmount: 100,
          gateStrength: 0,
          autoLevel: false,
        })
      : snapshotSettings;
    if (needsProbe) update(probeSettings);

    const frames = [];
    const startedAt = performance.now();
    const settleMs = needsProbe ? 180 : 0;

    return new Promise((resolve) => {
      let finished = false;
      const done = (result) => {
        if (finished) return;
        finished = true;
        clearInterval(iv);
        clearTimeout(tm);
        if (activeTuneCancel === cancel) activeTuneCancel = null;
        if (needsProbe && !destroyed) update(snapshotSettings);
        resolve(result);
      };
      const cancel = () => done({ ok: false, reason: 'cancelled', message: 'Auto-tune was cancelled.' });
      activeTuneCancel = cancel;

      const iv = setInterval(() => {
        if (destroyed) {
          done({ ok: false, reason: 'stopped', message: 'Filtering stopped during Auto-tune.' });
          return;
        }
        const elapsed = performance.now() - startedAt;
        if (elapsed < settleMs) return;
        frames.push(sampleAcousticFrame());
        if (useAdaptive && (elapsed - settleMs) >= targetMinMs && hasEnoughAcousticData(frames, probeSettings, elapsed - settleMs)) {
          done(recommendTuning(frames, probeSettings));
        }
      }, 50);

      const tm = setTimeout(() => {
        if (destroyed) {
          done({ ok: false, reason: 'stopped', message: 'Filtering stopped during Auto-tune.' });
          return;
        }
        frames.push(sampleAcousticFrame());
        done(recommendTuning(frames, probeSettings));
      }, targetMaxMs + settleMs);
    });
  }

  function reset() {
    if (primary?.alive) primary.worker.postMessage({ command: 'RESET_BUFFERS' });
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (activeTuneCancel) activeTuneCancel();
    swapToken++;
    stopPrimaryIsolator(primary);
    for (const node of rn.nodes) {
      try { node.port.postMessage('destroy'); } catch {}
    }
    const all = [
      input, highpass, swapGate, afterIsolation, dryPath, cleanupPath, cleanupSidePath, cleanupMakeup,
      clickGuardNode, clickGuardMakeup, gateNode, warmth, presence, deEsserNode, autoLevelerNode,
      leveler, boost, limiter, safety, processedPath, bypassDelay, bypassPath,
      output, preMeter, postMeter, meterSink, rn.monoIn, rn.merger, ...rn.sideNodes, ...rn.nodes,
    ];
    for (const node of all) {
      try { node.disconnect(); } catch {}
    }
  }

  function debugState() {
    const now = performance.now();
    return {
      destroyed,
      bypassed,
      aiModel: settings.aiModel,
      activeAiModel: primary?.aiModel || settings.aiModel,
      lowLatency: settings.lowLatency,
      activeLowLatency: primary?.lowLatency ?? settings.lowLatency,
      postFilter: settings.postFilter,
      deReverb: settings.deReverb,
      stereoAmbience: settings.stereoAmbience,
      autoLevel: settings.autoLevel,
      cleanup: settings.cleanup,
      clickGuard: settings.clickGuard,
      removal: settings.removal,
      warmthDb: settings.warmthDb,
      clarityDb: settings.clarityDb,
      deEsser: settings.deEsser,
      lowCutHz: settings.lowCutHz,
      cleanupAmount: settings.cleanupAmount,
      clickGuardSensitivity: settings.clickGuardSensitivity,
      clickGuardStrength: settings.clickGuardStrength,
      gateStrength: settings.gateStrength,
      gateThresholdDb: settings.gateThresholdDb,
      clickGuardDepthDb: +clickDepthDb(settings.clickGuardStrength).toFixed(1),
      highpassHz: highpass.frequency.value,
      clickGuardMakeup: clickGuardMakeup.gain.value,
      warmthGain: warmth.gain.value,
      presenceGain: presence.gain.value,
      boostGain: boost.gain.value,
      outputGain: output.gain.value,
      processedGain: processedPath.gain.value,
      bypassGain: bypassPath.gain.value,
      dryGain: dryPath.gain.value,
      cleanupGain: cleanupPath.gain.value,
      cleanupSideGain: cleanupSidePath.gain.value,
      cleanupMakeup: cleanupMakeup.gain.value,
      limiterReduction: limiter.reduction,
      levelerReduction: leveler.reduction,
      clickDuckDb: +(settings.clickGuard && now - clickDuckAt <= 420 ? clickDuckDb : 0).toFixed(1),
      gateCutDb: +(settings.gateStrength > 0 ? gateCutDb : 0).toFixed(1),
      deEssCutDb: +(settings.deEsser > 0 && now - deEssAt <= 350 ? deEssCutDb : 0).toFixed(1),
      agcGainDb: +(settings.autoLevel ? agcGainDb : 0).toFixed(1),
      perf: perfSnapshot(),
    };
  }

  return {
    input,
    output,
    start,
    fadeOut,
    update,
    setBypass,
    autoTune,
    levels,
    reset,
    destroy,
    debugState,
    get bypassed() { return bypassed; },
    get settings() { return settings; },
  };
}

// Hidden document that owns the captured tab streams and their audio graphs.
// Chrome plays nothing from a captured tab itself, so whatever reaches
// AudioContext.destination here is exactly what the user hears.

import { createEngine } from './audio-engine.js';
import { normalizeSettings } from './settings.js';

const sessions = new Map(); // tabId -> { tabId, ctx, stream, source, engine, startedAt }
const startingTabs = new Set(); // guards against double-click / double-shortcut starts
const recorders = new Map(); // tabId -> { rec, dest, chunks }  (test/diagnostics only)
const diagnostics = [];

window.addEventListener('error', (event) => {
  diagnostics.push({ type: 'error', message: event.message, at: Date.now() });
  if (diagnostics.length > 40) diagnostics.shift();
});
window.addEventListener('unhandledrejection', (event) => {
  diagnostics.push({ type: 'rejection', message: String(event.reason?.message || event.reason), at: Date.now() });
  if (diagnostics.length > 40) diagnostics.shift();
});
const nativeConsoleError = console.error.bind(console);
console.error = (...args) => {
  diagnostics.push({ type: 'console', message: args.map((a) => (a?.message || String(a))).join(' '), at: Date.now() });
  if (diagnostics.length > 40) diagnostics.shift();
  nativeConsoleError(...args);
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return false;
  handle(msg).then(
    (result) => sendResponse(result),
    (err) => sendResponse({ error: err?.message || String(err) }),
  );
  return true;
});

async function handle(msg) {
  switch (msg.type) {
    case 'start':
      return startSession(msg.tabId, msg.streamId, msg.settings);
    case 'stop': {
      await stopSession(msg.tabId);
      return { ok: true, remaining: sessions.size };
    }
    case 'stop-all': {
      await Promise.all([...sessions.keys()].map((tabId) => stopSession(tabId)));
      return { ok: true, remaining: 0 };
    }
    case 'settings': {
      const settings = normalizeSettings(msg.settings);
      const targets = Array.isArray(msg.tabIds) ? new Set(msg.tabIds) : null;
      for (const session of sessions.values()) {
        if (!targets || targets.has(session.tabId)) session.engine.update(settings);
      }
      return { ok: true, settings };
    }
    case 'bypass': {
      const session = sessions.get(msg.tabId);
      if (!session) throw new Error('No active session for that tab');
      const bypassed = session.engine.setBypass(!!msg.bypassed);
      return { ok: true, bypassed };
    }
    case 'auto-tune': {
      const session = sessions.get(msg.tabId);
      if (!session) throw new Error('Start filtering on this tab before running Auto-tune.');
      return session.engine.autoTune({
        durationMs: msg.durationMs,
        adaptive: msg.adaptive === true,
      });
    }
    case 'poll': {
      const list = [];
      for (const session of sessions.values()) {
        list.push({
          tabId: session.tabId,
          startedAt: session.startedAt,
          bypassed: !!session.engine.bypassed,
          levels: safeLevels(session),
        });
      }
      return { sessions: list };
    }
    case 'list':
      return [...sessions.keys()];
    case 'debug-state':
      return {
        diagnostics: [...diagnostics],
        sessions: [...sessions.values()].map((s) => ({
          tabId: s.tabId,
          ctxState: s.ctx.state,
          ctxTime: s.ctx.currentTime,
          sampleRate: s.ctx.sampleRate,
          baseLatency: s.ctx.baseLatency,
          outputLatency: s.ctx.outputLatency,
          trackState: s.stream.getAudioTracks()[0]?.readyState,
          trackMuted: s.stream.getAudioTracks()[0]?.muted,
          levels: safeLevels(s),
          engine: s.engine.debugState?.(),
        })),
      };
    case 'debug-record-start':
      return startRecording(msg.tabId);
    case 'debug-record-stop':
      return stopRecording(msg.tabId);
    default:
      throw new Error(`Unknown offscreen message: ${msg.type}`);
  }
}

function safeLevels(session) {
  try {
    return session.engine.levels();
  } catch {
    return { inDb: -120, outDb: -120, clickDuckDb: 0, gateCutDb: 0, deEssCutDb: 0, agcGainDb: 0, bypassed: false, perf: { avgMs: 0, budgetMs: 10, loadPct: 0, underruns: 0, overloaded: false } };
  }
}

async function startSession(tabId, streamId, initialSettings) {
  if (!Number.isInteger(tabId) || !streamId) {
    throw new Error('Missing tab or capture stream');
  }
  if (sessions.has(tabId) || startingTabs.has(tabId)) {
    return { ok: true, alreadyActive: true };
  }
  startingTabs.add(tabId);
  try {
    return await startSessionInner(tabId, streamId, initialSettings);
  } finally {
    startingTabs.delete(tabId);
  }
}

async function startSessionInner(tabId, streamId, initialSettings) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId,
      },
    },
    video: false,
  });

  const track = stream.getAudioTracks()[0];
  if (!track) {
    stream.getTracks().forEach((t) => t.stop());
    throw new Error('The tab did not provide an audio stream');
  }
  try {
    await track.applyConstraints({ echoCancellation: false, noiseSuppression: false, autoGainControl: false });
  } catch {
    // Tab capture ignores these constraints on some Chrome versions; harmless.
  }

  const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
  try {
    const engine = await createEngine(ctx, initialSettings, {
      onFatal: (err) => {
        console.error('[ClearStream] engine failure:', err);
        stopSession(tabId, { reason: 'engine-error', notify: true, detail: err?.message });
      },
    });
    const source = ctx.createMediaStreamSource(stream);
    source.connect(engine.input);
    if (ctx.state === 'suspended') await ctx.resume();
    engine.start(); // 140 ms fade-in

    const session = { tabId, ctx, stream, source, engine, startedAt: Date.now() };
    sessions.set(tabId, session);

    track.addEventListener('ended', () => {
      stopSession(tabId, { reason: 'capture-ended', notify: true });
    });

    return { ok: true };
  } catch (err) {
    stream.getTracks().forEach((t) => t.stop());
    await ctx.close().catch(() => {});
    throw err;
  }
}

async function stopSession(tabId, { reason = 'stopped', notify = false, detail } = {}) {
  const session = sessions.get(tabId);
  if (!session) return;

  // Stop any test recorder before tearing the graph down.
  const rec = recorders.get(tabId);
  if (rec) {
    recorders.delete(tabId);
    try { if (rec.rec.state !== 'inactive') rec.rec.stop(); } catch {}
  }
  sessions.delete(tabId);

  // Ramp down briefly before cutting the capture tracks, then stop the graph.
  try { await session.engine.fadeOut(0.08); } catch {}
  try { session.source.disconnect(); } catch {}
  try { session.engine.destroy(); } catch {}
  // Stopping the capture track lets Chrome restore the tab's normal audio.
  session.stream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
  await session.ctx.close().catch(() => {});

  if (notify) {
    chrome.runtime.sendMessage({
      target: 'sw',
      type: 'session-ended',
      tabId,
      reason,
      detail: detail || null,
    }).catch(() => {});
  }
}

// ── Diagnostics: record the processed output (used by tests/e2e.mjs) ─────────

async function startRecording(tabId) {
  const session = sessions.get(tabId);
  if (!session) throw new Error('No active session for that tab');
  if (recorders.has(tabId)) {
    const previous = recorders.get(tabId);
    recorders.delete(tabId);
    try { if (previous.rec.state !== 'inactive') previous.rec.stop(); } catch {}
    try { session.engine.output.disconnect(previous.dest); } catch {}
  }

  const dest = session.ctx.createMediaStreamDestination();
  session.engine.output.connect(dest);
  const rec = new MediaRecorder(dest.stream, {
    mimeType: 'audio/webm;codecs=opus',
    audioBitsPerSecond: 128000,
  });
  const chunks = [];
  rec.ondataavailable = (event) => {
    if (event.data && event.data.size) chunks.push(event.data);
  };
  const entry = { rec, dest, chunks };
  recorders.set(tabId, entry);
  rec.start(250);
  return { ok: true, mimeType: rec.mimeType };
}

function stopRecording(tabId) {
  const entry = recorders.get(tabId);
  if (!entry) throw new Error('No recording in progress');
  recorders.delete(tabId);
  const session = sessions.get(tabId);

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Recorder did not stop')), 5000);
    entry.rec.onerror = (event) => {
      clearTimeout(timer);
      reject(new Error(event?.error?.message || 'Recorder error'));
    };
    entry.rec.onstop = () => {
      clearTimeout(timer);
      try { session?.engine.output.disconnect(entry.dest); } catch {}
      const blob = new Blob(entry.chunks, { type: entry.rec.mimeType || 'audio/webm' });
      blob.arrayBuffer().then((buffer) => {
        resolve({
          ok: true,
          mimeType: blob.type,
          bytes: blob.size,
          base64: toBase64(new Uint8Array(buffer)),
        });
      }, reject);
    };
    try {
      if (entry.rec.state === 'inactive') entry.rec.onstop();
      else entry.rec.stop();
    } catch (err) {
      clearTimeout(timer);
      reject(err);
    }
  });
}

function toBase64(bytes) {
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

window.addEventListener('beforeunload', () => {
  for (const session of sessions.values()) {
    try { session.stream.getTracks().forEach((t) => t.stop()); } catch {}
  }
});

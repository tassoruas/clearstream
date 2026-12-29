// Windowless engine test: loads the real Web Audio graph (FastEnhancer worker,
// ring worklet, GTCRN second pass, click guard, tone chain, fades) in headless
// Chrome, records the processed fixtures, and measures speech retention, music
// suppression, click attenuation and mono coherence. No visible window and no
// audio playback (-mute-audio).
//
// Run: npm run test:engine

import puppeteer from 'puppeteer-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  readWavMono,
  alignRecordingToSpeech,
  evaluateIsolation,
} from './lib/audio-metrics.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const ARTIFACTS = path.join(HERE, '.artifacts');
const CACHE = path.join(HERE, '.cache');

const log = (...args) => console.log('[engine]', ...args);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const browsers = path.join(CACHE, 'browsers', 'chrome');
  if (fs.existsSync(browsers)) {
    for (const dir of fs.readdirSync(browsers).sort().reverse()) {
      for (const sub of ['chrome-win64', 'chrome-win', 'chrome-linux64', 'chrome-mac-x64']) {
        const candidate = path.join(browsers, dir, sub, process.platform === 'win32' ? 'chrome.exe' : 'chrome');
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  throw new Error(
    'Chrome for Testing not found. Install it with:\n' +
    '  npx @puppeteer/browsers install chrome@stable --path tests/.cache/browsers',
  );
}

function startServer() {
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.onnx': 'application/octet-stream',
    '.wasm': 'application/wasm',
    '.wav': 'audio/wav',
  };
  const server = http.createServer((req, res) => {
    try {
      const pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
      const file = path.resolve(ROOT, pathname.replace(/^\/+/, ''));
      if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404); res.end('not found'); return;
      }
      const stat = fs.statSync(file);
      const headers = {
        'Content-Type': mime[path.extname(file)] || 'application/octet-stream',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Cache-Control': 'no-store',
      };
      const range = req.headers.range;
      if (range) {
        const m = /bytes=(\d+)-(\d*)/.exec(range);
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
        res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 });
        fs.createReadStream(file, { start, end }).pipe(res);
      } else {
        res.writeHead(200, { ...headers, 'Accept-Ranges': 'bytes', 'Content-Length': stat.size });
        fs.createReadStream(file).pipe(res);
      }
    } catch (err) {
      res.writeHead(500); res.end(String(err));
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function decodeStereo(file, rawOut) {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-ar', '48000', '-f', 'f32le', rawOut], { stdio: 'pipe' });
  const buf = fs.readFileSync(rawOut);
  const interleaved = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  const frames = Math.floor(interleaved.length / 2);
  const mono = new Float32Array(frames);
  let side = 0;
  for (let i = 0; i < frames; i++) {
    const l = interleaved[2 * i];
    const r = interleaved[2 * i + 1];
    mono[i] = (l + r) / 2;
    const d = (l - r) / 2;
    side += d * d;
  }
  return { mono, sideRmsDb: 10 * Math.log10(side / Math.max(1, frames) + 1e-20) };
}

const peakIn = (x, from, to) => {
  let p = 0;
  for (let i = Math.max(0, from); i < Math.min(x.length, to); i++) p = Math.max(p, Math.abs(x[i]));
  return p;
};
const db = (x) => 20 * Math.log10(x + 1e-12);

async function main() {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const chromePath = findChrome();
  const server = await startServer();
  const port = server.address().port;
  const profile = path.join(CACHE, 'profiles', `engine-${Date.now()}`);
  fs.mkdirSync(profile, { recursive: true });
  let browser;
  try {
    browser = await puppeteer.launch({
      executablePath: chromePath,
      headless: true,
      userDataDir: profile,
      args: [
        '--mute-audio',
        '--autoplay-policy=no-user-gesture-required',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
      ],
    });
    const page = await browser.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !/favicon/i.test(m.text())) pageErrors.push(m.text()); });
    await page.goto(`http://127.0.0.1:${port}/tests/engine-harness.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.labReady === true, { timeout: 15000 });
    assert(await page.evaluate(() => crossOriginIsolated), 'SharedArrayBuffer requires cross-origin isolation');

    const speech = readWavMono(path.join(ROOT, 'tests/assets/speech.wav')).samples;
    const mix = readWavMono(path.join(ROOT, 'tests/assets/mix.wav'));
    const meta = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/assets/meta.json'), 'utf8'));

    const takes = [
      { label: 'lite-cleanup-off', aiModel: 'lite', cleanup: false, clickGuard: false, asset: 'assets/mix.wav', seconds: 8.2 },
      { label: 'studio-cleanup-off', aiModel: 'studio', cleanup: false, clickGuard: false, asset: 'assets/mix.wav', seconds: 8.2 },
      { label: 'studio-cleanup-on', aiModel: 'studio', cleanup: true, clickGuard: false, asset: 'assets/mix.wav', seconds: 8.2 },
      { label: 'default', aiModel: 'studio', cleanup: true, clickGuard: true, asset: 'assets/mix.wav', seconds: 8.2 },
    ];
    const results = [];
    const byLabel = new Map();
    for (const take of takes) {
      const t0 = Date.now();
      const res = await page.evaluate((c) => window.runTake(c), {
        aiModel: take.aiModel, cleanup: take.cleanup, clickGuard: take.clickGuard, asset: take.asset, seconds: take.seconds,
      });
      assert(res.sampleRate === 48000, `${take.label}: engine ran at ${res.sampleRate} Hz`);
      assert(res.bytes > 20000, `${take.label}: recording is suspiciously small (${res.bytes} bytes)`);
      const webm = path.join(ARTIFACTS, `headless-${take.label}.webm`);
      fs.writeFileSync(webm, Buffer.from(res.base64, 'base64'));
      const raw = path.join(ARTIFACTS, `headless-${take.label}.f32`);
      const decoded = decodeStereo(webm, raw);
      const align = alignRecordingToSpeech(decoded.mono, speech, 48000);
      const iso = evaluateIsolation({ rec: decoded.mono, speech, mixMono: mix.samples, meta, align });
      const summary = {
        label: take.label,
        aiModel: take.aiModel,
        cleanup: take.cleanup,
        clickGuard: take.clickGuard,
        asset: take.asset,
        recordingSec: +(decoded.mono.length / 48000).toFixed(2),
        sideRmsDb: +decoded.sideRmsDb.toFixed(1),
        envelopeCorrelation: +iso.envelopeCorrelation.toFixed(3),
        activeFrames: iso.activeFrames,
        silentFrames: iso.silentFrames,
        speechBoostVsCleanDb: +iso.speechBoostVsCleanDb.toFixed(1),
        musicSuppressionDb: +iso.musicSuppressionDb.toFixed(1),
        outputPeak: +iso.outputPeak.toFixed(3),
        engineDebug: res.debug,
      };
      results.push({ take, summary, iso, align, decoded });
      byLabel.set(take.label, results[results.length - 1]);
      log(`${take.label}:`, JSON.stringify({
        model: summary.aiModel,
        env: summary.envelopeCorrelation,
        active: summary.activeFrames,
        silent: summary.silentFrames,
        speechBoost: summary.speechBoostVsCleanDb,
        suppression: summary.musicSuppressionDb,
        peak: summary.outputPeak,
        sideDb: summary.sideRmsDb,
        tookSec: +((Date.now() - t0) / 1000).toFixed(1),
      }));
      assert(res.debug?.aiModel === take.aiModel && res.debug?.activeAiModel === take.aiModel, `${take.label}: engine aiModel mismatch`);
      assert(res.debug?.cleanup === take.cleanup, `${take.label}: engine cleanup flag mismatch`);
      assert(res.debug?.clickGuard === take.clickGuard, `${take.label}: engine clickGuard flag mismatch`);
      assert(summary.activeFrames >= 50, `${take.label}: too few speech-active frames`);
      assert(summary.silentFrames >= 10, `${take.label}: too few music-only frames`);
      assert(summary.envelopeCorrelation >= 0.9, `${take.label}: envelope correlation ${summary.envelopeCorrelation} < 0.9`);
      assert(summary.musicSuppressionDb >= 40, `${take.label}: music suppression only ${summary.musicSuppressionDb} dB`);
      assert(Math.abs(summary.speechBoostVsCleanDb) <= 6, `${take.label}: speech level moved ${summary.speechBoostVsCleanDb} dB`);
      assert(summary.outputPeak <= 0.999, `${take.label}: peak ${summary.outputPeak} would clip`);
      assert(summary.outputPeak > 0.05, `${take.label}: output is effectively silent`);
      assert(summary.sideRmsDb <= -60, `${take.label}: output is not mono-coherent (side ${summary.sideRmsDb} dB)`);
    }

    const on = byLabel.get('studio-cleanup-on').summary;
    const def = byLabel.get('default').summary;
    assert(on.envelopeCorrelation >= 0.9, 'Extra cleanup broke speech timing');
    assert(def.envelopeCorrelation >= 0.9, 'Click guard broke speech timing');
    assert(def.aiModel === 'studio', 'default take did not use Studio AI (DPDFNet-2)');
    assert(def.clickGuard === true, 'default take did not enable the click guard');
    assert(def.engineDebug?.clickGuardMakeup === 1, 'click guard makeup should stay at unity');

    // Verify CPU perf telemetry is reporting on Studio AI.
    assert(def.engineDebug?.perf?.budgetMs === 10 && def.engineDebug?.perf?.avgMs > 0, `expected Studio AI perf telemetry, got ${JSON.stringify(def.engineDebug?.perf)}`);

    // Verify Stereo Dry-Mix Preservation (including with GTCRN Extra cleanup ON!) + A/B Bypass.
    const stereoChecks = [
      { label: 'studio-stereo-on', aiModel: 'studio', removal: 65, cleanup: false, stereoAmbience: true, bypass: false, expectStereo: true },
      { label: 'studio-stereo-gtcrn-on', aiModel: 'studio', removal: 65, cleanup: true, stereoAmbience: true, bypass: false, expectStereo: true },
      { label: 'studio-stereo-off', aiModel: 'studio', removal: 65, cleanup: false, stereoAmbience: false, bypass: false, expectStereo: false },
      { label: 'lite-stereo-on', aiModel: 'lite', removal: 65, cleanup: false, stereoAmbience: true, bypass: false, expectStereo: true },
      { label: 'lite-stereo-off', aiModel: 'lite', removal: 65, cleanup: false, stereoAmbience: false, bypass: false, expectStereo: false },
      { label: 'bypass-stereo', aiModel: 'studio', removal: 100, cleanup: true, stereoAmbience: false, bypass: true, expectStereo: true },
    ];
    for (const sc of stereoChecks) {
      const res = await page.evaluate((c) => window.runTake(c), {
        aiModel: sc.aiModel,
        removal: sc.removal,
        stereoAmbience: sc.stereoAmbience,
        cleanup: sc.cleanup,
        clickGuard: true,
        bypass: sc.bypass,
        deReverb: sc.label === 'studio-stereo-on' ? 50 : 0,
        lowLatency: sc.label === 'lite-stereo-on',
        seconds: 2.2,
        syntheticStereo: true,
      });
      const webm = path.join(ARTIFACTS, `headless-${sc.label}.webm`);
      fs.writeFileSync(webm, Buffer.from(res.base64, 'base64'));
      const decoded = decodeStereo(webm, path.join(ARTIFACTS, `headless-${sc.label}.f32`));
      log(`${sc.label}:`, JSON.stringify({ sideRmsDb: +decoded.sideRmsDb.toFixed(1), expectStereo: sc.expectStereo, bypassed: res.debug?.bypassed, activeLowLatency: res.debug?.activeLowLatency }));
      if (sc.expectStereo) {
        assert(decoded.sideRmsDb > -32, `${sc.label}: expected preserved stereo, got side ${decoded.sideRmsDb.toFixed(1)} dB`);
      } else {
        assert(decoded.sideRmsDb <= -55, `${sc.label}: expected mono when stereoAmbience=false, got side ${decoded.sideRmsDb.toFixed(1)} dB`);
      }
      if (sc.bypass) assert(res.debug?.bypassed === true, 'bypass flag not reported');
    }

    // Verify on-device Auto-Tune against real mix.wav audio.
    const tuneTake = await page.evaluate(() => window.runTake({
      aiModel: 'studio',
      cleanup: true,
      clickGuard: true,
      asset: 'assets/mix.wav',
      seconds: 3.0,
      runAutoTuneMs: 1600,
    }));
    log('auto-tune on mix.wav:', JSON.stringify(tuneTake.autoTuneResult));
    assert(tuneTake.autoTuneResult?.ok === true, `auto-tune failed on real speech+music: ${JSON.stringify(tuneTake.autoTuneResult)}`);
    assert(tuneTake.autoTuneResult?.settings?.removal === 100, 'auto-tune should set removal=100 on music+speech mix');
    assert(Array.isArray(tuneTake.autoTuneResult?.tags) && tuneTake.autoTuneResult.tags.length >= 1, 'auto-tune should return diagnostic tags');

    assert(pageErrors.length === 0, `page errors: ${pageErrors.join(' | ')}`);

    fs.writeFileSync(path.join(ARTIFACTS, 'headless-metrics.json'), JSON.stringify({
      generatedAt: new Date().toISOString(),
      fixture: 'tests/assets/mix.wav (speech + instrumental, 0 dB SNR); click DSP is tested by tests/clickguard-worklet.mjs',
      results: results.map((r) => r.summary),
    }, null, 2) + '\n');

    log('PASS — windowless engine test: speech kept, music suppressed, dual-mono output, cleanup and default click-guard path verified.');
    log(`artifacts: ${ARTIFACTS}`);
  } catch (err) {
    console.error('[engine] FAIL:', err.stack || err.message);
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
    await sleep(300);
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

await main();

// Windowless AudioWorklet test for the click guard. Loads the real
// click-guard-worklet.js in headless Chrome, plays a deterministic speech-like
// + keyboard/mouse-click signal through it twice (disabled / enabled), records
// both takes and checks click attenuation plus speech retention.
//
// Run: npm run test:clickguard

import puppeteer from 'puppeteer-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { alignRecordingToSpeech } from './lib/audio-metrics.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const ARTIFACTS = path.join(HERE, '.artifacts');
const CACHE = path.join(HERE, '.cache');
const SR = 48000;

const log = (...args) => console.log('[clickguard]', ...args);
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
  throw new Error('Chrome for Testing not found. Run: npx @puppeteer/browsers install chrome@stable --path tests/.cache/browsers');
}

function startServer() {
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.wasm': 'application/wasm' };
  const server = http.createServer((req, res) => {
    try {
      const pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
      const file = path.resolve(ROOT, pathname.replace(/^\/+/, ''));
      if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404); res.end('not found'); return;
      }
      res.writeHead(200, {
        'Content-Type': mime[path.extname(file)] || 'application/octet-stream',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Cache-Control': 'no-store',
        'Content-Length': fs.statSync(file).size,
      });
      fs.createReadStream(file).pipe(res);
    } catch (err) {
      res.writeHead(500); res.end(String(err));
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function decodeMono(file, rawOut) {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-ar', String(SR), '-ac', '2', '-f', 'f32le', rawOut], { stdio: 'pipe' });
  const buf = fs.readFileSync(rawOut);
  const inter = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  // Force stereo in ffmpeg (mono is duplicated), then average both channels.
  const mono = new Float32Array(Math.floor(inter.length / 2));
  for (let i = 0; i < mono.length; i++) mono[i] = (inter[2 * i] + inter[2 * i + 1]) / 2;
  return mono;
}

const db = (x) => 20 * Math.log10(x + 1e-12);
const rms = (x, from, to) => {
  let s = 0;
  const a = Math.max(0, from), b = Math.min(x.length, to);
  for (let i = a; i < b; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, b - a));
};
const peak = (x, from, to) => {
  let p = 0;
  const a = Math.max(0, from), b = Math.min(x.length, to);
  for (let i = a; i < b; i++) p = Math.max(p, Math.abs(x[i]));
  return p;
};

async function main() {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const server = await startServer();
  const port = server.address().port;
  const profile = path.join(CACHE, 'profiles', `clickguard-${Date.now()}`);
  fs.mkdirSync(profile, { recursive: true });
  let browser;
  try {
    browser = await puppeteer.launch({
      executablePath: findChrome(),
      headless: true,
      userDataDir: profile,
      args: [
        '--mute-audio', '--autoplay-policy=no-user-gesture-required', '--no-first-run', '--no-default-browser-check',
        '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
      ],
    });
    const page = await browser.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') pageErrors.push(m.text()); });
    await page.goto(`http://127.0.0.1:${port}/tests/clickguard-harness.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.guardReady === true, { timeout: 15000 });

    const fixture = await page.evaluate(() => ({
      sampleRate: window.guardFixture.sampleRate,
      durationSec: window.guardFixture.durationSec,
      speechSegments: window.guardFixture.speechSegments,
      clicks: window.guardFixture.clicks,
      rapidClicks: window.guardFixture.rapidClicks,
      midSpeechClick: window.guardFixture.midSpeechClick,
      inputF32Base64: window.guardFixture.inputF32Base64,
    }));
    const inputBytes = Buffer.from(fixture.inputF32Base64, 'base64');
    const input = new Float32Array(inputBytes.buffer, inputBytes.byteOffset, inputBytes.byteLength / 4);
    fs.writeFileSync(path.join(ARTIFACTS, 'clickguard-input.f32'), Buffer.from(input.buffer, input.byteOffset, input.byteLength));

    const takes = {};
    for (const [label, enabled] of [['off', false], ['on', true]]) {
      const t0 = Date.now();
      const res = await page.evaluate((en) => window.runGuardTake({ enabled: en, seconds: 6.35 }), enabled);
      assert(res.sampleRate === 48000, `guard ran at ${res.sampleRate} Hz`);
      assert(res.bytes > 15000, `recording is suspiciously small (${res.bytes} bytes)`);
      const webm = path.join(ARTIFACTS, `clickguard-${label}.webm`);
      fs.writeFileSync(webm, Buffer.from(res.base64, 'base64'));
      const rec = decodeMono(webm, path.join(ARTIFACTS, `clickguard-${label}.f32`));
      takes[label] = { rec, tookSec: (Date.now() - t0) / 1000, maxTelemetryDb: res.maxTelemetryDb };
    }

    const alignOff = alignRecordingToSpeech(takes.off.rec, input, SR);
    assert(alignOff.envelopeScore > 0.8, `could not align the off take to the test signal (${alignOff.envelopeScore.toFixed(3)})`);
    const dOff = alignOff.d;
    // Align `on` directly to `off` over a clean steady mid-speech slice (0.85–1.10 s)
    // so MediaRecorder startup jitter doesn't misalign short 2 ms click windows.
    let bestShift = 0;
    let bestCorr = -1;
    const refA = dOff + Math.round(0.85 * SR);
    const refB = dOff + Math.round(1.10 * SR);
    for (let s = -1500; s <= 1500; s++) {
      let dot = 0, n1 = 0, n2 = 0;
      for (let i = refA; i < refB; i += 4) {
        const a = takes.off.rec[i] || 0;
        const b = takes.on.rec[i + s] || 0;
        dot += a * b;
        n1 += a * a;
        n2 += b * b;
      }
      const c = dot / (Math.sqrt(n1 * n2) + 1e-12);
      if (c > bestCorr) { bestCorr = c; bestShift = s; }
    }
    const dOn = dOff + bestShift;
    log('align:', JSON.stringify({ dOff, dOn, shift: bestShift, speechCorr: +bestCorr.toFixed(4), envelopeScore: +alignOff.envelopeScore.toFixed(3) }));
    assert(bestCorr > 0.95, `could not lock on-take alignment to off-take (corr ${bestCorr.toFixed(4)})`);

    const clicks = fixture.clicks.map((c) => {
      const aOff = dOff + Math.round(c.timeSec * SR);
      const aOn = dOn + Math.round(c.timeSec * SR);
      const pre = Math.round(0.005 * SR);
      const post = Math.round(0.045 * SR);
      const offPeak = peak(takes.off.rec, aOff - pre, aOff + post);
      const onPeak = peak(takes.on.rec, aOn - pre, aOn + post);
      return { ...c, guardOffPeak: +offPeak.toFixed(4), guardOnPeak: +onPeak.toFixed(4), attenuationDb: +db(onPeak / (offPeak + 1e-12)).toFixed(1) };
    });
    const meanAtt = clicks.reduce((a, c) => a + c.attenuationDb, 0) / clicks.length;
    const worstAtt = Math.max(...clicks.map((c) => c.attenuationDb));
    log('clicks:', JSON.stringify({ meanDb: +meanAtt.toFixed(1), worstDb: +worstAtt.toFixed(1), each: clicks.map((c) => c.attenuationDb) }));

    // Rapid typing burst (4 clicks spaced 55 ms apart — verifies baseline freeze).
    const rapidClicks = fixture.rapidClicks.map((c) => {
      const aOff = dOff + Math.round(c.timeSec * SR);
      const aOn = dOn + Math.round(c.timeSec * SR);
      const pre = Math.round(0.004 * SR);
      const post = Math.round(0.035 * SR);
      const offPeak = peak(takes.off.rec, aOff - pre, aOff + post);
      const onPeak = peak(takes.on.rec, aOn - pre, aOn + post);
      return { ...c, guardOffPeak: +offPeak.toFixed(4), guardOnPeak: +onPeak.toFixed(4), attenuationDb: +db(onPeak / (offPeak + 1e-12)).toFixed(1) };
    });
    const worstRapid = Math.max(...rapidClicks.map((c) => c.attenuationDb));
    log('rapid typing:', JSON.stringify({ worstDb: +worstRapid.toFixed(1), each: rapidClicks.map((c) => c.attenuationDb) }));

    // Mid-speech click (2.70 s, inside active 2.45–2.95 s speech): measure >2 kHz click
    // peak attenuation via 1st-diff high-pass vs <950 Hz vocal body preservation.
    const hpPeak = (arr, from, to) => {
      let p = 0;
      const a = Math.max(1, from), b = Math.min(arr.length, to);
      for (let i = a; i < b; i++) p = Math.max(p, Math.abs(arr[i] - arr[i - 1]));
      return p;
    };
    const msOffAt = dOff + Math.round(fixture.midSpeechClick.timeSec * SR);
    const msOnAt = dOn + Math.round(fixture.midSpeechClick.timeSec * SR);
    const msOffHi = hpPeak(takes.off.rec, msOffAt - Math.round(0.002 * SR), msOffAt + Math.round(0.006 * SR));
    const msOnHi = hpPeak(takes.on.rec, msOnAt - Math.round(0.002 * SR), msOnAt + Math.round(0.006 * SR));
    const midSpeechClickAttDb = +(db(msOnHi) - db(msOffHi)).toFixed(1);
    const [msA, msB] = fixture.midSpeechClick.speechSegment;
    const msBodyOff = rms(takes.off.rec, dOff + Math.round((msA + 0.05) * SR), dOff + Math.round((msB - 0.05) * SR));
    const msBodyOn = rms(takes.on.rec, dOn + Math.round((msA + 0.05) * SR), dOn + Math.round((msB - 0.05) * SR));
    const midSpeechBodyDeltaDb = +(db(msBodyOn) - db(msBodyOff)).toFixed(2);
    log('mid-speech click:', JSON.stringify({ hiClickAttDb: midSpeechClickAttDb, speechBodyDeltaDb: midSpeechBodyDeltaDb }));

    let speechOff = 0, speechOn = 0;
    const speechRows = [];
    for (const [a, b] of fixture.speechSegments) {
      const aS = Math.round(a * SR), bS = Math.round(b * SR);
      const rOff = rms(takes.off.rec, dOff + aS, dOff + bS);
      const rOn = rms(takes.on.rec, dOn + aS, dOn + bS);
      speechOff += rOff * rOff * (bS - aS);
      speechOn += rOn * rOn * (bS - aS);
      speechRows.push({ segment: [a, b], offRms: +db(rOff).toFixed(2), onRms: +db(rOn).toFixed(2), deltaDb: +(db(rOn) - db(rOff)).toFixed(2) });
    }
    const speechDeltaDb = 10 * Math.log10((speechOn + 1e-20) / (speechOff + 1e-20));
    log('speech:', JSON.stringify({ deltaDb: +speechDeltaDb.toFixed(2), segments: speechRows.map((s) => s.deltaDb) }));
    log('telemetry:', JSON.stringify({ offMaxDb: +takes.off.maxTelemetryDb.toFixed(1), onMaxDb: +takes.on.maxTelemetryDb.toFixed(1) }));

    assert(clicks.every((c) => c.guardOffPeak > 0.01), 'a test click did not survive to the guard input');
    assert(meanAtt <= -15, `click guard mean attenuation only ${meanAtt.toFixed(1)} dB`);
    assert(worstAtt <= -10, `click guard left a click at ${worstAtt.toFixed(1)} dB`);
    assert(worstRapid <= -15, `rapid typing burst missed a consecutive click (worst ${worstRapid.toFixed(1)} dB)`);
    assert(midSpeechClickAttDb <= -12, `mid-speech click high-band attenuation only ${midSpeechClickAttDb.toFixed(1)} dB`);
    assert(midSpeechBodyDeltaDb >= -2.5, `mid-speech ducking punched a hole in speech body (${midSpeechBodyDeltaDb.toFixed(2)} dB)`);
    assert(speechDeltaDb >= -1.0 && speechDeltaDb <= 0.5, `speech level moved ${speechDeltaDb.toFixed(2)} dB`);
    assert(speechRows.every((s) => s.deltaDb >= -1.5), 'a clean speech segment lost more than 1.5 dB');
    assert(takes.off.maxTelemetryDb === 0, 'click guard emitted telemetry while disabled');
    assert(takes.on.maxTelemetryDb >= 15, `click guard telemetry max too low (${takes.on.maxTelemetryDb.toFixed(1)} dB)`);
    assert(pageErrors.length === 0, `page errors: ${pageErrors.join(' | ')}`);

    fs.writeFileSync(path.join(ARTIFACTS, 'clickguard-metrics.json'), JSON.stringify({
      generatedAt: new Date().toISOString(),
      signal: 'tests/clickguard-harness.html (speech + isolated clicks + rapid typing burst + mid-speech click)',
      clickAttenuation: { meanDb: +meanAtt.toFixed(1), worstDb: +worstAtt.toFixed(1), clicks },
      rapidTyping: { worstDb: +worstRapid.toFixed(1), clicks: rapidClicks },
      midSpeechClick: { hiClickAttDb: midSpeechClickAttDb, speechBodyDeltaDb: midSpeechBodyDeltaDb },
      speech: { deltaDb: +speechDeltaDb.toFixed(2), segments: speechRows },
      telemetry: { offMaxDb: +takes.off.maxTelemetryDb.toFixed(1), onMaxDb: +takes.on.maxTelemetryDb.toFixed(1) },
      tookSec: { off: +takes.off.tookSec.toFixed(1), on: +takes.on.tookSec.toFixed(1) },
    }, null, 2) + '\n');

    log('PASS — Click Guard v2 worklet: isolated clicks, rapid typing, mid-speech split-band ducking, clean speech & telemetry verified.');
    log(`artifacts: ${ARTIFACTS}`);
  } catch (err) {
    console.error('[clickguard] FAIL:', err.stack || err.message);
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
    await sleep(250);
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

await main();

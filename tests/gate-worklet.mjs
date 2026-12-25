// Windowless AudioWorklet test for the residual gate. Loads the real
// residual-gate-worklet.js in headless Chrome, plays a deterministic quiet-noise
// + speech-like signal through it twice (strength 0 = bypass, strength 100 =
// gate on, threshold −50 dBFS), records both takes and checks that the quiet
// floor drops while speech stays put.
//
// Run: npm run test:gate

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

const log = (...args) => console.log('[gate]', ...args);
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

async function main() {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const server = await startServer();
  const port = server.address().port;
  const profile = path.join(CACHE, 'profiles', `gate-${Date.now()}`);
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
    await page.goto(`http://127.0.0.1:${port}/tests/gate-harness.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.gateReady === true, { timeout: 15000 });

    const fixture = await page.evaluate(() => ({
      speechSegments: window.gateFixture.speechSegments,
      gapSegments: window.gateFixture.gapSegments,
      thresholdDb: window.gateFixture.thresholdDb,
      inputF32Base64: window.gateFixture.inputF32Base64,
    }));
    const inputBytes = Buffer.from(fixture.inputF32Base64, 'base64');
    const input = new Float32Array(inputBytes.buffer, inputBytes.byteOffset, inputBytes.byteLength / 4);

    const takes = {};
    for (const [label, strength] of [['off', 0], ['on', 100]]) {
      const t0 = Date.now();
      const res = await page.evaluate(({ strength, thresholdDb }) => window.runGateTake({ strength, thresholdDb, seconds: 5.35 }), { strength, thresholdDb: fixture.thresholdDb });
      assert(res.sampleRate === 48000, `gate ran at ${res.sampleRate} Hz`);
      assert(res.bytes > 15000, `recording is suspiciously small (${res.bytes} bytes)`);
      const webm = path.join(ARTIFACTS, `gate-${label}.webm`);
      fs.writeFileSync(webm, Buffer.from(res.base64, 'base64'));
      const rec = decodeMono(webm, path.join(ARTIFACTS, `gate-${label}.f32`));
      takes[label] = { rec, tookSec: (Date.now() - t0) / 1000 };
    }

    const alignOff = alignRecordingToSpeech(takes.off.rec, input, SR);
    const alignOn = alignRecordingToSpeech(takes.on.rec, input, SR);
    log('align:', JSON.stringify({
      dOff: alignOff.d, dOn: alignOn.d,
      envelopeScore: +alignOff.envelopeScore.toFixed(3), fineScore: +alignOff.fineScore.toFixed(3),
    }));
    assert(alignOff.envelopeScore > 0.8 && alignOn.envelopeScore > 0.8, `could not align the recorded takes to the test signal (${alignOff.envelopeScore.toFixed(3)} / ${alignOn.envelopeScore.toFixed(3)})`);
    const dOff = alignOff.d;
    const dOn = alignOn.d;

    const gaps = fixture.gapSegments.map(([a, b]) => {
      const rOff = rms(takes.off.rec, dOff + Math.round(a * SR), dOff + Math.round(b * SR));
      const rOn = rms(takes.on.rec, dOn + Math.round(a * SR), dOn + Math.round(b * SR));
      return { segment: [a, b], offRms: +db(rOff).toFixed(2), onRms: +db(rOn).toFixed(2), attenuationDb: +(db(rOn) - db(rOff)).toFixed(1) };
    });
    const meanGapAtt = gaps.reduce((s, g) => s + g.attenuationDb, 0) / gaps.length;
    log('quiet floor:', JSON.stringify({ meanDb: +meanGapAtt.toFixed(1), gaps: gaps.map((g) => g.attenuationDb), offRms: gaps.map((g) => g.offRms) }));

    let speechOff = 0, speechOn = 0;
    const speech = fixture.speechSegments.map(([a, b]) => {
      const aS = Math.round(a * SR), bS = Math.round(b * SR);
      const rOff = rms(takes.off.rec, dOff + aS, dOff + bS);
      const rOn = rms(takes.on.rec, dOn + aS, dOn + bS);
      speechOff += rOff * rOff * (bS - aS);
      speechOn += rOn * rOn * (bS - aS);
      return { segment: [a, b], offRms: +db(rOff).toFixed(2), onRms: +db(rOn).toFixed(2), deltaDb: +(db(rOn) - db(rOff)).toFixed(2) };
    });
    const speechDeltaDb = 10 * Math.log10((speechOn + 1e-20) / (speechOff + 1e-20));
    log('speech:', JSON.stringify({ deltaDb: +speechDeltaDb.toFixed(2), segments: speech.map((s) => s.deltaDb) }));

    assert(gaps.every((g) => g.offRms < -45), 'test floor is not quiet enough for the gate threshold');
    assert(meanGapAtt <= -15, `residual gate only cut the quiet floor by ${meanGapAtt.toFixed(1)} dB`);
    assert(gaps.every((g) => g.attenuationDb <= -10), 'a quiet gap was not attenuated by at least 10 dB');
    assert(speechDeltaDb >= -1.0 && speechDeltaDb <= 0.5, `gate moved speech level by ${speechDeltaDb.toFixed(2)} dB`);
    assert(speech.every((s) => s.deltaDb >= -1.0), 'a speech segment lost more than 1 dB');
    assert(pageErrors.length === 0, `page errors: ${pageErrors.join(' | ')}`);

    fs.writeFileSync(path.join(ARTIFACTS, 'gate-metrics.json'), JSON.stringify({
      generatedAt: new Date().toISOString(),
      signal: 'tests/gate-harness.html (quiet noise floor + speech-like syllables)',
      settings: { strengthPct: 100, thresholdDb: fixture.thresholdDb },
      quietFloor: { meanAttenuationDb: +meanGapAtt.toFixed(1), gaps },
      speech: { deltaDb: +speechDeltaDb.toFixed(2), segments: speech },
      tookSec: { off: +takes.off.tookSec.toFixed(1), on: +takes.on.tookSec.toFixed(1) },
    }, null, 2) + '\n');

    log('PASS — residual gate worklet: quiet floor pushed down, speech kept.');
    log(`artifacts: ${ARTIFACTS}`);
  } catch (err) {
    console.error('[gate] FAIL:', err.stack || err.message);
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
    await sleep(250);
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

await main();

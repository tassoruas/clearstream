// Windowless AudioWorklet test for the dynamic split-band de-esser.
// Verifies that sibilance bursts (6.6–7.1 kHz) are attenuated and reported via
// live telemetry while lower-frequency vowels stay untouched.
//
// Run: npm run test:deesser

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

const log = (...args) => console.log('[deesser]', ...args);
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
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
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
  const profile = path.join(CACHE, 'profiles', `deesser-${Date.now()}`);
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
    await page.goto(`http://127.0.0.1:${port}/tests/deesser-harness.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.deEsserReady === true, { timeout: 15000 });

    const fixture = await page.evaluate(() => ({
      vowelSegments: window.deEsserFixture.vowelSegments,
      sibSegments: window.deEsserFixture.sibSegments,
      inputF32Base64: window.deEsserFixture.inputF32Base64,
    }));
    const inputBytes = Buffer.from(fixture.inputF32Base64, 'base64');
    const input = new Float32Array(inputBytes.buffer, inputBytes.byteOffset, inputBytes.byteLength / 4);

    const takes = {};
    for (const [label, amount] of [['off', 0], ['on', 100]]) {
      const res = await page.evaluate((a) => window.runDeEsserTake({ amount: a, seconds: 3.85 }), amount);
      assert(res.sampleRate === 48000, `de-esser ran at ${res.sampleRate} Hz`);
      assert(res.bytes > 10000, `recording too small (${res.bytes} bytes)`);
      const webm = path.join(ARTIFACTS, `deesser-${label}.webm`);
      fs.writeFileSync(webm, Buffer.from(res.base64, 'base64'));
      takes[label] = {
        rec: decodeMono(webm, path.join(ARTIFACTS, `deesser-${label}.f32`)),
        maxTelemetryDb: res.maxTelemetryDb,
        telemetryCount: res.telemetryCount,
      };
    }

    const alignOff = alignRecordingToSpeech(takes.off.rec, input, SR);
    const alignOn = alignRecordingToSpeech(takes.on.rec, input, SR);
    assert(alignOff.envelopeScore > 0.8 && alignOn.envelopeScore > 0.8, 'could not align de-esser takes');

    const sibs = fixture.sibSegments.map(([a, b]) => {
      const aS = Math.round((a + 0.05) * SR), bS = Math.round((b - 0.05) * SR);
      const rOff = rms(takes.off.rec, alignOff.d + aS, alignOff.d + bS);
      const rOn = rms(takes.on.rec, alignOn.d + aS, alignOn.d + bS);
      return +(db(rOn) - db(rOff)).toFixed(2);
    });
    const vowels = fixture.vowelSegments.map(([a, b]) => {
      const aS = Math.round((a + 0.05) * SR), bS = Math.round((b - 0.05) * SR);
      const rOff = rms(takes.off.rec, alignOff.d + aS, alignOff.d + bS);
      const rOn = rms(takes.on.rec, alignOn.d + aS, alignOn.d + bS);
      return +(db(rOn) - db(rOff)).toFixed(2);
    });
    const meanSibDelta = sibs.reduce((s, x) => s + x, 0) / sibs.length;
    const meanVowelDelta = vowels.reduce((s, x) => s + x, 0) / vowels.length;

    log('sibilance delta dB:', JSON.stringify({ mean: +meanSibDelta.toFixed(1), each: sibs }));
    log('vowel delta dB:', JSON.stringify({ mean: +meanVowelDelta.toFixed(2), each: vowels }));
    log('telemetry:', JSON.stringify({ offMax: +takes.off.maxTelemetryDb.toFixed(1), onMax: +takes.on.maxTelemetryDb.toFixed(1) }));

    assert(meanSibDelta <= -6.0, `de-esser only cut sibilance by ${meanSibDelta.toFixed(1)} dB`);
    assert(Math.abs(meanVowelDelta) <= 0.75, `de-esser shifted vowels by ${meanVowelDelta.toFixed(2)} dB`);
    assert(takes.off.maxTelemetryDb === 0, 'de-esser reported telemetry while off');
    assert(takes.on.maxTelemetryDb >= 6.0, `de-esser telemetry max too low (${takes.on.maxTelemetryDb.toFixed(1)} dB)`);
    assert(pageErrors.length === 0, `page errors: ${pageErrors.join(' | ')}`);

    log('PASS — de-esser worklet: sibilance dynamically tamed, vowels untouched, live telemetry verified.');
  } catch (err) {
    console.error('[deesser] FAIL:', err.stack || err.message);
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
    await sleep(250);
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

await main();

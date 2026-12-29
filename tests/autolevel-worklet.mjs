// Windowless AudioWorklet test for the speech-gated Auto-Leveler (Night Mode AGC).
// Verifies that quiet speech is boosted, loud shouting is tamed, quiet pauses
// below the −40 dBFS gate are NOT boosted, and live telemetry reports gainDb.
//
// Run: npm run test:autolevel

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

const log = (...args) => console.log('[autolevel]', ...args);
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
  const profile = path.join(CACHE, 'profiles', `autolevel-${Date.now()}`);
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
    await page.goto(`http://127.0.0.1:${port}/tests/autolevel-harness.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.agcReady === true, { timeout: 15000 });

    const fixture = await page.evaluate(() => window.agcFixture);
    const inputBytes = Buffer.from(fixture.inputF32Base64, 'base64');
    const input = new Float32Array(inputBytes.buffer, inputBytes.byteOffset, inputBytes.byteLength / 4);

    const takes = {};
    for (const [label, enabled] of [['off', false], ['on', true]]) {
      const res = await page.evaluate((e) => window.runAgcTake({ enabled: e, seconds: 5.25 }), enabled);
      assert(res.sampleRate === 48000, `auto-leveler ran at ${res.sampleRate} Hz`);
      assert(res.bytes > 10000, `recording too small (${res.bytes} bytes)`);
      const webm = path.join(ARTIFACTS, `autolevel-${label}.webm`);
      fs.writeFileSync(webm, Buffer.from(res.base64, 'base64'));
      takes[label] = {
        rec: decodeMono(webm, path.join(ARTIFACTS, `autolevel-${label}.f32`)),
        minGainDb: res.minGainDb,
        maxGainDb: res.maxGainDb,
      };
    }

    // Find exact start offset from the first rising tone onset (t = 0.20 s in fixture).
    // Envelope cross-correlation isn't valid here because the AGC intentionally
    // equalizes the quiet and loud envelopes.
    const findOnset = (arr, thresh) => {
      for (let i = 0; i < arr.length; i++) {
        if (Math.abs(arr[i]) > thresh) return i - Math.round(fixture.quietSeg[0] * SR);
      }
      return -1;
    };
    const dOff = findOnset(takes.off.rec, 0.01);
    const dOn = findOnset(takes.on.rec, 0.01);
    log('onset offsets:', JSON.stringify({ dOff, dOn }));
    assert(dOff >= 0 && dOn >= 0, `could not detect tone onset (${dOff} / ${dOn})`);

    const deltaFor = ([a, b]) => {
      const s = Math.round((a + 0.6) * SR), e = Math.round((b - 0.1) * SR);
      const rOff = rms(takes.off.rec, dOff + s, dOff + e);
      const rOn = rms(takes.on.rec, dOn + s, dOn + e);
      return +(db(rOn) - db(rOff)).toFixed(1);
    };
    const quietDelta = deltaFor(fixture.quietSeg);
    const loudDelta = deltaFor(fixture.loudSeg);
    const pauseDelta = deltaFor(fixture.pauseSeg);

    log('deltas dB:', JSON.stringify({ quietBoost: quietDelta, loudCut: loudDelta, pauseDelta }));
    log('telemetry:', JSON.stringify({ onMaxGainDb: takes.on.maxGainDb, onMinGainDb: takes.on.minGainDb }));

    assert(quietDelta >= 7.0, `quiet voice was only boosted by ${quietDelta} dB`);
    assert(loudDelta <= -7.0, `loud voice was only pulled down by ${loudDelta} dB`);
    assert(pauseDelta <= 1.0, `pause floor was erroneously boosted by ${pauseDelta} dB`);
    assert(takes.on.maxGainDb >= 7.0 && takes.on.minGainDb <= -7.0, `AGC telemetry range too narrow (${takes.on.minGainDb}…${takes.on.maxGainDb})`);
    assert(pageErrors.length === 0, `page errors: ${pageErrors.join(' | ')}`);

    log('PASS — auto-leveler worklet: quiet boosted, loud tamed, pauses ungated, telemetry verified.');
  } catch (err) {
    console.error('[autolevel] FAIL:', err.stack || err.message);
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
    await sleep(250);
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

await main();

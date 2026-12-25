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
      inputF32Base64: window.guardFixture.inputF32Base64,
    }));
    const inputBytes = Buffer.from(fixture.inputF32Base64, 'base64');
    const input = new Float32Array(inputBytes.buffer, inputBytes.byteOffset, inputBytes.byteLength / 4);
    fs.writeFileSync(path.join(ARTIFACTS, 'clickguard-input.f32'), Buffer.from(input.buffer, input.byteOffset, input.byteLength));

    const takes = {};
    for (const [label, enabled] of [['off', false], ['on', true]]) {
      const t0 = Date.now();
      const res = await page.evaluate((en) => window.runGuardTake({ enabled: en, seconds: 5.35 }), enabled);
      assert(res.sampleRate === 48000, `guard ran at ${res.sampleRate} Hz`);
      assert(res.bytes > 15000, `recording is suspiciously small (${res.bytes} bytes)`);
      const webm = path.join(ARTIFACTS, `clickguard-${label}.webm`);
      fs.writeFileSync(webm, Buffer.from(res.base64, 'base64'));
      const rec = decodeMono(webm, path.join(ARTIFACTS, `clickguard-${label}.f32`));
      takes[label] = { rec, tookSec: (Date.now() - t0) / 1000 };
    }

    const align = alignRecordingToSpeech(takes.off.rec, input, SR);
    log('align:', JSON.stringify({ d: align.d, envelopeScore: +align.envelopeScore.toFixed(3), fineScore: +align.fineScore.toFixed(3) }));
    assert(align.envelopeScore > 0.8, `could not align the recorded take to the test signal (score ${align.envelopeScore.toFixed(3)})`);
    const d = align.d;

    const clicks = fixture.clicks.map((c) => {
      const center = d + Math.round(c.timeSec * SR);
      const from = center - Math.round(0.005 * SR);
      const to = center + Math.round(0.045 * SR);
      const offPeak = peak(takes.off.rec, from, to);
      const onPeak = peak(takes.on.rec, from, to);
      return { ...c, guardOffPeak: +offPeak.toFixed(4), guardOnPeak: +onPeak.toFixed(4), attenuationDb: +db(onPeak / (offPeak + 1e-12)).toFixed(1) };
    });
    const meanAtt = clicks.reduce((a, c) => a + c.attenuationDb, 0) / clicks.length;
    const worstAtt = Math.max(...clicks.map((c) => c.attenuationDb));
    log('clicks:', JSON.stringify({ meanDb: +meanAtt.toFixed(1), worstDb: +worstAtt.toFixed(1), each: clicks.map((c) => c.attenuationDb) }));

    let speechOff = 0, speechOn = 0;
    const speechRows = [];
    for (const [a, b] of fixture.speechSegments) {
      const from = d + Math.round(a * SR), to = d + Math.round(b * SR);
      const rOff = rms(takes.off.rec, from, to), rOn = rms(takes.on.rec, from, to);
      speechOff += rOff * rOff * (to - from);
      speechOn += rOn * rOn * (to - from);
      speechRows.push({ segment: [a, b], offRms: +db(rOff).toFixed(2), onRms: +db(rOn).toFixed(2), deltaDb: +(db(rOn) - db(rOff)).toFixed(2) });
    }
    const speechDeltaDb = 10 * Math.log10((speechOn + 1e-20) / (speechOff + 1e-20));
    log('speech:', JSON.stringify({ deltaDb: +speechDeltaDb.toFixed(2), segments: speechRows.map((s) => s.deltaDb) }));

    assert(clicks.every((c) => c.guardOffPeak > 0.01), 'a test click did not survive to the guard input');
    assert(meanAtt <= -15, `click guard mean attenuation only ${meanAtt.toFixed(1)} dB`);
    assert(worstAtt <= -10, `click guard left a click at ${worstAtt.toFixed(1)} dB`);
    assert(speechDeltaDb >= -1.5 && speechDeltaDb <= 0.5, `speech level moved ${speechDeltaDb.toFixed(2)} dB`);
    assert(speechRows.every((s) => s.deltaDb >= -2.0), 'a speech segment lost more than 2 dB');
    assert(pageErrors.length === 0, `page errors: ${pageErrors.join(' | ')}`);

    fs.writeFileSync(path.join(ARTIFACTS, 'clickguard-metrics.json'), JSON.stringify({
      generatedAt: new Date().toISOString(),
      signal: 'tests/clickguard-harness.html (speech-like syllables + 7 synthesized keyboard/mouse clicks)',
      clickAttenuation: { meanDb: +meanAtt.toFixed(1), worstDb: +worstAtt.toFixed(1), clicks },
      speech: { deltaDb: +speechDeltaDb.toFixed(2), segments: speechRows },
      tookSec: { off: +takes.off.tookSec.toFixed(1), on: +takes.on.tookSec.toFixed(1) },
    }, null, 2) + '\n');

    log('PASS — click guard worklet: clicks ducked, speech kept, deterministic 10 ms look-ahead.');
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

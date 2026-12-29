// End-to-end test for the real extension in Chrome for Testing (headed).
//
// It plays a local fixture (speech + instrumental at 0 dB SNR), invokes the
// extension with its actual Alt+Shift+S shortcut (a genuine user gesture, so
// Chrome grants activeTab/tabCapture), records the filtered output from the
// offscreen engine, checks UI state in the popup page, and measures isolation.
//
// Run: npm run test:e2e   (Windows; needs the local Chrome for Testing install)

import puppeteer from 'puppeteer-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sendToggleShortcut } from './helpers/win-shortcut.mjs';
import {
  DEFAULTS,
  normalizeSettings,
} from '../settings.js';
import {
  readWavMono,
  alignRecordingToSpeech,
  evaluateIsolation,
  db,
} from './lib/audio-metrics.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXT = process.env.CLEARSTREAM_EXT ? path.resolve(process.env.CLEARSTREAM_EXT) : path.resolve(HERE, '..');
const HEADLESS = !process.env.E2E_HEADED; // default: headless + CDP action trigger; E2E_HEADED=1 uses a visible window + OS shortcut
const ASSETS = path.join(HERE, 'assets');
const ARTIFACTS = path.join(HERE, '.artifacts');
const CACHE = path.join(HERE, '.cache');

const log = (...args) => console.log('[e2e]', ...args);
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
  const mime = { '.html': 'text/html; charset=utf-8', '.wav': 'audio/wav', '.js': 'text/javascript' };
  const server = http.createServer((req, res) => {
    try {
      const pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      const rel = pathname.replace(/^\/+/, '');
      const file = path.resolve(HERE, rel);
      if (!file.startsWith(HERE) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404); res.end('not found'); return;
      }
      const stat = fs.statSync(file);
      const type = mime[path.extname(file)] || 'application/octet-stream';
      const range = req.headers.range;
      if (range) {
        const match = /bytes=(\d+)-(\d*)/.exec(range);
        const start = Number(match[1]);
        const end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
        res.writeHead(206, {
          'Content-Type': type,
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1,
        });
        fs.createReadStream(file, { start, end }).pipe(res);
      } else {
        res.writeHead(200, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': stat.size });
        fs.createReadStream(file).pipe(res);
      }
    } catch (err) {
      res.writeHead(500); res.end(String(err));
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function decodeWebmToMono(webm, rawOut) {
  let channels = 2;
  try {
    const info = JSON.parse(execFileSync('ffprobe', [
      '-v', 'error', '-select_streams', 'a:0',
      '-show_entries', 'stream=channels,sample_rate', '-of', 'json', webm,
    ], { encoding: 'utf8' }));
    channels = info.streams?.[0]?.channels || 2;
  } catch { /* fall back to stereo */ }

  const decoded = execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y', '-i', webm,
    '-ar', '48000', '-f', 'f32le', rawOut,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (decoded && decoded.trim()) log('ffmpeg decode notes:', decoded.trim().split('\n').slice(0, 2).join(' | '));

  const buf = fs.readFileSync(rawOut);
  const interleaved = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  if (channels === 1) return { samples: interleaved, channels, peak: peakOf(interleaved) };
  const frames = Math.floor(interleaved.length / channels);
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) sum += interleaved[i * channels + c];
    mono[i] = sum / channels;
  }
  return { samples: mono, channels, peak: peakOf(mono) };
}

function peakOf(arr) {
  let p = 0;
  for (let i = 0; i < arr.length; i++) p = Math.max(p, Math.abs(arr[i]));
  return p;
}

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

const sameSettings = (a, b) => JSON.stringify(normalizeSettings(a || {})) === JSON.stringify(normalizeSettings(b || {}));

async function main() {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const chromePath = findChrome();
  log('chrome:', chromePath);

  const speech = readWavMono(path.join(ASSETS, 'speech.wav')).samples;
  const mix = readWavMono(path.join(ASSETS, 'mix.wav')).samples;
  const meta = JSON.parse(fs.readFileSync(path.join(ASSETS, 'meta.json'), 'utf8'));

  const server = await startServer();
  const port = server.address().port;
  const profile = path.join(CACHE, 'profiles', `e2e-${Date.now()}`);
  fs.mkdirSync(profile, { recursive: true });

  let browser;
  const pageErrors = [];
  try {
    browser = await puppeteer.launch({
      executablePath: chromePath,
      headless: HEADLESS,
      userDataDir: profile,
      args: [
        `--disable-extensions-except=${EXT}`,
        `--load-extension=${EXT}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--autoplay-policy=no-user-gesture-required',
        '--window-size=1200,860',
        ...(HEADLESS
          ? ['--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows']
          : []),
      ],
      defaultViewport: { width: 1200, height: 820 },
    });
    log('mode:', HEADLESS ? 'headless (CDP action invocation, no window)' : 'headed (visible window + OS shortcut)');

    const swTarget = await browser.waitForTarget(
      (t) => t.type() === 'service_worker' && /background\.js$/.test(t.url()),
      { timeout: 20000 },
    );
    const sw = await swTarget.worker();
    const extId = new URL(swTarget.url()).host;
    log('extension id:', extId);

    const offscreen = (type, payload = {}) => sw.evaluate(async ({ t, p }) => {
      try { return await chrome.runtime.sendMessage({ target: 'offscreen', type: t, ...p }); }
      catch (err) { return { error: err.message }; }
    }, { t: type, p: payload });

    const storageSettings = () => sw.evaluate(async () => (await chrome.storage.local.get('settings')).settings || null);

    // Headless invocation of the extension action on the fixture tab. Chrome's
    // Extensions.triggerAction is the same user-invocation path as clicking the
    // toolbar icon: it grants activeTab and opens the action popup. No visible
    // window, no OS keyboard. We close the popup target and use the popup page's
    // own Start button so the primary UX path is what starts capture.
    const invokeActionHeadless = async () => {
      const client = await browser.target().createCDPSession();
      try {
        const infos = (await client.send('Target.getTargets', { filter: [{}] })).targetInfos;
        const beforeIds = new Set(infos.map((t) => t.targetId));
        const tabTarget = infos.find((t) => t.type === 'tab' && t.url.includes('/fixture.html'));
        assert(tabTarget, 'fixture tab target not found for Extensions.triggerAction');
        await client.send('Extensions.triggerAction', { id: extId, targetId: tabTarget.targetId });
        await sleep(300);
        const after = (await client.send('Target.getTargets', { filter: [{}] })).targetInfos;
        // Only close the popup target that triggerAction just opened — never our
        // own popup.html?tabId= page that was already open.
        const actionPopup = after.find((t) => t.type === 'page' && !beforeIds.has(t.targetId) && t.url.includes(`chrome-extension://${extId}/popup.html`));
        if (actionPopup) await client.send('Target.closeTarget', { targetId: actionPopup.targetId }).catch(() => {});
      } finally {
        await client.detach().catch(() => {});
      }
    };

    // 1. Open the audio fixture and verify it is really playing.
    const fixture = await browser.newPage();
    fixture.on('pageerror', (err) => pageErrors.push(`fixture: ${err.message}`));
    await fixture.goto(`http://127.0.0.1:${port}/fixture.html`, { waitUntil: 'load' });
    await fixture.bringToFront();
    await fixture.evaluate(() => window.fixture.start(0));
    await sleep(700);
    const t1 = await fixture.evaluate(() => window.fixture.time);
    await sleep(300);
    const t2 = await fixture.evaluate(() => window.fixture.time);
    assert(t2 > t1 + 0.15, `fixture audio is not advancing (${t1} → ${t2})`);
    log(`fixture audio playing at ${t2.toFixed(2)} s`);

    // 2. Reset stored settings and profiles so the run starts from documented defaults.
    await sw.evaluate(async (defaults) => chrome.storage.local.set({ settings: defaults, siteProfiles: {}, pathProfiles: {}, customPresets: [] }), DEFAULTS);

    const tabId = await sw.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      return tab?.id;
    });
    assert(Number.isInteger(tabId), 'could not resolve fixture tab id');
    log('fixture tab:', tabId);

    // 3. Capture the popup's initial (OFF) state before filtering starts.
    const popup = await browser.newPage();
    popup.on('pageerror', (err) => pageErrors.push(`popup: ${err.message}`));
    popup.on('console', (msg) => { if (msg.type() === 'error') pageErrors.push(`popup console: ${msg.text()}`); });
    await popup.setViewport({ width: 372, height: 640, deviceScaleFactor: 2 });
    const popupUrl = `chrome-extension://${extId}/popup.html?tabId=${tabId}`;
    await popup.goto(popupUrl, { waitUntil: 'load' });
    await popup.waitForFunction(() => document.getElementById('statusText')?.textContent === 'OFF', { timeout: 5000 });
    await popup.waitForFunction(() => !document.getElementById('startBtn').disabled, { timeout: 5000 });
    const offMetrics = await popup.evaluate(() => ({
      height: document.querySelector('.app').getBoundingClientRect().height,
      preset: document.querySelector('.preset[aria-checked="true"]')?.dataset.preset,
      start: document.getElementById('startLabel').textContent,
      cleanup: document.getElementById('cleanup').checked,
      clickGuard: document.getElementById('clickGuard').checked,
    }));
    log('popup off state:', JSON.stringify(offMetrics));
    assert(offMetrics.preset === 'speech', `default preset should be speech, got ${offMetrics.preset}`);
    assert(offMetrics.cleanup === true, 'Extra cleanup (GTCRN second pass) should be on by default');
    assert(offMetrics.clickGuard === true, 'Click guard should be on by default');
    assert(offMetrics.height <= 600, `off-state popup is ${offMetrics.height}px tall; Chrome popups cap at 600px`);
    await popup.screenshot({ path: path.join(ARTIFACTS, 'popup-off.png'), clip: { x: 0, y: 0, width: 372, height: Math.ceil(offMetrics.height) } });

    // Invoke the extension for the fixture tab — this is the real activeTab grant.
    // Headed mode sends the actual Alt+Shift+S shortcut (which also starts capture);
    // headless mode uses Extensions.triggerAction, then the popup page's Start button.
    await fixture.bringToFront();
    await fixture.evaluate(() => window.fixture.start(0));
    await sleep(500);
    if (HEADLESS) {
      await invokeActionHeadless();
      log('extension action invoked via CDP');
      await popup.bringToFront();
      await popup.click('#startBtn');
      try {
        await popup.waitForFunction(() => document.getElementById('statusText')?.textContent === 'LIVE', { timeout: 25000 });
      } catch (err) {
        const shown = await popup.evaluate(() => ({ error: document.getElementById('error').textContent, hidden: document.getElementById('error').hidden }));
        throw new Error(`popup Start did not reach LIVE (${JSON.stringify(shown)}): ${err.message}`);
      }
      log('popup Start invoked the capture');
      // Keep the audible tab in front while sampling; some headless builds stop
      // rendering a background tab's audio even though capture is active.
      await fixture.bringToFront();
    } else {
      const activeTab = await sw.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id);
      assert(activeTab === tabId, `fixture tab is not active before shortcut (${activeTab} vs ${tabId})`);
      const shortcut = sendToggleShortcut({ browserPid: browser.process().pid, titleIncludes: 'ClearStream fixture' });
      log('shortcut:', shortcut.focused ? 'focused' : 'NOT focused', shortcut.sent ? 'sent' : 'NOT sent');
      assert(shortcut.focused && shortcut.sent, `failed to send the extension shortcut:\n${shortcut.output}`);
    }

    // 4. Wait for the offscreen session to come up.
    let state = null;
    let lastError = '';
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      await sleep(300);
      state = await offscreen('debug-state');
      const session = state?.sessions?.[0];
      if (session) break;
      lastError = state?.error || state?.diagnostics?.slice(-1)?.[0]?.message || lastError;
    }
    assert(state?.sessions?.length === 1, `capture session did not start: ${JSON.stringify(state)} ${lastError}`);
    const badgeOn = await sw.evaluate(async (id) => chrome.action.getBadgeText({ tabId: id }), tabId);
    assert(badgeOn === 'ON', `toolbar badge should read ON while filtering, got "${badgeOn}"`);
    log('session up:', JSON.stringify({
      ctx: state.sessions[0].ctxState,
      rate: state.sessions[0].sampleRate,
      levels: state.sessions[0].levels,
      badge: badgeOn,
    }));

    // Wait for real audio to flow through the engine before recording. Headless
    // Chrome on Windows hands tabCapture a silent track (no output device to tap),
    // so audio-content assertions live in the headed path and in test:engine; the
    // headless E2E still exercises the full capture/UI/lifecycle path.
    let decoded = null;
    if (HEADLESS) {
      log('headless tabCapture track is silent here — skipping live-level/recording assertions (covered by test:engine)');
    } else {
      let levels = null;
      const levelDeadline = Date.now() + 8000;
      while (Date.now() < levelDeadline) {
        await sleep(200);
        state = await offscreen('debug-state');
        levels = state?.sessions?.[0]?.levels;
        if (levels && levels.inDb > -55 && levels.outDb > -55) break;
      }
      assert(levels && levels.inDb > -55, `input meter never showed audio: ${JSON.stringify(levels)}`);
      log('live levels before record:', JSON.stringify(levels));

      // 5. Record ~7 s of the processed output (deterministic test tap in offscreen.js).
      const recStart = await offscreen('debug-record-start', { tabId });
      assert(recStart?.ok, `recorder did not start: ${JSON.stringify(recStart)}`);
      await sleep(7500);
      const rec = await offscreen('debug-record-stop', { tabId });
      assert(rec?.ok && rec.base64, `recorder did not return audio: ${JSON.stringify({ ...rec, base64: rec?.base64 ? '<data>' : undefined })}`);
      const webmPath = path.join(ARTIFACTS, 'recording.webm');
      fs.writeFileSync(webmPath, Buffer.from(rec.base64, 'base64'));
      const rawPath = path.join(ARTIFACTS, 'recording_stereo.f32');
      decoded = decodeWebmToMono(webmPath, rawPath);
      log(`recorded ${rec.bytes} bytes (${(decoded.samples.length / 48000).toFixed(2)} s, ${decoded.channels} ch)`);
    }

    // 6. Inspect and exercise the popup while capture is active.
    await popup.bringToFront();
    await popup.reload({ waitUntil: 'load' });
    await popup.waitForFunction(() => document.getElementById('statusText')?.textContent === 'LIVE', { timeout: 8000 });
    if (!HEADLESS) {
      await popup.waitForFunction(() => !document.getElementById('meters').hidden && document.getElementById('inDb').textContent !== '–', { timeout: 8000 });
    }
    await sleep(600);
    const liveUi = await popup.evaluate(() => ({
      height: document.querySelector('.app').getBoundingClientRect().height,
      status: document.getElementById('statusText').textContent,
      site: document.getElementById('liveSite').textContent,
      title: document.getElementById('liveTitle').textContent,
      timer: document.getElementById('timer').textContent,
      inDb: document.getElementById('inDb').textContent,
      outDb: document.getElementById('outDb').textContent,
      stopDisabled: document.getElementById('stopBtn').disabled,
      preset: document.querySelector('.preset[aria-checked="true"]')?.dataset.preset,
      othersHidden: document.getElementById('others').hidden,
    }));
    log('popup live state:', JSON.stringify(liveUi));
    assert(liveUi.status === 'LIVE', 'popup did not show LIVE');
    assert(liveUi.stopDisabled === false, 'stop button is disabled while live');
    if (!HEADLESS) assert(liveUi.inDb !== '–' && liveUi.outDb !== '–', 'live meters are not updating');
    assert(liveUi.height <= 600, `popup is ${liveUi.height}px tall; Chrome popups cap at 600px`);
    await popup.screenshot({ path: path.join(ARTIFACTS, 'popup-live.png'), clip: { x: 0, y: 0, width: 372, height: Math.ceil(liveUi.height) } });

    // Instant A/B Bypass ("Compare") in main view: switches badge to A/B and bypasses engine.
    await popup.click('#compareBtn');
    await sleep(250);
    let bypassState = await offscreen('debug-state');
    let badgeByp = await sw.evaluate(async (id) => chrome.action.getBadgeText({ tabId: id }), tabId);
    let statusByp = await popup.evaluate(() => document.getElementById('statusText').textContent);
    log('after Compare on:', JSON.stringify({ bypassed: bypassState?.sessions?.[0]?.engine?.bypassed, badge: badgeByp, status: statusByp }));
    assert(bypassState?.sessions?.[0]?.engine?.bypassed === true, 'Compare button did not enable engine bypass');
    assert(badgeByp === 'A/B' && statusByp === 'A/B', `expected A/B badge and status, got ${badgeByp} / ${statusByp}`);
    await popup.click('#compareBtn');
    await sleep(250);
    bypassState = await offscreen('debug-state');
    badgeByp = await sw.evaluate(async (id) => chrome.action.getBadgeText({ tabId: id }), tabId);
    assert(bypassState?.sessions?.[0]?.engine?.bypassed === false && badgeByp === 'ON', 'Compare toggle off did not restore filtering');

    // Preset → Balanced
    await popup.click('.preset[data-preset="balanced"]');
    await sleep(350);
    let stored = await storageSettings();
    let eng = (await offscreen('debug-state'))?.sessions?.[0]?.engine;
    log('after Balanced:', JSON.stringify({ stored, engine: eng && { removal: eng.removal, cleanup: eng.cleanup, clickGuard: eng.clickGuard, dryGain: eng.dryGain, cleanupGain: eng.cleanupGain } }));
    assert(stored?.removal === 85 && stored?.cleanup === false, 'Balanced preset was not persisted');
    assert(eng?.removal === 85 && eng?.cleanup === false, 'Balanced preset did not reach the audio engine');
    assert(stored?.clickGuard === true && eng?.clickGuard === true, 'Balanced preset should leave the click guard untouched (on)');

    // Custom slider → removal 80
    await popup.evaluate(() => {
      const el = document.getElementById('removal');
      el.value = '80';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await sleep(350);
    stored = await storageSettings();
    eng = (await offscreen('debug-state'))?.sessions?.[0]?.engine;
    const customTag = await popup.evaluate(() => !document.getElementById('customTag').hidden);
    log('after removal=80:', JSON.stringify({ storedRemoval: stored?.removal, engineRemoval: eng?.removal, customTag }));
    assert(stored?.removal === 80 && eng?.removal === 80, 'Music removal slider did not update engine');
    assert(customTag === true, 'Custom tag did not appear for a custom setting');

    // Extra cleanup toggle (Balanced leaves it off → click turns it on and reaches the engine).
    await popup.click('#cleanup');
    await sleep(350);
    stored = await storageSettings();
    eng = (await offscreen('debug-state'))?.sessions?.[0]?.engine;
    log('after cleanup on:', JSON.stringify({ storedCleanup: stored?.cleanup, engineCleanup: eng?.cleanup }));
    assert(stored?.cleanup === true, 'Extra cleanup toggle did not persist');
    assert(eng?.cleanup === true, 'Extra cleanup toggle did not reach the audio engine');
    await popup.click('#cleanup');
    await sleep(250);
    stored = await storageSettings();
    assert(stored?.cleanup === false, 'Extra cleanup toggle did not turn off again');

    // Click guard toggle is independent of the presets and cleanup stage.
    await popup.click('#clickGuard');
    await sleep(350);
    stored = await storageSettings();
    eng = (await offscreen('debug-state'))?.sessions?.[0]?.engine;
    log('after click guard off:', JSON.stringify({ storedClickGuard: stored?.clickGuard, engineClickGuard: eng?.clickGuard, engineMakeup: eng?.clickGuardMakeup }));
    assert(stored?.clickGuard === false, 'Click guard toggle did not persist');
    assert(eng?.clickGuard === false, 'Click guard toggle did not reach the audio engine');
    await popup.click('#clickGuard');
    await sleep(350);
    stored = await storageSettings();
    eng = (await offscreen('debug-state'))?.sessions?.[0]?.engine;
    log('after click guard on:', JSON.stringify({ storedClickGuard: stored?.clickGuard, engineClickGuard: eng?.clickGuard }));
    assert(stored?.clickGuard === true, 'Click guard toggle did not turn back on');
    assert(eng?.clickGuard === true, 'Click guard toggle did not reach the engine on re-enable');

    // Extra cleanup was turned off earlier; turn it back on before opening Advanced
    // so the 60% cleanup blend reaches the dry/cleanup paths.
    await popup.click('#cleanup');
    await sleep(250);

    // In-popup Advanced tuning view: must stay inside the popup (no new tab)
    // and every control must persist to storage and reach the running engine.
    const pagesBeforeCount = (await browser.pages()).length;
    await popup.click('#advancedBtn');
    await popup.waitForFunction(() => !document.getElementById('advancedView').hidden && document.getElementById('mainView').hidden, { timeout: 4000 });
    await sleep(200);
    assert((await browser.pages()).length === pagesBeforeCount, 'Advanced button should stay inside the popup, not open a new tab');
    const advInit = await popup.evaluate(() => {
      const metersEl = document.getElementById('advMeters');
      const scroller = document.querySelector('.adv-scroll');
      const topBefore = metersEl.getBoundingClientRect().top;
      scroller.scrollTop = scroller.scrollHeight;
      const topAfter = metersEl.getBoundingClientRect().top;
      const scrolled = scroller.scrollTop > 0;
      scroller.scrollTop = 0;
      return {
        height: document.querySelector('.app').getBoundingClientRect().height,
        advMetersHidden: metersEl.hidden,
        advMetersHeight: metersEl.getBoundingClientRect().height,
        advMetersPinned: topBefore === topAfter && scrolled,
        advInDb: document.getElementById('advInDb').textContent,
        advOutDb: document.getElementById('advOutDb').textContent,
        aiModel: document.querySelector('.ai-model[aria-checked="true"]')?.dataset.aiModel,
        postFilter: document.getElementById('postFilter').value,
        stereoAmbience: document.getElementById('stereoAmbience').checked,
        lowCut: document.getElementById('lowCut').value,
        lowCutOut: document.getElementById('lowCutOut').textContent,
        warmth: document.getElementById('warmth').value,
        clarity: document.getElementById('clarity').value,
        deEsser: document.getElementById('deEsser').value,
        clickBadgeHidden: document.getElementById('clickBadge').hidden,
        gateBadgeHidden: document.getElementById('gateBadge').hidden,
        deEssBadgeHidden: document.getElementById('deEssBadge').hidden,
        cleanupAmount: document.getElementById('cleanupAmount').value,
        cgSensitivity: document.getElementById('cgSensitivity').value,
        cgStrength: document.getElementById('cgStrength').value,
        gateStrength: document.getElementById('gateStrength').value,
        gateThreshold: document.getElementById('gateThreshold').value,
        gateDisabled: document.getElementById('gateThreshold').disabled,
      };
    });
    log('in-popup advanced initial:', JSON.stringify(advInit));
    assert(advInit.height <= 600, `in-popup advanced view is ${advInit.height}px tall; Chrome popups cap at 600px`);
    assert(advInit.advMetersHidden === false && advInit.advMetersHeight > 0, 'advanced view should show live meters while filtering');
    assert(advInit.advMetersPinned === true, 'advanced view meters should stay pinned while scrolling');
    if (!HEADLESS) assert(advInit.advInDb !== '–' && advInit.advOutDb !== '–', 'advanced view meters are not updating');
    await popup.screenshot({ path: path.join(ARTIFACTS, 'popup-adv-live.png'), clip: { x: 0, y: 0, width: 372, height: Math.ceil(advInit.height) } });
    assert(advInit.aiModel === 'studio' && advInit.postFilter === '75', 'advanced view did not render Studio AI defaults');
    assert(advInit.stereoAmbience === true, 'stereo ambience should be enabled by default');
    assert(advInit.lowCut === '80' && advInit.lowCutOut === '80 Hz', 'advanced view did not render default low cut');
    assert(advInit.warmth === '0' && advInit.clarity === '2.5' && advInit.deEsser === '0', 'advanced view did not render voice EQ defaults');
    assert(advInit.clickBadgeHidden === false, 'click guard live badge should show while live and enabled');
    assert(advInit.gateBadgeHidden === true, 'residual gate live badge should stay hidden while gateStrength is 0');
    assert(advInit.deEssBadgeHidden === true, 'de-esser live badge should stay hidden while deEsser is 0');
    assert(advInit.gateStrength === '0' && advInit.gateDisabled === true, 'gate threshold should be disabled while gate strength is 0');

    const setAdvRange = async (id, value) => {
      await popup.evaluate(({ id, value }) => {
        const el = document.getElementById(id);
        el.value = String(value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }, { id, value });
      await sleep(180);
    };
    await setAdvRange('postFilter', 50);
    await setAdvRange('deReverb', 55);
    await popup.click('#stereoAmbience');
    await sleep(180);
    await setAdvRange('lowCut', 160);
    await setAdvRange('warmth', 2.5);
    await setAdvRange('clarity', 4.5);
    await setAdvRange('deEsser', 65);
    await popup.click('#autoLevel');
    await sleep(180);
    await setAdvRange('cleanupAmount', 60);
    await setAdvRange('cgSensitivity', 3);
    await setAdvRange('cgStrength', 130);
    await setAdvRange('gateThreshold', -50);
    await setAdvRange('gateStrength', 40);
    await sleep(300);

    const badgesAfter = await popup.evaluate(() => ({
      clickBadgeHidden: document.getElementById('clickBadge').hidden,
      gateBadgeHidden: document.getElementById('gateBadge').hidden,
      deEssBadgeHidden: document.getElementById('deEssBadge').hidden,
      agcBadgeHidden: document.getElementById('agcBadge').hidden,
    }));
    assert(
      badgesAfter.clickBadgeHidden === false
      && badgesAfter.gateBadgeHidden === false
      && badgesAfter.deEssBadgeHidden === false
      && badgesAfter.agcBadgeHidden === false,
      `expected all four live trigger badges visible: ${JSON.stringify(badgesAfter)}`,
    );

    // Custom presets: save "Podcast", verify chip renders, change warmth, click chip to restore, then delete chip.
    await popup.type('#presetName', 'Podcast');
    await popup.click('#savePresetBtn');
    await popup.waitForFunction(() => document.querySelectorAll('.preset-chip').length === 1, { timeout: 3000 });
    await setAdvRange('warmth', -2);
    await popup.click('.preset-chip-apply');
    await sleep(250);
    stored = await storageSettings();
    assert(stored?.warmthDb === 2.5, `custom preset did not restore warmthDb=2.5 (got ${stored?.warmthDb})`);
    await popup.click('.preset-chip-del');
    await popup.waitForFunction(() => document.querySelectorAll('.preset-chip').length === 0, { timeout: 3000 });

    // 3-tier profile scopes: Site (127.0.0.1) vs Channel/Path (127.0.0.1/fixture.html) + live SPA auto-switching.
    await popup.click('.scope-tab[data-scope="site"]');
    await sleep(250);
    await setAdvRange('warmth', 4);
    await sleep(250);
    const siteStored = await sw.evaluate(async () => (await chrome.storage.local.get('siteProfiles')).siteProfiles);
    assert(siteStored?.['127.0.0.1']?.warmthDb === 4, `site profile did not persist warmthDb=4: ${JSON.stringify(siteStored)}`);

    // Switch to Channel/Path scope (127.0.0.1/fixture.html), save warmth=-2 specifically for this path.
    await popup.click('.scope-tab[data-scope="path"]');
    await sleep(250);
    await setAdvRange('warmth', -2);
    await sleep(250);
    const pathStored = await sw.evaluate(async () => (await chrome.storage.local.get('pathProfiles')).pathProfiles);
    assert(pathStored?.['127.0.0.1/fixture.html']?.warmthDb === -2, `path profile did not persist warmthDb=-2: ${JSON.stringify(pathStored)}`);

    // Seed a second streamer/path profile (127.0.0.1/streamer-b) and trigger an SPA route change on the live tab.
    await sw.evaluate(async (defaults) => {
      const { pathProfiles = {} } = await chrome.storage.local.get('pathProfiles');
      pathProfiles['127.0.0.1/streamer-b'] = { ...defaults, warmthDb: 5, clarityDb: 6 };
      await chrome.storage.local.set({ pathProfiles });
    }, DEFAULTS);
    await fixture.evaluate(() => history.pushState({}, '', '/streamer-b'));
    const spaDeadline = Date.now() + 4000;
    let spaEng = null;
    while (Date.now() < spaDeadline) {
      await sleep(150);
      spaEng = (await offscreen('debug-state'))?.sessions?.[0]?.engine;
      if (spaEng?.warmthDb === 5 && spaEng?.clarityDb === 6) break;
    }
    log('after SPA route switch -> /streamer-b:', JSON.stringify({ warmthDb: spaEng?.warmthDb, clarityDb: spaEng?.clarityDb }));
    assert(spaEng?.warmthDb === 5 && spaEng?.clarityDb === 6, `SPA navigation did not auto-switch to streamer-b profile: ${JSON.stringify(spaEng)}`);

    // Navigate back to /fixture.html and clear path + site overrides back to Global.
    await fixture.evaluate(() => history.pushState({}, '', '/fixture.html'));
    await sleep(300);
    await popup.click('.scope-tab[data-scope="global"]');
    await sleep(250);
    stored = await storageSettings();
    assert(stored?.warmthDb === 2.5, `returning to Global scope did not restore global warmthDb=2.5 (got ${stored?.warmthDb})`);

    stored = await storageSettings();
    eng = (await offscreen('debug-state'))?.sessions?.[0]?.engine;
    log('after advanced tuning:', JSON.stringify({
      stored: {
        aiModel: stored?.aiModel, postFilter: stored?.postFilter, deReverb: stored?.deReverb,
        stereoAmbience: stored?.stereoAmbience, autoLevel: stored?.autoLevel,
        lowCutHz: stored?.lowCutHz, warmthDb: stored?.warmthDb, clarityDb: stored?.clarityDb, deEsser: stored?.deEsser,
        cleanupAmount: stored?.cleanupAmount, clickGuardSensitivity: stored?.clickGuardSensitivity,
        clickGuardStrength: stored?.clickGuardStrength, gateStrength: stored?.gateStrength, gateThresholdDb: stored?.gateThresholdDb,
      },
      engine: eng && {
        aiModel: eng.aiModel, activeAiModel: eng.activeAiModel, postFilter: eng.postFilter, deReverb: eng.deReverb,
        stereoAmbience: eng.stereoAmbience, autoLevel: eng.autoLevel,
        lowCutHz: eng.lowCutHz, highpassHz: +eng.highpassHz?.toFixed(1), warmthDb: eng.warmthDb, warmthGain: +eng.warmthGain?.toFixed(1),
        clarityDb: eng.clarityDb, deEsser: eng.deEsser,
        cleanupAmount: eng.cleanupAmount, dryGain: +eng.dryGain?.toFixed(2), cleanupGain: +eng.cleanupGain?.toFixed(2),
        clickGuardSensitivity: eng.clickGuardSensitivity, clickGuardStrength: eng.clickGuardStrength, clickGuardDepthDb: eng.clickGuardDepthDb,
        gateStrength: eng.gateStrength, gateThresholdDb: eng.gateThresholdDb,
      },
    }));
    assert(stored?.aiModel === 'studio' && stored?.postFilter === 50 && stored?.deReverb === 55 && stored?.stereoAmbience === false && stored?.autoLevel === true, 'Studio AI / deReverb / stereoAmbience / autoLevel did not persist');
    assert(eng?.aiModel === 'studio' && eng?.activeAiModel === 'studio' && eng?.postFilter === 50 && eng?.deReverb === 55 && eng?.stereoAmbience === false && eng?.autoLevel === true, 'Studio AI / deReverb / stereoAmbience / autoLevel did not reach the engine');
    assert(stored?.lowCutHz === 160 && stored?.warmthDb === 2.5 && stored?.clarityDb === 4.5 && stored?.deEsser === 65, 'voice EQ settings did not persist');
    assert(stored?.cleanup === true && stored?.cleanupAmount === 60 && stored?.clickGuardSensitivity === 3 && stored?.clickGuardStrength === 130, 'cleanup / click guard values did not persist');
    assert(stored?.gateStrength === 40 && stored?.gateThresholdDb === -50, 'gate values did not persist');
    assert(eng?.lowCutHz === 160 && Math.abs(eng.highpassHz - 160) < 2, 'low cut did not reach the engine high-pass');
    assert(eng?.warmthDb === 2.5 && Math.abs(eng.warmthGain - 2.5) < 0.2, 'warmth did not reach the warmth EQ');
    assert(eng?.clarityDb === 4.5 && Math.abs(eng.presenceGain - 4.5) < 0.2, 'clarity did not reach the presence EQ');
    assert(eng?.deEsser === 65, 'de-esser did not reach the engine');

    // Low-latency buffer mode hot-swap (48 ms -> 24 ms).
    await popup.click('#lowLatency');
    const llDeadline = Date.now() + 8000;
    while (Date.now() < llDeadline) {
      await sleep(200);
      eng = (await offscreen('debug-state'))?.sessions?.[0]?.engine;
      if (eng?.activeLowLatency === true) break;
    }
    assert(eng?.lowLatency === true && eng?.activeLowLatency === true, `low-latency hot-swap failed: ${JSON.stringify(eng)}`);
    assert(eng?.cleanupAmount === 60 && Math.abs(eng.cleanupGain - 0.6) < 0.03 && Math.abs(eng.dryGain - 0.4) < 0.03, 'cleanup blend did not reach the dry/cleanup paths');
    assert(eng?.clickGuardSensitivity === 3 && eng?.clickGuardStrength === 130 && Math.abs(eng.clickGuardDepthDb - 33.8) < 0.2, 'click guard sensitivity/strength did not reach the engine');
    assert(eng?.gateStrength === 40 && eng?.gateThresholdDb === -50, 'gate settings did not reach the engine');

    // Live hot-swap Studio AI -> Lite AI inside the popup while filtering is running.
    await popup.click('.ai-model[data-ai-model="lite"]');
    const swapDeadline = Date.now() + 8000;
    while (Date.now() < swapDeadline) {
      await sleep(200);
      eng = (await offscreen('debug-state'))?.sessions?.[0]?.engine;
      if (eng?.activeAiModel === 'lite') break;
    }
    assert(eng?.aiModel === 'lite' && eng?.activeAiModel === 'lite', `live hot-swap to Lite AI failed: ${JSON.stringify(eng)}`);

    // Return to main popup view via Back button.
    await popup.click('#backBtn');
    await popup.waitForFunction(() => document.getElementById('advancedView').hidden && !document.getElementById('mainView').hidden, { timeout: 4000 });
    await sleep(150);

    await popup.click('#resetBtn');
    const resetDeadline = Date.now() + 8000;
    while (Date.now() < resetDeadline) {
      await sleep(200);
      eng = (await offscreen('debug-state'))?.sessions?.[0]?.engine;
      if (eng?.activeAiModel === 'studio' && eng?.activeLowLatency === false) break;
    }
    stored = await storageSettings();
    eng = (await offscreen('debug-state'))?.sessions?.[0]?.engine;
    log('after Reset:', JSON.stringify({ stored, engine: eng && {
      aiModel: eng.aiModel, activeAiModel: eng.activeAiModel, postFilter: eng.postFilter,
      removal: eng.removal, cleanup: eng.cleanup, clickGuard: eng.clickGuard, lowCutHz: eng.lowCutHz,
      clarityDb: eng.clarityDb, cleanupAmount: eng.cleanupAmount, clickGuardSensitivity: eng.clickGuardSensitivity,
      clickGuardStrength: eng.clickGuardStrength, gateStrength: eng.gateStrength, gateThresholdDb: eng.gateThresholdDb,
    } }));
    assert(sameSettings(stored, DEFAULTS), 'Reset did not restore defaults');
    assert(eng?.aiModel === 'studio' && eng?.activeAiModel === 'studio' && eng?.postFilter === 75, 'Reset did not restore Studio AI');
    assert(eng?.removal === 100 && eng?.cleanup === true && eng?.clickGuard === true, 'Reset did not reach the audio engine');
    assert(eng?.lowCutHz === 80 && Math.abs(eng.highpassHz - 80) < 2, 'Reset did not restore the low cut');
    assert(eng?.deReverb === 0 && eng?.lowLatency === false && eng?.autoLevel === false, 'Reset did not restore v2.4 defaults');
    assert(eng?.stereoAmbience === true, 'Reset did not restore stereo ambience');
    assert(eng?.warmthDb === 0 && Math.abs(eng.warmthGain) < 0.2, 'Reset did not restore warmth');
    assert(eng?.clarityDb === 2.5 && Math.abs(eng.presenceGain - 2.5) < 0.2, 'Reset did not restore clarity');
    assert(eng?.deEsser === 0, 'Reset did not turn de-esser back off');
    assert(Math.abs(eng.cleanupGain - 1) < 0.03 && Math.abs(eng.dryGain) < 0.03, 'Reset did not restore the full cleanup blend');
    assert(eng?.clickGuardSensitivity === 3.5 && eng?.clickGuardStrength === 100 && Math.abs(eng.clickGuardDepthDb - 26) < 0.2, 'Reset did not restore click guard defaults');
    assert(eng?.gateStrength === 0 && eng?.gateThresholdDb === -55, 'Reset did not turn the residual gate back off');

    // 7. Stop from the popup and confirm cleanup.
    const finalState = await offscreen('debug-state');
    assert(finalState?.diagnostics?.length === 0, `offscreen reported errors: ${JSON.stringify(finalState?.diagnostics)}`);
    await popup.click('#stopBtn');
    await popup.waitForFunction(() => document.getElementById('statusText')?.textContent === 'OFF', { timeout: 6000 });
    await sleep(500);
    const contexts = await sw.evaluate(async () => (await chrome.runtime.getContexts({})).map((c) => c.contextType));
    log('after Stop: contexts =', JSON.stringify(contexts));
    assert(!contexts.includes('OFFSCREEN_DOCUMENT'), 'offscreen document was not closed after stopping');
    const badgeOff = await sw.evaluate(async (id) => chrome.action.getBadgeText({ tabId: id }), tabId);
    assert(badgeOff === '', `toolbar badge should clear after stopping, got "${badgeOff}"`);
    stored = await storageSettings();
    assert(sameSettings(stored, DEFAULTS), 'settings should still be at defaults after stop');
    const offHeight = await popup.evaluate(() => document.querySelector('.app').getBoundingClientRect().height);
    assert(offHeight <= 600, `off-state popup is ${offHeight}px tall`);
    await popup.screenshot({ path: path.join(ARTIFACTS, 'popup-off.png'), clip: { x: 0, y: 0, width: 372, height: Math.ceil(offHeight) } });

    // 7b. Start from the popup's own button (the primary UX), using the activeTab
    // grant that the real shortcut invocation above attached to the fixture tab.
    await popup.click('#startBtn');
    try {
      await popup.waitForFunction(() => document.getElementById('statusText')?.textContent === 'LIVE', { timeout: 20000 });
    } catch (err) {
      const shown = await popup.evaluate(() => ({ error: document.getElementById('error').textContent, hidden: document.getElementById('error').hidden }));
      throw new Error(`popup Start did not reach LIVE (${JSON.stringify(shown)}): ${err.message}`);
    }
    if (!HEADLESS) await popup.waitForFunction(() => document.getElementById('inDb').textContent !== '–', { timeout: 6000 });
    const secondRun = await offscreen('debug-state');
    assert(secondRun?.sessions?.[0]?.ctxState === 'running', 'popup Start did not leave a running session');
    log('popup Start works:', JSON.stringify({ ctx: secondRun.sessions[0].ctxState, levels: secondRun.sessions[0].levels }));
    await popup.click('#stopBtn');
    await popup.waitForFunction(() => document.getElementById('statusText')?.textContent === 'OFF', { timeout: 6000 });
    await sleep(450);
    const contexts2 = await sw.evaluate(async () => (await chrome.runtime.getContexts({})).map((c) => c.contextType));
    assert(!contexts2.includes('OFFSCREEN_DOCUMENT'), 'offscreen document stayed alive after the popup-started run stopped');
    log('popup Stop works: contexts =', JSON.stringify(contexts2));

    // 8. Measure what the recording actually contains (headed runs only).
    if (!HEADLESS) {
      const alignment = alignRecordingToSpeech(decoded.samples, speech, 48000);
      const metrics = evaluateIsolation({
        rec: decoded.samples,
        speech,
        mixMono: mix,
        meta,
        align: alignment,
      });
      fs.writeFileSync(path.join(ARTIFACTS, 'metrics.json'), JSON.stringify(metrics, null, 2) + '\n');
      log('alignment:', JSON.stringify({
        d: alignment.d,
        envelopeScore: +alignment.envelopeScore.toFixed(3),
        fineScore: +alignment.fineScore.toFixed(3),
      }));
      log('isolation metrics:', JSON.stringify({
        envelopeCorrelation: +metrics.envelopeCorrelation.toFixed(3),
        activeFrames: metrics.activeFrames,
        silentFrames: metrics.silentFrames,
        cleanActiveDb: +metrics.activeCleanDb.toFixed(1),
        mixActiveDb: +metrics.activeMixDb.toFixed(1),
        outActiveDb: +metrics.activeOutDb.toFixed(1),
        speechBoostVsCleanDb: +metrics.speechBoostVsCleanDb.toFixed(1),
        silentMixDb: +metrics.silentMixDb.toFixed(1),
        silentOutDb: +metrics.silentOutDb.toFixed(1),
        musicSuppressionDb: +metrics.musicSuppressionDb.toFixed(1),
        outputPeak: +metrics.outputPeak.toFixed(3),
        waveformCorr: +metrics.waveform.filtered.corr.toFixed(3),
      }));

      assert(metrics.activeFrames >= 50, `too few speech-active frames (${metrics.activeFrames})`);
      assert(metrics.silentFrames >= 10, `too few music-only frames (${metrics.silentFrames})`);
      assert(metrics.envelopeCorrelation >= 0.9, `speech timing does not track the clean stem (r=${metrics.envelopeCorrelation.toFixed(3)})`);
      assert(metrics.musicSuppressionDb >= 15, `music in speech gaps is only suppressed by ${metrics.musicSuppressionDb.toFixed(1)} dB`);
      assert(Math.abs(metrics.speechBoostVsCleanDb) <= 6, `speech level moved by ${metrics.speechBoostVsCleanDb.toFixed(1)} dB`);
      assert(metrics.outputPeak <= 0.999, `recorded output peaks at ${metrics.outputPeak.toFixed(3)} (clipping risk)`);
      assert(metrics.outputPeak > 0.05, `recorded output is effectively silent (peak ${metrics.outputPeak.toFixed(3)})`);
    } else {
      log('audio-content metrics skipped in headless mode (tabCapture track is silent here) — test:engine covers the audio graph');
    }
    assert(pageErrors.length === 0, `page errors: ${pageErrors.join(' | ')}`);

    log(HEADLESS
      ? 'PASS — headless: action invocation, tabCapture session, badge, popup controls and teardown verified; audio content covered by test:engine.'
      : 'PASS — headed: real tab capture, audio filtering, badge, popup controls and teardown verified.');
    log(`artifacts: ${ARTIFACTS}`);
  } catch (err) {
    console.error('[e2e] FAIL:', err.stack || err.message);
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
    await sleep(400);
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

await main();

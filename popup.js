import {
  DEFAULTS,
  applyPreset,
  normalizeSettings,
  presetFor,
  removalLabel,
} from './settings.js';

const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage({ target: 'sw', ...msg });

const UNCAPTURABLE = /^(chrome|chrome-extension|edge|about|devtools|view-source):|^https:\/\/chromewebstore\.google\.com|^https:\/\/chrome\.google\.com\/webstore/i;
const UNCAPTURABLE_MSG = "Chrome doesn't allow filtering this page. Open a stream or video tab and try again.";

const els = {
  status: $('status'),
  statusText: $('statusText'),
  error: $('error'),
  hero: document.querySelector('.hero'),
  heroOff: $('heroOff'),
  heroOn: $('heroOn'),
  startBtn: $('startBtn'),
  startLabel: $('startLabel'),
  stopBtn: $('stopBtn'),
  liveSite: $('liveSite'),
  liveTitle: $('liveTitle'),
  timer: $('timer'),
  meters: $('meters'),
  inBar: $('inBar'),
  outBar: $('outBar'),
  inDb: $('inDb'),
  outDb: $('outDb'),
  presets: [...document.querySelectorAll('.preset')],
  customTag: $('customTag'),
  resetBtn: $('resetBtn'),
  advancedBtn: $('advancedBtn'),
  removal: $('removal'),
  removalOut: $('removalOut'),
  boost: $('boost'),
  boostOut: $('boostOut'),
  cleanup: $('cleanup'),
  clickGuard: $('clickGuard'),
  others: $('others'),
  othersText: $('othersText'),
  stopAllBtn: $('stopAllBtn'),
};

let tab = null;
let uncapturable = false;
let settings = normalizeSettings(DEFAULTS);
let sessions = [];
let active = false;
let startedAt = 0;
let starting = false;
let stopping = false;
let initialized = false;
let pollTimer = null;
let saveTimer = null;
let pendingPartial = {};

function showError(message = '') {
  els.error.textContent = message;
  els.error.hidden = !message;
}

function friendly(message = '') {
  if (/active stream|already being captured|in use by another|capture.*already/i.test(message)) {
    return 'This tab is already being captured by another app or extension.';
  }
  if (/chrome:\/\/|cannot be captured|not allowed|cannot capture|not supported|unsupported/i.test(message)) {
    return UNCAPTURABLE_MSG;
  }
  if (/not invoked|activeTab|permission/i.test(message)) {
    return 'Click the ClearStream toolbar icon on the stream tab itself, then press Start filtering.';
  }
  if (/no audio|audio stream|did not provide/i.test(message)) {
    return 'No audio is playing in this tab yet. Start the stream, then try again.';
  }
  if (/timed out|failed to load|speech model|did not become ready|worker crashed/i.test(message)) {
    return "The speech model couldn't start. Try again in a moment.";
  }
  return message || 'Something went wrong.';
}

// ── Rendering ────────────────────────────────────────────────────────────────

function renderSettings() {
  const matching = presetFor(settings);
  for (const btn of els.presets) {
    btn.setAttribute('aria-checked', String(btn.dataset.preset === matching));
  }
  els.customTag.hidden = matching !== 'custom';

  els.removal.value = String(settings.removal);
  els.removal.style.setProperty('--fill', `${((settings.removal - 40) / 60) * 100}%`);
  els.removalOut.textContent = `${removalLabel(settings.removal)} · ${settings.removal}%`;

  els.boost.value = String(settings.boost);
  els.boost.style.setProperty('--fill', `${(settings.boost / 200) * 100}%`);
  els.boostOut.textContent = `${settings.boost}%`;

  els.cleanup.checked = settings.cleanup;
  els.clickGuard.checked = settings.clickGuard;
}

function renderActivity() {
  els.hero.classList.toggle('is-live', active);
  els.heroOff.hidden = active;
  els.heroOn.hidden = !active;
  els.meters.hidden = !active;
  els.status.classList.toggle('live', active);
  els.statusText.textContent = active ? 'LIVE' : 'OFF';

  if (starting) {
    els.startBtn.disabled = true;
    els.startBtn.classList.add('loading');
    els.startLabel.textContent = 'Starting…';
  } else {
    els.startBtn.disabled = active || uncapturable;
    els.startBtn.classList.remove('loading');
    els.startLabel.textContent = 'Start filtering';
  }

  if (active) {
    let site = 'This tab';
    try {
      if (tab?.url) site = new URL(tab.url).hostname.replace(/^www\./, '') || 'This tab';
    } catch {}
    els.liveSite.textContent = site;
    els.liveSite.title = tab?.url || site;
    const title = (tab?.title || '').trim() || 'Speech isolation is on';
    els.liveTitle.textContent = title;
    els.liveTitle.title = title;
    els.stopBtn.disabled = false;
  }
}

function renderOthers() {
  const others = sessions.filter((s) => s.tabId !== tab?.id);
  els.others.hidden = others.length === 0;
  if (others.length) {
    els.othersText.textContent = `${active ? 'Also filtering' : 'Filtering'} ${others.length} other tab${others.length === 1 ? '' : 's'}`;
  }
}

function updateTimer() {
  if (!active || !startedAt) {
    els.timer.textContent = '00:00';
    return;
  }
  const total = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  els.timer.textContent = h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

const meterPct = (db) => Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
const meterText = (db) => (db < -59 ? '–' : `${Math.round(db)} dB`);

function updateMeters(levels) {
  if (!levels) return;
  els.inBar.style.width = `${meterPct(levels.inDb)}%`;
  els.outBar.style.width = `${meterPct(levels.outDb)}%`;
  els.inDb.textContent = meterText(levels.inDb);
  els.outDb.textContent = meterText(levels.outDb);
}

function renderAll() {
  renderSettings();
  renderActivity();
  renderOthers();
  updateTimer();
}

// ── State polling ────────────────────────────────────────────────────────────

async function fetchState() {
  const res = await send({ type: 'poll' });
  if (res?.error) throw new Error(res.error);

  sessions = Array.isArray(res.sessions) ? res.sessions : [];
  if (!initialized && res.settings) {
    settings = normalizeSettings(res.settings);
    initialized = true;
  }

  const mine = sessions.find((s) => s.tabId === tab.id);
  const wasActive = active;
  active = !!mine;
  if (mine) {
    startedAt = mine.startedAt || Date.now();
    updateMeters(mine.levels);
  }
  if (wasActive && !active && !stopping) {
    showError('Filtering stopped — the tab released its audio.');
  }
  renderAll();
}

async function pollLoop() {
  clearTimeout(pollTimer);
  try {
    await fetchState();
  } catch {
    // The service worker can be briefly busy while it starts the offscreen document.
  }
  updateTimer();
  pollTimer = setTimeout(pollLoop, active ? 160 : 450);
}

// ── Settings ─────────────────────────────────────────────────────────────────

async function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  const partial = pendingPartial;
  pendingPartial = {};
  if (!Object.keys(partial).length) return;
  try {
    const res = await send({ type: 'settings', settings: partial });
    if (res?.error) throw new Error(res.error);
  } catch (err) {
    showError(`Couldn't save settings: ${err.message}`);
  }
}

function queueSettings(partial, immediate = false) {
  settings = normalizeSettings({ ...settings, ...partial });
  renderSettings();
  Object.assign(pendingPartial, partial);
  clearTimeout(saveTimer);
  if (immediate) {
    saveNow();
  } else {
    saveTimer = setTimeout(saveNow, 60);
  }
}

// ── Actions ──────────────────────────────────────────────────────────────────

async function startFiltering() {
  if (!tab || starting) return;
  showError('');
  if (uncapturable) {
    showError(UNCAPTURABLE_MSG);
    return;
  }
  starting = true;
  renderActivity();
  try {
    // Mints the one-use capture ID while the click's user gesture is still active.
    let streamId;
    try {
      streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    } catch {
      streamId = undefined; // service worker retries if this context can't mint one
    }
    const res = await send({ type: 'start', tabId: tab.id, streamId });
    if (res?.error) throw new Error(res.error);
    stopping = false;
    await fetchState();
    if (!active) {
      await new Promise((resolve) => setTimeout(resolve, 120));
      await fetchState();
    }
  } catch (err) {
    showError(friendly(err.message));
  } finally {
    starting = false;
    renderActivity();
  }
}

async function stopFiltering() {
  if (!tab) return;
  stopping = true;
  showError('');
  els.stopBtn.disabled = true;
  try {
    const res = await send({ type: 'stop', tabId: tab.id });
    if (res?.error) throw new Error(res.error);
    await fetchState();
  } catch (err) {
    showError(friendly(err.message));
  } finally {
    stopping = false;
    renderActivity();
  }
}

async function stopAll() {
  stopping = true;
  showError('');
  try {
    const res = await send({ type: 'stop-all' });
    if (res?.error) throw new Error(res.error);
    await fetchState();
  } catch (err) {
    showError(friendly(err.message));
  } finally {
    stopping = false;
    renderActivity();
  }
}

// ── Wiring ───────────────────────────────────────────────────────────────────

function bindEvents() {
  els.startBtn.addEventListener('click', startFiltering);
  els.stopBtn.addEventListener('click', stopFiltering);
  els.stopAllBtn.addEventListener('click', stopAll);

  for (const btn of els.presets) {
    btn.addEventListener('click', () => {
      queueSettings(applyPreset(btn.dataset.preset), true);
    });
  }

  // Left/right arrows move through the mode chips like a radio group.
  document.querySelector('.presets').addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const index = els.presets.indexOf(document.activeElement);
    if (index < 0) return;
    event.preventDefault();
    const delta = event.key === 'ArrowRight' ? 1 : -1;
    const next = els.presets[(index + delta + els.presets.length) % els.presets.length];
    next.focus();
    queueSettings(applyPreset(next.dataset.preset), true);
  });

  els.resetBtn.addEventListener('click', () => {
    showError('');
    queueSettings({ ...DEFAULTS }, true);
  });

  els.advancedBtn.addEventListener('click', async () => {
    try {
      await chrome.runtime.openOptionsPage();
    } catch {
      chrome.tabs.create({ url: chrome.runtime.getURL('options.html') });
    }
  });

  els.removal.addEventListener('input', () => {
    queueSettings({ removal: Number(els.removal.value) });
  });
  els.removal.addEventListener('change', saveNow);

  els.boost.addEventListener('input', () => {
    queueSettings({ boost: Number(els.boost.value) });
  });
  els.boost.addEventListener('change', saveNow);

  els.cleanup.addEventListener('change', () => {
    queueSettings({ cleanup: els.cleanup.checked }, true);
  });

  els.clickGuard.addEventListener('change', () => {
    queueSettings({ clickGuard: els.clickGuard.checked }, true);
  });

  window.addEventListener('pagehide', () => {
    if (Object.keys(pendingPartial).length) {
      send({ type: 'settings', settings: pendingPartial }).catch(() => {});
    }
  });
}

async function resolveTab() {
  const forced = Number(new URLSearchParams(location.search).get('tabId'));
  if (Number.isInteger(forced) && forced > 0) {
    try { return await chrome.tabs.get(forced); } catch { /* fall through */ }
  }
  const [queried] = await chrome.tabs.query({ active: true, currentWindow: true });
  return queried || null;
}

async function main() {
  tab = await resolveTab();
  if (!tab?.id) {
    showError('No active tab found. Open a stream tab and click ClearStream again.');
    return;
  }
  uncapturable = !!(tab.url && UNCAPTURABLE.test(tab.url));
  bindEvents();

  try {
    await fetchState();
  } catch (err) {
    initialized = true;
    renderAll();
    showError(friendly(err.message));
  }

  if (!active && uncapturable) {
    showError(UNCAPTURABLE_MSG);
  }

  renderAll();
  pollTimer = setTimeout(pollLoop, 250);
}

main().catch((err) => {
  showError(friendly(err?.message || String(err)));
});

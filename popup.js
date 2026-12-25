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

const clamp01 = (x) => Math.max(0, Math.min(1, x));
const fill = (el, v) => el.style.setProperty('--fill', `${clamp01(v) * 100}%`);
const duckDb = (strength) => Math.min(36, (26 * strength) / 100);
const gateDb = (strength) => (24 * strength) / 100;
const signedDb = (v) => `−${Math.abs(v)} dB`;

const els = {
  status: $('status'),
  statusText: $('statusText'),
  error: $('error'),
  mainView: $('mainView'),
  advancedView: $('advancedView'),
  backBtn: $('backBtn'),
  advResetBtn: $('advResetBtn'),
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
  presets: [...document.querySelectorAll('.preset[data-preset]')],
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
  // In-popup Advanced tuning controls
  aiModels: [...document.querySelectorAll('.ai-model')],
  aiModelOut: $('aiModelOut'),
  postFilter: $('postFilter'),
  postFilterOut: $('postFilterOut'),
  postFilterNotice: $('postFilterNotice'),
  lowCut: $('lowCut'),
  lowCutOut: $('lowCutOut'),
  clarity: $('clarity'),
  clarityOut: $('clarityOut'),
  cleanupAmount: $('cleanupAmount'),
  cleanupAmountOut: $('cleanupAmountOut'),
  cleanupNotice: $('cleanupNotice'),
  cgSensitivity: $('cgSensitivity'),
  cgSensitivityOut: $('cgSensitivityOut'),
  cgStrength: $('cgStrength'),
  cgStrengthOut: $('cgStrengthOut'),
  clickNotice: $('clickNotice'),
  gateStrength: $('gateStrength'),
  gateStrengthOut: $('gateStrengthOut'),
  gateThreshold: $('gateThreshold'),
  gateThresholdOut: $('gateThresholdOut'),
  gateSummary: $('gateSummary'),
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
let showingAdvanced = false;
let pollTimer = null;
let saveTimer = null;
let pendingPartial = {};

function showError(message = '') {
  els.error.textContent = message;
  els.error.hidden = !message;
}

function setView(advanced) {
  showingAdvanced = !!advanced;
  els.mainView.hidden = showingAdvanced;
  els.advancedView.hidden = !showingAdvanced;
  if (showingAdvanced) {
    const scroller = els.advancedView.querySelector('.adv-scroll');
    if (scroller) scroller.scrollTop = 0;
  }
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
  const s = settings;
  const matching = presetFor(s);
  for (const btn of els.presets) {
    btn.setAttribute('aria-checked', String(btn.dataset.preset === matching));
  }
  els.customTag.hidden = matching !== 'custom';

  els.removal.value = String(s.removal);
  fill(els.removal, (s.removal - 40) / 60);
  els.removalOut.textContent = `${removalLabel(s.removal)} · ${s.removal}%`;

  els.boost.value = String(s.boost);
  fill(els.boost, s.boost / 200);
  els.boostOut.textContent = `${s.boost}%`;

  els.cleanup.checked = s.cleanup;
  els.clickGuard.checked = s.clickGuard;

  // Advanced controls
  const isStudio = s.aiModel === 'studio';
  for (const btn of els.aiModels) {
    btn.setAttribute('aria-checked', String(btn.dataset.aiModel === s.aiModel));
  }
  els.aiModelOut.textContent = isStudio ? 'Studio AI · 48 kHz' : 'Lite AI · 48 kHz';

  els.postFilter.value = String(s.postFilter);
  fill(els.postFilter, s.postFilter / 100);
  els.postFilterOut.textContent = `${s.postFilter}%`;
  els.postFilter.disabled = !isStudio;
  els.postFilterNotice.textContent = isStudio
    ? 'Perceptual post-filter tightens fan hiss and music beds without dulling speech.'
    : 'Noise floor polish is part of Studio AI. Switch to Studio AI above to enable it.';

  els.lowCut.value = String(s.lowCutHz);
  fill(els.lowCut, (s.lowCutHz - 40) / 200);
  els.lowCutOut.textContent = `${s.lowCutHz} Hz`;

  els.clarity.value = String(s.clarityDb);
  fill(els.clarity, s.clarityDb / 8);
  els.clarityOut.textContent = `${s.clarityDb.toFixed(1)} dB`;

  els.cleanupAmount.value = String(s.cleanupAmount);
  fill(els.cleanupAmount, s.cleanupAmount / 100);
  els.cleanupAmountOut.textContent = `${s.cleanupAmount}%`;
  els.cleanupAmount.disabled = !s.cleanup;
  els.cleanupNotice.textContent = s.cleanup
    ? 'Blends the GTCRN second pass over the primary AI isolator.'
    : 'Extra cleanup is off. Turn it on in the main view to blend GTCRN.';

  els.cgSensitivity.value = String(s.clickGuardSensitivity);
  fill(els.cgSensitivity, (s.clickGuardSensitivity - 2.8) / 2.2);
  els.cgSensitivityOut.textContent = `${s.clickGuardSensitivity.toFixed(1)}×`;
  els.cgSensitivity.disabled = !s.clickGuard;

  els.cgStrength.value = String(s.clickGuardStrength);
  fill(els.cgStrength, s.clickGuardStrength / 150);
  els.cgStrengthOut.textContent = `${s.clickGuardStrength}% · ${duckDb(s.clickGuardStrength).toFixed(0)} dB`;
  els.cgStrength.disabled = !s.clickGuard;
  els.clickNotice.textContent = s.clickGuard
    ? 'Lower threshold catches softer ticks; lower strength keeps sharp consonants.'
    : 'Click guard is off. Turn it on in the main view to tune it.';

  els.gateStrength.value = String(s.gateStrength);
  fill(els.gateStrength, s.gateStrength / 100);
  els.gateStrengthOut.textContent = `${s.gateStrength}%`;

  els.gateThreshold.value = String(s.gateThresholdDb);
  fill(els.gateThreshold, (s.gateThresholdDb + 75) / 45);
  els.gateThresholdOut.textContent = signedDb(s.gateThresholdDb);
  els.gateThreshold.disabled = s.gateStrength === 0;

  if (s.gateStrength === 0) {
    els.gateSummary.textContent = 'Off. Raise Gate strength to push down quiet room tone in pauses.';
  } else {
    els.gateSummary.textContent = `On: below ${signedDb(s.gateThresholdDb).replace(' dB', ' dBFS')} cut by up to ${gateDb(s.gateStrength).toFixed(0)} dB (6 dB soft knee).`;
  }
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
    const res = await send({ type: 'settings', settings: normalizeSettings(settings) });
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
    let streamId;
    try {
      streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    } catch {
      streamId = undefined;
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

function bindRange(el, key) {
  el.addEventListener('input', () => queueSettings({ [key]: Number(el.value) }));
  el.addEventListener('change', saveNow);
}

function bindRadioGroup(buttons, onSelect) {
  for (const btn of buttons) {
    btn.addEventListener('click', () => onSelect(btn));
  }
  const group = buttons[0]?.parentElement;
  if (!group) return;
  group.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const index = buttons.indexOf(document.activeElement);
    if (index < 0) return;
    event.preventDefault();
    const delta = event.key === 'ArrowRight' ? 1 : -1;
    const next = buttons[(index + delta + buttons.length) % buttons.length];
    next.focus();
    onSelect(next);
  });
}

function bindEvents() {
  els.startBtn.addEventListener('click', startFiltering);
  els.stopBtn.addEventListener('click', stopFiltering);
  els.stopAllBtn.addEventListener('click', stopAll);

  bindRadioGroup(els.presets, (btn) => queueSettings(applyPreset(btn.dataset.preset), true));
  bindRadioGroup(els.aiModels, (btn) => queueSettings({ aiModel: btn.dataset.aiModel }, true));

  const resetAll = () => {
    showError('');
    queueSettings({ ...DEFAULTS }, true);
  };
  els.resetBtn.addEventListener('click', resetAll);
  els.advResetBtn.addEventListener('click', resetAll);

  els.advancedBtn.addEventListener('click', () => setView(true));
  els.backBtn.addEventListener('click', () => setView(false));
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && showingAdvanced) {
      event.preventDefault();
      setView(false);
    }
  });

  bindRange(els.removal, 'removal');
  bindRange(els.boost, 'boost');
  bindRange(els.postFilter, 'postFilter');
  bindRange(els.lowCut, 'lowCutHz');
  bindRange(els.clarity, 'clarityDb');
  bindRange(els.cleanupAmount, 'cleanupAmount');
  bindRange(els.cgSensitivity, 'clickGuardSensitivity');
  bindRange(els.cgStrength, 'clickGuardStrength');
  bindRange(els.gateStrength, 'gateStrength');
  bindRange(els.gateThreshold, 'gateThresholdDb');

  els.cleanup.addEventListener('change', () => {
    queueSettings({ cleanup: els.cleanup.checked }, true);
  });
  els.clickGuard.addEventListener('change', () => {
    queueSettings({ clickGuard: els.clickGuard.checked }, true);
  });

  window.addEventListener('pagehide', () => {
    if (Object.keys(pendingPartial).length) {
      send({ type: 'settings', settings: normalizeSettings(settings) }).catch(() => {});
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

  if (new URLSearchParams(location.search).get('view') === 'advanced') {
    setView(true);
  }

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

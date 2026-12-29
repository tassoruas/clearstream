import {
  DEFAULTS,
  applyPreset,
  normalizeSettings,
  parseUrlScopes,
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
const deEssDb = (amount) => (12 * amount) / 100;
const signedDb = (v) => `−${Math.abs(v)} dB`;
const signedEqDb = (v) => (v > 0 ? `+${v.toFixed(1)} dB` : v < 0 ? `−${Math.abs(v).toFixed(1)} dB` : '0.0 dB');

const els = {
  status: $('status'),
  statusText: $('statusText'),
  error: $('error'),
  cpuWarn: $('cpuWarn'),
  cpuWarnText: $('cpuWarnText'),
  switchLiteBtn: $('switchLiteBtn'),
  dismissCpuBtn: $('dismissCpuBtn'),
  tuneBanner: $('tuneBanner'),
  tuneText: $('tuneText'),
  tuneActions: $('tuneActions'),
  tuneUndoBtn: $('tuneUndoBtn'),
  tuneDismissBtn: $('tuneDismissBtn'),
  tuneTrack: $('tuneTrack'),
  tuneFill: $('tuneFill'),
  mainView: $('mainView'),
  advancedView: $('advancedView'),
  backBtn: $('backBtn'),
  autoTuneBtn: $('autoTuneBtn'),
  advAutoTuneBtn: $('advAutoTuneBtn'),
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
  meterNoteText: $('meterNoteText'),
  meterDelta: $('meterDelta'),
  compareBtn: $('compareBtn'),
  advMeters: $('advMeters'),
  advInBar: $('advInBar'),
  advOutBar: $('advOutBar'),
  advInDb: $('advInDb'),
  advOutDb: $('advOutDb'),
  advMeterNoteText: $('advMeterNoteText'),
  advMeterDelta: $('advMeterDelta'),
  advCompareBtn: $('advCompareBtn'),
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
  othersList: $('othersList'),
  stopAllBtn: $('stopAllBtn'),
  // In-popup Advanced tuning controls
  aiModels: [...document.querySelectorAll('.ai-model')],
  aiModelOut: $('aiModelOut'),
  postFilter: $('postFilter'),
  postFilterOut: $('postFilterOut'),
  postFilterNotice: $('postFilterNotice'),
  deReverb: $('deReverb'),
  deReverbOut: $('deReverbOut'),
  deReverbNotice: $('deReverbNotice'),
  stereoAmbience: $('stereoAmbience'),
  stereoNotice: $('stereoNotice'),
  lowLatency: $('lowLatency'),
  lowCut: $('lowCut'),
  lowCutOut: $('lowCutOut'),
  warmth: $('warmth'),
  warmthOut: $('warmthOut'),
  clarity: $('clarity'),
  clarityOut: $('clarityOut'),
  deEsser: $('deEsser'),
  deEsserOut: $('deEsserOut'),
  autoLevel: $('autoLevel'),
  agcBadge: $('agcBadge'),
  agcBadgeText: $('agcBadgeText'),
  deEssBadge: $('deEssBadge'),
  deEssBadgeText: $('deEssBadgeText'),
  cleanupAmount: $('cleanupAmount'),
  cleanupAmountOut: $('cleanupAmountOut'),
  cleanupNotice: $('cleanupNotice'),
  cgSensitivity: $('cgSensitivity'),
  cgSensitivityOut: $('cgSensitivityOut'),
  cgStrength: $('cgStrength'),
  cgStrengthOut: $('cgStrengthOut'),
  clickBadge: $('clickBadge'),
  clickBadgeText: $('clickBadgeText'),
  clickNotice: $('clickNotice'),
  gateStrength: $('gateStrength'),
  gateStrengthOut: $('gateStrengthOut'),
  gateThreshold: $('gateThreshold'),
  gateThresholdOut: $('gateThresholdOut'),
  gateBadge: $('gateBadge'),
  gateBadgeText: $('gateBadgeText'),
  gateSummary: $('gateSummary'),
  // Profiles & custom presets
  siteProfileTag: $('siteProfileTag'),
  scopeTabs: [...document.querySelectorAll('.scope-tab')],
  scopeSiteBtn: $('scopeSiteBtn'),
  scopeSiteVal: $('scopeSiteVal'),
  scopePathBtn: $('scopePathBtn'),
  scopePathKind: $('scopePathKind'),
  scopePathVal: $('scopePathVal'),
  scopeHint: $('scopeHint'),
  customPresetsList: $('customPresetsList'),
  savePresetForm: $('savePresetForm'),
  presetName: $('presetName'),
};

let tab = null;
let tabUrl = '';
let tabHost = '';
let tabPathKey = '';
let tabPathLabel = '';
let uncapturable = false;
let settings = normalizeSettings(DEFAULTS);
let activeScope = 'global';
let customPresets = [];
let sessions = [];
let active = false;
let bypassed = false;
let startedAt = 0;
let starting = false;
let stopping = false;
let autoTuning = false;
let tuneUndoSettings = null;
let tuneProgressTimer = null;
let initialized = false;
let showingAdvanced = false;
let cpuWarnDismissed = false;
let pollTimer = null;
let saveTimer = null;
let pendingPartial = {};
let latestLevels = null;
let lastOthersKey = '';
let lastPresetsKey = '';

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

function renderModelHeader() {
  const isStudio = settings.aiModel === 'studio';
  const loadPct = active && latestLevels?.perf?.loadPct > 0 ? latestLevels.perf.loadPct : 0;
  const suffix = loadPct > 0 ? `${loadPct}% CPU` : '48 kHz';
  els.aiModelOut.textContent = isStudio ? `Studio AI · ${suffix}` : `Lite AI · ${suffix}`;
}

function renderSettings() {
  const s = settings;
  const matching = presetFor(s);
  for (const btn of els.presets) {
    btn.setAttribute('aria-checked', String(btn.dataset.preset === matching));
  }
  els.customTag.hidden = matching !== 'custom';

  els.removal.value = String(s.removal);
  fill(els.removal, s.removal / 100);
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
  renderModelHeader();

  els.postFilter.value = String(s.postFilter);
  fill(els.postFilter, s.postFilter / 100);
  els.postFilterOut.textContent = `${s.postFilter}%`;
  els.postFilter.disabled = !isStudio;
  els.postFilterNotice.textContent = isStudio
    ? 'Perceptual post-filter tightens fan hiss and music beds without dulling speech.'
    : 'Noise floor polish is part of Studio AI. Switch to Studio AI above to enable it.';

  els.deReverb.value = String(s.deReverb);
  fill(els.deReverb, s.deReverb / 100);
  els.deReverbOut.textContent = s.deReverb === 0 ? '0% · off' : `${s.deReverb}%`;
  els.deReverb.disabled = !isStudio;
  els.deReverbNotice.textContent = isStudio
    ? 'Spectral late-reverb tail reducer tightens echoey rooms without touching direct speech.'
    : 'Room echo reduction is part of Studio AI. Switch to Studio AI above to enable it.';

  els.stereoAmbience.checked = s.stereoAmbience;
  els.stereoNotice.textContent = s.removal >= 100
    ? 'Active below 100% Music removal (Balanced / Light touch).'
    : s.stereoAmbience
      ? 'Preserving original stereo width for dry music & ambience.'
      : 'Mixing dry ambience to mono.';

  els.lowLatency.checked = s.lowLatency;

  els.lowCut.value = String(s.lowCutHz);
  fill(els.lowCut, (s.lowCutHz - 40) / 200);
  els.lowCutOut.textContent = `${s.lowCutHz} Hz`;

  els.warmth.value = String(s.warmthDb);
  fill(els.warmth, (s.warmthDb + 4) / 10);
  els.warmthOut.textContent = signedEqDb(s.warmthDb);

  els.clarity.value = String(s.clarityDb);
  fill(els.clarity, s.clarityDb / 8);
  els.clarityOut.textContent = `${s.clarityDb.toFixed(1)} dB`;

  els.deEsser.value = String(s.deEsser);
  fill(els.deEsser, s.deEsser / 100);
  els.deEsserOut.textContent = s.deEsser === 0
    ? '0% · off'
    : `${s.deEsser}% · up to ${deEssDb(s.deEsser).toFixed(0)} dB`;

  els.autoLevel.checked = s.autoLevel;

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

  renderProfiles();
  renderTriggers();
}

function shortPathLabel() {
  if (!tabPathKey) return 'No channel';
  if (tabPathKey.startsWith('youtube.com/watch?v=')) return tabPathKey.slice('youtube.com/watch?v='.length, 'youtube.com/watch?v='.length + 11);
  if (tabHost && tabPathKey.startsWith(`${tabHost}/`)) return `/${tabPathKey.slice(tabHost.length + 1)}`;
  return tabPathLabel || tabPathKey;
}

function renderProfiles() {
  const hasHost = !!tabHost;
  const hasPath = !!tabPathKey;
  const isVideo = tabPathKey.startsWith('youtube.com/watch?v=');

  els.scopeSiteBtn.disabled = !hasHost;
  els.scopeSiteVal.textContent = hasHost ? tabHost : 'Unavailable';
  els.scopePathBtn.disabled = !hasPath;
  els.scopePathKind.textContent = isVideo ? 'Video' : (tabHost === 'twitch.tv' || tabHost === 'kick.com' || tabHost === 'youtube.com' ? 'Channel' : 'Path');
  els.scopePathVal.textContent = shortPathLabel();

  for (const btn of els.scopeTabs) {
    btn.setAttribute('aria-checked', String(btn.dataset.scope === activeScope));
  }

  if (activeScope === 'path' && hasPath) {
    els.siteProfileTag.hidden = false;
    els.siteProfileTag.textContent = isVideo ? 'Video profile' : 'Channel profile';
    els.scopeHint.textContent = `Dedicated tuning saved for ${tabPathLabel || tabPathKey}. Switches automatically when you change streams.`;
  } else if (activeScope === 'site' && hasHost) {
    els.siteProfileTag.hidden = false;
    els.siteProfileTag.textContent = 'Site profile';
    els.scopeHint.textContent = `Shared tuning across all pages on ${tabHost}.`;
  } else {
    els.siteProfileTag.hidden = true;
    els.scopeHint.textContent = hasPath
      ? `Using global defaults. Pick ${tabHost} or ${shortPathLabel()} to remember separate tuning.`
      : 'Using global defaults across all sites.';
  }

  els.customPresetsList.hidden = customPresets.length === 0;
  const presetsKey = customPresets.map((p) => `${p.id}:${p.name}`).join('|');
  if (presetsKey === lastPresetsKey) return;
  lastPresetsKey = presetsKey;
  els.customPresetsList.textContent = '';
  for (const p of customPresets) {
    const chip = document.createElement('span');
    chip.className = 'preset-chip';
    const applyBtn = document.createElement('button');
    applyBtn.type = 'button';
    applyBtn.className = 'preset-chip-apply';
    applyBtn.textContent = p.name;
    applyBtn.title = `Load preset "${p.name}"`;
    applyBtn.addEventListener('click', () => queueSettings({ ...p.settings }, true));

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'preset-chip-del';
    delBtn.textContent = '×';
    delBtn.setAttribute('aria-label', `Delete preset ${p.name}`);
    delBtn.addEventListener('click', () => removePreset(p.id));

    chip.append(applyBtn, delBtn);
    els.customPresetsList.append(chip);
  }
}

function renderBypass() {
  for (const btn of [els.compareBtn, els.advCompareBtn]) {
    btn.setAttribute('aria-pressed', String(bypassed));
    btn.textContent = bypassed ? 'Original' : 'Compare';
  }
  els.meterNoteText.textContent = bypassed ? 'Comparing original audio' : 'Live levels from this tab';
  els.advMeterNoteText.textContent = bypassed ? 'Comparing original' : 'Live levels';
}

function renderCpuWarn() {
  const perf = latestLevels?.perf;
  const overloaded = active && settings.aiModel === 'studio' && !!perf?.overloaded && !cpuWarnDismissed;
  els.cpuWarn.hidden = !overloaded;
  if (overloaded) {
    els.cpuWarnText.textContent = perf.underruns >= 3
      ? `Studio AI audio glitches (${perf.underruns} underruns)`
      : `High Studio AI CPU load (${perf.loadPct}%)`;
  }
}

function renderActivity() {
  els.hero.classList.toggle('is-live', active);
  els.heroOff.hidden = active;
  els.heroOn.hidden = !active;
  els.meters.hidden = !active;
  els.advMeters.hidden = !active;
  if (!active) {
    bypassed = false;
    resetMeters();
  }
  renderBypass();
  renderTriggers();
  renderModelHeader();
  renderCpuWarn();

  els.status.classList.toggle('live', active && !bypassed);
  els.status.classList.toggle('bypass', active && bypassed);
  els.status.disabled = starting || stopping || (!active && uncapturable);
  els.statusText.textContent = !active ? 'OFF' : bypassed ? 'A/B' : 'LIVE';
  els.status.title = active ? 'Stop filtering this tab' : 'Start filtering this tab';

  for (const btn of [els.autoTuneBtn, els.advAutoTuneBtn]) {
    btn.disabled = !active || autoTuning;
    btn.textContent = autoTuning ? 'Tuning…' : 'Auto-tune';
    btn.title = active
      ? 'Listen for 3.5s and auto-tune settings for this voice'
      : 'Start filtering first to auto-tune';
  }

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
    const site = activeScope === 'path' && tabPathLabel ? tabPathLabel : (tabHost || 'This tab');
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
  if (!others.length) {
    lastOthersKey = '';
    els.othersList.textContent = '';
    return;
  }
  els.othersText.textContent = `${active ? 'Also filtering' : 'Filtering'} ${others.length} other tab${others.length === 1 ? '' : 's'}`;
  const key = others.map((s) => `${s.tabId}:${s.host}:${s.title}`).join('|');
  if (key === lastOthersKey) return;
  lastOthersKey = key;

  els.othersList.textContent = '';
  for (const s of others) {
    const row = document.createElement('div');
    row.className = 'other-row';

    const focusBtn = document.createElement('button');
    focusBtn.type = 'button';
    focusBtn.className = 'other-focus';
    focusBtn.textContent = s.title || s.host || `Tab ${s.tabId}`;
    focusBtn.title = `Switch to ${s.title || s.host || `tab ${s.tabId}`}`;
    focusBtn.addEventListener('click', () => {
      send({ type: 'focus-tab', tabId: s.tabId }).catch(() => {});
    });

    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.className = 'other-stop';
    stopBtn.textContent = 'Stop';
    stopBtn.addEventListener('click', async () => {
      try {
        await send({ type: 'stop', tabId: s.tabId });
        await fetchState();
      } catch (err) {
        showError(friendly(err.message));
      }
    });

    row.append(focusBtn, stopBtn);
    els.othersList.append(row);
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

function resetMeters() {
  latestLevels = null;
  for (const bar of [els.inBar, els.outBar, els.advInBar, els.advOutBar]) {
    bar.style.width = '0%';
  }
  for (const dbEl of [els.inDb, els.outDb, els.advInDb, els.advOutDb]) {
    dbEl.textContent = '–';
  }
  for (const deltaEl of [els.meterDelta, els.advMeterDelta]) {
    deltaEl.textContent = '';
    deltaEl.hidden = true;
  }
}

function renderTriggers() {
  const lv = latestLevels || {};

  // Click guard live badge
  const showClick = active && !bypassed && settings.clickGuard && settings.clickGuardStrength > 0;
  els.clickBadge.hidden = !showClick;
  if (showClick) {
    const duck = Number(lv.clickDuckDb) || 0;
    const hit = duck >= 0.5;
    els.clickBadge.classList.toggle('active', hit);
    els.clickBadge.classList.toggle('warn', hit);
    els.clickBadgeText.textContent = hit ? `Ducking −${Math.round(duck)} dB` : 'Watching';
  }

  // Residual gate live badge
  const showGate = active && !bypassed && settings.gateStrength > 0;
  els.gateBadge.hidden = !showGate;
  if (showGate) {
    const cut = Number(lv.gateCutDb) || 0;
    const hit = cut >= 0.5;
    els.gateBadge.classList.toggle('active', hit);
    els.gateBadgeText.textContent = hit ? `Gating −${Math.round(cut)} dB` : 'Open';
  }

  // De-esser live badge
  const showDeEss = active && !bypassed && settings.deEsser > 0;
  els.deEssBadge.hidden = !showDeEss;
  if (showDeEss) {
    const cut = Number(lv.deEssCutDb) || 0;
    const hit = cut >= 0.5;
    els.deEssBadge.classList.toggle('active', hit);
    els.deEssBadge.classList.toggle('warn', hit);
    els.deEssBadgeText.textContent = hit ? `De-essing −${Math.round(cut)} dB` : 'Ready';
  }

  // Auto-leveler live gain badge
  const showAgc = active && !bypassed && settings.autoLevel;
  els.agcBadge.hidden = !showAgc;
  if (showAgc) {
    const g = Number(lv.agcGainDb) || 0;
    const moving = Math.abs(g) >= 0.5;
    els.agcBadge.classList.toggle('active', moving);
    els.agcBadgeText.textContent = moving ? `AGC ${g > 0 ? '+' : '−'}${Math.abs(Math.round(g))} dB` : 'AGC 0 dB';
  }
}

function updateMeters(levels) {
  if (!levels) return;
  latestLevels = levels;
  const inPct = `${meterPct(levels.inDb)}%`;
  const outPct = `${meterPct(levels.outDb)}%`;
  const inText = meterText(levels.inDb);
  const outText = meterText(levels.outDb);
  els.inBar.style.width = inPct;
  els.outBar.style.width = outPct;
  els.inDb.textContent = inText;
  els.outDb.textContent = outText;
  els.advInBar.style.width = inPct;
  els.advOutBar.style.width = outPct;
  els.advInDb.textContent = inText;
  els.advOutDb.textContent = outText;

  const silenced = levels.outDb < -59;
  const effOutDb = Math.max(-60, levels.outDb);
  const cut = !bypassed && levels.inDb > -58 ? Math.round(levels.inDb - effOutDb) : 0;
  const showDelta = cut >= 1;
  const deltaText = showDelta ? `−${cut}${silenced ? '+' : ''} dB cut` : '';
  for (const deltaEl of [els.meterDelta, els.advMeterDelta]) {
    deltaEl.textContent = deltaText;
    deltaEl.hidden = !showDelta;
  }
  renderModelHeader();
  renderCpuWarn();
  renderTriggers();
}

function renderAll() {
  renderSettings();
  renderActivity();
  renderOthers();
  updateTimer();
}

// ── State polling ────────────────────────────────────────────────────────────

async function fetchState() {
  const res = await send({ type: 'poll', url: tabUrl, host: tabHost });
  if (res?.error) throw new Error(res.error);

  sessions = Array.isArray(res.sessions) ? res.sessions : [];
  if (Array.isArray(res.customPresets)) customPresets = res.customPresets;
  if (res.scope) activeScope = res.scope;
  if (!initialized && res.settings) {
    settings = normalizeSettings(res.settings);
    initialized = true;
  }

  const mine = sessions.find((s) => s.tabId === tab.id);
  const wasActive = active;
  active = !!mine;
  if (mine) {
    if (mine.url && mine.url !== tabUrl) {
      tabUrl = mine.url;
      const sc = parseUrlScopes(tabUrl);
      tabHost = sc.host;
      tabPathKey = sc.pathKey;
      tabPathLabel = sc.pathLabel;
    }
    startedAt = mine.startedAt || Date.now();
    bypassed = !!mine.bypassed;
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

// ── Settings & Profiles ──────────────────────────────────────────────────────

async function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  const partial = pendingPartial;
  pendingPartial = {};
  if (!Object.keys(partial).length) return;
  try {
    const res = await send({ type: 'settings', url: tabUrl, host: tabHost, settings: normalizeSettings(settings) });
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

async function selectProfileScope(scope) {
  showError('');
  try {
    const res = await send({
      type: 'profile-scope',
      url: tabUrl,
      host: tabHost,
      scope,
      settings: normalizeSettings(settings),
    });
    if (res?.error) throw new Error(res.error);
    activeScope = res.scope || scope;
    if (res.settings) settings = normalizeSettings(res.settings);
    renderAll();
  } catch (err) {
    showError(friendly(err.message));
  }
}

function hideTuneBanner() {
  clearInterval(tuneProgressTimer);
  tuneProgressTimer = null;
  tuneUndoSettings = null;
  els.tuneBanner.hidden = true;
  els.tuneTrack.hidden = true;
  els.tuneActions.hidden = true;
}

async function runAutoTune() {
  if (!tab || !active || autoTuning) return;
  showError('');
  autoTuning = true;
  tuneUndoSettings = null;
  renderActivity();

  const maxMs = 6500;
  const started = Date.now();
  els.tuneBanner.hidden = false;
  els.tuneText.textContent = 'Listening for voice & noise…';
  els.tuneActions.hidden = true;
  els.tuneTrack.hidden = false;
  els.tuneFill.style.width = '4%';

  clearInterval(tuneProgressTimer);
  tuneProgressTimer = setInterval(() => {
    const elapsed = Date.now() - started;
    const pct = Math.min(96, Math.max(4, (elapsed / maxMs) * 100));
    els.tuneFill.style.width = `${pct}%`;
    els.tuneText.textContent = elapsed > 3200
      ? 'Waiting for someone to speak…'
      : 'Listening for voice & noise…';
  }, 100);

  try {
    const res = await send({ type: 'auto-tune', tabId: tab.id, url: tabUrl, host: tabHost, adaptive: true });
    clearInterval(tuneProgressTimer);
    tuneProgressTimer = null;
    els.tuneTrack.hidden = true;
    if (res?.error) throw new Error(res.error);
    if (!res?.ok) {
      els.tuneBanner.hidden = true;
      showError(res?.message || 'Could not auto-tune this tab.');
      return;
    }
    if (res.settings) settings = normalizeSettings(res.settings);
    tuneUndoSettings = res.previousSettings ? normalizeSettings(res.previousSettings) : null;
    const summary = Array.isArray(res.tags) && res.tags.length ? res.tags.join(' · ') : 'Balanced voice profile';
    els.tuneText.textContent = `Auto-tuned: ${summary}`;
    els.tuneUndoBtn.hidden = !tuneUndoSettings;
    els.tuneActions.hidden = false;
    renderAll();
  } catch (err) {
    hideTuneBanner();
    showError(friendly(err.message));
  } finally {
    autoTuning = false;
    renderActivity();
  }
}

function undoAutoTune() {
  if (!tuneUndoSettings) return;
  const prev = tuneUndoSettings;
  hideTuneBanner();
  queueSettings({ ...prev }, true);
}

async function savePreset(event) {
  event.preventDefault();
  const name = els.presetName.value.trim();
  if (!name) return;
  showError('');
  try {
    const res = await send({ type: 'save-preset', name, settings: normalizeSettings(settings) });
    if (res?.error) throw new Error(res.error);
    customPresets = Array.isArray(res.customPresets) ? res.customPresets : customPresets;
    els.presetName.value = '';
    renderProfiles();
  } catch (err) {
    showError(friendly(err.message));
  }
}

async function removePreset(id) {
  showError('');
  try {
    const res = await send({ type: 'delete-preset', id });
    if (res?.error) throw new Error(res.error);
    customPresets = Array.isArray(res.customPresets) ? res.customPresets : customPresets;
    renderProfiles();
  } catch (err) {
    showError(friendly(err.message));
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
  cpuWarnDismissed = false;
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

async function toggleBypass() {
  if (!tab || !active) return;
  showError('');
  const next = !bypassed;
  bypassed = next;
  renderActivity();
  try {
    const res = await send({ type: 'bypass', tabId: tab.id, bypassed: next });
    if (res?.error) throw new Error(res.error);
    bypassed = !!res.bypassed;
    renderActivity();
  } catch (err) {
    bypassed = !next;
    renderActivity();
    showError(friendly(err.message));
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
  els.status.addEventListener('click', () => {
    if (active) stopFiltering();
    else startFiltering();
  });

  els.compareBtn.addEventListener('click', toggleBypass);
  els.advCompareBtn.addEventListener('click', toggleBypass);
  els.autoTuneBtn.addEventListener('click', runAutoTune);
  els.advAutoTuneBtn.addEventListener('click', runAutoTune);
  els.tuneUndoBtn.addEventListener('click', undoAutoTune);
  els.tuneDismissBtn.addEventListener('click', hideTuneBanner);
  els.switchLiteBtn.addEventListener('click', () => {
    cpuWarnDismissed = true;
    queueSettings({ aiModel: 'lite' }, true);
    renderCpuWarn();
  });
  els.dismissCpuBtn.addEventListener('click', () => {
    cpuWarnDismissed = true;
    renderCpuWarn();
  });

  bindRadioGroup(els.presets, (btn) => queueSettings(applyPreset(btn.dataset.preset), true));
  bindRadioGroup(els.aiModels, (btn) => queueSettings({ aiModel: btn.dataset.aiModel }, true));
  bindRadioGroup(els.scopeTabs, (btn) => {
    if (!btn.disabled) selectProfileScope(btn.dataset.scope);
  });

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
  bindRange(els.deReverb, 'deReverb');
  bindRange(els.lowCut, 'lowCutHz');
  bindRange(els.warmth, 'warmthDb');
  bindRange(els.clarity, 'clarityDb');
  bindRange(els.deEsser, 'deEsser');
  bindRange(els.cleanupAmount, 'cleanupAmount');
  bindRange(els.cgSensitivity, 'clickGuardSensitivity');
  bindRange(els.cgStrength, 'clickGuardStrength');
  bindRange(els.gateStrength, 'gateStrength');
  bindRange(els.gateThreshold, 'gateThresholdDb');

  els.stereoAmbience.addEventListener('change', () => {
    queueSettings({ stereoAmbience: els.stereoAmbience.checked }, true);
  });
  els.lowLatency.addEventListener('change', () => {
    queueSettings({ lowLatency: els.lowLatency.checked }, true);
  });
  els.autoLevel.addEventListener('change', () => {
    queueSettings({ autoLevel: els.autoLevel.checked }, true);
  });
  els.cleanup.addEventListener('change', () => {
    queueSettings({ cleanup: els.cleanup.checked }, true);
  });
  els.clickGuard.addEventListener('change', () => {
    queueSettings({ clickGuard: els.clickGuard.checked }, true);
  });

  els.savePresetForm.addEventListener('submit', savePreset);

  window.addEventListener('pagehide', () => {
    if (Object.keys(pendingPartial).length) {
      send({ type: 'settings', url: tabUrl, host: tabHost, settings: normalizeSettings(settings) }).catch(() => {});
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
  tabUrl = tab.url || '';
  const sc = parseUrlScopes(tabUrl);
  tabHost = sc.host;
  tabPathKey = sc.pathKey;
  tabPathLabel = sc.pathLabel;
  uncapturable = !!(tabUrl && UNCAPTURABLE.test(tabUrl));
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

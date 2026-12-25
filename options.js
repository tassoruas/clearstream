import {
  DEFAULTS,
  applyPreset,
  normalizeSettings,
  presetFor,
  removalLabel,
} from './settings.js';

const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage({ target: 'sw', ...msg });

const els = {
  error: $('error'),
  livePill: $('livePill'),
  liveText: $('liveText'),
  aiModels: [...document.querySelectorAll('.ai-model')],
  aiModelOut: $('aiModelOut'),
  aiModelNotice: $('aiModelNotice'),
  postFilter: $('postFilter'),
  postFilterOut: $('postFilterOut'),
  postFilterNotice: $('postFilterNotice'),
  presets: [...document.querySelectorAll('.preset:not(.ai-model)')],
  resetBtn: $('resetBtn'),
  closeBtn: $('closeBtn'),
  removal: $('removal'), removalOut: $('removalOut'),
  boost: $('boost'), boostOut: $('boostOut'),
  cleanup: $('cleanup'),
  clickGuard: $('clickGuard'),
  lowCut: $('lowCut'), lowCutOut: $('lowCutOut'),
  clarity: $('clarity'), clarityOut: $('clarityOut'),
  cleanupAmount: $('cleanupAmount'), cleanupAmountOut: $('cleanupAmountOut'), cleanupNotice: $('cleanupNotice'),
  cgSensitivity: $('cgSensitivity'), cgSensitivityOut: $('cgSensitivityOut'),
  cgStrength: $('cgStrength'), cgStrengthOut: $('cgStrengthOut'), clickNotice: $('clickNotice'),
  gateStrength: $('gateStrength'), gateStrengthOut: $('gateStrengthOut'),
  gateThreshold: $('gateThreshold'), gateThresholdOut: $('gateThresholdOut'), gateSummary: $('gateSummary'),
};

let settings = normalizeSettings(DEFAULTS);
let initialized = false;
let saveTimer = null;
let pendingPartial = {};
let pollTimer = null;

const clamp01 = (x) => Math.max(0, Math.min(1, x));
const fill = (el, v) => el.style.setProperty('--fill', `${clamp01(v) * 100}%`);
const duckDb = (strength) => Math.min(36, (26 * strength) / 100);
const gateDb = (strength) => (24 * strength) / 100;
const signedDb = (v) => `−${Math.abs(v)} dB`;

function showError(message = '') {
  els.error.textContent = message;
  els.error.hidden = !message;
}

function render() {
  const s = settings;
  for (const btn of els.aiModels) btn.setAttribute('aria-checked', String(btn.dataset.aiModel === s.aiModel));
  const isStudio = s.aiModel === 'studio';
  els.aiModelOut.textContent = isStudio ? 'Studio AI · 48 kHz' : 'Lite AI · 48 kHz';
  els.aiModelNotice.textContent = isStudio
    ? 'Studio AI (DPDFNet-2 48 kHz) uses Dual-Path RNN + deep filtering to erase music, bowed strings, keyboard/mouse clicks, fans and room echo while preserving full-band voice clarity.'
    : 'Lite AI (FastEnhancer_S) uses minimal CPU for older devices or filtering many tabs at once. Switch to Studio AI for strongest noise, click and string removal.';

  els.postFilter.value = String(s.postFilter);
  fill(els.postFilter, s.postFilter / 100);
  els.postFilterOut.textContent = `${s.postFilter}%`;
  els.postFilter.disabled = !isStudio;
  els.postFilterNotice.textContent = isStudio
    ? 'Perceptual spectral post-filter for Studio AI. Tightens residual fan hiss, room tone and music beds without attenuating active speech formants.'
    : 'Noise floor polish is part of Studio AI. Switch to Studio AI above to enable it.';

  const matching = presetFor(s);
  for (const btn of els.presets) btn.setAttribute('aria-checked', String(btn.dataset.preset === matching));

  els.removal.value = String(s.removal);
  fill(els.removal, (s.removal - 40) / 60);
  els.removalOut.textContent = `${removalLabel(s.removal)} · ${s.removal}%`;

  els.boost.value = String(s.boost);
  fill(els.boost, s.boost / 200);
  els.boostOut.textContent = `${s.boost}%`;

  els.cleanup.checked = s.cleanup;
  els.clickGuard.checked = s.clickGuard;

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
    ? 'Lower the blend if GTCRN removes quiet speech or makes the voice sound muffled; keep it high to remove lingering strings and voices.'
    : 'Extra cleanup is off — FastEnhancer only. Turn it on in Core to hear the blend.';

  els.cgSensitivity.value = String(s.clickGuardSensitivity);
  fill(els.cgSensitivity, (s.clickGuardSensitivity - 2.8) / 2.2);
  els.cgSensitivityOut.textContent = `${s.clickGuardSensitivity.toFixed(1)}×`;
  els.cgSensitivity.disabled = !s.clickGuard;

  els.cgStrength.value = String(s.clickGuardStrength);
  fill(els.cgStrength, s.clickGuardStrength / 150);
  els.cgStrengthOut.textContent = `${s.clickGuardStrength}% · ${duckDb(s.clickGuardStrength).toFixed(0)} dB`;
  els.cgStrength.disabled = !s.clickGuard;
  els.clickNotice.textContent = s.clickGuard
    ? 'Raise Ducking strength if clicks still pop through; lower it if speech sounds clipped or lispy. Ducking lasts about 14 ms with a 20 ms release.'
    : 'Click guard is off. Turn it on in Core to use these settings.';

  els.gateStrength.value = String(s.gateStrength);
  fill(els.gateStrength, s.gateStrength / 100);
  els.gateStrengthOut.textContent = `${s.gateStrength}%`;

  els.gateThreshold.value = String(s.gateThresholdDb);
  fill(els.gateThreshold, (s.gateThresholdDb + 75) / 45);
  els.gateThresholdOut.textContent = signedDb(s.gateThresholdDb);
  els.gateThreshold.disabled = s.gateStrength === 0;

  if (s.gateStrength === 0) {
    els.gateSummary.textContent = 'Off. Raise Gate strength to push down quiet room tone, leftover music beds or faint voices in pauses.';
  } else {
    const t = s.gateThresholdDb;
    els.gateSummary.textContent = `On: content below ${signedDb(t).replace(' dB', ' dBFS')} is pushed down by up to ${gateDb(s.gateStrength).toFixed(0)} dB, with a 6 dB soft knee between ${signedDb(t - 6).replace(' dB', '')} and ${signedDb(t + 6)} dBFS.`;
  }
}

function renderLive() {
  const n = liveSessions;
  els.livePill.classList.toggle('live', n > 0);
  els.liveText.textContent = n > 0 ? `Live: filtering ${n} tab${n === 1 ? '' : 's'}` : 'Not filtering';
}

let liveSessions = 0;

async function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  const partial = pendingPartial;
  pendingPartial = {};
  if (!Object.keys(partial).length) return;
  try {
    // Send a full snapshot (not just the changed keys) so a quick burst of slider
    // moves can never race two partial updates in the service worker.
    const res = await send({ type: 'settings', settings: normalizeSettings(settings) });
    if (res?.error) throw new Error(res.error);
    showError('');
    if (res.settings && !Object.keys(pendingPartial).length) {
      const next = normalizeSettings(res.settings);
      if (JSON.stringify(next) !== JSON.stringify(settings)) {
        settings = next;
        render();
      }
    }
  } catch (err) {
    showError(`Couldn't save settings: ${err.message}`);
  }
}

function queueSettings(partial, immediate = false) {
  settings = normalizeSettings({ ...settings, ...partial });
  render();
  Object.assign(pendingPartial, partial);
  clearTimeout(saveTimer);
  if (immediate) saveNow();
  else saveTimer = setTimeout(saveNow, 70);
}

function bindRange(el, key, immediateOnChange = true) {
  el.addEventListener('input', () => queueSettings({ [key]: Number(el.value) }));
  if (immediateOnChange) el.addEventListener('change', () => saveNow());
}

function bindEvents() {
  for (const btn of els.aiModels) {
    btn.addEventListener('click', () => queueSettings({ aiModel: btn.dataset.aiModel }, true));
  }
  const aiGroup = els.aiModels[0]?.parentElement;
  if (aiGroup) {
    aiGroup.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      const index = els.aiModels.indexOf(document.activeElement);
      if (index < 0) return;
      event.preventDefault();
      const delta = event.key === 'ArrowRight' ? 1 : -1;
      const next = els.aiModels[(index + delta + els.aiModels.length) % els.aiModels.length];
      next.focus();
      queueSettings({ aiModel: next.dataset.aiModel }, true);
    });
  }

  for (const btn of els.presets) {
    btn.addEventListener('click', () => queueSettings(applyPreset(btn.dataset.preset), true));
  }
  const presetGroup = els.presets[0]?.parentElement;
  if (presetGroup) {
    presetGroup.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      const index = els.presets.indexOf(document.activeElement);
      if (index < 0) return;
      event.preventDefault();
      const delta = event.key === 'ArrowRight' ? 1 : -1;
      const next = els.presets[(index + delta + els.presets.length) % els.presets.length];
      next.focus();
      queueSettings(applyPreset(next.dataset.preset), true);
    });
  }

  els.resetBtn.addEventListener('click', () => {
    showError('');
    queueSettings({ ...DEFAULTS }, true);
  });

  bindRange(els.postFilter, 'postFilter');
  bindRange(els.removal, 'removal');
  bindRange(els.boost, 'boost');
  bindRange(els.lowCut, 'lowCutHz');
  bindRange(els.clarity, 'clarityDb');
  bindRange(els.cleanupAmount, 'cleanupAmount');
  bindRange(els.cgSensitivity, 'clickGuardSensitivity');
  bindRange(els.cgStrength, 'clickGuardStrength');
  bindRange(els.gateStrength, 'gateStrength');
  bindRange(els.gateThreshold, 'gateThresholdDb');

  els.cleanup.addEventListener('change', () => queueSettings({ cleanup: els.cleanup.checked }, true));
  els.clickGuard.addEventListener('change', () => queueSettings({ clickGuard: els.clickGuard.checked }, true));

  els.closeBtn.addEventListener('click', () => window.close());
  window.addEventListener('pagehide', () => {
    if (Object.keys(pendingPartial).length) {
      send({ type: 'settings', settings: pendingPartial }).catch(() => {});
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings) return;
    if (Object.keys(pendingPartial).length) return;
    const next = normalizeSettings(changes.settings.newValue);
    if (JSON.stringify(next) !== JSON.stringify(settings)) {
      settings = next;
      render();
    }
  });
}

async function poll() {
  clearTimeout(pollTimer);
  try {
    const res = await send({ type: 'poll' });
    if (res?.error) throw new Error(res.error);
    if (!initialized && res.settings) {
      settings = normalizeSettings(res.settings);
      initialized = true;
      render();
    }
    liveSessions = Array.isArray(res.sessions) ? res.sessions.length : 0;
    renderLive();
  } catch {
    // The service worker can be briefly busy; next tick will retry.
  }
  pollTimer = setTimeout(poll, liveSessions > 0 ? 1000 : 2000);
}

async function main() {
  bindEvents();
  render();
  renderLive();
  await poll();
}

main().catch((err) => {
  showError(`Couldn't load settings: ${err?.message || String(err)}`);
});

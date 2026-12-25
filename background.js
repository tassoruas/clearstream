// Service worker: capture IDs, offscreen-document lifecycle, per-tab badges,
// settings and the keyboard shortcut. Audio itself lives in the offscreen document.

import { DEFAULTS, SETTINGS_VERSION, normalizeSettings, upgradeSettings } from './settings.js';

const OFFSCREEN_URL = 'offscreen.html';
const BADGE_ON = '#2BD9A8';
const BADGE_ON_TEXT = '#04241C';
const BADGE_ERR = '#FF6B7A';

let creatingOffscreen = null;
let cachedSettings = null;
let startsInFlight = 0;

async function hasOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
  });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  creatingOffscreen ??= chrome.offscreen
    .createDocument({
      url: OFFSCREEN_URL,
      reasons: ['USER_MEDIA'],
      justification: 'Capture this tab and play back speech-isolated audio while filtering streamer music.',
    })
    .catch((err) => {
      // Another call may have created it between our check and createDocument.
      if (!/single offscreen|already exists|Only a single/i.test(err?.message || '')) throw err;
    })
    .finally(() => {
      creatingOffscreen = null;
    });
  await creatingOffscreen;
}

const toOffscreen = (msg) => chrome.runtime.sendMessage({ target: 'offscreen', ...msg });

async function getSettings(force = false) {
  if (cachedSettings && !force) return cachedSettings;
  const { settings, settingsVersion } = await chrome.storage.local.get(['settings', 'settingsVersion']);
  const upgraded = upgradeSettings(settings, settingsVersion);
  if (upgraded.migrated) {
    // Persist the one-time v1.2 migration (GTCRN second pass on by default).
    await chrome.storage.local.set({ settings: upgraded.settings, settingsVersion: SETTINGS_VERSION });
  }
  cachedSettings = upgraded.settings;
  return cachedSettings;
}

async function saveSettings(partial) {
  const current = await getSettings(true);
  const next = normalizeSettings({ ...current, ...partial });
  cachedSettings = next;
  await chrome.storage.local.set({ settings: next, settingsVersion: SETTINGS_VERSION });
  if (await hasOffscreen()) {
    await toOffscreen({ type: 'settings', settings: next }).catch(() => {});
  }
  return next;
}

async function getSessions() {
  if (!(await hasOffscreen())) return [];
  try {
    const res = await toOffscreen({ type: 'poll' });
    return Array.isArray(res?.sessions) ? res.sessions : [];
  } catch {
    return [];
  }
}

async function setBadge(tabId, on, label = 'ON') {
  try {
    if (!on) {
      await chrome.action.setBadgeText({ tabId, text: '' });
      return;
    }
    await chrome.action.setBadgeBackgroundColor({ tabId, color: label === 'ON' ? BADGE_ON : BADGE_ERR });
    if (chrome.action.setBadgeTextColor) {
      await chrome.action.setBadgeTextColor({ tabId, color: label === 'ON' ? BADGE_ON_TEXT : '#FFFFFF' });
    }
    await chrome.action.setBadgeText({ tabId, text: label });
  } catch {
    // Tab disappeared while we were updating it.
  }
}

async function refreshBadges() {
  const sessions = await getSessions();
  await Promise.all(sessions.map((s) => setBadge(s.tabId, true)));
}

async function closeOffscreenIfIdle(force = false) {
  if (!force && startsInFlight > 0) return; // a start for another tab is still setting up
  const sessions = await getSessions();
  if (sessions.length !== 0) return;
  if (await hasOffscreen()) {
    await chrome.offscreen.closeDocument().catch(() => {});
  }
}

async function startTab(tabId, streamId) {
  startsInFlight++;
  try {
    if (!Number.isInteger(tabId)) throw new Error('No active tab to filter');
    const already = (await getSessions()).some((s) => s.tabId === tabId);
    if (already) return { ok: true, alreadyActive: true };

    // Normally the popup mints the capture ID while it still has the click's user
    // gesture; the shortcut path and fallback mint it here.
    const id = streamId || await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    await ensureOffscreen();

    let res;
    try {
      res = await toOffscreen({
        type: 'start',
        tabId,
        streamId: id,
        settings: await getSettings(),
      });
    } catch (err) {
      if (startsInFlight <= 1) await closeOffscreenIfIdle(true).catch(() => {});
      throw err;
    }
    if (res?.error) {
      if (startsInFlight <= 1) await closeOffscreenIfIdle(true).catch(() => {});
      throw new Error(res.error);
    }
    await setBadge(tabId, true);
    return { ok: true };
  } finally {
    startsInFlight--;
  }
}

async function stopTab(tabId) {
  if (await hasOffscreen()) {
    await toOffscreen({ type: 'stop', tabId }).catch(() => {});
  }
  await setBadge(tabId, false);
  await closeOffscreenIfIdle().catch(() => {});
  return { ok: true };
}

async function stopAll() {
  const sessions = await getSessions();
  if (await hasOffscreen()) {
    await toOffscreen({ type: 'stop-all' }).catch(() => {});
  }
  await Promise.all(sessions.map((s) => setBadge(s.tabId, false)));
  await chrome.offscreen.closeDocument().catch(() => {});
  return { ok: true };
}

async function handle(msg) {
  switch (msg.type) {
    case 'poll':
      return {
        ok: true,
        sessions: await getSessions(),
        settings: await getSettings(),
      };
    case 'start':
      await startTab(msg.tabId, msg.streamId);
      return { ok: true };
    case 'stop':
      await stopTab(msg.tabId);
      return { ok: true };
    case 'stop-all':
      return stopAll();
    case 'settings':
      return { ok: true, settings: await saveSettings(msg.settings || {}) };
    case 'session-ended':
      await setBadge(msg.tabId, false);
      await closeOffscreenIfIdle().catch(() => {});
      return { ok: true };
    default:
      return { error: `Unknown message: ${msg.type}` };
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'sw') return false;
  handle(msg).then(
    (result) => sendResponse(result),
    (err) => sendResponse({ error: err?.message || String(err) }),
  );
  return true;
});

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'toggle-filter' || !tab?.id) return;
  try {
    const active = (await getSessions()).some((s) => s.tabId === tab.id);
    if (active) await stopTab(tab.id);
    else await startTab(tab.id);
  } catch (err) {
    console.warn('[ClearStream] shortcut toggle failed:', err);
    await setBadge(tab.id, true, '!');
    setTimeout(() => {
      getSessions().then((sessions) => {
        if (!sessions.some((s) => s.tabId === tab.id)) setBadge(tab.id, false);
      }).catch(() => {});
    }, 3000);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  stopTab(tabId).catch(() => {});
});

// Badge text is tied to the tab's document; capture survives same-tab navigation,
// so put the badge back when the page reloads.
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (changeInfo.status !== 'loading' && changeInfo.status !== 'complete') return;
  const active = (await getSessions()).some((s) => s.tabId === tabId);
  if (active) setBadge(tabId, true);
});

chrome.runtime.onInstalled.addListener(() => {
  getSettings(true).then(refreshBadges).catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  refreshBadges().catch(() => {});
});

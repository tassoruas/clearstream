// Service worker: capture IDs, offscreen-document lifecycle, per-tab badges,
// 3-tier settings (Global / Site / Channel-Path), custom presets, live SPA
// profile switching, bypass, Auto-Tune and the keyboard shortcut.
// Audio itself lives in the offscreen document.

import {
  DEFAULTS,
  MAX_CUSTOM_PRESETS,
  SETTINGS_VERSION,
  normalizeCustomPresets,
  normalizeHostname,
  normalizePathProfiles,
  normalizeSettings,
  normalizeSiteProfiles,
  parseUrlScopes,
  upgradeSettings,
} from './settings.js';

const OFFSCREEN_URL = 'offscreen.html';
const BADGE_ON = '#2BD9A8';
const BADGE_ON_TEXT = '#04241C';
const BADGE_BYPASS = '#FF9B6A';
const BADGE_BYPASS_TEXT = '#241205';
const BADGE_ERR = '#FF6B7A';

let creatingOffscreen = null;
let cachedSettings = null;
let cachedSiteProfiles = null;
let cachedPathProfiles = null;
let cachedCustomPresets = null;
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
    await chrome.storage.local.set({ settings: upgraded.settings, settingsVersion: SETTINGS_VERSION });
  }
  cachedSettings = upgraded.settings;
  return cachedSettings;
}

async function getSiteProfiles(force = false) {
  if (cachedSiteProfiles && !force) return cachedSiteProfiles;
  const { siteProfiles } = await chrome.storage.local.get('siteProfiles');
  cachedSiteProfiles = normalizeSiteProfiles(siteProfiles);
  return cachedSiteProfiles;
}

async function getPathProfiles(force = false) {
  if (cachedPathProfiles && !force) return cachedPathProfiles;
  const { pathProfiles } = await chrome.storage.local.get('pathProfiles');
  cachedPathProfiles = normalizePathProfiles(pathProfiles);
  return cachedPathProfiles;
}

async function getCustomPresets(force = false) {
  if (cachedCustomPresets && !force) return cachedCustomPresets;
  const { customPresets } = await chrome.storage.local.get('customPresets');
  cachedCustomPresets = normalizeCustomPresets(customPresets);
  return cachedCustomPresets;
}

async function getTabMeta(tabId) {
  try {
    const t = await chrome.tabs.get(tabId);
    const url = t?.url || '';
    const scopes = parseUrlScopes(url);
    return {
      title: (t?.title || '').trim(),
      url,
      host: scopes.host,
      pathKey: scopes.pathKey,
      pathLabel: scopes.pathLabel,
      windowId: t?.windowId,
    };
  } catch {
    return { title: '', url: '', host: '', pathKey: '', pathLabel: '', windowId: undefined };
  }
}

async function getEffectiveSettings(urlOrHost = '') {
  const { host, pathKey, pathLabel } = parseUrlScopes(urlOrHost);
  const [globalSettings, siteProfiles, pathProfiles] = await Promise.all([
    getSettings(),
    getSiteProfiles(),
    getPathProfiles(),
  ]);
  const hasPathProfile = !!(pathKey && pathProfiles[pathKey]);
  const hasSiteProfile = !!(host && siteProfiles[host]);

  if (hasPathProfile) {
    return {
      settings: pathProfiles[pathKey],
      scope: 'path',
      host,
      pathKey,
      pathLabel,
      hasPathProfile,
      hasSiteProfile,
      siteProfileActive: true,
    };
  }
  if (hasSiteProfile) {
    return {
      settings: siteProfiles[host],
      scope: 'site',
      host,
      pathKey,
      pathLabel,
      hasPathProfile,
      hasSiteProfile,
      siteProfileActive: true,
    };
  }
  return {
    settings: globalSettings,
    scope: 'global',
    host,
    pathKey,
    pathLabel,
    hasPathProfile,
    hasSiteProfile,
    siteProfileActive: false,
  };
}

async function getSessions(withMeta = false) {
  if (!(await hasOffscreen())) return [];
  try {
    const res = await toOffscreen({ type: 'poll' });
    const list = Array.isArray(res?.sessions) ? res.sessions : [];
    if (!withMeta || list.length === 0) return list;
    return await Promise.all(list.map(async (s) => ({
      ...s,
      ...(await getTabMeta(s.tabId)),
    })));
  } catch {
    return [];
  }
}

async function pushEffectiveSettingsToMatchingSessions(filterFn) {
  if (!(await hasOffscreen())) return;
  const sessions = await getSessions(true);
  if (!sessions.length) return;
  for (const s of sessions) {
    if (filterFn && !filterFn(s)) continue;
    const eff = await getEffectiveSettings(s.url || s.host);
    await toOffscreen({ type: 'settings', settings: eff.settings, tabIds: [s.tabId] }).catch(() => {});
  }
}

async function saveSettings(partial, urlOrHost = '') {
  const { host, pathKey, pathLabel } = parseUrlScopes(urlOrHost);
  const [siteProfiles, pathProfiles] = await Promise.all([
    getSiteProfiles(true),
    getPathProfiles(true),
  ]);

  if (pathKey && pathProfiles[pathKey]) {
    const next = normalizeSettings({ ...pathProfiles[pathKey], ...partial });
    pathProfiles[pathKey] = next;
    cachedPathProfiles = pathProfiles;
    await chrome.storage.local.set({ pathProfiles });
    await pushEffectiveSettingsToMatchingSessions((s) => s.pathKey === pathKey);
    return {
      settings: next,
      scope: 'path',
      host,
      pathKey,
      pathLabel,
      hasPathProfile: true,
      hasSiteProfile: !!(host && siteProfiles[host]),
      siteProfileActive: true,
    };
  }

  if (host && siteProfiles[host]) {
    const next = normalizeSettings({ ...siteProfiles[host], ...partial });
    siteProfiles[host] = next;
    cachedSiteProfiles = siteProfiles;
    await chrome.storage.local.set({ siteProfiles });
    await pushEffectiveSettingsToMatchingSessions((s) => s.host === host && !(s.pathKey && pathProfiles[s.pathKey]));
    return {
      settings: next,
      scope: 'site',
      host,
      pathKey,
      pathLabel,
      hasPathProfile: false,
      hasSiteProfile: true,
      siteProfileActive: true,
    };
  }

  const current = await getSettings(true);
  const next = normalizeSettings({ ...current, ...partial });
  cachedSettings = next;
  await chrome.storage.local.set({ settings: next, settingsVersion: SETTINGS_VERSION });
  await pushEffectiveSettingsToMatchingSessions((s) => (
    !(s.pathKey && pathProfiles[s.pathKey]) && !(s.host && siteProfiles[s.host])
  ));
  return {
    settings: next,
    scope: 'global',
    host,
    pathKey,
    pathLabel,
    hasPathProfile: false,
    hasSiteProfile: false,
    siteProfileActive: false,
  };
}

async function setProfileScope(urlOrHost, targetScope, snapshot) {
  const { host, pathKey } = parseUrlScopes(urlOrHost);
  const [siteProfiles, pathProfiles] = await Promise.all([
    getSiteProfiles(true),
    getPathProfiles(true),
  ]);

  if (targetScope === 'path') {
    if (!pathKey) throw new Error('This page does not have a specific channel or path.');
    if (!pathProfiles[pathKey]) {
      const base = snapshot || (await getEffectiveSettings(urlOrHost)).settings;
      pathProfiles[pathKey] = normalizeSettings(base);
      cachedPathProfiles = pathProfiles;
      await chrome.storage.local.set({ pathProfiles });
    }
    await pushEffectiveSettingsToMatchingSessions((s) => s.pathKey === pathKey);
    return getEffectiveSettings(urlOrHost);
  }

  if (targetScope === 'site') {
    if (!host) throw new Error('This page does not have a site hostname for a profile.');
    if (pathKey && pathProfiles[pathKey]) {
      delete pathProfiles[pathKey];
      cachedPathProfiles = pathProfiles;
      await chrome.storage.local.set({ pathProfiles });
    }
    if (!siteProfiles[host]) {
      const base = snapshot || (await getSettings(true));
      siteProfiles[host] = normalizeSettings(base);
      cachedSiteProfiles = siteProfiles;
      await chrome.storage.local.set({ siteProfiles });
    }
    await pushEffectiveSettingsToMatchingSessions((s) => s.host === host);
    return getEffectiveSettings(urlOrHost);
  }

  // targetScope === 'global': clear channel override (if any) and site override (if any).
  let changedPath = false;
  let changedSite = false;
  if (pathKey && pathProfiles[pathKey]) {
    delete pathProfiles[pathKey];
    cachedPathProfiles = pathProfiles;
    changedPath = true;
  }
  if (host && siteProfiles[host]) {
    delete siteProfiles[host];
    cachedSiteProfiles = siteProfiles;
    changedSite = true;
  }
  const updates = {};
  if (changedPath) updates.pathProfiles = pathProfiles;
  if (changedSite) updates.siteProfiles = siteProfiles;
  if (Object.keys(updates).length) await chrome.storage.local.set(updates);
  await pushEffectiveSettingsToMatchingSessions((s) => !host || s.host === host);
  return getEffectiveSettings(urlOrHost);
}

async function saveCustomPreset(name, snapshot) {
  const cleanName = String(name || '').trim().slice(0, 24);
  if (!cleanName) throw new Error('Enter a preset name first.');
  const presets = await getCustomPresets(true);
  const id = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `preset-${Date.now()}`;
  const normalized = normalizeSettings(snapshot || (await getSettings(true)));
  const idx = presets.findIndex((p) => p.id === id);
  const next = [...presets];
  if (idx >= 0) {
    next[idx] = { id, name: cleanName, settings: normalized };
  } else {
    if (next.length >= MAX_CUSTOM_PRESETS) next.shift();
    next.push({ id, name: cleanName, settings: normalized });
  }
  cachedCustomPresets = next;
  await chrome.storage.local.set({ customPresets: next });
  return next;
}

async function deleteCustomPreset(id) {
  const presets = await getCustomPresets(true);
  const next = presets.filter((p) => p.id !== id);
  cachedCustomPresets = next;
  await chrome.storage.local.set({ customPresets: next });
  return next;
}

async function setBadge(tabId, on, label = 'ON') {
  try {
    if (!on) {
      await chrome.action.setBadgeText({ tabId, text: '' });
      return;
    }
    const bg = label === 'ON' ? BADGE_ON : label === 'A/B' ? BADGE_BYPASS : BADGE_ERR;
    const fg = label === 'ON' ? BADGE_ON_TEXT : label === 'A/B' ? BADGE_BYPASS_TEXT : '#FFFFFF';
    await chrome.action.setBadgeBackgroundColor({ tabId, color: bg });
    if (chrome.action.setBadgeTextColor) {
      await chrome.action.setBadgeTextColor({ tabId, color: fg });
    }
    await chrome.action.setBadgeText({ tabId, text: label });
  } catch {
    // Tab disappeared while we were updating it.
  }
}

async function refreshBadges() {
  const sessions = await getSessions();
  await Promise.all(sessions.map((s) => setBadge(s.tabId, true, s.bypassed ? 'A/B' : 'ON')));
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

    const meta = await getTabMeta(tabId);
    const { settings } = await getEffectiveSettings(meta.url || meta.host);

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
        settings,
      });
    } catch (err) {
      if (startsInFlight <= 1) await closeOffscreenIfIdle(true).catch(() => {});
      throw err;
    }
    if (res?.error) {
      if (startsInFlight <= 1) await closeOffscreenIfIdle(true).catch(() => {});
      throw new Error(res.error);
    }
    await setBadge(tabId, true, 'ON');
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

async function setBypassTab(tabId, bypassed) {
  if (!(await hasOffscreen())) throw new Error('No active session for that tab');
  const res = await toOffscreen({ type: 'bypass', tabId, bypassed: !!bypassed });
  if (res?.error) throw new Error(res.error);
  await setBadge(tabId, true, res.bypassed ? 'A/B' : 'ON');
  return { ok: true, bypassed: !!res.bypassed };
}

async function runAutoTuneTab(tabId, urlOrHost, durationMs, adaptive = false) {
  if (!(await hasOffscreen())) throw new Error('Start filtering on this tab before running Auto-tune.');
  const meta = await getTabMeta(tabId);
  const scopeUrl = urlOrHost || meta.url || meta.host;
  const before = await getEffectiveSettings(scopeUrl);
  await setBadge(tabId, true, 'ON');

  const res = await toOffscreen({ type: 'auto-tune', tabId, durationMs, adaptive: !!adaptive });
  if (res?.error) throw new Error(res.error);
  if (!res?.ok) return res;

  const saved = await saveSettings(res.settings, scopeUrl);
  return {
    ok: true,
    settings: saved.settings,
    previousSettings: before.settings,
    tags: res.tags || [],
    metrics: res.metrics || null,
    scope: saved.scope,
  };
}

async function focusTab(tabId) {
  const t = await chrome.tabs.update(tabId, { active: true });
  if (t?.windowId !== undefined) {
    await chrome.windows.update(t.windowId, { focused: true }).catch(() => {});
  }
  return { ok: true };
}

async function handle(msg) {
  switch (msg.type) {
    case 'poll': {
      const scopeUrl = msg.url || msg.host || '';
      const [sessions, eff, customPresets] = await Promise.all([
        getSessions(true),
        getEffectiveSettings(scopeUrl),
        getCustomPresets(),
      ]);
      return {
        ok: true,
        sessions,
        ...eff,
        customPresets,
      };
    }
    case 'start':
      await startTab(msg.tabId, msg.streamId);
      return { ok: true };
    case 'stop':
      await stopTab(msg.tabId);
      return { ok: true };
    case 'stop-all':
      return stopAll();
    case 'bypass':
      return setBypassTab(msg.tabId, msg.bypassed);
    case 'auto-tune':
      return runAutoTuneTab(msg.tabId, msg.url || msg.host || '', msg.durationMs, msg.adaptive);
    case 'focus-tab':
      return focusTab(msg.tabId);
    case 'settings': {
      const res = await saveSettings(msg.settings || {}, msg.url || msg.host || '');
      return { ok: true, ...res };
    }
    case 'profile-scope': {
      const res = await setProfileScope(msg.url || msg.host || '', msg.scope || 'global', msg.settings);
      return { ok: true, ...res };
    }
    case 'site-profile': {
      // Backwards-compatible alias for whole-site toggle
      const scope = msg.enabled ? 'site' : 'global';
      const res = await setProfileScope(msg.url || msg.host || '', scope, msg.settings);
      return { ok: true, ...res };
    }
    case 'save-preset': {
      const customPresets = await saveCustomPreset(msg.name, msg.settings);
      return { ok: true, customPresets };
    }
    case 'delete-preset': {
      const customPresets = await deleteCustomPreset(msg.id);
      return { ok: true, customPresets };
    }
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

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.settings) cachedSettings = null;
  if (changes.siteProfiles) cachedSiteProfiles = null;
  if (changes.pathProfiles) cachedPathProfiles = null;
  if (changes.customPresets) cachedCustomPresets = null;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  stopTab(tabId).catch(() => {});
});

// Badge text is tied to the tab's document; capture survives same-tab navigation
// (including SPA route switches like twitch.tv/streamerA -> twitch.tv/streamerB),
// so restore the badge and live-apply any matching channel/site profile.
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!changeInfo.url && changeInfo.status !== 'loading' && changeInfo.status !== 'complete') return;
  const session = (await getSessions()).find((s) => s.tabId === tabId);
  if (!session) return;
  setBadge(tabId, true, session.bypassed ? 'A/B' : 'ON');
  const nextUrl = changeInfo.url || tab?.url || '';
  if (changeInfo.url && nextUrl) {
    const eff = await getEffectiveSettings(nextUrl);
    await toOffscreen({ type: 'settings', settings: eff.settings, tabIds: [tabId] }).catch(() => {});
  }
});

chrome.runtime.onInstalled.addListener(() => {
  getSettings(true).then(refreshBadges).catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  refreshBadges().catch(() => {});
});

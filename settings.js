// Shared settings model. Imported by the service worker, popup, offscreen engine and tests.

export const AI_MODELS = Object.freeze({
  studio: Object.freeze({
    id: 'studio',
    label: 'Studio AI',
    hint: 'DPDFNet-2 · 48 kHz',
  }),
  lite: Object.freeze({
    id: 'lite',
    label: 'Lite AI',
    hint: 'FastEnhancer · low CPU',
  }),
});

export const PRESETS = Object.freeze({
  speech: Object.freeze({
    label: 'Speech only',
    hint: 'Max cut',
    removal: 100,
    cleanup: true,
  }),
  balanced: Object.freeze({
    label: 'Balanced',
    hint: 'Pulled back',
    removal: 85,
    cleanup: false,
  }),
  light: Object.freeze({
    label: 'Light touch',
    hint: 'Ambience',
    removal: 65,
    cleanup: false,
  }),
});

export const DEFAULTS = Object.freeze({
  aiModel: 'studio', // 'studio' (DPDFNet-2 48 kHz HR) or 'lite' (FastEnhancer_S)
  postFilter: 75, // 0–100 % Studio AI perceptual spectral post-filter (polishes noise/fan/music floor)
  deReverb: 0, // 0–100 % Studio AI spectral late-reverb tail reduction (0 = off)
  lowLatency: false, // 24 ms prefill buffer instead of 48 ms for tighter lip-sync
  removal: 100, // 0–100: how much of the speech-isolated signal replaces the original mix
  cleanup: true, // optional GTCRN second pass: removes lingering speech-like music
  clickGuard: true, // look-ahead transient ducker: softens keyboard, mouse and other clicks
  autoLevel: false, // speech-gated AGC / Night mode: smooths quiet vs loud volume swings
  boost: 100, // 0–200 % output gain (0 mutes, 100 is the midpoint)
  stereoAmbience: true, // preserve stereo width of the dry mix below 100 % Music removal
  warmthDb: 0, // −4…+6 dB vocal body EQ around 180 Hz
  clarityDb: 2.5, // 0–8 dB presence lift around 3 kHz
  deEsser: 0, // 0–100 % dynamic sibilance control around 6.8 kHz (0 = off; 100 % = up to 12 dB cut)
  lowCutHz: 80, // 40–240 Hz high-pass: trims rumble/bass strings, at the cost of voice warmth
  cleanupAmount: 100, // 0–100 % blend of the GTCRN second pass (when cleanup is on)
  clickGuardSensitivity: 3.5, // 2.8–5.0 × over the 40 ms level before a transient triggers
  clickGuardStrength: 100, // 0–150 % of the 26 dB click duck (150 % caps at 36 dB)
  gateStrength: 0, // 0–100 % residual gate depth (0 = off; 100 % = up to 24 dB below threshold)
  gateThresholdDb: -55, // −75…−30 dBFS: level under which the residual gate works
});

export const LIMITS = Object.freeze({
  postFilter: Object.freeze({ min: 0, max: 100 }),
  deReverb: Object.freeze({ min: 0, max: 100 }),
  removal: Object.freeze({ min: 0, max: 100 }),
  boost: Object.freeze({ min: 0, max: 200 }),
  warmthDb: Object.freeze({ min: -4, max: 6 }),
  clarityDb: Object.freeze({ min: 0, max: 8 }),
  deEsser: Object.freeze({ min: 0, max: 100 }),
  lowCutHz: Object.freeze({ min: 40, max: 240 }),
  cleanupAmount: Object.freeze({ min: 0, max: 100 }),
  clickGuardSensitivity: Object.freeze({ min: 2.8, max: 5.0 }),
  clickGuardStrength: Object.freeze({ min: 0, max: 150 }),
  gateStrength: Object.freeze({ min: 0, max: 100 }),
  gateThresholdDb: Object.freeze({ min: -75, max: -30 }),
});

// Bumped when stored defaults need migrating.
//  v3 (ClearStream 1.2): "cleanup" became a GTCRN second speech pass, on by
//     default; older RNNoise-era values are reset once (cleanup=true, clarity
//     refreshed), keeping the user's removal and boost.
//  v4 (ClearStream 1.3): adds the click guard, on by default. v3 profiles get
//     clickGuard=true while their explicit cleanup/clarity choices are kept.
//  v5 (ClearStream 1.4): adds advanced tuning fields (low cut, cleanup blend,
//     click-guard sensitivity/strength, residual gate). Existing choices are
//     kept; the new fields start at their documented defaults.
//  v6 (ClearStream 2.0): upgrades the primary speech engine to Studio AI
//     (DPDFNet-2 48 kHz HR + perceptual post-filter), keeping all existing
//     user tuning and offering Lite AI (FastEnhancer) as an option.
//  v7 (ClearStream 2.2): adds stereo dry-mix preservation (on by default),
//     vocal warmth EQ and dynamic de-esser (both neutral/off by default).
//  v8 (ClearStream 2.4): adds spectral de-reverb, low-latency buffer mode, and
//     speech-gated auto-leveler (all neutral/off by default).
export const SETTINGS_VERSION = 8;

export const MAX_CUSTOM_PRESETS = 8;

const clamp = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

export function normalizeSettings(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const aiModel = src.aiModel === 'lite' || src.aiModel === 'studio' ? src.aiModel : DEFAULTS.aiModel;
  return {
    aiModel,
    postFilter: Math.round(clamp(src.postFilter, LIMITS.postFilter.min, LIMITS.postFilter.max, DEFAULTS.postFilter)),
    deReverb: Math.round(clamp(src.deReverb, LIMITS.deReverb.min, LIMITS.deReverb.max, DEFAULTS.deReverb)),
    lowLatency: typeof src.lowLatency === 'boolean' ? src.lowLatency : DEFAULTS.lowLatency,
    removal: Math.round(clamp(src.removal, LIMITS.removal.min, LIMITS.removal.max, DEFAULTS.removal)),
    cleanup: typeof src.cleanup === 'boolean' ? src.cleanup : DEFAULTS.cleanup,
    clickGuard: typeof src.clickGuard === 'boolean' ? src.clickGuard : DEFAULTS.clickGuard,
    autoLevel: typeof src.autoLevel === 'boolean' ? src.autoLevel : DEFAULTS.autoLevel,
    boost: Math.round(clamp(src.boost, LIMITS.boost.min, LIMITS.boost.max, DEFAULTS.boost) / 5) * 5,
    stereoAmbience: typeof src.stereoAmbience === 'boolean' ? src.stereoAmbience : DEFAULTS.stereoAmbience,
    warmthDb: Math.round(clamp(src.warmthDb, LIMITS.warmthDb.min, LIMITS.warmthDb.max, DEFAULTS.warmthDb) * 2) / 2,
    clarityDb: Math.round(clamp(src.clarityDb, LIMITS.clarityDb.min, LIMITS.clarityDb.max, DEFAULTS.clarityDb) * 10) / 10,
    deEsser: Math.round(clamp(src.deEsser, LIMITS.deEsser.min, LIMITS.deEsser.max, DEFAULTS.deEsser)),
    lowCutHz: Math.round(clamp(src.lowCutHz, LIMITS.lowCutHz.min, LIMITS.lowCutHz.max, DEFAULTS.lowCutHz)),
    cleanupAmount: Math.round(clamp(src.cleanupAmount, LIMITS.cleanupAmount.min, LIMITS.cleanupAmount.max, DEFAULTS.cleanupAmount)),
    clickGuardSensitivity: Math.round(clamp(src.clickGuardSensitivity, LIMITS.clickGuardSensitivity.min, LIMITS.clickGuardSensitivity.max, DEFAULTS.clickGuardSensitivity) * 10) / 10,
    clickGuardStrength: Math.round(clamp(src.clickGuardStrength, LIMITS.clickGuardStrength.min, LIMITS.clickGuardStrength.max, DEFAULTS.clickGuardStrength)),
    gateStrength: Math.round(clamp(src.gateStrength, LIMITS.gateStrength.min, LIMITS.gateStrength.max, DEFAULTS.gateStrength)),
    gateThresholdDb: Math.round(clamp(src.gateThresholdDb, LIMITS.gateThresholdDb.min, LIMITS.gateThresholdDb.max, DEFAULTS.gateThresholdDb)),
  };
}

const TWITCH_NON_CHANNEL = new Set([
  'directory', 'downloads', 'jobs', 'p', 'settings', 'subscriptions',
  'inventory', 'drops', 'wallet', 'search', 'following', 'browse', 'turbo',
]);
const KICK_NON_CHANNEL = new Set([
  'browse', 'categories', 'following', 'search', 'dashboard', 'settings',
  'transactions', 'terms', 'privacy', 'community-guidelines',
]);
const X_NON_USER = new Set([
  'home', 'explore', 'notifications', 'messages', 'search', 'settings', 'i', 'compose',
]);

export function normalizeHostname(urlOrHost = '') {
  if (!urlOrHost || typeof urlOrHost !== 'string') return '';
  try {
    const u = urlOrHost.includes('://') ? new URL(urlOrHost) : new URL(`https://${urlOrHost}`);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    let host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'm.twitch.tv') host = 'twitch.tv';
    if (host === 'm.youtube.com' || host === 'youtu.be') host = 'youtube.com';
    return host;
  } catch {
    return '';
  }
}

/**
 * Derive both whole-site (`host`) and channel/path (`pathKey`) profile scopes
 * from a tab URL with zero page access / zero extra permissions.
 *  - twitch.tv/shroud/videos  -> host: "twitch.tv", pathKey: "twitch.tv/shroud"
 *  - kick.com/xqc             -> host: "kick.com",  pathKey: "kick.com/xqc"
 *  - youtube.com/@channel/... -> host: "youtube.com", pathKey: "youtube.com/@channel"
 *  - youtube.com/watch?v=ID   -> host: "youtube.com", pathKey: "youtube.com/watch?v=ID"
 *  - general sites            -> host + first 1–2 path segments
 */
export function parseUrlScopes(url = '') {
  if (!url || typeof url !== 'string') return { host: '', pathKey: '', pathLabel: '' };
  let u;
  try {
    u = url.includes('://') ? new URL(url) : new URL(`https://${url}`);
  } catch {
    return { host: '', pathKey: '', pathLabel: '' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { host: '', pathKey: '', pathLabel: '' };
  }
  const rawHost = u.hostname.toLowerCase().replace(/^www\./, '');
  const host = rawHost === 'm.twitch.tv'
    ? 'twitch.tv'
    : (rawHost === 'm.youtube.com' || rawHost === 'youtu.be')
      ? 'youtube.com'
      : rawHost;
  const segs = u.pathname.split('/').filter(Boolean);

  if (rawHost === 'youtu.be' && segs[0]) {
    const vid = segs[0].slice(0, 20);
    return { host, pathKey: `youtube.com/watch?v=${vid}`, pathLabel: `video ${vid.slice(0, 11)}` };
  }

  if (host === 'twitch.tv') {
    const first = (segs[0] || '').toLowerCase();
    if (!first || TWITCH_NON_CHANNEL.has(first)) return { host, pathKey: '', pathLabel: '' };
    if (first === 'videos' && segs[1]) {
      const id = segs[1].toLowerCase();
      return { host, pathKey: `twitch.tv/videos/${id}`, pathLabel: `twitch.tv/videos/${id}` };
    }
    return { host, pathKey: `twitch.tv/${first}`, pathLabel: `twitch.tv/${first}` };
  }

  if (host === 'kick.com') {
    const first = (segs[0] || '').toLowerCase();
    if (!first || KICK_NON_CHANNEL.has(first)) return { host, pathKey: '', pathLabel: '' };
    return { host, pathKey: `kick.com/${first}`, pathLabel: `kick.com/${first}` };
  }

  if (host === 'youtube.com') {
    const first = segs[0] || '';
    const firstLow = first.toLowerCase();
    if (first.startsWith('@') && first.length > 1) {
      return { host, pathKey: `youtube.com/${firstLow}`, pathLabel: `youtube.com/${firstLow}` };
    }
    if ((firstLow === 'channel' || firstLow === 'c' || firstLow === 'user') && segs[1]) {
      const id = segs[1].toLowerCase();
      return { host, pathKey: `youtube.com/${firstLow}/${id}`, pathLabel: `youtube.com/${firstLow}/${id}` };
    }
    if (firstLow === 'watch') {
      const v = (u.searchParams.get('v') || '').trim();
      if (v) return { host, pathKey: `youtube.com/watch?v=${v}`, pathLabel: `youtube.com/watch?v=${v.slice(0, 11)}` };
      return { host, pathKey: '', pathLabel: '' };
    }
    if ((firstLow === 'live' || firstLow === 'shorts') && segs[1]) {
      const id = segs[1];
      return { host, pathKey: `youtube.com/${firstLow}/${id}`, pathLabel: `youtube.com/${firstLow}/${id.slice(0, 11)}` };
    }
    return { host, pathKey: '', pathLabel: '' };
  }

  if (host === 'x.com' || host === 'twitter.com') {
    const first = (segs[0] || '').toLowerCase();
    if (!first || X_NON_USER.has(first)) return { host, pathKey: '', pathLabel: '' };
    return { host, pathKey: `${host}/${first}`, pathLabel: `${host}/${first}` };
  }

  if (segs.length === 0) return { host, pathKey: '', pathLabel: '' };
  const cleanPath = segs.slice(0, 2).map((s) => s.toLowerCase()).join('/');
  const pathKey = `${host}/${cleanPath}`;
  return { host, pathKey, pathLabel: pathKey };
}

export function normalizeCustomPresets(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name || '').trim().slice(0, 24);
    const id = String(item.id || '').trim() || name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    if (!name || !id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name, settings: normalizeSettings(item.settings) });
    if (out.length >= MAX_CUSTOM_PRESETS) break;
  }
  return out;
}

export function normalizeSiteProfiles(map) {
  if (!map || typeof map !== 'object') return {};
  const out = {};
  for (const [rawHost, rawSettings] of Object.entries(map)) {
    const host = normalizeHostname(rawHost);
    if (!host) continue;
    out[host] = normalizeSettings(rawSettings);
  }
  return out;
}

export function normalizePathProfiles(map) {
  if (!map || typeof map !== 'object') return {};
  const out = {};
  for (const [rawKey, rawSettings] of Object.entries(map)) {
    const { pathKey } = parseUrlScopes(rawKey);
    if (!pathKey) continue;
    out[pathKey] = normalizeSettings(rawSettings);
  }
  return out;
}

/** Which preset chip matches these values, or 'custom'. */
export function presetFor(settings) {
  const s = normalizeSettings(settings);
  for (const [id, preset] of Object.entries(PRESETS)) {
    if (preset.removal === s.removal && preset.cleanup === s.cleanup) return id;
  }
  return 'custom';
}

/**
 * Normalize stored settings and apply the one-time migrations to the current
 * version. v1.0/v1.1 → v1.2 resets "cleanup" to the GTCRN second pass and
 * refreshes clarity once; v1.2 → v1.3 turns the click guard on once while
 * keeping an explicit cleanup choice; v1.3 → v1.4 fills in advanced tuning
 * defaults; v1.4 → v2.0 activates Studio AI (DPDFNet-2 48 kHz) + perceptual
 * post-filter while keeping every existing choice intact.
 */
export function upgradeSettings(stored, version) {
  const current = normalizeSettings({ ...DEFAULTS, ...(stored || {}) });
  const known = Number.isFinite(version);
  const migrated = !known || version < SETTINGS_VERSION;
  let settings = current;
  if (!known || version < 3) {
    settings = normalizeSettings({ ...current, cleanup: true, clarityDb: DEFAULTS.clarityDb, clickGuard: true });
  } else if (version < 4) {
    settings = normalizeSettings({ ...current, clickGuard: true });
  }
  return { settings, version: SETTINGS_VERSION, migrated };
}

export function applyPreset(id) {
  const preset = PRESETS[id];
  if (!preset) throw new Error(`Unknown preset: ${id}`);
  return {
    removal: preset.removal,
    cleanup: preset.cleanup,
  };
}

export function removalLabel(value) {
  const n = Number(value);
  if (n <= 0) return 'Off';
  if (n >= 97) return 'Maximum';
  if (n >= 82) return 'Strong';
  if (n >= 68) return 'Moderate';
  if (n >= 30) return 'Light';
  return 'Subtle';
}

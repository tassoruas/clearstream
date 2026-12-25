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
  removal: 100, // 0–100: how much of the speech-isolated signal replaces the original mix
  cleanup: true, // optional GTCRN second pass: removes lingering speech-like music
  clickGuard: true, // look-ahead transient ducker: softens keyboard, mouse and other clicks
  boost: 100, // 0–200 % output gain (0 mutes, 100 is the midpoint)
  clarityDb: 2.5, // 0–8 dB presence lift around 3 kHz
  lowCutHz: 80, // 40–240 Hz high-pass: trims rumble/bass strings, at the cost of voice warmth
  cleanupAmount: 100, // 0–100 % blend of the GTCRN second pass (when cleanup is on)
  clickGuardSensitivity: 3.5, // 2.8–5.0 × over the 40 ms level before a transient triggers
  clickGuardStrength: 100, // 0–150 % of the 26 dB click duck (150 % caps at 36 dB)
  gateStrength: 0, // 0–100 % residual gate depth (0 = off; 100 % = up to 24 dB below threshold)
  gateThresholdDb: -55, // −75…−30 dBFS: level under which the residual gate works
});

export const LIMITS = Object.freeze({
  postFilter: Object.freeze({ min: 0, max: 100 }),
  removal: Object.freeze({ min: 0, max: 100 }),
  boost: Object.freeze({ min: 0, max: 200 }),
  clarityDb: Object.freeze({ min: 0, max: 8 }),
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
export const SETTINGS_VERSION = 6;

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
    removal: Math.round(clamp(src.removal, LIMITS.removal.min, LIMITS.removal.max, DEFAULTS.removal)),
    cleanup: typeof src.cleanup === 'boolean' ? src.cleanup : DEFAULTS.cleanup,
    clickGuard: typeof src.clickGuard === 'boolean' ? src.clickGuard : DEFAULTS.clickGuard,
    boost: Math.round(clamp(src.boost, LIMITS.boost.min, LIMITS.boost.max, DEFAULTS.boost) / 5) * 5,
    clarityDb: Math.round(clamp(src.clarityDb, LIMITS.clarityDb.min, LIMITS.clarityDb.max, DEFAULTS.clarityDb) * 10) / 10,
    lowCutHz: Math.round(clamp(src.lowCutHz, LIMITS.lowCutHz.min, LIMITS.lowCutHz.max, DEFAULTS.lowCutHz)),
    cleanupAmount: Math.round(clamp(src.cleanupAmount, LIMITS.cleanupAmount.min, LIMITS.cleanupAmount.max, DEFAULTS.cleanupAmount)),
    clickGuardSensitivity: Math.round(clamp(src.clickGuardSensitivity, LIMITS.clickGuardSensitivity.min, LIMITS.clickGuardSensitivity.max, DEFAULTS.clickGuardSensitivity) * 10) / 10,
    clickGuardStrength: Math.round(clamp(src.clickGuardStrength, LIMITS.clickGuardStrength.min, LIMITS.clickGuardStrength.max, DEFAULTS.clickGuardStrength)),
    gateStrength: Math.round(clamp(src.gateStrength, LIMITS.gateStrength.min, LIMITS.gateStrength.max, DEFAULTS.gateStrength)),
    gateThresholdDb: Math.round(clamp(src.gateThresholdDb, LIMITS.gateThresholdDb.min, LIMITS.gateThresholdDb.max, DEFAULTS.gateThresholdDb)),
  };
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

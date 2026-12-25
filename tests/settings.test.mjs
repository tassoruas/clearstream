// Pure unit checks for settings normalization + the v1.0/v1.1 → v1.2 → v1.3 → v1.4 migrations.
import assert from 'node:assert/strict';
import {
  DEFAULTS,
  SETTINGS_VERSION,
  normalizeSettings,
  presetFor,
  applyPreset,
  upgradeSettings,
} from '../settings.js';

// A v1.0 store: no settingsVersion, old cleanup=true and clarityDb=3.
const v1 = upgradeSettings({ removal: 90, cleanup: true, boost: 115, clarityDb: 3 }, undefined);
assert.equal(v1.migrated, true);
assert.equal(v1.settings.cleanup, true, 'v1.2 default (GTCRN second pass) is on');
assert.equal(v1.settings.clickGuard, true, 'v1.3 default click guard is on');
assert.equal(v1.settings.clarityDb, DEFAULTS.clarityDb, 'migration refreshes presence lift');
assert.equal(v1.settings.removal, 90, 'migration keeps removal');
assert.equal(v1.settings.boost, 115, 'migration keeps boost');
assert.equal(v1.settings.lowCutHz, DEFAULTS.lowCutHz, 'v1.4 advanced defaults are filled');
assert.equal(v1.version, SETTINGS_VERSION);

// A v1.1 store (version 2, cleanup=false from the RNNoise era) migrates to the new
// GTCRN second-pass default once, because "cleanup" now means a different stage.
const v11 = upgradeSettings({ removal: 80, cleanup: false, boost: 105, clarityDb: 2.5 }, 2);
assert.equal(v11.migrated, true);
assert.equal(v11.settings.cleanup, true, 'v1.1 cleanup=false migrates to GTCRN default on');
assert.equal(v11.settings.clickGuard, true, 'v1.3 click guard default on');
assert.equal(v11.settings.removal, 80);
assert.equal(v11.version, SETTINGS_VERSION);

// A v1.2 store (version 3) may have explicitly turned Extra cleanup off. The v1.3
// migration adds the click guard default without touching that cleanup choice.
const v12 = upgradeSettings({ removal: 85, cleanup: false, boost: 100, clarityDb: 2.5 }, 3);
assert.equal(v12.migrated, true);
assert.equal(v12.settings.cleanup, false, 'v1.2 explicit cleanup off is kept by the v1.3 migration');
assert.equal(v12.settings.clickGuard, true, 'v1.2 profile gets the click guard on');
assert.equal(v12.version, SETTINGS_VERSION);

// A v1.3 store (version 4) keeps every choice it had; v1.4 only adds the new
// advanced fields at their defaults.
const v13 = upgradeSettings({
  removal: 85, cleanup: false, clickGuard: false, boost: 120, clarityDb: 4,
  lowCutHz: 140, cleanupAmount: 60, clickGuardSensitivity: 3.1, clickGuardStrength: 80,
  gateStrength: 35, gateThresholdDb: -48,
}, 4);
assert.equal(v13.migrated, true);
assert.equal(v13.settings.cleanup, false);
assert.equal(v13.settings.clickGuard, false);
assert.equal(v13.settings.clarityDb, 4, 'v1.3 clarity choice survives');
assert.equal(v13.settings.boost, 120);
assert.equal(v13.version, SETTINGS_VERSION);

// A v1.3 profile without the advanced fields gets the documented defaults, not resets.
const v13Plain = upgradeSettings({ removal: 85, cleanup: false, clickGuard: true, boost: 100, clarityDb: 2.5 }, 4);
assert.equal(v13Plain.settings.lowCutHz, 80);
assert.equal(v13Plain.settings.cleanupAmount, 100);
assert.equal(v13Plain.settings.clickGuardSensitivity, 3.5);
assert.equal(v13Plain.settings.clickGuardStrength, 100);
assert.equal(v13Plain.settings.gateStrength, 0);
assert.equal(v13Plain.settings.gateThresholdDb, -55);

// A v1.4 store (version 5) keeps every tuning choice and upgrades cleanly to
// Studio AI (DPDFNet-2 48 kHz) with its default perceptual post-filter.
const v14 = upgradeSettings({
  removal: 85, cleanup: false, clickGuard: false, boost: 120, clarityDb: 4,
  lowCutHz: 140, cleanupAmount: 60, clickGuardSensitivity: 3.1, clickGuardStrength: 80,
  gateStrength: 35, gateThresholdDb: -48,
}, 5);
assert.equal(v14.migrated, true);
assert.equal(v14.settings.aiModel, 'studio', 'v2.0 upgrades primary engine to Studio AI');
assert.equal(v14.settings.postFilter, 75, 'v2.0 fills default perceptual post-filter');
assert.equal(v14.settings.cleanup, false, 'v1.4 cleanup choice survives');
assert.equal(v14.settings.clickGuard, false, 'v1.4 click guard choice survives');
assert.equal(v14.settings.lowCutHz, 140, 'v1.4 low cut choice survives');
assert.equal(v14.version, SETTINGS_VERSION);

// Once on the current version, explicit choices (including Lite AI) must survive.
const currentOff = upgradeSettings({ ...DEFAULTS, aiModel: 'lite', postFilter: 40, cleanup: false, clickGuard: false, gateStrength: 50 }, SETTINGS_VERSION);
assert.equal(currentOff.migrated, false);
assert.equal(currentOff.settings.aiModel, 'lite', 'explicit Lite AI selection is preserved');
assert.equal(currentOff.settings.postFilter, 40, 'explicit postFilter choice is preserved');
assert.equal(currentOff.settings.cleanup, false, 'explicit current-version cleanup off is preserved');
assert.equal(currentOff.settings.clickGuard, false, 'explicit current-version click guard off is preserved');
assert.equal(currentOff.settings.gateStrength, 50, 'current-version advanced tuning is preserved');

// A fresh profile normalizes to the documented defaults.
const fresh = upgradeSettings(undefined, SETTINGS_VERSION);
assert.equal(fresh.migrated, false);
assert.deepEqual(fresh.settings, normalizeSettings(DEFAULTS));
assert.equal(fresh.settings.aiModel, 'studio');
assert.equal(fresh.settings.postFilter, 75);
assert.equal(fresh.settings.cleanup, true);
assert.equal(fresh.settings.clickGuard, true);
assert.equal(fresh.settings.gateStrength, 0);

// Default preset is Speech only with cleanup on; other presets leave cleanup off.
// The AI engine, post-filter, click guard and advanced tuning are independent of the preset chips.
assert.equal(presetFor(DEFAULTS), 'speech');
assert.equal(presetFor(normalizeSettings({ ...DEFAULTS, removal: 80 })), 'custom');
assert.equal(presetFor(normalizeSettings({ ...DEFAULTS, aiModel: 'lite', postFilter: 0 })), 'speech');
assert.equal(presetFor(normalizeSettings({ ...DEFAULTS, clickGuard: false })), 'speech');
assert.equal(presetFor(normalizeSettings({ ...DEFAULTS, lowCutHz: 160, clarityDb: 6 })), 'speech');
assert.equal(applyPreset('speech').cleanup, true);
assert.equal(applyPreset('balanced').cleanup, false);
assert.equal(applyPreset('light').cleanup, false);
assert.equal(presetFor(applyPreset('balanced')), 'balanced');

// Bounds + rounding stay sane.
assert.equal(normalizeSettings({ removal: 0 }).removal, 0, 'removal allows 0%');
assert.equal(normalizeSettings({ removal: -25 }).removal, 0, 'negative removal clamps to 0%');
assert.deepEqual(normalizeSettings({
  aiModel: 'invalid', postFilter: 999,
  removal: 999, boost: -50, clarityDb: 99, lowCutHz: 999, cleanupAmount: -10,
  clickGuardSensitivity: 99, clickGuardStrength: 500, gateStrength: 500, gateThresholdDb: -999,
}), {
  aiModel: 'studio', postFilter: 100,
  removal: 100, cleanup: true, clickGuard: true, boost: 0, clarityDb: 8,
  lowCutHz: 240, cleanupAmount: 0, clickGuardSensitivity: 5, clickGuardStrength: 150,
  gateStrength: 100, gateThresholdDb: -75,
});

console.log('settings tests OK — v1–v2.0 migrations, Studio/Lite AI defaults, presets, bounds');

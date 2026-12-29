# Changelog

All notable changes to ClearStream are documented in this file.

This project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html):
- **Minor (`X.Y.0`)** — new features
- **Patch (`X.Y.Z`)** — bug fixes and tuning improvements

## [2.5.1] - 2026-12-28

### Fixed
- **Smarter, bleed-aware Auto-Tuner** ([auto-tuner.js](auto-tuner.js), [audio-engine.js](audio-engine.js)):
  - Rejects music-only or combat-only windows cleanly (`no-speech`) instead of falling back to silenced `-120 dB` bands and applying bogus EQ/Auto-level settings.
  - Uses adaptive listening (`3.0–6.5 s`) that finishes early once real sustained voice (`≥ 100 ms` runs) and background pauses are captured, or waits for a speaker to talk.
  - Temporarily probes at clean 100% isolation (with gate and AGC off) so starting Auto-tune from `Balanced`, `Light touch`, or a misconfigured gate measures true voice and residual bleed accurately.
  - Automatically upgrades `Lite AI` to `Studio AI` when loud music or bleed is detected and CPU headroom is healthy.
  - Targets both steady noise beds and intermittent loud-jazz/combat bleed bursts (`bleedP90Db`) with `Noise floor polish` at `100%`, bass/tail trim (`Low cut` / `De-Reverb`), and a gap-targeted Residual Gate safely below quiet speech.
  - Keeps `Auto-level` disabled when heavy bleed is present in pauses (preventing `+12 dB` amplification of leaked sounds) and compensates live `agcGainDb` to avoid double-counting.
- **Loud-jazz & bleed DSP polish:**
  - Deepened the `75–100%` zone of Studio AI's perceptual post-filter (`dpdfnet-worker.js`) and added sparse-bleed frame confidence damping for isolated harmonic whistles in pauses.
  - Added a `14 ms` syllable-tail hold to the Residual Gate (`residual-gate-worklet.js`) so stronger gate settings stay smooth on soft word endings.
  - Faster positive-boost idle return (`1.2 s`) in the Auto-Leveler (`auto-leveler-worklet.js`) during speech pauses.

## [2.5.0] - 2026-12-28

### Added
- **On-device Acoustic Auto-Tune:** One-click `Auto-tune` analyzes live pre/post 48 kHz spectral bands and telemetry on-device, automatically configuring voice isolation, EQ, De-esser, De-Reverb, Click Guard, Residual Gate, and loudness, with 1-click Undo.
- **3-tier Channel / Site / Global Profiles (zero new permissions):** Save dedicated settings per streamer/channel path (e.g., `twitch.tv/angormus`, `youtube.com/@channel`), per whole site, or globally — with automatic live switching when navigating SPAs (`chrome.tabs.onUpdated`).

## [2.4.0] - 2026-12-27

### Added
- **Instant A/B Compare:** Delay-matched bypass toggle (`Compare` button + clickable `LIVE` / `A/B` status pill and extension badge).
- **Speech-gated Auto-Leveler (Night Mode):** Dedicated AudioWorklet (`auto-leveler-worklet.js`) keeping quiet speakers and loud shouts at a consistent level without boosting silent pauses.
- **Spectral Room Echo Reduction (De-Reverb):** Late-reverb tail reducer inside Studio AI (`dpdfnet-worker.js`).
- **Low-Latency 24 ms Mode & Live CPU/Underrun Monitor:** Real-time worker load indicator with Lite AI fallback warning if Studio AI nears CPU budget.
- **Stereo Ambience around GTCRN:** Delay-matched Mid/Side preservation when `Extra cleanup` is enabled below 100% Music removal.
- **Per-site profiles, custom user presets, and interactive multi-tab switcher.**
- Refreshed `README.md` and popup/tuning screenshots in `docs/`.

## [2.3.0] - 2026-12-27

### Added
- **Click Guard v2** (`click-guard-worklet.js`):
  - Click-gated `40 ms` slow baseline for rapid mechanical keyboard typing bursts.
  - 4th-order `5.5 kHz` high-pass sidechain for catching clicks during active speech.
  - `950 Hz` LR4 flat-sum speech-aware split-band ducking that preserves vocal body while suppressing click crack.
  - `8 dB` proportional soft knee and `4 ms` look-ahead buffer.

## [2.2.0] - 2026-12-27

### Added
- **Warmth EQ (`180 Hz`)** and **Dynamic split-band De-esser** (`de-esser-worklet.js`).
- **Stereo dry-mix preservation** (sample-exact Mid/Side routing in both Studio AI and Lite AI workers).
- **Live DSP activity badges** (`Click`, `Gate`, `De-ess`, and `−X dB cut` reduction badge) in the popup and Advanced tuning view.

## [2.1.0] - 2026-12-27

### Added
- **Pinned live meters in Advanced tuning** so input/output levels and reduction remain visible while adjusting sliders.

## [2.0.0] - 2026-12-25

### Added
- Initial ClearStream v2 release: on-device 48 kHz **Studio AI** (DPDFNet-2) and **Lite AI** (FastEnhancer_S), optional **GTCRN** second pass, Click Guard, Residual Gate, Low-cut & Clarity EQ, Voice Boost, in-popup Advanced tuning, and 0–100% Music removal.

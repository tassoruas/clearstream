# ClearStream

**Hear the voice, not the noise.** A Chrome extension (Manifest V3) that
captures a tab's audio, strips out background music, clicks, fans, strings and
room noise in real time, and plays the speech back — entirely on your device.

| Inactive | Live |
| --- | --- |
| ![ClearStream popup, inactive](docs/popup-off.png) | ![ClearStream popup, live](docs/popup-live.png) |

## What it does

- **One-click speech isolation for any tab** — Twitch, YouTube, Kick, X, a
  local video, anything Chrome lets you capture.
- **Studio AI 48 kHz neural engine (default)** — powered by **DPDFNet-2
  48 kHz High-Res** (Dual-Path RNN + DeepFilterNet2) running locally in
  WebAssembly SIMD with a 4-hop phase-aligned **perceptual spectral
  post-filter** (*Noise floor polish*) and optional **spectral room echo
  reduction** (*de-reverb*). Preserves full-band 48 kHz voice naturalness while
  eliminating music, bowed strings, keyboard/mouse clicks, HVAC/fan hum, and
  room echo. An optional **Lite AI** (*FastEnhancer*) mode is available in
  **Advanced** (with automatic CPU/underrun monitoring), and an optional
  **GTCRN** second pass adds extra cleanup on top.
- **Click Guard v2** — a 4 ms look-ahead, speech-aware split-band transient
  suppressor that catches rapid keyboard typing bursts (click-gated baseline),
  mouse clicks mid-speech (5.5 kHz high-band sidechain + 950 Hz LR4 crossover),
  and sharp ticks with an 8 dB proportional soft knee.
- **Stereo dry-mix preservation** — keeps isolated speech phase-coherent mono
  while preserving the original stereo width of music & game ambience below
  100% Music removal (including when Extra cleanup is on).
- **Voice shaping & Night mode** — Low cut (40–240 Hz), Warmth (180 Hz),
  Clarity (3 kHz), dynamic split-band **De-esser** (6.8 kHz), speech-gated
  **Auto-level (Night mode)** AGC, Voice boost, gentle compression and a soft
  safety ceiling.
- **Instant A/B Compare & live diagnostics** — delay-matched **Compare**
  bypass button right on the meters (in both Main and Advanced), live
  `−X dB cut` reduction badge, live trigger badges for Click guard, Residual
  gate, De-esser and Auto-level, plus live CPU load readout.
- **On-device Auto-Tune** — listens to ~3.5 s of live stream audio locally
  and automatically dials in Extra cleanup, Noise floor polish, Low cut,
  Warmth, Clarity, De-esser, Room echo reduction, Click guard, Residual gate,
  and Voice boost / Auto-level, with a diagnosis summary and 1-click **Undo**.
- **3-tier Channel / Site / Global profiles + live SPA switching** — save
  independent tuning per Twitch/Kick/YouTube streamer (`twitch.tv/streamer`),
  per whole website (`twitch.tv`), or globally, plus up to 8 named custom
  presets. Switching streams in the same tab automatically switches profiles
  live with **zero extra permissions**.
- **Built for long stream sessions** — smooth start/stop fades, 48 ms standard
  or 24 ms **Low-latency** buffer cushion, live Studio ↔ Lite AI hot-swapping,
  and an interactive multi-tab switcher with per-tab Stop and click-to-focus.
- **No accounts, no servers, no network calls** for audio. Nothing is uploaded.

## Install

1. Open `chrome://extensions` in Chrome (116 or newer).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and select this folder
   (`C:\Users\tasso\Github\clearstream`).
4. Pin **ClearStream** to the toolbar if Chrome doesn't do it automatically.

Alternatively, extract `dist/clearstream-2.5.1.zip` and load that folder.

**Upgrading:** reload ClearStream on `chrome://extensions`. v2.0 upgrades the
primary isolator to **Studio AI (DPDFNet-2 48 kHz + perceptual post-filter)**
and keeps all of your existing music removal, voice boost, Extra cleanup,
Click guard and Advanced tuning choices intact. You can switch back to **Lite
AI (FastEnhancer)** at any time on the **Advanced** tuning page.

## Use

1. Open the stream and let its audio play.
2. Click the **ClearStream** toolbar icon and press **Start filtering** — or
   press **Alt+Shift+S** on the tab.
3. Chrome mutes the tab's raw audio while captured; ClearStream plays the
   filtered version in its place. The popup's **Original** and **Filtered**
   meters show what is going in and out.
4. Press **Stop** (or the shortcut again) to return to the tab's normal audio.

While filtering is running you can change any control and hear the effect live.
Settings are global and persist; each tab has an independent on/off session.

For finer control, press **Advanced** in the popup's Mode header. Every
advanced control stays right inside the extension popup (no separate tab) and
changes apply live to every filtered tab:

![ClearStream in-popup Advanced tuning](docs/tuning.png)

### Controls

| Control | What it does |
| --- | --- |
| **Speech only** (default) | 100% music removal + Extra cleanup (GTCRN second pass) + Click guard. Strongest cut. |
| **Balanced** | 85% removal, cleanup off. Pulls music back but keeps a little room. Click guard stays as you set it. |
| **Light touch** | 65% removal, cleanup off. Music is quieter but still present. Click guard stays as you set it. |
| **Music removal** | 0–100%. How much of the speech-isolated signal replaces the original mix. Moving it marks the mode **Custom**. |
| **Voice boost** | 0–200% output gain; 100% is the midpoint. 0 mutes. A soft safety ceiling prevents clipping. |
| **Extra cleanup** | GTCRN second speech pass, on by default. Removes speech-like music (cello/strings, quiet backing voices) that survives FastEnhancer; +1.5 dB makeup offsets the level it removes. Turn off for the lighter single-pass sound. |
| **Click guard** | On by default and independent of the modes. A 4 ms look-ahead split-band transient suppressor that softens keyboard, mouse and rapid-typing clicks (even mid-speech) with a proportional soft knee and speech-preserving crossover (−26 dB default duck). Turn off for the untouched transient response. |

Also fixed in the chain: gentle compression, and a −2.5 dB limiter followed by a
soft clip ceiling.

### Advanced tuning — what to reach for

| If you hear… | Adjust | Trade-off |
| --- | --- | --- |
| Echoey / hollow bare-room mic | **Room echo reduction** (0% → 40–80%, Studio AI) | Very high values can dry out natural room air. |
| Rumble, room boom or low cello/bass notes | **Low cut** (80 Hz default → 120–240 Hz) | Voice gets thinner as you raise it. |
| Thin or boxy voice | **Warmth** (−4 to +6 dB around 180 Hz) | Too much boost can sound boomy. |
| Speech feels dull or gets lost under effects | **Clarity** (2.5 dB default → 4–6 dB) | Too high makes “s”/“t” sounds sharp — pair with **De-esser**. |
| Harsh “s” / “sh” sibilance | **De-esser** (0% → 40–80%, dynamic 6.8 kHz cut) | Extreme settings can slightly soften crisp consonants. |
| Quiet streamer mixed with loud shouts/alerts | **Auto-level (Night mode)** (speech-gated AGC) | Smooths dynamic range; pauses are gated so noise isn't raised. |
| GTCRN leaves the voice muffled or eats quiet syllables | **Cleanup blend** (100% → 60–80%) | Less GTCRN means some strings/backing voices come back. |
| Mouse/keyboard ticks still pop through | **Click guard → Detection threshold** lower (3.5× → 2.8–3.2×) and/or **Ducking strength** higher (up to 150%, 36 dB cap) | Softer hard consonants at extremes. |
| Faint room tone, leftover bed or quiet voices in pauses | **Residual gate**: raise **Gate strength** slowly, then set **Threshold** just above the leftover level (start −55 dBFS) | Too high a threshold chops quiet speech tails. Off at 0%. |
| High CPU usage / audio crackles on older laptops | Switch to **Lite AI** (or turn **Low-latency mode** off) | Slightly less music suppression on dense mixes than Studio AI. |
| Want ClearStream to tune everything automatically | Press **Auto-tune** while LIVE (3.5 s local listen + 1-click Undo) | Needs active speech playing during the 3.5 s listen window. |
| Want different settings per streamer or website | **Profiles & presets** → pick **Global**, **Site** (`twitch.tv`), or **Channel** (`twitch.tv/streamer`), or save named **Presets** | Channel overrides take priority over Site, which overrides Global; switches live on SPA navigation. |

Advanced fields persist independently of the three mode chips; **Reset** in the
popup or **Reset all** in Advanced puts everything back to defaults.

## How it works

```
stereo tab audio ──▶ offscreen AudioContext (48 kHz)
  ├─▶ delay-matched bypass path (Instant A/B Compare) ─────────────────────────────────┐
  └─▶ low-cut high-pass (80 Hz default, 40–240)                                        │
        ─▶ Primary Neural Isolator (Mid mono speech + aligned stereo dry Side):        │
             • Studio AI: DPDFNet-2 48 kHz HR + post-filter + spectral de-reverb       │
             • Lite AI:   FastEnhancer_S WASM                                          │
        ├─▶ dry path (1 − blend) ────────────────────────────────────────┐             │
        ├─▶ GTCRN second pass (Mid) ─────────────────────────────────────┼─▶ afterIso  │
        └─▶ delay-matched stereo Side bypass around GTCRN ───────────────┘             │
      ─▶ Click Guard v2 (4 ms look-ahead, LR4 split-band) ─▶ Residual gate (optional)  │
      ─▶ Warmth EQ (180 Hz) ─▶ Clarity EQ (3 kHz) ─▶ Dynamic De-esser (6.8 kHz)        │
      ─▶ Speech-gated Auto-leveler (optional) ─▶ gentle compressor ─▶ Voice boost      │
      ─▶ limiter ─▶ soft ceiling ─▶ processed/bypass crossfade ────────────────────────┴─▶ fade in/out ─▶ speakers
  (plus silent pre/post meter taps + worklet/worker live telemetry)
```

- **Mono speech path, dual-mono output.** A streamer's voice is almost always
  centred, while music and panning live mostly in the stereo difference. The
  capture is down-mixed to mono *before* the enhancers and played to both ears.
  Running two independent chains per ear (v1.0) left different artifacts on L
  and R; the residual sounded phasey, warbly and sometimes pulsed side to side.
  The mono path removes that whole class of artifact and keeps the output
  coherent.
- **Two-stage speech isolation.** FastEnhancer alone is excellent on ordinary
  background music, but real streams exposed two leaks: bowed strings
  (violoncello) and quiet backing voices are harmonic and speech-like enough to
  pass the first model. v1.2 adds a **GTCRN** second speech pass by default
  (Extra cleanup). On 40 s of real Twitch audio it cut cello/backing-voice
  segments by a further **13–20 dB** (e.g. −38 dB → −59 dB) while clean speech
  stayed essentially untouched; a +1.5 dB makeup gain offsets the level GTCRN
  removes with the music.
- **Click guard after the isolators.** Speech enhancers are good at removing
  clicks in silence, but a keyboard or mouse click that lands alongside residual
  audio can still poke through as a sharp spike. v1.3 adds a tiny look-ahead
  transient ducker after the dry/cleanup merge. It compares a 2 ms RMS window
  with the recent 40 ms level; when the short window is more than 3.5× the
  baseline (about 11 dB) and above −50 dBFS, it ducks the output by up to 26 dB
  for 14 ms, then releases over 20 ms. A 10 ms look-ahead buffer means the gain
  is already down when the click reaches the output, and the 40 ms reference
  ignores steady ambience and voiced speech. It is always in the signal path
  (constant latency); the toggle only changes its gain envelope. The trigger
  threshold (2.8–5.0×) and ducking strength (0–150%, 26 dB default, 36 dB cap)
  are adjustable in **Advanced**. On a 35 s clip of the live stream this was
  tuned against, the defaults cut the prominent click clusters by **15–26 dB**
  (e.g. −26 dB → −52 dB) and lowered the real speech block by only **0.47 dB**.
- **Tunable stages for specific videos.** The low-cut high-pass moves between
  40–240 Hz (default 80 Hz) to trim rumble, room boom or low cello; clarity
  adds 0–8 dB of presence around 3 kHz (default 2.5 dB); and the GTCRN second
  pass can be blended 0–100% over FastEnhancer (default 100%, only when Extra
  cleanup is on), with the +1.5 dB makeup scaled by the blend. When even that
  leaves quiet material in pauses, an optional **residual gate** (default 0% =
  off) smoothly pushes down content below a chosen level (default −55 dBFS) by
  up to 24 dB with a 6 dB soft knee, closing in ~8 ms and reopening in ~40 ms.
- **No hard voice gate by default.** v1.0's two-pass RNNoise hard gate chopped
  active speech frames and fussed over music-only stretches, the main source of
  "weird" bubbling/robotic sounds. v1.2+ removes RNNoise entirely; GTCRN runs
  continuously and the dry/cleanup paths cross-fade, so the voice is never
  switched on/off. The click guard's short ducks are transient-only, not a
  speech VAD; the residual gate is optional and off at its default 0%.
- **Smooth edges and controls.** 48 ms of processed-audio prefill absorbs CPU
  scheduling hiccups from a busy game (underruns fade out over ~2 ms instead of
  snapping to silence); the master output fades in over 140 ms and fades out
  before capture stops; the Music-removal dry/wet mix ramps across hops; EQ,
  boost and cleanup cross-fades are all time-smoothed.
- **Manifest V3 service worker** (`background.js`) owns settings, the keyboard
  shortcut, per-tab badges, capture IDs and the offscreen document lifecycle.
  It never touches audio.
- **Popup** (`popup.js`) starts/stops capture, renders live meters and edits
  both main and **Advanced** tuning settings right inside the popup. When it
  closes, filtering continues.
- **Offscreen document** (`offscreen.js`) captures the tab with
  `chrome.tabCapture.getMediaStreamId` + `getUserMedia`, builds one
  `AudioContext` per filtered tab, and owns recording/diagnostic hooks used by
  the tests.
- **Audio engine** (`audio-engine.js`) wires the graph. FastEnhancer runs in a
  worker over SharedArrayBuffer ring buffers, bridged by an AudioWorklet; the
  vendored build is a standalone WASM module (no ONNX Runtime shipped).
  `click-guard-worklet.js` and `residual-gate-worklet.js` are ClearStream's own
  AudioWorklets for the transient ducker and optional downward expander;
  `gtcrn-worklet.js` + `gtcrn.wasm` are the vendored second pass.
- **Model** (`vendor/fastenhancer/fastenhancer_s.wasm`, ~1 MB, plus
  `vendor/gtcrn/gtcrn.wasm`, ~192 KB) processes 48 kHz audio in short hops via
  Web Audio worklets, so the graph stays at 48 kHz end to end.

Why these pieces: Chrome mutes a captured tab, so the extension must play the
processed audio itself; an offscreen document keeps that audio graph alive after
the popup closes; FastEnhancer is tiny, causal/streaming and aimed at separating
speech from non-speech content; GTCRN is an equally small 48 kHz speech enhancer
whose second pass catches the speech-like music FastEnhancer leaves behind.

## Verification

`npm test` runs five non-disturbing checks in sequence, all **headless**
(no visible Chrome window, no OS keyboard input, no network):

1. `tests/settings.test.mjs` — settings normalization, presets and the one-time
   v1.0/v1.1 → v1.2 → v1.3 → v1.4 migrations (cleanup, click guard, advanced
   tuning defaults).
2. `tests/clickguard-worklet.mjs` — the shipped click-guard AudioWorklet on a
   deterministic speech-like + click signal.
3. `tests/gate-worklet.mjs` — the shipped residual-gate AudioWorklet on a quiet
   floor + speech-like signal.
4. `tests/engine-headless.mjs` — the real audio graph, measured in detail.
5. `tests/e2e.mjs` — the real extension: action invocation, `tabCapture`
   session, popup UI, badges, controls (cleanup + click guard toggles), the
   **Advanced** tuning page and its settings reaching the live engine, and teardown.

### Click-guard worklet test — `npm run test:clickguard`

Loads the real `click-guard-worklet.js` in headless Chrome and plays
`tests/clickguard-harness.html`: five speech-like formant syllables plus seven
synthesized keyboard/switch, mouse and tick clicks in the gaps. It records the
take twice (guard disabled / enabled) and compares them.

| Measurement (guard vs bypass on the same signal) | Result |
| --- | --- |
| Click peak attenuation, mean of 7 clicks | **−43.9 dB** |
| Worst click attenuation | **−29.4 dB** |
| Speech level change (5 syllables) | **−0.27 dB** (per-segment −0.22 … −0.34 dB) |

The worklet test asserts every click is cut by at least 10 dB (mean ≥ 15 dB) and
speech moves by no more than 1.5 dB, so a regression in the detector, threshold,
hold or release fails the suite.

### Residual-gate worklet test — `npm run test:gate`

Loads the real `residual-gate-worklet.js` in headless Chrome and plays
`tests/gate-harness.html`: a −59 dBFS room-tone noise floor with five speech-like
formant syllables at about −26 dBFS. It records the take twice (strength 0 =
bypass / strength 100 = gate on, threshold −50 dBFS).

| Measurement (gate on vs bypass) | Result |
| --- | --- |
| Quiet-floor attenuation across 6 speech-free gaps | **−18.9 dB mean** (−14.5 … −24.0 dB) |
| Speech level change (5 syllables) | **−0.49 dB** (per-segment −0.40 … −0.60 dB) |

The test asserts the floor drops at least 10 dB in every gap (mean ≥ 15 dB) while
every speech segment stays within 1 dB, covering the envelope, knee, close and
reopen paths.

### Windowless engine test — `npm run test:engine`

Loads the real `audio-engine.js` graph (FastEnhancer worker, ring-buffer
worklet, GTCRN second pass, click-guard worklet, residual-gate worklet,
EQ/compressor/fades) in **headless** Chrome for Testing with `--mute-audio` — no
window, no sound, no tab capture. It plays `tests/assets/mix.wav` (speech +
instrumental, 0 dB SNR, 24 s) and records 8.2 s of output three times: cleanup
off, cleanup on, and the default (cleanup + click guard; gate at its default 0%).

Representative run (Chrome for Testing 159, Windows 11; exact figures in
`tests/.artifacts/headless-metrics.json`):

| Measurement | **Default** (cleanup + click guard) | Cleanup on, click guard off | Cleanup off (FastEnhancer only) |
| --- | --- | --- | --- |
| Speech-timing envelope correlation vs clean stem | **0.924** | 0.944 | 0.955 |
| Speech-active / music-only frames analysed | 461 / 180 | 462 / 180 | 465 / 180 |
| Speech level during speech, filtered vs clean stem | **+3.1 dB** | +4.0 dB | +2.9 dB |
| Music suppression in clean-speech gaps | **55.7 dB** | 51.7 dB | 51.1 dB |
| Output peak | 0.941 | 0.932 | 0.910 (no clipping) |
| Stereo side RMS (dual-mono coherence) | −88.8 dB | −84.3 dB | −85.4 dB |

The default's click guard costs about 2 points of envelope correlation on
this click-free fixture (it briefly ducks sharp consonants) and keeps gap
suppression and peak behaviour intact. The worklet test above isolates its
click-handling effect; on the 35 s live-stream clip it was tuned against, the
guard cut the prominent click clusters by **15–26 dB** while lowering the real
speech block by **0.47 dB**.

The synthetic fixture has drums/synths but no cello, so GTCRN's main benefit
shows on real stream audio. On a 40 s spot-check of the live Twitch stream this
work was tuned against, FastEnhancer alone vs FastEnhancer → GTCRN measured:

| Spot-check segment | FE only | FE → GTCRN | Change |
| --- | --- | --- | --- |
| 18–20 s (speech-like backing music) | −54.3 dB | −67.4 dB | **−13.1 dB** |
| 25–28 s (violoncello/quiet voices) | −38.4 dB | −58.9 dB | **−20.5 dB** |
| 36.5–37.6 s (music swell) | −43.9 dB | −62.1 dB | **−18.2 dB** |
| 5.5–7.0 s (streamer speech) | −35.7 dB | −41.1 dB | −5.4 dB, partly offset by the +1.5 dB makeup |

(The engine test asserts envelope correlation ≥ 0.9, gap suppression ≥ 40 dB,
speech level within ±6 dB of the clean stem, peak below 1, side RMS at or below
−60 dB, and matching engine flags for both cleanup states.)

### Headless extension E2E — part of `npm test`

Loads the real extension in **headless** Chrome for Testing and invokes its
toolbar action on the fixture tab through Chrome DevTools
`Extensions.triggerAction` — the same `activeTab` grant as clicking the icon,
with no window and no keyboard automation. It then:

- presses **Start filtering** in the popup (primary UX), waits for a real
  `tabCapture` session and checks the toolbar badge reads `ON`;
- reloads the popup while live and checks LIVE, stop button, popup height and
  mode controls (Balanced → custom 80% → Extra cleanup on/off → Click guard
  off/on), verifying each change reaches both storage and the running engine;
- clicks **Advanced**, waits for the real `options.html` tuning page, moves low
  cut, clarity, cleanup blend, click-guard sensitivity/strength and the residual
  gate, then checks each value reaches storage and the running engine's actual
  nodes (high-pass frequency, presence gain, dry/cleanup blend gains, click-depth
  calculation, gate params) before **Reset** restores every default;
- stops from the popup, confirms the offscreen document is torn down and the
  badge clears, then starts and stops once more from the popup button.

Headless Chrome on Windows gives `tabCapture` a silent audio track (there is no
output device to tap), so the live-meter and recorded-audio assertions are
skipped in this mode; the windowless engine test above covers audio content.
For the full headed run with live audio metrics and the actual **Alt+Shift+S**
shortcut, use `E2E_HEADED=1 npm run test:e2e` on Windows (it opens a visible
Chrome window and focuses it). The "silent headless `tabCapture`" and headed-run
caveats are unchanged from v1.1; the v1.4 audio graph is covered by the worklet,
engine and real-stream checks above.

| Original mix (speech + instrumental at 0 dB SNR) | Filtered output (windowless run, default: cleanup + click guard) |
| --- | --- |
| ![Mix spectrogram](docs/spectrogram-mix.png) | ![Filtered output spectrogram](docs/spectrogram-filtered.png) |

*Left: the unfiltered fixture with continuous beats, bass and synths. Right:
the recorded, filtered output — speech formants only; the music bed and drum
hits that continue in the pauses sit below the noise floor.*

This is a synthetic benchmark, not a guarantee for every stream. See
**Limits** below.

### Run the tests yourself

```bash
npm install
npx @puppeteer/browsers install chrome@stable --path tests/.cache/browsers
npm test                      # settings + click-guard worklet + gate worklet + windowless engine + headless E2E (~75 s)
E2E_HEADED=1 npm run test:e2e # optional: visible window, real shortcut + live audio metrics (Windows)
```

- The headed E2E harness uses Windows UI automation to focus its own Chrome for
  Testing window and send the shortcut; ClearStream's default path uses CDP
  `Extensions.triggerAction` and is cross-platform.
- `npm run fixtures` regenerates `tests/assets/{music,mix,speech}.wav` and
  `meta.json` from `speech_source.wav` (a local Windows SAPI TTS clip). It does
  not need network access.
- `npm run icons` rebuilds the PNG icons from `scripts/make-icons.py` (pure
  Python, no image libraries).
- `npm run package` writes and verifies `dist/clearstream-<version>.zip`.
- Artifacts (`headless-*.webm`, `headless-metrics.json`, screenshots, etc.) land
  in `tests/.artifacts/`. They are intentionally gitignored.

## Limits — what to expect

- **This is speech enhancement, not vocal stem separation.** Instrumental
  music, pads, drums and most synths are strongly pulled down. Songs with
  prominent **vocals or lyrics** can still leak because the models treat singing
  as voice. Bowed strings (violoncello), vocal chops and speech-like synths are
  the hardest cases: the GTCRN second pass cuts them substantially (see
  Verification) but cannot guarantee complete removal, especially while the
  streamer is talking.
- **Music is only “gone” relative to speech.** The test measures suppression in
  speech-free gaps where music is exposed. During speech, some residual music
  can be masked by the voice. With **Extra cleanup** on (default), speech-like
  music and quiet backing voices drop much further; turning it off leaves the
  lighter single-pass sound.
- **Output is mono.** The speech path down-mixes the tab to mono and plays the
  same filtered signal to both ears. This is intentional — it removes the
  stereo ghosting/warble that per-ear processing produced and is ideal for a
  centred streamer voice. A hard-panned guest will be a little quieter, and
  stereo music/panning effects are not preserved.
- **Click guard is a transient ducker, not a click classifier.** It softens any
  short spike that towers over the recent level, so keyboard/mouse clicks are
  cut along with very sharp consonants, cutlery, controller clacks and hard drum
  hits. A click buried inside loud continuous speech may be too close to the
  speech level to trigger safely, and clicks below −50 dBFS (after the isolators)
  are left alone. Turn **Click guard** off if speech sounds too soft or you want
  the untouched transient response. Lowering **Detection threshold** catches more
  but risks softening hard consonants; raising **Ducking strength** deepens the
  duck (36 dB cap) without widening it.
- **The residual gate is optional and can chop speech if overdone.** It only
  looks at level, not whether the sound is speech, so a threshold near or above
  the streamer's soft syllables will attenuate them. Start with Gate strength at
  0%; raise strength first, then move the threshold just above the leftover bed.
  A 6 dB soft knee and ~40 ms reopen keep it from sounding like a hard switch,
  but it is still an expander, not a classifier.
- **Advanced tuning is global.** Low cut, clarity, cleanup blend, click-guard
  settings and the gate are saved for every filtered tab; the three mode chips
  only change Music removal and Extra cleanup. Use **Reset all tuning** to return
  to the documented defaults.
- **Expect a short processing delay.** The graph keeps a 48 ms jitter cushion,
  the click guard adds a 4 ms look-ahead and worklet/model hops add a little
  more, so the total lag is roughly 60–80 ms. It is meant for watching streams,
  not for live monitoring or calls.
- **Only the tab you start on is filtered.** Other tabs and system audio are
  untouched. Chrome blocks `chrome://` pages, other extensions' pages and the
  Chrome Web Store; pages with no audio produce nothing to filter.
- **Tab capture is single-owner.** If another extension or a screen share is
  already capturing the tab, Chrome will refuse; ClearStream shows a friendly
  error.
- **No mobile Chrome / Firefox support.** Built on Chrome MV3 `tabCapture` and
  `offscreen` APIs (Chrome 116+).
- **First start takes a moment** while the 1 MB FastEnhancer model and 192 KB
  GTCRN model compile; afterwards they are cached and starts are fast.

## Permissions and privacy

| Permission | Why |
| --- | --- |
| `tabCapture` | Capture the chosen tab's audio and mute its raw output while filtered playback is running. |
| `activeTab` | Lets the popup act on the tab you clicked the toolbar icon on, without broad host access. |
| `offscreen` | Hosts the Web Audio graph and model worker after the popup closes. |
| `storage` | Saves your preset/slider choices. |

No host permissions, no content scripts, no remote code, no analytics. All
model files and WASM are bundled. Audio is processed in memory and never sent
anywhere. The only network use is by the **test harness** (loading its local
`127.0.0.1` fixture), not by the extension.

## Project layout

```
manifest.json              MV3 manifest (permissions, shortcut, CSP)
background.js              service worker: capture IDs, badges, settings, offscreen lifecycle
audio-engine.js            per-tab Web Audio graph (DPDFNet-2/FastEnhancer, GTCRN, stereo, EQ, AGC, bypass)
auto-tuner.js              on-device acoustic analyzer & settings recommender (own code)
click-guard-worklet.js     Click Guard v2 split-band look-ahead transient suppressor AudioWorklet
residual-gate-worklet.js   optional stereo-linked downward-expander AudioWorklet
de-esser-worklet.js        dynamic split-band 6.8 kHz sibilance controller AudioWorklet
auto-leveler-worklet.js    speech-gated Auto-level (Night mode) AGC AudioWorklet
offscreen.html / .js       hidden document: tab capture, sessions, diagnostics/test hooks
settings.js                shared presets, defaults, limits and validation
popup.html / .css / .js    toolbar UI (main view + in-popup Advanced tuning)
icons/                     rendered PNG icons (16/32/48/128) + generator in scripts/
vendor/                    FastEnhancer + GTCRN WASM/worklets and license texts
scripts/make-icons.py      icon renderer (stdlib only)
scripts/package.mjs        builds + verifies dist/clearstream-<version>.zip
tests/                     fixture page, audio fixtures, metrics library
  engine-harness.html      headless-Chrome page that runs the real audio graph
  engine-headless.mjs      windowless engine test (npm run test:engine)
  clickguard-harness.html  speech-like + click signal page for the guard worklet
  clickguard-worklet.mjs   click-guard worklet test (npm run test:clickguard)
  gate-harness.html        quiet-floor + speech-like signal page for the gate worklet
  gate-worklet.mjs         residual-gate worklet test (npm run test:gate)
  deesser-harness.html     vowel + sibilance test page for the de-esser worklet
  deesser-worklet.mjs      de-esser worklet test (npm run test:deesser)
  autolevel-harness.html   quiet/loud/pause test page for the auto-leveler worklet
  autolevel-worklet.mjs    auto-leveler worklet test (npm run test:autolevel)
  e2e.mjs                  extension E2E: headless by default; E2E_HEADED=1 adds live audio + shortcut
  settings.test.mjs        settings/preset/migration/URL-scope unit checks
  autotuner.test.mjs       on-device Auto-Tune recommendation unit checks
docs/                      popup + tuning screenshots and spectrograms
```

Internal extension messages (`target: 'offscreen'`) also expose `debug-state`
and `debug-record-start/stop` for the automated test; they are not reachable
from web pages.

## Third-party components

Vendored under `vendor/` with licenses in `vendor/LICENSES.md` and
`vendor/licenses/`:

- **DPDFNet** (`dpdfnet2_48khz_hr`) — Apache-2.0, © 2025 CEVA, Inc.
- **ONNX Runtime Web** (WASM SIMD runtime) — MIT, © Microsoft Corporation.
- **FastEnhancer** model — MIT, © 2025 AHN Sung Hwan.
- **NoMusic** compiler/runtime, worker and ring-buffer worklet — ISC, © 2026
  NoMusic contributors.
- **GTCRN** — MIT, © 2024 Rong Xiaobin.
- **@sapphi-red/web-noise-suppressor** GTCRN worklet/wrapper — MIT, © 2022
  翠 / green; includes pffft/UCAR FFT code (BSD-style notice in the file header).

ClearStream's own code is MIT-licensed — see `LICENSE`.

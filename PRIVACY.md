# ClearStream Privacy Policy

**Last updated:** December 25, 2026

ClearStream is designed to work **100% locally on your device**. Your privacy is built into the architecture: we cannot see, hear, or collect your audio or browsing activity because ClearStream does not operate any servers or telemetry.

## 1. Audio Processing (On-Device Only)

- When you click **Start filtering** (or press the keyboard shortcut) on a browser tab, ClearStream uses Chrome's `tabCapture` API to route that tab's audio into a local Web Audio pipeline hosted in a local MV3 offscreen document.
- All AI speech isolation and noise cancellation (DPDFNet-2, FastEnhancer, GTCRN, Click Guard, and Residual Gate) runs **entirely in memory on your device** via bundled WebAssembly binaries.
- **Audio is never recorded, stored to disk, logged, or transmitted over the network** to any server or third party.
- Filtering only runs on the specific tab you explicitly activate it on, and stops immediately when you click **Stop**, press the shortcut again, or close the tab.

## 2. Data Stored Locally

- ClearStream uses `chrome.storage.local` solely to save your preferences (selected AI model, music removal level, voice boost, cleanup toggle, click guard, and advanced tuning sliders) on your device.
- This data never leaves your browser and is not synced or shared with the developer or any third party.

## 3. Data We Do Not Collect

ClearStream does **not** collect, store, or share:
- Audio recordings or transcripts
- Browsing history, tab URLs, or page contents
- Personal information, accounts, email addresses, or identifiers
- Analytics, crash reports, or usage telemetry
- Cookies or tracking pixels

## 4. Permissions Used

| Permission | Purpose |
| --- | --- |
| `tabCapture` | Capture audio from the tab you explicitly choose to filter and play back the cleaned speech. |
| `activeTab` | Grant access only to the tab where you invoke ClearStream — no broad host permissions. |
| `offscreen` | Keep the local Web Audio and WebAssembly processing graph running after the toolbar popup closes. |
| `storage` | Save your filter presets and tuning settings locally in Chrome. |

## 5. Third-Party Services

ClearStream makes **zero network requests** at runtime. All neural network weights and WebAssembly runtimes are bundled inside the extension package.

## 6. Contact

If you have questions about this privacy policy or want to inspect the source code, please open an issue on GitHub:
https://github.com/tassoruas/clearstream/issues

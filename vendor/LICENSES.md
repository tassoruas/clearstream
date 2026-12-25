# Third-party components

ClearStream's own code is MIT-licensed (see the repository's `LICENSE`). The
audio models, runtimes and worklets under `vendor/` come from the projects below
and keep their original licenses. Full license texts are in `vendor/licenses/`.

| Bundled file(s) | Origin | License |
| --- | --- | --- |
| `vendor/dpdfnet/dpdfnet2_48khz_hr.onnx`, `vendor/dpdfnet/dpdfnet2_init_state.json` | [DPDFNet](https://github.com/ceva-ip/DPDFNet) (`dpdfnet2_48khz_hr`, © 2025 CEVA, Inc.) | Apache-2.0 |
| `vendor/dpdfnet/fft960.js`, `vendor/dpdfnet/dpdfnet-worker.js` | ClearStream's own streaming STFT/ISTFT + perceptual post-filter worker for DPDFNet | MIT |
| `vendor/ort/ort.wasm.min.mjs`, `vendor/ort/ort-wasm-simd-threaded.mjs`, `vendor/ort/ort-wasm-simd-threaded.wasm` | [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) (© Microsoft Corporation) | MIT |
| `vendor/fastenhancer/fastenhancer_s.wasm` | Compiled from [FastEnhancer](https://github.com/aask1357/fastenhancer) (© 2025 AHN Sung Hwan) using [NoMusic](https://github.com/mohamedsadiqaguenaou/NoMusic) (© 2026 NoMusic contributors) | MIT (model) + ISC (compiler/runtime) |
| `vendor/fastenhancer/fastenhancer-worker.js`, `vendor/fastenhancer/ring-buffer-audio-processor.js` | Copied from [NoMusic](https://github.com/mohamedsadiqaguenaou/NoMusic) (© 2026 NoMusic contributors) and modified by ClearStream | ISC |
| `vendor/gtcrn/gtcrn-worklet.js`, `vendor/gtcrn/gtcrn.wasm` | [GTCRN](https://github.com/Xiaobin-Rong/gtcrn) (© 2024 Rong Xiaobin) as packaged by [@sapphi-red/web-noise-suppressor](https://github.com/sapphi-red/web-noise-suppressor) (© 2022 翠 / green); includes pffft/UCAR FFT code | MIT + MIT + BSD-style (pffft/UCAR, see file header) |
| `vendor/licenses/DPDFNet-Apache-2.0.txt` | DPDFNet | Apache-2.0 |
| `vendor/licenses/ONNXRuntime-MIT.txt` | ONNX Runtime Web | MIT |
| `vendor/licenses/NoMusic-ISC.txt` | NoMusic | ISC |
| `vendor/licenses/FastEnhancer-MIT.txt` | FastEnhancer | MIT |
| `vendor/licenses/GTCRN-MIT.txt` | GTCRN | MIT |
| `vendor/licenses/web-noise-suppressor-MIT.txt` | @sapphi-red/web-noise-suppressor | MIT |

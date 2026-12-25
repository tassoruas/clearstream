// Fast, allocation-free 960-point Real FFT / IFFT (960 = 64 * 3 * 5) and Vorbis window
// for DPDFNet 48 kHz streaming STFT/ISTFT (20 ms window, 10 ms hop = 480 samples).
//
// Uses Stockham-free mixed-radix Cooley-Tukey (15 x 64-point radix-2 FFTs combined via
// radix-3 and radix-5 butterflies) with precomputed twiddle tables. Both forward RFFT
// and inverse IRFFT share the same core complex FFT via conjugate symmetry, guaranteeing
// exact inversion to float32 precision (< 1e-6).

export const WIN_LEN = 960;
export const HOP_SIZE = 480;
export const FREQ_BINS = 481; // WIN_LEN / 2 + 1

const N = WIN_LEN;
const N2 = 64; // power-of-two sub-transform size (15 * 64 = 960)
const M = 15;  // 3 * 5

// Bit-reversal table for 64-point radix-2 FFT.
const BITREV64 = new Uint8Array(N2);
for (let i = 0; i < N2; i++) {
  let r = 0;
  for (let b = 0; b < 6; b++) r = (r << 1) | ((i >> b) & 1);
  BITREV64[i] = r;
}

// Twiddle factors for 64-point radix-2 FFT: exp(-2*pi*i*k/64).
const COS64 = new Float64Array(N2 / 2);
const SIN64 = new Float64Array(N2 / 2);
for (let k = 0; k < N2 / 2; k++) {
  const a = (-2 * Math.PI * k) / N2;
  COS64[k] = Math.cos(a);
  SIN64[k] = Math.sin(a);
}

// Twiddle factors W_960^(m * k) for m in [0..14], k in [0..63].
const TW_RE = new Float64Array(M * N2);
const TW_IM = new Float64Array(M * N2);
for (let m = 0; m < M; m++) {
  for (let k = 0; k < N2; k++) {
    const a = (-2 * Math.PI * m * k) / N;
    TW_RE[m * N2 + k] = Math.cos(a);
    TW_IM[m * N2 + k] = Math.sin(a);
  }
}

// 15-point DFT matrix W_15^(p * m) for p in [0..14], m in [0..14].
const W15_RE = new Float64Array(M * M);
const W15_IM = new Float64Array(M * M);
for (let p = 0; p < M; p++) {
  for (let m = 0; m < M; m++) {
    const a = (-2 * Math.PI * p * m) / M;
    W15_RE[p * M + m] = Math.cos(a);
    W15_IM[p * M + m] = Math.sin(a);
  }
}

/** Vorbis window matching DPDFNet's exact analysis/synthesis COLA window (w[n]^2 + w[n+480]^2 == 1). */
export function makeVorbisWindow(len = WIN_LEN) {
  const w = new Float32Array(len);
  const half = len / 2;
  for (let i = 0; i < len; i++) {
    const s = Math.sin((0.5 * Math.PI * (i + 0.5)) / half);
    w[i] = Math.sin(0.5 * Math.PI * s * s);
  }
  return w;
}

export class FFT960 {
  constructor() {
    // Sub-transform buffers (15 rows x 64 cols) in Float64 for numerical accuracy.
    this.subRe = new Float64Array(N);
    this.subIm = new Float64Array(N);
    this.tmpRe = new Float64Array(M);
    this.tmpIm = new Float64Array(M);
    this.inRe = new Float64Array(N);
    this.inIm = new Float64Array(N);
    this.outRe = new Float64Array(N);
    this.outIm = new Float64Array(N);
  }

  /** Forward complex 960-point DFT: out[k] = sum_{n=0}^{959} in[n] * exp(-2*pi*i*k*n/960). */
  _fftComplex(inRe, inIm, outRe, outIm) {
    const { subRe, subIm, tmpRe, tmpIm } = this;

    // 1. Decompose n = 15 * n2 + m (m = 0..14, n2 = 0..63):
    //    Compute 15 radix-2 64-point FFTs along n2.
    for (let m = 0; m < M; m++) {
      const base = m * N2;
      // Bit-reversed copy of x[15 * n2 + m]
      for (let n2 = 0; n2 < N2; n2++) {
        const src = M * n2 + m;
        const dst = base + BITREV64[n2];
        subRe[dst] = inRe[src];
        subIm[dst] = inIm[src];
      }
      // In-place 64-point radix-2 butterfly
      for (let size = 2; size <= N2; size <<= 1) {
        const half = size >> 1;
        const step = N2 / size;
        for (let i = 0; i < N2; i += size) {
          for (let j = 0; j < half; j++) {
            const tw = j * step;
            const wr = COS64[tw];
            const wi = SIN64[tw];
            const a = base + i + j;
            const b = a + half;
            const br = subRe[b];
            const bi = subIm[b];
            const tr = br * wr - bi * wi;
            const ti = br * wi + bi * wr;
            subRe[b] = subRe[a] - tr;
            subIm[b] = subIm[a] - ti;
            subRe[a] += tr;
            subIm[a] += ti;
          }
        }
      }
    }

    // 2. Multiply by twiddle W_960^(m * k) and combine with 15-point DFT along m
    //    to produce output index k_out = k + 64 * p (k = 0..63, p = 0..14).
    for (let k = 0; k < N2; k++) {
      for (let m = 0; m < M; m++) {
        const idx = m * N2 + k;
        const sr = subRe[idx];
        const si = subIm[idx];
        const wr = TW_RE[idx];
        const wi = TW_IM[idx];
        tmpRe[m] = sr * wr - si * wi;
        tmpIm[m] = sr * wi + si * wr;
      }
      for (let p = 0; p < M; p++) {
        const wBase = p * M;
        let accRe = tmpRe[0];
        let accIm = tmpIm[0];
        for (let m = 1; m < M; m++) {
          const wr = W15_RE[wBase + m];
          const wi = W15_IM[wBase + m];
          const tr = tmpRe[m];
          const ti = tmpIm[m];
          accRe += tr * wr - ti * wi;
          accIm += tr * wi + ti * wr;
        }
        const outIdx = k + p * N2;
        outRe[outIdx] = accRe;
        outIm[outIdx] = accIm;
      }
    }
  }

  /**
   * Forward real FFT of 960-sample Float32Array `timeIn`.
   * Writes 481 complex bins interleaved [re0, im0, re1, im1, ...] into `specOut` (length 962).
   */
  rfft(timeIn, specOut) {
    const { inRe, inIm, outRe, outIm } = this;
    for (let i = 0; i < N; i++) {
      inRe[i] = timeIn[i];
      inIm[i] = 0;
    }
    this._fftComplex(inRe, inIm, outRe, outIm);
    for (let k = 0; k < FREQ_BINS; k++) {
      specOut[2 * k] = outRe[k];
      specOut[2 * k + 1] = outIm[k];
    }
  }

  /**
   * Inverse real FFT from 481 interleaved complex bins `specIn` (length 962).
   * Writes 960 real samples into `timeOut` (Float32Array of length 960).
   */
  irfft(specIn, timeOut) {
    const { inRe, inIm, outRe, outIm } = this;
    // Conjugate input spectrum (for inverse FFT via forward FFT) and mirror Hermitian symmetry.
    inRe[0] = specIn[0];
    inIm[0] = 0;
    inRe[HOP_SIZE] = specIn[2 * HOP_SIZE];
    inIm[HOP_SIZE] = 0;
    for (let k = 1; k < HOP_SIZE; k++) {
      const re = specIn[2 * k];
      const im = specIn[2 * k + 1];
      inRe[k] = re;
      inIm[k] = -im;
      inRe[N - k] = re;
      inIm[N - k] = im;
    }
    this._fftComplex(inRe, inIm, outRe, outIm);
    const invN = 1 / N;
    for (let i = 0; i < N; i++) {
      timeOut[i] = outRe[i] * invN;
    }
  }
}

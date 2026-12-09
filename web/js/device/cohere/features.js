// Log-mel features for Cohere Transcribe 2 Nano, as CohereAsrFeatureExtractor computes them (no
// dither), and the first-speech onset of a clip. Pure functions: they run in the browser and in Node.
// The feature pipeline follows earshot by rjwittams (Apache-2.0): https://github.com/rjwittams/earshot

export const SAMPLE_RATE = 16000;
export const N_FFT = 512, WIN = 400, HOP = 160, N_MELS = 128, N_BINS = N_FFT / 2 + 1, PREEMPH = 0.97, LOG_GUARD = 2 ** -24, EPS = 1e-5;

// Slaney-scale mel filterbank with Slaney area normalisation (librosa's defaults), [128 * 257].
// Matches the filters earshot exports from transformers to within 4e-9.
export function melFilters(sr = SAMPLE_RATE, fmin = 0, fmax = SAMPLE_RATE / 2) {
  const fSp = 200 / 3, minLogHz = 1000, minLogMel = minLogHz / fSp, logStep = Math.log(6.4) / 27;
  const hzToMel = (f) => (f >= minLogHz ? minLogMel + Math.log(f / minLogHz) / logStep : f / fSp);
  const melToHz = (m) => (m >= minLogMel ? minLogHz * Math.exp(logStep * (m - minLogMel)) : fSp * m);
  const mMin = hzToMel(fmin), mMax = hzToMel(fmax);
  const pts = Array.from({ length: N_MELS + 2 }, (_, i) => melToHz(mMin + ((mMax - mMin) * i) / (N_MELS + 1)));
  // Each row is a narrow triangle: keep only its nonzero span
  const rows = [];
  for (let m = 0; m < N_MELS; m++) {
    const lo = pts[m], c = pts[m + 1], hi = pts[m + 2], enorm = 2 / (hi - lo);
    const w = [];
    let first = -1;
    for (let k = 0; k < N_BINS; k++) {
      const f = (k * sr) / N_FFT;
      const v = Math.max(0, Math.min((f - lo) / (c - lo), (hi - f) / (hi - c))) * enorm;
      if (v > 0) { if (first < 0) first = k; w[k - first] = v; }
      else if (first >= 0) break;
    }
    rows.push({ lo: Math.max(first, 0), w: Float64Array.from(w) });
  }
  return rows;
}
const MEL = melFilters();

// Symmetric Hann window (periodic=False) centred in the n_fft frame
const WINDOW = new Float64Array(N_FFT);
const WIN_OFF = (N_FFT - WIN) / 2;
for (let i = 0; i < WIN; i++) WINDOW[WIN_OFF + i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WIN - 1));

// 512-point real FFT as a 256-point complex FFT of even/odd samples plus one untangling pass
const FM = N_FFT / 2, LOG2M = Math.log2(FM);
const REV = new Uint16Array(FM);
for (let i = 0; i < FM; i++) { let r = 0; for (let b = 0; b < LOG2M; b++) r |= ((i >> b) & 1) << (LOG2M - 1 - b); REV[i] = r; }
const COS_M = Float64Array.from({ length: FM / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / FM));
const SIN_M = Float64Array.from({ length: FM / 2 }, (_, i) => -Math.sin((2 * Math.PI * i) / FM));
const COS_N = Float64Array.from({ length: FM + 1 }, (_, k) => Math.cos((2 * Math.PI * k) / N_FFT));
const SIN_N = Float64Array.from({ length: FM + 1 }, (_, k) => -Math.sin((2 * Math.PI * k) / N_FFT));

function powerSpectrum(frame, re, im, power) {
  for (let n = 0; n < FM; n++) { re[n] = frame[2 * n]; im[n] = frame[2 * n + 1]; }
  for (let i = 0; i < FM; i++) {
    const j = REV[i];
    if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let size = 2; size <= FM; size <<= 1) {
    const half = size >> 1, step = FM / size;
    for (let start = 0; start < FM; start += size) {
      for (let k = 0, t = 0; k < half; k++, t += step) {
        const c = COS_M[t], s = SIN_M[t], a = start + k, b = a + half;
        const tr = re[b] * c - im[b] * s, ti = re[b] * s + im[b] * c;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
      }
    }
  }
  for (let k = 0; k <= FM; k++) {
    const a = k % FM, b = (FM - k) % FM;
    const er = (re[a] + re[b]) / 2, ei = (im[a] - im[b]) / 2, or = (im[a] + im[b]) / 2, oi = (re[b] - re[a]) / 2;
    const xr = er + COS_N[k] * or - SIN_N[k] * oi, xi = ei + COS_N[k] * oi + SIN_N[k] * or;
    power[k] = xr * xr + xi * xi;
  }
}

/** 16 kHz mono samples -> { data: Float32Array [frames * 128], frames }, normalised per mel bin. */
export function logMel(audio) {
  const T = audio.length, frames = Math.floor(T / HOP);
  if (frames < 2) throw new Error("audio too short");
  const x = new Float32Array(T);
  x[0] = audio[0];
  for (let i = 1; i < T; i++) x[i] = audio[i] - PREEMPH * audio[i - 1];
  const out = new Float32Array(frames * N_MELS);
  const frame = new Float64Array(N_FFT), re = new Float64Array(FM), im = new Float64Array(FM), power = new Float64Array(N_BINS);
  for (let f = 0; f < frames; f++) {
    const start = f * HOP - N_FFT / 2 + WIN_OFF; // centre=True, zero padding
    for (let k = 0; k < WIN; k++) { const i = start + k; frame[WIN_OFF + k] = i >= 0 && i < T ? x[i] * WINDOW[WIN_OFF + k] : 0; }
    powerSpectrum(frame, re, im, power);
    for (let m = 0; m < N_MELS; m++) {
      const { lo, w } = MEL[m];
      let s = 0;
      for (let j = 0; j < w.length; j++) s += w[j] * power[lo + j];
      out[f * N_MELS + m] = Math.log(s + LOG_GUARD);
    }
  }
  // per-mel-bin normalisation over time (unbiased std)
  const mean = new Float64Array(N_MELS), sq = new Float64Array(N_MELS);
  for (let f = 0; f < frames; f++) for (let m = 0; m < N_MELS; m++) mean[m] += out[f * N_MELS + m];
  for (let m = 0; m < N_MELS; m++) mean[m] /= frames;
  for (let f = 0; f < frames; f++) for (let m = 0; m < N_MELS; m++) { const d = out[f * N_MELS + m] - mean[m]; sq[m] += d * d; }
  for (let m = 0; m < N_MELS; m++) sq[m] = 1 / (Math.sqrt(sq[m] / (frames - 1)) + EPS);
  for (let f = 0; f < frames; f++) for (let m = 0; m < N_MELS; m++) out[f * N_MELS + m] = (out[f * N_MELS + m] - mean[m]) * sq[m];
  return { data: out, frames };
}

/** First speech, from frame energy (the model gives no word timestamps). Milliseconds, or null. */
export function onsetMs(pcm, sr = SAMPLE_RATE) {
  const hop = Math.trunc(sr / 100);
  const n = Math.trunc(pcm.length / hop);
  if (n < 3) return null;
  // Float32 sums, as the energy is accumulated in single precision
  const rms = new Float64Array(n);
  for (let f = 0; f < n; f++) {
    let s = 0;
    for (let k = 0; k < hop; k++) { const v = pcm[f * hop + k]; s = Math.fround(s + Math.fround(v * v)); }
    rms[f] = Math.fround(Math.sqrt(Math.fround(Math.fround(s / hop) + Math.fround(1e-12))));
  }
  let peak = -Infinity;
  for (const r of rms) if (r > peak) peak = r;
  if (peak < 1e-3) return null;
  const sorted = Float64Array.from(rms).sort();
  const q = 0.1 * (n - 1);
  const lo = Math.floor(q), hi = Math.min(n - 1, lo + 1);
  const floor = sorted[lo] + (sorted[hi] - sorted[lo]) * (q - lo);
  const thr = Math.max(floor * 3.0, peak * 0.1);
  for (let i = 0; i < n - 2; i++) {
    if (rms[i] > thr && rms[i + 1] > thr && rms[i + 2] > thr) return i * 10;
  }
  return null;
}

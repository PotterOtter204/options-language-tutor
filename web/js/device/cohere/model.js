// Cohere Transcribe 2 Nano with onnxruntime-web: loading, and the decoder primitives the
// recogniser is built from (encode, prompt state, greedy decoding, teacher-forced scoring).
// The model pipeline (log-mel features, prompt, fused decoder loop) follows earshot by rjwittams
// (Apache-2.0): https://github.com/rjwittams/earshot
// The model is the 4-bit ONNX export of CohereLabs/cohere-transcribe-2.0-nano (450M) from
// rjwittams/cohere-transcribe-2-nano-onnx-q4 (about 270 MB).

import { logMel, N_MELS } from "./features.js";
import { makeTokenizer } from "./tokenizer.js";
import { MODEL, COHERE, OLD_STORE_DIR, store, fetchBytes, log } from "./store.js";

export const ORT_URL = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.webgpu.min.mjs";
export const ORT_WASM_PATHS = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/";

export const MAX_LENGTH = 512, EOS = 3, DECODER_START = 13764; // "▁"
export const KV_HEADS = 4, HEAD_DIM = 128, VOCAB = 16384;
const PROMPT_LENGTH = 6;

let ortModule = null;
async function loadOrt() {
  if (ortModule) return ortModule;
  const ort = await import(ORT_URL);
  ort.env.wasm.wasmPaths = ORT_WASM_PATHS;
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;
  ortModule = ort;
  return ort;
}

/** `?asr=wasm` or `?asr=webgpu` in the page address, read once at start. */
const FORCED = (() => {
  try {
    const v = new URLSearchParams(globalThis.location?.search ?? "").get("asr");
    return v === "wasm" || v === "webgpu" ? v : null;
  } catch { return null; }
})();

/** Which execution provider to use: WebGPU when an adapter is available (fp16 encoder when the
 *  adapter has shader-f16), otherwise wasm. `?asr=` forces one. */
export async function detectBackend() {
  const gpu = { ok: false, f16: false };
  if (FORCED !== "wasm" && globalThis.navigator?.gpu) {
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (adapter) { gpu.ok = true; gpu.f16 = adapter.features.has("shader-f16"); }
    } catch (e) { log("WebGPU: adapter request failed: " + e.message); }
  }
  const ep = FORCED ?? (gpu.ok ? "webgpu" : "wasm");
  return { ep, f16: ep === "webgpu" && gpu.f16, forced: FORCED };
}

const encoderFileFor = (f16) => (f16 ? "encoder-fp16.onnx" : "encoder.onnx");
export const filesFor = (encoderFile) => [encoderFile, `${encoderFile}.data`, "decoder.onnx", "decoder.onnx.data"];

/** Whether every file the backend needs is already stored on this device. */
export async function isDownloaded(backend) {
  if (!globalThis.navigator?.storage?.getDirectory && !globalThis.caches) return false;
  const names = ["manifest.json", ...filesFor(encoderFileFor(backend.f16))];
  for (const n of names) if (!(await store.has(MODEL, n))) return false;
  return store.has(COHERE, "tokenizer.json");
}

// earshot's decoder returns logits for the last position only. Scoring a line needs every
// position's log-probs, so two constants in the downloaded graph are patched in place (same byte
// length, weights untouched): the Slice that keeps the last position now starts at 0, and the
// final Reshape goes to [-1, 16384]. Output: logits [n, 16384] for n input tokens. Generation
// reads the last row, so the one decoder serves both. Checked against token-by-token stepping
// in onnxruntime (max difference 4e-5).
export function allPositions(graph) {
  const g = graph.slice();
  const put = (name, values) => {
    const key = [...new TextEncoder().encode(name), 0x4a, values.length * 8]; // name, then raw_data (field 9)
    let at = -1;
    for (let i = 0; i + key.length <= g.length; i++) {
      let k = 0;
      while (k < key.length && g[i + k] === key[k]) k++;
      if (k === key.length) { if (at >= 0) throw new Error(`decoder patch: ${name} found twice`); at = i + key.length; }
    }
    if (at < 0) throw new Error(`decoder patch: ${name} not found`);
    const dv = new DataView(g.buffer, g.byteOffset + at, values.length * 8);
    values.forEach((v, j) => dv.setBigInt64(j * 8, BigInt(v), true));
  };
  put("last.start", [0]);
  put("logits.shape", [-1, 16384]);
  return g;
}

export const disposeCache = (c) => { for (const x of Object.values(c)) x.dispose?.(); };

export function logSoftmaxAt(logits, row, id) {
  const o = row * VOCAB;
  let mx = -Infinity;
  for (let i = 0; i < VOCAB; i++) if (logits[o + i] > mx) mx = logits[o + i];
  let z = 0;
  for (let i = 0; i < VOCAB; i++) z += Math.exp(logits[o + i] - mx);
  return logits[o + id] - mx - Math.log(z);
}

const FINAL_MARKS = new Set([".", "?", "!"]);

/** Resolves after the event loop has run once (timers and input included). */
const yieldToPage = () => new Promise((resolve) => {
  if (typeof MessageChannel === "undefined") { setTimeout(resolve, 0); return; }
  const c = new MessageChannel();
  c.port1.onmessage = () => { c.port1.close(); resolve(); };
  c.port2.postMessage(0);
});

export class CohereModel {
  constructor() {
    this.ort = null;
    this.ep = null;
    this.encoderFile = null;
    this.encoder = null;
    this.decoder = null;
    this.tokenizer = null;
    /** Decoder runs so far, for measuring what a request costs. */
    this.decoderCalls = 0;
  }

  /**
   * Download what is missing, then compile the two sessions.
   * `report(phase, progress)`: phase "downloading" (progress 0…1 over the bytes the manifest
   * lists) or "loading" (the sessions are being compiled).
   */
  async load(backend, report = () => {}) {
    const t0 = performance.now();
    const ep = backend.ep;
    const ort = await loadOrt();
    log(`load: ${ep}, ${backend.f16 ? "fp16" : "fp32"} encoder`, navigator.userAgent);
    navigator.storage?.persist?.().then((p) => log(`persistent storage: ${p}`)).catch(() => {});
    // Drop what earlier test pages stored (Qwen3-ASR, ~0.9 GB)
    try { await (await navigator.storage.getDirectory()).removeEntry(OLD_STORE_DIR, { recursive: true }); log("removed the old Qwen3-ASR files"); } catch {}

    if (!(await store.has(MODEL, "manifest.json"))) report("downloading", 0);
    const manifest = JSON.parse(new TextDecoder().decode(await fetchBytes(MODEL, "manifest.json")));
    // Bytes the storage could not keep stay here until their session is built
    const held = {};
    const ensure = async (names) => {
      const missing = [];
      for (const n of names) if (!held[n] && !(await store.has(MODEL, n))) missing.push(n);
      if (!missing.length) return;
      const total = names.reduce((a, f) => a + (manifest.files?.[f]?.size || 0), 0) || 1;
      const done = Object.fromEntries(names.filter((n) => !missing.includes(n)).map((n) => [n, manifest.files?.[n]?.size || 0]));
      const sum = () => Object.values(done).reduce((a, b) => a + b, 0);
      report("downloading", Math.min(1, sum() / total));
      for (const n of missing) {
        const bytes = await fetchBytes(MODEL, n, (got) => {
          done[n] = got;
          report("downloading", Math.min(1, sum() / total));
        });
        if (!(await store.has(MODEL, n))) held[n] = bytes;
      }
    };
    const read = async (name) => {
      const b = held[name] ?? (await fetchBytes(MODEL, name));
      delete held[name];
      return b;
    };

    let encoderFile = encoderFileFor(backend.f16);
    if (!(await store.has(COHERE, "tokenizer.json"))) report("downloading", 0);
    const tokenizerBytes = await fetchBytes(COHERE, "tokenizer.json");
    await ensure(filesFor(encoderFile));
    report("loading", 1);
    const tokenizer = makeTokenizer(JSON.parse(new TextDecoder().decode(tokenizerBytes)));

    const opts = (gpuOuts) => ({
      executionProviders: [ep],
      graphOptimizationLevel: "all",
      logSeverityLevel: 3, // the graphs carry harmless unused-initializer warnings
      ...(ep === "webgpu" ? { preferredOutputLocation: Object.fromEntries(gpuOuts.map((o) => [o, "gpu-buffer"])) } : {}),
    });
    // Each graph keeps its weights in "<name>.data": onnxruntime-web then uploads them to the GPU
    // instead of copying them through its WebAssembly heap (which never shrinks). One file pair at a time.
    const session = async (name, o, patch = null) => {
      let graph = await read(name);
      if (patch) graph = patch(graph);
      let data = await read(`${name}.data`);
      const t = performance.now();
      const s = await ort.InferenceSession.create(graph, { ...o, externalData: [{ path: `${name}.data`, data }] });
      graph = data = null;
      log(`${name} session ${Math.round(performance.now() - t)} ms`);
      return s;
    };

    let encoder;
    try {
      encoder = await session(encoderFile, opts(["cross_k", "cross_v"]));
    } catch (e) {
      if (encoderFile === "encoder.onnx") throw e;
      log(`fp16 encoder failed (${e.message}); using fp32`);
      encoderFile = "encoder.onnx";
      await ensure(filesFor(encoderFile));
      report("loading", 1);
      encoder = await session(encoderFile, opts(["cross_k", "cross_v"]));
    }
    let decoder;
    try {
      const kvOuts = [0, 1, 2, 3].flatMap((i) => [`present_k_${i}`, `present_v_${i}`]);
      decoder = await session("decoder.onnx", opts(kvOuts), allPositions);
    } catch (e) {
      await encoder.release?.();
      throw e;
    }

    Object.assign(this, { ort, ep, encoderFile, encoder, decoder, tokenizer });
    log(`ready: ${encoderFile.replace(".onnx", "")} on ${ep} in ${Math.round(performance.now() - t0)} ms`);
  }

  async release() {
    const { encoder, decoder } = this;
    this.encoder = this.decoder = null;
    try { await encoder?.release?.(); } catch {}
    try { await decoder?.release?.(); } catch {}
  }

  async encodeAudio(audio) {
    const ort = this.ort;
    const t0 = performance.now();
    const { data, frames } = logMel(audio);
    const mel = performance.now() - t0;
    const enc = await this.encoder.run({ features: new ort.Tensor("float32", data, [1, frames, N_MELS]) }, ["cross_k", "cross_v"]);
    try {
      if (this.ep === "webgpu") await (await ort.env.webgpu.device).queue.onSubmittedWorkDone();
    } catch (e) {
      enc.cross_k?.dispose?.();
      enc.cross_v?.dispose?.();
      throw e;
    }
    return { crossK: enc.cross_k, crossV: enc.cross_v, mel, encoder: performance.now() - t0 - mel,
      dispose() { this.crossK.dispose?.(); this.crossV.dispose?.(); } };
  }

  // One decoder call: `ids` after a cache of length `past`. Returns every position's logits
  // (Float32Array [ids.length * VOCAB]) and the new cache.
  async decodeStep(enc, cache, ids, past) {
    const ort = this.ort;
    this.decoderCalls++;
    const r = await this.decoder.run({
      input_ids: new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, ids.length]),
      cross_k: enc.crossK, cross_v: enc.crossV, ...cache,
      seqlens_k: new ort.Tensor("int32", Int32Array.of(past + ids.length - 1), [1]),
      total_seq_len: new ort.Tensor("int32", Int32Array.of(past + ids.length), []),
    });
    const logits = r.logits.data;
    r.logits.dispose?.();
    return { logits, cache: Object.fromEntries(Object.keys(cache).map((k) => [k, r[k.replace("past", "present")]])), past: past + ids.length };
  }

  // The decoder state after the 6-token prompt; every line is scored from a copy of it.
  async promptState(enc, lang, mode = "verbatim") {
    const ort = this.ort, tk = this.tokenizer;
    const prompt = [DECODER_START, tk.id("<|startofcontext|>"), tk.id("<|startoftranscript|>"), tk.id("<|pnc|>"), tk.id(`<|${mode}|>`), tk.id(lang === "auto" ? "<|unklang|>" : `<|${lang}|>`)];
    const empty = () => new ort.Tensor("float32", new Float32Array(0), [1, KV_HEADS, 0, HEAD_DIM]);
    const cache0 = Object.fromEntries([0, 1, 2, 3].flatMap((i) => [[`past_k_${i}`, empty()], [`past_v_${i}`, empty()]]));
    const st = await this.decodeStep(enc, cache0, prompt, 0);
    return { ...st, last: st.logits.slice((prompt.length - 1) * VOCAB) }; // the row predicting the first text token
  }

  // Greedy transcript from a prompt state (the state itself is left intact).
  // `alive` (optional) is polled between tokens so a live pass can give way to a newer call.
  async greedy(enc, st, alive = null) {
    let cur = st, ids = [], logits = st.last;
    try {
      while (PROMPT_LENGTH + ids.length < MAX_LENGTH && (!alive || alive())) {
        let best = 0;
        for (let i = 1; i < VOCAB; i++) if (logits[i] > logits[best]) best = i;
        if (best === EOS) break;
        ids.push(best);
        const nx = await this.decodeStep(enc, cur.cache, [best], cur.past);
        if (cur !== st) disposeCache(cur.cache);
        cur = nx; logits = nx.logits;
        // On wasm a decoder run settles without returning to the event loop: let the page (and a
        // newer call that should stop this pass) in between tokens
        if (alive) await yieldToPage();
      }
    } finally {
      if (cur !== st) disposeCache(cur.cache);
    }
    return ids;
  }

  // log P(ids, then end-of-text) from a prompt state, in ONE decoder call (teacher forcing).
  // `bare` is the same without its final punctuation token when that token is a lone . ? or !,
  // read from the same call (EOS one position earlier). With `keepRows`, `rows` is every position's
  // logits ([ids.length * VOCAB]: row k predicts token k + 1).
  async scoreIds(enc, st, ids, keepRows = false) {
    if (!ids.length) return { lp: logSoftmaxAt(st.last, 0, EOS), bare: null };
    const r = await this.decodeStep(enc, st.cache, ids, st.past);
    disposeCache(r.cache);
    let lp = logSoftmaxAt(st.last, 0, ids[0]);
    let bare = null;
    for (let k = 0; k < ids.length - 1; k++) {
      if (k === ids.length - 2 && FINAL_MARKS.has(this.tokenizer.decode([ids[k + 1]]))) bare = lp + logSoftmaxAt(r.logits, k, EOS);
      lp += logSoftmaxAt(r.logits, k, ids[k + 1]);
    }
    lp += logSoftmaxAt(r.logits, ids.length - 1, EOS);
    return keepRows ? { lp, bare, rows: r.logits } : { lp, bare };
  }
}

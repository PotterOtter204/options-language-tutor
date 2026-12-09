// The on-device speech recogniser behind one switch: Cohere Transcribe 2 Nano on onnxruntime-web
// (WebGPU, or wasm when the browser has no WebGPU adapter). A model that is not on the device yet
// is downloaded from Hugging Face first and kept in the browser's storage.

import { reactive } from "../reactive.js";
import { APIError } from "../errors.js";
import { LangLex } from "../local/LangLex.js";
import { CohereModel, detectBackend, isDownloaded } from "./cohere/model.js";
import { MODEL, log } from "./cohere/store.js";
import { steeredTranscribe, partialTranscribe } from "./cohere/steering.js";

/** What the speech model is doing, for the banner on screen.
 *  phase: downloading · loading · ready · error · idle */
export const ModelActivity = {
  shared: reactive({ label: "", phase: "idle", progress: 0, error: null }),
};

const inBrowser = typeof window !== "undefined" && typeof navigator !== "undefined";

/** A failure as a short sentence for the banner. */
function describe(e) {
  if (e instanceof TypeError && /fetch|network|load failed/i.test(e.message)) return "The model could not be downloaded. Check the connection.";
  if (e?.name === "QuotaExceededError") return "There is not enough storage on this device for the model.";
  return e?.message || String(e);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Exactly one model is in memory at a time. All model work runs through one queue, so only one
 *  onnxruntime run is ever in flight. */
export class ASRHub {
  static specs = [
    { key: "cohere", label: "Cohere Transcribe 2 Nano", repo: MODEL.repo },
  ];

  constructor() {
    this.key = "cohere";
    this.engine = null;
    this.phase = "unloaded"; // unloaded | downloading | loading | ready | error
    this.progress = 0;
    this.error = null;
    this.loadSeconds = null;
    this.job = null;
    this.generation = 0;
    this.backend = null;
    this.backendPromise = null;
    this.downloaded = false;
    this.queue = Promise.resolve();
    this.epoch = 0;
    this.lastPartial = null;
    if (inBrowser) this.checkDownloaded();
  }

  get activeKey() { return this.key; }

  spec(key) { return ASRHub.specs.find((s) => s.key === key) ?? null; }

  status() {
    const s = this.spec(this.key);
    const out = {
      engine: "cohere_transcribe",
      model: s.repo,
      status: this.phase,
      error: this.error ?? null,
      load_s: this.loadSeconds ?? null,
      default_margin: 6.0,
      key: this.key,
      label: s.label,
      on_device: true,
      available: ASRHub.specs.map((x) => ({ key: x.key, label: x.label, installed: true, downloaded: this.downloaded })),
    };
    if (this.phase === "downloading") out.progress = this.progress;
    const ep = this.engine?.ep ?? this.backend?.ep;
    if (ep) out.backend = ep;
    return out;
  }

  switchTo(newKey) {
    if (!this.spec(newKey)) throw new APIError("unknown speech model");
    if (newKey !== this.key) {
      this.key = newKey;
      try { localStorage.setItem("habla.asrEngine", newKey); } catch {}
      this.restart();
    } else {
      this.preload();
    }
  }

  preload() {
    if (this.job || this.phase === "ready") return;
    this.restart();
  }

  /** Start with the engine the learner picked last time. */
  restoreChoice(saved) {
    if (saved != null && this.spec(saved)) this.key = saved;
  }

  detect() {
    if (!this.backendPromise) {
      this.backendPromise = detectBackend().then((b) => (this.backend = b));
    }
    return this.backendPromise;
  }

  async checkDownloaded() {
    try {
      const b = await this.detect();
      if (await isDownloaded(b)) this.downloaded = true;
    } catch {}
  }

  /** Drop whatever is loaded and bring up the active engine. */
  restart() {
    const gen = ++this.generation;
    const old = this.engine;
    this.engine = null;
    this.phase = "loading";
    this.error = null;
    this.loadSeconds = null;
    const wanted = this.spec(this.key);
    this.publish(wanted.label, "loading", 0, null);
    const set = (change) => { if (gen === this.generation) change(); };
    const task = (async () => {
      if (old) await this.enqueue(() => old.release());
      try {
        const backend = await this.detect();
        const model = new CohereModel();
        const t0 = performance.now();
        await model.load(backend, (phase, p) => {
          if (gen !== this.generation) return;
          this.phase = phase;
          this.progress = phase === "downloading" ? p : 0;
          this.publish(wanted.label, phase, p, null);
        });
        const secs = (performance.now() - t0) / 1000;
        let kept = false;
        set(() => {
          this.engine = model;
          this.phase = "ready";
          this.loadSeconds = Math.round(secs * 100) / 100;
          this.downloaded = true;
          this.job = null;
          kept = true;
        });
        if (kept) this.publish(wanted.label, "ready", 1, null);
        else await model.release();
      } catch (e) {
        const message = describe(e);
        log("load failed: " + (e?.stack || e?.message || e));
        set(() => { this.phase = "error"; this.error = message; this.job = null; });
        if (gen === this.generation) this.publish(wanted.label, "error", 0, message);
      }
    })();
    if (gen === this.generation) this.job = task;
  }

  publish(label, phase, progress, error) {
    const m = ModelActivity.shared;
    m.label = label;
    m.phase = phase;
    m.progress = progress;
    m.error = error;
  }

  /** The loaded engine, waiting for a download/load in progress. Errors if loading failed. */
  async ready() {
    if (!this.job && !this.engine && this.phase !== "error") this.preload();
    for (;;) {
      if (this.engine) return this.engine;
      if (this.phase === "error") throw new APIError(`The speech model could not load: ${this.error ?? "unknown error"}`);
      if (this.job) await this.job;
      else await sleep(150);
    }
  }

  /** Run `fn` after every model call queued before it. */
  enqueue(fn) {
    const run = this.queue.then(() => fn());
    this.queue = run.catch(() => {});
    return run;
  }

  /** `pcm`: 16 kHz mono Float32Array. Result keys: text, free_text, steered, matched_kind, gap,
   *  margin, ms, audio_s, onset_ms, words, model, … plus "engine": activeKey. */
  async transcribe(pcm, options = {}) {
    this.epoch++; // a live pass in flight gives way
    // The next partial is of a take this recognition may have ended: no earlier text carries over
    this.lastPartial = null;
    const samples = pcm instanceof Float32Array ? pcm : Float32Array.from(pcm ?? []);
    await this.ready();
    const out = await this.enqueue(async () => {
      const e = await this.ready();
      return steeredTranscribe(e, samples, options, {
        foreignWords: (text, lang) => LangLex.shared.foreignWords(text, lang),
        modelId: MODEL.repo,
      });
    });
    out.engine = this.activeKey;
    return out;
  }

  /** Live partial: { text, free_text, steered, ms }. Uses lang, expected, margin. A newer call
   *  makes a pass in flight stop at its next token and answer with what it has. */
  async transcribePartial(pcm, options = {}) {
    // Live partials never wait for a model that is still arriving
    if (!this.engine) return { text: "", free_text: "", steered: false, ms: 0 };
    const mine = ++this.epoch;
    const alive = () => this.epoch === mine;
    const samples = pcm instanceof Float32Array ? pcm : Float32Array.from(pcm ?? []);
    return this.enqueue(async () => {
      const e = this.engine;
      if (!e) return { text: "", free_text: "", steered: false, ms: 0 };
      // A shorter clip than the last partial's is a new recording: its earlier text does not carry over
      if (this.lastPartial && samples.length < this.lastPartial.samples) this.lastPartial = null;
      const r = await partialTranscribe(e, samples, options, alive, this.lastPartial?.result ?? null);
      if (!r.superseded) this.lastPartial = { samples: samples.length, result: { text: r.text, free_text: r.free_text, steered: r.steered } };
      return r;
    });
  }

  static shared = new ASRHub();
}

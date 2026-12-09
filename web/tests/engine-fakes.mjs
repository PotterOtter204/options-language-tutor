// Stand-ins for the modules the engine drives (see engine-hooks.mjs). Every call is written to
// `calls`; the backend's answers come from `API.handler`, set by each test.

import { APIError } from "../js/errors.js";

export const calls = [];
const note = (mod, name, args) => calls.push({ mod, name, args, at: Date.now() });

// MARK: API

export const API = {
  /** async (method, path, payload) => answer; throws to fail the call. */
  handler: async () => ({}),
  beginPreview() { note("API", "beginPreview", []); },
  endPreview() { note("API", "endPreview", []); },
  async get(path, query = {}) {
    note("API", "get", [path, query]);
    await Promise.resolve();
    return API.handler("GET", path, query);
  },
  async post(path, body = {}) {
    note("API", "post", [path, body]);
    await Promise.resolve();
    return API.handler("POST", path, body);
  },
  async voice() { throw new APIError("No recorded voice for this line."); },
};

export function plain(text) {
  const folded = String(text ?? "").toLowerCase().normalize("NFD").replace(/\p{M}+/gu, "");
  return folded.split(/[^a-zA-Z0-9]+/).filter((w) => w.length > 0).join(" ");
}

// MARK: Audio

export class AudioSession {
  static configure() {}
  static activate() {}
}

export class Recorder {
  constructor() {
    this.voiceAt = 0;
    this.epoch = 0;
    this.level = 0;
    this.isPaused = false;
    this.isActive = false;
    /** What `stop()` hands back next. */
    this.next = { wav: new Float32Array(16000), onsetMs: 420, seconds: 1.0 };
  }
  async start() { note("Recorder", "start", []); this.isActive = true; this.isPaused = false; this.epoch += 1; }
  rearm() { note("Recorder", "rearm", []); this.epoch += 1; this.voiceAt = 0; }
  pause() { note("Recorder", "pause", []); if (this.isActive) this.isPaused = true; }
  resume() { note("Recorder", "resume", []); if (this.isActive) this.isPaused = false; }
  async snapshot() { note("Recorder", "snapshot", []); return this.isActive ? new Float32Array(8000) : null; }
  async stop() {
    note("Recorder", "stop", []);
    const was = this.isActive;
    this.isActive = false;
    await new Promise((r) => setTimeout(r, 5));
    return was ? this.next : { wav: null, onsetMs: null, seconds: 0 };
  }
  cancel() { note("Recorder", "cancel", []); this.isActive = false; }
  release() { note("Recorder", "release", []); this.isActive = false; }
}

export class Speaker {
  /** How long a line takes, in milliseconds. */
  static lineMs = 30;
  constructor() { this.waiting = []; }
  stop() {
    note("Speaker", "stop", []);
    const w = this.waiting;
    this.waiting = [];
    for (const f of w) f();
  }
  speak(text, rate = 1, lips = null, voice = null) {
    note("Speaker", "speak", [text, rate, lips != null, voice]);
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => {
        this.waiting = this.waiting.filter((f) => f !== done);
        resolve();
      }, Speaker.lineMs);
      this.waiting.push(done);
    });
  }
}

export class Ambience {
  get isPlaying() { return false; }
  start(scene, volume, fade = 0.6) { note("Ambience", "start", [scene, volume, fade]); }
  async stop(fade = 0.3) { note("Ambience", "stop", [fade]); }
  stopNow() { note("Ambience", "stopNow", []); }
}

// MARK: Stage

export class Stage {
  constructor() {
    this.ready = true;
    this.problem = null;
    this.characterKey = "marta";
  }
  setVariant(id) { note("Stage", "setVariant", [id]); }
  preview(what) { note("Stage", "preview", [what]); }
  setCharacter(key) { note("Stage", "setCharacter", [key]); this.characterKey = key; }
  setDuo(host, guest) { note("Stage", "setDuo", [host, guest]); }
  turn(key) { note("Stage", "turn", [key]); }
  endDuo() { note("Stage", "endDuo", []); }
  set(state) { note("Stage", "set", [state]); }
  speak(text, seconds) { note("Stage", "speak", [text, seconds]); }
  setLight(key) { note("Stage", "setLight", [key]); }
  stopSpeech() { note("Stage", "stopSpeech", []); }
  lips(text) { note("Stage", "lips", [text]); return { prepare: async () => true, start() {}, reach() {}, cancel() {} }; }
  setActive(on) { note("Stage", "setActive", [on]); }
}
Stage.shared = new Stage();
export function StageView() { return null; }

// MARK: ASRHub

export class ModelActivity {}
ModelActivity.shared = { label: "", phase: "ready", progress: 1, error: null };

export class ASRHub {
  constructor() { this.activeKey = "cohere"; }
  status() { return { engine: "cohere", key: "cohere", status: "ready", available: [] }; }
  switchTo() {}
  preload() {}
  restoreChoice() {}
  async transcribe(pcm, options) {
    note("ASRHub", "transcribe", [options]);
    return { text: options?.expected?.[0] ?? "", steered: false, ms: 1, onset_ms: 300, engine: "cohere" };
  }
  async transcribePartial(pcm, options) {
    note("ASRHub", "transcribePartial", [options]);
    return { text: "", ms: 1 };
  }
}
ASRHub.shared = new ASRHub();

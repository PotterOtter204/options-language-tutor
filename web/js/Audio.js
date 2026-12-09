// Sound in and out: the audio session, the microphone (Recorder), the room under a line (Ambience)
// and the voice (Speaker).
//
// Browsers start sound only after a tap: `AudioSession.activate()` is called from tap handlers and
// unlocks the one output AudioContext, the reusable media element and the speech synthesiser.
// Recorded audio is a Float32Array of 16 kHz mono samples (-1…1). Host times are
// performance.now() / 1000 (seconds).

import { APIError, CancellationError } from "./errors.js";
import { API } from "./API.js";

const SAMPLE_RATE = 16000;
const now = () => performance.now() / 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hasWindow = typeof window !== "undefined";

/** A silent 16-bit mono WAV of `n` samples, used to unlock the media element inside a tap. */
function silentWav(n = 800, rate = 8000) {
  const out = new Uint8Array(44 + n * 2);
  const v = new DataView(out.buffer);
  const tag = (at, s) => { for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i); };
  tag(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); tag(8, "WAVE");
  tag(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  tag(36, "data"); v.setUint32(40, n * 2, true);
  return out;
}

/** Samples at `rate` → 16 kHz, with the browser's resampler, or linear interpolation if it fails. */
async function resampleTo16k(samples, rate) {
  if (rate === SAMPLE_RATE) return samples.slice();
  const len = Math.ceil((samples.length * SAMPLE_RATE) / rate);
  if (len <= 0) return new Float32Array(0);
  try {
    const Offline = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
    const off = new Offline(1, len, SAMPLE_RATE);
    const buf = off.createBuffer(1, samples.length, rate);
    buf.copyToChannel(samples, 0);
    const src = off.createBufferSource();
    src.buffer = buf; src.connect(off.destination); src.start();
    return (await off.startRendering()).getChannelData(0).slice();
  } catch {
    const out = new Float32Array(len), r = rate / SAMPLE_RATE;
    for (let i = 0; i < len; i++) {
      const x = i * r, i0 = Math.floor(x), f = x - i0;
      out[i] = (samples[i0] || 0) * (1 - f) + (samples[i0 + 1] || 0) * f;
    }
    return out;
  }
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// AudioSession
// ─────────────────────────────────────────────────────────────────────────────────────────────

let output = null;          // the one output AudioContext
let media = null;           // the reusable media element (lines said at another speed)
let mediaPrimed = false;
let mediaBusy = false;
let synthPrimed = false;
const captureContexts = new Set();  // the microphone's contexts, resumed with the output on a tap

function setSessionType(type) {
  try {
    if (hasWindow && navigator.audioSession && navigator.audioSession.type !== type) navigator.audioSession.type = type;
  } catch {}
}

/// The app's one audio session.
///
/// Where the browser lets the page choose (`navigator.audioSession`), it is "playback" until the
/// microphone is allowed, so the voice plays through headphones and even with the ringer off, and
/// "play-and-record" once the recorder has the microphone, so the voice and the microphone can
/// share it. Elsewhere the browser decides.
export class AudioSession {
  /// Called at start, so the first line the voice says already follows the user's headphones.
  /// Only sets the session type; nothing plays until a tap unlocks sound.
  static configure() {
    if (!hasWindow) return;
    // Until the microphone is allowed, a record-capable session could raise the permission prompt as
    // soon as the voice speaks. `Recorder` switches to "play-and-record" once it has the microphone.
    setSessionType("playback");
    try {
      navigator.permissions?.query({ name: "microphone" }).then((p) => {
        if (p.state === "granted") setSessionType("play-and-record");
      }, () => {});
    } catch {}
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && output && output.state !== "running" && output.state !== "closed") {
        output.resume().catch(() => {});
      }
    });
  }

  /// Called from tap handlers; safe to call again and again. Creates or resumes the output context
  /// inside the gesture, and unlocks the media element and the speech synthesiser the same way.
  static activate() {
    if (!hasWindow) return;
    try {
      const ctx = AudioSession.output();
      if (ctx && ctx.state !== "running") {
        ctx.resume().catch(() => {});
        // A one-sample buffer played inside the gesture is what unlocks some Safari versions
        const b = ctx.createBuffer(1, 1, ctx.sampleRate);
        const s = ctx.createBufferSource();
        s.buffer = b; s.connect(ctx.destination); s.start(0);
      }
    } catch {}
    for (const c of captureContexts) if (c.state !== "running" && c.state !== "closed") c.resume().catch(() => {});
    if (!mediaPrimed && !mediaBusy) {
      try {
        const el = AudioSession.media();
        const url = URL.createObjectURL(new Blob([silentWav()], { type: "audio/wav" }));
        el.src = url;
        const p = el.play();
        const done = () => { if (!mediaBusy) el.pause(); URL.revokeObjectURL(url); };
        if (p && p.then) p.then(() => { mediaPrimed = true; done(); }, done);
      } catch {}
    }
    if (!synthPrimed && "speechSynthesis" in window) {
      try {
        // The synthesiser, too, only speaks after it has been asked to inside a tap
        if (!speechSynthesis.speaking && !speechSynthesis.pending) {
          const u = new SpeechSynthesisUtterance(" ");
          u.volume = 0;
          speechSynthesis.speak(u);
        }
        synthPrimed = true;
      } catch {}
    }
  }

  /// The one output AudioContext (created suspended if no tap has unlocked sound yet).
  static output() {
    if (output && output.state !== "closed") return output;
    if (!hasWindow) return null;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    output = new Ctx();
    // Calls, Siri and other apps can interrupt the context; bring it back when the system allows
    output.addEventListener?.("statechange", () => {
      if (output.state === "suspended" && hasWindow && document.visibilityState === "visible") output.resume().catch(() => {});
    });
    return output;
  }

  /// The output context, resumed: true once it runs (false if it could not start within `ms`).
  static async ready(ms = 600) {
    const ctx = AudioSession.output();
    if (!ctx) return false;
    if (ctx.state === "running") return true;
    try { await Promise.race([ctx.resume(), sleep(ms)]); } catch {}
    return ctx.state === "running";
  }

  /// The reusable media element, for a line said at another speed (it keeps the pitch).
  static media() {
    if (!media && hasWindow) {
      media = new Audio();
      media.preload = "auto";
      media.setAttribute("playsinline", "");
    }
    return media;
  }

  /// From the sound leaving the page to reaching the ear (s).
  static get outputLatency() {
    const c = output;
    if (!c) return 0;
    const l = (Number(c.outputLatency) || 0) + (Number(c.baseLatency) || 0);
    return Number.isFinite(l) && l > 0 && l < 1 ? l : 0;
  }

  /// Record-and-play session. Used before the microphone starts.
  static record() { setSessionType("play-and-record"); }

  /// Back to playback only, when the microphone could not be had.
  static playback() { setSessionType("playback"); }

  static set mediaBusy(v) { mediaBusy = v; }
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Recorder
// ─────────────────────────────────────────────────────────────────────────────────────────────

function microphoneError(e) {
  const name = e?.name ?? "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
    return new APIError("Habla needs the microphone. Allow it for this page, then try again.");
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError" || name === "OverconstrainedError") {
    return new APIError("No microphone was found.");
  }
  if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") {
    return new APIError("The microphone is busy. Close other apps using it, then try again.");
  }
  return new APIError("Could not start the microphone. Try again.");
}

/// Microphone capture for one learner turn: it keeps everything said since the turn was armed,
/// measures speech onset, and hands out 16 kHz snapshots.
///
/// Headphones coming and going, interruptions such as a phone call, and other hardware changes can
/// end the microphone's track or stop its context. The recorder watches for them and, while the
/// microphone is held, brings the capture back.
export class Recorder {
  #chunks = [];
  #count = 0;
  #sampleRate = 48000;

  #stream = null;
  #ctx = null;
  #source = null;
  #proc = null;
  #held = false;          // the microphone is in use (between start and release)
  #interrupted = false;
  #wiring = Promise.resolve();  // serialises the capture wiring between callers and the audio events
  #releases = 0;

  #active = false;
  #paused = false;
  #t0 = 0;
  #pausedAt = 0;
  #pausedTotal = 0;
  #loud = 0;
  #onset = null;
  #voiceAt = 0;
  #epoch = 0;
  #level = 0;

  /// When speech was last heard (performance.now() / 1000), or 0 if nothing has been said this turn.
  get voiceAt() { return this.#voiceAt; }
  /// Bumped whenever the turn is re-armed, so stale recognition results can be told apart.
  get epoch() { return this.#epoch; }
  get level() { return this.#active && !this.#paused ? this.#level : 0; }
  get isPaused() { return this.#paused; }
  get isActive() { return this.#active; }

  constructor() {
    // A hidden page can lose the microphone (its track ends, its context stops): when the page is
    // shown again, bring the capture back if the microphone is still in use
    if (hasWindow && typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState !== "visible" || !this.#held) return;
        if (this.#ctx?.state !== "interrupted") this.#interrupted = false;
        this.#reconnect();
      });
    }
  }

  #wire(op) {
    const run = this.#wiring.then(op, op);
    this.#wiring = run.catch(() => {});
    return run;
  }

  async #prepare() {
    if (!hasWindow || !window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      throw new APIError("The microphone needs a secure (https) connection.");
    }
    await this.#hold();
  }

  /// Take the microphone: stream open, capture wired, context running.
  #hold() {
    return this.#wire(async () => {
      const releases = this.#releases;
      this.#interrupted = false;
      // Record-and-play before the microphone opens, so the two can share the session
      AudioSession.record();
      try {
        await this.#connect();
      } catch (e) {
        if (!this.#held) AudioSession.playback();
        throw e;
      }
      if (releases !== this.#releases) {
        // Let go while the microphone was being taken
        this.#teardown();
        throw new CancellationError();
      }
      this.#held = true;
    });
  }

  /// Make sure the stream is live, the capture is wired to it and the context is running.
  /// The caller holds the wiring.
  async #connect() {
    const live = this.#stream && this.#stream.getAudioTracks().some((t) => t.readyState === "live");
    if (!live) {
      this.#unwire();
      if (this.#stream) this.#stream.getTracks().forEach((t) => t.stop());
      this.#stream = null;
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
      } catch (e) {
        throw microphoneError(e);
      }
      if (!stream.getAudioTracks().length) {
        stream.getTracks().forEach((t) => t.stop());
        throw new APIError("No microphone was found.");
      }
      this.#stream = stream;
      for (const t of stream.getAudioTracks()) {
        t.addEventListener("ended", () => { if (this.#stream === stream) this.#reconnect(); });
      }
    }
    if (!this.#ctx || this.#ctx.state === "closed") {
      this.#unwire();
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      this.#ctx = ctx;
      captureContexts.add(ctx);
      ctx.addEventListener?.("statechange", () => this.#stateChanged(ctx));
      this.#retime(ctx.sampleRate);
    }
    if (!this.#source) {
      const ctx = this.#ctx;
      const source = ctx.createMediaStreamSource(this.#stream);
      const proc = ctx.createScriptProcessor(2048, 1, 1);
      proc.onaudioprocess = (e) => this.#take(e.inputBuffer.getChannelData(0));
      source.connect(proc);
      proc.connect(ctx.destination);
      this.#source = source;
      this.#proc = proc;
    }
    if (this.#ctx.state !== "running") {
      try { await Promise.race([this.#ctx.resume(), sleep(1000)]); } catch {}
    }
  }

  #unwire() {
    if (this.#proc) { this.#proc.onaudioprocess = null; try { this.#proc.disconnect(); } catch {} }
    if (this.#source) { try { this.#source.disconnect(); } catch {} }
    this.#proc = null;
    this.#source = null;
  }

  #teardown() {
    this.#unwire();
    if (this.#stream) this.#stream.getTracks().forEach((t) => t.stop());
    this.#stream = null;
    if (this.#ctx) {
      captureContexts.delete(this.#ctx);
      if (this.#ctx.state !== "closed") this.#ctx.close().catch(() => {});
    }
    this.#ctx = null;
  }

  #stateChanged(ctx) {
    if (ctx !== this.#ctx) return;
    if (ctx.state === "interrupted") {
      // The system has stopped the capture; leave it until the interruption ends
      this.#interrupted = true;
    } else if (ctx.state === "running") {
      this.#interrupted = false;
    } else if (ctx.state === "suspended" && this.#held) {
      this.#interrupted = false;
      this.#reconnect();
    }
  }

  /// The capture context's rate changed: carry what this turn has already recorded over to the new
  /// rate, so the turn's audio is not a mix of two rates.
  #retime(rate) {
    if (rate === this.#sampleRate) return;
    if (this.#count > 0) {
      const all = Recorder.resample(this.#joined(), this.#sampleRate, rate);
      this.#chunks = all.length ? [all] : [];
      this.#count = all.length;
    }
    this.#sampleRate = rate;
  }

  static resample(x, inRate, outRate) {
    const count = Math.trunc((x.length * outRate) / inRate);
    if (!(count > 0) || x.length <= 1) return new Float32Array(0);
    const step = inRate / outRate;
    const out = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const p = i * step;
      const j = Math.min(Math.trunc(p), x.length - 2);
      const f = Math.min(1, p - j);
      out[i] = x[j] + (x[j + 1] - x[j]) * f;
    }
    return out;
  }

  /// After a lost track, interruption or stopped context: if the microphone is in use, bring the
  /// capture back.
  #reconnect(attempt = 0) {
    this.#wire(async () => {
      if (!this.#held || this.#interrupted) return;
      try {
        await this.#connect();
      } catch (e) {
        // Straight after a route change the input can briefly be missing; try again shortly
        if (attempt >= 5) {
          console.warn("Habla: could not restart the microphone:", e);
          return;
        }
        setTimeout(() => this.#reconnect(attempt + 1), 300);
      }
    });
  }

  #take(data) {
    const n = data.length;
    const t = now();
    if (!this.#active || this.#paused) return;
    this.#chunks.push(new Float32Array(data));
    this.#count += n;
    // Analyse in ~20 ms windows whatever buffer size the hardware delivers
    const win = Math.max(64, Math.trunc(this.#sampleRate * 0.02));
    let i = 0;
    while (i < n) {
      const m = Math.min(win, n - i);
      let e = 0;
      for (let j = i; j < i + m; j++) e += data[j] * data[j];
      const rms = Math.sqrt(e / m);
      this.#level = rms;
      if (rms > 0.02) this.#voiceAt = t;
      if (this.#onset == null) {
        this.#loud = rms > 0.025 ? this.#loud + 1 : 0;
        if (this.#loud >= 4) this.#onset = Math.max(0, (t - this.#t0 - this.#pausedTotal) * 1000 - 90);
      }
      i += m;
    }
  }

  #joined() {
    const all = new Float32Array(this.#count);
    let o = 0;
    for (const c of this.#chunks) { all.set(c, o); o += c.length; }
    return all;
  }

  async start() {
    await this.#prepare();
    this.rearm();
    this.#active = true;
    this.#paused = false;
  }

  /// Forget what was said and listen afresh.
  rearm() {
    this.#chunks = [];
    this.#count = 0;
    this.#epoch += 1;
    this.#t0 = now();
    this.#onset = null;
    this.#pausedTotal = 0;
    this.#loud = 0;
    this.#voiceAt = 0;
  }

  pause() {
    if (this.#active && !this.#paused) {
      this.#paused = true;
      this.#pausedAt = now();
    }
  }

  resume() {
    if (this.#active && this.#paused) {
      this.#paused = false;
      this.#pausedTotal += now() - this.#pausedAt;
    }
  }

  /// 16 kHz audio of everything recorded so far (recording continues), or null while it is silent.
  async snapshot() {
    const pcm = this.#active ? this.#joined() : new Float32Array(0);
    const rate = this.#sampleRate;
    return pcm.length === 0 ? null : Recorder.encode(pcm, rate);
  }

  async stop() {
    const pcm = this.#joined(), rate = this.#sampleRate, on = this.#onset, was = this.#active;
    this.#active = false;
    this.#chunks = [];
    this.#count = 0;
    if (!was) return { wav: null, onsetMs: null, seconds: 0 };
    return { wav: await Recorder.encode(pcm, rate), onsetMs: on == null ? null : Math.round(on), seconds: pcm.length / rate };
  }

  cancel() {
    this.#active = false;
    this.#chunks = [];
    this.#count = 0;
  }

  /// Let go of the microphone (the recording indicator goes out).
  release() {
    this.cancel();
    this.#releases += 1;
    this.#wire(async () => {
      this.#held = false;
      this.#teardown();
    });
  }

  /// Resample to 16 kHz mono and trim the silence either side. Null if nothing was said.
  static async encode(input, inRate) {
    const rate = SAMPLE_RATE;
    const pcm = await resampleTo16k(input, inRate);
    if (pcm.length === 0) return null;

    const win = 320;
    const energy = [];
    for (let i = 0; i + win <= pcm.length; i += win) {
      let e = 0;
      for (let j = i; j < i + win; j++) e += pcm[j] * pcm[j];
      energy.push(Math.sqrt(e / win));
    }
    let peak = 0;
    for (const e of energy) if (e > peak) peak = e;
    if (peak < 0.003) return null;
    const floor = Math.max(0.003, peak * 0.08);
    const firstIx = energy.findIndex((e) => e > floor);
    let lastIx = -1;
    for (let k = energy.length - 1; k >= 0; k--) if (energy[k] > floor) { lastIx = k; break; }
    if (firstIx < 0 || lastIx < 0) return null;
    const first = firstIx * win, last = (lastIx + 1) * win;
    if (last - first < Math.trunc(rate * 0.15)) return null;
    const pad = Math.trunc(rate / 4);
    const slice = pcm.slice(Math.max(0, first - pad), Math.min(pcm.length, last + pad));
    for (let i = 0; i < slice.length; i++) slice[i] = Math.max(-1, Math.min(1, slice[i]));
    return slice;
  }
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Ambience
// ─────────────────────────────────────────────────────────────────────────────────────────────

const roomBuffers = new Map();  // scene → Promise<AudioBuffer | null>

function roomBuffer(scene) {
  let p = roomBuffers.get(scene);
  if (!p) {
    p = (async () => {
      const ctx = AudioSession.output();
      if (!ctx) return null;
      const url = new URL(`../assets/ambience/ambience-${scene}.m4a`, import.meta.url);
      let bytes;
      try {
        const r = await fetch(url);
        if (!r.ok) return null;
        bytes = await r.arrayBuffer();
      } catch {
        roomBuffers.delete(scene);  // the network may come back
        return null;
      }
      try {
        return await new Promise((resolve, reject) => {
          const q = ctx.decodeAudioData(bytes, resolve, reject);
          if (q && q.then) q.then(resolve, reject);
        });
      } catch {
        return null;
      }
    })();
    roomBuffers.set(scene, p);
  }
  return p;
}

/** A looped buffer with a volume that fades, as the room's player. */
class LoopPlayer {
  constructor(ctx, buffer) {
    this.ctx = ctx;
    this.buffer = buffer;
    this.gain = ctx.createGain();
    this.gain.gain.value = 0;
    this.gain.connect(ctx.destination);
    this.source = null;
  }

  get duration() { return this.buffer.duration; }
  get isPlaying() { return this.source != null; }

  play(at) {
    this.pause();
    const s = this.ctx.createBufferSource();
    s.buffer = this.buffer;
    s.loop = true;
    s.connect(this.gain);
    s.start(0, Math.max(0, Math.min(at, this.buffer.duration)));
    this.source = s;
    AudioSession.ready();
  }

  pause() {
    if (!this.source) return;
    try { this.source.stop(); } catch {}
    this.source.disconnect();
    this.source = null;
  }

  set volume(v) {
    const g = this.gain.gain;
    g.cancelScheduledValues(this.ctx.currentTime);
    g.value = v;
  }

  setVolume(v, fade) {
    const g = this.gain.gain, t = this.ctx.currentTime;
    const from = g.value;
    g.cancelScheduledValues(t);
    g.setValueAtTime(from, t);
    if (fade > 0) g.linearRampToValueAtTime(v, t + fade); else g.setValueAtTime(v, t);
  }

  dispose() {
    this.pause();
    try { this.gain.disconnect(); } catch {}
  }
}

/// The room under a line: a scene's background sound (`ambience-<scene>.m4a`), looped at the volume
/// the line's listening conditions ask for. It plays only while the learner listens and is faded out
/// before the microphone opens, so the recogniser never hears it.
export class Ambience {
  #player = null;
  #scene = "";
  #fading = null;      // { cancel() } while a fade-out is under way
  #wanted = null;      // { volume, fade } asked for while the scene's sound is still loading
  #loading = 0;

  get isPlaying() { return this.#player?.isPlaying ?? false; }

  #load(scene) {
    if (!(scene !== this.#scene || this.#player == null)) return;
    if (scene === this.#scene && this.#loading) return;
    this.#player?.dispose();
    this.#player = null;
    this.#scene = scene;
    const ticket = ++this.#loading;
    roomBuffer(scene).then((buffer) => {
      if (ticket !== this.#loading) return;
      this.#loading = 0;
      if (scene !== this.#scene || !buffer) { this.#wanted = null; return; }
      const ctx = AudioSession.output();
      this.#player = new LoopPlayer(ctx, buffer);
      const w = this.#wanted;
      this.#wanted = null;
      if (w) this.start(scene, w.volume, w.fade);
    });
  }

  /// Bring the room up to `volume` (0…1) over `fade` seconds; a scene without a recording stays quiet.
  start(scene, volume, fade = 0.6) {
    this.#fading?.cancel();
    this.#fading = null;
    if (!(volume > 0)) { this.stopNow(); return; }
    this.#load(scene);
    const p = this.#player;
    if (!p) { if (this.#loading) this.#wanted = { volume, fade }; return; }
    if (!p.isPlaying) {
      p.volume = 0;
      // Somewhere new in the loop each time, so the same clatter doesn't come with every line
      p.play(Math.random() * Math.max(0.1, p.duration - 1));
    }
    p.setVolume(volume, fade);
  }

  /// Fade the room out and wait until it is silent.
  async stop(fade = 0.3) {
    this.#wanted = null;
    const p = this.#player;
    if (!p || !p.isPlaying) return;
    p.setVolume(0, fade);
    let cancelled = false, timer, wake;
    const task = new Promise((resolve) => {
      wake = resolve;
      timer = setTimeout(() => { if (!cancelled) p.pause(); resolve(); }, (fade + 0.05) * 1000);
    });
    this.#fading = { cancel() { cancelled = true; clearTimeout(timer); wake(); } };
    await task;
  }

  stopNow() {
    this.#fading?.cancel();
    this.#fading = null;
    this.#wanted = null;
    if (this.#player) {
      this.#player.pause();
      this.#player.volume = 0;
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Speaker
// ─────────────────────────────────────────────────────────────────────────────────────────────

function decode(bytes) {
  const ctx = AudioSession.output();
  if (!ctx) return Promise.resolve(null);
  // decodeAudioData takes the buffer over, so give it a copy
  const copy = bytes.slice(0);
  return new Promise((resolve) => {
    try {
      const q = ctx.decodeAudioData(copy, resolve, () => resolve(null));
      if (q && q.then) q.then(resolve, () => resolve(null));
    } catch {
      resolve(null);
    }
  });
}

function isWav(bytes) {
  const b = new Uint8Array(bytes, 0, Math.min(4, bytes.byteLength));
  return b.length === 4 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46;
}

/** True when there is a speech synthesiser with at least one voice (voices can take a moment to load). */
async function synthesiserReady() {
  if (!hasWindow || !("speechSynthesis" in window) || typeof SpeechSynthesisUtterance === "undefined") return false;
  try {
    if (speechSynthesis.getVoices().length) return true;
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 300);
      speechSynthesis.addEventListener?.("voiceschanged", () => { clearTimeout(t); resolve(); }, { once: true });
    });
    return speechSynthesis.getVoices().length > 0;
  } catch {
    return false;
  }
}

let spanishVoice;
function findSpanishVoice() {
  if (spanishVoice) return spanishVoice;
  const voices = speechSynthesis.getVoices?.() ?? [];
  const norm = (v) => (v.lang || "").replace("_", "-").toLowerCase();
  spanishVoice = voices.find((v) => norm(v) === "es-mx") ?? voices.find((v) => norm(v) === "es-es")
    ?? voices.find((v) => norm(v).startsWith("es")) ?? null;
  return spanishVoice;
}

/// The voice: recordings bundled with the app, with the system Spanish voice as a fallback.
///
/// A line said with `lips` (the character's mouth) starts only once both are ready: the recording is
/// loaded and decoded, and the mouth's timeline is built in the stage. That timeline is fitted to the
/// recording itself: the mouth talks through the stretches where the voice sounds and rests in its
/// pauses, rather than spreading the text evenly over the line. The sound is then scheduled a moment
/// ahead on the audio clock and the mouth is told when it will be heard, output latency (Bluetooth
/// routes add 0.15–0.3 s) included.
export class Speaker {
  /// How far ahead the sound is scheduled once everything is ready, so the mouth hears of it in time.
  static lead = 0.1;

  #player = null;       // { stop() } for the recording being played
  #waiting = null;
  #seq = 0;
  /// A recording, and the stretches where the voice sounds in it (s, in order): the files carry a
  /// little silence at each end, and the voice pauses within a line.
  #cache = new Map();   // key → { data, runs, decodable }
  #last = null;         // { key, buffer }: the last recording decoded, kept for "hear it again"
  /// What moves with the line being said (the character's mouth), once it is ready.
  #follower = null;
  /// The system voice's line being said, to tell its events from those of a stopped one.
  #utterance = null;

  stop() {
    this.#seq += 1;
    const p = this.#player;
    this.#player = null;
    p?.stop();
    const said = this.#utterance;
    this.#utterance = null;
    try { if (hasWindow && "speechSynthesis" in window && (said || speechSynthesis.speaking || speechSynthesis.pending)) speechSynthesis.cancel(); } catch {}
    try { this.#follower?.cancel(); } catch {}
    this.#follower = null;
    this.#finish();
  }

  #finish() {
    const w = this.#waiting;
    this.#waiting = null;
    w?.();
  }

  /// Say a Spanish line. With `lips`, nothing starts until the voice and the lips are both ready; then
  /// they start together. Lips that are not ready in time (they time out on their own) are left out.
  /// `voice` names a second speaker (e.g. "Puck"); null is the scene's own voice.
  async speak(text, rate = 1, lips = null, voice = null) {
    if (!text) return;
    this.stop();
    const mine = this.#seq;
    try {
      await this.#speak(text, rate, lips, voice, mine);
    } catch (e) {
      console.warn("Habla: could not say a line:", e);
      if (mine === this.#seq) this.stop();
    }
  }

  async #prepareLips(lips, seconds, runs, mine) {
    let ready = false;
    try { ready = await lips.prepare(seconds, runs); } catch { ready = false; }
    if (mine !== this.#seq) return false;
    if (!ready) this.#follower = null;
    return true;
  }

  async #speak(text, rate, lips, speakerVoice, mine) {
    this.#follower = lips;
    const r = rate > 0 ? rate : 1;
    const cacheKey = speakerVoice != null ? `${speakerVoice}|${text}` : text;
    let entry = this.#cache.get(cacheKey);
    let buffer = this.#last?.key === cacheKey ? this.#last.buffer : null;
    if (!entry) {
      // Bundled recordings; a line without one falls through to the system voice
      let d = null;
      try { d = await API.voice(text, speakerVoice ?? undefined); } catch { d = null; }
      if (d && d.byteLength) {
        buffer = await decode(d);
        const runs = buffer ? Speaker.voicedRuns(buffer) : [];
        if (this.#cache.size > 80) this.#cache.clear();
        entry = { data: d, runs, decodable: buffer != null };
        this.#cache.set(cacheKey, entry);
        if (buffer) this.#last = { key: cacheKey, buffer };
      }
    } else if (entry.decodable && !buffer) {
      buffer = await decode(entry.data);
      if (buffer) this.#last = { key: cacheKey, buffer };
    }
    if (mine !== this.#seq) return;

    if (entry && buffer) {
      const duration = buffer.duration;
      const onset = Math.min(Math.max(0, entry.runs[0]?.from ?? 0), duration);
      const end = Math.min(Math.max(onset, entry.runs.at(-1)?.to ?? duration), duration);
      if (lips) {
        // Where the voice sounds, as the listener will hear it: from its first sound, at this speed
        const runs = entry.runs.map((x) => ({ from: (x.from - onset) / r, to: (x.to - onset) / r }));
        if (!(await this.#prepareLips(lips, (end - onset) / r, runs, mine))) return;
      }
      const started = r === 1
        ? await this.#playBuffer(buffer, mine, onset)
        : await this.#playMedia(entry.data, duration, r, mine, onset);
      if (mine !== this.#seq) return;
      if (!started) {
        this.#player?.stop();
        this.#player = null;
        try { this.#follower?.cancel(); } catch {}
        this.#follower = null;
        return;
      }
    } else if (await synthesiserReady()) {
      if (mine !== this.#seq) return;
      const u = new SpeechSynthesisUtterance(text);
      const v = findSpanishVoice();
      if (v) u.voice = v;
      u.lang = v?.lang || "es-MX";
      u.rate = 1 * (0.75 + 0.25 * rate);
      const guess = Math.max(1, [...text].length * 0.075 / r);
      if (lips) {
        // The system voice's length is only a guess: its events start the mouth with the sound and
        // pin it to each word as it is said
        if (!(await this.#prepareLips(lips, guess, [], mine))) return;
      }
      this.#utterance = u;
      const asked = now();
      let heardStart = false;
      u.onstart = () => {
        if (this.#utterance !== u) return;
        heardStart = true;
        try { this.#follower?.start(now() + AudioSession.outputLatency); } catch {}
      };
      u.onboundary = (e) => {
        if (this.#utterance !== u) return;
        try { this.#follower?.reach(e.charIndex, now() + AudioSession.outputLatency); } catch {}
      };
      const done = () => {
        if (this.#utterance !== u) return;
        this.#utterance = null;
        this.#follower = null;
        this.#finish();
      };
      u.onend = done;
      u.onerror = done;
      speechSynthesis.speak(u);
      // A synthesiser that never starts (no tap has unlocked it, no voice installed) must not hold
      // the flow: after a moment the line is waited out silently instead; one that never says it
      // has finished is let go well after it should have
      setTimeout(() => {
        if (this.#utterance !== u || heardStart) return;
        try { speechSynthesis.cancel(); } catch {}
        this.#utterance = null;
        this.#silent(Math.max(0, guess - (now() - asked)), mine);
      }, 2000);
      setTimeout(done, (guess * 3 + 5) * 1000);
    } else {
      const guess = Math.max(1, [...text].length * 0.075 / r);
      if (lips) {
        if (!(await this.#prepareLips(lips, guess, [], mine))) return;
      }
      this.#silent(guess, mine);
    }
    await new Promise((resolve) => {
      if (mine !== this.#seq) resolve(); else this.#waiting = resolve;
    });
  }

  /// No sound to be had: the line takes about as long as it would to say, the mouth moving with it.
  #silent(seconds, mine) {
    try { this.#follower?.start(now()); } catch {}
    const timer = setTimeout(() => {
      if (mine !== this.#seq || this.#player !== token) return;
      this.#player = null;
      this.#follower = null;
      this.#finish();
    }, seconds * 1000);
    const token = { stop() { clearTimeout(timer); } };
    this.#player = token;
  }

  /// Normal speed: the decoded buffer, started a moment ahead on the audio clock.
  async #playBuffer(buffer, mine, onset) {
    if (!(await AudioSession.ready())) return false;
    if (mine !== this.#seq) return false;
    const ctx = AudioSession.output();
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    let watchdog;
    const token = {
      stop() {
        clearTimeout(watchdog);
        src.onended = null;
        try { src.stop(); } catch {}
        try { src.disconnect(); } catch {}
      },
    };
    const ended = () => {
      if (this.#player !== token) return;
      token.stop();
      this.#player = null;
      this.#follower = null;
      this.#finish();
    };
    src.onended = ended;
    // Both are ready: start the sound a moment from now on the audio clock, and tell the mouth when
    // its first sound will be heard
    const lead = this.#follower == null ? 0 : Speaker.lead;
    const host = now();
    try {
      src.start(lead > 0 ? ctx.currentTime + lead : 0);
    } catch {
      return false;
    }
    this.#player = token;
    // A context the system interrupts mid-line never ends the line: let it go a little after it should have
    watchdog = setTimeout(ended, (buffer.duration + lead + 1.5) * 1000);
    try { this.#follower?.start(host + lead + AudioSession.outputLatency + onset); } catch {}
    return true;
  }

  /// Another speed: the media element, which keeps the pitch.
  async #playMedia(data, duration, r, mine, onset) {
    const el = AudioSession.media();
    if (!el) return false;
    const url = URL.createObjectURL(new Blob([data], { type: isWav(data) ? "audio/wav" : "audio/mp4" }));
    AudioSession.mediaBusy = true;
    let watchdog;
    const token = {
      stop() {
        clearTimeout(watchdog);
        el.onended = null;
        el.onerror = null;
        try { el.pause(); } catch {}
        URL.revokeObjectURL(url);
        AudioSession.mediaBusy = false;
      },
    };
    const ended = () => {
      if (this.#player !== token) return;
      token.stop();
      this.#player = null;
      this.#follower = null;
      this.#finish();
    };
    this.#player = token;
    el.preservesPitch = true;
    el.webkitPreservesPitch = true;
    el.mozPreservesPitch = true;
    el.src = url;
    el.defaultPlaybackRate = r;
    el.playbackRate = r;
    el.onended = ended;
    el.onerror = ended;
    try {
      // A play() that never settles (the element stalls) must not hold the line
      let timer;
      await Promise.race([
        el.play(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("media did not start")), 4000); }),
      ]).finally(() => clearTimeout(timer));
    } catch {
      if (this.#player === token) { token.stop(); this.#player = null; }
      return false;
    }
    if (this.#player !== token || mine !== this.#seq) return false;
    el.playbackRate = r;
    // Where the playhead is now tells when the file's start was heard
    const host = now() - (el.currentTime || 0) / r;
    watchdog = setTimeout(ended, (duration / r + 1.5) * 1000);
    try { this.#follower?.start(host + AudioSession.outputLatency + onset / r); } catch {}
    return true;
  }

  /// The stretches of a recording where the voice sounds (s, at normal speed, in order), with its
  /// pauses between them. Sound is a 10 ms window within 30 dB of the loudest. A silence shorter than
  /// `pause` is part of the speech around it (the closure of a p, t or k lasts up to about 0.15 s), and
  /// a stretch shorter than `blip` standing on its own is a click or a breath, not voice. Empty if the
  /// recording can't be read; the whole of it is used then.
  static voicedRuns(buffer, pause = 0.18, blip = 0.05) {
    if (!buffer || !(buffer.length > 0) || buffer.length >= 10_000_000) return [];
    const sampleRate = buffer.sampleRate;
    const window = Math.max(1, Math.trunc(sampleRate * 0.01)), count = Math.trunc(buffer.length / window);
    if (!(sampleRate > 0) || !(count > 0)) return [];
    const energy = new Float64Array(count);
    for (let c = 0; c < buffer.numberOfChannels; c++) {
      const samples = buffer.getChannelData(c);
      for (let w = 0; w < count; w++) {
        let sum = 0;
        for (let i = w * window; i < (w + 1) * window; i++) sum += samples[i] * samples[i];
        energy[w] += sum;
      }
    }
    let peak = 0;
    for (const e of energy) if (e > peak) peak = e;
    if (!(peak > 0)) return [];
    const step = window / sampleRate;
    const runs = [];
    let start = null;
    for (let w = 0; w <= count; w++) {
      const sounds = w < count && energy[w] > peak / 1000;
      if (sounds && start == null) start = w;
      if (!sounds && start != null) {
        const from = start * step, to = w * step;
        const last = runs.at(-1);
        if (last && from - last.to < pause) last.to = to; else runs.push({ from, to });
        start = null;
      }
    }
    const voiced = runs.filter((x) => x.to - x.from >= blip);
    return voiced.length ? voiced : runs;
  }
}

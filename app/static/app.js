/* Habla — Full Spoken Spanish Practice UI.
 *
 * Architecture:
 *  - Local ASR: NVIDIA Parakeet TDT 0.6B v3 with exact TDT likelihood steering & word timestamps
 *  - Grading & Routing: typesafe/jev-1.13 (Stage A batched grading + Stage B roleplay router)
 *  - Spaced Repetition: Global cross-scene FSRS-6 across 4 independent traces (M/F × prod/comp)
 *  - Flow: scenario picker -> endless activity feed (phrase intro, translate, listen, reply, conversation).
 *    The animated character appears for listen / reply / conversation, not for intros or translation.
 */
'use strict';

const $ = (sel, el = document) => el.querySelector(sel);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(kid));
  }
  return el;
}

const api = {
  async get(path) {
    const r = await fetch(path);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || r.statusText);
    return data;
  },
  async post(path, body, timeoutMs = 90000) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctl.signal,
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || r.statusText);
      return data;
    } catch (err) {
      throw ctl.signal.aborted ? new Error('the server took too long to answer') : err;
    } finally {
      clearTimeout(timer);
    }
  },
};

function toast(msg, ms = 3500) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), ms);
}

// ------------------------------------------------------------ app state

const S = {
  settings: {
    quiet: false,
    explainer_new: 'before',
    explainer_review: 'after',
    scene: 'cafe',
    asr_margin: 6.0,
    show_asr_debug: true,
    node_explainer: {},
  },
  status: null,
  scenes: [],
  lesson: null,
  progressTab: 'chunks',
  run: 0,
};

async function persistSettings(patch) {
  Object.assign(S.settings, patch);
  try {
    S.settings = await api.post('/api/settings', patch, 15000);
  } catch (err) {
    console.warn('Could not save settings:', err);
  }
}

// ------------------------------------------------------------ speech out (Pocket TTS, browser voice as fallback)

let esVoice = null;
function pickVoice() {
  const voices = speechSynthesis.getVoices().filter((v) => v.lang.toLowerCase().startsWith('es'));
  const rank = (v) =>
    ['es-mx', 'es-us', 'es-419', 'es-co', 'es-es'].findIndex((l) => v.lang.toLowerCase().replace('_', '-') === l);
  const natural = (v) => (/\((spanish|español)/i.test(v.name) ? 1 : 0);
  voices.sort((a, b) => natural(a) - natural(b) || (rank(a) < 0 ? 9 : rank(a)) - (rank(b) < 0 ? 9 : rank(b)));
  esVoice = voices[0] || null;
}
if ('speechSynthesis' in window) {
  pickVoice();
  speechSynthesis.addEventListener('voiceschanged', pickVoice);
}

const Voice = { audio: null, seq: 0, serverDown: false };

function stopSpeaking() {
  Voice.seq++;
  if (Voice.audio) {
    Voice.audio.pause();
    Voice.audio = null;
  }
  if ('speechSynthesis' in window) speechSynthesis.cancel();
}

/** Speak a Spanish line with the local Pocket TTS voice. While the character stage is visible
 *  its mouth follows the line. Falls back to the browser voice if the server voice is unavailable. */
function speak(text, rate = 1) {
  if (!text) return Promise.resolve();
  stopSpeaking();
  if (Voice.serverDown) return speakBrowser(text, rate);
  const seq = Voice.seq;
  const onStage = Stage.visible;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (fallback) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (Voice.audio === audio) Voice.audio = null;
      if (onStage) Stage.speakEnd();
      if (fallback && seq === Voice.seq) speakBrowser(text, rate).then(resolve);
      else resolve();
    };
    const audio = new Audio('/api/tts?text=' + encodeURIComponent(text));
    Voice.audio = audio;
    audio.preservesPitch = true;
    audio.playbackRate = rate;
    audio.onplaying = () => {
      clearTimeout(timer);
      const secs = (audio.duration || 0) / rate;
      if (onStage) Stage.speakFit(text, secs);
      timer = setTimeout(() => finish(false), (secs || 6) * 1000 + 1500);
    };
    audio.onended = audio.onpause = () => finish(false);
    audio.onerror = () => {
      Voice.serverDown = true;
      finish(true);
    };
    // First line after a restart waits for the voice model to load
    let timer = setTimeout(() => finish(true), 30000);
    audio.play().catch(() => finish(seq === Voice.seq));
  });
}

function speakBrowser(text, rate = 1) {
  return new Promise((resolve) => {
    const onStage = Stage.visible;
    let started = false, finished = false, timer = null, kick = null;
    const begin = () => {
      if (started || finished) return 0;
      started = true;
      return onStage ? Stage.speakStart(text, rate) : 0;
    };
    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(kick);
      if (onStage) Stage.speakEnd();
      resolve();
    };
    if (!('speechSynthesis' in window)) {
      const secs = begin();
      timer = setTimeout(done, secs ? secs * 1000 : 0);
      return;
    }
    const u = new SpeechSynthesisUtterance(text);
    if (esVoice) u.voice = esVoice;
    u.lang = esVoice ? esVoice.lang : 'es-MX';
    u.rate = rate;
    u.onstart = begin;
    u.onboundary = (e) => {
      begin();
      if (onStage && e.name !== 'sentence') Stage.sync(e.charIndex);
    };
    u.onend = u.onerror = done;
    kick = setTimeout(begin, 600);
    timer = setTimeout(done, 2500 + (text.length * 110) / rate);
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  });
}

// ------------------------------------------------------------ speech in (AudioWorklet -> 16 kHz WAV -> Parakeet)

function within(promise, ms, what) {
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error(what + ' timed out')), ms)),
  ]);
}

const Rec = {
  stream: null, ctx: null, analyser: null, node: null, chunks: [], timer: null, active: false,
  t0: 0, onset: null, paused: false, pausedAt: 0, pausedTotal: 0, loud: 0, voiceAt: 0, epoch: 0,

  unlock() {
    if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
  },
  ready() { return this.ctx?.state === 'running'; },

  async init() {
    this.unlock();
    if (this.stream) return;
    const stream = await within(
      navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }),
      30000,
      'Microphone permission'
    );
    try {
      await within(this.ctx.audioWorklet.addModule('/rec-worklet.js'), 8000, 'Recorder setup');
      const src = this.ctx.createMediaStreamSource(stream);
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 1024;
      this.node = new AudioWorkletNode(this.ctx, 'tap');
      this.node.port.onmessage = (e) => {
        if (this.active && !this.paused) this.chunks.push(e.data);
      };
      const mute = this.ctx.createGain();
      mute.gain.value = 0;
      src.connect(this.analyser);
      src.connect(this.node);
      this.node.connect(mute);
      mute.connect(this.ctx.destination);
      this.stream = stream;
    } catch (err) {
      stream.getTracks().forEach((t) => t.stop());
      throw err;
    }
  },

  async start() {
    await this.init();
    this.chunks = [];
    this.epoch++;
    this.voiceAt = 0;
    Object.assign(this, { active: true, t0: performance.now(), onset: null, paused: false, pausedTotal: 0, loud: 0 });
    const buf = new Float32Array(this.analyser.fftSize);
    clearInterval(this.timer);
    this.timer = setInterval(() => {
      if (this.paused || !this.ready()) return;
      this.analyser.getFloatTimeDomainData(buf);
      const rms = Math.sqrt(buf.reduce((s, x) => s + x * x, 0) / buf.length);
      $('#meter').style.width = Math.min(100, rms * 600) + '%';
      if (rms > 0.02) this.voiceAt = performance.now();
      if (this.onset == null) {
        this.loud = rms > 0.025 ? this.loud + 1 : 0;
        if (this.loud >= 3) this.onset = Math.max(0, performance.now() - this.t0 - this.pausedTotal - 90);
      }
    }, 30);
  },

  rearm() {
    this.chunks = [];
    this.epoch++;
    Object.assign(this, { t0: performance.now(), onset: null, pausedTotal: 0, loud: 0, voiceAt: 0 });
  },

  /** WAV of everything recorded so far (recording continues), or null while it is silent. */
  snapshot() {
    if (!this.active || !this.chunks.length) return null;
    const pcm = new Float32Array(this.chunks.reduce((n, c) => n + c.length, 0));
    let o = 0;
    for (const c of this.chunks) {
      pcm.set(c, o);
      o += c.length;
    }
    return toWav(pcm, this.ctx.sampleRate);
  },

  pause() {
    if (this.active && !this.paused) {
      this.paused = true;
      this.pausedAt = performance.now();
    }
  },
  resume() {
    if (this.active && this.paused) {
      this.paused = false;
      this.pausedTotal += performance.now() - this.pausedAt;
    }
  },

  stop() {
    clearInterval(this.timer);
    $('#meter').style.width = '0';
    if (!this.active) return { wav: null, onsetMs: null, seconds: 0 };
    this.active = false;
    const pcm = new Float32Array(this.chunks.reduce((n, c) => n + c.length, 0));
    let o = 0;
    for (const c of this.chunks) {
      pcm.set(c, o);
      o += c.length;
    }
    this.chunks = [];
    return {
      wav: toWav(pcm, this.ctx.sampleRate),
      onsetMs: this.onset == null ? null : Math.round(this.onset),
      seconds: pcm.length / this.ctx.sampleRate,
    };
  },

  cancel() {
    clearInterval(this.timer);
    this.active = false;
    this.chunks = [];
  },

  release() {
    this.cancel();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.ctx?.close().catch(() => {});
    this.stream = this.ctx = this.analyser = this.node = null;
  },
};

for (const ev of ['click', 'keydown', 'touchend']) {
  document.addEventListener(ev, () => {
    if (!S.settings.quiet) Rec.unlock();
  }, true);
}

function toWav(input, inRate) {
  const rate = 16000;
  const step = inRate / rate;
  let pcm = new Float32Array(Math.floor(input.length / step));
  for (let i = 0; i < pcm.length; i++) {
    const a = Math.floor(i * step);
    const b = Math.max(a + 1, Math.floor((i + 1) * step));
    let s = 0;
    for (let j = a; j < b; j++) s += input[j];
    pcm[i] = s / (b - a);
  }

  const win = 320, pad = rate * 0.25;
  const energy = [];
  for (let i = 0; i + win <= pcm.length; i += win) {
    let e = 0;
    for (let j = i; j < i + win; j++) e += pcm[j] * pcm[j];
    energy.push(Math.sqrt(e / win));
  }
  const peak = energy.reduce((m, e) => Math.max(m, e), 0);
  if (peak < 0.003) return null;
  const floor = Math.max(0.003, peak * 0.08);
  const first = energy.findIndex((e) => e > floor) * win;
  const last = (energy.length - [...energy].reverse().findIndex((e) => e > floor)) * win;
  if (last - first < rate * 0.15) return null;
  pcm = pcm.subarray(Math.max(0, first - pad), Math.min(pcm.length, last + pad));

  const view = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const str = (o, s) => [...s].forEach((c, i) => view.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF'); view.setUint32(4, 36 + pcm.length * 2, true); str(8, 'WAVEfmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  str(36, 'data'); view.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, pcm[i])) * 0x7fff, true);
  const bytes = new Uint8Array(view.buffer);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// ------------------------------------------------------------ mic dock

function micState(state, label) {
  const btn = $('#micBtn');
  btn.className = 'mic ' + (state === 'idle' ? '' : state);
  btn.disabled = state !== 'rec' && state !== 'tap';
  $('#micLabel').textContent = label;
  $('#typed').disabled = $('#typedSend').disabled = state !== 'rec';
  if (state !== 'rec') $('#resetBtn').hidden = true;
}

function setLive(text, placeholder, settled) {
  const el = $('#liveText');
  el.textContent = text || placeholder || '';
  $('#live').classList.toggle('empty', !text);
  $('#live').classList.toggle('settled', !!text && !!settled);
}

/** Live transcript while the learner is still speaking. While they talk, the audio so far is
 *  re-recognised a few times a second with the task's steering (prefix-matched against the
 *  expected lines). After a short silence the full steered recognition runs, so the text on
 *  screen is exactly what will be submitted — and submitting reuses that result. */
const Live = {
  timer: null, busy: false, sentAt: 0, settled: null, settledFor: 0,

  start(lang, ctx) {
    this.stop();
    this.sentAt = 0;
    this.settled = null;
    this.settledFor = 0;
    setLive('', 'Listening…');
    const body = { lang, margin: S.settings.asr_margin, ...(ctx || {}) };
    const timer = (this.timer = setInterval(async () => {
      if (this.busy || Rec.paused || !Rec.active || !Rec.voiceAt) return;
      const epoch = Rec.epoch;
      const stamp = Rec.voiceAt;
      const paused = performance.now() - stamp > 550;
      if (paused ? this.settledFor === stamp : stamp <= this.sentAt) return;
      const current = () => timer === this.timer && epoch === Rec.epoch;
      this.busy = true;
      this.sentAt = performance.now();
      try {
        const wav = Rec.snapshot();
        if (!wav) return;
        if (paused) {
          this.settledFor = stamp;
          const asr = await api.post('/api/transcribe', { ...body, audio: wav, kind: 'settle' }, 30000);
          if (current() && Rec.voiceAt === stamp) {
            this.settled = { stamp, epoch, asr };
            setLive(asr.text, 'Listening…', true);
          }
        } else {
          const r = await api.post('/api/transcribe/partial', { ...body, audio: wav }, 8000);
          if (current() && r.text) setLive(r.text);
        }
      } catch {
        /* submitting does its own recognition if a live update failed */
      } finally {
        this.busy = false;
      }
    }, 220));
  },

  /** The settled result, if nothing has been said since it was made. */
  take() {
    const s = this.settled;
    return s && s.epoch === Rec.epoch && s.stamp === Rec.voiceAt ? s.asr : null;
  },

  reset() {
    Rec.rearm();
    this.sentAt = 0;
    this.settled = null;
    this.settledFor = 0;
    setLive('', 'Listening…');
  },

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  },
};

/** Capture one learner turn: Parakeet ASR (live transcript, language lock, steering context)
 *  or Quiet-mode typing. `lang` is the language the answer is expected in ('es' | 'en'). */
async function capture({ replay, transcribeContext, lang = 'es' } = {}) {
  const quiet = S.settings.quiet;
  $('#micbar').hidden = false;
  $('#micVoice').hidden = quiet;
  $('#micTyped').hidden = !quiet;
  const replayBtn = quiet ? $('#replayBtnTyped') : $('#replayBtn');
  replayBtn.hidden = !replay;
  replayBtn.onclick = async () => {
    replayBtn.disabled = true;
    Rec.pause();
    await replay();
    Rec.resume();
    replayBtn.disabled = false;
  };

  if (quiet) {
    micState('rec', '');
    const input = $('#typed');
    input.value = '';
    input.focus();
    return new Promise((resolve) => {
      $('#micTyped').onsubmit = (e) => {
        e.preventDefault();
        if (!input.value.trim()) return;
        $('#micTyped').onsubmit = (ev) => ev.preventDefault();
        micState('busy', '');
        resolve({ text: input.value.trim(), onsetMs: null, asr: null });
      };
    });
  }

  setLive('', '');
  micState('busy', '');
  try {
    await Rec.start();
  } catch (err) {
    console.error('microphone', err);
    S.settings.quiet = true;
    $('#quiet').checked = true;
    toast(`Microphone problem (${err.message}), switched to Quiet mode.`, 6000);
    return capture({ replay, transcribeContext, lang });
  }

  for (let i = 0; i < 10 && !Rec.ready(); i++) await sleep(100);
  if (!Rec.ready()) {
    micState('tap', 'Tap the mic to start');
    await new Promise((resolve) => {
      $('#micBtn').onclick = resolve;
    });
    $('#micBtn').onclick = null;
    for (let i = 0; i < 20 && !Rec.ready(); i++) await sleep(100);
    if (!Rec.ready()) {
      Rec.release();
      S.settings.quiet = true;
      $('#quiet').checked = true;
      toast('Browser blocked audio capture — switched to Quiet mode.', 6000);
      return capture({ replay, transcribeContext, lang });
    }
    Rec.rearm();
  }

  micState('rec', lang === 'es' ? 'Say it in Spanish' : 'Answer in English');
  $('#resetBtn').hidden = false;
  $('#resetBtn').onclick = () => Live.reset();
  Live.start(lang, transcribeContext);
  return new Promise((resolve) => {
    $('#micBtn').onclick = async () => {
      $('#micBtn').onclick = null;
      const ready = Live.take();
      Live.stop();
      micState('busy', '');
      try {
        const { wav, onsetMs, seconds } = Rec.stop();
        if (ready) {
          return resolve({ text: ready.text || '', onsetMs: onsetMs != null ? onsetMs : ready.onset_ms, asr: ready });
        }
        if (seconds < 0.2) throw new Error('no audio reached the recorder — check microphone permission');
        if (!wav) {
          return resolve({ text: '', onsetMs: null, asr: null });
        }
        const payload = {
          audio: wav,
          margin: S.settings.asr_margin,
          lang,
          ...(transcribeContext || {}),
        };
        const asr = await api.post('/api/transcribe', payload, 90000);
        setLive(asr.text || '', '', true);
        // Prefer client VAD onset (measured from prompt end), fallback to Parakeet acoustic onset
        const effectiveOnset = onsetMs != null ? onsetMs : asr.onset_ms;
        resolve({ text: asr.text || '', onsetMs: effectiveOnset, asr });
      } catch (err) {
        console.error('transcribe', err);
        toast('Speech recognition failed: ' + err.message, 7000);
        resolve({ text: '', onsetMs: null, asr: null, error: true });
      }
    };
  });
}

function stopTurn() {
  S.run++;
  Live.stop();
  Rec.cancel();
  stopSpeaking();
  $('#micbar').hidden = true;
  Stage.speakEnd();
  Stage.listening(false);
}

document.addEventListener('keydown', (e) => {
  if (S.settings.quiet || $('#micbar').hidden || e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
  if (e.code === 'Space' && !$('#micBtn').disabled) {
    e.preventDefault();
    $('#micBtn').click();
  } else if (e.code === 'Escape' && !$('#resetBtn').hidden) {
    e.preventDefault();
    $('#resetBtn').click();
  }
});

// ------------------------------------------------------------ character stage (clay talking head)

/* The conversation partner is the clay-talking-heads build, hosted same-origin in one persistent
 * iframe (moving or recreating it would reload the 3D kit). It is shown for listening, reply and
 * conversation activities and hidden for phrase intros and plain translation. */
const CAST = {
  cafe: {
    m: { base: 'mateo', name: 'Mateo', role: 'barista' },
    f: {
      base: 'clara', name: 'Lucía', role: 'barista',
      over: { hat: 'none', scarf: false, outfit: { style: 'apron', colour: '#355c49', secondary: '#f5efe6', shoulders: 0.94 }, backdrop: '#5e4938' },
    },
  },
  restaurant: {
    m: { base: 'gus', name: 'Gustavo', role: 'waiter', over: { glasses: 'none', backdrop: '#4a3f52' } },
    f: { base: 'nia', name: 'Valeria', role: 'waiter', over: { outfit: { style: 'cardigan', colour: '#2f4a66', secondary: '#f4eee4', shoulders: 0.92 }, backdrop: '#4a3f52' } },
  },
};
const MALE_VOICE = /\b(jorge|juan|diego|carlos|enrique|pablo|andr[eé]s|eddy|reed|rocko|grandpa|male)\b/i;

const Stage = {
  frame: null, visible: false, failed: false, cast: null, applied: null, moodTimer: null,

  api() {
    try {
      const cs = this.frame?.contentWindow?.ClayStage;
      return cs?.isReady?.() ? cs : null;
    } catch {
      return null;
    }
  },

  ensure() {
    if (this.frame || this.failed) return;
    this.frame = h('iframe', { src: '/clay/dist/dev.html?embed=1&framing=bust', title: 'Conversation partner', tabindex: '-1' });
    $('#stageFrame').append(this.frame);
    (async () => {
      for (let i = 0; i < 200; i++) {
        if (this.api()) {
          this.applyCast();
          $('#stage').classList.add('ready');
          return;
        }
        await sleep(100);
      }
      // No WebGL or the kit did not load: carry on without the character
      this.failed = true;
      this.hide();
    })();
  },

  setScene(key) {
    const pair = CAST[key] || CAST.cafe;
    // The Pocket TTS voice is a woman's; only the browser fallback can be a male voice
    this.cast = Voice.serverDown && esVoice && MALE_VOICE.test(esVoice.name) ? pair.m : pair.f;
    this.applyCast();
  },

  applyCast() {
    const cs = this.api();
    if (!cs || !this.cast || this.applied === this.cast) return;
    const base = cs.characters[this.cast.base] || {};
    cs.setCharacter({ ...base, ...(this.cast.over || {}), name: this.cast.name, role: this.cast.role });
    this.applied = this.cast;
  },

  get name() { return this.cast?.name || 'They'; },

  show() {
    if (this.failed) return;
    this.ensure();
    $('#stage').hidden = false;
    document.body.classList.add('onstage');
    this.visible = true;
  },
  hide() {
    $('#stage').hidden = true;
    document.body.classList.remove('onstage');
    this.visible = false;
  },

  speakStart(text, rate) { return this.api()?.speakText(text, rate) ?? Math.max(1, (text.length * 0.075) / rate); },
  /** Lip-sync a line whose audio lasts `seconds`: scale the text-derived track to fit it. */
  speakFit(text, seconds) {
    const cs = this.api();
    if (!cs) return;
    const est = cs.speakText(text, 1);
    if (seconds > 0.2 && isFinite(seconds)) cs.speakText(text, Math.max(0.5, Math.min(2, est / seconds)));
  },
  sync(charIndex) { this.api()?.syncSpeech(charIndex); },
  speakEnd() { this.api()?.stopSpeech(); },
  listening(on) { if (this.visible) this.api()?.setListening(!!on); },
  mood(name, ms = 0) {
    if (!this.visible) return;
    clearTimeout(this.moodTimer);
    this.api()?.setMood(name);
    if (ms) this.moodTimer = setTimeout(() => this.api()?.setMood('warm'), ms);
  },
};

// ------------------------------------------------------------ shared helpers

const view = () => $('#view');

function fillSlots(text, spanish) {
  return (text || '').replace(/\{(\w+)\}/g, (_, slot) => (spanish ? `[${S.lesson.slots[slot]?.[0] || '…'}]` : '[…]'));
}
const sayable = (text) => (text || '').replace(/\{(\w+)\}/g, (_, slot) => S.lesson.slots[slot]?.[0] || '');

function phraseCard(chunkIds, title, cls = '') {
  const rows = (chunkIds || [])
    .filter((id) => S.lesson.chunks[id])
    .map((id) => {
      const c = S.lesson.chunks[id];
      return h(
        'div',
        { class: 'row' },
        h('button', { class: 'icon-btn', title: 'Hear it', onclick: () => speak(sayable(c.text_es)) }, speakerIcon()),
        h(
          'div',
          null,
          h('div', { class: 'es' }, fillSlots(c.text_es, true)),
          h('div', { class: 'muted small' }, fillSlots(c.english, false)),
          h('div', { class: 'small' }, c.explainer_note)
        )
      );
    });
  return rows.length ? h('div', { class: 'card explainer ' + cls }, h('div', { class: 'eyebrow' }, title), rows) : null;
}

function asrTelemetryBlock(asr, g) {
  if (!S.settings.debug_info) return null;
  const parts = [];
  if (asr) {
    parts.push(`${S.status?.asr?.label || 'ASR'} ${asr.ms}ms`);
    if (asr.steered) parts.push(`steered (${asr.matched_kind}) from “${asr.free_text}”`);
    else if (asr.decoy_blocked) parts.push(`decoy guard blocked steering (heard “${asr.free_text}”)`);
    else parts.push(`free (${asr.matched_kind})`);
    if (asr.gap != null) parts.push(`gap=${asr.gap} / -${asr.margin}`);
    if (asr.candidates_scored) parts.push(`${asr.candidates_scored} seqs`);
    if (asr.lang_penalty) parts.push(`language lock −${asr.lang_penalty} (${(asr.foreign_words || []).join(', ')})`);
  }
  if (g) parts.push(g.exact ? 'exact match · no judge call' : g.cached ? 'judge: cached' : g.ms ? `judge ${g.ms}ms` : null);
  const text = parts.filter(Boolean).join(' · ');
  return text ? h('div', { class: 'asr-debug' }, text) : null;
}

/** Run a top-level flow; a newer launch (or leaving the screen) cancels it. */
function launch(fn) {
  stopTurn();
  fn().catch((err) => {
    console.error(err);
    $('#micbar').hidden = true;
    view().replaceChildren(
      h(
        'div',
        { class: 'card fb red' },
        h('h3', null, 'Something went wrong'),
        h('p', null, err.message),
        h(
          'div',
          { class: 'actions' },
          h('button', { class: 'primary', onclick: () => launch(fn) }, 'Retry'),
          h('button', { class: 'ghost', onclick: () => launch(showPicker) }, 'Scenarios')
        )
      )
    );
  });
}

async function refreshLesson(key) {
  key = key || (S.lesson ? S.lesson.key : S.settings.scene);
  const [lesson, status] = await Promise.all([
    api.get('/api/lesson?scene=' + encodeURIComponent(key)),
    api.get('/api/status'),
  ]);
  S.lesson = lesson;
  S.status = status;
  S.settings = status.settings || S.settings;
  $('#quiet').checked = !!S.settings.quiet;
  updateAsrPill(status.asr, status.tts);
}

// ------------------------------------------------------------ scenario picker (first screen)

async function showPicker() {
  Rec.release();
  Stage.hide();
  S.lesson = null;
  $('#sceneChip').hidden = $('#talkBtn').hidden = true;
  $('#micbar').hidden = true;
  const run = S.run;
  S.scenes = await api.get('/api/scenes');
  if (run !== S.run) return;

  view().replaceChildren(
    h(
      'div',
      { class: 'picker-head' },
      h('div', { class: 'eyebrow' }, 'Spoken Spanish practice'),
      h('h1', null, 'Where do you want to speak Spanish?'),
      h('p', { class: 'muted' }, 'Pick a scenario. You get a stream of short speaking and listening activities that builds up to a live conversation.')
    ),
    h(
      'div',
      { class: 'picker' },
      S.scenes.map((s) => {
        const pct = s.items_total ? Math.round((s.items_passed / s.items_total) * 100) : 0;
        const started = s.items_passed > 0;
        return h(
          'button',
          { class: 'card scenario', onclick: () => enterScene(s.key) },
          h('span', { class: 'icon' }, s.icon),
          h(
            'span',
            { class: 'info' },
            h('span', { class: 'eyebrow' }, s.level),
            h('h2', null, s.title),
            h('span', { class: 'muted small clamp' }, s.setting),
            h('span', { class: 'mini-bar' }, h('i', { style: `width:${pct}%` })),
            h(
              'span',
              { class: 'scenario-foot' },
              h('span', { class: 'muted small' }, started ? `${s.items_passed} of ${s.items_total} activities learned` : `${s.items_total} activities`),
              s.due_count > 0 && h('span', { class: 'badge amber' }, `${s.due_count} due`),
              h('span', { class: 'go' }, started ? 'Continue →' : 'Start →')
            )
          )
        );
      })
    )
  );
}

async function enterScene(key) {
  stopTurn();
  const run = S.run;
  await persistSettings({ scene: key });
  await refreshLesson(key);
  if (run !== S.run) return;
  const L = S.lesson;
  $('#sceneChip').textContent = `${L.icon} ${L.title}`;
  $('#sceneChip').hidden = $('#talkBtn').hidden = false;
  Stage.setScene(key);
  Stage.ensure(); // warm up the 3D kit while the first activities run
  Object.assign(Feed, { batch: 0, recent: [], carry: [], stats: null });
  launch(runFeed);
}

// ------------------------------------------------------------ activity feed

const Feed = { batch: 0, recent: [], carry: [], stats: null };

const taskLabel = (text) => h('div', { class: 'eyebrow task' }, text);
const sameCard = (a, b) =>
  a.type === b.type &&
  (a.item && b.item ? a.item.id === b.item.id : a.type === 'intro' && b.type === 'intro' && a.chunk_ids[0] === b.chunk_ids[0]);

async function runFeed() {
  const run = S.run;
  const alive = () => run === S.run;

  while (alive()) {
    const qs =
      `scene=${encodeURIComponent(S.lesson.key)}&n=6&batch=${Feed.batch}` +
      `&exclude=${encodeURIComponent(Feed.recent.slice(-6).join(','))}`;
    const feed = await api.get('/api/feed?' + qs);
    if (!alive()) return;
    Feed.stats = feed;

    // Cards missed at the end of the last batch come back a couple of cards into this one
    const queue = feed.activities.slice();
    for (const card of Feed.carry.splice(0)) {
      const dup = queue.findIndex((a) => sameCard(a, card));
      if (dup >= 0) queue.splice(dup, 1);
      queue.splice(Math.min(2, queue.length), 0, card);
    }

    if (!queue.length) {
      Stage.hide();
      $('#micbar').hidden = true;
      view().replaceChildren(
        h(
          'div',
          { class: 'card summary' },
          h('h2', null, 'All caught up'),
          h(
            'div',
            { class: 'actions' },
            h('button', { class: 'primary', onclick: () => startConversation() }, 'Have a conversation'),
            h('button', { class: 'ghost', onclick: () => launch(showPicker) }, 'Scenarios')
          )
        )
      );
      return;
    }

    while (queue.length) {
      const act = queue.shift();
      let out;
      if (act.type === 'intro') out = await runIntro(act, alive);
      else if (act.type === 'roleplay') out = await runRoleplayOffer(act, alive);
      else out = await runDrill(act, alive);
      if (!alive()) return;
      if (act.item) Feed.recent.push(act.item.id);
      if (out.retry) {
        // Missed: no retry screen. The card simply returns two cards later (twice at most).
        act.tries = (act.tries || 0) + 1;
        if (act.tries <= 2) {
          if (queue.filter((a) => a.type !== 'roleplay').length >= 2) queue.splice(2, 0, act);
          else Feed.carry.push(act);
        }
      }
    }
    Feed.batch++;
    await refreshLesson();
  }
}

const plain = (t) =>
  (t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').match(/[a-z0-9]+/g)?.join(' ') || '';

/** New phrase: see it, hear it, say it. If the recogniser hears the phrase, that is a pass.
 *  No retrieval yet: the feed brings the phrase back as a proper task a few cards later.
 *  A miss replays the phrase and the card itself returns two cards later. */
async function runIntro(act, alive) {
  const id = (act.chunk_ids || []).find((x) => S.lesson.chunks[x]);
  if (!id) return {};
  Stage.hide();
  $('#micbar').hidden = true;

  const c = S.lesson.chunks[id];
  const phrase = sayable(c.text_es);
  const status = h('div', { class: 'say-status' });
  const actions = h('div', { class: 'actions center' });
  view().replaceChildren(
    taskLabel('New phrase'),
    h(
      'div',
      { class: 'card intro' },
      h('button', { class: 'hear', title: 'Hear it', onclick: () => { Rec.pause(); speak(phrase, 0.85).then(() => Rec.resume()); } }, speakerIcon()),
      h('div', { class: 'es' }, phrase),
      h('div', { class: 'en' }, fillSlots(c.english, false).replace(/\[…\]/g, '…')),
      c.explainer_note && h('div', { class: 'note' }, c.explainer_note),
      status
    ),
    actions
  );

  await speak(phrase, 0.9);
  if (!alive()) return {};

  let ok = true;
  if (S.settings.quiet) {
    await new Promise((resolve) => actions.replaceChildren(h('button', { class: 'primary', onclick: resolve }, 'Continue')));
  } else {
    status.textContent = 'Now you say it';
    const turn = await capture({
      lang: 'es',
      replay: () => speak(phrase, 0.8),
      transcribeContext: { expected: [phrase], enable_boost: false, intro_chunk: id },
    });
    if (!alive()) return {};
    $('#micbar').hidden = true;
    ok = !!turn.text && plain(turn.text) === plain(phrase);
    if (turn.asr?.clip_id) {
      api.post('/api/clip/outcome', { clip_id: turn.asr.clip_id, task: 'intro', passed: ok, expected: phrase, heard: turn.text }).catch(() => {});
    }
    if (ok) {
      status.className = 'say-status ok';
      status.textContent = '✓';
      await sleep(800);
    } else {
      status.className = 'say-status miss';
      status.textContent = 'Listen once more';
      await speak(phrase, 0.8);
      await sleep(400);
    }
  }
  if (!alive()) return {};
  const lastTry = (act.tries || 0) >= 2;
  if (ok || lastTry) await api.post('/api/intro/seen', { chunks: [id] }).catch(() => {});
  return ok || lastTry ? {} : { retry: true };
}

function speakerIcon() {
  const el = document.createElement('span');
  el.innerHTML =
    '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M16.5 9a4 4 0 0 1 0 6M19 6.5a8 8 0 0 1 0 11"/></svg>';
  return el.firstChild;
}

/** Say a line that is the learner's own (a model answer), keeping the character's mouth still. */
async function modelLine(text, rate = 0.9) {
  const was = Stage.visible;
  Stage.visible = false;
  try {
    await speak(text, rate);
  } finally {
    Stage.visible = was;
  }
}

/** translate: say an English prompt in Spanish (no character).
 *  listen:    the character says a line; say what it means in English.
 *  reply:     the character says a line; answer it in Spanish.
 *  One attempt per card: the result is shown briefly, then the feed moves on. A missed card
 *  comes back two cards later. */
async function runDrill(act, alive) {
  const item = act.item;
  const type = act.type;
  const prod = item.kind === 'prod';
  const onStage = type !== 'translate';
  const cueText = type === 'reply' ? act.cue.text_es : prod ? null : item.text_es;
  const cueGloss = type === 'reply' ? act.cue.english_gloss : prod ? null : item.english_gloss;

  // One result surface: a caption over the character, or a card under the prompt
  const result = h('div');
  let caption = null;
  $('#micbar').hidden = true;
  if (onStage) {
    Stage.show();
    caption = h(
      'div',
      { class: 'caption' },
      h('div', { class: 'ask' }, type === 'listen' ? `What did ${Stage.name} say?` : item.prompt_en)
    );
    view().replaceChildren(caption);
  } else {
    Stage.hide();
    view().replaceChildren(
      taskLabel('Say it in Spanish'),
      h('div', { class: 'card prompt' }, h('div', { class: 'say' }, item.prompt_en)),
      result
    );
  }
  const show = (kind, ...nodes) => {
    if (onStage) {
      caption.className = 'caption ' + kind;
      caption.replaceChildren(...nodes.flat(2).filter(Boolean));
    } else {
      result.replaceChildren(h('div', { class: 'card fb ' + kind }, nodes.flat(2)));
    }
  };

  if (cueText) {
    Stage.mood('warm');
    await speak(cueText);
    if (!alive()) return {};
  }

  Stage.listening(true);
  const turn = await capture({
    lang: prod ? 'es' : 'en',
    replay: cueText ? () => speak(cueText, 0.8) : null,
    transcribeContext: { scene: S.lesson.key, item_id: item.id, variant_id: item.active_variant_id || null },
  });
  Stage.listening(false);
  if (!alive()) return {};

  Stage.mood('thinking');
  let g;
  try {
    g = turn.error
      ? { verdict: 'red', reason: 'error', failed: [], meaning: {}, fsrs_updates: [] }
      : await api.post('/api/grade', {
          scene: S.lesson.key,
          item: item.id,
          variant_id: item.active_variant_id || null,
          transcript: turn.text,
          onset_ms: turn.onsetMs,
          quiet: S.settings.quiet,
          asr_steered: !!turn.asr?.steered,
          asr_gap: turn.asr?.gap ?? null,
          clip_id: turn.asr?.clip_id || null,
          commit_srs: true,
        });
  } catch (err) {
    toast('Grading failed: ' + err.message, 6000);
    g = { verdict: 'red', reason: 'error', failed: [], meaning: {}, fsrs_updates: [] };
  }
  if (!alive()) return {};
  if (onStage || S.settings.quiet) $('#micbar').hidden = true;
  else micState('idle', '');

  const debug = S.settings.debug_info
    ? [
        h(
          'div',
          { class: 'tags' },
          Object.entries(g.meaning || {}).map(([code, m]) =>
            h('span', { class: 'tag' + (m.pass ? '' : ' miss'), title: m.description }, (m.pass ? '✓ ' : '✗ ') + code)
          )
        ),
        asrTelemetryBlock(turn.asr, g),
      ]
    : [];
  // What the line was: the Spanish and its meaning (listening) or the model answer (speaking)
  const answer = prod
    ? [h('div', { class: 'target' }, g.target || item.target_es)]
    : [h('div', { class: 'target' }, cueText), h('div', { class: 'en' }, cueGloss)];

  if (g.verdict === 'green') {
    Stage.mood('happy', 2000);
    show('green', h('div', { class: 'mark' }, '✓'), prod ? null : answer, debug);
    await sleep(prod ? 900 : 1700);
    $('#micbar').hidden = true;
    return { verdict: 'green' };
  }

  if (g.verdict !== 'red') {
    Stage.mood('warm');
    show('yellow', h('h3', null, g.partial ? 'Almost' : 'A more natural way'), answer, debug);
    if (prod) await modelLine(g.target);
    await sleep(1200);
    $('#micbar').hidden = true;
    return { verdict: g.verdict };
  }

  Stage.mood('curious');
  const gradable = g.reason !== 'no_speech' && g.reason !== 'error';
  if (!gradable) {
    show('red', h('h3', null, g.reason === 'error' ? 'Could not check that' : 'Didn’t catch that'), debug);
    await sleep(1300);
  } else {
    api
      .post('/api/srs/penalty', {
        scene: S.lesson.key,
        item: item.id,
        trace: prod ? 'p' : 'c',
        codes: g.failed?.length ? g.failed : item.meaning_codes || [],
        load_weight: item.complexity === 1 ? 0.6 : 1.0,
      })
      .catch(() => {});
    show('red', g.reason === 'wrong_language' && h('h3', null, prod ? 'In Spanish' : 'In English'), answer, debug);
    if (prod) await modelLine(g.target || item.target_es);
    else await speak(cueText, 0.85);
    await sleep(1400);
  }
  $('#micbar').hidden = true;
  return { verdict: 'red', retry: true };
}

// ------------------------------------------------------------ conversations (roleplay with the character)

const RUNGS = ['Slower', 'Show text', 'Hint', 'Say it with me'];

function startConversation(mode) {
  const L = S.lesson;
  if (!L) return;
  const m = mode || (L.stage_completions?.[L.key + ':mini'] ? 'full' : 'mini');
  launch(async () => {
    const run = S.run;
    const alive = () => run === S.run;
    await runRoleplay(m, alive);
    if (alive()) await runFeed();
  });
}

async function runRoleplayOffer(act, alive) {
  Stage.show();
  Stage.mood('happy', 2500);
  $('#micbar').hidden = true;
  const go = await new Promise((resolve) => {
    view().replaceChildren(
      h(
        'div',
        { class: 'caption' },
        h('div', { class: 'ask' }, `Ready to talk to ${Stage.name}?`),
        h(
          'div',
          { class: 'actions center' },
          h('button', { class: 'primary', onclick: () => resolve(true) }, 'Start'),
          h('button', { class: 'ghost', onclick: () => resolve(false) }, 'Not now')
        )
      )
    );
  });
  if (go && alive()) await runRoleplay(act.mode, alive);
  return {};
}

async function runRoleplay(mode, alive) {
  while (alive()) {
    const again = await roleplayOnce(mode, alive);
    if (!again) return;
  }
}

async function roleplayOnce(mode, alive) {
  const L = S.lesson;
  const chips = h('div', { class: 'bb-chips floating' });
  const hint = h('div', { class: 'caption', hidden: true });
  const ladder = h('div', { class: 'ladder' });
  const setHint = (...nodes) => {
    hint.hidden = !nodes.length;
    hint.replaceChildren(...nodes);
  };

  const renderGoals = (checks) => {
    chips.replaceChildren(
      ...(checks || [])
        .filter((c) => !['closed', 'greeted'].includes(c.slot))
        .slice(0, 7)
        .map((c) => h('span', { class: 'bb-chip' + (c.done ? ' done' : '') }, c.label))
    );
  };

  Stage.show();
  Stage.mood('warm');
  view().replaceChildren(chips, hint, ladder);
  $('#micbar').hidden = true;

  let state = await api.post('/api/roleplay/start', { scene: L.key, mode });
  if (!alive()) return false;
  renderGoals(state.goal_checks);

  const log = { turns: 0, rungs: [0, 0, 0, 0], microAdded: new Set() };

  while (alive()) {
    const npc = state.npc;
    const tip = state.suggestions?.[0];
    let rung = 0;
    setHint();
    const line = () => h('div', { class: 'target' }, npc.text_es);
    if (state.fallback) setHint(line());

    const paused = async (fn) => {
      Rec.pause();
      await fn();
      Rec.resume();
    };
    const actions = [
      () => paused(() => speak(npc.text_es, 0.8)),
      () => setHint(line()),
      () =>
        setHint(
          line(),
          h('div', { class: 'en' }, npc.english_gloss),
          tip && h('div', { class: 'tip' }, 'You could say: ', h('b', null, `“${tip.english_gloss}”`))
        ),
      () => {
        if (!tip) return;
        setHint(h('div', { class: 'target' }, tip.text_es), h('div', { class: 'en' }, tip.english_gloss));
        return paused(() => modelLine(tip.text_es, 0.9));
      },
    ];
    const drawLadder = () =>
      ladder.replaceChildren(
        ...RUNGS.map((name, i) =>
          h(
            'button',
            {
              class: 'ghost' + (i < rung ? ' used' : ''),
              disabled: i > rung,
              onclick: async () => {
                if (i === rung) {
                  rung = i + 1;
                  log.rungs[i]++;
                }
                drawLadder();
                await actions[i]();
              },
            },
            name
          )
        )
      );
    drawLadder();

    await speak(npc.text_es);
    if (!alive()) return false;

    Stage.listening(true);
    const turn = await capture({ lang: 'es', transcribeContext: { session: state.session } });
    Stage.listening(false);
    if (!alive()) return false;

    Stage.mood('thinking');
    const r = await api.post('/api/roleplay/step', {
      session: state.session,
      transcript: turn.text,
      onset_ms: turn.onsetMs,
      rung,
      quiet: S.settings.quiet,
      clip_id: turn.asr?.clip_id || null,
    });
    if (!alive()) return false;

    log.turns++;
    renderGoals(r.goal_checks);
    (r.micro_drills_added || []).forEach((c) => log.microAdded.add(c));
    Stage.mood(r.status !== 'ROUTED' ? 'curious' : 'warm');

    if (r.finished) break;
    state = { ...r, session: state.session };
  }
  if (!alive()) return false;

  await refreshLesson();
  if (!alive()) return false;
  $('#micbar').hidden = true;
  Stage.mood('happy', 4000);

  const microList = [...log.microAdded].filter((id) => S.lesson.chunks[id]);
  return new Promise((resolve) => {
    view().replaceChildren(
      h(
        'div',
        { class: 'caption' },
        h('div', { class: 'ask' }, mode === 'full' ? 'Conversation complete' : 'Nicely done'),
        microList.length > 0 &&
          h('div', { class: 'tags' }, microList.slice(0, 6).map((id) => h('span', { class: 'tag' }, fillSlots(S.lesson.chunks[id].text_es, true)))),
        h(
          'div',
          { class: 'actions center' },
          h('button', { class: 'primary', onclick: () => resolve(false) }, 'Continue'),
          h('button', { class: 'ghost', onclick: () => resolve(true) }, 'Again')
        )
      )
    );
  });
}

// ------------------------------------------------------------ Progress & FSRS-6 Inspector

async function showProgress() {
  await refreshLesson(S.lesson ? S.lesson.key : S.settings.scene);
  renderProgressBody();
  $('#progress').showModal();
}

function renderProgressBody() {
  const L = S.lesson;
  const tab = S.progressTab;
  const bar = (m) =>
    h(
      'div',
      null,
      h('div', { class: 'pbar' + (m.automaticity_capped ? ' capped' : ''), title: `${m.score}/100 · S=${m.stability_days}d · R=${Math.round(m.retrievability * 100)}%` }, h('i', { style: `width:${m.score}%` })),
      h('div', { class: 'muted', style: 'font-size:11px' }, m.reps ? `${m.score}% · ${m.stability_days}d` : 'new')
    );

  let rows;
  if (tab === 'chunks') {
    rows = Object.entries(L.chunks)
      .filter(([, c]) => c.track === 'prod_and_comp')
      .map(([id, c]) => ({
        label: fillSlots(c.text_es, true),
        sub: c.shared_cross_scene ? '⇄ cross-scene' : '',
        p: c.fsrs_p,
        c: c.fsrs_c,
      }))
      .sort((a, b) => b.p.score + b.c.score - (a.p.score + a.c.score));
  } else {
    rows = Object.entries(L.meaning)
      .map(([code, m]) => ({
        label: code,
        sub: m.description,
        p: m.fsrs_p,
        c: m.fsrs_c,
      }))
      .sort((a, b) => b.p.score + b.c.score - (a.p.score + a.c.score));
  }

  const started = rows.filter((r) => r.p.reps + r.c.reps > 0).length;

  $('#progressBody').replaceChildren(
    h(
      'div',
      { class: 'tabs' },
      h('button', { class: tab === 'chunks' ? 'on' : '', onclick: () => { S.progressTab = 'chunks'; renderProgressBody(); } }, 'Form Chunks (F:)'),
      h('button', { class: tab === 'meaning' ? 'on' : '', onclick: () => { S.progressTab = 'meaning'; renderProgressBody(); } }, 'Meaning Codes (M:)')
    ),
    h(
      'p',
      { class: 'muted small', style: 'margin-bottom:10px' },
      `${started} of ${rows.length} tracked via global FSRS-6 across 4 independent traces (M/F × Prod/Comp). Amber bar = capped at 80 until onset latency drops under threshold.`
    ),
    h('div', { class: 'prow head' }, h('span', null, tab === 'chunks' ? 'Form Chunk' : 'Meaning Code'), h('span', null, 'Prod (S)'), h('span', null, 'Comp (S)'), h('span', null, 'Status')),
    ...rows.map((r) => {
      const statusEl = r.p.due || r.c.due
        ? h('span', { class: 'badge amber' }, 'Due')
        : r.p.automaticity_capped
          ? h('span', { class: 'badge' }, 'Speed cap')
          : r.p.reps + r.c.reps > 0
            ? h('span', { class: 'badge green' }, `R ${Math.round(Math.max(r.p.retrievability, r.c.retrievability) * 100)}%`)
            : h('span', { class: 'muted small' }, '—');
      return h(
        'div',
        { class: 'prow' },
        h('span', null, h('div', null, r.label), r.sub && h('div', { class: 'muted', style: 'font-size:11.5px' }, r.sub)),
        bar(r.p),
        bar(r.c),
        statusEl
      );
    }),
    h(
      'div',
      { class: 'actions' },
      h(
        'button',
        {
          class: 'ghost',
          onclick: async () => {
            if (!confirm('Reset all FSRS-6 progress, micro-drills, and completions across all scenes?')) return;
            await api.post('/api/progress/reset', {});
            $('#progress').close();
            launch(showPicker);
          },
        },
        'Reset all progress'
      )
    )
  );
}

// ------------------------------------------------------------ Settings dialog (ASR steering margin + explainers)

function showSettings() {
  const marginVal = Number(S.settings.asr_margin ?? 6.0);
  const marginNum = h('b', null, marginVal.toFixed(1));
  const marginHint = h('div', { class: 'muted small' }, describeMargin(marginVal));

  const engineRow = h('div', { class: 'tabs engines' });
  const engineNote = h('div', { class: 'muted small' });
  const drawEngines = () => {
    const a = S.status?.asr || {};
    engineRow.replaceChildren(
      ...(a.available || []).map((e) =>
        h(
          'button',
          {
            class: e.key === a.key ? 'on' : '',
            disabled: !e.installed,
            title: e.installed ? '' : 'Not installed yet',
            onclick: async () => {
              if (e.key === a.key) return;
              engineNote.textContent = `Unloading ${a.label}, loading ${e.label}…`;
              try {
                await api.post('/api/settings', { asr_engine: e.key }, 60000);
                S.settings.asr_engine = e.key;
              } catch (err) {
                engineNote.textContent = 'Could not switch: ' + err.message;
                return;
              }
              await pollAsrStatus();
              drawEngines();
            },
          },
          e.label
        )
      )
    );
    engineNote.textContent =
      a.status === 'ready'
        ? `${a.label} loaded in ${a.load_s}s. Only one model is kept in memory.`
        : a.status === 'error'
          ? `${a.label} failed to load: ${a.error}`
          : `${a.label} is loading… (the first use downloads the model)`;
  };
  drawEngines();

  $('#settingsBody').replaceChildren(
    h(
      'div',
      { class: 'setting-row stack' },
      h('div', null, h('div', { style: 'font-weight:600' }, 'Speech recognition model'), engineNote),
      engineRow
    ),
    h(
      'div',
      { class: 'setting-row' },
      h(
        'div',
        null,
        h('div', { style: 'font-weight:600' }, 'Quiet mode'),
        h('div', { class: 'muted small' }, 'Type instead of speaking. Counts at half weight. Applies from the next card.')
      ),
      h('input', {
        type: 'checkbox',
        checked: !!S.settings.quiet,
        onchange: (e) => {
          $('#quiet').checked = e.target.checked;
          persistSettings({ quiet: e.target.checked });
        },
      })
    ),
    h(
      'div',
      { class: 'setting-row' },
      h(
        'div',
        null,
        h('div', { style: 'font-weight:600' }, 'Steering margin'),
        marginHint
      ),
      h(
        'div',
        { class: 'slider-wrap' },
        h('input', {
          type: 'range',
          min: '0',
          max: '20',
          step: '0.5',
          value: String(marginVal),
          oninput: (e) => {
            const v = Number(e.target.value);
            marginNum.textContent = v.toFixed(1);
            marginHint.textContent = describeMargin(v);
          },
          onchange: (e) => persistSettings({ asr_margin: Number(e.target.value) }),
        }),
        marginNum
      )
    ),
    h(
      'div',
      { class: 'setting-row' },
      h(
        'div',
        null,
        h('div', { style: 'font-weight:600' }, 'Language lock'),
        h('div', { class: 'muted small' }, 'Keep the transcript in the language the task expects: English look-alikes are heavily down-weighted when Spanish is expected, and the reverse.')
      ),
      h('input', {
        type: 'checkbox',
        checked: S.settings.asr_lang_lock !== false,
        onchange: (e) => persistSettings({ asr_lang_lock: e.target.checked }),
      })
    ),
    h(
      'div',
      { class: 'setting-row' },
      h(
        'div',
        null,
        h('div', { style: 'font-weight:600' }, 'Show recognition details'),
        h('div', { class: 'muted small' }, 'After each answer, show the meaning checks, timings and steering numbers.')
      ),
      h('input', {
        type: 'checkbox',
        checked: !!S.settings.debug_info,
        onchange: (e) => persistSettings({ debug_info: e.target.checked }),
      })
    ),
    h(
      'div',
      { class: 'setting-row' },
      h(
        'div',
        null,
        h('div', { style: 'font-weight:600' }, 'Introduce new phrases first'),
        h('div', { class: 'muted small' }, 'See, hear and say each new phrase before any activity uses it. Off: meet them cold.')
      ),
      h('input', {
        type: 'checkbox',
        checked: S.settings.explainer_new !== 'after',
        onchange: (e) => persistSettings({ explainer_new: e.target.checked ? 'before' : 'after' }),
      })
    )
  );
  $('#settingsDlg').showModal();
}

function describeMargin(v) {
  if (v <= 0) return '0.0 — Off (unsteered transcript)';
  if (v <= 4) return 'Light help — only snaps near-exact acoustic matches';
  if (v <= 9) return 'Balanced (default 6.0) — helps beginner accent without forcing wrong answers';
  return 'Strong help — forgiving of heavy accent (decoy guard still blocks wrong slots)';
}

function updateAsrPill(asr, tts) {
  const pill = $('#asrPill');
  const txt = $('#asrPillText');
  if (!asr) return;
  tts = tts || S.status?.tts;
  const states = [asr.status, tts ? tts.status : 'ready'];
  const error = asr.status === 'error';
  const ready = asr.status === 'ready' && (!tts || tts.status === 'ready' || tts.status === 'error');
  pill.className = 'asr-pill ' + (error ? 'error' : ready ? 'ready' : '');
  if (error) txt.textContent = 'Speech recognition error';
  else if (!ready) txt.textContent = asr.status !== 'ready' ? 'Loading speech models…' : 'Loading voice…';
  else txt.textContent = tts?.status === 'error' ? 'Ready · browser voice' : 'Ready';
  pill.title = `Recognition: ${asr.label || "ASR"} (${states[0]}) · Voice: Pocket TTS (${states[1]})`;
  if (tts?.status === 'error') Voice.serverDown = true;
}

async function pollAsrStatus() {
  for (let i = 0; i < 400; i++) {
    try {
      const st = await api.get('/api/status');
      S.status = st;
      updateAsrPill(st.asr, st.tts);
      const done = (x) => !x || x.status === 'ready' || x.status === 'error';
      if (done(st.asr) && done(st.tts)) return;
    } catch {}
    await sleep(1500);
  }
}

// ------------------------------------------------------------ boot

(async function boot() {
  const status = await api.get('/api/status');
  S.status = status;
  S.settings = { ...S.settings, ...(status.settings || {}) };
  updateAsrPill(status.asr, status.tts);
  if (status.asr?.status !== 'ready' || status.tts?.status !== 'ready') pollAsrStatus();

  $('#quiet').checked = !!S.settings.quiet;
  $('#quiet').onchange = async (e) => {
    await persistSettings({ quiet: e.target.checked });
    if (!$('#micbar').hidden) toast('Applies from the next prompt.');
  };

  $('#home').onclick = $('#sceneChip').onclick = () => launch(showPicker);
  $('#talkBtn').onclick = () => startConversation();
  $('#progressBtn').onclick = showProgress;
  $('#progressClose').onclick = () => $('#progress').close();
  $('#settingsBtn').onclick = showSettings;
  $('#settingsClose').onclick = () => $('#settingsDlg').close();

  // Always start on the scenario picker
  launch(showPicker);
})().catch((err) => {
  view().replaceChildren(
    h('div', { class: 'card fb red' }, h('h3', null, 'Could not load Habla'), h('p', null, err.message))
  );
});

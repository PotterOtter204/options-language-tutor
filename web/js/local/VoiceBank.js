// Bundled TTS lines, rendered ahead of time by `scene_gen/render_voice.py` with OpenRouter
// `google/gemini-3.8-flash-tts`. A line's file is `<baseURL><key>.m4a` with key = SHA-1 hex of
// "<model>|es|<voice>|" + t, where t = " ".join(text.split())[:400]  (app/tts.py). Scenes not yet
// re-rendered still carry the older Pocket TTS files, keyed "spanish|lola|" + t; those are the last
// fallback.

import { Py } from "./LocalSupport.js";

export class VoiceBank {
  /** `baseURL`: where the voice files are served, ending in "/" (e.g. "assets/voice/"); null = no voices. */
  constructor(baseURL) {
    this.directory = baseURL ?? null;
    /** URLs already found missing, so a line is not probed twice. */
    this.misses = new Set();
  }

  static normalized(text) {
    const t = Py.prefix(Py.collapseSpaces(text), VoiceBank.maxChars);
    return t === "" ? null : t;
  }

  /** The cache key for `text` spoken by `voice`, null for a blank line. */
  static key(text, voice = VoiceBank.defaultVoice) {
    const t = VoiceBank.normalized(text);
    if (t == null) return null;
    return LocalSHA1.hex(new TextEncoder().encode(`${VoiceBank.model}|${VoiceBank.language}|${voice}|${t}`));
  }

  /** The Pocket TTS ("spanish" / "lola") key, for lines rendered before the switch. */
  static legacyKey(text) {
    const t = VoiceBank.normalized(text);
    if (t == null) return null;
    return LocalSHA1.hex(new TextEncoder().encode(`spanish|lola|${t}`));
  }

  /** Audio for `text` (the .m4a bytes as an ArrayBuffer, or null): the requested voice first, then
   *  the default voice, then the legacy voice. */
  async voice(text, voice = VoiceBank.defaultVoice) {
    const directory = this.directory;
    if (directory == null) return null;
    const speakerVoice = voice ?? VoiceBank.defaultVoice;
    if (typeof fetch !== "function") return null;
    // Without a page to resolve against (Node), only an absolute base can be fetched
    if (typeof location === "undefined" && !/^[a-z][a-z0-9+.-]*:/i.test(directory)) return null;
    const keys = [];
    const k = VoiceBank.key(text, speakerVoice);
    if (k != null) keys.push(k);
    if (speakerVoice !== VoiceBank.defaultVoice) {
      const d = VoiceBank.key(text);
      if (d != null) keys.push(d);
    }
    const l = VoiceBank.legacyKey(text);
    if (l != null) keys.push(l);
    for (const key of keys) {
      const url = `${directory}${key}.m4a`;
      if (this.misses.has(url)) continue;
      let res;
      try {
        res = await fetch(url);
      } catch {
        continue; // offline or blocked: try again another time
      }
      if (res.ok) return await res.arrayBuffer();
      this.misses.add(url);
    }
    return null;
  }
}

VoiceBank.model = "google/gemini-3.8-flash-tts";
VoiceBank.language = "es";
VoiceBank.defaultVoice = "Aoede";
VoiceBank.maxChars = 400;

const rotl = (x, n) => (x << n) | (x >>> (32 - n));

/** Minimal SHA-1 (only for cache keys). */
export class LocalSHA1 {
  /** `data`: Uint8Array (or a string, taken as UTF-8). */
  static hex(data) {
    return LocalSHA1.digest(data).map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  static digest(data) {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
    const len = bytes.length;
    const total = Math.ceil((len + 9) / 64) * 64;
    const msg = new Uint8Array(total);
    msg.set(bytes);
    msg[len] = 0x80;
    const dv = new DataView(msg.buffer);
    const bitLen = len * 8;
    dv.setUint32(total - 8, Math.floor(bitLen / 0x100000000));
    dv.setUint32(total - 4, bitLen >>> 0);
    const w = new Uint32Array(80);
    for (let chunk = 0; chunk < total; chunk += 64) {
      for (let i = 0; i < 16; i++) w[i] = dv.getUint32(chunk + i * 4);
      for (let i = 16; i < 80; i++) w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
      let a = h0, b = h1, c = h2, d = h3, e = h4;
      for (let i = 0; i < 80; i++) {
        let f, k;
        if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
        else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
        else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
        else { f = b ^ c ^ d; k = 0xca62c1d6; }
        const t = (rotl(a, 5) + f + e + k + w[i]) >>> 0;
        e = d;
        d = c;
        c = rotl(b, 30) >>> 0;
        b = a;
        a = t;
      }
      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0; h4 = (h4 + e) >>> 0;
    }
    const out = [];
    for (const h of [h0, h1, h2, h3, h4]) out.push(h >>> 24, (h >>> 16) & 0xff, (h >>> 8) & 0xff, h & 0xff);
    return out;
  }
}

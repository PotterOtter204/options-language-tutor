// The model's files, downloaded once from Hugging Face and kept on the device.
// Files go to the origin-private file system (OPFS); the Cache API is the fallback. A "<name>.len"
// marker is written last, so a file cut short by a closed tab is fetched again rather than used.

// Pinned commits, so a later upload can't change what the app runs
export const MODEL = { repo: "rjwittams/cohere-transcribe-2-nano-onnx-q4", rev: "9cc0018099d977756fb517f2f03c118a7661b661" };
export const COHERE = { repo: "CohereLabs/cohere-transcribe-2.0-nano", rev: "5c711e69110b7a9759876fe2e1ad4d831ab7bdc8" };
export const urlFor = (src, name) => `https://huggingface.co/${src.repo}/resolve/${src.rev}/${name}`;
export const STORE_DIR = "habla-cohere-transcribe-nano";
export const OLD_STORE_DIR = "habla-qwen3-asr-0.6b"; // the Qwen3-ASR files earlier test pages saved

export const log = (...a) => console.info("[asr]", ...a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))));
export const mb = (n) => (n / 1e6).toFixed(n < 1e7 ? 1 : 0) + " MB";

export const keyFor = (src, name) => `${src.rev.slice(0, 12)}--${name}`;

export const store = {
  async dir() { return (await navigator.storage.getDirectory()).getDirectoryHandle(STORE_DIR, { create: true }); },
  async get(src, name) {
    const key = keyFor(src, name);
    try {
      const d = await this.dir();
      const len = Number(await (await (await d.getFileHandle(key + ".len")).getFile()).text());
      const f = await (await d.getFileHandle(key)).getFile();
      if (len && f.size === len) return { bytes: new Uint8Array(await f.arrayBuffer()), where: "OPFS" };
    } catch {}
    try {
      const r = await (await caches.open(STORE_DIR)).match(urlFor(src, name));
      if (r) return { bytes: new Uint8Array(await r.arrayBuffer()), where: "Cache API" };
    } catch {}
    return null;
  },
  /** Whether a complete copy of the file is stored, without reading it. */
  async has(src, name) {
    const key = keyFor(src, name);
    try {
      const d = await this.dir();
      const len = Number(await (await (await d.getFileHandle(key + ".len")).getFile()).text());
      const f = await (await d.getFileHandle(key)).getFile();
      if (len && f.size === len) return true;
    } catch {}
    try {
      if (await (await caches.open(STORE_DIR)).match(urlFor(src, name))) return true;
    } catch {}
    return false;
  },
  async put(src, name, bytes) {
    const key = keyFor(src, name);
    try {
      const d = await this.dir();
      for (const [n, data] of [[key, bytes], [key + ".len", String(bytes.length)]]) {
        const w = await (await d.getFileHandle(n, { create: true })).createWritable();
        await w.write(data);
        await w.close();
      }
      return "OPFS";
    } catch (e) { log(`OPFS: could not store ${name}: ${e.message}`); }
    try {
      await (await caches.open(STORE_DIR)).put(urlFor(src, name), new Response(bytes));
      return "Cache API";
    } catch (e) { log(`Cache API: could not store ${name}: ${e.message}`); }
    return null;
  },
  async clear() {
    const root = await navigator.storage.getDirectory().catch(() => null);
    for (const d of [STORE_DIR, OLD_STORE_DIR]) {
      try { await root?.removeEntry(d, { recursive: true }); } catch {}
      try { await caches.delete(d); } catch {}
    }
  },
};

/** The file's bytes, from storage when a complete copy is there, otherwise downloaded and stored.
 *  `onProgress(got, total, cached)` follows the transfer. */
export async function fetchBytes(src, name, onProgress = () => {}) {
  const hit = await store.get(src, name);
  if (hit) {
    onProgress(hit.bytes.length, hit.bytes.length, true);
    log(`${name}: ${mb(hit.bytes.length)} (from ${hit.where})`);
    return hit.bytes;
  }
  const resp = await fetch(urlFor(src, name));
  if (!resp.ok) throw new Error(`${name}: HTTP ${resp.status}`);
  const total = Number(resp.headers.get("content-length")) || 0;
  const reader = resp.body.getReader();
  // Write straight into one buffer when the size is known; otherwise (or if the header was wrong,
  // e.g. a compressed transfer) collect the pieces and join them at the end
  let buf = total ? new Uint8Array(total) : null;
  let parts = buf ? null : [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!parts && got + value.length <= buf.length) buf.set(value, got);
    else {
      if (!parts) { parts = [buf.subarray(0, got)]; buf = null; }
      parts.push(value);
    }
    got += value.length;
    onProgress(got, total || got, false);
  }
  if (parts) {
    buf = new Uint8Array(got);
    let o = 0;
    for (const p of parts) { buf.set(p, o); o += p.length; }
  } else if (got !== buf.length) buf = buf.subarray(0, got);
  const where = await store.put(src, name, buf);
  log(`${name}: ${mb(got)} (network${where ? ", saved to " + where : ", not saved"})`);
  return buf;
}

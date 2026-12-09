// The app's files, in the browser: recordings and session logs, kept in IndexedDB under a path.
// (The speech model's files are not here; the recogniser keeps those itself.)
//
//   const files = await openFiles("habla");
//   await files.write("sessions/2026-01-01T10-00-00/session.jsonl", text);
//
// Paths use "/" and have no leading slash. Without IndexedDB (Node, tests) the files are kept
// in memory. Every method is async; writes to one Files object are applied in call order.

class MemoryBackend {
  constructor() { this.map = new Map(); }
  async get(path) { return this.map.get(path); }
  async put(path, value) { this.map.set(path, value); }
  async keys() { return [...this.map.keys()]; }
  async delete(paths) { for (const p of paths) this.map.delete(p); }
}

class IDBBackend {
  constructor(db) { this.db = db; }
  static open(name) {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => req.result.createObjectStore("files");
      req.onsuccess = () => resolve(new IDBBackend(req.result));
      req.onerror = () => reject(req.error);
    });
  }
  run(mode, body) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction("files", mode);
      const out = body(tx.objectStore("files"));
      tx.oncomplete = () => resolve(out?.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  }
  get(path) { return this.run("readonly", (s) => s.get(path)); }
  put(path, value) { return this.run("readwrite", (s) => s.put(value, path)); }
  keys() { return this.run("readonly", (s) => s.getAllKeys()); }
  delete(paths) { return this.run("readwrite", (s) => { for (const p of paths) s.delete(p); }); }
}

export class Files {
  constructor(backend) {
    this.backend = backend;
    this.tail = Promise.resolve();
  }

  // One operation at a time, in call order; a failed one does not block the next.
  queue(op) {
    const next = this.tail.then(op, op);
    this.tail = next.catch(() => {});
    return next;
  }

  /** The file's bytes (Uint8Array), or null. A text file is returned UTF-8 encoded. */
  read(path) {
    return this.queue(async () => {
      const v = await this.backend.get(path);
      if (v === undefined || v === null) return null;
      return typeof v === "string" ? new TextEncoder().encode(v) : v;
    });
  }

  /** The file as text, or null. */
  readText(path) {
    return this.queue(async () => {
      const v = await this.backend.get(path);
      if (v === undefined || v === null) return null;
      return typeof v === "string" ? v : new TextDecoder().decode(v);
    });
  }

  /** Create or replace a file. `data`: Uint8Array or string. */
  write(path, data) {
    return this.queue(() => this.backend.put(path, data));
  }

  /** Add text to the end of a text file (created if missing). */
  append(path, text) {
    return this.queue(async () => {
      const v = await this.backend.get(path);
      const old = v === undefined || v === null ? "" : typeof v === "string" ? v : new TextDecoder().decode(v);
      await this.backend.put(path, old + text);
    });
  }

  /** Every path that starts with `prefix`, sorted. */
  list(prefix = "") {
    return this.queue(async () => (await this.backend.keys()).filter((k) => String(k).startsWith(prefix)).sort());
  }

  /** Whether the file exists. */
  async exists(path) {
    return (await this.list(path)).includes(path);
  }

  /** Delete one file, or with a prefix ending in "/" everything under that folder. */
  remove(prefix) {
    return this.queue(async () => {
      const keys = await this.backend.keys();
      await this.backend.delete(keys.filter((k) => (prefix.endsWith("/") ? String(k).startsWith(prefix) : k === prefix)));
    });
  }

  /** Copy one file; a missing source copies nothing. */
  copy(from, to) {
    return this.queue(async () => {
      const v = await this.backend.get(from);
      if (v !== undefined && v !== null) await this.backend.put(to, v);
    });
  }
}

/** Open (creating if needed) the file store called `name`. */
export async function openFiles(name = "habla-files") {
  if (typeof indexedDB === "undefined") return new Files(new MemoryBackend());
  try {
    return new Files(await IDBBackend.open(name));
  } catch (e) {
    console.warn("IndexedDB is not available; files are kept in memory for this visit.", e);
    return new Files(new MemoryBackend());
  }
}

/** An in-memory file store (tests, the test lesson's scratch copy). */
export function memoryFiles() {
  return new Files(new MemoryBackend());
}

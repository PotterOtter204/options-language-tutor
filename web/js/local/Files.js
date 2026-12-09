// The app's files, in the browser: recordings and session logs, kept in IndexedDB under a path.
// (The speech model's files are not here; the recogniser keeps those itself.)
//
//   const files = await openFiles("habla");
//   await files.write("sessions/2026-01-01T10-00-00/session.jsonl", text);
//
// Paths use "/" and have no leading slash. Without IndexedDB (Node, tests) the files are kept
// in memory. Every method is async; operations are applied in call order (also across Files
// objects open on the same store): each is one atomic step of the backend, started at the call.

// Every backend operation is atomic and takes effect in the order the calls were made.
class MemoryBackend {
  constructor() { this.map = new Map(); }
  get(path) { return Promise.resolve(this.map.get(path)); }
  put(path, value) { this.map.set(path, value); return Promise.resolve(); }
  keys() { return Promise.resolve([...this.map.keys()]); }
  copy(from, to) {
    const v = this.map.get(from);
    if (v !== undefined && v !== null) this.map.set(to, v);
    return Promise.resolve();
  }
  /** Replace a file by `fn(old)` (`undefined` from `fn` leaves it as it is). */
  update(path, fn) {
    const v = fn(this.map.get(path));
    if (v !== undefined) this.map.set(path, v);
    return Promise.resolve();
  }
  /** Delete every file whose path passes `test`. */
  deleteWhere(test) {
    for (const k of [...this.map.keys()]) if (test(k)) this.map.delete(k);
    return Promise.resolve();
  }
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
  // One transaction, created now: IndexedDB runs transactions on the store in the order they
  // were created, so the call order is the order of effect.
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
  copy(from, to) {
    return this.run("readwrite", (s) => {
      const req = s.get(from);
      req.onsuccess = () => {
        if (req.result !== undefined && req.result !== null) s.put(req.result, to);
      };
    });
  }
  update(path, fn) {
    return this.run("readwrite", (s) => {
      const req = s.get(path);
      req.onsuccess = () => {
        const v = fn(req.result);
        if (v !== undefined) s.put(v, path);
      };
    });
  }
  deleteWhere(test) {
    return this.run("readwrite", (s) => {
      const req = s.getAllKeys();
      req.onsuccess = () => { for (const k of req.result) if (test(k)) s.delete(k); };
    });
  }
}

export class Files {
  constructor(backend) {
    this.backend = backend;
  }

  // Start one backend operation now (so it takes its place in the order); a failure to start
  // becomes a rejected promise.
  queue(op) {
    try {
      return Promise.resolve(op());
    } catch (e) {
      return Promise.reject(e);
    }
  }

  /** The file's bytes (Uint8Array), or null. A text file is returned UTF-8 encoded. */
  read(path) {
    return this.queue(() => this.backend.get(path)).then((v) => {
      if (v === undefined || v === null) return null;
      return typeof v === "string" ? new TextEncoder().encode(v) : v;
    });
  }

  /** The file as text, or null. */
  readText(path) {
    return this.queue(() => this.backend.get(path)).then((v) => {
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
    return this.queue(() => this.backend.update(path, (v) => {
      const old = v === undefined || v === null ? "" : typeof v === "string" ? v : new TextDecoder().decode(v);
      return old + text;
    }));
  }

  /** Every path that starts with `prefix`, sorted. */
  list(prefix = "") {
    return this.queue(() => this.backend.keys()).then((keys) => keys.filter((k) => String(k).startsWith(prefix)).sort());
  }

  /** Whether the file exists. */
  async exists(path) {
    return (await this.list(path)).includes(path);
  }

  /** Delete one file, or with a prefix ending in "/" everything under that folder. */
  remove(prefix) {
    return this.queue(() => this.backend.deleteWhere((k) => (prefix.endsWith("/") ? String(k).startsWith(prefix) : k === prefix)));
  }

  /** Copy one file; a missing source copies nothing. */
  copy(from, to) {
    return this.queue(() => this.backend.copy(from, to));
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

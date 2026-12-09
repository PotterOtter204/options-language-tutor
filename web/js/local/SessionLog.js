// Session replay: a record of each practice session, kept on the device, for stepping back through
// it on a wide screen (ui/ReplayViews.js). Nothing here is sent anywhere.
//
// Layout under <prefix> (default "sessions/") in the app's Files:
//   YYYY-MM-DD_HHMMSS_<id>/session.jsonl   append-only, one JSON object per line:
//       {"event": "session", "id", "ts", "scene", "lesson", "kind": "feed"|"test", "device", "v": 1}
//       {"event": "feed", "seq", "ts", "query": {...}, "debug": {...batch-level planner facts...},
//        "activities": [{"aid","type","reason","item"}]}
//       {"event": "answer", "seq", "ts", "kind": "intro"|"drill"|"exchange_turn"|"question"|"roleplay_turn",
//        "n", "label", "activity": {...the feed entry as served, with its planner "debug"...},
//        "item"?: {...the beat asked, when it is not the entry's own item...}, "shown": {...},
//        "answer": {"transcript","onset_ms","hinted","used_replay","skipped","error","asr": {...},
//                   "clip_id","audio": "audio/<clip>.wav"},
//        "grade_request"?, "grade"?: {..., "replay": {"judge": {...}, "budget_before", "budget_after",
//                                              "chunks_before", "chunks_after"}},
//        "penalty_request"?, "penalty"?: {...}}
//   YYYY-MM-DD_HHMMSS_<id>/audio/<clip>.wav   the learner's recording for an answer: a copy of the
//       clip store's file, so it stays for as long as the session does
//
// A session's folder is self-contained (copy it to another machine and it opens there). Only the
// newest `keep` sessions are kept; an older one goes with its audio.
//
// `begin` and `append` return at once: their file work is started in call order and never awaited
// by the caller (`flush()` resolves when everything started so far is done).

const pad = (n, w = 2) => String(n).padStart(w, "0");

/** strftime("%Y-%m-%d_%H%M%S") in local time, of a time in seconds. */
function localStamp(t) {
  const d = new Date(Math.floor(t) * 1000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** Python's round(x, n) on a float. */
function round(x, n) {
  if (!Number.isFinite(x)) return x;
  return Number(x.toFixed(n));
}

/** Six lowercase hex digits of a fresh random id. */
function shortId() {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID().replaceAll("-", "").toLowerCase().slice(0, 6);
  const b = new Uint8Array(3);
  if (c?.getRandomValues) c.getRandomValues(b);
  else for (let i = 0; i < 3; i++) b[i] = Math.floor(Math.random() * 256);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** How a date describes itself when written as text: "2026-12-09 10:00:00 +0000". */
function dateText(d) {
  if (Number.isNaN(d.getTime())) return "Invalid Date";
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`;
}

/** A non-finite number as text: "nan", "inf", "-inf". */
function numberText(n) {
  if (Number.isNaN(n)) return "nan";
  return n > 0 ? "inf" : "-inf";
}

function isDict(v) {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

/** JSON text with keys sorted at every level and slashes left alone. `pretty`: two-space
 *  indentation with " : " between a key and its value. Values must already be clean. */
export function sortedJSON(v, pretty = false, indent = "") {
  if (v === null || v === undefined) return "null";
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") return Number.isFinite(v) ? JSON.stringify(v) : "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  const inner = indent + "  ";
  if (Array.isArray(v)) {
    const parts = v.map((x) => sortedJSON(x === undefined ? null : x, pretty, inner));
    if (!pretty) return "[" + parts.join(",") + "]";
    if (parts.length === 0) return "[\n\n" + indent + "]";
    return "[\n" + parts.map((p) => inner + p).join(",\n") + "\n" + indent + "]";
  }
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  const parts = keys.map((k) => JSON.stringify(k) + (pretty ? " : " : ":") + sortedJSON(v[k], pretty, inner));
  if (!pretty) return "{" + parts.join(",") + "}";
  if (parts.length === 0) return "{\n\n" + indent + "}";
  return "{\n" + parts.map((p) => inner + p).join(",\n") + "\n" + indent + "}";
}

export class SessionLog {
  static keep = 30;
  static fileName = "session.jsonl";

  /** `files`: where sessions are kept; `prefix`: the folder of sessions in it. */
  constructor(files, prefix = "sessions/", clock = () => Date.now() / 1000) {
    this.files = files;
    this.directory = prefix === "" || prefix.endsWith("/") ? prefix : prefix + "/";
    this.clock = clock;
    /** The session being written: { folder, header, waiting, started, seq }. */
    this.open = null;
    /** The file work started so far, in order. */
    this.tail = Promise.resolve();
  }

  /** Resolves when the file work started so far is done. */
  flush() {
    return this.tail;
  }

  // One piece of file work at a time, in call order; a failure is dropped and does not stop the next
  run(work) {
    this.tail = this.tail.then(work).catch(() => {});
  }

  /** A new session starts: every later line goes to it. `meta`: scene, lesson, kind, device. */
  begin(meta) {
    try {
      this.beginLocked(meta);
    } catch {}
  }

  beginLocked(meta) {
    const now = this.clock();
    const name = `${localStamp(now)}_${shortId()}`;
    const header = { ...(isDict(meta) ? meta : {}) };
    header.event = "session";
    header.id = name;
    header.ts = round(now, 3);
    header.v = 1;
    this.open = { folder: this.directory + name + "/", header, waiting: [], started: false, seq: 0 };
  }

  /** Add a line. `commits`: this line is worth keeping a session for (an answer); lines that are
   *  not wait in memory until one is. `clipPath`: the recording that goes with it, kept in the
   *  session's own folder and named in the line as answer.audio. */
  append(event, fields, commits = true, clipPath = null) {
    try {
      this.appendLocked(event, fields, commits, clipPath);
    } catch {}
  }

  appendLocked(event, fields, commits, clipPath) {
    if (this.open === null) this.beginLocked({});
    const s = this.open;
    if (!s) return;
    s.seq += 1;
    const line = { ...(isDict(fields) ? fields : {}) };
    line.event = event;
    line.seq = s.seq;
    line.ts = round(this.clock(), 3);
    if (!s.started && !commits) {
      if (s.waiting.length < 40) s.waiting.push(line);
      return;
    }
    const files = this.files;
    const folder = s.folder;
    if (!s.started) {
      s.started = true;
      const first = [s.header, ...s.waiting];
      s.waiting = [];
      this.run(async () => {
        for (const w of first) this.write(w, folder);
        await this.prune(folder);
      });
    }
    this.run(async () => {
      if (typeof clipPath === "string" && clipPath !== "" && (await files.exists(clipPath))) {
        const name = clipPath.split("/").pop();
        const dest = folder + "audio/" + name;
        if (!(await files.exists(dest))) files.copy(clipPath, dest);
        if (await files.exists(dest)) {
          const answer = isDict(line.answer) ? { ...line.answer } : {};
          answer.audio = "audio/" + name;
          line.answer = answer;
        }
      }
      this.write(line, folder);
    });
  }

  write(line, folder) {
    let text;
    try {
      text = sortedJSON(SessionLog.clean(line));
    } catch {
      return;
    }
    this.files.append(folder + SessionLog.fileName, text + "\n").catch(() => {});
  }

  /** Only the newest `keep` sessions stay (their names sort by start time). */
  async prune(current) {
    const all = await SessionLog.folders(this.files, this.directory);
    if (all.length <= SessionLog.keep) return;
    for (const old of all.slice(0, all.length - SessionLog.keep)) {
      if (old !== current) this.files.remove(old).catch(() => {});
    }
  }

  /** The session folders under `root` ("sessions/<name>/"), oldest first. */
  static async folders(files, root = "sessions/") {
    const base = root === "" || root.endsWith("/") ? root : root + "/";
    const tail = "/" + SessionLog.fileName;
    const out = [];
    for (const path of await files.list(base)) {
      const rest = path.slice(base.length);
      if (!rest.endsWith(tail)) continue;
      const name = rest.slice(0, -tail.length);
      if (name !== "" && !name.includes("/")) out.push(base + name + "/");
    }
    return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  /** Anything JSON cannot carry (a non-finite number, a value of some other type) becomes text. */
  static clean(v) {
    if (v === null || v === undefined) return null;
    switch (typeof v) {
      case "string":
      case "boolean":
        return v;
      case "number":
        return Number.isFinite(v) ? v : numberText(v);
      case "bigint":
      case "symbol":
      case "function":
        return String(v);
    }
    if (Array.isArray(v)) return v.map((x) => SessionLog.clean(x));
    if (isDict(v)) {
      const out = {};
      for (const k of Object.keys(v)) {
        if (v[k] !== undefined) out[k] = SessionLog.clean(v[k]);
      }
      return out;
    }
    if (v instanceof Map) {
      const out = {};
      for (const [k, x] of v) {
        const key = String(k);
        if (!(key in out)) out[key] = SessionLog.clean(x);
      }
      return out;
    }
    // An ordered dictionary of (key, value) pairs: the first of a repeated key wins
    if (Array.isArray(v.pairs) && v.pairs.every((p) => Array.isArray(p) && p.length === 2)) {
      const out = {};
      for (const [k, x] of v.pairs) {
        const key = String(k);
        if (!(key in out)) out[key] = SessionLog.clean(x);
      }
      return out;
    }
    if (v instanceof Date) return dateText(v);
    if (v instanceof Number || v instanceof Boolean || v instanceof String) return SessionLog.clean(v.valueOf());
    if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return `${v.byteLength} bytes`;
    return String(v);
  }
}

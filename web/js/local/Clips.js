// Every learner recording the phone recognises is kept for later evals.
//
// Layout under <prefix> (default "clips/") in the app's Files:
//   YYYY-MM-DD/HHMMSS_<id>.wav   exactly the audio the recogniser received (16 kHz mono WAV)
//   clips.jsonl                  append-only, one JSON object per line:
//       {"event": "clip", "id", "ts", "file", "engine", "kind", "lang", "task": {...},
//        "expected": [...], "result": {text, free_text, steered, gap, ...}}
//       {"event": "outcome", "id", "ts", ...}   what the app did with that clip (grade, routing)

import { Py, PyOrdered } from "./LocalSupport.js";
import { encodeWav } from "../wav.js";

// 12 random lowercase hex digits (the head of a random UUID).
function randomId() {
  const b = new Uint8Array(6);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(b);
  else for (let i = 0; i < b.length; i++) b[i] = Math.floor(Math.random() * 256);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export class ClipStore {
  /** `files`: a Files object (Files.js); `prefix`: the folder, ending in "/". */
  constructor(files, prefix = "clips/", clock = () => Date.now() / 1000) {
    this.files = files;
    this.directory = prefix;
    this.clock = clock;
    /** Where each clip saved since launch is (clip id → path under `directory`). */
    this.saved = {};
    /** The folder's top-level entries and their files, as found at launch (for clips saved before it). */
    this.earlier = null;
    this.ready = Promise.resolve(files.list(prefix)).then((paths) => {
      const entries = {};
      for (const p of paths) {
        const rel = p.slice(prefix.length);
        const slash = rel.indexOf("/");
        const top = slash < 0 ? rel : rel.slice(0, slash);
        (entries[top] ??= []);
        if (slash >= 0) entries[top].push(rel.slice(slash + 1));
      }
      this.earlier = entries;
    }).catch(() => { this.earlier = {}; });
  }

  get logPath() { return `${this.directory}clips.jsonl`; }

  append(obj) {
    const line = Py.dumps(obj) + "\n";
    return this.files.append(this.logPath, line);
  }

  /** Store one recording (Float32Array, 16 kHz mono) and its recognition result. Returns the clip id
   *  at once; the writes go on in the background. `task` is an array of [key, value], ordered like
   *  the Python dict comprehension that built it. */
  save(wav, engine, kind, lang, task, expected, result) {
    try {
      const now = this.clock();
      const clipId = randomId();
      const day = Py.localTime("%Y-%m-%d", now);
      const rel = `${day}/${Py.localTime("%H%M%S", now)}_${clipId}.wav`;
      const bytes = encodeWav(wav);
      this.files.write(this.directory + rel, bytes).catch(() => {});
      const res = ClipStore.resultKeys.filter((k) => result != null && Object.hasOwn(result, k)).map((k) => [k, result[k]]);
      this.append(new PyOrdered([
        ["event", "clip"], ["id", clipId], ["ts", Py.round(now, 3)], ["file", rel], ["engine", engine],
        ["kind", kind], ["lang", lang ?? null], ["task", new PyOrdered(task ?? [])],
        ["expected", (expected ?? []).slice(0, 40)], ["result", new PyOrdered(res)],
      ])).catch(() => {});
      this.saved[clipId] = rel;
      return clipId;
    } catch {
      return null;
    }
  }

  /** The path of the recording saved as `clipId` (session replay keeps its own link to it); null if
   *  it is not known. Read it with `files.read(path)`. */
  path(clipId) {
    if (typeof clipId !== "string" || clipId === "") return null;
    const rel = this.saved[clipId];
    if (rel != null) return this.directory + rel;
    // Saved before this launch: look for it by name, newest day first
    const earlier = this.earlier ?? {};
    const days = Object.keys(earlier).sort().reverse();
    for (const day of days.slice(0, 3)) {
      const name = earlier[day].find((n) => n.endsWith(`_${clipId}.wav`));
      if (name != null) return `${this.directory}${day}/${name}`;
    }
    return null;
  }

  /** Record what happened to a clip downstream (grade verdict, conversation routing, intro pass).
   *  `fields`: an array of [key, value]. */
  outcome(clipId, fields) {
    if (typeof clipId !== "string" || clipId === "") return;
    this.append(new PyOrdered([["event", "outcome"], ["id", Py.prefix(clipId, 32)], ["ts", Py.round(this.clock(), 3)], ...fields]))
      .catch(() => {});
  }
}

ClipStore.resultKeys = [
  "text", "free_text", "steered", "matched_kind", "gap", "margin", "best_expected", "best_expected_gap",
  "decoy_blocked", "best_decoy", "lang_penalty", "foreign_words", "ms", "audio_s", "onset_ms", "model",
];

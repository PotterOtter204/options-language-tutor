import { html, useState, useEffect, useRef, useLayoutEffect } from "../../vendor/preact-htm.js";
import { Papel, serif, mono, MonoLabel, Rule, TextLink } from "./Theme.js";
import { useReactive } from "./useReactive.js";
import { Backend } from "../device/Backend.js";
import { engine, Cast } from "../Engine.js";
import { SessionLog, sortedJSON } from "../local/SessionLog.js";
import { memoryFiles } from "../local/Files.js";
import { reactive } from "../reactive.js";

// Session replay (wide screens): step back through a practice session recorded by `SessionLog`:
// what was shown, the learner's recording, how it was graded (with the judge's exact prompt and
// reply), why the planner chose it, and what the answer did to the schedule.

const ex = (v) => v !== null && v !== undefined;
const str = (v) => (typeof v === "string" ? v : undefined);
const num = (v) => (typeof v === "number" ? v : undefined);
const int = (v) => (typeof v === "number" ? Math.trunc(v) : undefined);
const bool = (v) => (typeof v === "boolean" ? v : typeof v === "number" ? v !== 0 : undefined);
const arr = (v) => (Array.isArray(v) ? v : []);
const dict = (v) => (v !== null && typeof v === "object" && !Array.isArray(v) ? v : {});
/** `j["a"]["b"]`: a missing step, or a step into something that is not an object, is null. */
const at = (v, ...keys) => {
  for (const k of keys) {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
    v = v[k];
    if (v === undefined) return null;
  }
  return v ?? null;
};

// MARK: - reading the log

export class ReplayEntry {
  constructor(id, j, feed) {
    this.id = id;
    this.j = j;
    /** The batch-level planner facts of the feed this entry was served in. */
    this.feed = feed;
  }

  get kind() { return str(at(this.j, "kind")) ?? ""; }
  get activity() { return at(this.j, "activity"); }
  /** The item asked: a beat of the entry (a follow-up question, a turn), else the entry's own. */
  get item() { return ex(at(this.j, "item")) ? at(this.j, "item") : at(this.activity, "item"); }
  get type() { return str(at(this.activity, "type")) ?? this.kind; }
  get verdict() {
    const j = this.j;
    if (this.kind === "intro") return ex(at(j, "answer")) ? ((bool(at(j, "passed")) ?? false) ? "green" : "red") : "";
    if (this.kind === "roleplay_turn") return str(at(j, "step", "status")) === "ROUTED" ? "green" : "red";
    if (bool(at(j, "answer", "skipped")) ?? false) return "skipped";
    return str(at(j, "grade", "verdict")) ?? "";
  }
  get title() {
    const shown = at(this.j, "shown");
    return str(at(shown, "expected")) ?? str(at(shown, "phrase")) ?? str(at(shown, "prompt")) ?? str(at(this.item, "id")) ?? this.type;
  }
  get debug() { return at(this.activity, "debug"); }
}

export class ReplaySession {
  /** `files` and `folder` ("sessions/<name>/"): where it was read from; `paths`: the files the
   *  folder holds, to tell whether a recording is there. */
  constructor(id, folder, header, entries, files = null, paths = new Set()) {
    this.id = id;
    this.folder = folder;
    this.header = header;
    this.entries = entries;
    this.files = files;
    this.paths = paths;
  }

  get started() { return new Date((num(at(this.header, "ts")) ?? 0) * 1000); }

  static async load(files, folder) {
    let text = null;
    try {
      text = await files.readText(folder + SessionLog.fileName);
    } catch {}
    if (text === null) return null;
    let header = null;
    let feed = null;
    const entries = [];
    for (const line of text.split("\n")) {
      if (line === "") continue;
      let j;
      try {
        j = JSON.parse(line);
      } catch {
        continue;
      }
      switch (str(at(j, "event"))) {
        case "session": header = j; break;
        case "feed": feed = j; break;
        case "answer": entries.push(new ReplayEntry(int(at(j, "seq")) ?? entries.length, j, feed)); break;
        default: break;
      }
    }
    let paths = new Set();
    try {
      paths = new Set(await files.list(folder));
    } catch {}
    return new ReplaySession(lastComponent(folder), folder, header, entries, files, paths);
  }

  /** The sessions under `root`, newest first. `root` may itself be one session's folder. */
  static async all(files, root) {
    const base = root === "" || root.endsWith("/") ? root : root + "/";
    if (await files.exists(base + SessionLog.fileName)) {
      const one = await ReplaySession.load(files, base);
      return one ? [one] : [];
    }
    const out = [];
    for (const folder of (await SessionLog.folders(files, base)).reverse()) {
      const s = await ReplaySession.load(files, folder);
      if (s) out.push(s);
    }
    return out;
  }
}

function lastComponent(path) {
  const parts = path.split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1] : path;
}

let audioContext = null;

/** Plays the learner's recording for an answer. */
export class ReplayPlayer {
  static observable = true;

  constructor() {
    /** The path of the recording playing, or null. */
    this.playing = null;
    this.player = null;
    this.epoch = 0;
  }

  /** Play the recording at `path` in `files`, or stop it if it is the one playing. */
  toggle(path, files) {
    if (this.playing === path) {
      this.stop();
      return;
    }
    this.stop();
    const epoch = this.epoch;
    // Resumed here, while the tap or key press that asked for it is still being handled
    const ctx = ReplayPlayer.context();
    if (!ctx || !files) return;
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    (async () => {
      let buffer;
      try {
        const bytes = await files.read(path);
        if (!bytes || epoch !== this.epoch) return;
        const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        buffer = await ctx.decodeAudioData(copy);
      } catch {
        return;
      }
      if (epoch !== this.epoch) return;
      const p = ctx.createBufferSource();
      p.buffer = buffer;
      p.connect(ctx.destination);
      p.onended = () => {
        if (this.player === p) this.playing = null;
      };
      this.player = p;
      this.playing = path;
      p.start();
    })();
  }

  stop() {
    this.epoch += 1;
    const p = this.player;
    if (p) {
      p.onended = null;
      try {
        p.stop();
      } catch {}
      try {
        p.disconnect();
      } catch {}
    }
    this.player = null;
    this.playing = null;
  }

  static context() {
    if (audioContext) return audioContext;
    const AC = typeof window !== "undefined" ? window.AudioContext || window.webkitAudioContext : null;
    if (!AC) return null;
    try {
      audioContext = new AC();
    } catch {
      return null;
    }
    return audioContext;
  }
}

// MARK: - formatting

function show(v) {
  if (v === null || v === undefined) return "—";
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "number") {
    if (v === Math.round(v) && Math.abs(v) < 1e9) return String(Math.trunc(v));
    return v.toFixed(3).replace(/0+$/, "");
  }
  if (typeof v === "string") return v === "" ? "—" : v;
  if (Array.isArray(v)) return v.length === 0 ? "—" : v.map(show).join(", ");
  return pretty(v);
}

function pretty(v) {
  if (typeof v === "string") return v;
  if (v === null || typeof v !== "object") return show(v);
  return sortedJSON(SessionLog.clean(v), true);
}

const pad = (n) => String(n).padStart(2, "0");

/** "HH:mm:ss" */
function clockTime(d) {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

let monthFormat = null;

/** "d MMM · HH:mm" */
function dayTime(d) {
  monthFormat ??= new Intl.DateTimeFormat(undefined, { month: "short" });
  return `${d.getDate()} ${monthFormat.format(d)} · ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Swift's `rounded()`: halves away from zero. */
const roundHalfAway = (x) => Math.sign(x) * Math.round(Math.abs(x));

/** `String(format: "%.Nf", x)` */
const fixed = (x, n) => x.toFixed(n);

/** A colour at a fraction of its opacity. */
function fade(color, alpha) {
  const m = /^rgb\(([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+))?\)$/.exec(color);
  if (!m) return color;
  const a = (m[4] == null ? 1 : Number(m[4])) * alpha;
  return `rgb(${m[1]} ${m[2]} ${m[3]} / ${+a.toFixed(4)})`;
}

const yellow = "rgb(191.25 132.6 25.5)"; // 0.75 0.52 0.10

function verdictColor(v) {
  switch (v) {
    case "green": return Papel.teal;
    case "yellow": return yellow;
    case "red": return Papel.verm;
    default: return Papel.mute;
  }
}

function verdictWord(v) {
  return { green: "Right", yellow: "Almost", red: "Missed", skipped: "Skipped" }[v] ?? "—";
}

const say = (trace) => (trace === "p" ? "say" : "hear");

// MARK: - small pieces

function Section({ title, id = null, children }) {
  return html`<div class="replay-section" data-section=${id}>
    <${MonoLabel} text=${title} color=${Papel.verm} />
    ${children}
    <div class="replay-rule-bottom"><${Rule} color=${Papel.hairline} /></div>
  </div>`;
}

/** Label and value pairs, set as a two-column table. */
function Facts({ rows }) {
  const kept = rows.filter((r) => r[1] !== "" && r[1] !== "—");
  if (kept.length === 0) return null;
  return html`<div class="replay-facts">
    ${kept.map(
      ([label, value]) => html`
        <${MonoLabel} text=${label} color=${Papel.mute} size=${9} class="replay-facts-label" />
        <div class="replay-select replay-facts-value" style=${serif(15)}>${value}</div>`,
    )}
  </div>`;
}

/** Exact text (a prompt, a reply, raw JSON): monospaced and selectable. */
function CodeBlock({ text }) {
  return html`<pre class="replay-code replay-select" style=${mono(11.5, "regular")}>${text}</pre>`;
}

function Fold({ title, children }) {
  const [open, setOpen] = useState(false);
  return html`<div class="replay-fold">
    <button type="button" class="plain replay-fold-button" onClick=${() => setOpen(!open)}>
      <${MonoLabel} text=${(open ? "▾ " : "▸ ") + title} color=${Papel.mute} size=${9.5} />
    </button>
    ${open ? children : null}
  </div>`;
}

/** A small caption above a table, with room above it. */
function Caption({ text, color = Papel.mute, top = 4 }) {
  return html`<div style=${{ paddingTop: `${top}px` }}><${MonoLabel} text=${text} color=${color} size=${9} /></div>`;
}

/** What the planner knew about each phrase: one row a phrase and skill. */
function ChunkTable({ chunks, after = [] }) {
  const cell = (before, later) => {
    const b = show(before);
    if (!ex(later) || show(later) === b) return b;
    return `${b} → ${show(later)}`;
  };
  const later = new Map();
  for (const c of after) {
    const id = str(at(c, "id"));
    if (id !== undefined && !later.has(id)) later.set(id, c);
  }
  const heads = ["Phrase", "Skill", "Tier", "Successes", "Streak", "Rung", "Fresh", "Due", "Recall", "Cost"];
  const rows = [];
  chunks.forEach((c, ci) => {
    for (const trace of ["p", "c"]) {
      if (!ex(at(c, trace))) continue;
      const t = at(c, trace);
      const a = later.get(str(at(c, "id")) ?? "") ?? null;
      const atr = a ? at(a, trace) : null;
      const changed = a
        ? ex(atr) &&
          (show(at(atr, "tier")) !== show(at(t, "tier")) ||
            show(at(atr, "successes")) !== show(at(t, "successes")) ||
            show(at(atr, "streak")) !== show(at(t, "streak")))
        : false;
      const style = { ...mono(11, changed ? "semibold" : "regular"), color: changed ? Papel.ink : fade(Papel.ink, 0.75) };
      const phrase = trace === "p" || !ex(at(c, "p")) ? str(at(c, "text")) ?? str(at(c, "id")) ?? "" : "";
      const cells = [
        cell(at(t, "tier"), at(atr, "tier")),
        cell(at(t, "successes"), at(atr, "successes")),
        cell(at(t, "streak"), at(atr, "streak")),
        trace === "p" ? cell(at(c, "rung"), at(a, "rung")) : "",
        cell(at(t, "fresh"), at(atr, "fresh")),
        cell(at(t, "due"), at(atr, "due")),
        ex(at(t, "reps")) ? cell(at(t, "retrievability"), at(atr, "retrievability")) : "—",
        cell(at(t, "cost"), at(atr, "cost")),
      ];
      rows.push(html`
        <div key=${`${ci}${trace}p`} class="replay-chunk-phrase" title=${(str(at(c, "id")) ?? "") + " · " + (str(at(c, "english")) ?? "")}
          style=${{ ...style, ...serif(14), fontWeight: style.fontWeight }}>${phrase}</div>
        <div key=${`${ci}${trace}s`} style=${style}>${say(trace)}</div>
        ${cells.map((x, i) => html`<div key=${`${ci}${trace}${i}`} style=${style}>${x}</div>`)}`);
    }
  });
  return html`<div class="replay-table-wrap"><div class="replay-table replay-select replay-chunks">
    ${heads.map((h) => html`<${MonoLabel} key=${h} text=${h} color=${Papel.mute} size=${8.5} />`)}
    ${rows}
  </div></div>`;
}

// MARK: - the page

// Screenshot hooks: ?replay_entry=N selects the Nth answer (from 1) of the newest session;
// ?replay_section=answer|why|judge|effect opens at that section
const hooks = (() => {
  try {
    const q = new URLSearchParams(globalThis.location?.search ?? "");
    const n = q.has("replay_entry") ? parseInt(q.get("replay_entry"), 10) : NaN;
    return { entry: Number.isFinite(n) ? n : null, section: q.get("replay_section") };
  } catch {
    return { entry: null, section: null };
  }
})();

function localSource() {
  return { files: Backend?.files ?? null, root: Backend?.sessionsPrefix ?? Backend?.sessionsDirectory ?? "sessions/", local: true, label: "" };
}

// SwiftUI's easeOut: cubic-bezier(0, 0, 0.58, 1)
function easeOut(x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bx = (t) => 3 * (1 - t) * t * t * 0.58 + t * t * t;
  const by = (t) => 3 * (1 - t) * t * t + t * t * t;
  let lo = 0, hi = 1, t = x;
  for (let i = 0; i < 30; i++) {
    t = (lo + hi) / 2;
    if (bx(t) < x) lo = t; else hi = t;
  }
  return by(t);
}

/** Scroll `container` just enough that `el` is in view, over `ms` with an ease-out. */
function scrollTo(container, el, ms = 150) {
  if (!container || !el) return;
  const c = container.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  const top = r.top - c.top + container.scrollTop;
  const from = container.scrollTop;
  let to = from;
  if (top < from) to = top;
  else if (top + r.height > from + container.clientHeight) to = top + r.height - container.clientHeight;
  to = Math.max(0, Math.min(to, container.scrollHeight - container.clientHeight));
  if (Math.abs(to - from) < 0.5) return;
  const start = performance.now();
  const token = {};
  container.__replayScroll = token;
  const frame = (now) => {
    if (container.__replayScroll !== token) return;
    const p = Math.min(1, (now - start) / ms);
    container.scrollTop = from + (to - from) * easeOut(p);
    if (p < 1) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

// A stored ZIP (no compression) of `entries`: [{ name, data: Uint8Array }]
const crcTable = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(data) {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = crcTable[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zip(entries, when = new Date()) {
  const enc = new TextEncoder();
  const time = (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1);
  const date = (Math.max(0, when.getFullYear() - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate();
  const parts = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBytes = enc.encode(name);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true);
    local.setUint16(8, 0, true);
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, 0, true);
    parts.push(new Uint8Array(local.buffer), nameBytes, data);
    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true);
    cd.setUint16(6, 20, true);
    cd.setUint16(8, 0x0800, true);
    cd.setUint16(10, 0, true);
    cd.setUint16(12, time, true);
    cd.setUint16(14, date, true);
    cd.setUint32(16, crc, true);
    cd.setUint32(20, data.length, true);
    cd.setUint32(24, data.length, true);
    cd.setUint16(28, nameBytes.length, true);
    cd.setUint32(42, offset, true);
    central.push(new Uint8Array(cd.buffer), nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const size = central.reduce((n, p) => n + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, size, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: "application/zip" });
}

/** Save the folder `folder` of `files` (everything under it) as "<name>.zip". */
async function download(files, folder) {
  if (!files || typeof document === "undefined") return;
  const base = folder === "" || folder.endsWith("/") ? folder : folder + "/";
  const name = lastComponent(base) || "sessions";
  const paths = await files.list(base);
  if (paths.length === 0) return;
  const entries = [];
  for (const p of paths) {
    const data = await files.read(p);
    if (data) entries.push({ name: name + "/" + p.slice(base.length), data });
  }
  const url = URL.createObjectURL(zip(entries));
  const a = document.createElement("a");
  a.href = url;
  a.download = name + ".zip";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export function ReplayPage() {
  useReactive();
  const [source, setSource] = useState(localSource);
  const [sessions, setSessions] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [sessionID, setSessionID] = useState(null);
  const [entryID, setEntryID] = useState(null);
  const [player] = useState(() => reactive(new ReplayPlayer()));
  const ids = useRef({ sessionID: null, entryID: null });
  ids.current = { sessionID, entryID };
  const loads = useRef(0);
  const picker = useRef(null);
  const entryScroll = useRef(null);
  const entryRows = useRef(new Map());
  const first = useRef(true);

  const session = sessions.find((s) => s.id === sessionID) ?? null;
  const entry = session?.entries.find((e) => e.id === entryID) ?? null;

  async function reload(src = source, keep = ids.current) {
    const ticket = ++loads.current;
    let list = [];
    try {
      if (src.files) list = await ReplaySession.all(src.files, src.root);
    } catch {
      list = [];
    }
    if (ticket !== loads.current) return;
    let sid = keep.sessionID;
    let s = list.find((x) => x.id === sid) ?? null;
    if (!s) {
      sid = list[0]?.id ?? null;
      s = list[0] ?? null;
    }
    let eid = keep.entryID;
    if (!s?.entries.some((e) => e.id === eid)) eid = s?.entries[0]?.id ?? null;
    if (first.current) {
      first.current = false;
      const n = hooks.entry;
      if (n !== null && s && n - 1 >= 0 && n - 1 < s.entries.length) eid = s.entries[n - 1].id;
    }
    setSessions(list);
    setSessionID(sid);
    setEntryID(eid);
    setLoaded(true);
  }

  function step(by) {
    const s = session;
    if (!s) return;
    const i = s.entries.findIndex((e) => e.id === entryID);
    if (i < 0) return;
    const next = i + by;
    if (next < 0 || next >= s.entries.length) return;
    player.stop();
    setEntryID(s.entries[next].id);
  }

  function open(src) {
    setSource(src);
    setSessionID(null);
    setEntryID(null);
    reload(src, { sessionID: null, entryID: null });
  }

  // Choose a folder of Habla sessions (exported from the phone), or one session's folder
  async function folderChosen(ev) {
    const list = [...(ev.target.files ?? [])];
    ev.target.value = "";
    if (list.length === 0) return;
    const files = memoryFiles();
    let top = "";
    for (const f of list) {
      const rel = f.webkitRelativePath || f.name;
      if (!top) top = rel.split("/")[0];
      files.write(rel, new Uint8Array(await f.arrayBuffer()));
    }
    open({ files, root: top + "/", local: false, label: top });
  }

  useEffect(() => {
    reload();
    return () => player.stop();
  }, []);

  // The entry list follows the selection
  useEffect(() => {
    if (entryID === null) return;
    scrollTo(entryScroll.current, entryRows.current.get(entryID), 150);
  }, [entryID]);

  // Arrows step through the answers; space plays the recording
  const keys = useRef(null);
  keys.current = (ev) => {
    if (ev.metaKey || ev.ctrlKey || ev.altKey || ev.shiftKey) return;
    const t = ev.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    if (ev.key === "ArrowLeft" || ev.key === "ArrowUp") {
      ev.preventDefault();
      step(-1);
    } else if (ev.key === "ArrowRight" || ev.key === "ArrowDown") {
      ev.preventDefault();
      step(1);
    } else if (ev.key === " " || ev.code === "Space") {
      const audio = session && entry ? recordingOf(session, entry) : null;
      if (audio) {
        ev.preventDefault();
        player.toggle(audio, session.files);
      }
    }
  };
  useEffect(() => {
    const on = (ev) => keys.current(ev);
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, []);

  const rootLabel = source.local ? "This device" : source.label;

  return html`<div class="replay-page">
    <div class="replay-top">
      <${MonoLabel} text="Session replay" />
      <${MonoLabel} text=${rootLabel} color=${Papel.mute} size=${9.5} />
      <div class="replay-spacer"></div>
      <div class="replay-links">
        <${TextLink} title="Open…" action=${() => picker.current?.click()} />
        ${!source.local ? html`<${TextLink} title="This device" action=${() => open(localSource())} />` : null}
        <${TextLink} title="Download" action=${() => download(source.files, session?.folder ?? source.root)} />
        <${TextLink} title="Reload" action=${() => reload()} />
        <${TextLink} title="Done" color=${Papel.verm} action=${() => {
          player.stop();
          engine.replayOpen = false;
        }} />
      </div>
      <input ref=${picker} type="file" webkitdirectory=${true} directory=${true} multiple=${true} class="replay-picker" onChange=${folderChosen} />
      <div class="replay-rule-bottom"><${Rule} /></div>
    </div>

    <div class="replay-columns">
      <div class="replay-sessions papel-scroll">
        <div class="replay-sessions-inner">
          ${loaded && sessions.length === 0
            ? html`<div class="replay-empty" style=${{ ...serif(15, { italic: true }), color: Papel.mute }}>
                No sessions recorded yet. Practise a little and they appear here.</div>`
            : null}
          ${sessions.map((s) => {
            const on = s.id === sessionID;
            const scene = str(at(s.header, "scene")) ?? "";
            const lesson = str(at(s.header, "lesson"));
            return html`<button key=${s.id} type="button" class=${"plain replay-session" + (on ? " on" : "")} onClick=${() => {
              player.stop();
              setSessionID(s.id);
              setEntryID(s.entries[0]?.id ?? null);
            }}>
              <div style=${{ ...serif(17), color: on ? Papel.ink : fade(Papel.ink, 0.7) }}>${dayTime(s.started)}</div>
              <div class="replay-session-tags">
                <${MonoLabel} text=${Cast.sceneName(scene, scene)} color=${Papel.mute} size=${9} />
                ${str(at(s.header, "kind")) === "test" ? html`<${MonoLabel} text="Test lesson" color=${Papel.teal} size=${9} />` : null}
                ${lesson !== undefined ? html`<${MonoLabel} text=${lesson} color=${Papel.mute} size=${9} />` : null}
              </div>
              <${MonoLabel} text=${`${s.entries.length} answers · ${str(at(s.header, "device")) ?? ""}`} color=${Papel.faint} size=${9} />
              <div class="replay-rule-bottom"><${Rule} color=${Papel.hairline} /></div>
            </button>`;
          })}
        </div>
      </div>
      <div class="replay-divider"></div>

      <div class="replay-entries papel-scroll" ref=${entryScroll}>
        ${(session?.entries ?? []).map((e) => {
          const on = e.id === entryID;
          return html`<button key=${e.id} type="button" class=${"plain replay-entry" + (on ? " on" : "")}
            ref=${(el) => (el ? entryRows.current.set(e.id, el) : entryRows.current.delete(e.id))}
            onClick=${() => {
              player.stop();
              setEntryID(e.id);
            }}>
            <span class="replay-entry-n" style=${{ ...mono(10), color: Papel.mute }}>${int(at(e.j, "n")) ?? 0}</span>
            <span class="replay-dot" style=${{ background: verdictColor(e.verdict) }}></span>
            <span class="replay-entry-text">
              <span class="replay-entry-title" style=${{ ...serif(15), color: on ? Papel.ink : fade(Papel.ink, 0.72) }}>${e.title}</span>
              <${MonoLabel} text=${str(at(e.j, "label")) ?? e.type} color=${Papel.mute} size=${8.5} />
            </span>
            <div class="replay-rule-bottom"><${Rule} color=${Papel.hairline} /></div>
          </button>`;
        })}
      </div>
      <div class="replay-divider replay-divider-second"></div>

      <div class="replay-detail">
        ${session && entry
          ? html`<${DetailPane} session=${session} entry=${entry} player=${player} step=${step} />`
          : html`<div class="replay-choose" style=${{ ...serif(17, { italic: true }), color: Papel.mute }}>Choose a session.</div>`}
      </div>
    </div>
  </div>`;
}

function DetailPane({ session, entry, player, step }) {
  const s = session;
  const e = entry;
  const index = Math.max(0, s.entries.findIndex((x) => x.id === e.id));
  const canBack = index > 0;
  const canOn = index < s.entries.length - 1;
  return html`<div class="replay-detail-inner">
    <div class="replay-nav">
      <button type="button" class="plain" disabled=${!canBack} onClick=${() => step(-1)}>
        <${MonoLabel} text="← Previous" color=${canBack ? Papel.ink : Papel.faint} />
      </button>
      <button type="button" class="plain" disabled=${!canOn} onClick=${() => step(1)}>
        <${MonoLabel} text="Next →" color=${canOn ? Papel.ink : Papel.faint} />
      </button>
      <div class="replay-spacer"></div>
      <${MonoLabel} text=${`${index + 1} of ${s.entries.length}`} color=${Papel.mute} size=${9.5} class="replay-keep" />
      <div class="replay-rule-bottom"><${Rule} color=${Papel.hairline} /></div>
    </div>
    <${DetailScroll} key=${e.id} session=${s} entry=${e} player=${player} />
  </div>`;
}

function DetailScroll({ session, entry, player }) {
  const box = useRef(null);
  useLayoutEffect(() => {
    if (!hooks.section) return;
    const t = setTimeout(() => {
      const el = box.current?.querySelector(`[data-section="${hooks.section}"]`);
      if (el && box.current) box.current.scrollTop = el.getBoundingClientRect().top - box.current.getBoundingClientRect().top + box.current.scrollTop;
    }, 300);
    return () => clearTimeout(t);
  }, []);
  return html`<div class="replay-detail-scroll papel-scroll" ref=${box}>
    <div class="replay-detail-body"><${ReplayDetail} session=${session} entry=${entry} player=${player} /></div>
  </div>`;
}

/** The recording of an answer, as a path in its session's files, when it is there. */
function recordingOf(session, entry) {
  const rel = str(at(entry.j, "answer", "audio"));
  if (rel === undefined) return null;
  const path = session.folder + rel;
  return session.paths.has(path) ? path : null;
}

// MARK: - one entry

function ReplayDetail({ session, entry, player }) {
  const j = entry.j;
  const shown = at(j, "shown");
  const answer = at(j, "answer");
  const grade = at(j, "grade");
  const replay = at(grade, "replay");
  const judge = at(replay, "judge");
  const debug = entry.debug;
  const feed = at(entry.feed, "debug");
  const p = { session, entry, player, j, shown, answer, grade, replay, judge, debug, feed };

  return html`<div class="replay-detail-stack">
    ${heading(p)}
    ${shownSection(p)}
    ${ex(answer) ? answerSection(p) : null}
    ${ex(grade) || entry.kind === "intro" || entry.kind === "roleplay_turn" ? verdictSection(p) : null}
    ${whySection(p)}
    ${ex(grade) ? judgeSection(p) : null}
    ${ex(grade) || ex(at(j, "penalty")) ? effectSection(p) : null}
    <${Section} title="Raw record">
      <${Fold} title="Everything stored for this answer"><${CodeBlock} text=${pretty(j)} /><//>
      ${ex(entry.feed) ? html`<${Fold} title="The batch it was served in"><${CodeBlock} text=${pretty(entry.feed)} /><//>` : null}
    <//>
  </div>`;
}

// What it was

function heading({ entry, j, debug }) {
  const reason = str(at(entry.activity, "reason")) ?? str(at(debug, "target", "reason"));
  const tries = int(at(j, "tries")) ?? 0;
  return html`<div class="replay-heading">
    <div class="replay-heading-tags">
      <${MonoLabel} text=${`No. ${int(at(j, "n")) ?? 0}`} color=${Papel.verm} />
      <${MonoLabel} text=${str(at(j, "label")) ?? entry.type} color=${Papel.mute} />
      <${MonoLabel} text=${entry.type} color=${Papel.mute} />
      ${reason !== undefined ? html`<${MonoLabel} text=${reason} color=${Papel.teal} />` : null}
      ${str(at(entry.activity, "aid")) === "repair" ? html`<${MonoLabel} text="Straight back after a miss" color=${Papel.verm} />` : null}
      ${tries > 0 ? html`<${MonoLabel} text=${`Came back · try ${tries + 1}`} color=${Papel.verm} />` : null}
      <div class="replay-spacer"></div>
      <${MonoLabel} text=${clockTime(new Date((num(at(j, "ts")) ?? 0) * 1000))} color=${Papel.mute} size=${9.5} class="replay-keep" />
    </div>
    <div class="replay-title replay-select" style=${{ ...serif(30, { display: true }), letterSpacing: "-0.5px" }}>${entry.title}</div>
    ${verdictWord(entry.verdict) !== "" && entry.verdict !== ""
      ? html`<${MonoLabel} text=${verdictWord(entry.verdict)} color=${verdictColor(entry.verdict)} size=${12} />`
      : null}
    <div class="replay-rule-bottom"><${Rule} color=${Papel.hairline} /></div>
  </div>`;
}

function shownSection({ entry, shown }) {
  const act = entry.activity;
  return html`<${Section} title="What was shown">
    <${Facts} rows=${[
      ["Phrase", show(at(shown, "phrase"))], ["Meaning", show(at(shown, "english"))], ["Note", show(at(shown, "note"))],
      ["Instruction", show(at(shown, "instruction"))], ["Prompt", show(at(shown, "prompt"))],
      ["Character said", show(at(shown, "cue_es"))], ["Which means", show(at(shown, "cue_en"))],
      ["Expected answer", show(at(shown, "expected"))], ["Hint offered", show(at(shown, "hint"))],
      ["Listening", show(at(shown, "conditions"))], ["Speech rate", ex(at(shown, "cue_es")) ? show(at(shown, "listening_rate")) : ""],
      ["Graded as", show(at(shown, "task"))], ["Item", show(at(entry.item, "id"))], ["Variant", show(at(entry.item, "active_variant_id"))],
      ["Lesson", show(at(act, "lesson_id"))],
      ["Load / budget", ex(at(act, "load")) ? `${show(at(act, "load"))} / ${show(at(act, "budget"))}` : ""],
      ["Listening load / budget", ex(at(act, "load_c")) ? `${show(at(act, "load_c"))} / ${show(at(act, "budget_c"))}` : ""],
    ]} />
    ${ex(at(entry.item, "state_card"))
      ? html`<${Fold} title="The plan card"><${CodeBlock} text=${pretty(at(entry.item, "state_card"))} /><//>`
      : null}
    <${Fold} title="The entry as the planner served it"><${CodeBlock} text=${pretty(entry.activity)} /><//>
  <//>`;
}

// What the learner said

function answerSection({ session, entry, player, shown, answer }) {
  const asr = at(answer, "asr");
  const audio = recordingOf(session, entry);
  const hinted = show(at(answer, "hinted"));
  const audioS = num(at(asr, "audio_s"));
  return html`<${Section} title="The answer" id="answer">
    <div class="replay-play-row">
      ${audio
        ? html`
          <button type="button" class="plain replay-play" onClick=${() => player.toggle(audio, session.files)}>
            <${MonoLabel} text=${player.playing === audio ? "■ Stop" : "▶ Play recording"} color=${Papel.verm} size=${11.5} />
          </button>
          ${audioS !== undefined ? html`<${MonoLabel} text=${`${fixed(audioS, 1)} s`} color=${Papel.mute} size=${9.5} />` : null}`
        : html`<${MonoLabel}
            text=${str(at(answer, "clip_id")) === undefined ? "No recording (answered without the microphone)" : "Recording not found"}
            color=${Papel.mute} size=${9.5} />`}
    </div>
    <div class="replay-heard">
      <${MonoLabel} text="Heard" color=${Papel.mute} size=${9} />
      <div class="replay-select" style=${serif(20)}>${show(at(answer, "transcript"))}</div>
      <${MonoLabel} text="Expected" color=${Papel.mute} size=${9} />
      <div class="replay-select" style=${{ ...serif(20), color: fade(Papel.ink, 0.6) }}>${show(at(shown, "expected"))}</div>
    </div>
    <${Facts} rows=${[
      ["Skipped", (bool(at(answer, "skipped")) ?? false) ? "yes" : ""], ["Recognition failed", (bool(at(answer, "error")) ?? false) ? "yes" : ""],
      ["Started speaking after", ex(at(answer, "onset_ms")) ? `${show(at(answer, "onset_ms"))} ms` : ""],
      ["Hints used", { 0: "none", 1: "a nudge (counts half)", 2: "the answer (does not count)" }[hinted] ?? hinted],
      ["Asked to hear it again", show(at(answer, "used_replay"))],
      ["Unsteered transcript", show(at(asr, "free_text"))], ["Steered to an expected answer", show(at(asr, "steered"))],
      ["Matched", show(at(asr, "matched_kind"))], ["Gap", show(at(asr, "gap"))], ["Margin", show(at(asr, "margin"))],
      ["Closest expected", show(at(asr, "best_expected"))], ["Its gap", show(at(asr, "best_expected_gap"))],
      ["Decoy blocked", show(at(asr, "decoy_blocked"))], ["Language penalty", show(at(asr, "lang_penalty"))],
      ["Foreign words", show(at(asr, "foreign_words"))], ["Recogniser", show(ex(at(asr, "model")) ? at(asr, "model") : at(asr, "engine"))],
      ["Recognition took", ex(at(asr, "ms")) ? `${show(at(asr, "ms"))} ms` : ""], ["Clip", show(at(answer, "clip_id"))],
    ]} />
    ${ex(asr) ? html`<${Fold} title="Everything the recogniser returned"><${CodeBlock} text=${pretty(asr)} /><//>` : null}
  <//>`;
}

// How it was graded

function verdictSection({ entry, j, answer, grade, replay }) {
  if (entry.kind === "intro") {
    return html`<${Section} title="Verdict">
      <${Facts} rows=${[
        ["Said the phrase", ex(answer) ? show(at(j, "passed")) : "not asked (a phrase to recognise only)"],
        ["Marked as introduced", show(at(j, "marked_introduced"))],
      ]} />
    <//>`;
  }
  if (entry.kind === "roleplay_turn") {
    const step = at(j, "step");
    return html`<${Section} title="Verdict">
      <${Facts} rows=${[
        ["Status", show(at(step, "status"))], ["Picked", show(at(step, "debug", "picked"))], ["Finished", show(at(step, "finished"))],
        ["Phrases credited", show(at(step, "learner_chunks"))], ["Queued for practice", show(at(step, "micro_drills_added"))],
        ["Character answered", show(at(step, "npc", "text_es"))],
      ]} />
      <${Fold} title="The step as it came back"><${CodeBlock} text=${pretty(step)} /><//>
    <//>`;
  }
  const g = (k) => at(grade, k);
  const as = at(grade, "addressed_stimulus");
  const meaning = dict(g("meaning"));
  const codes = Object.keys(meaning).sort();
  const cellMono = mono(11, "regular");
  return html`<${Section} title="Verdict">
    <${Facts} rows=${[
      ["Verdict", `${verdictWord(str(g("verdict")) ?? "")} (${show(g("verdict"))})`], ["Reason", show(g("reason"))],
      ["Partial", show(g("partial"))], ["Word for word", show(g("exact"))],
      ["Same meaning", show(g("same_meaning"))], ["Right language", show(g("right_lang"))], ["Grammar", show(g("grammar"))],
      ["Target", show(g("target"))], ["Phrases matched", show(g("expected_chunks"))],
      ["Other phrases matched", show(g("alternate_chunks"))], ["Meanings failed", show(g("failed"))],
      ["Understood the line", ex(g("coupled")) ? show(g("comp_verdict")) : ""],
      ["Said it right", ex(g("coupled")) ? show(g("prod_verdict")) : ""],
      ["Addressed the line", ex(as) ? `${show(at(as, "pass"))} · chose ${show(at(as, "choice"))} · expected ${show(at(as, "expected"))}` : ""],
      ["Judge took", (num(g("ms")) ?? 0) > 0 ? `${show(g("ms"))} ms` : ""], ["From the judge's cache", show(g("cached"))],
      ["Graded on the device", show(g("local"))], ["Counted for the schedule", show(at(replay, "committed"))],
    ]} />
    ${codes.length > 0
      ? html`<div class="replay-table-wrap"><div class="replay-table replay-select replay-meaning">
          <${MonoLabel} text="Meaning" color=${Papel.mute} size=${8.5} />
          <${MonoLabel} text="p" color=${Papel.mute} size=${8.5} />
          <${MonoLabel} text="Pass" color=${Papel.mute} size=${8.5} />
          <${MonoLabel} text="What it checks" color=${Papel.mute} size=${8.5} />
          ${codes.map((code) => html`
            <div key=${code + "c"} style=${cellMono}>${code}</div>
            <div key=${code + "p"} style=${cellMono}>${show(at(meaning[code], "p"))}</div>
            <div key=${code + "s"} style=${cellMono}>${show(at(meaning[code], "pass"))}</div>
            <div key=${code + "d"} class="replay-wrap" style=${serif(14)}>${show(at(meaning[code], "description"))}</div>`)}
        </div></div>`
      : null}
  <//>`;
}

// Why the planner chose it

function whySection({ session, entry, debug, feed }) {
  const d = (k) => at(debug, k);
  const t = d("target");
  const how = str(d("how"));
  const st = at(feed, "settings");
  const f = (k) => at(feed, k);
  const recent = num(f("recent_accuracy"));
  const passWord = { 0: "0 · the normal one", 1: "1 · relaxed (listening past its share, reviews past their limit)", 2: "2 · last resort (a phrase alone)" };
  return html`<${Section} title="Why this was chosen" id="why">
    ${ex(debug)
      ? html`
        ${how !== undefined
          ? html`<div class="replay-wrap" style=${{ ...serif(16, { italic: true }), color: fade(Papel.ink, 0.8) }}>${how}</div>`
          : null}
        <${Facts} rows=${[
          ["Step", show(d("step"))],
          ["Chosen for", ex(t) ? `${show(at(t, "chunk"))} · ${str(at(t, "trace")) === "p" ? "saying" : "hearing"}` : ""],
          ["Target's reason", show(at(t, "reason"))],
          ["Target's place in line", ex(at(t, "position")) ? `${(int(at(t, "position")) ?? 0) + 1} of ${show(at(t, "of"))}` : ""],
          ["Owed a drill on its own", ex(at(t, "solo")) ? show(at(t, "solo")) : ""],
          ["Pass", ex(d("pass")) ? passWord[show(d("pass"))] ?? show(d("pass")) : ""],
          ["Picked", show(d("picked"))],
          ["TAP item's value", show(d("tap_value"))], ["Plain line's value", show(d("recipe_value"))],
          ["TAP candidate", ex(d("tap_candidate")) ? `${show(at(d("tap_candidate"), "item"))} · ${show(at(d("tap_candidate"), "type"))} · load ${show(at(d("tap_candidate"), "load"))}` : ""],
          ["Plain-line candidate", ex(d("recipe_candidate")) ? `${show(at(d("recipe_candidate"), "text"))} · ${show(at(d("recipe_candidate"), "type"))} · load ${show(at(d("recipe_candidate"), "load"))}` : ""],
          ["Also covers", show(d("also_covers_pending"))],
          ["Fill score", show(d("score"))],
          ["Score made of", ex(d("score_parts")) ? Object.keys(dict(d("score_parts"))).sort().map((k) => `${k} ${show(d("score_parts")[k])}`).join(" · ") : ""],
          ["Candidates weighed", show(d("candidates"))],
          ["Runner-up", ex(d("runner_up")) ? `${show(at(d("runner_up"), "item"))} · ${show(at(d("runner_up"), "type"))} · score ${show(at(d("runner_up"), "score"))}` : ""],
          ["Exchange value", str(d("step")) === "exchange" ? `${show(d("value"))} (needs ${show(d("needs_at_least"))})` : ""],
          ["Other ready exchanges", ex(d("ready_exchanges")) ? arr(d("ready_exchanges")).map((x) => `${show(at(x, "id"))} ${show(at(x, "value"))}`).join(" · ") : ""],
          ["Line", show(d("line"))], ["Source", show(d("source"))],
          ["Task and its factor", ex(d("task")) ? `${show(d("task"))} × ${show(d("task_factor"))}` : ""],
          ["Load / budget", ex(d("load")) ? `${show(d("load"))} / ${show(d("budget"))} = ${show(d("load_over_budget"))}` : ""],
          ["Listening load / budget", ex(d("load_c")) ? `${show(d("load_c"))} / ${show(d("budget_c"))}` : ""],
          ["Allowance over the budget", ex(d("allowance")) ? `× ${show(d("allowance"))}` : ""],
          ["Rung of the line", show(d("rung_of_line"))], ["Outside the lesson", show(d("outside_lesson"))],
          ["Done a moment ago", show(d("just_done"))],
          ["First drills needed", show(d("solo_drills_needed"))], ["Place in the intro queue", ex(d("queue_position")) ? `${(int(d("queue_position")) ?? 0) + 1}` : ""],
          ["Introduced with", show(d("partner"))],
          ["Lesson phrases known / settled", ex(d("lesson_phrases")) ? `${show(d("known"))} / ${show(d("settled"))} of ${show(d("lesson_phrases"))}` : ""],
          ["Not yet settled", show(d("not_settled"))],
        ]} />
        ${arr(d("chunks")).length > 0
          ? html`<${Caption} text="Each phrase, as the planner saw it" /><${ChunkTable} chunks=${arr(d("chunks"))} />`
          : null}
        ${arr(d("heard_chunks")).length > 0
          ? html`<${Caption} text="What the character says" /><${ChunkTable} chunks=${arr(d("heard_chunks"))} />`
          : null}`
      : html`<div class="replay-wrap" style=${{ ...serif(15, { italic: true }), color: Papel.mute }}>${noDebugNote(session, entry)}</div>`}
    ${ex(feed)
      ? html`
        <${Caption} text="The batch" top=${6} />
        <${Facts} rows=${[
          ["Lesson", f("unit_done") === true ? "unit done · review" : show(f("lesson"))],
          ["Batch", `${show(f("batch"))} (mod 3 = ${show(f("batch_mod_3"))})`],
          ["Speaking budget", show(f("budget_p"))], ["Listening budget", show(f("budget_c"))],
          ["Allowance for combined entries", `× ${show(f("combo_allowance"))}`],
          ["First drills for a new phrase", `${show(f("solo_need"))} (recent accuracy ${recent !== undefined ? `${Math.trunc(roundHalfAway(recent * 100))}%` : "not enough answers yet"} over the last ${show(f("accuracy_window"))}; two below ${Math.trunc((num(f("two_solo_drills_below")) ?? 0.9) * 100)}%)`],
          ["Settings", `pace ${show(at(st, "pace"))} · challenge ${show(at(st, "challenge"))} · first practice ${show(at(st, "solo_practice"))} · new phrases first ${str(at(st, "explainer_new")) === "after" ? "off" : "on"} · listening ${show(at(st, "listening"))}`],
          ["Active places", `${show(f("active_weight"))} of ${show(f("cap"))} used · room for new ${show(f("room_for_new"))}`],
          ["New phrases left today", `${show(f("new_left_today"))} (${show(f("introduced_today"))} introduced today)`],
          ["New in this batch", show(f("new_this_batch"))],
          ["Drill places", `${show(at(feed, "drill_places", "asked"))} asked · ${show(at(feed, "drill_places", "after_new_phrase_drills"))} after new-phrase drills · ${show(at(feed, "drill_places", "after_exchanges"))} after exchanges · ${show(at(feed, "drill_places", "filled"))} filled`],
          ["Listening share", `${show(f("listen_count"))} of ${show(f("listen_quota"))} · ${show(f("listening_unsettled"))} phrases to follow unsettled`],
          ["Done a moment ago", show(f("just_done"))],
          ["Met in a conversation", show(f("met_in_conversation"))], ["Conversation repairs waiting", show(f("conversation_repairs"))],
        ]} />
        ${arr(f("intro_decisions")).length > 0
          ? html`<${Fold} title=${`New phrases waiting, and what happened to each (${show(f("intro_queue_length"))} in the queue)`}>
              <${Facts} rows=${arr(f("intro_decisions")).map((x) => [`${show(at(x, "text"))}`, show(at(x, "outcome"))])} />
            <//>`
          : null}
        ${arr(f("targets")).length > 0
          ? html`<${Fold} title=${`Every target of the batch, most pressing first (${show(f("targets_total"))})`}>
              <${Facts} rows=${arr(f("targets")).map((x) => [
                `${show(at(x, "text"))} · ${say(str(at(x, "trace")))} · ${show(at(x, "reason"))}`,
                show(at(x, "outcome")),
              ])} />
            <//>`
          : null}`
      : null}
  <//>`;
}

function noDebugNote(session, entry) {
  if (str(at(entry.activity, "aid")) === "repair") {
    return "Not planned by the feed: the phrase missed in the answer before came straight back on its own (see that answer’s effect on the schedule).";
  }
  if (str(at(session.header, "kind")) === "test") {
    return "A test lesson: the entry was lifted straight from the content, with none of the feed’s planning.";
  }
  if (entry.kind === "roleplay_turn") return "A turn of an open conversation: the character’s lines are chosen in the cloud, not by the feed’s planner.";
  return "The planner’s reasons were not recorded for this entry.";
}

// The judge

function judgeSection({ judge }) {
  const cloud = at(judge, "cloud");
  const path = str(at(judge, "path")) ?? "";
  const cloudPath = str(at(cloud, "path")) ?? "";
  const summary = (() => {
    switch (path) {
      case "exact_on_device": return "Not sent to the judge. The transcript matched an authored answer word for word, so it was graded on this device.";
      case "no_speech": return "Not sent to the judge. Nothing was heard.";
      case "on_device_fallback": return "Not judged by the model. " + (str(at(judge, "note")) ?? "");
      case "cloud":
        switch (cloudPath) {
          case "judge": return `Sent to the judge (${show(at(cloud, "model"))}). Below: exactly what was sent, and its reply.`;
          case "cache":
            return "Sent to the cloud, which answered from its cache: an identical answer to this item had been judged before." +
              (ex(at(cloud, "request")) ? " Below: the earlier call that produced the cached verdict." : " The earlier call’s prompt was not kept.");
          case "exact": return "Sent to the cloud, which matched an authored answer word for word: the judge was not asked.";
          case "no_speech": return "Sent to the cloud, which heard nothing to grade.";
          default: return str(at(judge, "note")) ?? "Sent to the cloud for grading.";
        }
      default: return "No record of how this was judged.";
    }
  })();
  const thresholds = at(cloud, "thresholds");
  return html`<${Section} title="The judge" id="judge">
    <div class="replay-wrap replay-select" style=${serif(16)}>${summary}</div>
    <${Facts} rows=${[
      ["Judge asked", show(at(judge, "called"))], ["Path", cloudPath === "" ? path : `${path} → ${cloudPath}`],
      ["Model", show(at(cloud, "model"))], ["Endpoint", show(at(cloud, "endpoint"))],
      ["Took", ex(at(cloud, "seconds")) ? `${show(at(cloud, "seconds"))} s · attempt ${show(at(cloud, "attempts"))}` : ""],
      ["Thresholds", ex(thresholds) ? Object.keys(dict(thresholds)).sort().map((k) => `${k} ${show(thresholds[k])}`).join(" · ") : ""],
    ]} />
    ${ex(at(cloud, "request"))
      ? html`<${MonoLabel} text="Prompt sent to the model (the request body, exactly)" color=${Papel.mute} size=${9} />
          <${CodeBlock} text=${pretty(at(cloud, "request"))} />`
      : null}
    ${ex(at(cloud, "raw_reply"))
      ? html`<${MonoLabel} text="The model’s raw reply" color=${Papel.mute} size=${9} />
          <${CodeBlock} text=${show(at(cloud, "raw_reply"))} />`
      : null}
    ${ex(at(judge, "request_to_cloud"))
      ? html`<${Fold} title="What the app sent to its cloud grader"><${CodeBlock} text=${pretty(at(judge, "request_to_cloud"))} /><//>`
      : null}
  <//>`;
}

// What it did

function effectSection({ j, grade, replay }) {
  const penalty = at(j, "penalty");
  const updates = arr(at(grade, "fsrs_updates"));
  const before = at(replay, "budget_before");
  const after = at(ex(at(penalty, "replay", "budget_after")) ? at(penalty, "replay") : replay, "budget_after");
  const move = (k) => {
    if (!ex(at(before, k))) return "";
    const a = show(at(before, k));
    const b = show(at(after, k));
    return a === b ? `${a} (unchanged)` : `${a} → ${b}`;
  };
  const cellMono = mono(11, "regular");
  const repair = at(penalty, "repair");
  return html`<${Section} title="Effect on the schedule" id="effect">
    <${Facts} rows=${[
      ["Speaking budget", move("p")], ["Listening budget", move("c")],
      ["Entry's load at the time", ex(at(grade, "pacing")) ? `${show(at(grade, "pacing", "load"))} (speaking)` : ""],
      ["Listening load at the time", ex(at(grade, "pacing_c")) ? show(at(grade, "pacing_c", "load")) : ""],
      ["Counted", ex(grade) ? ((bool(at(replay, "committed")) ?? true) ? "yes" : "no: the answer was shown first") : ""],
    ]} />
    ${updates.length > 0
      ? html`<${Caption} text="Memory updates (FSRS)" />
          <div class="replay-table-wrap"><div class="replay-table replay-select replay-fsrs">
            ${["Card", "Skill", "State", "Stability (days)", "Strength"].map((h) => html`<${MonoLabel} key=${h} text=${h} color=${Papel.mute} size=${8.5} />`)}
            ${updates.map((u, i) => html`
              <div key=${i + "n"} style=${cellMono}>${show(at(u, "node_id"))}</div>
              <div key=${i + "t"} style=${cellMono}>${say(str(at(u, "trace")))}</div>
              <div key=${i + "s"} style=${cellMono}>${show(at(u, "state"))}</div>
              <div key=${i + "d"} style=${cellMono}>${fixed(num(at(u, "stability")) ?? 0, 2)}</div>
              <div key=${i + "m"} style=${cellMono}>${show(at(u, "mastery"))}</div>`)}
          </div></div>`
      : ex(grade)
        ? html`<div style=${{ ...serif(15, { italic: true }), color: Papel.mute }}>No memory cards were updated by the grade itself.</div>`
        : null}
    ${arr(at(replay, "chunks_before")).length > 0
      ? html`<${Caption} text="Each phrase, before → after the grade" />
          <${ChunkTable} chunks=${arr(at(replay, "chunks_before"))} after=${arr(at(replay, "chunks_after"))} />`
      : null}
    ${ex(penalty)
      ? html`
        <${Caption} text="The miss that followed" color=${Papel.verm} top=${8} />
        <${Facts} rows=${[
          ["Cards marked again", show(at(penalty, "updated"))], ["Skill penalised", show(at(j, "penalty_request", "trace"))],
          ["Meanings penalised", show(at(j, "penalty_request", "codes"))],
          ["Came straight back as", ex(at(repair, "type"))
            ? `${show(at(repair, "type"))} · ${show(ex(at(repair, "item", "target_es")) ? at(repair, "item", "target_es") : at(repair, "item", "text_es"))}`
            : "nothing (no repair drill)"],
        ]} />
        ${arr(at(penalty, "replay", "chunks_before")).length > 0
          ? html`<${ChunkTable} chunks=${arr(at(penalty, "replay", "chunks_before"))} after=${arr(at(penalty, "replay", "chunks_after"))} />`
          : null}
        <${Fold} title="The penalty as sent and answered">
          <${CodeBlock} text=${pretty(at(j, "penalty_request"))} />
          <${CodeBlock} text=${pretty(penalty)} />
        <//>`
      : str(at(grade, "verdict")) === "red" && ex(grade)
        ? html`<div style=${{ ...serif(15, { italic: true }), color: Papel.mute }}>${
            ["no_speech", "error"].includes(str(at(grade, "reason")) ?? "")
              ? "Nothing was heard, so nothing was marked down."
              : "No penalty was sent (the answer had been shown, or this kind of question does not penalise)."
          }</div>`
        : null}
  <//>`;
}

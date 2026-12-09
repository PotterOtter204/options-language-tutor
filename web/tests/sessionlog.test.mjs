// node --test web/tests/sessionlog.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { memoryFiles } from "../js/local/Files.js";
import { SessionLog, sortedJSON } from "../js/local/SessionLog.js";
import { encodeWav } from "../js/wav.js";

const lines = async (files, folder) =>
  ((await files.readText(folder + SessionLog.fileName)) ?? "").split("\n").filter(Boolean).map((l) => JSON.parse(l));

function clock(start = 1765280000.1234) {
  let t = start;
  const c = () => t;
  c.set = (v) => { t = v; };
  c.add = (d) => { t += d; };
  return c;
}

test("statics", () => {
  assert.equal(SessionLog.keep, 30);
  assert.equal(SessionLog.fileName, "session.jsonl");
});

test("a session with no answers leaves nothing behind", async () => {
  const files = memoryFiles();
  const log = new SessionLog(files, "sessions/", clock());
  log.begin({ scene: "cafe", kind: "feed", device: "mac" });
  log.append("feed", { query: { scene: "cafe" } }, false);
  await log.flush();
  assert.deepEqual(await files.list(""), []);
  assert.deepEqual(await SessionLog.folders(files), []);
});

test("begin and append write the header, the waiting lines and the answer", async () => {
  const files = memoryFiles();
  const c = clock();
  const log = new SessionLog(files, "sessions/", c);
  const ret = log.begin({ scene: "cafe", lesson: "l1", kind: "feed", device: "mac", asr_engine: "cohere" });
  assert.equal(ret, undefined);
  c.add(1.5);
  log.append("feed", { query: { scene: "cafe", n: "6" }, debug: { batch: 0 }, activities: [{ aid: "a1", type: "intro", reason: "new", item: "c1" }] }, false);
  c.add(2);
  log.append("answer", { kind: "drill", n: 1, label: "Translate", shown: { expected: "Un café, por favor" }, answer: { transcript: "un café por favor" } });
  await log.flush();
  const [folder] = await SessionLog.folders(files);
  assert.match(folder, /^sessions\/\d{4}-\d\d-\d\d_\d{6}_[0-9a-f]{6}\/$/);
  const text = await files.readText(folder + "session.jsonl");
  const raw = text.split("\n");
  assert.equal(raw.length, 4);
  assert.equal(raw[3], "");
  // compact, sorted keys, no spaces
  assert.equal(
    raw[0],
    `{"asr_engine":"cohere","device":"mac","event":"session","id":"${folder.slice(9, -1)}","kind":"feed","lesson":"l1","scene":"cafe","ts":1765280000.123,"v":1}`,
  );
  const [h, f, a] = raw.slice(0, 3).map((l) => JSON.parse(l));
  assert.equal(h.event, "session");
  assert.equal(f.event, "feed");
  assert.equal(f.seq, 1);
  assert.equal(f.ts, 1765280001.623);
  assert.equal(a.event, "answer");
  assert.equal(a.seq, 2);
  assert.equal(a.ts, 1765280003.623);
  assert.equal(a.answer.audio, undefined);
  assert.equal(raw[1], `{"activities":[{"aid":"a1","item":"c1","reason":"new","type":"intro"}],"debug":{"batch":0},"event":"feed","query":{"n":"6","scene":"cafe"},"seq":1,"ts":1765280001.623}`);

  // a later non-committing line is written at once once the session has started
  log.append("feed", { debug: {} }, false);
  await log.flush();
  assert.equal((await lines(files, folder)).length, 4);
});

test("the folder name is the local start time", async () => {
  const files = memoryFiles();
  const t = new Date(2026, 11, 9, 7, 5, 3).getTime() / 1000 + 0.9;
  const log = new SessionLog(files, undefined, () => t);
  log.begin({});
  log.append("answer", {});
  await log.flush();
  const [folder] = await SessionLog.folders(files);
  assert.match(folder, /^sessions\/2026-12-09_070503_[0-9a-f]{6}\/$/);
});

test("append without begin opens a session with an empty header", async () => {
  const files = memoryFiles();
  const log = new SessionLog(files, "sessions/", clock());
  log.append("answer", { kind: "intro" });
  await log.flush();
  const [folder] = await SessionLog.folders(files);
  const [h, a] = await lines(files, folder);
  assert.deepEqual(Object.keys(h).sort(), ["event", "id", "ts", "v"]);
  assert.equal(a.kind, "intro");
});

test("only 40 lines wait for the first answer", async () => {
  const files = memoryFiles();
  const log = new SessionLog(files, "sessions/", clock());
  log.begin({});
  for (let i = 0; i < 45; i++) log.append("feed", { i }, false);
  log.append("answer", {});
  await log.flush();
  const [folder] = await SessionLog.folders(files);
  const all = await lines(files, folder);
  assert.equal(all.length, 1 + 40 + 1);
  assert.equal(all.at(-1).seq, 46);
});

test("the caller's fields are not changed", async () => {
  const files = memoryFiles();
  const clip = "clips/2026-12-09/101010_abcdef123456.wav";
  await files.write(clip, encodeWav(new Float32Array(160)));
  const log = new SessionLog(files, "sessions/", clock());
  const fields = { answer: { clip_id: "abcdef123456" } };
  log.append("answer", fields, true, clip);
  await log.flush();
  assert.deepEqual(fields, { answer: { clip_id: "abcdef123456" } });
});

test("a clip is copied into the session and named in the line", async () => {
  const files = memoryFiles();
  const wav = encodeWav(new Float32Array([0, 0.5, -0.5, 0.25]));
  const clip = "clips/2026-12-09/101010_abcdef123456.wav";
  await files.write(clip, wav);
  const log = new SessionLog(files, "sessions/", clock());
  log.begin({ scene: "cafe" });
  log.append("answer", { answer: { transcript: "hola", clip_id: "abcdef123456" } }, true, clip);
  // no answer object: one is made for the audio
  log.append("answer", { kind: "intro" }, true, clip);
  // a clip that is gone: nothing copied, nothing named
  log.append("answer", { answer: { clip_id: "gone" } }, true, "clips/2026-12-09/000000_gone.wav");
  await log.flush();
  const [folder] = await SessionLog.folders(files);
  const dest = folder + "audio/101010_abcdef123456.wav";
  assert.deepEqual(await files.read(dest), wav);
  const [, a, b, c] = await lines(files, folder);
  assert.equal(a.answer.audio, "audio/101010_abcdef123456.wav");
  assert.equal(a.answer.transcript, "hola");
  assert.deepEqual(b.answer, { audio: "audio/101010_abcdef123456.wav" });
  assert.deepEqual(c.answer, { clip_id: "gone" });
  assert.deepEqual((await files.list(folder)).sort(), [dest, folder + "session.jsonl"]);
  // the clip store's own file stays
  assert.ok(await files.exists(clip));
});

test("pruning keeps the newest 30 sessions, with their audio", async () => {
  const files = memoryFiles();
  const c = clock(new Date(2026, 0, 1, 9, 0, 0).getTime() / 1000);
  const log = new SessionLog(files, "sessions/", c);
  await files.write("clips/x.wav", encodeWav(new Float32Array(16)));
  const made = [];
  for (let i = 0; i < 33; i++) {
    log.begin({ i });
    log.append("answer", { i }, true, "clips/x.wav");
    await log.flush();
    made.push(log.open.folder);
    c.add(61);
  }
  const kept = await SessionLog.folders(files);
  assert.equal(kept.length, 30);
  assert.deepEqual(kept, made.slice(3));
  for (const old of made.slice(0, 3)) assert.deepEqual(await files.list(old), []);
  assert.ok(await files.exists(made[3] + "audio/x.wav"));
  // something else in the files is not touched
  assert.ok(await files.exists("clips/x.wav"));
});

test("folders: oldest first, only folders holding a log, root with or without slash", async () => {
  const files = memoryFiles();
  await files.write("sessions/2026-01-02_100000_bbbbbb/session.jsonl", "{}\n");
  await files.write("sessions/2026-01-01_100000_aaaaaa/session.jsonl", "{}\n");
  await files.write("sessions/2026-01-03_100000_cccccc/audio/x.wav", "x");
  await files.write("sessions/2026-01-01_090000_zzzzzz/session.jsonl", "{}\n");
  await files.write("sessions/nested/deeper/session.jsonl", "{}\n");
  await files.write("other/2026-01-04_100000_dddddd/session.jsonl", "{}\n");
  const want = [
    "sessions/2026-01-01_090000_zzzzzz/",
    "sessions/2026-01-01_100000_aaaaaa/",
    "sessions/2026-01-02_100000_bbbbbb/",
  ];
  assert.deepEqual(await SessionLog.folders(files), want);
  assert.deepEqual(await SessionLog.folders(files, "sessions"), want);
  assert.deepEqual(await SessionLog.folders(files, "other/"), ["other/2026-01-04_100000_dddddd/"]);
  assert.deepEqual(await SessionLog.folders(files, "nothing/"), []);
});

test("clean: what JSON cannot carry becomes text", () => {
  assert.equal(SessionLog.clean(NaN), "nan");
  assert.equal(SessionLog.clean(Infinity), "inf");
  assert.equal(SessionLog.clean(-Infinity), "-inf");
  assert.equal(SessionLog.clean(1.5), 1.5);
  assert.equal(SessionLog.clean(true), true);
  assert.equal(SessionLog.clean(null), null);
  assert.equal(SessionLog.clean(undefined), null);
  assert.equal(SessionLog.clean("x"), "x");
  assert.equal(SessionLog.clean(new Date(Date.UTC(2026, 11, 9, 10, 0, 0))), "2026-12-09 10:00:00 +0000");
  assert.equal(SessionLog.clean(10n), "10");
  assert.equal(SessionLog.clean(new Uint8Array(12)), "12 bytes");
  const nested = {
    a: [1, NaN, { b: Infinity, c: [new Date(Date.UTC(2020, 0, 2, 3, 4, 5))] }],
    d: { e: undefined, f: null, g: { h: -Infinity } },
    m: new Map([["x", NaN]]),
    o: new (class PyOrdered { constructor(p) { this.pairs = p; } })([["k", 1], ["k", 2], ["j", NaN]]),
    p: { pairs: [] },
  };
  assert.deepEqual(SessionLog.clean(nested), {
    a: [1, "nan", { b: "inf", c: ["2020-01-02 03:04:05 +0000"] }],
    d: { f: null, g: { h: "-inf" } },
    m: { x: "nan" },
    o: { k: 1, j: "nan" },
    p: { pairs: [] },
  });
  // the input is not changed
  assert.ok(Number.isNaN(nested.a[1]));
  assert.equal(typeof SessionLog.clean(new (class Thing {})()), "string");
});

test("lines with tricky values are still written", async () => {
  const files = memoryFiles();
  const log = new SessionLog(files, "sessions/", clock());
  log.append("answer", { grade: { ms: NaN, gap: Infinity }, when: new Date(0), path: "a/b" });
  await log.flush();
  const [folder] = await SessionLog.folders(files);
  const text = await files.readText(folder + "session.jsonl");
  assert.ok(text.includes(`"path":"a/b"`));
  const [, a] = await lines(files, folder);
  assert.deepEqual(a.grade, { gap: "inf", ms: "nan" });
  assert.equal(a.when, "1970-01-01 00:00:00 +0000");
});

test("sortedJSON pretty prints with sorted keys", () => {
  assert.equal(sortedJSON({ b: 1, a: [true, "x/y"], c: {} , d: []}, true),
    '{\n  "a" : [\n    true,\n    "x/y"\n  ],\n  "b" : 1,\n  "c" : {\n\n  },\n  "d" : [\n\n  ]\n}');
});

test("a failing file store never throws into the caller", async () => {
  const bad = {
    append: () => Promise.reject(new Error("x")), list: () => Promise.reject(new Error("x")),
    exists: () => Promise.reject(new Error("x")), copy: () => Promise.reject(new Error("x")),
    remove: () => Promise.reject(new Error("x")),
  };
  const log = new SessionLog(bad);
  log.begin({ a: 1 });
  log.append("answer", {}, true, "clips/x.wav");
  log.append("answer", null);
  await log.flush();
});

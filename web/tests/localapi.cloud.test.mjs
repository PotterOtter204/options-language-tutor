// The cloud client with a stand-in fetch and localStorage. Run: node --test web/tests/
import test from "node:test";
import assert from "node:assert/strict";

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

const { CloudClient, captureAppKey } = await import("../js/device/Cloud.js");
const { API } = await import("../js/API.js");
const { APIError, LocalAPIError } = await import("../js/errors.js");

let calls = [];
let reply = () => new Response("{}", { status: 200 });
globalThis.fetch = async (url, init) => {
  calls.push({ url, init, body: JSON.parse(init.body) });
  return reply(url, init);
};
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });

test("address and key", () => {
  assert.equal(API.defaultServer, "");
  assert.equal(API.server, "");
  API.server = "  https://cloud.test  ";
  assert.equal(API.server, "https://cloud.test");
  assert.equal(store.get("habla.cloudURL"), "https://cloud.test");
  CloudClient.appKey = "k1";
  assert.equal(CloudClient.appKey, "k1");
  assert.equal(store.get("habla.appKey"), "k1");
});

test("posts JSON with the key, and swaps the conversation token for a stable id", async () => {
  const c = new CloudClient();
  calls = [];
  reply = () => json({ session: "tok-1", npc: {} });
  const start = await c.post("/v1/roleplay/start", { scene: "cafe" });
  assert.equal(calls[0].url, "https://cloud.test/v1/roleplay/start");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.Authorization, "Bearer k1");
  assert.equal(calls[0].init.headers["Content-Type"], "application/json");
  assert.match(start.session, /^[0-9a-f-]{36}$/);
  const id = start.session;

  reply = () => json({ session: "tok-2", status: "ROUTED" });
  const step = await c.post("/v1/roleplay/step", { session: id, transcript: "hola", rung: 0 });
  assert.equal(calls[1].body.session, "tok-1");
  assert.equal(step.session, id);
  reply = () => json({ status: "ROUTED" });
  await c.post("/v1/roleplay/step", { session: id, transcript: "hola", rung: 0 });
  assert.equal(calls[2].body.session, "tok-2");
});

test("errors read the way the app shows them", async () => {
  const c = new CloudClient();
  reply = () => json({ error: "nope" }, 401);
  await assert.rejects(c.post("/v1/grade", {}), (e) => e instanceof LocalAPIError && e.status === 401
    && e.message === "The Habla service did not accept this app key.");
  reply = () => json({}, 410);
  await assert.rejects(c.post("/v1/roleplay/step", { session: "x" }), (e) => e instanceof LocalAPIError && e.status === 410
    && e.message === "This conversation expired. Start it again.");
  reply = () => json({ error: "gone for good" }, 410);
  await assert.rejects(c.post("/v1/roleplay/step", { session: "x" }), (e) => e.status === 410 && e.message === "gone for good");
  reply = () => json({ error: "bad item" }, 400);
  await assert.rejects(c.post("/v1/grade", {}), (e) => e instanceof APIError && !(e instanceof LocalAPIError) && e.message === "bad item");
  reply = () => new Response("oops", { status: 500 });
  await assert.rejects(c.post("/v1/grade", {}), (e) => e.message === "The Habla service answered with an error (500).");
  reply = () => { throw new TypeError("fetch failed"); };
  await assert.rejects(c.post("/v1/grade", {}), (e) => e.message === "Could not reach the Habla service. Check the internet connection.");
});

test("a key given in the address is saved and taken out of it", () => {
  let replaced = null;
  globalThis.location = { hash: "#key=abc123&x=1", pathname: "/", search: "?talk=1" };
  globalThis.history = { state: null, replaceState: (_s, _t, url) => { replaced = url; } };
  captureAppKey();
  assert.equal(CloudClient.appKey, "abc123");
  assert.equal(replaced, "/?talk=1#x=1");
  delete globalThis.location;
  delete globalThis.history;
});

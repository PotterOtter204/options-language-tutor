// Client for the Habla cloud service: grading and conversation routing.
//
// A conversation travels as a signed token that changes on every turn. The rest of the app
// keeps the id from `/v1/roleplay/start` for the whole conversation, so this client swaps in a
// stable local id and keeps the latest token behind it.

import { APIError, LocalAPIError } from "../errors.js";

const hasStorage = () => {
  try {
    return typeof localStorage !== "undefined" && localStorage !== null;
  } catch {
    return false;
  }
};
const load = (k) => {
  if (!hasStorage()) return null;
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const save = (k, v) => {
  if (!hasStorage()) return;
  try {
    localStorage.setItem(k, v);
  } catch {}
};

/** A lowercase random UUID (crypto.randomUUID is missing outside secure contexts). */
function uuid() {
  const c = typeof crypto !== "undefined" ? crypto : null;
  if (c && typeof c.randomUUID === "function") {
    try {
      return c.randomUUID().toLowerCase();
    } catch {}
  }
  const b = new Uint8Array(16);
  if (c && typeof c.getRandomValues === "function") c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const isDict = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export class CloudClient {
  /** The service address when none is saved: the page's own origin. */
  static defaultBaseURL = "";

  constructor() {
    this.tokens = {};
  }

  /** The service address; the settings page can override it. */
  static get baseURL() {
    const saved = load("habla.cloudURL") ?? "";
    return saved.length === 0 ? CloudClient.defaultBaseURL : saved;
  }

  static set baseURL(newValue) {
    const v = String(newValue ?? "").trim();
    save("habla.cloudURL", v === CloudClient.defaultBaseURL ? "" : v);
  }

  /** The key the service checks, kept on this device (given once as `#key=…` in the address). */
  static get appKey() {
    return load("habla.appKey") ?? "";
  }

  static set appKey(newValue) {
    save("habla.appKey", String(newValue ?? "").trim());
  }

  async post(path, body) {
    body = { ...body };
    let localID = null;
    if (path === "/v1/roleplay/step" && typeof body.session === "string") {
      const id = body.session;
      localID = id;
      body.session = this.tokens[id] ?? id;
    }
    let url;
    try {
      const base = typeof location !== "undefined" ? location.href : undefined;
      url = new URL(CloudClient.baseURL + path, base).href;
    } catch {
      throw new APIError("The cloud address is not valid.");
    }

    const abort = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, 90_000);
    let response, text;
    try {
      response = await fetch(url, {
        method: "POST",
        cache: "no-store",
        // Without a saved key the call goes out bare: the service may let its own page through
        headers: { "Content-Type": "application/json", ...(CloudClient.appKey ? { Authorization: `Bearer ${CloudClient.appKey}` } : {}) },
        body: JSON.stringify(body),
        signal: abort.signal,
      });
      text = await response.text();
    } catch {
      if (timedOut) throw new APIError("The Habla service took too long to answer.");
      throw new APIError("Could not reach the Habla service. Check the internet connection.");
    } finally {
      clearTimeout(timer);
    }
    let json = {};
    try {
      const parsed = JSON.parse(text);
      if (isDict(parsed)) json = parsed;
    } catch {}
    if (!(response.status >= 200 && response.status < 300)) {
      const message = typeof json.error === "string" ? json.error : null;
      if (response.status === 401) throw new LocalAPIError(401, "The Habla service did not accept this app key.");
      if (response.status === 410) throw new LocalAPIError(410, message ?? "This conversation expired. Start it again.");
      throw new APIError(message ?? `The Habla service answered with an error (${response.status}).`);
    }

    const out = { ...json };
    if (typeof json.session === "string") {
      const id = localID ?? uuid();
      if (Object.keys(this.tokens).length > 50) this.tokens = {};
      this.tokens[id] = json.session;
      out.session = id;
    }
    return out;
  }

  static shared = new CloudClient();
}

/**
 * A key given once in the address (`…#key=…`) is saved on this device and taken out of the
 * address, so it is neither bookmarked nor shared. Call once at start-up.
 */
export function captureAppKey() {
  if (typeof location === "undefined" || typeof location.hash !== "string") return;
  const hash = location.hash.replace(/^#/, "");
  if (hash.length === 0) return;
  const params = new URLSearchParams(hash);
  const key = params.get("key");
  if (key === null) return;
  if (key.trim().length > 0) CloudClient.appKey = key;
  params.delete("key");
  const rest = params.toString();
  try {
    history.replaceState(history.state, "", location.pathname + location.search + (rest ? `#${rest}` : ""));
  } catch {}
}

// The Habla "server", now in the app itself: speech recognition, the voice, scheduling and
// progress run locally (`Backend`); grading and conversations go to the cloud service from there.
// Paths and payloads are the ones the Python server used, so the views did not change.
//
// get/post resolve to plain JSON (objects, arrays, strings, numbers, booleans, null); read it with
// the helpers in json.js.

import { APIError } from "./errors.js";
import { Backend } from "./device/Backend.js";
import { CloudClient } from "./device/Cloud.js";
import { VoiceBank } from "./local/VoiceBank.js";

export { APIError };

/** The test lesson's backend, while one is open. */
const preview = { api: null };

/** The backend calls go to: the learner's own, or the test lesson's scratch copy while one is open. */
function backend() {
  const b = preview.api ?? Backend.shared;
  if (!b) throw new APIError("The app is still starting.");
  return b;
}

export const API = {
  get defaultServer() {
    return CloudClient.defaultBaseURL;
  },

  /** The cloud service address (grading and conversations). */
  get server() {
    return CloudClient.baseURL;
  },
  set server(newValue) {
    CloudClient.baseURL = newValue;
  },

  /**
   * From here until `endPreview`, every call reads and writes a copy of the learner's progress
   * made now, so a test lesson records nothing.
   */
  beginPreview() {
    preview.api = Backend.shared.scratchCopy();
  },

  endPreview() {
    preview.api = null;
  },

  /** `timeout` (seconds) is kept for the callers' sake: every answer is computed here. */
  async get(path, query = {}, timeout = 30) {
    void timeout;
    return backend().get(path, query ?? {});
  },

  async post(path, body = {}, timeout = 90) {
    void timeout;
    const clean = {};
    for (const [k, v] of Object.entries(body ?? {})) clean[k] = v === undefined ? null : v;
    return backend().post(path, clean);
  },

  /**
   * The spoken line, pre-rendered and bundled with the app (an ArrayBuffer). Throws for a line that
   * was never rendered; the speaker then falls back to the system voice. `voice` picks a second
   * speaker (e.g. "Puck"); a line not rendered in it falls back to the default voice, then the
   * legacy one.
   */
  async voice(text, voice = null) {
    const data = await backend().voices.voice(text, voice ?? VoiceBank.defaultVoice);
    if (data == null) throw new APIError("No recorded voice for this line.");
    return data;
  },
};

/** Lowercase, unaccented, letters and digits only: how two utterances are compared. */
export function plain(text) {
  const folded = String(text ?? "").toLowerCase().normalize("NFD").replace(/\p{M}+/gu, "");
  return folded.split(/[^a-zA-Z0-9]+/).filter((w) => w.length > 0).join(" ");
}

// The Habla "server" in the app: scheduling and storage (LocalAPI), speech (ASRHub), and the
// cloud client for grading and conversations.

import { openFiles } from "../local/Files.js";
import { LocalAPI } from "../local/LocalAPI.js";
import { SessionLog } from "../local/SessionLog.js";
import { CloudClient, captureAppKey } from "./Cloud.js";

let starting = null;

export const Backend = {
  /** The LocalAPI (null until `start` has run). */
  shared: null,
  /** The app's files: recordings and session logs. */
  files: null,
  /** Where the session replay logs are kept (one folder per session, with its recordings). */
  sessionsDirectory: "sessions/",

  /**
   * Opens the store and the files, loads the scenes, builds `shared`, then brings the recogniser
   * the learner chose up in the background. Safe to call again: it runs once.
   */
  start() {
    starting ??= (async () => {
      captureAppKey();
      const { ASRHub } = await import("./ASRHub.js");
      const files = await openFiles();
      Backend.files = files;
      const api = await LocalAPI.create({ hub: ASRHub.shared, cloud: CloudClient.shared, files });
      // Session replay: each practice session is logged here, on the device (see SessionLog.js)
      api.sessionLog = new SessionLog(files, Backend.sessionsDirectory);
      Backend.shared = api;
      let saved = null;
      try {
        const status = await api.get("/api/status", {});
        const s = status?.settings?.asr_engine;
        saved = typeof s === "string" ? s : null;
      } catch {}
      ASRHub.shared.restoreChoice(saved);
      ASRHub.shared.preload();
    })().catch((e) => {
      starting = null;
      throw e;
    });
    return starting;
  },
};

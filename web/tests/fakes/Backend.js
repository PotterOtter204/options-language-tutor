// Stand-in backend for the shell harness: starts at once; session files kept in memory.
import { memoryFiles } from "../../js/local/Files.js";

export const Backend = {
  shared: { async get() { return {}; }, async post() { return {}; } },
  files: memoryFiles(),
  sessionsDirectory: "sessions/",
  async start() {
    if (new URLSearchParams(location.search).get("fail") === "backend") throw new Error("The progress store could not be opened.");
  },
};

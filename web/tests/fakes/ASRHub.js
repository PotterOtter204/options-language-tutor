// Stand-in recogniser for the shell harness: the reactive download / load activity, nothing more.
import { reactive } from "../../js/reactive.js";

export const ModelActivity = {
  shared: reactive({ label: "", phase: "idle", progress: 0, error: null }),
};

export class ASRHub {
  constructor() { this.activeKey = "cohere"; this.preloads = 0; }
  status() { return { key: "cohere", label: "Cohere Transcribe 2 Nano", available: [{ key: "cohere", label: "Cohere Transcribe 2 Nano", installed: true }] }; }
  switchTo() {}
  restoreChoice() {}
  preload() { this.preloads += 1; console.log("ASRHub.preload"); }
  static shared = new ASRHub();
}

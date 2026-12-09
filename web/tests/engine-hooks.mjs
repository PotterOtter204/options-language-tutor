// Module hooks for the engine tests: the engine's audio, stage and backend modules are replaced by
// the stand-ins in engine-fakes.mjs. `data.real` lists the modules to keep (the real-backend run
// keeps API.js).

let keep = new Set();

export async function initialize(data) {
  keep = new Set(data?.real ?? []);
}

const FAKES = {
  "/web/js/API.js": "export { API, plain } from %FAKES%;",
  "/web/js/Audio.js": "export { AudioSession, Recorder, Speaker, Ambience } from %FAKES%;",
  "/web/js/Stage.js": "export { Stage, StageView } from %FAKES%;",
  "/web/js/device/ASRHub.js": "export { ASRHub, ModelActivity } from %FAKES%;",
};

export async function load(url, context, nextLoad) {
  for (const [suffix, source] of Object.entries(FAKES)) {
    if (url.endsWith(suffix) && !keep.has(suffix)) {
      const fakes = JSON.stringify(new URL("./engine-fakes.mjs", import.meta.url).href);
      return { format: "module", shortCircuit: true, source: source.replace("%FAKES%", fakes) };
    }
  }
  return nextLoad(url, context);
}

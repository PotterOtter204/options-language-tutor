import { html, render } from "../vendor/preact-htm.js";
import { Papel, serif, MonoLabel, TextLink, Grain } from "./ui/Theme.js";

/** The bundled faces, loaded before anything is drawn. */
async function loadFonts() {
  if (typeof document === "undefined" || !document.fonts) return;
  const faces = [
    '400 16px "Fraunces"', 'italic 400 16px "Fraunces"',
    '400 16px "IBM Plex Mono"', '500 16px "IBM Plex Mono"', '600 16px "IBM Plex Mono"',
  ];
  try {
    await Promise.race([
      Promise.all(faces.map((f) => document.fonts.load(f))),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
  } catch {}
}

/** Browsers start sound only after a gesture: each tap or key press unlocks it (safe to repeat). */
function unlockSoundOnGesture(AudioSession) {
  const unlock = () => AudioSession.activate();
  for (const type of ["pointerup", "touchend", "mousedown", "keydown", "click"]) {
    window.addEventListener(type, unlock, { capture: true, passive: true });
  }
  // Lets :active show the pressed state on touch screens
  document.addEventListener("touchstart", () => {}, { passive: true });
}

/** A cloud call refused for the app key brings up the connection page, which asks for one. */
function watchAppKey(CloudClient, shell) {
  const client = CloudClient?.shared;
  if (!client || typeof client.post !== "function") return;
  const post = client.post.bind(client);
  client.post = async (...args) => {
    try {
      return await post(...args);
    } catch (e) {
      if (e?.status === 401) {
        shell.keyProblem = (CloudClient.appKey ?? "") === ""
          ? "Grading and conversations need the app key for the Habla service. Enter it below."
          : e.message || "The Habla service did not accept this app key.";
      }
      throw e;
    }
  };
}

/** When the app's own code could not be loaded there is no engine to show the connection page
 *  with: the same page, without its fields; trying again loads the page afresh. */
function showLoadFailure(error) {
  const message = error?.message || String(error);
  render(html`<div class="root"><div class="root-safe"><div class="root-center">
    <div class="connection">
      <${MonoLabel} text="Habla" color=${Papel.verm} />
      <div style=${{ ...serif(44, { display: true }), letterSpacing: "-1px" }}>Could not start</div>
      <div style=${{ ...serif(18, { italic: true }), color: Papel.mute }}>${message}</div>
      <${TextLink} title="Try again" color=${Papel.verm} action=${() => location.reload()} />
    </div></div></div><${Grain} /></div>`, document.getElementById("app"));
}

async function main() {
  await loadFonts();
  let modules;
  try {
    modules = await Promise.all([
      import("./Audio.js"), import("./device/Cloud.js"), import("./device/Backend.js"),
      import("./Engine.js"), import("./ui/App.js"),
    ]);
  } catch (e) {
    console.error(e);
    showLoadFailure(e);
    return;
  }
  const [{ AudioSession }, Cloud, , , { RootView, shell, startUp }] = modules;

  AudioSession.configure();  // before anything plays, so sound follows the headphones from the start
  // A key given once as `#key=…` in the address is kept on this device
  if (typeof Cloud.captureAppKey === "function") Cloud.captureAppKey();
  watchAppKey(Cloud.CloudClient, shell);
  unlockSoundOnGesture(AudioSession);

  render(html`<${RootView} />`, document.getElementById("app"));
  await startUp();
}

main().catch((e) => {
  console.error(e);
  showLoadFailure(e);
});

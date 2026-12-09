import { html, useState, useEffect, useLayoutEffect } from "../../vendor/preact-htm.js";
import { reactive } from "../reactive.js";
import { useReactive } from "./useReactive.js";
import { engine } from "../Engine.js";
import { Stage } from "../Stage.js";
import { API } from "../API.js";
import { ASRHub, ModelActivity } from "../device/ASRHub.js";
import { CloudClient } from "../device/Cloud.js";
import { Backend } from "../device/Backend.js";
import { Papel, mono, serif, MonoLabel, Rule, TextLink, Grain, Presence } from "./Theme.js";
import { PhoneLayout, SpreadLayout } from "./Layouts.js";
import { HomePage } from "./Pages.js";
import { ReplayPage } from "./ReplayViews.js";

/** The width at which a window opens the book. */
export const WIDE = 900;

/** What the shell itself keeps: a problem that needs the connection page although the engine is
 *  running (the cloud refused the app key). */
export const shell = reactive({ keyProblem: null, reloadOnRetry: false });

/** How long opening may take before the learner is told and offered another try. */
const OPENING_LIMIT_MS = 30_000;

/** Bring the backend up, then the engine. A failure shows on the connection page. */
export async function startUp() {
  // Opening never waits silently for good: a start that hangs (a stalled network) ends on the
  // connection page, which the start still replaces if it finishes after all
  const slow = setTimeout(() => {
    if (!engine.connecting || engine.connectionError != null) return;
    engine.connecting = false;
    engine.connectionError = "Habla is taking too long to open. Check the internet connection, then try again.";
  }, OPENING_LIMIT_MS);
  try {
    await Backend.start();
  } catch (e) {
    console.error(e);
    engine.connecting = false;
    engine.connectionError = e?.message || String(e);
    return;
  } finally {
    clearTimeout(slow);
  }
  await engine.boot();
  // The lessons are files fetched with the page: with none of them there is nothing to practise,
  // and only loading the page again fetches them again
  if (engine.connectionError == null && engine.scenes.length === 0) {
    const why = Backend.shared?.startupErrors ?? [];
    shell.reloadOnRetry = true;
    engine.connectionError = "The lessons could not be loaded. Check the internet connection, then try again."
      + (why.length > 0 ? ` (${why[0]})` : "");
  }
}

let insetProbe = null;

/** The safe-area insets, in CSS pixels. */
function safeInsets() {
  if (typeof document === "undefined") return { top: 0, bottom: 0 };
  if (!insetProbe) {
    insetProbe = document.createElement("div");
    insetProbe.setAttribute("aria-hidden", "true");
    insetProbe.style.cssText =
      "position:fixed;left:0;top:0;width:0;height:0;visibility:hidden;pointer-events:none;" +
      "padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)";
    document.body.appendChild(insetProbe);
  }
  const s = getComputedStyle(insetProbe);
  return { top: parseFloat(s.paddingTop) || 0, bottom: parseFloat(s.paddingBottom) || 0 };
}

function measure() {
  const insets = safeInsets();
  return { width: window.innerWidth, height: window.innerHeight, ...insets };
}

/** The window's size and safe-area insets, kept up to date. */
function useWindowGeometry() {
  const [geo, setGeo] = useState(measure);
  useLayoutEffect(() => {
    const update = () => {
      const next = measure();
      setGeo((g) => (g.width === next.width && g.height === next.height && g.top === next.top && g.bottom === next.bottom ? g : next));
    };
    update();
    window.addEventListener("resize", update);
    window.visualViewport?.addEventListener("resize", update);
    window.addEventListener("orientationchange", update);
    return () => {
      window.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("resize", update);
      window.removeEventListener("orientationchange", update);
    };
  }, []);
  return geo;
}

/** Runs `fn` once, when the view appears. */
function OnAppear({ run, children }) {
  useEffect(() => { run(); }, []);
  return children;
}

/** A phone shows one page at a time; a wide window opens the book: contents, the feed on the
 *  left-hand page and the character's plate on the right. */
export function RootView() {
  useReactive();
  const geo = useWindowGeometry();
  const wide = geo.width >= WIDE;

  let content;
  const problem = engine.connectionError ?? shell.keyProblem;
  if (engine.connecting && !shell.keyProblem) {
    content = html`<div class="root-center"><${MonoLabel} text="Opening…" color=${Papel.mute} /></div>`;
  } else if (problem != null) {
    content = html`<div class="root-center"><${ConnectionPage} problem=${problem} /></div>`;
  } else if (engine.replayOpen) {
    content = html`<${OnAppear} run=${() => Stage.shared.setActive(false)}><div class="root-fill"><${ReplayPage} /></div><//>`;
  } else if (engine.screen === "home") {
    content = html`<${OnAppear} run=${() => Stage.shared.setActive(false)}>
      <div class="root-home" style=${{ paddingTop: wide ? "28px" : "0" }}><${HomePage} /></div><//>`;
  } else if (wide) {
    content = html`<div class="root-fill"><${SpreadLayout} /></div>`;
  } else {
    content = html`<div class="root-fill"><${PhoneLayout} height=${geo.height - geo.bottom} /></div>`;
  }

  return html`<div class="root" style=${{ color: Papel.ink }}>
    <div class="root-safe">${content}</div>
    <${Grain} />
    <${ModelBanner} />
  </div>`;
}

export function ConnectionPage({ problem }) {
  const [address, setAddress] = useState(() => API.server);
  const [key, setKey] = useState(() => CloudClient.appKey ?? "");

  // The cloud refused the app key while the app itself is running: the page the learner was on
  // is still there to go back to
  const keyOnly = engine.connectionError == null && shell.keyProblem != null;

  const retry = () => {
    API.server = address;
    if (key !== (CloudClient.appKey ?? "")) CloudClient.appKey = key;
    shell.keyProblem = null;
    if (keyOnly) return;
    if (shell.reloadOnRetry) {
      location.reload();
      return;
    }
    if (Backend.shared == null) {
      engine.connecting = true;
      engine.connectionError = null;
      startUp();
    } else {
      engine.boot();
    }
  };
  const field = (value, set, placeholder, type) => html`<div class="connection-field">
    <input type=${type} value=${value} placeholder=${placeholder} style=${mono(15, "regular")}
      autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck=${false} inputmode=${type === "url" ? "url" : undefined}
      onInput=${(e) => set(e.currentTarget.value)} onKeyDown=${(e) => { if (e.key === "Enter") retry(); }} />
    <${Rule} color=${Papel.hairline} /></div>`;

  return html`<div class="connection">
    <${MonoLabel} text="Habla" color=${Papel.verm} />
    <div style=${{ ...serif(44, { display: true }), letterSpacing: "-1px" }}>${keyOnly ? "Could not connect" : "Could not start"}</div>
    <div style=${{ ...serif(18, { italic: true }), color: Papel.mute }}>${problem}</div>
    <${Rule} style=${{ width: "34px", alignSelf: "flex-start" }} />
    <${MonoLabel} text="Cloud service (grading and conversations)" color=${Papel.mute} />
    ${field(address, setAddress, API.defaultServer || location.origin, "url")}
    <${MonoLabel} text="App key" color=${Papel.mute} />
    ${field(key, setKey, "", "password")}
    <${TextLink} title="Try again" color=${Papel.verm} action=${retry} />
  </div>`;
}

/** Shown while the speech model downloads or loads, and if it failed. */
export function ModelBanner() {
  const activity = ModelActivity.shared;
  const phase = activity.phase;
  const show = phase === "downloading" || phase === "loading" || phase === "error";
  const progress = Number(activity.progress) || 0;
  return html`<${Presence} show=${show} enter="move-top-fade-in" exit="move-top-fade-out" ms=${250}>
    <div class=${"model-banner" + (phase === "error" ? "" : " passive")} style=${{ ...mono(11, "regular"), color: Papel.ink }} role="status">
      ${phase === "error"
        ? html`<span class="model-banner-text two-lines">Speech model failed: ${activity.error ?? ""}</span>
            <span class="flex-spacer"></span>
            <button type="button" class="plain model-banner-retry" onClick=${() => ASRHub.shared.preload()}>Retry</button>`
        : html`<span class=${"model-banner-bar" + (phase === "downloading" ? "" : " indeterminate")}
              role="progressbar" aria-valuemin="0" aria-valuemax="1" aria-valuenow=${phase === "downloading" ? progress : undefined}>
              <i style=${phase === "downloading" ? { width: `${Math.max(0, Math.min(1, progress)) * 100}%` } : null}></i></span>
            <span class="model-banner-text">${phase === "downloading"
              ? `Downloading ${activity.label} · ${Math.trunc(progress * 100)}%`
              : `Loading ${activity.label}…`}</span>
            <span class="flex-spacer"></span>`}
    </div>
  <//>`;
}

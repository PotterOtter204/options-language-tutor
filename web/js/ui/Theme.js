import { html, h, useState, useEffect, useRef } from "../../vendor/preact-htm.js";

/** Papel: a printed phrasebook. Paper, ink, and two spot colours. */
export const Papel = Object.freeze({
  paper: "rgb(242.0 234.1 218.0)",
  paperDeep: "rgb(232.1 222.1 200.9)",
  ink: "rgb(28.05 26.01 22.95)",
  verm: "rgb(228.0 70.9 43.1)",
  teal: "rgb(29.07 106.1 109.9)",
  mute: "rgb(28.05 26.01 22.95 / 0.48)",
  faint: "rgb(28.05 26.01 22.95 / 0.28)",
  hairline: "rgb(28.05 26.01 22.95 / 0.20)",
});

/** A Papel colour at another opacity (`Papel.ink.opacity(0.78)`). */
export function opacity(color, alpha) {
  const m = /^rgb\(([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+))?\)$/.exec(color);
  if (!m) return color;
  const a = (m[4] == null ? 1 : Number(m[4])) * alpha;
  return `rgb(${m[1]} ${m[2]} ${m[3]} / ${+a.toFixed(4)})`;
}

/** Fraunces. `display` uses the high-contrast optical size the mockups set their headlines in. */
export function serif(size, { italic = false, weight = 400, display = false } = {}) {
  const opsz = display ? 144 : Math.min(144, Math.max(9, size));
  return {
    fontFamily: "var(--serif)",
    fontSize: `${size}px`,
    fontStyle: italic ? "italic" : "normal",
    fontWeight: weight,
    fontVariationSettings: `"opsz" ${opsz}, "wght" ${weight}`,
    lineHeight: "var(--serif-leading)",
  };
}

/** IBM Plex Mono, for the little interface text there is. weight: "regular" | "medium" | "semibold". */
export function mono(size, weight = "medium") {
  return {
    fontFamily: "var(--mono)",
    fontSize: `${size}px`,
    fontStyle: "normal",
    fontWeight: weight === "semibold" ? 600 : weight === "regular" ? 400 : 500,
    fontVariationSettings: "normal",
    lineHeight: "var(--mono-leading)",
  };
}

/** Fraunces sets loose by default; headlines are set tight. Merge into a serif() style. */
export function tightLeading(factor = 0.92) {
  return { lineHeight: `calc(var(--serif-leading) * ${factor})` };
}

/** Small spaced capitals: section labels, entry numbers, controls. */
export function MonoLabel({ text, color = Papel.ink, size = 10.5, class: cls = "", style = null }) {
  return html`<span class=${"papel-monolabel " + cls}
    style=${{ ...mono(size), letterSpacing: `${size * 0.14}px`, color, ...(style || {}) }}>${String(text ?? "").toUpperCase()}</span>`;
}

export function Rule({ color = Papel.ink, style = null }) {
  return html`<div class="papel-rule" style=${{ background: color, ...(style || {}) }}></div>`;
}

/** A plain typeset control: spaced capitals, underlined. */
export function TextLink({ title, color = Papel.ink, action, disabled = false }) {
  return html`<button type="button" class="plain papel-textlink" style=${{ color }} disabled=${disabled}
    onClick=${() => action && action()}><${MonoLabel} text=${title} color=${color} size=${11.5} /></button>`;
}

/** The rubber stamp that is the only celebration on the page. */
export function StampMark({ text, color, angle = -7 }) {
  return html`<span class="papel-stamp" role="img" aria-label=${text}
    style=${{ color, "--angle": `${angle}deg`, transform: `rotate(${angle}deg)` }}><span aria-hidden="true">${text}</span></span>`;
}

let grainURL = null;

/** The grain tile: 192 px of warm brown specks, drawn at twice the pixel density. */
function grainTile() {
  if (grainURL) return grainURL;
  const n = 192;
  const canvas = document.createElement("canvas");
  canvas.width = n;
  canvas.height = n;
  const ctx = canvas.getContext("2d");
  const img = ctx.createImageData(n, n);
  const px = img.data;
  const byte = () => (Math.random() * 256) | 0;
  const upTo = (max) => (Math.random() * (max + 1)) | 0;
  for (let i = 0; i < n * n; i++) {
    const a = byte() > 150 ? upTo(26) : upTo(9);
    // a warm brown speck (64, 50, 30) at that alpha
    px[i * 4] = 64;
    px[i * 4 + 1] = 50;
    px[i * 4 + 2] = 30;
    px[i * 4 + 3] = a;
  }
  ctx.putImageData(img, 0, 0);
  grainURL = canvas.toDataURL("image/png");
  return grainURL;
}

/** Paper grain, laid over everything. */
export function Grain() {
  const [url] = useState(() => (typeof document === "undefined" ? null : grainTile()));
  if (!url) return null;
  return html`<div class="papel-grain" aria-hidden="true" style=${{ backgroundImage: `url(${url})` }}></div>`;
}

/**
 * Renders `children` while `show`. On appearing they get the CSS class `enter`; when `show`
 * goes false they stay, with the class `exit`, for `ms` milliseconds, then go.
 * A single element child gets the class itself; anything else is wrapped in a div that gets it.
 * `--presence-ms` is set to `ms` for the classes in theme.css.
 */
export function Presence({ show, enter = "fade-in", exit = "fade-out", ms = 250, children }) {
  const [phase, setPhase] = useState(show ? "in" : "gone");
  const last = useRef(children);
  if (show) last.current = children;

  useEffect(() => {
    if (show) {
      setPhase("in");
      return;
    }
    if (phase === "gone") return;
    setPhase("out");
    const t = setTimeout(() => setPhase("gone"), ms);
    return () => clearTimeout(t);
  }, [show]);

  if (!show && phase === "gone") return null;
  const leaving = !show;
  const cls = leaving ? `${exit} papel-exiting` : enter;
  const content = leaving ? last.current : children;
  const msVar = { "--presence-ms": `${ms}ms` };

  const only = Array.isArray(content) ? (content.length === 1 ? content[0] : null) : content;
  if (only && typeof only === "object" && typeof only.type === "string") {
    const { className, ...p } = only.props || {};
    const style = typeof p.style === "string" ? `${p.style};--presence-ms:${ms}ms` : { ...(p.style || {}), ...msVar };
    return h(only.type, { ...p, key: only.key, ref: only.ref, class: `${p.class || className || ""} ${cls}`.trim(), style });
  }
  return html`<div class=${cls} style=${msVar}>${content}</div>`;
}

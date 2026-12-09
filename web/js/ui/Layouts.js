import { html, useState, useEffect, useLayoutEffect, useRef } from "../../vendor/preact-htm.js";
import { engine, LessonInfo } from "../Engine.js";
import { Stage, StageView } from "../Stage.js";
import { Papel, serif, MonoLabel, Rule } from "./Theme.js";
import { FeedPage } from "./FeedViews.js";
import { AlmanacPage, SettingsPage } from "./Pages.js";

// ───────── phone: one page at a time ─────────

/** `height`: full height of the screen including the status bar. */
export function PhoneLayout({ height }) {
  const box = useRef(null);
  const [inner, setInner] = useState(null);
  // The layout's own height (the safe area); the difference is the status bar
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const update = () => setInner(el.getBoundingClientRect().height);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const inset = inner == null ? 0 : Math.max(0, height - inner);
  const plate = Math.round(height * 0.54);
  const onPlate = engine.screen === "feed" && engine.stageVisible;

  useEffect(() => { Stage.shared.setActive(onPlate); }, [onPlate]);

  let page = null;
  switch (engine.screen) {
    case "feed": page = html`<${FeedPage} wide=${false} plateSpace=${onPlate ? plate - inset : 0} />`; break;
    case "almanac": page = html`<${AlmanacPage} />`; break;
    case "settings": page = html`<${SettingsPage} />`; break;
    default: page = null;
  }

  return html`<div class="phone" ref=${box}>
    <div class="phone-page">${page}</div>

    <div class="phone-plate" aria-hidden="true"
      style=${{
        height: `${plate}px`,
        top: `${-inset}px`,
        opacity: onPlate ? 1 : 0,
        // The character eases in (and leaves at once), so they are not suddenly there
        transition: onPlate ? "opacity 0.3s ease-out" : "none",
      }}>
      <${StageView} />
      <${Rule} style=${{ position: "absolute", left: 0, right: 0, bottom: 0 }} />
    </div>

    ${onPlate && html`<button type="button" class="plain phone-chip" onClick=${() => engine.show("home")}>
      <${MonoLabel} text=${engine.feedTitle + " ▾"} />
    </button>`}
  </div>`;
}

// ───────── wide window: the open book ─────────

export function SpreadLayout() {
  useEffect(() => { Stage.shared.setActive(true); }, []);

  let page;
  switch (engine.screen) {
    case "almanac": page = html`<${AlmanacPage} embedded=${true} />`; break;
    case "settings": page = html`<${SettingsPage} embedded=${true} />`; break;
    default: page = html`<${FeedPage} wide=${true} plateSpace=${0} />`;
  }

  return html`<div class="spread">
    <div class="spread-sidebar"><${Sidebar} /></div>
    <div class="spread-left"><div class="spread-left-page">${page}</div></div>
    <div class="spread-gutter" aria-hidden="true"></div>
    <div class="spread-right"><${PlatePage} /></div>
    <div class="spread-head"><${MonoLabel} text=${"Habla — " + engine.sceneName} color=${Papel.mute} /></div>
  </div>`;
}

export function Sidebar() {
  const known = engine.scenes.reduce((n, s) => n + s.knownPhrases, 0);
  const due = engine.scenes.reduce((n, s) => n + s.due, 0);
  return html`<div class="sidebar">
    <button type="button" class="plain sidebar-home" onClick=${() => engine.show("home")}>
      <${MonoLabel} text="← Home" color=${Papel.mute} />
    </button>
    ${engine.scenes.map((scene) => {
      const current = scene.key === engine.sceneKey;
      return html`<div key=${scene.key} class="sidebar-scene">
        <button type="button" class="plain sidebar-row" onClick=${() => engine.enter(scene.key)}>
          <${Rule} color=${Papel.hairline} style=${{ position: "absolute", left: 0, right: 0, top: 0 }} />
          <span class="dot" style=${{
            background: current ? Papel.verm : "transparent",
            boxShadow: `inset 0 0 0 0.625px ${current ? Papel.verm : Papel.ink}, 0 0 0 0.625px ${current ? Papel.verm : Papel.ink}`,
          }}></span>
          <span class="sidebar-name" style=${{ ...serif(17), color: scene.passed > 0 || current ? Papel.ink : Papel.mute }}>${scene.name}</span>
          <span class="flex-spacer" style=${{ minWidth: "4px" }}></span>
          <span style=${{ ...serif(13), color: Papel.mute }}>${scene.passed}/${scene.total}</span>
        </button>
        ${current && engine.lessons.length > 0 && html`<div style=${{ paddingBottom: "8px" }}><${LessonList} /></div>`}
      </div>`;
    })}
    <${Rule} color=${Papel.hairline} />
    <span class="flex-spacer"></span>
    <${Rule} />
    <button type="button" class="plain sidebar-almanac" onClick=${() => engine.show(engine.screen === "almanac" ? "feed" : "almanac")}>
      <span style=${{ ...serif(22, { italic: true }), display: "block" }}>Almanac</span>
      <${MonoLabel} text=${`${known} known · ${due} due`} color=${Papel.mute} size=${9.5} />
    </button>
    <button type="button" class="plain sidebar-settings" onClick=${() => engine.show(engine.screen === "settings" ? "feed" : "settings")}>
      <${MonoLabel} text="Settings" color=${Papel.mute} size=${9.5} />
    </button>
  </div>`;
}

/** The active scene's lessons, under its row in the sidebar: where the learner is in the unit, and
 *  a way into any lesson that is open. */
function LessonList() {
  const open = LessonInfo.openIDs(engine.lessons);
  return html`<div class="lesson-list">
    ${engine.lessons.map((l) => {
      const isOpen = open.has(l.id);
      const here = l.id === engine.activeLesson?.id && engine.screen === "feed";
      return html`<button key=${l.id} type="button" class="plain lesson-list-row" disabled=${!isOpen}
        onClick=${() => engine.selectLesson(l.id)}>
        <span style=${{ ...serif(12, { italic: true }), color: isOpen ? Papel.verm : Papel.faint, width: "10px", flexShrink: 0 }}>${l.number}</span>
        <span class="one-line" style=${{ ...serif(13), color: here ? Papel.ink : isOpen ? Papel.mute : Papel.faint }}>${l.title}</span>
        <span class="flex-spacer" style=${{ minWidth: "2px" }}></span>
        ${l.isCompleted
          ? html`<span style=${{ ...serif(12), color: Papel.teal }}>✓</span>`
          : here ? html`<span class="lesson-here" style=${{ background: Papel.verm }}></span>` : null}
      </button>`;
    })}
  </div>`;
}

/** The character's last line under the plate: two lines kept, shrunk to fit (down to 0.6), and a
 *  0.2 s ease-out cross-fade when it changes. */
function Caption({ text }) {
  const [items, setItems] = useState([{ text, id: 0 }]);
  const next = useRef(1);
  useEffect(() => {
    if (items[items.length - 1].text === text) return;
    const id = next.current++;
    setItems((list) => [...list.slice(-1).map((i) => ({ ...i, leaving: true })), { text, id }]);
    const t = setTimeout(() => setItems((list) => list.filter((i) => !i.leaving)), 200);
    return () => clearTimeout(t);
  }, [text]);
  return html`<div class="plate-caption">
    ${items.map((i) => html`<${FitLines} key=${i.id} text=${i.text} leaving=${!!i.leaving} animate=${i.id > 0} />`)}
  </div>`;
}

function FitLines({ text, leaving, animate }) {
  const ref = useRef(null);
  const [scale, setScale] = useState(1);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || leaving) return;
    const fit = () => {
      // Largest size, in steps, at which the line fits in two lines
      let s = 1;
      el.style.display = "block";
      el.style.fontSize = "28px";
      // Two lines of the face's own leading at the size being tried
      while (s > 0.6 && el.scrollHeight > 2 * 28 * s * 1.233 + 0.5) {
        s = Math.max(0.6, s - 0.02);
        el.style.fontSize = `${28 * s}px`;
      }
      el.style.display = "";
      setScale(s);
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el.parentElement);
    return () => ro.disconnect();
  }, [text, leaving]);
  return html`<div ref=${ref} class=${"plate-caption-text" + (leaving ? " fade-out" : animate ? " fade-in" : "")}
    style=${{ ...serif(28, { display: true }), fontSize: `${28 * scale}px`, letterSpacing: "-0.5px", "--presence-ms": "200ms" }}>${text === "" ? " " : text}</div>`;
}

/** The right-hand page: the character's plate, and under it the line once it has been revealed. */
export function PlatePage() {
  return html`<div class="plate-page">
    <div class="plate-stage" aria-hidden="true"><${StageView} /><span class="plate-stage-frame"></span></div>
    <${MonoLabel} text=${engine.speakerName ?? engine.cast.name} color=${Papel.verm} style=${{ paddingTop: "16px" }} />
    <${Caption} text=${engine.caption} />
  </div>`;
}

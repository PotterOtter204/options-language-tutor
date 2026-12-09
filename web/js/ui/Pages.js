import { html, useState, useEffect, useLayoutEffect, useRef } from "../../vendor/preact-htm.js";
import { engine, LessonInfo, Cast } from "../Engine.js";
import { Stage } from "../Stage.js";
import { API } from "../API.js";
import { Backend } from "../device/Backend.js";
import { SessionLog } from "../local/SessionLog.js";
import { Papel, opacity, serif, mono, tightLeading, MonoLabel, Rule, TextLink, Presence } from "./Theme.js";
import { PageHeader } from "./FeedViews.js";

// ───────── small helpers ─────────

/** A value kept between launches (localStorage "habla.<key>"). */
function useStored(key, initial) {
  const storageKey = "habla." + key;
  const [value, setValue] = useState(() => {
    try {
      const saved = localStorage.getItem(storageKey);
      return saved == null ? initial : JSON.parse(saved);
    } catch {
      return initial;
    }
  });
  const set = (v) => {
    setValue(v);
    try { localStorage.setItem(storageKey, JSON.stringify(v)); } catch {}
  };
  return [value, set];
}

/** A cubic Bézier timing curve, for scrolls the browser cannot animate with one. */
function bezier(x1, y1, x2, y2) {
  const a = (p1, p2) => 1 - 3 * p2 + 3 * p1, b = (p1, p2) => 3 * p2 - 6 * p1, c = (p1) => 3 * p1;
  const at = (t, p1, p2) => ((a(p1, p2) * t + b(p1, p2)) * t + c(p1)) * t;
  const slope = (t, p1, p2) => 3 * a(p1, p2) * t * t + 2 * b(p1, p2) * t + c(p1);
  return (x) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let t = x;
    for (let i = 0; i < 8; i++) {
      const s = slope(t, x1, x2);
      if (Math.abs(s) < 1e-6) break;
      t -= (at(t, x1, x2) - x) / s;
    }
    return at(Math.max(0, Math.min(1, t)), y1, y2);
  };
}
const easeOut = bezier(0, 0, 0.58, 1);

/** Scroll `target` to the top of `scroller`, at once or with an ease-out over `seconds`. */
function scrollToTop(scroller, target, seconds = 0) {
  if (!scroller || !target) return;
  const want = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
  const to = Math.max(0, Math.min(want, scroller.scrollHeight - scroller.clientHeight));
  if (!seconds) {
    scroller.scrollTop = to;
    return;
  }
  const from = scroller.scrollTop;
  const start = performance.now();
  const step = (now) => {
    const p = Math.min(1, (now - start) / (seconds * 1000));
    scroller.scrollTop = from + (to - from) * easeOut(p);
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/** One line of spaced capitals that shrinks to fit (down to `minScale`) before it truncates. */
function FitLabel({ text, color, size, minScale }) {
  const ref = useRef(null);
  const [scale, setScale] = useState(1);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => {
      el.style.fontSize = `${size}px`;
      el.style.letterSpacing = `${size * 0.14}px`;
      const s = el.scrollWidth > el.clientWidth + 0.5 ? Math.max(minScale, el.clientWidth / el.scrollWidth) : 1;
      el.style.fontSize = `${size * s}px`;
      el.style.letterSpacing = `${size * s * 0.14}px`;
      setScale(s);
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text, size]);
  return html`<span ref=${ref} class="papel-monolabel fit-label"
    style=${{ ...mono(size * scale), letterSpacing: `${size * scale * 0.14}px`, color }}>${String(text).toUpperCase()}</span>`;
}

/** The empty or filled circle that leads a scene, its bottom 7 above the text's baseline. */
function SceneDot({ fill, stroke }) {
  return html`<span class="dot baseline-dot" style=${{
    background: fill,
    boxShadow: `inset 0 0 0 0.625px ${stroke}, 0 0 0 0.625px ${stroke}`,
  }}></span>`;
}

// ───────── home: choose what to practise ─────────

export function HomePage() {
  /** The test lesson: whether its list is open, and the question types ticked (kept between launches). */
  const [testOpen, setTestOpen] = useStored("test_lesson_open", false);
  const [testPicked, setTestPicked] = useStored("test_lesson_types", "");
  const scroller = useRef(null);
  const testRef = useRef(null);

  // Back from a test lesson: its list is where the page opens, to pick the next types
  useLayoutEffect(() => {
    if (engine.backFromTest && testOpen) scrollToTop(scroller.current, testRef.current);
  }, []);

  /** The question types ticked, in the order the list shows them. */
  const picked = (() => {
    const chosen = new Set(testPicked.split(",").filter((s) => s !== ""));
    return engine.testKinds.map((k) => k.key).filter((k) => chosen.has(k));
  })();

  const toggle = (key) => {
    const chosen = new Set(picked);
    if (chosen.has(key)) chosen.delete(key);
    else chosen.add(key);
    setTestPicked(engine.testKinds.map((k) => k.key).filter((k) => chosen.has(k)).join(","));
  };

  const sceneHeader = (scene) => {
    const started = scene.passed > 0;
    return html`<div class="hstack baseline home-scene-header">
      <${SceneDot} fill=${started ? Papel.verm : "transparent"} stroke=${started ? Papel.verm : Papel.ink} />
      <span style=${{ ...serif(30, { display: true }), letterSpacing: "-0.5px" }}>${scene.name}</span>
      <${MonoLabel} text=${"with " + Cast.character(scene.key).name} color=${Papel.mute} size=${9.5} />
      <span class="flex-spacer"></span>
      <span class="no-shrink"><span style=${serif(20)}>${scene.passed}</span><span style=${{ ...serif(13), color: Papel.mute }}>/${scene.total}</span></span>
    </div>`;
  };

  /** A scene without lessons: its goals, the whole block one button. */
  const goalsScene = (scene) => {
    const started = scene.passed > 0;
    return html`<button key=${scene.key} type="button" class="plain home-block" onClick=${() => engine.enter(scene.key)}>
      ${sceneHeader(scene)}
      ${scene.goals.map((goal, i) => html`<div class="hstack baseline home-line" key=${i}>
        <span style=${{ ...serif(15, { italic: true }), color: Papel.verm, width: "14px", flexShrink: 0 }}>${i + 1}</span>
        <span style=${{ ...serif(16), color: opacity(Papel.ink, 0.78) }}>${goal}</span>
      </div>`)}
      <${MonoLabel} text=${started ? "Continue →" : "Begin →"} color=${Papel.verm} style=${{ padding: "14px 0 0 20px" }} />
      <${Rule} color=${Papel.hairline} style=${{ position: "absolute", left: 0, right: 0, bottom: 0 }} />
    </button>`;
  };

  /** A scene with lessons: the roadmap, each lesson that is open a way in. */
  const lessonScene = (scene) => {
    const started = scene.passed > 0 || scene.lessons.some((l) => l.isCompleted);
    const open = LessonInfo.openIDs(scene.lessons);
    const active = scene.activeLesson;
    const cta = active == null
      ? (started ? "Continue →" : "Begin →")
      : active.allDone ? "Review →" : (started ? "Continue" : "Begin") + ` · Lesson ${active.number} →`;
    return html`<div key=${scene.key} class="home-block">
      <button type="button" class="plain stretch" onClick=${() => engine.enter(scene.key)}>${sceneHeader(scene)}</button>
      ${scene.lessons.map((l) => {
        const isOpen = open.has(l.id);
        return html`<button key=${l.id} type="button" class="plain stretch hstack baseline home-line" disabled=${!isOpen}
          aria-label=${`Lesson ${l.number}, ${l.title}, ${l.isCompleted ? "completed" : isOpen ? "open" : "locked"}`}
          onClick=${() => engine.enter(scene.key, l.id)}>
          <span style=${{ ...serif(15, { italic: true }), color: isOpen ? Papel.verm : Papel.faint, width: "14px", flexShrink: 0 }}>${l.number}</span>
          <span style=${{ ...serif(16), color: isOpen ? opacity(Papel.ink, 0.78) : Papel.faint }}>${l.title}</span>
          <span class="flex-spacer" style=${{ minWidth: "8px" }}></span>
          ${l.isCompleted
            ? html`<span style=${{ ...serif(16), color: Papel.teal }}>✓</span>`
            : l.isCurrent
              ? html`<span class="hstack home-current">
                  <span class="home-current-dot" style=${{ background: Papel.verm }}></span>
                  <${MonoLabel} text=${`${l.chunksSettled}/${l.chunksTotal}`} color=${Papel.mute} size=${9} />
                </span>`
              : html`<${MonoLabel} text=${`${l.chunksKnown}/${l.chunksTotal}`} color=${Papel.faint} size=${9} />`}
        </button>`;
      })}
      <button type="button" class="plain" onClick=${() => engine.enter(scene.key)}>
        <${MonoLabel} text=${cta} color=${Papel.verm} style=${{ padding: "14px 0 0 20px" }} />
      </button>
      <${Rule} color=${Papel.hairline} style=${{ position: "absolute", left: 0, right: 0, bottom: 0 }} />
    </div>`;
  };

  /** A lesson made of whichever question types are ticked, one entry of each: for seeing how a type
   *  looks and behaves without working through a real lesson to reach it. */
  const testLesson = () => {
    const chosen = picked;
    const all = chosen.length === engine.testKinds.length;
    return html`<div class="home-block" ref=${testRef} id="test-lesson">
      <button type="button" class="plain stretch hstack baseline home-scene-header"
        aria-label=${`Test lesson, ${testOpen ? "open" : "closed"}`} onClick=${() => setTestOpen(!testOpen)}>
        <${SceneDot} fill="transparent" stroke=${Papel.teal} />
        <span style=${{ ...serif(30, { display: true }), letterSpacing: "-0.5px" }}>Test lesson</span>
        <${MonoLabel} text="preview" color=${Papel.mute} size=${9.5} />
        <span class="flex-spacer"></span>
        <${MonoLabel} text=${testOpen ? "Close" : "Open"} color=${Papel.mute} size=${9.5} />
      </button>
      ${testOpen && html`
        <div style=${{ ...serif(15, { italic: true }), color: Papel.mute, padding: "8px 0 0 20px" }}>Pick question types to see one of each. Nothing is recorded.</div>
        ${engine.testKinds.map((kind) => {
          const on = chosen.includes(kind.key);
          return html`<button key=${kind.key} type="button" class="plain stretch hstack baseline home-line"
            aria-label=${`${kind.label}, ${on ? "selected" : "not selected"}`} onClick=${() => toggle(kind.key)}>
            <span style=${{ ...serif(15), color: on ? Papel.teal : Papel.faint, width: "14px", flexShrink: 0 }}>${on ? "✓" : "·"}</span>
            <span class="home-kind-label" style=${{ ...serif(16), color: on ? Papel.ink : opacity(Papel.ink, 0.6) }}>${kind.label}</span>
            <span class="flex-spacer" style=${{ minWidth: "8px" }}></span>
            <span class="home-kind-note"><${FitLabel} text=${kind.note} color=${Papel.mute} size=${8.5} minScale=${0.8} /></span>
          </button>`;
        })}
        <div class="hstack" style=${{ gap: "24px", paddingLeft: "20px" }}>
          <button type="button" class="plain" disabled=${chosen.length === 0} onClick=${() => engine.startTest(chosen)}>
            <${MonoLabel} text=${chosen.length === 0 ? "Pick a type" : `Preview ${chosen.length} →`}
              color=${chosen.length === 0 ? Papel.faint : Papel.verm} style=${{ paddingTop: "14px" }} />
          </button>
          <button type="button" class="plain"
            onClick=${() => setTestPicked(all ? "" : engine.testKinds.map((k) => k.key).join(","))}>
            <${MonoLabel} text=${all ? "Clear" : "Select all"} color=${Papel.mute} style=${{ paddingTop: "14px" }} />
          </button>
        </div>`}
      <${Rule} color=${Papel.hairline} style=${{ position: "absolute", left: 0, right: 0, bottom: 0 }} />
    </div>`;
  };

  return html`<div class="page home">
    <${PageHeader} left="Habla" right="Almanac" leftAction=${() => {}} rightAction=${() => engine.show("almanac")} />
    <${MonoLabel} text="Choose a goal" color=${Papel.verm} style=${{ paddingTop: "30px" }} />
    <div style=${{ ...serif(34, { display: true }), ...tightLeading(), letterSpacing: "-0.8px", padding: "12px 0 24px" }}>What do you want to be able to do?</div>
    <${Rule} />
    <div class="papel-scroll page-scroll" ref=${scroller}>
      ${engine.scenes.map((scene) => (scene.lessons.length === 0 ? goalsScene(scene) : lessonScene(scene)))}
      ${engine.testKinds.length > 0 && testLesson()}
    </div>
    <div class="hstack" style=${{ gap: "24px", paddingBottom: "16px" }}>
      <${TextLink} title="Almanac" action=${() => engine.show("almanac")} />
      <${TextLink} title="Settings" action=${() => engine.show("settings")} />
      ${engine.testKinds.length > 0 && html`<${TextLink} title="Test lesson" color=${Papel.teal} action=${() => {
        // The test lesson sits under the scenes: this opens it and brings it into view
        setTestOpen(true);
        setTimeout(() => scrollToTop(scroller.current, testRef.current, 0.3), 60);
      }} />`}
    </div>
  </div>`;
}

// ───────── progress: an almanac page ─────────

/** Twenty printed ticks; the first few in teal. */
export function TickBar({ fraction }) {
  const n = 20;
  const filled = Math.round(Math.max(0, Math.min(1, fraction)) * n);
  const gap = 92 / n;
  const ticks = [];
  for (let i = 0; i < n; i++) {
    ticks.push(html`<rect key=${i} x=${i * gap} y="0" width=${i < filled ? 2 : 1} height="12" fill=${i < filled ? Papel.teal : Papel.faint} />`);
  }
  return html`<svg class="tickbar" width="92" height="12" viewBox="0 0 92 12" role="img"
    aria-label=${`${Math.trunc(fraction * 100)} percent`}>${ticks}</svg>`;
}

/** "9 Dec": the day, then the month's short name. */
function dayString(date) {
  const month = new Intl.DateTimeFormat(undefined, { month: "short" }).format(date);
  return `${date.getDate()} ${month}`;
}

const SLOT = /\{[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}]+\}/u;

export function AlmanacPage({ embedded = false }) {
  const scenes = engine.scenes;
  const known = scenes.reduce((n, s) => n + s.knownPhrases, 0);
  const total = scenes.reduce((n, s) => n + s.totalPhrases, 0);
  const due = scenes.reduce((n, s) => n + s.due, 0);

  const chunks = engine.lesson?.chunks;
  const slots = engine.lesson?.slots;
  const phrases = (chunks && typeof chunks === "object" && !Array.isArray(chunks) ? Object.entries(chunks) : [])
    .map(([id, c]) => {
      if (c?.track !== "prod_and_comp") return null;
      const p = c.fsrs_p ?? {}, k = c.fsrs_c ?? {};
      let text = typeof c.text_es === "string" ? c.text_es : "";
      let m;
      while ((m = SLOT.exec(text))) {
        const name = m[0].slice(1, -1);
        const v = slots?.[name]?.[0];
        text = text.slice(0, m.index) + (typeof v === "string" ? v : "…") + text.slice(m.index + m[0].length);
      }
      const int = (v) => (typeof v === "number" ? Math.trunc(v) : 0);
      return {
        id, text,
        score: Math.max(int(p.score), int(k.score)),
        due: p.due === true || k.due === true,
        reps: int(p.reps) + int(k.reps),
        tier: typeof c.tier === "string" ? c.tier : "",
      };
    })
    .filter((x) => x && x.reps > 0)
    .sort((a, b) => (a.score !== b.score ? b.score - a.score : a.text < b.text ? -1 : a.text > b.text ? 1 : 0));

  return html`<div class="page almanac" style=${{ padding: `0 ${embedded ? 12 : 28}px` }}>
    <${PageHeader} left="Almanac" right=${embedded ? dayString(new Date()) : "Done"} leftAction=${() => {}} rightAction=${() => engine.done()} />
    <div class="papel-scroll page-scroll">
      <div class="almanac-figures">
        <${Rule} style=${{ position: "absolute", left: 0, right: 0, top: 0 }} />
        <div class="almanac-figure">
          <${MonoLabel} text="Phrases known" color=${Papel.mute} />
          <div><span style=${serif(74, { weight: 300, display: true })}>${known}</span><span style=${{ ...serif(19, { italic: true }), color: Papel.mute }}> of ${total}</span></div>
        </div>
        <div class="almanac-divider" style=${{ background: Papel.ink }}></div>
        <div class="almanac-figure" style=${{ paddingLeft: "18px" }}>
          <${MonoLabel} text="Due today" color=${Papel.mute} />
          <div style=${serif(74, { weight: 300, display: true })}>${due}</div>
        </div>
        <${Rule} style=${{ position: "absolute", left: 0, right: 0, bottom: 0 }} />
      </div>

      <div class="hstack almanac-head" style=${{ padding: "30px 0 8px" }}>
        <${MonoLabel} text="Scene" color=${Papel.mute} size=${9} />
        <span class="flex-spacer"></span>
        <span class="col" style=${{ width: "62px" }}><${MonoLabel} text="Known" color=${Papel.mute} size=${9} /></span>
        <span class="col" style=${{ width: "92px" }}><${MonoLabel} text="Share" color=${Papel.mute} size=${9} /></span>
        <span class="col end" style=${{ width: "34px" }}><${MonoLabel} text="%" color=${Papel.mute} size=${9} /></span>
      </div>
      <${Rule} />
      ${scenes.map((scene) => {
        const share = scene.totalPhrases > 0 ? scene.knownPhrases / scene.totalPhrases : 0;
        return html`<div key=${scene.key} class="hstack almanac-row" style=${{ padding: "8px 0" }}>
          <span class="one-line" style=${serif(18)}>${scene.name}</span>
          <span class="flex-spacer"></span>
          <span class="col" style=${{ width: "62px" }}><span style=${serif(18)}>${scene.knownPhrases}</span><span style=${{ ...serif(12), color: Papel.mute }}>/${scene.totalPhrases}</span></span>
          <${TickBar} fraction=${share} />
          <span class="col end" style=${{ ...serif(18), width: "34px" }}>${Math.round(share * 100)}</span>
          <${Rule} color=${Papel.hairline} style=${{ position: "absolute", left: 0, right: 0, bottom: 0 }} />
        </div>`;
      })}

      ${phrases.length > 0 && html`
        <div class="hstack almanac-head" style=${{ padding: "34px 0 8px" }}>
          <${MonoLabel} text=${"Memory strength · " + engine.sceneName} color=${Papel.mute} size=${9} />
          <span class="flex-spacer"></span>
          <${MonoLabel} text="%" color=${Papel.mute} size=${9} />
        </div>
        <${Rule} />
        ${phrases.map((phrase) => html`<div key=${phrase.id} class="hstack almanac-row" style=${{ padding: "7px 0" }}>
          <span class="one-line" style=${serif(16)}>${phrase.text}</span>
          ${phrase.due && html`<${MonoLabel} text="Due" color=${Papel.verm} size=${8.5} />`}
          ${phrase.tier !== "" && html`<${MonoLabel} text=${phrase.tier} color=${Papel.faint} size=${8.5} />`}
          <span class="flex-spacer" style=${{ minWidth: "8px" }}></span>
          <${TickBar} fraction=${phrase.score / 100} />
          <span class="col end" style=${{ ...serif(16), width: "34px" }}>${phrase.score}</span>
          <${Rule} color=${Papel.hairline} style=${{ position: "absolute", left: 0, right: 0, bottom: 0 }} />
        </div>`)}`}
      <div style=${{ height: "30px" }}></div>
    </div>
  </div>`;
}

// ───────── settings ─────────

/** A zip archive of `entries` ([{ name, data: Uint8Array }]), stored without compression. */
function zip(entries) {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  const crc32 = (d) => {
    let c = 0xffffffff;
    for (let i = 0; i < d.length; i++) c = table[(c ^ d[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const now = new Date();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const enc = new TextEncoder();
  const parts = [], central = [];
  let offset = 0;
  for (const e of entries) {
    const name = enc.encode(e.name);
    const crc = crc32(e.data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true);
    local.setUint16(8, 0, true);
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, e.data.length, true);
    local.setUint32(22, e.data.length, true);
    local.setUint16(26, name.length, true);
    parts.push(new Uint8Array(local.buffer), name, e.data);
    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true);
    cd.setUint16(6, 20, true);
    cd.setUint16(8, 0x0800, true);
    cd.setUint16(12, time, true);
    cd.setUint16(14, date, true);
    cd.setUint32(16, crc, true);
    cd.setUint32(20, e.data.length, true);
    cd.setUint32(24, e.data.length, true);
    cd.setUint16(28, name.length, true);
    cd.setUint32(42, offset, true);
    central.push(new Uint8Array(cd.buffer), name);
    offset += 30 + name.length + e.data.length;
  }
  const size = central.reduce((n, p) => n + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, size, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: "application/zip" });
}

/** Hand the zip to the share sheet, or save it where the browser has none. */
async function shareFile(file) {
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return;
    } catch (e) {
      if (e?.name === "AbortError") return;
    }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** The reset confirmation: an action sheet on a phone, an alert on a wide window. */
function ConfirmDialog({ show, wide, title, message, confirm, onConfirm, onCancel }) {
  useEffect(() => {
    if (!show) return;
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [show]);
  return html`<${Presence} show=${show} enter="fade-in" exit="fade-out" ms=${wide ? 200 : 300}>
    <div class=${"confirm" + (wide ? " wide" : "")} onClick=${(e) => { if (e.target === e.currentTarget) onCancel(); }}>
      <div class="confirm-sheet" role="alertdialog" aria-modal="true" aria-label=${title}>
        <div class="confirm-text">
          <div style=${{ ...serif(17), textAlign: wide ? "left" : "center" }}>${title}</div>
          <div style=${{ ...serif(14, { italic: true }), color: Papel.mute, textAlign: wide ? "left" : "center" }}>${message}</div>
        </div>
        <${Rule} color=${Papel.hairline} />
        <div class="confirm-actions">
          <button type="button" class="plain confirm-button" onClick=${onConfirm}><${MonoLabel} text=${confirm} color=${Papel.verm} size=${11.5} /></button>
          ${!wide && html`<${Rule} color=${Papel.hairline} />`}
          <button type="button" class="plain confirm-button" onClick=${onCancel}><${MonoLabel} text="Cancel" size=${11.5} /></button>
        </div>
      </div>
    </div>
  <//>`;
}

/** The steering slider: 0…20 in steps of 0.5, saved when let go. */
function Slider({ value, min, max, step, onInput, onCommit }) {
  const fill = ((value - min) / (max - min)) * 100;
  return html`<input type="range" class="papel-slider papel-control" min=${min} max=${max} step=${step} value=${value}
    style=${{ "--fill": `${fill}%` }}
    onInput=${(e) => onInput(Number(e.currentTarget.value))}
    onChange=${(e) => onCommit(Number(e.currentTarget.value))} />`;
}

export function SettingsPage({ embedded = false }) {
  const [address, setAddress] = useState(() => API.server);
  const [margin, setMargin] = useState(6.0);
  const [confirmReset, setConfirmReset] = useState(false);
  const [note, setNote] = useState("");
  /** The zip of recorded sessions made for the share sheet (phone). */
  const [exportFile, setExportFile] = useState(null);
  const [exportNote, setExportNote] = useState("");
  const wide = embedded;

  useEffect(() => {
    const m = engine.settings?.asr_margin;
    setMargin(typeof m === "number" ? m : 6.0);
  }, []);

  /** Session replay: the recorded sessions as one zip, to send to a computer (its replay page opens
   *  the unzipped folder with "Open…"). */
  const prepareExport = async () => {
    setExportNote("Preparing…");
    let made = null;
    try {
      const files = Backend.files;
      const root = Backend.sessionsDirectory ?? "sessions/";
      const folders = files ? await SessionLog.folders(files, root) : [];
      if (folders.length > 0) {
        const entries = [];
        for (const folder of folders) {
          for (const path of await files.list(folder)) {
            const data = await files.read(path);
            if (data) entries.push({ name: path, data });
          }
        }
        if (entries.length > 0) made = new File([zip(entries)], "Habla-sessions.zip", { type: "application/zip" });
      }
    } catch (e) {
      console.error(e);
      made = null;
    }
    setExportFile(made);
    setExportNote(made == null ? "No sessions recorded yet." : "");
  };

  const asr = engine.status?.asr ?? {};
  const settings = engine.settings ?? {};
  const str = (v) => (typeof v === "string" ? v : null);
  const bool = (v) => (typeof v === "boolean" ? v : null);

  /** How hard an entry may be. It follows how the learner is doing; the setting chooses the success rate it aims for. */
  const challengeNote = (() => {
    const aim = { gentle: 90, stretch: 75 }[str(settings.challenge) ?? ""] ?? 82;
    const level = typeof settings.budget_p === "number" ? settings.budget_p : 4;
    return `Entries get longer as you get them right, aiming for about ${aim} in 100 right first time. Now at level ${level.toFixed(1)}.`;
  })();

  const paceNote = (() => {
    const cap = { gentle: 4, quick: 8 }[str(settings.pace) ?? ""] ?? 6;
    return `How many new phrases you learn at once: up to ${cap}. A new one arrives when another has settled.`;
  })();

  const save = (patch) => { engine.saveSettings(patch); };

  const row = (title, detail, control) => html`<div class="settings-row">
    <div style=${serif(20)}>${title}</div>
    ${detail !== "" && html`<div style=${{ ...serif(14, { italic: true }), color: Papel.mute }}>${detail}</div>`}
    ${control}
    <${Rule} color=${Papel.hairline} style=${{ position: "absolute", left: 0, right: 0, bottom: 0 }} />
  </div>`;

  const option = (label, selected, action, { color, size, disabled = false } = {}) => html`<button type="button"
    class="plain settings-option" disabled=${disabled} aria-pressed=${selected} onClick=${action}>
    <${MonoLabel} text=${label} color=${color ?? (selected ? Papel.ink : Papel.faint)} size=${size ?? 10.5}
      style=${{ paddingBottom: "3px", background: selected ? `linear-gradient(${Papel.verm}, ${Papel.verm}) left bottom / 100% 1px no-repeat` : "none" }} />
  </button>`;

  const toggle = (on, action) => html`<div class="hstack" style=${{ gap: "18px" }}>
    ${[true, false].map((value) => option(value ? "On" : "Off", on === value, () => action(value)))}
  </div>`;

  const choice = (labels, order, current, action) => html`<div class="hstack" style=${{ gap: "18px" }}>
    ${order.map((key) => option(labels[key] ?? key, current === key, () => action(key)))}
  </div>`;

  const available = Array.isArray(asr.available) ? asr.available : [];
  const variants = Stage.variants ?? [];
  const variant = Stage.shared.variant;

  return html`<div class="page settings" style=${{ padding: `0 ${embedded ? 12 : 28}px` }}>
    <${PageHeader} left="Settings" right="Done" leftAction=${() => {}} rightAction=${() => engine.done()} />
    <div class="papel-scroll page-scroll">
      ${row("Cloud service", "Grading and conversations run here. Speech recognition and your progress stay on this device.", html`
        <div class="hstack stretch" style=${{ gap: "14px" }}>
          <input class="settings-field" type="url" value=${address} placeholder=${API.defaultServer || location.origin} style=${mono(14, "regular")}
            autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck=${false} inputmode="url"
            onInput=${(e) => setAddress(e.currentTarget.value)} />
          <${TextLink} title="Connect" color=${Papel.verm} action=${() => {
            API.server = address;
            engine.boot();
          }} />
        </div>`)}

      ${row("Speech recognition", note === "" ? "Only one model is kept in memory." : note, html`
        <div class="hstack" style=${{ gap: "18px" }}>
          ${available.map((e, i) => {
            const key = str(e?.key) ?? "";
            const current = key === str(asr.key);
            const label = str(e?.label) ?? key;
            return html`<span key=${i}>${option(label, current, async () => {
              if (current) return;
              setNote(`Loading ${label}…`);
              await engine.saveSettings({ asr_engine: key });
              setNote("");
            }, { color: current ? Papel.ink : Papel.mute, size: 9.5, disabled: !(bool(e?.installed) ?? false) })}</span>`;
          })}
        </div>`)}

      ${row("Steering", "How far recognition leans toward the answer it expects. 0 is off; 6 is balanced.", html`
        <div class="hstack stretch" style=${{ gap: "14px" }}>
          <${Slider} value=${margin} min=${0} max=${20} step=${0.5} onInput=${setMargin}
            onCommit=${(v) => { setMargin(v); save({ asr_margin: v }); }} />
          <span style=${{ ...mono(13), width: "40px", textAlign: "right", flexShrink: 0 }}>${margin.toFixed(1)}</span>
        </div>`)}

      ${row("Language lock", "Keep the transcript in the language the entry expects.",
        toggle(bool(settings.asr_lang_lock) ?? true, (on) => save({ asr_lang_lock: on })))}

      ${row("Challenge", challengeNote,
        choice({ gentle: "Gentle", steady: "Steady", stretch: "Stretch" }, ["gentle", "steady", "stretch"],
          str(settings.challenge) ?? "steady", (key) => save({ challenge: key })))}

      ${row("First practice", "How many times a new phrase is practised on its own before it only appears in full sentences and exchanges. Automatic is once, and twice while you are getting fewer than about nine in ten right.",
        choice({ auto: "Automatic", one: "Once", two: "Twice" }, ["auto", "one", "two"],
          str(settings.solo_practice) ?? "auto", (key) => save({ solo_practice: key })))}

      ${row("Listening", "Lines well within your reach are spoken quicker, with the sounds of the café behind them. Replays and repeats are always clear.",
        choice({ adaptive: "Real-world", clear: "Clear audio" }, ["adaptive", "clear"],
          str(settings.listening) ?? "adaptive", (key) => save({ listening: key })))}

      ${row("New material", paceNote,
        choice({ gentle: "A few", steady: "Steady", quick: "Plenty" }, ["gentle", "steady", "quick"],
          str(settings.pace) ?? "steady", (key) => save({ pace: key })))}

      ${row("New phrases first", "See and hear each new phrase (and say the ones you will use) before any entry uses it.",
        toggle(str(settings.explainer_new) !== "after", (on) => save({ explainer_new: on ? "before" : "after" })))}

      ${row("Characters", variant?.note ?? "",
        choice(Object.fromEntries(variants.map((v) => [v.id, v.label])), variants.map((v) => v.id), variant?.id,
          (key) => Stage.shared.setVariant(key)))}

      ${row("Light", "Raised puts a warmer key light higher and more to the side: the skin prints as skin, and the nose shows its bridge and the shadow under its tip.",
        choice({ original: "Original", raised: "Raised" }, ["original", "raised"], Stage.shared.light,
          (key) => Stage.shared.setLight(key)))}

      ${row("Try the acting", "Play each state on the plate to compare the studies.", html`
        <div class="vstack" style=${{ gap: "4px", alignSelf: "stretch" }}>
          ${choice({ marta: "Marta", julio: "Julio", carmen: "Carmen" }, ["marta", "julio", "carmen"], Stage.shared.characterKey,
            (key) => Stage.shared.setCharacter(key))}
          <div class="hstack" style=${{ gap: "18px", maxWidth: "100%" }}>
            ${[["talk", "Talk"], ["listen", "Listen"], ["right", "Right"], ["missed", "Missed"], ["think", "Think"], ["idle", "Idle"]].map(
              ([key, label]) => html`<button key=${key} type="button" class="plain settings-act" onClick=${() => Stage.shared.preview(key)}>
                <${MonoLabel} text=${label} color=${Papel.verm} />
              </button>`)}
          </div>
        </div>`)}

      ${row("Session replay",
        `Each practice session is recorded on this device: what was asked and why, your recording, and how it was graded. The last ${SessionLog.keep} sessions are kept; nothing is sent anywhere.`
          + (exportNote === "" ? "" : " " + exportNote), html`
        <div class="hstack" style=${{ gap: "22px" }}>
          ${toggle(bool(settings.session_replay) ?? true, (on) => save({ session_replay: on }))}
          ${wide
            ? html`<${TextLink} title="Open replay" color=${Papel.verm} action=${() => engine.openReplay()} />`
            : exportFile
              ? html`<button type="button" class="plain" onClick=${() => shareFile(exportFile)}>
                  <${MonoLabel} text="Share Habla-sessions.zip" color=${Papel.verm} size=${11.5}
                    style=${{ paddingBottom: "4px", background: `linear-gradient(${Papel.verm}, ${Papel.verm}) left bottom / 100% 1px no-repeat` }} />
                </button>`
              : html`<${TextLink} title="Export sessions" color=${Papel.verm} action=${prepareExport} />`}
        </div>`)}

      ${row("Progress", "", html`<${TextLink} title="Reset all progress" color=${Papel.verm} action=${() => setConfirmReset(true)} />`)}

      ${wide && html`<div style=${{ paddingTop: "8px" }}><${TextLink} title="Session replay" action=${() => engine.openReplay()} /></div>`}
      <div style=${{ height: "30px" }}></div>
    </div>
    <${ConfirmDialog} show=${confirmReset} wide=${wide}
      title="Reset all progress in every scene?"
      message="This clears every phrase’s memory strength and cannot be undone."
      confirm="Reset"
      onConfirm=${() => { setConfirmReset(false); engine.resetProgress(); }}
      onCancel=${() => setConfirmReset(false)} />
  </div>`;
}

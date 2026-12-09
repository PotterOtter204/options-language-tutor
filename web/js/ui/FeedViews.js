import { html, useState, useEffect, useLayoutEffect, useRef, useMemo } from "../../vendor/preact-htm.js";
import { engine, LessonInfo } from "../Engine.js";
import { plain } from "../API.js";
import { Papel, opacity, serif, mono, tightLeading, MonoLabel, Rule, TextLink, StampMark } from "./Theme.js";

// Characters (grapheme clusters), not UTF-16 units: phrases hold accents and the odd emoji.
const graphemes = typeof Intl !== "undefined" && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
const count = (s) => {
  const t = s ?? "";
  if (!graphemes) return [...t].length;
  let n = 0;
  for (const _ of graphemes.segment(t)) n++;
  return n;
};
const words = (s) => (s ?? "").split(" ").filter((w) => w.length > 0);
const px = (n) => `${n}px`;
/** `Text.lineSpacing(n)` on a mono face: the face's own line height plus n. */
const monoSpacing = (size, spacing) => ({ lineHeight: px(size * 1.3 + spacing) });
const ink78 = opacity(Papel.ink, 0.78);

/** Wall-clock phase for a repeating CSS animation, so it ticks like a periodic timeline does. */
function phaseDelay(period, offset = 0) {
  const t = Date.now() / 1000 - offset;
  return `${-(((t % period) + period) % period)}s`;
}

/** Text only a screen reader reads (an accessibility label over a visual that says it differently). */
function Spoken({ text }) {
  return html`<span class="feed-sr">${text}</span>`;
}

/** Gives the button inside (a TextLink) an accessibility label of its own. */
function Labelled({ label, children, class: cls = "" }) {
  const ref = useRef(null);
  useEffect(() => {
    const b = ref.current?.querySelector("button");
    if (b) b.setAttribute("aria-label", label);
  });
  return html`<div ref=${ref} class=${"feed-labelled " + cls}>${children}</div>`;
}

/** The feed: the current entry set large, what follows listed like a contents page, and the mic. */
export function FeedPage({ wide, plateSpace = 0 }) {
  // On a wide window the plate has its own page, so entries never make room for it here.
  // plateSpace: height the plate takes at the top of a phone page, below the status bar.
  const onPlate = plateSpace > 0;
  const card = engine.card ?? { kind: "loading" };

  let header;
  if (onPlate) {
    header = html`<div class="feed-plate-space" style=${{ height: px(plateSpace) }}></div>`;
  } else if (engine.previewing) {
    header = html`<${PageHeader} left=${engine.feedTitle + (wide ? "" : " ▾")} right="Nothing recorded"
      leftAction=${() => engine.show("home")} />`;
  } else if ((engine.lessons ?? []).length === 0) {
    header = html`<${PageHeader} left=${engine.sceneName + (wide ? "" : " ▾")} right=${`${engine.dueCount} due`}
      leftAction=${() => engine.show("home")} rightAction=${() => engine.show("almanac")} />`;
  } else {
    header = html`<${FeedHeader} wide=${wide} />`;
  }

  let body = null;
  switch (card.kind) {
    case "loading": body = null; break;
    case "failed": body = html`<${FailedView} message=${card.value} />`; break;
    case "intro": body = html`<${IntroView} intro=${card.value} />`; break;
    case "drill":
      body = card.value.onStage
        ? html`<${CharacterDrillView} drill=${card.value} wide=${wide} />`
        : html`<${RecallView} drill=${card.value} />`;
      break;
    case "offer": body = html`<${OfferView} offer=${card.value} />`; break;
    case "role": body = html`<${RoleView} role=${card.value} />`; break;
    case "miniRoleplay": body = html`<${MiniRoleplayView} mini=${card.value} wide=${wide} />`; break;
    case "comprehension": body = html`<${ComprehensionView} comp=${card.value} underPlate=${onPlate} />`; break;
    case "lessonDone": body = html`<${LessonDoneView} done=${card.value} />`; break;
    case "roleDone": body = html`<${RoleDoneView} title=${card.title} phrases=${card.phrases ?? []} />`; break;
    case "practiseFirst": body = html`<${PractiseFirstView} phrases=${card.value ?? []} />`; break;
    case "testDone": body = html`<${TestDoneView} />`; break;
    case "fin": body = html`<${FinView} />`; break;
  }

  const hints = engine.currentHints ?? [];
  return html`<div class=${"feed-page" + (wide ? " feed-wide" : "")}>
    ${header}
    <div class="feed-card papel-scroll">${body}</div>
    ${engine.mic === "listening" && engine.hintLevel < 2 && hints.length > 0 && html`
      <div class="feed-hint-link">
        <${TextLink} title=${engine.hintLevel === 0 ? "Hint" : "Show answer"} color=${Papel.mute} action=${() => engine.hintTapped()} />
      </div>`}
    ${engine.showsDock && html`<div class="feed-dock-wrap"><${Dock} /></div>`}
  </div>`;
}

export function PageHeader({ left, right, leftAction = () => {}, rightAction = () => {} }) {
  return html`<div class="feed-head">
    <button type="button" class="plain feed-head-btn" onClick=${() => leftAction()}><${MonoLabel} text=${left} /></button>
    <div class="feed-spacer"></div>
    <button type="button" class="plain feed-head-btn" onClick=${() => rightAction()}><${MonoLabel} text=${right} color=${Papel.mute} /></button>
  </div>`;
}

/** The feed's running head in a scene with lessons: the scene, then the lesson (a menu of the
 *  unit's lessons), then what is due. */
export function FeedHeader({ wide }) {
  const [open, setOpen] = useState(false);
  const menu = useRef(null);
  const lessons = engine.lessons ?? [];
  const openIDs = LessonInfo.openIDs(lessons);
  const isOpen = (id) => (openIDs.has ? openIDs.has(id) : openIDs.includes(id));

  useEffect(() => {
    if (!open) return;
    const away = (e) => { if (!menu.current?.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); } };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", esc, true);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("keydown", esc, true);
    };
  }, [open]);

  const pick = (fn) => () => { setOpen(false); fn(); };
  const activeId = engine.activeLesson?.id;

  return html`<div class="feed-head feed-head-lessons">
    <button type="button" class="plain feed-head-btn" onClick=${() => engine.show("home")}>
      <${MonoLabel} text=${engine.sceneName + (wide ? "" : " ▾")} />
    </button>
    <div class="feed-menu" ref=${menu}>
      <button type="button" class="plain feed-head-btn" aria-label="Choose a lesson" aria-haspopup="menu" aria-expanded=${open}
        onClick=${() => setOpen(!open)}>
        <${MonoLabel} text=${"· " + engine.lessonBadge} color=${Papel.verm} />
      </button>
      ${open && html`<div class="feed-menu-list" role="menu">
        ${lessons.map((l) => html`<button type="button" role="menuitem" key=${l.id} class="feed-menu-item"
            disabled=${!isOpen(l.id)} onClick=${pick(() => engine.selectLesson(l.id))}>
            ${`${l.number}. ${l.title}` + (l.isCompleted ? "  ✓" : l.id === activeId ? "  ●" : "")}
          </button>`)}
        ${engine.selectedLessonId != null && html`
          <div class="feed-menu-divider" role="separator"></div>
          <button type="button" role="menuitem" class="feed-menu-item" onClick=${pick(() => engine.selectLesson(null))}>Back to my lesson</button>`}
      </div>`}
    </div>
    <div class="feed-spacer"></div>
    <button type="button" class="plain feed-head-btn" onClick=${() => engine.show("almanac")}>
      <${MonoLabel} text=${`${engine.dueCount} due`} color=${Papel.mute} />
    </button>
  </div>`;
}

function EntryLabel({ kind }) {
  return html`<${MonoLabel} text=${`No. ${engine.number} — ${kind}`} color=${Papel.verm} style=${{ paddingTop: px(34) }} />`;
}

/** What the recogniser has heard so far, with a caret while it is still listening. */
export function LiveLine({ label = "Hearing", size = 16 }) {
  // The caret blinks on the wall clock's half seconds, like a periodic timeline
  const caret = engine.mic === "listening" && !engine.liveSettled;
  const delay = useMemo(() => phaseDelay(1), [caret]);
  return html`<div class="feed-live">
    <${MonoLabel} text=${label} color=${Papel.mute} />
    <div class="feed-live-text" style=${{ ...mono(size, "regular"), ...monoSpacing(size, 4) }}>${(engine.liveText ?? "").toLowerCase()}${caret && html`<span class="feed-caret" style=${{ animationDelay: delay }}>▏</span>`}</div>
  </div>`;
}

/** Whether HintLines has anything to print yet (it takes no room, padding included, until then). */
const hintsShown = (hints) => (hints ?? []).length > 0 && engine.hintLevel > 0;

function headline(text, large = 46) {
  const n = count(text);
  return n > 46 ? large * 0.62 : n > 26 ? large * 0.78 : large;
}

/** The help the learner has asked for so far on this entry.
 *  listen: the answer is in English (listening): the nudge is the Spanish line, the answer set in
 *  italic. Otherwise the nudge is the shape of the Spanish answer, set in mono.
 *  lead: an English pointer shown with the first hint (mini-roleplay turns).
 *  Given `drill`, the hints, `listen` and `lead` come from the drill card. */
export function HintLines({ hints, listen, lead = "", drill }) {
  if (drill) {
    hints = drill.hints;
    listen = drill.type === "listen" || drill.type === "hear_check";
    lead = drill.hintLead ?? "";
  }
  const shown = (hints ?? []).slice(0, Math.max(0, engine.hintLevel));
  if (shown.length === 0) return null;
  return html`<div class="feed-hints">
    <${MonoLabel} text=${engine.hintLevel === 1 ? "Hint · counts half" : "Answer shown · not counted"} color=${Papel.teal} size=${9.5} />
    ${lead && html`<div style=${{ ...serif(16, { italic: true }), color: Papel.mute }}>${lead}</div>`}
    ${shown.map((text, i) => !listen && i === 0
      ? html`<div key=${i} style=${{ ...mono(15, "regular"), ...monoSpacing(15, 5) }}>${text}</div>`
      : html`<div key=${i} style=${{ ...serif(21, { italic: listen && i === 1 }), color: i === 1 ? Papel.teal : Papel.ink }}>${text}</div>`)}
  </div>`;
}

// MARK: - new phrase

export function IntroView({ intro }) {
  // Words take ink as they are heard.
  const ws = words(intro.phrase);
  let reached = ws.length;
  if (intro.status === "saying") {
    const heard = words(plain(engine.liveText ?? ""));
    let at = 0;
    reached = 0;
    for (let i = 0; i < ws.length; i++) {
      const p = plain(ws[i]);
      if (p.length === 0) continue;
      const hit = heard.indexOf(p, at);
      if (hit < 0) break;
      at = hit + 1;
      reached = i + 1;
    }
  }
  const size = headline(intro.phrase);
  return html`<div class="feed-view">
    <${EntryLabel} kind=${intro.listenOnly ? "New phrase · to recognise" : "New phrase"} />
    <div class="feed-inked" style=${{ ...serif(size, { display: true }), ...tightLeading(), letterSpacing: px(-1), paddingTop: px(16) }}>
      ${ws.map((w, i) => html`<span key=${i} class="feed-word" style=${{ color: i < reached ? Papel.ink : Papel.faint }}>${i === 0 ? w : " " + w}</span>`)}
    </div>
    <div class="feed-short-rule" style=${{ paddingTop: px(22), paddingBottom: px(16) }}><${Rule} /></div>
    <div style=${{ ...serif(19, { italic: true }), color: Papel.mute }}>${intro.english}</div>
    ${intro.note && html`<div style=${{ ...serif(14), color: Papel.mute, paddingTop: px(10) }}>${intro.note}</div>`}
    ${intro.status === "saying"
      ? html`<div style=${{ paddingTop: px(30) }}><${LiveLine} /></div>`
      : intro.status === "again"
        ? html`<${MonoLabel} text="Listen once more" color=${Papel.verm} style=${{ paddingTop: px(30) }} />`
        : intro.listenOnly
          ? html`<${MonoLabel} text="Just listen · you will hear this, not say it" color=${Papel.mute} style=${{ paddingTop: px(30) }} />`
          : null}
    ${intro.status === "right" && html`<div class="feed-stamp" style=${{ top: px(18) }}><${StampMark} text="Right" color=${Papel.teal} /></div>`}
  </div>`;
}

// MARK: - recall

/** What was said, with the words that are not in the model line struck through. */
function proofread(said, model) {
  const wanted = new Set(words(plain(model)));
  return words(said).map((w, i) => {
    const text = i === 0 ? w : " " + w;
    return wanted.has(plain(w))
      ? html`<span key=${i}>${text}</span>`
      : html`<span key=${i} class="feed-struck" style=${{ color: Papel.verm }}>${text}</span>`;
  });
}

function StampOverlay({ stamp, top }) {
  let mark = null;
  switch (stamp) {
    case "right": mark = html`<${StampMark} text="Right" color=${Papel.teal} />`; break;
    case "almost": mark = html`<${StampMark} text="Almost" color=${Papel.ink} angle=${-4} />`; break;
    case "missed": mark = html`<${StampMark} text="Missed" color=${Papel.verm} angle=${5} />`; break;
  }
  if (!mark) return null;
  // Keyed by the stamp, so a new one lands rather than turning into the old
  return html`<div class="feed-stamp" key=${stamp} style=${{ top: px(top) }}>${mark}</div>`;
}

export function RecallView({ drill }) {
  const said = drill.said ?? "";
  return html`<div class="feed-view">
    <${EntryLabel} kind=${drill.header ?? "Recall"} />
    ${drill.stateCard
      // The plan as tags when there is one: never a sentence to translate word for word
      ? html`<div style=${{ paddingTop: px(14) }}><${StateCardView} stateCard=${drill.stateCard} compact=${drill.answer != null} /></div>`
      : html`<div style=${{ ...serif(24, { italic: true }), ...tightLeading(0.98), paddingTop: px(14) }}>${drill.prompt}</div>`}

    ${drill.title != null && html`<${MonoLabel} text=${drill.title} color=${Papel.verm} style=${{ paddingTop: px(22) }} />`}

    ${drill.stamp != null && drill.stamp !== "right" && said.length > 0 && drill.answer != null && html`
      <div style=${{ ...serif(21), color: Papel.mute, paddingTop: px(14) }}>${proofread(said, drill.answer)}</div>`}
    ${drill.answer != null
      ? html`
        <div class="feed-short-rule" style=${{ paddingTop: px(20), paddingBottom: px(16) }}><${Rule} /></div>
        ${drill.stamp !== "right" && html`<${MonoLabel} text="Model" color=${Papel.mute} style=${{ paddingBottom: px(10) }} />`}
        <div style=${{ ...serif(headline(drill.answer, 42), { display: true }), ...tightLeading(), letterSpacing: px(-0.9) }}>${drill.answer}</div>
        ${drill.stamp === "right" && html`<div style=${{ paddingTop: px(24) }}><${LiveLine} label="You said" /></div>`}`
      : drill.title == null && engine.mic !== "hidden"
        ? html`
          ${hintsShown(drill.hints) && html`<div style=${{ paddingTop: px(22) }}><${HintLines} drill=${drill} /></div>`}
          <div style=${{ paddingTop: px(26) }}><${LiveLine} /></div>`
        : null}
    <${StampOverlay} stamp=${drill.stamp} top=${18} />
  </div>`;
}

// MARK: - with the character

export function CharacterDrillView({ drill, wide }) {
  const header = drill.header ?? (drill.type === "listen" ? "Listen · in English" : "Reply · in Spanish");
  const said = drill.said ?? "";
  const cast = engine.cast?.name ?? "";

  let body;
  if (drill.answer != null) {
    const answer = drill.answer;
    body = html`
      ${drill.title != null && html`<${MonoLabel} text=${drill.title} color=${Papel.verm} style=${{ paddingTop: px(14) }} />`}
      ${drill.misheard && drill.cueEs != null && html`
        <div style=${{ paddingTop: px(12) }}><${CueLines} es=${drill.cueEs} en=${drill.cueEn} name=${cast} prominent=${true} /></div>
        <${MonoLabel} text="You could say" color=${Papel.mute} size=${9.5} style=${{ paddingTop: px(16) }} />`}
      <div style=${{ ...serif(headline(answer, wide ? 38 : 31), { display: true }), ...tightLeading(0.98), letterSpacing: px(-0.6),
        paddingTop: px(drill.stamp == null ? 10 : (drill.misheard ? 8 : 26)) }}>${answer}</div>
      ${drill.gloss != null && html`<div style=${{ ...serif(18, { italic: true }), color: Papel.mute, paddingTop: px(8) }}>${drill.gloss}</div>`}
      ${said.length > 0 && drill.stamp !== "right" && html`
        <${MonoLabel} text="You said" color=${Papel.mute} style=${{ paddingTop: px(18) }} />
        <div style=${{ ...mono(15, "regular"), paddingTop: px(8) }}>${said.toLowerCase()}</div>`}
      ${drill.coupled && !drill.misheard && drill.cueEs != null && html`
        ${drill.understood && drill.stamp !== "right" && html`<${MonoLabel} text="Understood ✓" color=${Papel.teal} size=${9.5} style=${{ paddingTop: px(16) }} />`}
        <div style=${{ paddingTop: px(12) }}><${CueLines} es=${drill.cueEs} en=${drill.cueEn} name=${cast} prominent=${false} /></div>`}`;
  } else if (drill.coupled || (drill.stateCard != null && drill.title == null)) {
    // Rung 2: the plan is the prompt; the English of the answer is never printed before it is given
    body = html`
      ${drill.title != null && html`<div style=${{ ...serif(wide ? 30 : 25, { italic: true }), ...tightLeading(0.98), paddingTop: px(10) }}>${drill.title}</div>`}
      ${drill.stateCard != null
        ? html`
          ${drill.title == null && (drill.instruction ?? "").length > 0 && html`
            <div style=${{ ...serif(wide ? 24 : 20, { italic: true }), ...tightLeading(0.98), paddingTop: px(10) }}>${drill.instruction}</div>`}
          <div style=${{ paddingTop: px(12) }}><${StateCardView} stateCard=${drill.stateCard} compact=${!wide} /></div>`
        : (drill.prompt ?? "").length > 0
          ? html`<div style=${{ ...serif(wide ? 30 : 25, { italic: true }), ...tightLeading(0.98), paddingTop: px(10) }}>${drill.prompt}</div>`
          : null}
      ${drill.title == null && engine.mic !== "hidden" && html`
        ${hintsShown(drill.hints) && html`<div style=${{ paddingTop: px(12) }}><${HintLines} drill=${drill} /></div>`}
        <div style=${{ paddingTop: px(wide ? 22 : 14) }}><${LiveLine} size=${wide ? 18 : 15} /></div>`}`;
  } else {
    body = html`
      <div style=${{ ...serif(wide ? 30 : 25, { italic: true }), ...tightLeading(0.98), paddingTop: px(10) }}>${drill.title ?? drill.prompt}</div>
      ${drill.title == null && engine.mic !== "hidden" && html`
        ${hintsShown(drill.hints) && html`<div style=${{ paddingTop: px(12) }}><${HintLines} drill=${drill} /></div>`}
        <div style=${{ paddingTop: px(wide ? 26 : 16) }}><${LiveLine} size=${wide ? 18 : 15} /></div>`}`;
  }

  return html`<div class="feed-view">
    ${wide
      ? html`<${EntryLabel} kind=${header} />`
      : html`<div class="feed-row-baseline" style=${{ paddingTop: px(18) }}>
          <${MonoLabel} text=${drill.speaker ?? cast} color=${Papel.verm} />
          <div class="feed-spacer" style=${{ minWidth: px(8) }}></div>
          ${drill.header != null && html`<${MonoLabel} text=${header} color=${Papel.mute} size=${9.5} />`}
        </div>`}
    ${drill.answer == null && drill.conditions != null && html`<div style=${{ paddingTop: px(6) }}><${ConditionsTag} text=${drill.conditions} /></div>`}
    ${body}
    <${StampOverlay} stamp=${drill.stamp} top=${wide ? 18 : 8} />
  </div>`;
}

/** What the character said on a Rung 2 entry, printed after the answer: set large after a
 *  comprehension miss, small and muted as a confirmation otherwise. */
function CueLines({ es, en, name, prominent }) {
  return html`<div class=${"feed-cue" + (prominent ? " feed-cue-prominent" : "")} style=${{ gap: px(prominent ? 4 : 2) }}>
    <${MonoLabel} text=${name + " said"} color=${Papel.mute} size=${9} />
    <div style=${{ ...serif(prominent ? 22 : 15, { display: prominent }), ...tightLeading(), color: prominent ? Papel.ink : Papel.mute }}>${`“${es}”`}</div>
    ${en != null && en.length > 0 && html`<div style=${{ ...serif(prominent ? 16 : 13, { italic: true }), color: Papel.mute }}>${en}</div>`}
  </div>`;
}

/** The invitation before a conversation, mission, mini-roleplay or listening conversation. */
export function OfferView({ offer }) {
  const goals = offer.goals ?? [];
  return html`<div class="feed-view">
    <${MonoLabel} text=${offer.kindLabel} color=${Papel.verm} style=${{ paddingTop: px(24) }} />
    <div style=${{ ...serif(headline(offer.title, 30), { display: true }), ...tightLeading(), letterSpacing: px(-0.6), paddingTop: px(12) }}>${offer.title}</div>
    ${(offer.brief ?? "").length > 0 && html`<div style=${{ ...serif(18, { italic: true }), color: Papel.mute, paddingTop: px(10) }}>${offer.brief}</div>`}
    ${offer.stateCard != null && html`<div style=${{ paddingTop: px(16) }}><${StateCardView} stateCard=${offer.stateCard} /></div>`}
    ${goals.length > 0 && html`<div class="feed-stack" style=${{ gap: px(7), paddingTop: px(16) }}>
      ${goals.map((goal, i) => html`<div key=${i} class="feed-row-baseline" style=${{ gap: px(10) }}>
        <div style=${{ ...serif(15, { italic: true }), color: Papel.verm, width: px(14), flexShrink: 0 }}>${i + 1}</div>
        <div style=${{ ...serif(16), color: ink78, minWidth: 0 }}>${goal}</div>
      </div>`)}
    </div>`}
    <div class="feed-links" style=${{ gap: px(28), paddingTop: px(20) }}>
      <${TextLink} title=${offer.primaryLabel} color=${Papel.verm} action=${() => engine.choose(1)} />
      ${(offer.secondaryLabel ?? "").length > 0 && html`<${TextLink} title=${offer.secondaryLabel} action=${() => engine.choose(2)} />`}
    </div>
  </div>`;
}

/** Goals, printed like price tags. */
export function GoalTags({ goals }) {
  return html`<${FlowRow} spacing=${6}>
    ${(goals ?? []).map((goal) => html`<div key=${goal.id} class=${"feed-goal" + (goal.done ? " done" : "")}
      style=${{ ...mono(9.5), letterSpacing: px(1.2), color: goal.done ? Papel.mute : Papel.ink,
        outlineColor: goal.done ? Papel.hairline : Papel.ink }}>${(goal.done ? "✓ " : "") + (goal.label ?? "").toUpperCase()}</div>`)}
  </${FlowRow}>`;
}

/** The learner's pocket state card: what they want (facts), what they think (stances) and what they
 *  still mean to bring up (agenda), as terse tags printed like a docket. On a pivot's second beat the
 *  tags that switched are printed in vermilion. */
export function StateCardView({ stateCard, compact = false }) {
  const buckets = [
    { id: "facts", label: (stateCard.title ?? "").length === 0 ? "Your plan" : stateCard.title, tags: stateCard.facts ?? [], style: "fact" },
    { id: "stances", label: "Stance", tags: stateCard.stances ?? [], style: "stance" },
    { id: "agenda", label: "Also", tags: stateCard.agenda ?? [], style: "agenda" },
  ].filter((b) => b.tags.length > 0);
  return html`<div class=${"feed-statecard" + (compact ? " compact" : "")} role="group">
    ${buckets.map((b) => html`<div key=${b.id} class="feed-bucket">
      ${buckets.length > 1 && html`<${MonoLabel} text=${b.label} color=${Papel.mute} size=${compact ? 8.5 : 9} />`}
      <${FlowRow} spacing=${compact ? 5 : 6}>
        ${b.tags.map((t) => html`<${StateTagView} key=${t.id} tag=${t} style=${b.style} compact=${compact} />`)}
      </${FlowRow}>
    </div>`)}
    <div class="feed-docket-rule"></div>
  </div>`;
}

/** One tag on the state card. style: "fact" | "stance" | "agenda". */
export function StateTagView({ tag, style, compact = false }) {
  const box = useRef(null);
  const last = useRef(null);
  const color = tag.changed ? Papel.verm : Papel.ink;
  const stroke = style === "agenda" ? color : tag.changed ? Papel.verm : style === "stance" ? Papel.mute : Papel.ink;
  const lineWidth = style !== "agenda" && tag.changed ? 1.5 : 1;

  // A change to the card eases over 0.25 s: the tag takes its new width, the new words fade in.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const width = el.getBoundingClientRect().width;
    const before = last.current;
    last.current = { label: tag.label, width };
    if (!before || before.label === tag.label || typeof el.animate !== "function") return;
    el.animate([{ width: px(before.width) }, { width: px(width) }], { duration: 250, easing: "ease-out" });
    el.querySelector(".feed-tag-label")?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 250, easing: "ease-out" });
  }, [tag.label, compact]);

  return html`<div ref=${box} class=${"feed-tag" + (tag.changed ? " changed" : "") + (style === "agenda" ? " agenda" : "")}
    style=${{ padding: `${compact ? 4 : 6}px ${compact ? 7 : 9}px`, "--tag-stroke": stroke, "--tag-width": px(lineWidth) }}>
    <span aria-hidden="true" class="feed-tag-inner">
      ${tag.icon != null && html`<span class="feed-tag-icon" style=${{ fontSize: px(compact ? 12 : 14) }}>${tag.icon}</span>`}
      <span class="feed-tag-label" style=${{ ...serif(compact ? 14 : 16, { italic: style === "stance" }), color }}>${tag.label}</span>
    </span>
    ${style === "agenda" && html`<svg class="feed-tag-dash" aria-hidden="true"><rect x="0" y="0" width="100%" height="100%" /></svg>`}
    <span aria-hidden="true" class="feed-tag-dot"></span>
    <${Spoken} text=${tag.changed ? `Changed: ${tag.label}` : tag.label} />
  </div>`;
}

const RUNGS = ["Slower", "Show text", "Hint", "Say it with me"];

/** Under the conversation, always there whatever the turn is doing: the help ladder, and a way to
 *  leave and practise what this conversation needs. */
export function RoleView({ role }) {
  const live = engine.liveText ?? "";
  const plainTop = (role.missionTitle ?? "").length === 0;
  return html`<div class="feed-view feed-fill">
    ${!plainTop && html`
      <${MonoLabel} text=${role.missionKind + " · " + role.missionTitle} color=${Papel.verm} size=${9.5} style=${{ paddingTop: px(14) }} />
      ${(role.missionBrief ?? "").length > 0 && html`<div class="feed-clamp2" style=${{ ...serif(14, { italic: true }), color: Papel.mute, marginTop: px(4) }}>${role.missionBrief}</div>`}`}
    ${role.stateCard != null && html`<div style=${{ paddingTop: px(plainTop ? 16 : 10) }}><${StateCardView} stateCard=${role.stateCard} compact=${true} /></div>`}
    <div style=${{ paddingTop: px(plainTop && role.stateCard == null ? 16 : 10) }}><${GoalTags} goals=${role.goals} /></div>

    <div class="feed-stack" style=${{ gap: px(6), paddingTop: px(14) }}>
      ${(role.hint ?? []).map((line, i) => {
        const key = line.id ?? i;
        switch (line.kind) {
          case "line": return html`<div key=${key} style=${{ ...serif(24, { display: true }), ...tightLeading(), letterSpacing: px(-0.4) }}>${line.text}</div>`;
          case "gloss": return html`<div key=${key} style=${{ ...serif(16, { italic: true }), color: Papel.mute }}>${line.text}</div>`;
          default: return html`<div key=${key} style=${{ ...serif(15), color: Papel.teal }}>${line.text}</div>`;
        }
      })}
    </div>

    ${engine.mic !== "hidden" && live.length > 0 && html`<div style=${{ ...mono(15, "regular"), paddingTop: px(14) }}>${live.toLowerCase()}</div>`}
    <div class="feed-grow" style=${{ minHeight: px(8) }}></div>

    <div class="feed-ladder">
      ${RUNGS.map((name, i) => html`
        ${i > 0 && html`<span class="feed-ladder-dot" aria-hidden="true"></span>`}
        <button type="button" class="plain feed-ladder-btn" disabled=${i > role.rung || engine.mic !== "listening"}
          onClick=${() => engine.ladderTapped(i)}>
          <${MonoLabel} text=${name} color=${i > role.rung ? Papel.faint : i < role.rung ? Papel.mute : Papel.ink} size=${9.5} />
        </button>`)}
    </div>

    <${Labelled} label="Give up and practise these phrases first" class="feed-center">
      <${TextLink} title="Give up · practise first" color=${Papel.mute} action=${() => engine.giveUpTapped()} />
    </${Labelled}>
  </div>`;
}

export function RoleDoneView({ title, phrases }) {
  return html`<div class="feed-view">
    <${MonoLabel} text=${engine.cast?.name ?? ""} color=${Papel.verm} style=${{ paddingTop: px(24) }} />
    <div style=${{ ...serif(32, { display: true }), letterSpacing: px(-0.6), paddingTop: px(12) }}>${title}</div>
    ${(phrases ?? []).length > 0 && html`
      <${MonoLabel} text="Coming back in the feed" color=${Papel.mute} style=${{ paddingTop: px(20) }} />
      ${phrases.map((p) => html`<div key=${p} style=${{ ...serif(17), paddingTop: px(6) }}>${p}</div>`)}`}
    <div class="feed-links" style=${{ gap: px(28), paddingTop: px(20) }}>
      <${TextLink} title="Continue" color=${Papel.verm} action=${() => engine.choose(1)} />
      <${TextLink} title="Again" action=${() => engine.choose(2)} />
    </div>
  </div>`;
}

// MARK: - a scripted exchange

/** One turn of a mini-roleplay: where the exchange is, what to say (in English), the help asked
 *  for, and once answered, the model line. */
export function MiniRoleplayView({ mini, wide }) {
  const said = mini.said ?? "";
  let body;
  if (mini.closing != null) {
    body = html`
      <div style=${{ ...serif(headline(mini.closing, wide ? 34 : 28), { display: true }), ...tightLeading(), letterSpacing: px(-0.5), paddingTop: px(18) }}>${mini.closing}</div>
      ${mini.closingEn != null && mini.closingEn.length > 0 && html`<div style=${{ ...serif(17, { italic: true }), color: Papel.mute, paddingTop: px(8) }}>${mini.closingEn}</div>`}`;
  } else {
    // What the character said: printed only once asked for, or once answered
    const npc = mini.showNpcText && (mini.npcEs ?? "").length > 0 && html`
      <div style=${{ ...serif(18), paddingTop: px(14) }}>${`“${mini.npcEs}”`}</div>
      ${mini.answer != null && (mini.npcEn ?? "").length > 0 && html`<div style=${{ ...serif(14, { italic: true }), color: Papel.mute, paddingTop: px(2) }}>${mini.npcEn}</div>`}`;
    const rest = mini.answer != null
      ? html`
        ${mini.note != null && html`<${MonoLabel} text=${mini.note} color=${Papel.verm} style=${{ paddingTop: px(16) }} />`}
        <div style=${{ ...serif(headline(mini.answer, wide ? 36 : 30), { display: true }), ...tightLeading(0.98), letterSpacing: px(-0.6),
          paddingTop: px(mini.note == null ? 16 : 8) }}>${mini.answer}</div>
        ${said.length > 0 && mini.stamp !== "right" && html`
          <${MonoLabel} text="You said" color=${Papel.mute} style=${{ paddingTop: px(16) }} />
          <div style=${{ ...mono(15, "regular"), paddingTop: px(8) }}>${said.toLowerCase()}</div>`}`
      : html`
        <${MonoLabel} text="Say in Spanish" color=${Papel.mute} size=${9.5} style=${{ paddingTop: px(16) }} />
        <div style=${{ ...serif(wide ? 28 : 24, { italic: true }), ...tightLeading(0.98), paddingTop: px(6) }}>${mini.promptEn}</div>
        ${mini.note != null && html`<${MonoLabel} text=${mini.note} color=${Papel.verm} style=${{ paddingTop: px(12) }} />`}
        ${engine.mic !== "hidden" && html`
          ${hintsShown(mini.hints) && html`<div style=${{ paddingTop: px(12) }}><${HintLines} hints=${mini.hints} listen=${false} lead=${mini.hintEn ?? ""} /></div>`}
          <div style=${{ paddingTop: px(wide ? 22 : 14) }}><${LiveLine} size=${wide ? 18 : 15} /></div>`}`;
    body = html`${npc}${rest}`;
  }

  return html`<div class="feed-view feed-fill">
    <div class="feed-row-baseline" style=${{ paddingTop: px(wide ? 24 : 16) }}>
      <${MonoLabel} text=${wide ? mini.title : (engine.cast?.name ?? "")} color=${Papel.verm} />
      <div class="feed-spacer" style=${{ minWidth: px(8) }}></div>
      ${mini.closing == null && html`<${MonoLabel} text=${`Turn ${mini.turnIndex + 1} of ${mini.turnTotal}`} color=${Papel.mute} size=${9.5} />`}
    </div>
    ${(mini.goals ?? []).length > 0 && html`<div style=${{ paddingTop: px(10) }}><${GoalTags} goals=${mini.goals} /></div>`}
    ${body}
    <div class="feed-grow" style=${{ minHeight: px(8) }}></div>
    <div class="feed-links feed-center" style=${{ gap: px(28) }}>
      ${mini.closing == null && mini.answer == null && mini.attempt > 0 && engine.mic === "listening" && html`
        <${TextLink} title="Skip turn" color=${Papel.mute} action=${() => engine.skipTurnTapped()} />`}
      ${mini.closing == null && html`
        <${Labelled} label="Leave this exchange and go back to the feed">
          <${TextLink} title="Leave" color=${Papel.mute} action=${() => engine.leaveTapped()} />
        </${Labelled}>`}
    </div>
    <${StampOverlay} stamp=${mini.stamp} top=${wide ? 52 : 40} />
  </div>`;
}

// MARK: - a conversation to listen to

/** How a line is heard when it is more than a quiet room: the background and the speed ("Busy café · quicker"). */
export function ConditionsTag({ text }) {
  return html`<div class="feed-conditions">
    <span aria-hidden="true"><${MonoLabel} text=${"≈ " + text} color=${Papel.teal} size=${9.5} /></span>
    <${Spoken} text=${`Listening conditions: ${text}`} />
  </div>`;
}

// SwiftUI's easeOut: cubic-bezier(0, 0, 0.58, 1)
function easeOut(x) {
  // Solve the bezier's x(t) = x for t, then return y(t)
  const x1 = 0, x2 = 0.58, y1 = 0, y2 = 1;
  const bx = (t) => 3 * (1 - t) * (1 - t) * t * x1 + 3 * (1 - t) * t * t * x2 + t * t * t;
  const by = (t) => 3 * (1 - t) * (1 - t) * t * y1 + 3 * (1 - t) * t * t * y2 + t * t * t;
  let lo = 0, hi = 1, t = x;
  for (let i = 0; i < 24; i++) {
    t = (lo + hi) / 2;
    if (bx(t) < x) lo = t; else hi = t;
  }
  return by(t);
}

/** Scroll `el` inside `scroller` so it sits in the middle, over `ms` with an ease-out. */
function scrollToCentre(scroller, el, ms, cancelRef) {
  cancelRef.current?.();
  const from = scroller.scrollTop;
  const sr = scroller.getBoundingClientRect();
  const er = el.getBoundingClientRect();
  const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const to = Math.min(max, Math.max(0, from + (er.top + er.height / 2) - (sr.top + scroller.clientHeight / 2)));
  if (Math.abs(to - from) < 0.5) return;
  let frame = 0;
  const start = performance.now();
  const stop = () => {
    cancelAnimationFrame(frame);
    scroller.removeEventListener("pointerdown", stop);
    scroller.removeEventListener("wheel", stop);
    scroller.removeEventListener("touchstart", stop);
    cancelRef.current = null;
  };
  const step = (now) => {
    const p = Math.min(1, (now - start) / ms);
    scroller.scrollTop = from + (to - from) * easeOut(p);
    if (p < 1) frame = requestAnimationFrame(step); else stop();
  };
  // A finger on the transcript takes over from the animation
  scroller.addEventListener("pointerdown", stop, { passive: true });
  scroller.addEventListener("wheel", stop, { passive: true });
  scroller.addEventListener("touchstart", stop, { passive: true });
  cancelRef.current = stop;
  frame = requestAnimationFrame(step);
}

/** On a phone the two speakers are on the plate above, so the page below is short (underPlate). */
export function ComprehensionView({ comp, underPlate = false }) {
  let inner;
  switch (comp.phase) {
    case "listening": inner = html`<${Listening} comp=${comp} underPlate=${underPlate} />`; break;
    case "question": inner = html`<${Question} comp=${comp} />`; break;
    default: inner = html`<${Done} comp=${comp} />`; break;
  }
  return html`<div class="feed-view feed-fill">${inner}</div>`;
}

function Listening({ comp, underPlate }) {
  const scroller = useRef(null);
  const rows = useRef(new Map());
  const cancel = useRef(null);
  const previous = useRef(comp.activeLineIndex);
  const lines = comp.lines ?? [];

  // The line being spoken stays in view
  useEffect(() => {
    const i = comp.activeLineIndex;
    if (i === previous.current) return;
    previous.current = i;
    if (i == null) return;
    const el = rows.current.get(i);
    if (el && scroller.current) scrollToCentre(scroller.current, el, 250, cancel);
  }, [comp.activeLineIndex]);
  useEffect(() => () => cancel.current?.(), []);

  const head = underPlate
    ? html`
      <div class="feed-row-baseline" style=${{ paddingTop: px(16) }}>
        <${MonoLabel} text="Listen" color=${Papel.verm} />
        <div class="feed-spacer" style=${{ minWidth: px(8) }}></div>
        ${comp.activeLineIndex != null && html`<${MonoLabel} text=${`Line ${comp.activeLineIndex + 1} of ${lines.length}`} color=${Papel.mute} size=${9.5} />`}
      </div>
      <div class="feed-clamp2" style=${{ ...serif(22, { display: true }), ...tightLeading(), letterSpacing: px(-0.4), marginTop: px(8) }}>${comp.title}</div>
      ${comp.conditions != null && html`<div style=${{ paddingTop: px(6) }}><${ConditionsTag} text=${comp.conditions} /></div>`}
      <div style=${{ paddingTop: px(12) }}><${Rule} /></div>`
    : html`
      <${EntryLabel} kind="Listen" />
      <div style=${{ ...serif(headline(comp.title, 30), { display: true }), ...tightLeading(), letterSpacing: px(-0.6), paddingTop: px(12) }}>${comp.title}</div>
      ${(comp.setting ?? "").length > 0 && html`<div style=${{ ...serif(16, { italic: true }), color: Papel.mute, paddingTop: px(8) }}>${comp.setting}</div>`}
      ${comp.conditions != null && html`<div style=${{ paddingTop: px(8) }}><${ConditionsTag} text=${comp.conditions} /></div>`}
      <div style=${{ paddingTop: px(18) }}><${Rule} /></div>`;

  return html`<div class="feed-listening">
    ${head}
    <div class="feed-transcript papel-scroll" ref=${scroller}>
      ${lines.map((line) => {
        const active = comp.activeLineIndex === line.id;
        const npc = line.isNPC ?? line.role === "npc";
        const mark = active ? Papel.verm : npc ? Papel.ink : Papel.mute;
        return html`<div key=${line.id} class=${"feed-line" + (active ? " active" : "")}
            ref=${(el) => { if (el) rows.current.set(line.id, el); else rows.current.delete(line.id); }}>
          <span class="feed-line-dot" style=${{ borderColor: mark, background: active ? Papel.verm : "transparent" }}></span>
          <div class="feed-line-text">
            <${MonoLabel} text=${line.speaker} color=${mark} size=${9.5} />
            ${comp.showTranscript
              ? html`<div class="feed-line-es" style=${{ ...serif(17), color: active ? Papel.ink : ink78 }}>${line.textEs}</div>`
              : html`<div class="feed-line-es" style=${{ ...serif(17), color: Papel.faint, whiteSpace: "pre" }}>${active ? "· · ·" : " "}</div>`}
          </div>
        </div>`;
      })}
    </div>

    <div class="feed-links" style=${{ gap: px(24), paddingTop: px(8) }}>
      <${TextLink} title=${comp.showTranscript ? "Hide transcript" : "Show transcript"} color=${Papel.mute} action=${() => engine.toggleTranscript()} />
      ${comp.playbackDone && html`<${TextLink} title="Listen again" action=${() => engine.replayDialogueTapped()} />`}
    </div>
    ${comp.playbackDone
      ? html`<div class="feed-links"><${TextLink} title="Answer questions →" color=${Papel.verm} action=${() => engine.choose(1)} /></div>`
      : html`<${MonoLabel} text="Listening…" color=${Papel.mute} size=${9.5} style=${{ padding: "12px 0" }} />`}
  </div>`;
}

function Question({ comp }) {
  const said = comp.said ?? "";
  const evidence = comp.evidence;
  return html`<div class="feed-view">
    <div class="feed-row-baseline">
      <${EntryLabel} kind="Question · in English" />
      <div class="feed-spacer"></div>
      <${MonoLabel} text=${`${comp.questionIndex + 1} of ${comp.questionTotal}`} color=${Papel.mute} size=${9.5} />
    </div>
    <div style=${{ ...serif(26, { italic: true }), ...tightLeading(0.98), paddingTop: px(14) }}>${comp.questionPrompt}</div>

    ${comp.answer != null
      ? html`
        ${comp.note != null && html`<${MonoLabel} text=${comp.note} color=${Papel.verm} style=${{ paddingTop: px(18) }} />`}
        ${said.length > 0 && comp.stamp !== "right" && html`<div style=${{ ...mono(15, "regular"), color: Papel.mute, paddingTop: px(14) }}>${said.toLowerCase()}</div>`}
        <div class="feed-short-rule" style=${{ paddingTop: px(18), paddingBottom: px(14) }}><${Rule} /></div>
        <div style=${{ ...serif(headline(comp.answer, 34), { display: true }), ...tightLeading(), letterSpacing: px(-0.6) }}>${comp.answer}</div>
        ${evidence != null && html`
          <${MonoLabel} text=${evidence.speaker + " said"} color=${Papel.mute} size=${9.5} style=${{ paddingTop: px(18) }} />
          <div style=${{ ...serif(18), paddingTop: px(6) }}>${`“${evidence.textEs}”`}</div>
          ${comp.evidenceGloss != null && comp.evidenceGloss.length > 0 && html`
            <div style=${{ ...serif(15, { italic: true }), color: Papel.mute, paddingTop: px(3) }}>${comp.evidenceGloss}</div>`}`}`
      : html`
        ${comp.note != null && html`<${MonoLabel} text=${comp.note} color=${Papel.verm} style=${{ paddingTop: px(14) }} />`}
        ${engine.mic !== "hidden" && html`
          ${hintsShown(comp.hints) && html`<div style=${{ paddingTop: px(14) }}><${HintLines} hints=${comp.hints} listen=${true} /></div>`}
          <div style=${{ paddingTop: px(20) }}><${LiveLine} /></div>`}
        ${engine.mic === "listening" && engine.canReplay && html`
          <div class="feed-links" style=${{ paddingTop: px(10) }}><${TextLink} title="Replay line" color=${Papel.mute} action=${() => engine.replayTapped()} /></div>`}`}
    <${StampOverlay} stamp=${comp.stamp} top=${52} />
  </div>`;
}

function Done({ comp }) {
  return html`<div class="feed-view">
    <${MonoLabel} text="Listening conversation" color=${Papel.verm} style=${{ paddingTop: px(24) }} />
    <div style=${{ ...serif(headline(comp.title, 32), { display: true }), ...tightLeading(), letterSpacing: px(-0.6), paddingTop: px(12) }}>${comp.title}</div>
    <div style=${{ paddingTop: px(14), ...serif(54, { weight: 300, display: true }) }}><span>${comp.correct}</span><span style=${{ ...serif(18, { italic: true }), color: Papel.mute }}>${` of ${comp.questionTotal} understood`}</span></div>
    <div class="feed-links" style=${{ paddingTop: px(16) }}><${TextLink} title="Continue →" color=${Papel.verm} action=${() => engine.choose(1)} /></div>
  </div>`;
}

// MARK: - a lesson completed

/** A short rule with the two spot colours printed over it, a little off register. */
function Colophon() {
  return html`<div class="feed-colophon" aria-hidden="true">
    <div class="feed-colophon-rule"></div>
    <span class="feed-colophon-dot" style=${{ background: Papel.verm, transform: "translate(-2px, 0)" }}></span>
    <span class="feed-colophon-dot multiply" style=${{ background: Papel.teal, transform: "translate(3px, 0)" }}></span>
  </div>`;
}

export function LessonDoneView({ done }) {
  return html`<div class="feed-view">
    <${MonoLabel} text=${done.unitDone ? `${engine.sceneName} · unit complete` : `Lesson ${done.number} complete`} color=${Papel.verm} style=${{ paddingTop: px(24) }} />
    <div style=${{ ...serif(headline(done.title, 34), { display: true }), ...tightLeading(), letterSpacing: px(-0.7), paddingTop: px(12) }}>${done.unitDone ? "Unit complete!" : done.title}</div>
    <div style=${{ paddingTop: px(20) }}><${Colophon} /></div>
    ${done.unitDone
      ? html`<div style=${{ ...serif(17, { italic: true }), color: Papel.mute, paddingTop: px(18) }}>Every lesson done. From here the feed keeps what you know fresh, with a new mission now and then.</div>`
      : done.nextTitle != null
        ? html`
          <${MonoLabel} text="Up next" color=${Papel.mute} size=${9.5} style=${{ paddingTop: px(20) }} />
          <div style=${{ ...serif(20), paddingTop: px(6) }}>${done.nextTitle}</div>`
        : null}
    <div class="feed-links" style=${{ gap: px(28), paddingTop: px(22) }}>
      <${TextLink} title=${done.primaryLabel} color=${Papel.verm} action=${() => engine.choose(1)} />
      ${(done.secondaryLabel ?? "").length > 0 && html`<${TextLink} title=${done.secondaryLabel} action=${() => engine.choose(2)} />`}
    </div>
    <div class="feed-stamp" style=${{ top: px(18) }}><${StampMark} text="Done" color=${Papel.teal} /></div>
  </div>`;
}

/** After giving up on a conversation: the phrases it needed, which the feed brings up next. */
export function PractiseFirstView({ phrases }) {
  const name = engine.cast?.name ?? "";
  return html`<div class="feed-view">
    <${MonoLabel} text=${name} color=${Papel.verm} style=${{ paddingTop: px(24) }} />
    <div style=${{ ...serif(32, { display: true }), letterSpacing: px(-0.6), paddingTop: px(12) }}>Practise first</div>
    <div style=${{ ...serif(18, { italic: true }), color: Papel.mute, paddingTop: px(10) }}>${`${name} will be here when you know these.`}</div>
    ${(phrases ?? []).length > 0 && html`
      <${MonoLabel} text="Coming up in the feed" color=${Papel.mute} style=${{ paddingTop: px(22) }} />
      ${phrases.map((p) => html`<div key=${p.id} class="feed-stack" style=${{ gap: px(2), paddingTop: px(10) }}>
        <div class="feed-row-baseline" style=${{ gap: px(8) }}>
          <div style=${{ ...serif(19), minWidth: 0 }}>${p.es}</div>
          ${p.isNew && html`<${MonoLabel} text="New" color=${Papel.teal} size=${9} />`}
        </div>
        ${(p.en ?? "").length > 0 && html`<div style=${{ ...serif(15, { italic: true }), color: Papel.mute }}>${p.en}</div>`}
      </div>`)}`}
    <div class="feed-links" style=${{ paddingTop: px(20) }}><${TextLink} title="Practise" color=${Papel.verm} action=${() => engine.choose(1)} /></div>
  </div>`;
}

/** The end of a test lesson. */
export function TestDoneView() {
  return html`<div class="feed-view">
    <${MonoLabel} text="Test lesson" color=${Papel.verm} style=${{ paddingTop: px(34) }} />
    <div style=${{ ...serif(32, { display: true }), ...tightLeading(), letterSpacing: px(-0.6), paddingTop: px(12) }}>That is every type you picked</div>
    <div style=${{ ...serif(17, { italic: true }), color: Papel.mute, paddingTop: px(12) }}>Nothing here was recorded: your phrases, lessons and schedule are as they were.</div>
    <div class="feed-links" style=${{ gap: px(28), paddingTop: px(22) }}>
      <${TextLink} title="Again" color=${Papel.verm} action=${() => engine.choose(1)} />
      <${TextLink} title="Home" action=${() => engine.choose(2)} />
    </div>
  </div>`;
}

/** The colophon: nothing left for now. */
export function FinView() {
  return html`<div class="feed-view feed-fill feed-fin">
    <div class="feed-grow"></div>
    <div style=${serif(88, { italic: true, weight: 300, display: true })}>Fin.</div>
    <div style=${{ paddingTop: px(26) }}><${Colophon} /></div>
    <${MonoLabel} text=${`${engine.dueCount} due`} color=${Papel.mute} style=${{ paddingTop: px(26) }} />
    <div class="feed-grow"></div>
    <div class="feed-links" style=${{ gap: px(28), paddingBottom: px(40) }}>
      <${TextLink} title="Have a conversation" color=${Papel.verm} action=${() => engine.choose(1)} />
      <${TextLink} title="Home" action=${() => engine.show("home")} />
    </div>
  </div>`;
}

export function FailedView({ message }) {
  return html`<div class="feed-view">
    <${MonoLabel} text="Erratum" color=${Papel.verm} style=${{ paddingTop: px(34) }} />
    <div style=${{ ...serif(34, { display: true }), letterSpacing: px(-0.7), paddingTop: px(14) }}>Something went wrong</div>
    <div style=${{ ...serif(18, { italic: true }), color: Papel.mute, paddingTop: px(14) }}>${message}</div>
    <div class="feed-links" style=${{ gap: px(28), paddingTop: px(22) }}>
      <${TextLink} title=${engine.previewing ? "Home" : "Try again"} color=${Papel.verm}
        action=${() => { if (engine.previewing) engine.show("home"); else engine.enter(engine.sceneKey); }} />
      <${TextLink} title="Settings" action=${() => engine.show("settings")} />
    </div>
  </div>`;
}

// MARK: - the mic

/** A key pressed with nothing typed into and no modifier: a keyboard shortcut. */
function shortcut(e, key) {
  if (e.key !== key || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return false;
  const t = e.target;
  const tag = t?.tagName;
  return !(tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t?.isContentEditable);
}

export function Dock() {
  const listening = engine.mic === "listening";
  useEffect(() => {
    const onKey = (e) => {
      if (!shortcut(e, "Escape")) return;
      e.preventDefault();
      engine.resetTapped();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return html`<div class="feed-dock">
    <div class="feed-dock-row">
      <${RoundButton} symbol="arrow.counterclockwise" label="Say it again" hidden=${!listening} action=${() => engine.resetTapped()} />
      <${MicButton} />
      <${RoundButton} symbol="speaker.wave.2" label="Hear it again" hidden=${!(listening && engine.canReplay)} action=${() => engine.replayTapped()} />
    </div>
    <div class="feed-folio" style=${serif(15, { italic: true })}>${engine.number}</div>
  </div>`;
}

const SYMBOLS = {
  // 15 pt, regular
  "arrow.counterclockwise": html`<svg width="17" height="17" viewBox="0 0 17 17" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
    <path d="M3.4 9.2a5.6 5.6 0 1 0 1.9-4.6" /><path d="M5.6 1.8 4.9 4.8l3 .9" /></svg>`,
  "speaker.wave.2": html`<svg width="20" height="17" viewBox="0 0 20 17" fill="currentColor" stroke="none">
    <path d="M1.5 6.1c0-.5.4-.9.9-.9h2.4L8.6 2c.5-.4 1.2 0 1.2.6v11.8c0 .6-.7 1-1.2.6l-3.8-3.2H2.4c-.5 0-.9-.4-.9-.9V6.1Z" />
    <path d="M12.4 6.1a3.3 3.3 0 0 1 0 4.8M14.8 3.9a6.4 6.4 0 0 1 0 9.2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" /></svg>`,
  // 27 pt, medium
  "mic.fill": html`<svg width="20" height="28" viewBox="0 0 20 28" fill="currentColor" stroke="none">
    <rect x="5.4" y="0.6" width="9.2" height="16.4" rx="4.6" />
    <path d="M1.8 12.6a8.2 8.2 0 0 0 16.4 0M10 20.8v4.6M6 26.4h8" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" /></svg>`,
  checkmark: html`<svg width="26" height="24" viewBox="0 0 26 24" fill="none" stroke="currentColor" stroke-width="2.9" stroke-linecap="round" stroke-linejoin="round">
    <path d="M2.6 13.4 9.4 21 23.4 2.8" /></svg>`,
};

export function RoundButton({ symbol, label, action, hidden = false }) {
  // Fully transparent, it is not there to be tapped either
  return html`<button type="button" class=${"plain feed-round" + (hidden ? " gone" : "")} aria-label=${label}
    aria-hidden=${hidden ? "true" : undefined} tabindex=${hidden ? -1 : undefined} onClick=${() => action()}>
    <span class="feed-round-ring"></span>${SYMBOLS[symbol]}
  </button>`;
}

/** Vermilion, with the teal ring printed slightly off register. Tap to send what was heard. */
export function MicButton({ size = 74 }) {
  const listening = engine.mic === "listening";
  const outer = useRef(null);
  const inner = useRef(null);

  useEffect(() => {
    const onKey = (e) => {
      if (!shortcut(e, " ") || engine.mic !== "listening") return;
      e.preventDefault();
      engine.micTapped();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // The level ring follows the microphone at 30 frames a second, outside the page's own renders
  useEffect(() => {
    if (!listening) return;
    let frame = 0;
    let last = -Infinity;
    const tick = (now) => {
      frame = requestAnimationFrame(tick);
      if (now - last < 1000 / 30 - 1) return;
      last = now;
      const level = Math.min(1, Number(engine.recorder?.level ?? 0) * 10);
      const a = size + 50 + level * 26;
      const b = size + 24 + level * 16;
      if (outer.current) { outer.current.style.width = px(a); outer.current.style.height = px(a); }
      if (inner.current) { inner.current.style.width = px(b); inner.current.style.height = px(b); }
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [listening, size]);

  return html`<button type="button" class=${"plain feed-mic" + (engine.mic === "hidden" ? " hidden" : "")}
    style=${{ width: px(size + 12), height: px(size + 12), "--mic": px(size) }}
    disabled=${!listening} aria-label=${listening ? "Send" : "Microphone"} onClick=${() => engine.micTapped()}>
    ${listening && html`
      <span class="feed-mic-level" ref=${outer} style=${{ width: px(size + 50), height: px(size + 50), background: opacity(Papel.verm, 0.07) }}></span>
      <span class="feed-mic-level" ref=${inner} style=${{ width: px(size + 24), height: px(size + 24), background: opacity(Papel.verm, 0.14) }}></span>`}
    <span class="feed-mic-ring" style=${{ width: px(size + 10 + 1.5), height: px(size + 10 + 1.5) }}></span>
    <span class="feed-mic-face" style=${{ width: px(size), height: px(size) }}></span>
    <span class="feed-mic-glyph">
      ${engine.mic === "busy" ? html`<${BusyDots} />` : SYMBOLS[listening && engine.liveSettled ? "checkmark" : "mic.fill"]}
    </span>
  </button>`;
}

function BusyDots() {
  // A step every quarter second on the wall clock: one dot of three is lit
  const [delays] = useState(() => [0, 1, 2].map((i) => phaseDelay(0.75, i * 0.25)));
  return html`<span class="feed-busy" aria-hidden="true">
    ${delays.map((d, i) => html`<span key=${i} class="feed-busy-dot" style=${{ animationDelay: d }}></span>`)}
  </span>`;
}

/** Lays children out left to right, wrapping onto new lines. */
export function FlowRow({ spacing = 6, children }) {
  return html`<div class="feed-flow" style=${{ gap: px(spacing) }}>${children}</div>`;
}

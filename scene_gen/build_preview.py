#!/usr/bin/env python3
"""
Builds a self-contained interactive HTML preview (scene_gen/preview.html) embedding
all generated scene runs so it opens directly via file:// with zero dependencies.
"""
import json
import os

ROOT = os.path.dirname(os.path.abspath(__file__))
RUNS_DIR = os.path.join(ROOT, "runs")
OUT_HTML = os.path.join(ROOT, "preview.html")

RUN_ORDER = [
    ("v3_carbon_patched", "☕ Café — v3 Carbon + Stage 4 Patched (24 Beats)"),
    ("v4_restaurant", "🍽️ Restaurant — v4 Hybrid + Side Beats (19 Beats)"),
    ("v3_carbon", "☕ Café — v3 Carbon (Baseline 13 Beats)"),
    ("v3_hydrogen", "☕ Café — v3 Hydrogen (Purpose-Explained)"),
    ("v2", "☕ Café — v2 Hydrogen (Bottom-Up Prescriptive)"),
    ("v1", "☕ Café — v1 Hydrogen (Top-Down Baseline)"),
]

HTML_TEMPLATE = r"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Language Tutor — Scene Content Preview</title>
<style>
  :root {
    --bg: #0f1117;
    --surface: #171a23;
    --surface2: #1f2432;
    --border: #2c3245;
    --text: #e8ecf5;
    --muted: #98a2b8;
    --accent: #6c8cff;
    --accent-soft: rgba(108, 140, 255, 0.14);
    --green: #34d399;
    --green-soft: rgba(52, 211, 153, 0.14);
    --amber: #fbbf24;
    --amber-soft: rgba(251, 191, 36, 0.14);
    --rose: #fb7185;
    --rose-soft: rgba(251, 113, 133, 0.14);
    --purple: #a78bfa;
    --purple-soft: rgba(167, 139, 250, 0.14);
    --radius: 12px;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
    background: var(--bg);
    color: var(--text);
    line-height: 1.5;
  }
  header {
    position: sticky;
    top: 0;
    z-index: 30;
    background: rgba(15, 17, 23, 0.92);
    backdrop-filter: blur(12px);
    border-bottom: 1px solid var(--border);
    padding: 14px 24px;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
  }
  .brand { display: flex; align-items: center; gap: 12px; }
  .brand h1 { margin: 0; font-size: 17px; font-weight: 650; letter-spacing: -0.01em; }
  .brand .sub { font-size: 12px; color: var(--muted); }
  .controls { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  select, input[type="text"] {
    background: var(--surface2);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 7px 12px;
    font-size: 13px;
    outline: none;
  }
  select:focus, input[type="text"]:focus { border-color: var(--accent); }
  .tabs {
    display: flex;
    gap: 6px;
    background: var(--surface);
    padding: 4px;
    border-radius: 10px;
    border: 1px solid var(--border);
  }
  .tab-btn {
    background: transparent;
    color: var(--muted);
    border: none;
    padding: 7px 14px;
    border-radius: 7px;
    font-size: 13px;
    font-weight: 550;
    cursor: pointer;
    transition: all 0.15s;
  }
  .tab-btn.active { background: var(--accent); color: #fff; }
  .tab-btn:hover:not(.active) { color: var(--text); background: var(--surface2); }

  main { max-width: 1320px; margin: 0 auto; padding: 20px 24px 60px; }

  .stat-strip {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: 10px;
    margin-bottom: 20px;
  }
  .stat-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px 14px;
  }
  .stat-card .k { font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); }
  .stat-card .v { font-size: 20px; font-weight: 700; margin-top: 2px; }
  .stat-card .note { font-size: 11px; color: var(--muted); margin-top: 2px; }

  .panel {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 18px;
  }
  .panel h2 { margin: 0 0 12px; font-size: 15px; font-weight: 650; }
  .panel h3 { margin: 0 0 10px; font-size: 14px; font-weight: 600; color: var(--muted); }

  .badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    font-weight: 600;
    padding: 2px 8px;
    border-radius: 999px;
    border: 1px solid transparent;
    white-space: nowrap;
  }
  .b-blue { background: var(--accent-soft); color: #9bb4ff; border-color: rgba(108,140,255,0.28); }
  .b-green { background: var(--green-soft); color: #6ee7b7; border-color: rgba(52,211,153,0.28); }
  .b-amber { background: var(--amber-soft); color: #fcd34d; border-color: rgba(251,191,36,0.28); }
  .b-rose { background: var(--rose-soft); color: #fda4af; border-color: rgba(251,113,133,0.28); }
  .b-purple { background: var(--purple-soft); color: #c4b5fd; border-color: rgba(167,139,250,0.28); }
  .b-muted { background: var(--surface2); color: var(--muted); border-color: var(--border); }

  .btn {
    background: var(--surface2);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 6px 12px;
    font-size: 12px;
    font-weight: 550;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    transition: all 0.15s;
  }
  .btn:hover { border-color: var(--accent); background: #262c3d; }
  .btn-primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .btn-primary:hover { background: #5a7bf5; }

  /* Roleplay Layout */
  .rp-grid {
    display: grid;
    grid-template-columns: 1.55fr 1fr;
    gap: 18px;
    align-items: start;
  }
  @media (max-width: 960px) { .rp-grid { grid-template-columns: 1fr; } }

  .chat-log {
    display: flex;
    flex-direction: column;
    gap: 12px;
    max-height: 520px;
    overflow-y: auto;
    padding-right: 4px;
    margin-bottom: 16px;
  }
  .msg {
    max-width: 90%;
    padding: 13px 15px;
    border-radius: 14px;
    border: 1px solid var(--border);
  }
  .msg.npc {
    align-self: flex-start;
    background: var(--surface2);
    border-bottom-left-radius: 4px;
  }
  .msg.learner {
    align-self: flex-end;
    background: rgba(108, 140, 255, 0.16);
    border-color: rgba(108, 140, 255, 0.35);
    border-bottom-right-radius: 4px;
  }
  .msg-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 6px;
    font-size: 11px;
    color: var(--muted);
    flex-wrap: wrap;
  }
  .msg-es { font-size: 16px; font-weight: 600; color: #fff; }
  .msg-en { font-size: 13px; color: var(--muted); margin-top: 4px; }
  .msg-chunks { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 9px; }
  .chunk-pill {
    font-size: 12px;
    padding: 3px 9px;
    border-radius: 7px;
    background: rgba(255,255,255,0.06);
    border: 1px solid var(--border);
    cursor: pointer;
    transition: all 0.12s;
  }
  .chunk-pill:hover { border-color: var(--accent); background: var(--accent-soft); }
  .chunk-pill.prod { border-color: rgba(52,211,153,0.4); }
  .chunk-pill.comp { border-color: rgba(167,139,250,0.4); }

  .variant-drawer {
    margin-top: 10px;
    padding-top: 10px;
    border-top: 1px dashed var(--border);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .variant-opt {
    text-align: left;
    background: rgba(0,0,0,0.22);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 7px 10px;
    color: var(--text);
    font-size: 12.5px;
    cursor: pointer;
  }
  .variant-opt:hover, .variant-opt.selected { border-color: var(--accent); background: var(--accent-soft); }

  .choice-box {
    border-top: 1px solid var(--border);
    padding-top: 14px;
  }
  .choice-group {
    background: var(--surface2);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px;
    margin-bottom: 10px;
  }
  .choice-group-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    margin-bottom: 8px;
    font-size: 12px;
    color: var(--muted);
  }
  .choice-options { display: flex; flex-direction: column; gap: 7px; }
  .learner-choice-btn {
    text-align: left;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 9px;
    padding: 10px 12px;
    color: var(--text);
    cursor: pointer;
    transition: all 0.15s;
  }
  .learner-choice-btn:hover { border-color: var(--green); background: var(--green-soft); }
  .learner-choice-btn .es { font-size: 14.5px; font-weight: 600; display: block; }
  .learner-choice-btn .en { font-size: 12px; color: var(--muted); display: block; margin-top: 2px; }

  .bb-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  .bb-table td, .bb-table th { padding: 6px 8px; border-bottom: 1px solid var(--border); text-align: left; }
  .bb-table th { color: var(--muted); font-weight: 600; font-size: 11px; text-transform: uppercase; }
  .bb-val { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  .bb-changed { color: var(--green); font-weight: 700; }

  /* Chunks Tab */
  .buildup-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(310px, 1fr));
    gap: 12px;
    margin-bottom: 24px;
  }
  .buildup-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 11px;
    padding: 14px;
  }
  .buildup-step {
    display: flex;
    gap: 10px;
    align-items: flex-start;
    padding: 8px 10px;
    margin-top: 7px;
    background: var(--surface2);
    border-radius: 8px;
    border: 1px solid var(--border);
    cursor: pointer;
  }
  .buildup-step .num {
    width: 22px; height: 22px; border-radius: 999px;
    background: var(--accent-soft); color: #9bb4ff;
    display: flex; align-items: center; justify-content: center;
    font-size: 11px; font-weight: 700; flex-shrink: 0;
  }
  .buildup-step .en { font-size: 12.5px; color: var(--muted); }
  .buildup-step .es { font-size: 14px; font-weight: 600; color: var(--text); margin-top: 2px; }
  .blurred { filter: blur(6px); user-select: none; transition: filter 0.15s; }
  .blurred:hover { filter: blur(2px); }

  .filter-bar {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    align-items: center;
    margin-bottom: 14px;
  }
  .chunk-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(290px, 1fr));
    gap: 12px;
  }
  .chunk-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 11px;
    padding: 13px 14px;
    cursor: pointer;
    transition: border-color 0.15s;
  }
  .chunk-card:hover { border-color: var(--accent); }
  .chunk-card .es { font-size: 15.5px; font-weight: 650; color: #fff; }
  .chunk-card .en { font-size: 13px; color: var(--muted); margin-top: 2px; }
  .chunk-card .note { font-size: 12px; color: #b7c0d6; margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--border); }
  .chunk-card .meta { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 8px; }
  .chunk-card .examples { margin-top: 8px; padding-top: 8px; border-top: 1px dashed var(--border); font-size: 12px; color: var(--muted); }
  .chunk-card .examples div { margin-top: 4px; color: var(--text); }

  /* Scene Map Tab */
  .ix-block {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 16px;
    margin-bottom: 16px;
  }
  .beat-card {
    background: var(--surface2);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px 14px;
    margin-top: 10px;
  }
  .beat-card.npc { border-left: 3px solid var(--purple); }
  .beat-card.learner { border-left: 3px solid var(--green); }
  .utt-list { margin-top: 8px; display: grid; gap: 6px; }
  .utt-row {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 10px;
    padding: 6px 9px;
    background: rgba(0,0,0,0.2);
    border-radius: 7px;
    font-size: 13px;
    flex-wrap: wrap;
  }

  .slot-tester {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
    gap: 12px;
    margin-top: 12px;
  }
  .slot-card {
    background: var(--surface2);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px 14px;
  }
  .slot-pills { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .slot-pill {
    font-size: 12px;
    padding: 3px 9px;
    border-radius: 7px;
    background: var(--surface);
    border: 1px solid var(--border);
    cursor: pointer;
    color: var(--text);
  }
  .slot-pill.active, .slot-pill:hover { border-color: var(--green); background: var(--green-soft); }

  .modal-backdrop {
    position: fixed; inset: 0; background: rgba(0,0,0,0.65);
    display: none; align-items: center; justify-content: center; z-index: 50; padding: 20px;
  }
  .modal-backdrop.open { display: flex; }
  .modal {
    background: var(--surface); border: 1px solid var(--border); border-radius: 14px;
    max-width: 560px; width: 100%; padding: 20px; max-height: 85vh; overflow-y: auto;
  }
  .hidden { display: none !important; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
</style>
</head>
<body>

<header>
  <div class="brand">
    <div>
      <h1>☕ Scene Content Preview</h1>
      <div class="sub" id="sceneSubtitle">Ordering at a Neighborhood Café Counter — Spanish A1–A2</div>
    </div>
  </div>
  <div class="controls">
    <select id="runSelect" title="Switch generated pipeline run"></select>
    <div class="tabs">
      <button class="tab-btn active" data-tab="roleplay">1. Roleplay Flow</button>
      <button class="tab-btn" data-tab="chunks">2. Chunks &amp; Buildups</button>
      <button class="tab-btn" data-tab="map">3. Scene Map &amp; Slots</button>
    </div>
  </div>
</header>

<main>
  <div class="stat-strip" id="statStrip"></div>

  <!-- TAB 1: ROLEPLAY -->
  <section id="tab-roleplay">
    <div class="rp-grid">
      <div class="panel">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:12px;">
          <h2 style="margin:0;">Interactive Roleplay Simulator</h2>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <label style="font-size:12px; color:var(--muted); display:flex; align-items:center; gap:5px; cursor:pointer;">
              <input type="checkbox" id="toggleGloss" checked /> English gloss
            </label>
            <label style="font-size:12px; color:var(--muted); display:flex; align-items:center; gap:5px; cursor:pointer;">
              <input type="checkbox" id="toggleChunks" checked /> Show chunks
            </label>
            <button class="btn" id="resetRpBtn">↺ Restart Scene</button>
          </div>
        </div>
        <div class="chat-log" id="chatLog"></div>
        <div class="choice-box" id="choiceBox"></div>
      </div>

      <div style="display:flex; flex-direction:column; gap:14px;">
        <div class="panel">
          <h2>Blackboard State (Live)</h2>
          <div style="font-size:12px; color:var(--muted); margin-bottom:8px;">
            Tracks scene slots deterministically so compound learner turns skip redundant follow-up beats.
          </div>
          <table class="bb-table">
            <thead><tr><th>Slot</th><th>Value</th></tr></thead>
            <tbody id="bbBody"></tbody>
          </table>
        </div>
        <div class="panel">
          <h2>Active Beat Inspector</h2>
          <div id="beatInspector" style="font-size:12.5px; color:var(--muted);"></div>
        </div>
      </div>
    </div>
  </section>

  <!-- TAB 2: CHUNKS & BUILDUPS -->
  <section id="tab-chunks" class="hidden">
    <div class="panel" style="margin-bottom:20px;">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:10px;">
        <div>
          <h2 style="margin:0;">Pimsleur-Style Overlapping Buildups (Stage 2 Practice)</h2>
          <div style="font-size:12.5px; color:var(--muted);">Click any step to toggle Spanish reveal or listen via browser TTS.</div>
        </div>
        <label style="font-size:12.5px; color:var(--muted); display:flex; align-items:center; gap:6px; cursor:pointer;">
          <input type="checkbox" id="quizModeToggle" /> Drill mode (blur Spanish until clicked)
        </label>
      </div>
      <div class="buildup-grid" id="buildupGrid"></div>
    </div>

    <div class="panel">
      <h2>Form Chunk Library (<span id="chunkCountLabel">0</span> chunks)</h2>
      <div class="filter-bar">
        <input type="text" id="chunkSearch" placeholder="Search Spanish, English, or chunk ID..." style="min-width:240px;" />
        <select id="trackFilter">
          <option value="all">All tracks</option>
          <option value="prod_and_comp">Production + Comp</option>
          <option value="comp_only">Comprehension Only</option>
        </select>
        <select id="dialectFilter">
          <option value="all">All dialects</option>
          <option value="pan_hispanic">Pan-Hispanic</option>
          <option value="neutral_latam">Neutral LatAm</option>
          <option value="mexico">Mexico</option>
          <option value="spain">Spain</option>
          <option value="colombia">Colombia</option>
          <option value="argentina">Argentina</option>
        </select>
        <select id="lenFilter">
          <option value="all">All lengths</option>
          <option value="1">1 word only</option>
          <option value="2-5">Ideal (2–5 words)</option>
          <option value="6+">Long (6+ words)</option>
        </select>
        <select id="mFilter"><option value="all">All M: codes</option></select>
      </div>
      <div class="chunk-grid" id="chunkGrid"></div>
    </div>
  </section>

  <!-- TAB 3: SCENE MAP & SLOTS -->
  <section id="tab-map" class="hidden">
    <div class="panel" style="margin-bottom:20px;">
      <h2>Atomic Agreement Slot Tester</h2>
      <div style="font-size:12.5px; color:var(--muted);">Click slot values below to verify Spanish gender/number agreement inside live utterance templates.</div>
      <div class="slot-tester" id="slotTester"></div>
    </div>
    <div id="sceneMapContainer"></div>
    <div class="panel" style="margin-top:20px;">
      <h2>Normalized Meaning Codes (M:) &amp; Jev Grading Prompts</h2>
      <table class="bb-table" id="mTable"></table>
    </div>
  </section>
</main>

<div class="modal-backdrop" id="chunkModal">
  <div class="modal" id="chunkModalBody"></div>
</div>

<script>
const SCENES = __SCENES_JSON__;
const RUN_META = __RUN_META_JSON__;

const DIALECT_FLAGS = {
  pan_hispanic: "🌐 Pan-Hispanic",
  neutral_latam: "🌎 Neutral LatAm",
  mexico: "🇲🇽 Mexico",
  spain: "🇪🇸 Spain",
  colombia: "🇨🇴 Colombia",
  argentina: "🇦🇷 Argentina",
};

let currentRun = Object.keys(SCENES)[0];
let state = {
  history: [],
  bb: {},
  prevBb: {},
  currentBeatId: null,
};

function getScene() { return SCENES[currentRun]; }

function wordCount(s) {
  const cleaned = (s || "").replace(/\{[A-Z0-9_]+\}/g, "SLOT");
  const m = cleaned.match(/[A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9_]+/g);
  return m ? m.length : 0;
}

function speakEs(text, dialect) {
  if (!("speechSynthesis" in window)) return;
  window.speechSynthesis.cancel();
  const clean = text.replace(/\{[^}]+\}/g, "...");
  const u = new SpeechSynthesisUtterance(clean);
  u.lang = dialect === "spain" ? "es-ES" : dialect === "argentina" ? "es-AR" : "es-MX";
  u.rate = 0.95;
  window.speechSynthesis.speak(u);
}

function buildIndices(scene) {
  const beats = {};
  const beatIx = {};
  const beatList = [];
  for (const ix of scene.skeleton.interactions) {
    for (const b of ix.beats) {
      beats[b.beat_id] = b;
      beatIx[b.beat_id] = ix;
      beatList.push(b);
    }
  }
  const uttsByBeat = {};
  const uttsById = {};
  for (const bu of scene.utterances.beat_utterances) {
    uttsByBeat[bu.beat_id] = bu.utterances;
    for (const u of bu.utterances) uttsById[u.utt_id] = { ...u, beat_id: bu.beat_id, speaker: bu.speaker };
  }
  const chunksById = {};
  for (const c of scene.abstraction.form_chunks) chunksById[c.chunk_id] = c;
  const annByUtt = {};
  const uttsByChunk = {};
  for (const a of scene.abstraction.annotated_utterances) {
    annByUtt[a.utt_id] = a;
    for (const cid of (a.chunk_ids || [])) {
      if (!uttsByChunk[cid]) uttsByChunk[cid] = [];
      if (uttsById[a.utt_id]) uttsByChunk[cid].push(uttsById[a.utt_id]);
    }
  }
  const mById = {};
  for (const m of scene.abstraction.meaning_codes) mById[m.code] = m;
  return { beats, beatIx, beatList, uttsByBeat, uttsById, chunksById, annByUtt, uttsByChunk, mById };
}

function esc(s) {
  return String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}

function renderStats() {
  const scene = getScene();
  const ev = RUN_META[currentRun]?.eval || {};
  const counts = ev.structure?.counts || {};
  const ped = ev.structure?.chunk_pedagogy || {};
  const jev = ev.jev_routing || {};
  const el = document.getElementById("statStrip");
  el.innerHTML = `
    <div class="stat-card">
      <div class="k">Beats (NPC / Learner)</div>
      <div class="v">${counts.npc_beats ?? "?"} / ${counts.learner_beats ?? "?"}</div>
      <div class="note">${counts.interactions ?? "?"} interactions · ${counts.blackboard_slots ?? "?"} blackboard slots</div>
    </div>
    <div class="stat-card">
      <div class="k">Asymmetry (NPC / Lrn)</div>
      <div class="v">${counts.avg_npc_utts_per_beat ?? "?"} vs ${counts.avg_learner_utts_per_beat ?? "?"}</div>
      <div class="note">${counts.asymmetry_ratio ?? "?"}× comp-to-prod ratio (${counts.utterances_total ?? "?"} lines)</div>
    </div>
    <div class="stat-card">
      <div class="k">NPC Chunk Coverage</div>
      <div class="v" style="color:${(ped.npc_utt_chunk_coverage_pct||0)===100?'var(--green)':'var(--rose)'}">${ped.npc_utt_chunk_coverage_pct ?? "?"}%</div>
      <div class="note">${ped.npc_utts_empty_chunks ?? 0} empty NPC lines · ${counts.form_chunks ?? "?"} total chunks</div>
    </div>
    <div class="stat-card">
      <div class="k">Chunks (Prod / Comp)</div>
      <div class="v">${ped.track_counts?.prod_and_comp ?? "?"} / ${ped.track_counts?.comp_only ?? "?"}</div>
      <div class="note">${(ped.very_long_chunks_7plus||[]).length} long (7+w) · ${counts.buildup_sequences ?? 0} buildups</div>
    </div>
    <div class="stat-card">
      <div class="k">Jev Self-Routing</div>
      <div class="v" style="color:${(jev.confident_self_route_accuracy||0)>=0.99?'var(--green)':'var(--amber)'}">${jev.confident_self_route_accuracy != null ? (jev.confident_self_route_accuracy*100).toFixed(1)+'%' : 'n/a'}</div>
      <div class="note">≥0.70 conf · median ${jev.jev_median_latency_s ? Math.round(jev.jev_median_latency_s*1000)+'ms' : 'n/a'}</div>
    </div>
    <div class="stat-card">
      <div class="k">Model</div>
      <div class="v" style="font-size:14px; margin-top:6px;">${esc((scene.meta?.model || "").replace("google/",""))}</div>
      <div class="note">${counts.atomic_slots ?? "?"} atomic slots · ${counts.meaning_codes ?? "?"} M: codes</div>
    </div>
  `;
}

// ==================== TAB 1: ROLEPLAY ====================
function getNpcLabel(scene) {
  const sid = scene?.skeleton?.scene_id || "";
  if (/restaurant/i.test(sid)) return "🍽️ Host / Waiter";
  return "☕ Barista";
}

function initRoleplay() {
  const scene = getScene();
  const idx = buildIndices(scene);
  const bb = {};
  for (const s of scene.skeleton.blackboard_slots) {
    bb[s.name] = s.initial === "false" ? false : s.initial === "true" ? true : s.initial;
  }
  state = { history: [], bb, prevBb: { ...bb }, currentBeatId: null, lastMainNpcBeatId: null, openDrawerIndex: null };
  const firstNpc = idx.beatList.find(b => b.speaker === "npc" && b.beat_type !== "non_advancing_side_beat");
  if (firstNpc) pushNpcBeat(firstNpc.beat_id, 0);
  renderRoleplay();
}

function applyEffects(effects, textEs) {
  state.prevBb = { ...state.bb };
  if (!effects) return;
  for (const [k, v] of Object.entries(effects)) {
    if (typeof v === "string" && v.includes("|")) {
      const opts = v.split("|").map(x => x.trim());
      if (/llevar/i.test(textEs)) state.bb[k] = opts.find(x => /go|take/i.test(x)) || opts[1];
      else if (/aquí|acá/i.test(textEs)) state.bb[k] = opts.find(x => /here|dine/i.test(x)) || opts[0];
      else if (/efectivo/i.test(textEs)) state.bb[k] = opts.find(x => /cash/i.test(x)) || opts[1];
      else if (/tarjeta/i.test(textEs)) state.bb[k] = opts.find(x => /card/i.test(x)) || opts[0];
      else state.bb[k] = opts[0];
    } else {
      state.bb[k] = v;
    }
  }
  // Heuristic slot updates for merged beats (e.g. v2 dining_mode or milk_type)
  if ("milk_type" in state.bb && /almendra/i.test(textEs)) state.bb.milk_type = "almond";
  if ("milk_type" in state.bb && /avena/i.test(textEs)) state.bb.milk_type = "oat";
  if ("milk_type" in state.bb && /entera/i.test(textEs)) state.bb.milk_type = "whole";
  if ("dining_mode" in state.bb && /llevar/i.test(textEs)) state.bb.dining_mode = "to_go";
  if ("dining_mode" in state.bb && /aquí|acá/i.test(textEs)) state.bb.dining_mode = "for_here";
}

function pushNpcBeat(beatId, variantIdx) {
  const idx = buildIndices(getScene());
  const beat = idx.beats[beatId];
  const utts = idx.uttsByBeat[beatId] || [];
  if (!beat || !utts.length) return;
  const vIdx = variantIdx != null ? variantIdx : Math.floor(Math.random() * utts.length);
  applyEffects(beat.state_effects, utts[vIdx].text_es);
  state.history.push({ speaker: "npc", beatId, variantIdx: vIdx });
  state.currentBeatId = beatId;
  if (beat.beat_type !== "non_advancing_side_beat") {
    state.lastMainNpcBeatId = beatId;
  }
}

function pickLearnerResponse(beatId, uttIdx) {
  const idx = buildIndices(getScene());
  const beat = idx.beats[beatId];
  const utt = (idx.uttsByBeat[beatId] || [])[uttIdx];
  if (!beat || !utt) return;
  const isSide = beat.beat_type === "non_advancing_side_beat";
  if (!isSide) applyEffects(beat.state_effects, utt.text_es);
  state.history.push({ speaker: "learner", beatId, variantIdx: uttIdx });
  state.currentBeatId = beatId;

  const cands = (beat.next_beat_candidates || []).filter(id => idx.beats[id] && idx.beats[id].speaker === "npc");
  let nextNpc = null;
  if (isSide) {
    nextNpc = cands[0] || null;
  } else {
    const eligible = cands.filter(id => {
      const pre = idx.beats[id].preconditions || {};
      for (const [k, expected] of Object.entries(pre)) {
        if (expected === "any" || expected === null) continue;
        if (k in state.bb && String(state.bb[k]) !== String(expected)) return false;
      }
      return true;
    });
    nextNpc = eligible[0] || cands[0];
  }
  if (nextNpc) {
    pushNpcBeat(nextNpc, Math.floor(Math.random() * (idx.uttsByBeat[nextNpc] || [1]).length));
  }
  renderRoleplay();
}

function jumpToNpcBeat(beatId) {
  pushNpcBeat(beatId, Math.floor(Math.random() * (buildIndices(getScene()).uttsByBeat[beatId] || [1]).length));
  renderRoleplay();
}

function renderRoleplay() {
  const scene = getScene();
  const idx = buildIndices(scene);
  const showGloss = document.getElementById("toggleGloss").checked;
  const showChunks = document.getElementById("toggleChunks").checked;

  const log = document.getElementById("chatLog");
  log.innerHTML = state.history.map((turn, hIdx) => {
    const beat = idx.beats[turn.beatId];
    const utts = idx.uttsByBeat[turn.beatId] || [];
    const u = utts[turn.variantIdx] || utts[0];
    const ann = idx.annByUtt[u.utt_id] || { chunk_ids: [], meaning_codes: [] };
    const isNpc = turn.speaker === "npc";
    const drawerOpen = state.openDrawerIndex === hIdx;

    const chunkHtml = showChunks ? `
      <div class="msg-chunks">
        ${(ann.chunk_ids || []).length
          ? ann.chunk_ids.map(cid => {
              const c = idx.chunksById[cid];
              if (!c) return "";
              const cls = c.track === "prod_and_comp" ? "prod" : "comp";
              return `<span class="chunk-pill ${cls}" onclick="openChunkModal('${esc(cid)}')" title="${esc(c.english)} (${esc(c.track)})">${esc(c.text_es)}</span>`;
            }).join("")
          : `<span class="badge b-rose">⚠ 0 chunks tagged!</span>`}
      </div>` : "";

    const drawerHtml = (isNpc && drawerOpen) ? `
      <div class="variant-drawer">
        <div style="font-size:11px; color:var(--muted);">All ${utts.length} comprehension variants for <span class="mono">${esc(turn.beatId)}</span> (click to switch):</div>
        ${utts.map((v, vi) => `
          <button class="variant-opt ${vi===turn.variantIdx?'selected':''}" onclick="switchVariant(${hIdx}, ${vi})">
            <span class="badge b-muted" style="margin-right:6px;">${DIALECT_FLAGS[v.dialect] || esc(v.dialect)}</span>
            <span class="badge b-muted" style="margin-right:6px;">${esc(v.register)}</span>
            <strong>${esc(v.text_es)}</strong>
            ${showGloss ? `<div style="color:var(--muted); font-size:11.5px; margin-top:2px;">${esc(v.english_gloss)}</div>` : ""}
          </button>
        `).join("")}
      </div>` : "";

    return `
      <div class="msg ${isNpc ? 'npc' : 'learner'}">
        <div class="msg-head">
          <div>
            <strong>${isNpc ? getNpcLabel(scene) : "🧑 Learner"}</strong>
            ${beat?.beat_type === "non_advancing_side_beat" ? `<span class="badge b-amber" style="margin-left:5px;">Side Beat</span>` : ""}
            <span class="badge b-muted" style="margin-left:5px;">${DIALECT_FLAGS[u.dialect] || esc(u.dialect)}</span>
            <span class="badge b-muted">${esc(u.register)}</span>
            <span class="mono" style="margin-left:4px; opacity:0.8;">${esc(turn.beatId)}</span>
          </div>
          <div style="display:flex; gap:5px;">
            <button class="btn" style="padding:3px 7px;" onclick="speakEs('${esc(u.text_es).replace(/'/g,"\\'")}', '${esc(u.dialect)}')" title="Listen">🔊</button>
            ${isNpc ? `<button class="btn" style="padding:3px 7px;" onclick="rerollVariant(${hIdx})" title="Randomize barista phrasing">🎲</button>` : ""}
            ${isNpc ? `<button class="btn" style="padding:3px 7px;" onclick="toggleDrawer(${hIdx})">${drawerOpen ? "Hide" : utts.length + " variants"}</button>` : ""}
          </div>
        </div>
        <div class="msg-es">${esc(u.text_es)}</div>
        ${showGloss ? `<div class="msg-en">${esc(u.english_gloss)}</div>` : ""}
        ${chunkHtml}
        ${drawerHtml}
      </div>
    `;
  }).join("");
  log.scrollTop = log.scrollHeight;

  // Render available learner choices (if last turn was a side-beat reply, show choices for lastMainNpcBeatId!)
  const lastTurn = state.history[state.history.length - 1];
  const rawLastBeat = lastTurn ? idx.beats[lastTurn.beatId] : null;
  const effectiveBeat = (rawLastBeat && rawLastBeat.beat_type === "non_advancing_side_beat" && state.lastMainNpcBeatId)
    ? idx.beats[state.lastMainNpcBeatId]
    : rawLastBeat;
  const lastBeat = effectiveBeat;
  const choiceBox = document.getElementById("choiceBox");
  const sideBeats = idx.beatList.filter(b => b.speaker === "learner" && b.beat_type === "non_advancing_side_beat");

  const sidePanelHtml = (sideBeats.length && !state.bb.closed) ? `
    <details style="margin-top:12px; background:var(--surface2); border:1px solid var(--border); border-radius:10px; padding:10px 12px;">
      <summary style="cursor:pointer; font-size:12.5px; font-weight:600; color:var(--amber);">
        💬 Side Questions & Repairs — Ask Anytime (${sideBeats.length} non-advancing beats)
      </summary>
      <div style="margin-top:10px; display:flex; flex-direction:column; gap:8px;">
        ${sideBeats.map(sb => {
          const sutts = idx.uttsByBeat[sb.beat_id] || [];
          const u0 = sutts[0];
          if (!u0) return "";
          return `
            <button class="learner-choice-btn" style="padding:8px 10px;" onclick="pickLearnerResponse('${esc(sb.beat_id)}', 0)">
              <span class="es" style="font-size:13.5px;">${esc(u0.text_es)} <span class="badge b-amber" style="margin-left:6px;">${esc(sb.beat_id.replace(/^lrn_/,""))}</span></span>
              <span class="en">${esc(u0.english_gloss)}</span>
            </button>
          `;
        }).join("")}
      </div>
    </details>
  ` : "";

  if (!lastBeat) {
    choiceBox.innerHTML = "";
  } else {
    const nextIds = lastBeat.next_beat_candidates || [];
    const learnerNext = nextIds.filter(id => idx.beats[id] && idx.beats[id].speaker === "learner" && idx.beats[id].beat_type !== "non_advancing_side_beat");
    const npcNext = nextIds.filter(id => idx.beats[id] && idx.beats[id].speaker === "npc");

    const prevLearner = [...state.history].reverse().find(h => h.speaker === "learner" && idx.beats[h.beatId]?.beat_type !== "non_advancing_side_beat");
    const altNpcBranches = prevLearner
      ? (idx.beats[prevLearner.beatId].next_beat_candidates || []).filter(id => idx.beats[id]?.speaker === "npc" && id !== lastTurn.beatId)
      : [];

    if (learnerNext.length) {
      choiceBox.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px; flex-wrap:wrap; gap:6px;">
          <strong style="font-size:13px;">Choose Learner Response (Production Options):</strong>
          ${altNpcBranches.length ? `<div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap;">
            <span style="font-size:11px; color:var(--muted);">Or trigger NPC branch:</span>
            ${altNpcBranches.map(nid => `<button class="btn" style="padding:3px 8px; font-size:11px;" onclick="replaceLastNpc('${esc(nid)}')">⚡ ${esc(nid.replace(/^npc_/,""))}</button>`).join("")}
          </div>` : ""}
        </div>
        ${learnerNext.map(bid => {
          const b = idx.beats[bid];
          const utts = idx.uttsByBeat[bid] || [];
          return `
            <div class="choice-group">
              <div class="choice-group-head">
                <div><span class="badge b-green">${esc(b.frequency)}</span> <strong style="color:var(--text); margin-left:4px;">${esc(b.intent_label)}</strong></div>
                <span class="mono">${esc(bid)}</span>
              </div>
              <div class="choice-options">
                ${utts.map((u, ui) => `
                  <button class="learner-choice-btn" onclick="pickLearnerResponse('${esc(bid)}', ${ui})">
                    <span class="es">${esc(u.text_es)} <span class="badge b-muted" style="margin-left:6px;">${esc(u.role)}</span></span>
                    <span class="en">${esc(u.english_gloss)}</span>
                  </button>
                `).join("")}
              </div>
            </div>
          `;
        }).join("")}
        ${sidePanelHtml}
      `;
    } else if (npcNext.length) {
      choiceBox.innerHTML = `
        <div style="font-size:13px; color:var(--amber); margin-bottom:8px;">
          ⚠ This NPC beat transitions directly to another NPC beat (no learner turn in between):
        </div>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          ${npcNext.map(nid => `<button class="btn btn-primary" onclick="jumpToNpcBeat('${esc(nid)}')">Continue to ${esc(nid)} →</button>`).join("")}
        </div>
        ${sidePanelHtml}
      `;
    } else {
      choiceBox.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; padding:10px 12px; background:var(--green-soft); border:1px solid rgba(52,211,153,0.35); border-radius:10px;">
          <div><strong>✅ Scene Complete!</strong> <span style="font-size:12.5px; color:var(--muted);">Try restarting and taking a different path (complication, cash vs. card, side questions).</span></div>
          <button class="btn btn-primary" onclick="initRoleplay()">↺ Play Again</button>
        </div>
      `;
    }
  }

  // Blackboard table
  document.getElementById("bbBody").innerHTML = scene.skeleton.blackboard_slots.map(s => {
    const val = state.bb[s.name];
    const changed = String(val) !== String(state.prevBb[s.name]);
    const active = val !== false && val !== null && val !== "unset" && val !== "unknown" && val !== "undecided" && val !== "unselected" && val !== "none";
    return `
      <tr>
        <td class="mono">${esc(s.name)}</td>
        <td class="bb-val ${changed ? 'bb-changed' : ''}" style="${active && !changed ? 'color:#9bb4ff;' : ''}">${esc(String(val))}</td>
      </tr>
    `;
  }).join("");

  // Active beat inspector
  if (lastBeat) {
    const note = lastBeat.runtime_notes || lastBeat.beat_coherence_rule || "(none)";
    document.getElementById("beatInspector").innerHTML = `
      <div style="margin-bottom:6px;"><strong style="color:var(--text);">${esc(lastBeat.beat_id)}</strong> <span class="badge b-blue">${esc(lastBeat.frequency)}</span></div>
      <div style="margin-bottom:8px;">${esc(lastBeat.intent_label)}</div>
      <div style="padding:8px 10px; background:var(--surface2); border-radius:8px; border:1px solid var(--border); margin-bottom:8px;">
        <div style="font-size:11px; text-transform:uppercase; color:var(--muted); margin-bottom:3px;">Runtime / Coherence Note</div>
        <div style="color:var(--text);">${esc(note)}</div>
      </div>
      <div style="font-size:11.5px;"><strong>Preconditions:</strong> <span class="mono">${esc(JSON.stringify(lastBeat.preconditions || {}))}</span></div>
      <div style="font-size:11.5px; margin-top:3px;"><strong>State Effects:</strong> <span class="mono">${esc(JSON.stringify(lastBeat.state_effects || {}))}</span></div>
    `;
  }
}

window.rerollVariant = function(hIdx) {
  const turn = state.history[hIdx];
  const utts = buildIndices(getScene()).uttsByBeat[turn.beatId] || [];
  if (utts.length <= 1) return;
  let next = (turn.variantIdx + 1) % utts.length;
  turn.variantIdx = next;
  renderRoleplay();
};
window.switchVariant = function(hIdx, vi) {
  state.history[hIdx].variantIdx = vi;
  renderRoleplay();
};
window.toggleDrawer = function(hIdx) {
  state.openDrawerIndex = state.openDrawerIndex === hIdx ? null : hIdx;
  renderRoleplay();
};
window.replaceLastNpc = function(newNpcBeatId) {
  if (state.history.length && state.history[state.history.length - 1].speaker === "npc") {
    state.history.pop();
  }
  pushNpcBeat(newNpcBeatId, 0);
  renderRoleplay();
};
window.pickLearnerResponse = pickLearnerResponse;
window.jumpToNpcBeat = jumpToNpcBeat;
window.initRoleplay = initRoleplay;
window.speakEs = speakEs;

// ==================== TAB 2: CHUNKS & BUILDUPS ====================
function renderBuildups() {
  const scene = getScene();
  const seqs = scene.abstraction.buildup_sequences || [];
  const quiz = document.getElementById("quizModeToggle").checked;
  const grid = document.getElementById("buildupGrid");
  if (!seqs.length) {
    grid.innerHTML = `<div style="color:var(--muted); font-size:13px;">This run (${esc(currentRun)}) did not generate standalone Pimsleur buildup sequences (added in v2/v3).</div>`;
    return;
  }
  grid.innerHTML = seqs.map(seq => `
    <div class="buildup-card">
      <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
        <strong style="font-size:14px;">${esc(seq.title)}</strong>
        <span class="badge b-green mono">${esc(seq.beat_id)}</span>
      </div>
      ${seq.steps.map(st => `
        <div class="buildup-step" onclick="this.querySelector('.es').classList.toggle('blurred')">
          <div class="num">${st.step}</div>
          <div style="flex:1;">
            <div class="en">${esc(st.prompt_en)}</div>
            <div class="es ${quiz ? 'blurred' : ''}">${esc(st.target_es)}</div>
          </div>
          <button class="btn" style="padding:3px 7px;" onclick="event.stopPropagation(); speakEs('${esc(st.target_es).replace(/'/g,"\\'")}', 'neutral_latam')">🔊</button>
        </div>
      `).join("")}
    </div>
  `).join("");
}

function populateMFilter() {
  const scene = getScene();
  const sel = document.getElementById("mFilter");
  const cur = sel.value;
  sel.innerHTML = `<option value="all">All M: codes (${scene.abstraction.meaning_codes.length})</option>` +
    scene.abstraction.meaning_codes.map(m => `<option value="${esc(m.code)}">${esc(m.code)}</option>`).join("");
  if ([...sel.options].some(o => o.value === cur)) sel.value = cur;
}

function renderChunks() {
  const scene = getScene();
  const idx = buildIndices(scene);
  const q = document.getElementById("chunkSearch").value.trim().toLowerCase();
  const track = document.getElementById("trackFilter").value;
  const dialect = document.getElementById("dialectFilter").value;
  const len = document.getElementById("lenFilter").value;
  const mc = document.getElementById("mFilter").value;

  const filtered = scene.abstraction.form_chunks.filter(c => {
    if (track !== "all" && c.track !== track) return false;
    if (dialect !== "all" && c.dialect !== dialect) return false;
    if (mc !== "all" && !(c.meaning_codes || []).includes(mc)) return false;
    const wc = wordCount(c.text_es);
    if (len === "1" && wc !== 1) return false;
    if (len === "2-5" && (wc < 2 || wc > 5)) return false;
    if (len === "6+" && wc < 6) return false;
    if (q) {
      const hay = `${c.chunk_id} ${c.text_es} ${c.english} ${c.explainer_note || ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  document.getElementById("chunkCountLabel").textContent = `${filtered.length} / ${scene.abstraction.form_chunks.length}`;
  document.getElementById("chunkGrid").innerHTML = filtered.map(c => {
    const wc = wordCount(c.text_es);
    const exs = idx.uttsByChunk[c.chunk_id] || [];
    return `
      <div class="chunk-card" onclick="openChunkModal('${esc(c.chunk_id)}')">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
          <div class="es">${esc(c.text_es)}</div>
          <button class="btn" style="padding:2px 6px;" onclick="event.stopPropagation(); speakEs('${esc(c.text_es).replace(/'/g,"\\'")}', '${esc(c.dialect)}')">🔊</button>
        </div>
        <div class="en">${esc(c.english)}</div>
        <div class="meta">
          <span class="badge ${c.track==='prod_and_comp'?'b-green':'b-purple'}">${c.track==='prod_and_comp'?'Prod + Comp':'Comp Only'}</span>
          <span class="badge b-muted">${DIALECT_FLAGS[c.dialect] || esc(c.dialect)}</span>
          <span class="badge ${wc>=7?'b-amber':wc===1?'b-rose':'b-muted'}">${wc}w</span>
          <span class="badge b-blue">${exs.length} utt${exs.length===1?'':'s'}</span>
          ${(c.meaning_codes||[]).map(m => `<span class="badge b-muted mono">${esc(m)}</span>`).join("")}
        </div>
        ${c.explainer_note ? `<div class="note">${esc(c.explainer_note)}</div>` : ""}
      </div>
    `;
  }).join("");
}

window.openChunkModal = function(cid) {
  const scene = getScene();
  const idx = buildIndices(scene);
  const c = idx.chunksById[cid];
  if (!c) return;
  const exs = idx.uttsByChunk[cid] || [];
  document.getElementById("chunkModalBody").innerHTML = `
    <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; margin-bottom:10px;">
      <span class="mono" style="font-size:12px; color:var(--muted);">${esc(c.chunk_id)}</span>
      <button class="btn" onclick="document.getElementById('chunkModal').classList.remove('open')">✕ Close</button>
    </div>
    <div style="font-size:21px; font-weight:700; color:#fff;">${esc(c.text_es)} <button class="btn" style="margin-left:6px;" onclick="speakEs('${esc(c.text_es).replace(/'/g,"\\'")}', '${esc(c.dialect)}')">🔊 Listen</button></div>
    <div style="font-size:14px; color:var(--muted); margin-top:4px;">${esc(c.english)}</div>
    <div style="display:flex; flex-wrap:wrap; gap:6px; margin-top:10px;">
      <span class="badge ${c.track==='prod_and_comp'?'b-green':'b-purple'}">${esc(c.track)}</span>
      <span class="badge b-muted">${DIALECT_FLAGS[c.dialect] || esc(c.dialect)}</span>
      ${(c.meaning_codes||[]).map(m => `<span class="badge b-blue mono">${esc(m)}</span>`).join("")}
    </div>
    ${c.explainer_note ? `<div style="margin-top:12px; padding:10px 12px; background:var(--surface2); border-radius:9px; font-size:13px;">${esc(c.explainer_note)}</div>` : ""}
    ${(c.buildup_from||[]).length ? `<div style="margin-top:10px; font-size:12.5px;"><strong>Builds from:</strong> ${c.buildup_from.map(b => `<span class="badge b-green">${esc(idx.chunksById[b]?.text_es || b)}</span>`).join(" ")}</div>` : ""}
    <div style="margin-top:14px;">
      <div style="font-size:12px; text-transform:uppercase; color:var(--muted); margin-bottom:6px;">Used in ${exs.length} Scene Utterance${exs.length===1?'':'s'}</div>
      ${exs.length ? exs.map(u => `
        <div style="padding:8px 10px; background:var(--surface2); border-radius:8px; margin-bottom:6px; border:1px solid var(--border);">
          <div style="font-size:11px; color:var(--muted); margin-bottom:3px;">
            <strong>${u.speaker==='npc'?'☕ Barista':'🧑 Learner'}</strong> · <span class="mono">${esc(u.beat_id)}</span> · ${DIALECT_FLAGS[u.dialect] || esc(u.dialect)}
          </div>
          <div style="font-size:13.5px; color:#fff;">${esc(u.text_es)}</div>
          <div style="font-size:12px; color:var(--muted);">${esc(u.english_gloss)}</div>
        </div>
      `).join("") : `<div style="font-size:12.5px; color:var(--muted);">No concrete utterances directly tagged with this chunk.</div>`}
    </div>
  `;
  document.getElementById("chunkModal").classList.add("open");
};

// ==================== TAB 3: SCENE MAP & SLOTS ====================
let slotSelections = {};

function renderMapAndSlots() {
  const scene = getScene();
  const idx = buildIndices(scene);
  slotSelections = {};
  for (const s of scene.abstraction.atomic_slots) slotSelections[s.slot_id] = 0;
  renderSlotTester();

  document.getElementById("sceneMapContainer").innerHTML = scene.skeleton.interactions.map((ix, i) => `
    <div class="ix-block">
      <div style="display:flex; justify-content:space-between; align-items:baseline; gap:10px; flex-wrap:wrap;">
        <h2 style="margin:0;">Interaction ${i+1}: ${esc(ix.title)}</h2>
        <span class="mono" style="font-size:12px; color:var(--muted);">${esc(ix.interaction_id)} · ${ix.beats.length} beats</span>
      </div>
      <div style="font-size:13px; color:var(--muted); margin-top:4px;">${esc(ix.summary)}</div>
      ${ix.beats.map(b => {
        const utts = idx.uttsByBeat[b.beat_id] || [];
        return `
          <div class="beat-card ${b.speaker}">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
              <div>
                <span class="badge ${b.speaker==='npc'?'b-purple':'b-green'}">${b.speaker==='npc'?'NPC (Comp)':'Learner (Prod)'}</span>
                <span class="badge b-blue">${esc(b.frequency)}</span>
                <strong style="margin-left:6px; font-size:14px;">${esc(b.intent_label)}</strong>
              </div>
              <span class="mono" style="font-size:11.5px; color:var(--muted);">${esc(b.beat_id)}</span>
            </div>
            <div style="font-size:11.5px; color:var(--muted); margin-top:5px;">
              Next: <span class="mono">${esc((b.next_beat_candidates||[]).join(", ") || "END")}</span>
              ${(b.can_bundle_with||[]).length ? ` · Can bundle: <span class="mono">${esc(b.can_bundle_with.join(", "))}</span>` : ""}
            </div>
            <div class="utt-list">
              ${utts.map(u => {
                const ann = idx.annByUtt[u.utt_id];
                const nChunks = (ann?.chunk_ids || []).length;
                return `
                  <div class="utt-row">
                    <div>
                      <strong>${esc(u.text_es)}</strong>
                      <span style="color:var(--muted); margin-left:6px;">— ${esc(u.english_gloss)}</span>
                    </div>
                    <div style="display:flex; gap:5px; align-items:center;">
                      <span class="badge b-muted">${DIALECT_FLAGS[u.dialect] || esc(u.dialect)}</span>
                      <span class="badge ${nChunks?'b-blue':'b-rose'}">${nChunks} chunk${nChunks===1?'':'s'}</span>
                    </div>
                  </div>
                `;
              }).join("")}
            </div>
          </div>
        `;
      }).join("")}
    </div>
  `).join("");

  document.getElementById("mTable").innerHTML = `
    <thead><tr><th>Code</th><th>Description</th><th>Jev Grading Prompt (noul)</th></tr></thead>
    <tbody>
      ${scene.abstraction.meaning_codes.map(m => `
        <tr>
          <td class="mono" style="color:#9bb4ff; white-space:nowrap;">${esc(m.code)}</td>
          <td>${esc(m.description)}</td>
          <td style="color:var(--muted);">${esc(m.grading_prompt)}</td>
        </tr>
      `).join("")}
    </tbody>
  `;
}

function renderSlotTester() {
  const scene = getScene();
  const anns = scene.abstraction.annotated_utterances;
  document.getElementById("slotTester").innerHTML = scene.abstraction.atomic_slots.map(s => {
    const selIdx = slotSelections[s.slot_id] || 0;
    const val = s.values[selIdx]?.es || "";
    const matchingTemplates = [...new Set(anns.map(a => a.template_es).filter(t => t && t.includes("{" + s.slot_id + "}")))].slice(0, 3);
    return `
      <div class="slot-card">
        <div style="display:flex; justify-content:space-between; align-items:center;">
          <strong class="mono" style="color:var(--green);">{${esc(s.slot_id)}}</strong>
          <span class="badge b-muted">${s.values.length} values</span>
        </div>
        <div style="font-size:12px; color:var(--muted); margin-top:4px;">${esc(s.description)}</div>
        <div class="slot-pills">
          ${s.values.map((v, vi) => `
            <button class="slot-pill ${vi===selIdx?'active':''}" onclick="selectSlotVal('${esc(s.slot_id)}', ${vi})" title="${esc(v.en)}">${esc(v.es)}</button>
          `).join("")}
        </div>
        ${matchingTemplates.length ? `
          <div style="margin-top:10px; padding-top:8px; border-top:1px dashed var(--border); font-size:12.5px;">
            <div style="font-size:11px; color:var(--muted); margin-bottom:4px;">Live Template Preview:</div>
            ${matchingTemplates.map(t => `<div style="margin-top:3px; color:#fff;">${esc(t).replaceAll("{"+s.slot_id+"}", `<span style="color:var(--green); text-decoration:underline;">${esc(val)}</span>`)}</div>`).join("")}
          </div>
        ` : ""}
      </div>
    `;
  }).join("");
}
window.selectSlotVal = function(sid, vi) {
  slotSelections[sid] = vi;
  renderSlotTester();
};

// ==================== INIT & EVENTS ====================
function switchRun(tag) {
  currentRun = tag;
  renderStats();
  initRoleplay();
  populateMFilter();
  renderBuildups();
  renderChunks();
  renderMapAndSlots();
}

const runSelect = document.getElementById("runSelect");
for (const [tag, label] of Object.entries(RUN_META)) {
  const opt = document.createElement("option");
  opt.value = tag;
  opt.textContent = label.label;
  runSelect.appendChild(opt);
}
runSelect.addEventListener("change", e => switchRun(e.target.value));

document.querySelectorAll(".tab-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab-btn").forEach(b => b.classList.remove("active"));
    btn.classList.add("active");
    const target = btn.dataset.tab;
    ["roleplay", "chunks", "map"].forEach(t => {
      document.getElementById("tab-" + t).classList.toggle("hidden", t !== target);
    });
  });
});

document.getElementById("toggleGloss").addEventListener("change", renderRoleplay);
document.getElementById("toggleChunks").addEventListener("change", renderRoleplay);
document.getElementById("resetRpBtn").addEventListener("click", initRoleplay);
document.getElementById("quizModeToggle").addEventListener("change", renderBuildups);
["chunkSearch", "trackFilter", "dialectFilter", "lenFilter", "mFilter"].forEach(id => {
  document.getElementById(id).addEventListener("input", renderChunks);
  document.getElementById(id).addEventListener("change", renderChunks);
});
document.getElementById("chunkModal").addEventListener("click", e => {
  if (e.target.id === "chunkModal") e.target.classList.remove("open");
});

switchRun(currentRun);
</script>
</body>
</html>
"""


def main():
    scenes = {}
    run_meta = {}
    for tag, label in RUN_ORDER:
        sp = os.path.join(RUNS_DIR, tag, "scene_complete.json")
        ep = os.path.join(RUNS_DIR, tag, "eval_report.json")
        if os.path.exists(sp):
            with open(sp) as f:
                scenes[tag] = json.load(f)
            ev = json.load(open(ep)) if os.path.exists(ep) else {}
            run_meta[tag] = {"label": label, "eval": ev}

    html = HTML_TEMPLATE.replace(
        "__SCENES_JSON__",
        json.dumps(scenes, ensure_ascii=False).replace("</", "<\\/"),
    ).replace(
        "__RUN_META_JSON__",
        json.dumps(run_meta, ensure_ascii=False).replace("</", "<\\/"),
    )

    with open(OUT_HTML, "w") as f:
        f.write(html)
    print(f"Built {OUT_HTML} ({len(html):,} bytes) embedding runs: {list(scenes.keys())}")


if __name__ == "__main__":
    main()

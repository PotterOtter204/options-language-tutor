# Language Practice App — Architecture & Experiment Handoff

## 1. Product Vision & Core Loop
Build a free, ultra-low-marginal-cost spoken language practice app that maximizes **transfer-appropriate processing (TAP)** through high-volume spoken retrieval and meaning-based grading (no multiple-choice or fill-in-the-blank crutches).

**Progression Pathway:**
1. **Isolated Chunk Practice** (EN ↔ ES spoken translation + optional before/after explainer card)
2. **Longer Passage / Multi-Chunk Assembly** (templated sentences with dynamic slots)
3. **Limited / Mini-Goal** (short constrained interaction, or **Challenge-First** test-out entry for non-beginners)
4. **Full Multi-Turn Roleplay** (goal-driven scene where learner chooses any rational path; NPC dynamically weights comprehension lines toward low-mastery chunks)

**Target Scenarios:** Closed-loop transactional scenes first (cafés, taxis, hotels, shops). Open-ended social scenes (parties) scoped into concrete micro-goals (e.g., find a shared interest, exit politely, tell a 3-sentence story).

---

## 2. Validated Tech Stack & Benchmarks

### Semantic Grading & Routing: `typesafe/jev-1.13` (OpenRouter Decisions API)
- **Pricing:** ~$0.042 / 1M input tokens, $0 output tokens.
- **Validated via `jev_eval.py`:**
  - **Test 1 (Meaning Grading):** **100.0% (57/57)** across exact, paraphrase, broken grammar (pass) and near-miss, missing, wrong (fail). Word-matching baseline maxed at 61.4%. Median **264 ms**, ~$0.000017/call (~407 input tokens).
  - **Test 2 (Routing, 21 café nodes + `none_fit`):** **100.0% (32/32)** overall, 100% off-tree detection. At `0.70` confidence cutoff: 96.9% acted on (100% right), 3.1% asked to repeat. Median **271 ms**, ~$0.000036/call (~869 input tokens).
  - **Test 2 (Routing, 61 nodes across scenes):** **100.0% (32/32)**, median **272 ms**, ~$0.000078/call (~1,847 input tokens).
- **Cost Rule:** Always **prune routing nodes to the active scene** (~20–25 nodes, ~$0.000036/turn) rather than sending 200 global nodes (~$0.000235/turn). Batch multiple `noul` / `score` / `choice` questions into a single request against one shared `state`.

### On-Device Audio (ASR / Optional TTS & Fallback) — *Decision Deferred Pending Real-User Data*
- **Current Prototype:** Local `LFM3-Omni-2B` with steering (see steering_method.txt) toward expected L2 output (subjectively helps beginner L2 ASR without oversteering).
- **Upgrade Path:** Prefer **`LFM3-Audio-2B`** over `LFM3-Omni-2B` (drops unused vision encoder, better speech benchmarks, 18–19 languages, 24 kHz TTS). Can optionally handle 1-turn graceful `none_fit` pivots and dynamic slot TTS (prices/orders), or a future local free-flow mode.
- **Lighter Alternative to Benchmark:** **`Parakeet TDT 0.6B v3`** (~450–640 MB, very fast on mobile, built-in word-level timestamps for latency tracking, 25 European languages only, no prompt-based steering).

---

## 3. Data Model: Meaning Codes (`M:`) vs. Form Chunks (`F:`)

To solve the tension between **meaning-based grading** and **form-based mastery tracking**, separate every skill into two linked layers—each tracked across **4 independent traces** (`M-comp`, `M-prod`, `F-comp`, `F-prod`) with **global cross-scene IDs** (so `"¿Cuánto es?"` transfers across Café, Taxi, and Shop):

- **Normalized Meaning Codes (`M:`):** Language-agnostic semantic atoms (e.g., `M:REQ_ITEM`, `M:QTY_2`, `M:MOD_OAT`, `M:TAKEAWAY`).
- **Surface Form Chunks (`F:`):** Specific L2 constructions mapped to `M:` codes, with offline-compiled regex/lemma patterns (e.g., `F:quisiera` → `M:REQ_ITEM`, `F:me_pones` → `M:REQ_ITEM`).

### Linguistic Template & Dialect Rules
- **Atomic Agreement Slots:** Bundle determiner + noun as one slot (`[un café]`, `[una cerveza]`, `[dos cervezas]`) to avoid gender/number agreement bugs in templates and build natural acoustic chunks.
- **Overlapping Buildup Chunks:** Avoid choppy word-by-word splits; use Pimsleur-style overlapping chunks (*con leche* → *un café con leche* → *Quisiera un café con leche*) to preserve prosody and handle clitics/discontinuous negation.
- **Comprehension vs. Production Asymmetry:** Keep **production** narrow and locked to one default dialect/register per course; make **comprehension** wide with varied native phrasings, contractions, and regional accents.

---

## 4. Credit Assignment & Grading Pipeline

### Stage A: Drills & Multi-Chunk Passages (1 Batched Jev Call + Local Regex)
1. **Cache Check:** Normalize transcript (lowercase, strip accents/punctuation/fillers) and check backend `(prompt_id, normalized_transcript)` cache (~75–85% hit rate at scale → $0).
2. **Single Batched Jev Call (on cache miss):**
   - `same_meaning` (`noul`) per expected `M:` code
   - `right_lang` (`noul` ≥ 0.70, prevents English echo passing)
   - `grammar` / `naturalness` (`score` 0–2)
   - *Guardrail:* Pair with a $0 deterministic lexical number/slot parser so swapped quantities (`tres` vs `dos`) never slip past a single-sentence `noul`.
3. **Local Regex Scan (Gated Behind Jev Pass):** Run compiled stem/proximity regexes for *all* `F:` chunks linked to passed `M:` codes (with small Levenshtein fallback *only* after Jev confirms `M:` to tolerate 1-char ASR typos).
4. **Update Matrix:**
   - **Jev Pass + Expected `F:` match:** Credit `M:` + expected `F:` (scaled by latency & grammar; broken grammar = "yellow pass" with audio recast to prevent fossilization).
   - **Jev Pass + Alternate `F:` match:** Credit `M:` + alternate `F:`; leave expected `F:` untouched.
   - **Jev Pass + No `F:` match:** Credit `M:` only; log transcript offline to expand paraphrase regexes.
   - **Jev Fail:** Do **not** credit any matched `F:`; penalize only the specific failed `M:` code (partial failures in long sentences still credit passed chunks).

### Stage B: Multi-Turn Roleplay (1 Blocking Call + Optional Async 2nd Call)
- **Call 1 (Blocking, ~250 ms):** Jev `choice` routes utterance to active scene beat/node + `naturalness` `score`. NPC plays pre-cached CDN audio immediately ($0 TTS).
- **Call 2 (Async / Conditional):** Only fire in the background if the routed node bundles multiple sub-meanings and local regex didn't cleanly resolve them.
- **Implicit Comprehension Credit:** Responding appropriately to an NPC line without Replay/Hint updates `M-comp` and `F-comp`.

---

## 5. Roleplay State Machine & Scaffolding

- **Deterministic Blackboard:** Track scene slots (`ordered_items`, `milk_set`, `takeaway_set`, `paid`, `complication_triggered`). Compound learner turns populate multiple slots so the NPC filters out redundant follow-up beats.
- **Mastery-Weighted NPC Selection:** Among eligible next beats/variants, weight selection inversely by learner's `F-comp` / `M-comp` mastery (`weight = (100 - mastery) + 15`) so weak comprehension chunks surface naturally.
- **4-Rung Stuck-State Ladder:** (1) Slow 0.8x pre-recorded replay → (2) L2 transcript peek → (3) L1 intent hint → (4) Shadow rescue (L2 phrase + audio to repeat). Log rung used to schedule post-scene micro-drills.

---

## 6. Scheduler, UX & Unit Economics

- **FSRS-6 Scheduling:** Track Stability/Difficulty/Retrievability per node. Schedule **composite sentences/mini-goals** that refresh 3–5 due chunks at once; weight mastery updates by task load (`0.6x` isolated → `1.0x` passage → `1.3x` roleplay). Cap daily review debt.
- **Latency as Automaticity Metric:** Cap mastery below "Mastered" until speech-onset latency drops under threshold (`< 2.0s` isolated, `< 3.0s` full beat).
- **Audio UX:** Play prompt audio → auto-start recording immediately → learner taps to send. Run passive client VAD to separate onset latency from mid-sentence pauses and trim dead air. Replay pauses recording for replay duration, then resumes.
- **Cold-Start Explainer Toggle:** Per-node explainer card toggleable between *show before* (default for new frames) and *show after mistake* (default for reviews).
- **Session Pacing & Quiet Mode:** Target 4–6 minute micro-milestones (~1 Mini-Goal) alternating high-load production with fast comprehension wins to avoid vocal fatigue. Include a **Quiet Mode** (typed/headphones-only) feeding the same graph at lower weight.
- **1.5s Feedback & ASR Trust:** Auto-advance on green pass; show exact failed `M:` code + ASR transcript + 1-tap **"Misheard me — retry"** button on fails.
- **Unit Economics & Monetization:** Cached drills + pruned 25-node routing + pre-cached NPC audio = ~$0.001–$0.003/day per heavy 100-turn user (~$0.03–$0.09/mo). Keep core loop free; monetize Pro features (custom personal slot packs, custom scenario generation, offline packs, fluency diagnostics).

---

## 7. Next Steps: API-Driven Experiments for Antigravity

Before locking the final scene JSON schema, run these targeted Jev API experiments:

1. **Multi-`M:` Batched Grading Accuracy & Cost (`eval_multi_m.py`):**
   - Test 3–5 atomic `M:` `noul` questions + `right_lang` + `grammar` `score` in **one** Jev call on multi-slot sentences (e.g., *"Quisiera dos cafés con leche de avena para llevar"*).
   - Measure: per-code accuracy on partial omissions, number swaps (`dos` vs `tres`), latency impact, and exact token cost.
2. **Compound Turn Routing (`eval_compound_turns.py`):**
   - Test utterances hitting 2–3 beats at once (*"Un café para llevar y ¿dónde está el baño?"*) to see whether `choice` + a `compound_turn` `noul` (or multi-label `noul`s for top active beats) cleanly populates the blackboard without losing secondary intents.
3. **2-Tier Grammar `score` Calibration (`eval_grammar_score.py`):**
   - Verify Jev's `score` primitive reliably separates `0: Broken` (`"Yo querer café"`), `1: Understandable`, and `2: Natural` (`"Quisiera un café"`) to drive green vs. yellow drill feedback.
4. **Draft & Lint Scene #1 Schema (`cafe_v1.json`):**
   - Define the minimal JSON schema for 1 complete Café scene (Beats, `M:` codes, `F:` chunks + compiled regexes, atomic slots, Goals A/B, and NPC lines) and run an automated Jev CI lint script to catch colliding routing nodes or ambiguous `noul` prompts.
# Habla TAP Question Slate & Gemini 3.8 Flash TTS — Shared Contract

All agents MUST conform strictly to the schemas, field names, and contracts in this document.

---

## 1. Domain-General `LearnerState` Schema ("Pocket State Card")

Every state-driven activity (`assemble`, `pivot`, `state_reply`, `fact_check`, `stance_react`, `answer_and_steer`, `micro_exchange`, `mission`) carries a `state_card` object with three domain-general buckets:

```json
{
  "title": "Your plan",
  "facts": [
    {"slot": "drink", "label": "Cappuccino", "icon": "☕"},
    {"slot": "size", "label": "Medium", "icon": "📏"},
    {"slot": "milk", "label": "Oat milk", "icon": "🌾"},
    {"slot": "dining", "label": "To go", "icon": "🥡"},
    {"slot": "payment", "label": "Card", "icon": "💳"}
  ],
  "stances": [
    {"slot": "backup_pastry", "label": "Backup: cheese empanada", "icon": "🥟"},
    {"slot": "extra_food", "label": "No extra food", "icon": "🚫"}
  ],
  "agenda": [
    {"slot": "side_question", "label": "Ask about Wi-Fi", "icon": "📶"}
  ]
}
```
- `facts`, `stances`, `agenda` are each optional arrays (default `[]`).
- Each tag has `slot` (machine key, e.g. `"milk"`, `"dining"`, `"side_question"`), `label` (terse scannable tag, never a full English translation sentence), and optional `icon` (single emoji).
- Optional `changed_slots: [string]` on a `pivot` beat highlights which tag(s) flipped from Beat 1 to Beat 2.

---

## 2. Content Schema in `cafe.json` (`curriculum.tap_items` & `curriculum.micro_exchanges`)

All new items live inside `curriculum` in both `app/content/cafe.json` and `HablaApp/Habla/Resources/Content/cafe.json` (kept byte-identical), so existing `curriculum.items`, `chunk_drills`, `listen_pool`, `lessons`, `mini_roleplays`, `comprehension_conversations`, and `missions` remain 100% intact and backwards-compatible.

### 2.1 `curriculum.tap_items` (list of TAP item dicts)

Every TAP item has:
- `id`: unique string, e.g. `"cafe:tap:hear:l1:capuchino"`, `"cafe:tap:asm:l2:med_oat"`, `"cafe:tap:piv:l2:size_swap"`, `"cafe:tap:sr:l2:ask_milk"`, `"cafe:tap:fc:l2:oat_mismatch"`, `"cafe:tap:st:l5:oos_empanada"`, `"cafe:tap:as:l4:pay_and_wifi"`
- `tap_type`: one of:
  - `"hear_check"` (Rung 0 — auditory comprehension for `prod_and_comp` chunks; `kind: "comp_q"`)
  - `"assemble"` (Rung 1 — multi-chunk production from terse `state_card`; `kind: "prod"`)
  - `"pivot"` (Rung 1 — 2-beat contrastive slot flip; `kind: "prod"`, includes `step2` sub-item)
  - `"state_reply"` (Rung 2 — coupled C+P: `state_card` + unpredictable NPC question; `kind: "prod"`)
  - `"fact_check"` (Rung 2 — coupled C+P: `state_card` + NPC readback/assumption that either matches or has 1 mismatch; `kind: "prod"`)
  - `"stance_react"` (Rung 2 — coupled C+P: `state_card` with `stances` + NPC declarative statement/complication; `kind: "prod"`)
  - `"answer_and_steer"` (Rung 2 — coupled C+P: `state_card` with `facts`+`agenda` + NPC prompt → answer + side move; `kind: "prod"`)
- `kind`: `"comp_q"` for `hear_check`, `"prod"` for all others
- `lesson_id`: `"cafe:l1"` .. `"cafe:l5"`
- `tier`: integer `0` (so they do not pollute legacy tier-progress counts; pacing reads `tap_type` + `chunk_ids` + `cue_chunks`)
- `complexity`: integer `1..3`
- `group`: human-readable label (e.g. `"Hear check · Lesson 1"`, `"State reply · Lesson 2"`)
- `state_card`: `LearnerState` dict (present on all types except `hear_check`)
- `chunk_ids`: array of **existing** `form_chunks` `chunk_id`s in `cafe.json` targeted by the learner's response (for `hear_check`, the `prod_and_comp` chunk(s) being comprehension-checked)
- `meaning_codes`: array of **existing** `meaning_codes` in `cafe.json`
- `prerequisites`: `[]`
- `asr_steering`: `{"expected": [...], "boost_phrases": [...], "confusables": [...]}`

#### Type-specific fields:
1. **`hear_check`** (`kind: "comp_q"`):
   - `text_es`: short Spanish clip (native carrier containing 1–2 `prod_and_comp` chunks)
   - `english_gloss`: short English answer (used as `target` and `expected[0]`)
   - `question_en`: short English factual micro-question (e.g. `"Which milk did they ask for?"`, `"For here or to go?"`)
   - `accepted_en`: list of acceptable short English answers
   - `dialogue_es`: same as `text_es` (for seamless compatibility with `_grade_comprehension_question`)
   - `voice`: optional voice override (e.g. `"Puck"` so learners hear production vocabulary in a second voice!)
   - `chunk_ids`: the `prod_and_comp` chunk_id(s) being tested on `"c"`!
   - `meaning_codes`: existing meaning codes
2. **`assemble`** (`kind: "prod"`):
   - `state_card`: terse intent tags (`facts`, optional `stances`/`agenda`)
   - `prompt_en`: short fallback summary (used only for backend reference/legacy)
   - `target_es`, `accepted_es`: Spanish target & accepted alternatives
3. **`pivot`** (`kind: "prod"`):
   - Beat 1 fields: `state_card`, `prompt_en`, `target_es`, `accepted_es`, `chunk_ids`, `meaning_codes`, `asr_steering`
   - `step2`: a nested sub-item dict with its own `id` (e.g. `"<parent_id>:b2"`), `kind: "prod"`, `tap_type: "pivot_step2"`, `state_card` (with `changed_slots: [...]`), `prompt_en`, `target_es`, `accepted_es`, `chunk_ids`, `meaning_codes`, `asr_steering`. Both the parent and `step2` are registered in `scene.items` so each beat grades independently via `/api/grade`!
4. **Coupled Rung 2 (`state_reply`, `fact_check`, `stance_react`, `answer_and_steer`)** (`kind: "prod"`):
   - `coupled`: `true`
   - `cue_es`: Spanish line spoken by the character
   - `cue_en`: English gloss of `cue_es` (shown on reveal / comprehension miss)
   - `cue_chunks`: array of **existing** `chunk_id`s heard in `cue_es` (credited/penalized on `"c"`)
   - `cue_codes`: array of **existing** `meaning_codes` in `cue_es` (credited/penalized on `"c"`)
   - `stimulus_check`: object guiding Jev's `addressed_stimulus` check:
     ```json
     {
       "expected_slot": "milk",
       "stimulus_summary": "The barista asked which type of milk the customer wants.",
       "slot_choices": {
         "milk": "Answered about milk preference (e.g. oat, almond, whole, lactose-free)",
         "size": "Answered about drink size (small, medium, large)",
         "dining": "Answered about for here or to go",
         "payment": "Answered about payment method (cash or card)",
         "off_topic": "None of the above / off-topic or wrong"
       }
     }
     ```
     For `fact_check`:
     - `is_match`: `true` or `false`
     - `mismatch_chunks`: (when `is_match == false`) `[heard_distractor_chunk_id, expected_chunk_id]` — existing `chunk_id`s in `cafe.json` that distinguish the mismatch!
     - `slot_choices`: e.g. `{"correct_mismatch": "Politely corrected the mistaken detail (specified oat milk instead of almond)", "confirmed": "Confirmed/agreed with what the barista said without correcting", "off_topic": "Off-topic or addressed a different detail"}` with `expected_slot: "correct_mismatch"` (or `"confirmed"` when `is_match == true`).
   - `target_es`, `accepted_es`, `prompt_en` (used ONLY as a hint/fallback, NEVER displayed before answering on Rung 2!), `hint_en` (short English nudge shown only on Hint Level 1).

### 2.2 `curriculum.micro_exchanges` (Rung 3 — dynamic 2–3 turn roleplay slices)

```json
{
  "id": "cafe:mx:l2_customize",
  "lesson_id": "cafe:l2",
  "title": "Customize your drink",
  "brief": "Marta asks how you want your coffee. Answer from your plan.",
  "state_card": { ... },
  "complication": "never",
  "focus_slots": ["size_decided", "milk_decided"],
  "initial_blackboard": {
    "greeted": true,
    "item_ordered": true,
    "drink_ordered": "un_capuchino"
  },
  "required_chunks": ["F:mediano", "F:leche_de_avena"],
  "cue_chunks": ["F:de_que_tamano_lo_quiere", "F:con_que_tipo_de_leche_lo_prefiere"]
}
```
- Also add a matching `state_card` field to each existing item in `curriculum.missions` so Rung 4 (`mission_roleplay`) shares the exact same Pocket State Card UI!

---

## 3. Grading & Roleplay API Contracts (`app/server.py`, `cloud/main.py`, `LocalAPI.swift`)

### 3.1 `POST /v1/grade` & `POST /api/grade`
- Request adds optional `"used_replay": bool` (default `false`) and `"hinted": int` (default `0`).
- For **coupled items** (`item.get("coupled") == True` or `item.get("stimulus_check")`):
  - Exact-match shortcut: if transcript exactly matches an accepted answer, `addressed_stimulus` is `{"pass": True, "choice": expected_slot, "p": 1.0}`, `comp_verdict: "green"`, `prod_verdict: "green"`.
  - Jev batched call adds `"addressed_stimulus"` (`type: "choice"`, `criteria: stimulus_check["slot_choices"]`, instructions judging whether `learner_answer` logically addresses `npc_said` given `learner_state` and `stimulus_summary`).
  - Response adds (optional/present on coupled items; absent or null on legacy items):
    - `coupled`: `true`
    - `addressed_stimulus`: `{"pass": bool, "choice": str, "p": float, "expected": str}`
    - `comp_verdict`: `"green" | "red"`
    - `prod_verdict`: `"green" | "yellow" | "red"`
    - `comp_chunks`: `list[str]` (the `cue_chunks` + any `mismatch_chunks` to credit/penalize on `"c"`)
    - `comp_codes`: `list[str]` (the `cue_codes` to credit/penalize on `"c"`)
  - Overall `verdict` / `reason` rule (2×2 matrix):
    - If `lang < LANG_AT` → `verdict = "red"`, `reason = "wrong_language"`.
    - Else if `not addressed_stimulus.pass` → `verdict = "red"`, `reason = "comprehension_mismatch"`, `comp_verdict = "red"`, `prod_verdict = "green" if (same_ok and number_ok) else "red"`.
    - Else (`addressed_stimulus.pass` is True) → `comp_verdict = "green"`, and `prod_verdict` / overall `verdict` follow the normal production rules (`"green"`, `"yellow"`, or `"red"` with `reason = "number" | "meaning"`).
- **Credit Assignment in `LocalAPI.commitGrade` (and `app/server.py`):**
  - If `coupled`:
    - When `comp_verdict == "green"` and `used_replay == false` and `hinted == 0`: credit `comp_chunks` & `comp_codes` on trace `"c"` (and `creditChunks(..., "c", ...)`).
    - When `comp_verdict == "red"` (i.e. `reason == "comprehension_mismatch"`): on confirmed miss (`/api/srs/penalty`), penalize `comp_chunks` & `comp_codes` on `"c"`, leave `"p"` untouched, and return a comprehension repair (`hear_check` or `listen` on the missed cue chunk)!
    - When `comp_verdict == "green"` and `prod_verdict != "red"`: credit `"p"` as usual on matched `M:` / `F:` chunks!
    - When `comp_verdict == "green"` and `prod_verdict == "red"`: STILL credit `"c"` (they understood the cue!), and on `/api/srs/penalty`, penalize `"p"` and return a production repair!
- For **`hear_check`** (`kind: "comp_q"`):
  - Graded via existing `_grade_comprehension_question` (using `dialogue_es = text_es`, `question_en`, `accepted_en`).
  - Credits `item["chunk_ids"]` and `item["meaning_codes"]` on trace `"c"`!

### 3.2 `POST /v1/roleplay/start` & `POST /api/roleplay/start`
- Request adds optional `"initial_blackboard": {slot: value}` (merged onto `blackboard` before `start()` picks the opening NPC beat, so `micro_exchange` can enter mid-scene cleanly, e.g. straight at `npc_ask_size` or `npc_ask_for_here_or_to_go`!).
- Also supports `"micro_exchange_id"` or `"micro_exchange"` dict (normalized just like `mission`: sets `focus_slots`, `complication`, `initial_blackboard`, `state_card`, `title`, `brief`).

---

## 4. Feed Activity Types (`/api/feed`)

Existing types stay valid: `intro`, `translate`, `listen`, `reply`, `comprehension`, `mini_roleplay`, `roleplay`.
New types emitted by `Pacing.swift` (and `Preview.swift`):
- `"hear_check"`: `{"type": "hear_check", "item": <tap_item>, "reason": ..., "load": ..., "budget": ...}`
- `"assemble"`: `{"type": "assemble", "item": <tap_item>, "reason": ..., "load": ..., "budget": ...}`
- `"pivot"`: `{"type": "pivot", "item": <tap_item with step2>, "reason": ..., "load": ..., "budget": ...}`
- `"state_reply"`, `"fact_check"`, `"stance_react"`, `"answer_and_steer"`: `{"type": <tap_type>, "item": <tap_item>, "reason": ..., "load": ..., "budget": ..., "load_c": ..., "budget_c": ...}`
- `"micro_exchange"`: `{"type": "micro_exchange", "micro_exchange": <mx_dict>, "lesson_id": ..., "reason": ...}`

---

## 5. OpenRouter Gemini 3.8 Flash TTS Contract

- Endpoint: `POST https://openrouter.ai/api/v1/audio/speech`
- Model: `"google/gemini-3.8-flash-tts"`
- Default voice: `"Aoede"` (warm Latin American Spanish female barista voice); secondary voice for alternate speakers (`hear_check`, customer lines in `comprehension_conversations`): `"Puck"` (male Spanish voice).
- Request payload:
  ```json
  {
    "model": "google/gemini-3.8-flash-tts",
    "input": "<text>",
    "voice": "Aoede",
    "response_format": "wav",
    "instructions": "Speak naturally in warm, clear neutral Latin American Spanish at a natural conversational pace. Speak only the provided Spanish text."
  }
  ```
- Deterministic cache key formula (shared by `app/tts.py`, `scene_gen/render_voice.py`, and `HablaApp/Habla/Local/VoiceBank.swift`):
  - `t = " ".join(text.split())[:400]`
  - Primary key: `sha1("google/gemini-3.8-flash-tts|es|<voice>|<t>".encode("utf-8")).hexdigest()`
  - `VoiceBank.swift` accepts optional `voice: String = "Aoede"` (default `"Aoede"`), checks primary key first (`<key>.m4a` / `.wav`), and falls back to legacy `sha1("spanish|lola|<t>")` so un-rerendered scenes (like `restaurant.json`) continue playing seamlessly.

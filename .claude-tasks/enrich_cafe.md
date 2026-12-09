# Task: Enrich Café Scene with Simple→Complex Curriculum & Parakeet ASR Steering Metadata

## Goal
Read `scene_gen/runs/v3_carbon_patched/scene_complete.json`, preserve all existing keys (`meta`, `skeleton`, `utterances`, `abstraction`) with any missing `chunk_ids` in `abstraction.buildup_sequences` fixed, and write an enriched production scene file to `app/content/cafe.json` containing:
1. A pedagogically ordered simple → complex `curriculum` (Tiers 1–4) with prerequisites, comprehension items interleaved, and dynamic `slot_variants` for templated passages.
2. Per-item, per-learner-beat (`beat_asr_steering`), and scene-level (`scene_asr_steering`) metadata designed for NVIDIA Parakeet TDT 0.6B v3 likelihood steering (based on `steering_method.txt`).

## Relevant Files
- `scene_gen/runs/v3_carbon_patched/scene_complete.json` — source Café scene (DO NOT modify this file; write output to `app/content/cafe.json`).
- `steering_method.txt` — explains how likelihood steering uses `expected` lines and homophone/spelling variants.
- `language_tutor_architecture_handoff.md` — §1–§4 explain progression pathway, atomic agreement slots, overlapping buildup chunks, and `M:`/`F:` data model.

## Exact Output Schema for `app/content/cafe.json`
Start from a deep copy of `scene_gen/runs/v3_carbon_patched/scene_complete.json` and add three top-level keys: `curriculum`, `beat_asr_steering`, and `scene_asr_steering`.

### 1. `curriculum`
```json
{
  "tiers": [
    {"tier": 1, "id": "core_chunks", "title": "Core Building Blocks", "description": "Short, high-frequency greetings, polite phrases, and your first coffee order.", "target_complexity": 1},
    {"tier": 2, "id": "overlapping_buildup", "title": "Details & Follow-Ups", "description": "Combine chunks to choose size, milk, pastries, dine-in vs. to-go, and payment.", "target_complexity": 2},
    {"tier": 3, "id": "slot_assembly", "title": "Full Sentences & Slot Swaps", "description": "Assemble complete multi-chunk sentences with rotating drinks, milks, and pastries.", "target_complexity": 3},
    {"tier": 4, "id": "repairs_and_complications", "title": "Complications & Side Questions", "description": "Handle sold-out items, ask about availability or prices, and ask the barista to slow down.", "target_complexity": 3}
  ],
  "items": [
    {
      "id": "cafe:t1:...",
      "tier": 1,
      "complexity": 1,
      "kind": "prod",
      "group": "Polite Essentials",
      "prompt_en": "...",
      "target_es": "...",
      "chunk_ids": ["F:..."],
      "meaning_codes": ["M:..."],
      "prerequisites": [],
      "slot_variants": [],
      "asr_steering": {
        "expected": ["..."],
        "boost_phrases": ["..."],
        "confusables": ["..."]
      }
    }
  ]
}
```
Requirements for `curriculum.items`:
- Create **32–42 well-crafted items** spanning Tiers 1–4, progressing cleanly from simplest 1–3 word chunks (Tier 1) → overlapping 2-chunk combinations (Tier 2) → full multi-chunk sentences with dynamic `slot_variants` (Tier 3) → out-of-stock pivots, availability questions, and survival side questions like asking to speak slowly / bathroom / payment accepted / receipt (Tier 4).
- Include **both `"prod"` items (24–30 items)** AND **`"comp"` comprehension items (8–12 items, 2–3 per tier)** taken from actual NPC utterances in `utterances.beat_utterances` (using their real `text_es`, `english_gloss`, and annotated `chunk_ids`/`meaning_codes`). For `"comp"` items, include `text_es` and `english_gloss` instead of `prompt_en`/`target_es`, and make `asr_steering.expected` contain 4–6 natural English answers a learner might say (plus 2–3 English `confusables` from OTHER NPC lines so wrong English answers are never steered into right ones!).
- **Prerequisites**: Every `F:` chunk ID in `prerequisites` MUST exist in `abstraction.form_chunks` AND MUST be taught in an earlier `prod` item (strict topological order, zero cycles!). Tier 1 atomic items start with `prerequisites: []`.
- **Dynamic `slot_variants`**: Every Tier 3 templated `prod` item (at least 7–8 items covering `CAFE_DRINK`, `DRINK_SIZE`, `MILK_MODIFIER`, `PASTRY_ITEM_INDEF`, `AVAILABILITY_ITEM`, `PAYMENT_METHOD`) MUST have **3–4 `slot_variants`**, each with:
  - `variant_id` (e.g. `"v1"`, `"v2"`, `"v3"`)
  - `prompt_en` (natural English matching that slot value)
  - `target_es` (natural Spanish using exact atomic slot values from `abstraction.atomic_slots`)
  - `slot_values` (dict of `slot_id -> spanish_value`)
  - `expected_es` (4–7 valid Spanish phrasings for this specific slot realization, including polite/terse/alternate frames like `Quisiera...`, `Me da...`, `Quiero...`)
  - `confusables` (2–3 semantic-contrast Spanish decoys with a DIFFERENT slot value, e.g., if target is oat milk, decoy uses whole milk / almond milk; if target is medium, decoy uses large / small; if target is to-go, decoy uses for-here; if target is cash, decoy uses card).
- **ASR Steering on every `prod` item**:
  - `expected`: 4–8 natural Spanish phrasings that express the EXACT same meaning (including polite & shorter variants, and common spelling/loanword variants like `capuchino`/`cappuccino`, `croissant`/`cruasán`, `muffin`/`mafin`). Never include a phrasing that changes the meaning!
  - `boost_phrases`: 3–8 Spanish words/phrases with proper Spanish accents & capitalization.
  - `confusables`: 2–4 semantic-contrast Spanish decoys (different drink/size/milk/payment/dining mode/number) so Parakeet likelihood steering never turns a semantically wrong answer into the target!
- Every single `chunk_id` MUST exist in `abstraction.form_chunks`. Every single `meaning_code` MUST exist in `abstraction.meaning_codes`.
- Also inspect `abstraction.buildup_sequences` and ensure every step lists all `chunk_ids` it actually uses (no empty `chunk_ids`).

### 2. `beat_asr_steering`
Map **EVERY** learner `beat_id` in `skeleton.interactions` (all 24 learner beats, both advancing and `non_advancing_side_beat`) to:
```json
{
  "lrn_order_drink": {
    "expected_es": [
      "Quisiera un café con leche, por favor.",
      "Me da un capuchino, por favor.",
      "Quiero un café con leche.",
      "Un café americano, por favor.",
      "Un capuchino con leche de avena, por favor.",
      "Hola, quisiera un café con leche, por favor."
    ],
    "boost_phrases": ["Quisiera", "café con leche", "capuchino", "café americano", "por favor", "me da"]
  }
}
```
Include **6–10 realistic beginner Spanish phrasings** per learner beat (covering the beat's actual utterances plus natural slot variations and shorter/fuller phrasings).

### 3. `scene_asr_steering`
```json
{
  "boost_phrases": ["Quisiera", "café con leche", "capuchino", "... (45-65 core Spanish words/phrases for the café)"],
  "homophone_pairs": [
    ["capuchino", "cappuccino"],
    ["croissant", "cruasán"],
    ["muffin", "mafin"],
    ["wifi", "wi-fi"],
    ["café", "cafe"],
    ["tamaño", "tamano"]
  ]
}
```

## Non-Goals / Constraints
- Do NOT modify `scene_gen/runs/v3_carbon_patched/scene_complete.json` or any Python files in `app/`.
- Do NOT run `git commit` or `git push`.
- Ensure valid UTF-8 JSON with `ensure_ascii=False, indent=2`.

## Verification
Run a python validation snippet via `python3 -c ...` confirming:
1. `app/content/cafe.json` parses cleanly and preserves `meta`, `skeleton`, `utterances`, `abstraction`.
2. Zero missing `chunk_ids` or `meaning_codes` references across `curriculum.items` and `abstraction.buildup_sequences`.
3. `curriculum.items` has 32–42 items across Tiers 1–4, includes both `prod` and `comp`, has >= 7 Tier-3 items with >= 3 `slot_variants` each, and `prerequisites` form a valid DAG with all prereqs taught in earlier items.
4. `beat_asr_steering` covers 100% of learner beats in `skeleton.interactions` with >= 6 `expected_es` each.
5. `scene_asr_steering` has >= 45 `boost_phrases`.

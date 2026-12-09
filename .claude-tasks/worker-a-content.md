# Task: Café 5-Lesson Curriculum, On-Rails Mini-Roleplays, Comprehension Conversations & Missions

## Goal
Extend `scene_gen/recut_patches.json` and `scene_gen/recut_chunks.py` so `cafe.json` (in both `app/content/cafe.json` and `HablaApp/Habla/Resources/Content/cafe.json`) has a structured 5-lesson curriculum with:
1. `curriculum.lessons` (5 progressive lessons for Café)
2. `curriculum.mini_roleplays` (on-rails 2–4 turn scripted roleplays for Lessons 1–4, with 2 variants for Lesson 3)
3. `curriculum.comprehension_conversations` (short two-sided listening dialogues with English comprehension questions for Lessons 1–5)
4. `curriculum.missions` (3 distinct open-roleplay Mission Cards for Lesson 5 & post-unit review so the learner never gets the same open roleplay 3 times in a row)
5. Static linting in `recut_chunks.py --check` guaranteeing that every chunk referenced in a lesson, mini-roleplay turn, or comprehension question exists, every `target_chunks` entry is atomic (`prod_and_comp`, ≤5 words), and **100% of speakable chunks required by each lesson's mini-roleplay are taught in `Lessons 1..K`** (making unwinnable goals impossible).

`restaurant.json` has NO `lessons` yet and MUST remain completely valid and passing `recut_chunks.py --check`.

## Relevant Files
- `scene_gen/recut_patches.json` — Hand-authored scene patches. Add a `"lessons_spec"` (or `"lessons"`, `"mini_roleplays"`, `"comprehension_conversations"`, `"missions"`) section under `scenes.cafe`.
- `scene_gen/recut_chunks.py` — Deterministic content builder & linter. Read it thoroughly before editing.
- `app/content/cafe.json` — Generated output (do not hand-edit; regenerate by running `recut_chunks.py`).
- `HablaApp/Habla/Resources/Content/cafe.json` — Generated output (automatically written by `recut_chunks.py`).

## Exact JSON Contract (Inside `raw["curriculum"]` for `cafe`)

### 1. `curriculum.lessons` (ordered array of 5 lessons)
Each lesson object:
```json
{
  "id": "cafe:l1",
  "number": 1,
  "title": "Greeting & Ordering a Drink",
  "summary": "Greet the barista, order a coffee or tea politely, and say goodbye.",
  "target_chunks": ["F:hola_buenos_dias", "F:por_favor", "F:gracias", "F:quisiera_drink", "F:un_cafe_con_leche", "F:un_capuchino", "F:un_cafe_americano", "F:hasta_luego"],
  "comp_chunks": ["F:hola_buenas", "F:que_le_puedo_servir", "F:que_te_pongo"],
  "item_ids": ["cafe:t1:greet", "cafe:t1:please", "cafe:t1:thanks", "cafe:t1:quisiera_coffee", "cafe:t1:goodbye", "cafe:t2:order_polite", "cafe:t3:order_drink", "cafe:t1:comp_greet_formal", "cafe:t1:comp_greet_casual"],
  "comprehension_ids": ["cafe:conv:l1"],
  "mini_roleplay_ids": ["cafe:rail:l1"],
  "capstone": {
    "type": "mini_roleplay",
    "id": "cafe:rail:l1"
  }
}
```
Design all 5 Café lessons using **exact existing chunk IDs and curriculum item IDs** from `cafe.json` (inspect `app/content/cafe.json` to verify every single ID!):
- **Lesson 1 (`cafe:l1`) — Greeting & Ordering a Drink**:
  - Core greeting, polite markers, ordering a drink (`quisiera_drink`, `me_da_drink`, core drink fillers `un_cafe_con_leche`, `un_capuchino`, `un_cafe_americano`, `un_te_caliente`), `por_favor`, `gracias`, `hasta_luego`.
  - Comp: `F:hola_buenas`, `F:que_le_puedo_servir`, `F:que_te_pongo`.
  - Comprehension conversation: `cafe:conv:l1` (short 4-line counter greeting & drink order, 2 English questions).
  - Capstone: `mini_roleplay` `cafe:rail:l1` (2 learner turns: greet & order a drink → thank & say goodbye).
- **Lesson 2 (`cafe:l2`) — Customizing Size & Milk**:
  - `F:disculpe`, `F:tienen_slot`, `F:en_tamano_size`, `F:pequeno`, `F:mediano`, `F:grande`, `F:con_milk_modifier`, `F:leche_entera`, `F:leche_de_avena`, `F:leche_de_almendra`, `F:leche_sin_lactosa`.
  - Comp: `F:claro_que_si`, `F:de_que_tamano_lo_quiere`, `F:pequeno_mediano_o_grande`, `F:con_que_tipo_de_leche_lo_prefiere`.
  - Comprehension conversation: `cafe:conv:l2` (customer orders a coffee, chooses size & oat milk, 3 English questions).
  - Capstone: `mini_roleplay` `cafe:rail:l2` (3 learner turns: order a drink → specify size → specify milk).
- **Lesson 3 (`cafe:l3`) — Pastries & Saying "Nothing Else"**:
  - `F:no_nada_mas`, `F:muchas_gracias`, `F:asi_esta_bien`, `F:si_tambien_quisiera_item`, `F:un_croissant`, `F:una_empanada_de_queso`, `F:una_galleta_de_chocolate`.
  - Comp: `F:perfecto_anotado`, `F:le_gustaria_algo_mas_comer_tomar`.
  - Comprehension conversation: `cafe:conv:l3` (customer orders a drink, Marta asks "¿algo más?", customer adds a pastry or declines, 3 English questions).
  - Mini-roleplays: BOTH `cafe:rail:l3_decline` (3 learner turns: order drink → Marta asks "¿algo más?" → explicitly say "No, nada más, muchas gracias" → wrap up) AND `cafe:rail:l3_pastry` (3 learner turns: order drink → Marta asks "¿algo más?" → add a croissant → wrap up). Set `mini_roleplay_ids: ["cafe:rail:l3_decline", "cafe:rail:l3_pastry"]` and `capstone: {"type": "mini_roleplay", "id": "cafe:rail:l3_decline"}` (so closing an order is ALWAYS practiced!).
- **Lesson 4 (`cafe:l4`) — For Here, To Go & Paying**:
  - `F:para_aqui`, `F:para_tomar_aqui`, `F:para_llevar`, `F:cuanto_es`, `F:en_total`, `F:en_efectivo`, `F:con_tarjeta`, `F:puedo_pagar_method`, `F:voy_a_pagar`, `F:aqui_tiene`.
  - Comp: `F:es`, `F:perfecto`, `F:son_total_amount`, `F:seis_dolares_con_cincuenta`, `F:pagas_en_efectivo`.
  - Comprehension conversation: `cafe:conv:l4` (customer orders to go, hears price, pays by card/cash, 3 English questions).
  - Capstone: `mini_roleplay` `cafe:rail:l4` (4 learner turns: order drink → say to go → ask/respond to total & pay → thank & goodbye).
- **Lesson 5 (`cafe:l5`) — Surprises, Side Questions & Full Café**:
  - `F:esta_bien`, `F:entonces_me_llevo_ese`, `F:no_hay_problema`, `F:puede_hablar_mas_despacio`, `F:aceptan_tarjeta`, `F:me_puede_dar_el_recibo`, `F:tienen_wifi`, `F:donde_esta_el_bano`, `F:me_dice`.
  - Comp: `F:ay_disculpe_justo_se_acaba_de_terminar`, `F:pero_me_queda_pan_de_banano_con_chocolate`, `F:o_empanada_de_queso`, `F:le_gustaria_alguno`, `F:claro_disculpe`, `F:le_hablo_mas_despacio`, `F:con_mucho_gusto`, `F:si_tenemos_wifi_gratis`, `F:el_bano_queda`, `F:al_fondo_a_la_derecha`.
  - Comprehension conversation: `cafe:conv:l5` (customer asks for a pastry that's out of stock, accepts an alternative, asks about Wi-Fi/restroom, 3 English questions).
  - Capstone: `{"type": "roleplay", "mode": "full", "mission_ids": ["cafe:mission:1", "cafe:mission:2", "cafe:mission:3"]}`.

Make sure EVERY `target_chunks` entry is `prod_and_comp` and has a solo drill in `curriculum.items` or `curriculum.chunk_drills` (remember `recut_chunks.py` generates `chunk_drills` for every chunk used in items/variants — ensure every `target_chunks` chunk has a solo drill!). Do NOT put `F:el_de_banano_con_chocolate_esta_perfecto` (7 words) into `target_chunks`.

### 2. `curriculum.mini_roleplays`
Each mini-roleplay object:
```json
{
  "id": "cafe:rail:l1",
  "lesson_id": "cafe:l1",
  "title": "Order your first coffee",
  "brief": "Marta greets you at the counter. Order a coffee with milk politely, then say goodbye.",
  "goal_summary": ["Greet Marta & order a drink", "Thank her and say goodbye"],
  "turns": [
    {
      "id": "cafe:rail:l1:t1",
      "turn_id": "t1",
      "npc_es": "¡Hola, buenos días! ¿Qué le puedo servir hoy?",
      "npc_en": "Hello, good morning! What can I get for you today?",
      "npc_chunks": ["F:hola_buenos_dias", "F:que_le_puedo_servir"],
      "prompt_en": "Greet Marta and order a coffee with milk, please.",
      "target_es": "Hola, buenos días. Quisiera un café con leche, por favor.",
      "accepted_es": [
        "Hola, buenos días. Quisiera un café con leche, por favor.",
        "Quisiera un café con leche, por favor.",
        "Hola, quisiera un café con leche, por favor.",
        "Buenos días, me da un café con leche, por favor."
      ],
      "chunk_ids": ["F:hola_buenos_dias", "F:quisiera_drink", "F:un_cafe_con_leche", "F:por_favor"],
      "meaning_codes": ["M:GREET", "M:REQ_ITEM"],
      "hint_en": "Start with 'Hola, buenos días' and ask for 'un café con leche'."
    }
  ],
  "closing_es": "¡Hasta luego! Que tenga un buen día.",
  "closing_en": "See you later! Have a good day."
}
```
IMPORTANT:
- Prefer reusing existing Spanish utterances from `cafe.json` for `npc_es` wherever natural so existing Pocket TTS `.m4a` voice files work immediately!
- Every `turn.id` must be globally unique (format `{rail_id}:{turn_id}`).
- Every `chunk_ids` in a turn must ONLY reference speakable (`prod_and_comp`) chunks taught in `Lessons 1..K` (where `K` is `lesson_id`'s lesson number).
- Every `meaning_codes` in a turn must exist in `abstraction.meaning_codes` of `cafe.json`!

### 3. `curriculum.comprehension_conversations`
Each comprehension conversation object:
```json
{
  "id": "cafe:conv:l1",
  "lesson_id": "cafe:l1",
  "title": "Morning rush at the counter",
  "setting": "Listen to a quick exchange between Marta and a morning regular.",
  "lines": [
    {
      "speaker": "Marta",
      "role": "npc",
      "text_es": "¡Hola, buenos días! ¿Qué le puedo servir hoy?",
      "english_gloss": "Hello, good morning! What can I get for you today?",
      "chunk_ids": ["F:hola_buenos_dias", "F:que_le_puedo_servir"]
    },
    {
      "speaker": "Customer",
      "role": "customer",
      "text_es": "Hola, buenos días. Quisiera un capuchino, por favor.",
      "english_gloss": "Hello, good morning. I would like a cappuccino, please.",
      "chunk_ids": ["F:hola_buenos_dias", "F:quisiera_drink", "F:un_capuchino", "F:por_favor"]
    }
  ],
  "questions": [
    {
      "id": "cafe:conv:l1:q1",
      "prompt_en": "What drink did the customer order?",
      "answer_en": "A cappuccino",
      "accepted_en": ["A cappuccino", "Cappuccino", "They ordered a cappuccino", "A cappuccino, please"],
      "chunk_ids": ["F:un_capuchino"],
      "meaning_codes": ["M:REQ_ITEM"],
      "evidence_line": 1
    }
  ]
}
```
IMPORTANT:
- Keep dialogues natural, crisp, 4–6 lines, using 80–90% chunks from `Lessons 1..K`!
- Reuse existing Spanish utterances where natural so bundled Pocket TTS voices hit cache!
- Every `question.id` must be unique (`{conv_id}:q{n}`), `evidence_line` must be a valid 0-based index into `lines`, and all `chunk_ids` and `meaning_codes` must exist in `cafe.json`.

### 4. `curriculum.missions` (3 distinct open-roleplay Mission Cards for Café)
```json
[
  {
    "id": "cafe:mission:1",
    "lesson_id": "cafe:l5",
    "title": "Quick Coffee, Nothing Else",
    "brief": "Order a medium cappuccino with oat milk, turn down extra food, and pay in cash.",
    "goal_hints": ["Order a drink with size & milk", "Say nothing else", "Choose for here or to go & pay"],
    "complication": "never",
    "focus_slots": ["item_ordered", "size_decided", "milk_decided", "anything_else_resolved", "payment_method"]
  },
  {
    "id": "cafe:mission:2",
    "lesson_id": "cafe:l5",
    "title": "Coffee & a Pastry To Go",
    "brief": "Order a coffee with milk and add a croissant to go. Ask the total and pay by card.",
    "goal_hints": ["Order a drink", "Add a pastry", "Say it's to go", "Pay by card"],
    "complication": "never",
    "focus_slots": ["item_ordered", "anything_else_resolved", "service_mode", "payment_method"]
  },
  {
    "id": "cafe:mission:3",
    "lesson_id": "cafe:l5",
    "title": "Out-of-Stock Pivot",
    "brief": "Order a coffee and a croissant — if Marta is out of croissants, pick an alternative and wrap up.",
    "goal_hints": ["Order a drink & pastry", "Handle the sold-out item", "Pay and say goodbye"],
    "complication": "always",
    "focus_slots": ["item_ordered", "anything_else_resolved", "payment_method"]
  }
]
```
Check exact `blackboard_slots` names in `cafe.json` (`skeleton.blackboard_slots`) so `focus_slots` uses the exact slot names from `cafe.json`!

### 5. `recut_chunks.py` Updates
- Read `lessons`, `mini_roleplays`, `comprehension_conversations`, `missions` from `recut_patches.json` (`scenes.<scene>`) and embed them under `curriculum` when present.
- Ensure `chunk_drills` generation covers every chunk in `lessons[*].target_chunks` (so every target chunk has a solo drill).
- Include all Spanish lines from `mini_roleplays` (`npc_es`, `target_es`, `closing_es`) and `comprehension_conversations` (`lines[*].text_es`) in `--voice-lines` output!
- Add strict lint checks in `lint_scene()` / `--check`:
  1. Every chunk ID in `lessons`, `mini_roleplays`, `comprehension_conversations` exists in `abstraction.form_chunks`.
  2. Every `meaning_codes` entry in `mini_roleplays` and `comprehension_conversations` exists in `abstraction.meaning_codes`.
  3. Every `item_ids` entry in `lessons` exists in `curriculum.items`.
  4. Every chunk in `lessons[*].target_chunks` is `prod_and_comp` and ≤5 words.
  5. **Cumulative winnability check**: For each lesson `k`, every `chunk_ids` in every turn of every `mini_roleplay` belonging to lesson `k` is in the cumulative union of `target_chunks` of lessons `1..k` (or a cognate filler).
  6. Every `evidence_line` in comprehension questions is a valid index in `lines`.
  7. Every `focus_slots` entry in `missions` exists in `skeleton.blackboard_slots`.

## Non-Goals / Constraints
- Do NOT edit Swift files, `app/server.py`, or `cloud/main.py` — other parallel agents own those.
- Do NOT break `restaurant.json`.
- Do NOT run `git commit` or `git push`.

## Verification
- Run `python3 scene_gen/recut_chunks.py` (or `.venv/bin/python scene_gen/recut_chunks.py`).
- Run `python3 scene_gen/recut_chunks.py --check` and confirm exit code 0 for BOTH `cafe` and `restaurant`.
- Verify `app/content/cafe.json` and `HablaApp/Habla/Resources/Content/cafe.json` are identical and contain all 5 lessons, 6 mini-roleplays (L1, L2, L3 decline, L3 pastry, L4 — 5 total!), 5 comprehension conversations, and 3 missions.

#!/usr/bin/env python3
"""Build the café TAP question slate (contract: .claude-tasks/CONTRACT.md §1–2).

Populates, inside `curriculum` of the café scene:
  * `tap_items`        hear_check / assemble / pivot / state_reply / stance_react /
                       answer_and_steer items for lessons cafe:l1 .. cafe:l5
  * `micro_exchanges`  one 2–3 turn roleplay slice per lesson, entered mid-scene via `initial_blackboard`
  * `state_card`       on every existing `missions` entry (Pocket State Card for Rung 4)

Everything else in the file is left untouched. Deterministic and idempotent: no LLM calls, no
randomness; the slate is rebuilt from the tables below on every run and replaces the previous one.

    .venv/bin/python scene_gen/build_cafe_tap.py            # build, validate, write both copies
    .venv/bin/python scene_gen/build_cafe_tap.py --check    # validate the files on disk only
    .venv/bin/python scene_gen/build_cafe_tap.py --report   # build + validate, print stats, no write

Chunk lists are computed with the same coverage index the re-cut uses (`recut_chunks.Index`):
the author gives the Spanish line plus seed chunks, and the learner-side `chunk_ids` are the chunks
that cover the target (prod_and_comp preferred). Validation then enforces:
  * every chunk / meaning code / lesson / blackboard slot referenced exists (with the right type),
  * every listed chunk really occurs in its line, learner targets are fully covered,
  * learner chunks are prod_and_comp and taught in lessons 1..k (or are free cognate fillers),
  * heard chunks come from lessons 1..k, or are comp_only paraphrases of a meaning already in play,
  * ids are unique (step2 included), coupled items carry a well-formed `stimulus_check`,
  * every micro-exchange opens cleanly on `RoleplaySession` (no fallback beat),
  * app/content/cafe.json and HablaApp/Habla/Resources/Content/cafe.json are byte-identical.

NOTE: `scene_gen/recut_chunks.py` regenerates both café files from its backup + patches and does not
know about this slate, so re-run this script after any re-cut.
"""
from __future__ import annotations

import argparse
import copy
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)

from recut_chunks import Index, dedupe, norm  # noqa: E402
import cafe_practice  # noqa: E402

PATHS = [
    os.path.join(ROOT, "app", "content", "cafe.json"),
    os.path.join(ROOT, "HablaApp", "Habla", "Resources", "Content", "cafe.json"),
]
PATCH_PATH = os.path.join(HERE, "recut_patches.json")

LESSONS = ["cafe:l1", "cafe:l2", "cafe:l3", "cafe:l4", "cafe:l5"]
TAP_TYPES = {"hear_check", "assemble", "pivot", "state_reply", "stance_react", "answer_and_steer"}
COUPLED_TYPES = {"state_reply", "stance_react", "answer_and_steer"}
# What a coupled item asks of the learner, shown with the plan (the plan alone does not say what to do).
INSTRUCTIONS = {
    "state_reply": "Marta asks you something. Answer from your plan.",
    "stance_react": "Marta tells you something. Respond the way your plan says.",
    "answer_and_steer": "Answer Marta, then ask your own question.",
}
STATE_TYPES = TAP_TYPES - {"hear_check"}
HEAR_VOICE = "Puck"
# filler chunks carry a few codes that only make sense in their source utterance
FILLER_NOISE_CODES = {"M:CONFIRM_ACK", "M:ASK_AVAILABILITY"}
# bare yes/no particles have no chunk of their own; a repair like "No, para llevar." may lead with one
FREE_WORDS = {"si", "no"}


# ====================================================================== state-card vocabulary

def T(slot: str, label: str, icon: str | None = None) -> dict:
    tag = {"slot": slot, "label": label}
    if icon:
        tag["icon"] = icon
    return tag


DRINK = {
    "cap": T("drink", "Cappuccino", "☕"),
    "amer": T("drink", "Americano", "☕"),
    "latte": T("drink", "Coffee with milk", "☕"),
    "tea": T("drink", "Hot tea", "🍵"),
}
SIZE = {"s": T("size", "Small", "📏"), "m": T("size", "Medium", "📏"), "l": T("size", "Large", "📏")}
MILK = {
    "oat": T("milk", "Oat milk", "🌾"),
    "almond": T("milk", "Almond milk", "🌰"),
    "whole": T("milk", "Whole milk", "🥛"),
    "lf": T("milk", "Lactose-free", "🥛"),
}
PASTRY = {
    "croissant": T("pastry", "Croissant", "🥐"),
    "empanada": T("pastry", "Cheese empanada", "🥟"),
    "cookie": T("pastry", "Chocolate cookie", "🍪"),
}
DINING = {"here": T("dining", "For here", "🪑"), "togo": T("dining", "To go", "🥡")}
PAY = {"card": T("payment", "Card", "💳"), "cash": T("payment", "Cash", "💵")}
GREET = T("greeting", "Say hi", "👋")
PLEASE = T("politeness", "Be polite", "🙏")
NO_FOOD = T("extra_food", "No extra food", "🚫")
JUST_DRINK = T("extra_food", "Just the drink", "🚫")
AGENDA = {
    "wifi": T("side_question", "Ask about Wi-Fi", "📶"),
    "bano": T("side_question", "Ask where the restroom is", "🚻"),
    "recibo": T("side_question", "Ask for the receipt", "🧾"),
    "total": T("side_question", "Ask the total", "💲"),
    "card_ok": T("side_question", "Ask if they take card", "💳"),
    "almond_q": T("side_question", "Ask: almond milk?", "🌰"),
    "bye": T("farewell", "Say goodbye", "👋"),
}


def card(facts=(), stances=(), agenda=(), title="Your plan", changed=None) -> dict:
    c = {"title": title, "facts": list(facts), "stances": list(stances), "agenda": list(agenda)}
    if changed:
        c["changed_slots"] = list(changed)
    return c


SLOT_DESC = {
    "drink": "Said which drink they want (e.g. cappuccino, Americano, coffee with milk, tea)",
    "size": "Answered about drink size (small, medium, large)",
    "milk": "Answered about milk preference (e.g. oat, almond, whole, lactose-free)",
    "pastry": "Added a food item or pastry (croissant, empanada, cookie)",
    "extra_food": "Said they want nothing else / just the drink",
    "dining": "Answered about for here or to go",
    "payment": "Answered about payment method (cash or card)",
    "greeting": "Only greeted back, without answering what was asked",
    "side_question": "Only asked a side question (Wi-Fi, restroom, receipt, price) without answering",
}
SLOT_CONTRAST = {
    "drink": ["greeting"], "size": ["milk"], "milk": ["size"], "pastry": ["extra_food"],
    "extra_food": ["pastry"], "dining": ["payment"], "payment": ["dining"],
}
OFF_TOPIC = "None of the above / off-topic or wrong"


def slot_choices_for(expected: str, sc: dict) -> dict:
    keys = [expected] + SLOT_CONTRAST.get(expected, [])
    for bucket in ("facts", "stances", "agenda"):
        keys += [t["slot"] for t in sc.get(bucket, [])]
    out = {k: SLOT_DESC[k] for k in dedupe(keys) if k in SLOT_DESC}
    out["off_topic"] = OFF_TOPIC
    return out


# ====================================================================== slate tables
#
# Learner lines list *seed* chunks only; the builder completes chunk_ids by coverage.
# Heard lines (cue_es / text_es) list the chunks the learner is credited for hearing.

HEAR_CHECKS = [
    # id, lesson, cx, text_es, question_en, answer_en, accepted_en, chunk_ids, confusables_en
    ("cafe:tap:hear:l1:capuchino", "cafe:l1", 1,
     "Hola, buenos días. Quisiera un capuchino, por favor.",
     "What drink did he order?", "A cappuccino",
     ["A cappuccino", "Cappuccino", "Capuchino", "A capuchino"],
     ["F:un_capuchino"], ["An Americano", "A hot tea"]),
    ("cafe:tap:hear:l1:americano", "cafe:l1", 1,
     "Hola, buenos días. Me da un café americano, por favor.",
     "What drink did he order?", "An Americano",
     ["An Americano", "Americano", "An American coffee", "Black coffee", "Café americano"],
     ["F:un_cafe_americano"], ["A cappuccino", "A coffee with milk"]),
    ("cafe:tap:hear:l1:te", "cafe:l1", 1,
     "Hola. Un té caliente, por favor. Gracias.",
     "What drink did he order?", "A hot tea",
     ["A hot tea", "Hot tea", "Tea", "A tea"],
     ["F:un_te_caliente"], ["A cappuccino", "Hot chocolate"]),
    ("cafe:tap:hear:l1:cafe_con_leche", "cafe:l1", 1,
     "Hola, buenas. Quisiera un café con leche, por favor.",
     "What drink did he order?", "A coffee with milk",
     ["A coffee with milk", "Coffee with milk", "Café con leche", "A latte", "Latte", "Coffee and milk"],
     ["F:un_cafe_con_leche"], ["An Americano", "A hot tea"]),
    ("cafe:tap:hear:l2:mediano", "cafe:l2", 1,
     "Un capuchino mediano, por favor.",
     "What size?", "Medium",
     ["Medium", "A medium", "Mediano", "Middle size", "Medium size"],
     ["F:mediano"], ["Small", "Large"]),
    ("cafe:tap:hear:l2:grande", "cafe:l2", 1,
     "Me da un café americano grande, por favor.",
     "What size?", "Large",
     ["Large", "Big", "A large", "Grande", "Large size"],
     ["F:grande"], ["Small", "Medium"]),
    ("cafe:tap:hear:l2:avena", "cafe:l2", 2,
     "Un capuchino con leche de avena, por favor.",
     "Which milk?", "Oat milk",
     ["Oat milk", "Oat", "Oats", "Avena", "Oat-milk"],
     ["F:leche_de_avena"], ["Almond milk", "Whole milk"]),
    ("cafe:tap:hear:l2:almendra", "cafe:l2", 2,
     "Con leche de almendra, por favor.",
     "Which milk?", "Almond milk",
     ["Almond milk", "Almond", "Almonds", "Almendra"],
     ["F:leche_de_almendra"], ["Oat milk", "Lactose-free milk"]),
    ("cafe:tap:hear:l2:sin_lactosa", "cafe:l2", 2,
     "Quisiera un té caliente con leche sin lactosa, por favor.",
     "Which milk?", "Lactose-free milk",
     ["Lactose-free milk", "Lactose free", "Lactose-free", "No lactose", "Without lactose"],
     ["F:leche_sin_lactosa"], ["Whole milk", "Oat milk"]),
    ("cafe:tap:hear:l3:nada_mas", "cafe:l3", 1,
     "No, nada más, gracias.",
     "Does he want anything else?", "No, nothing else",
     ["No", "No, nothing else", "Nothing else", "Nothing", "That's all", "No thanks", "No, that's it"],
     ["F:no_nada_mas"], ["Yes, a croissant", "Yes, a cookie"]),
    ("cafe:tap:hear:l3:croissant", "cafe:l3", 1,
     "Sí, también quisiera un croissant, por favor.",
     "What food did he add?", "A croissant",
     ["A croissant", "Croissant", "Cruasán"],
     ["F:un_croissant"], ["A cheese empanada", "A chocolate cookie"]),
    ("cafe:tap:hear:l3:empanada", "cafe:l3", 2,
     "Sí, también quisiera una empanada de queso.",
     "What food did he add?", "A cheese empanada",
     ["A cheese empanada", "Cheese empanada", "An empanada", "Empanada", "Empanada with cheese"],
     ["F:una_empanada_de_queso"], ["A croissant", "A chocolate cookie"]),
    ("cafe:tap:hear:l4:para_llevar", "cafe:l4", 1,
     "Para llevar, por favor. Gracias.",
     "For here or to go?", "To go",
     ["To go", "Takeaway", "Take away", "To take away", "Takeout", "To-go"],
     ["F:para_llevar"], ["For here"]),
    ("cafe:tap:hear:l4:para_tomar_aqui", "cafe:l4", 1,
     "Para tomar aquí, por favor.",
     "For here or to go?", "For here",
     ["For here", "Here", "To have here", "Eat in", "Dine in", "Staying here"],
     ["F:para_tomar_aqui"], ["To go"]),
    ("cafe:tap:hear:l4:con_tarjeta", "cafe:l4", 1,
     "Voy a pagar con tarjeta.",
     "Cash or card?", "Card",
     ["Card", "By card", "With a card", "Credit card", "Tarjeta"],
     ["F:con_tarjeta"], ["Cash"]),
    ("cafe:tap:hear:l4:en_efectivo", "cafe:l4", 1,
     "Aquí tiene. En efectivo, por favor.",
     "Cash or card?", "Cash",
     ["Cash", "In cash", "With cash", "Efectivo", "Money"],
     ["F:en_efectivo"], ["Card"]),
    ("cafe:tap:hear:l4:cuanto_es", "cafe:l4", 2,
     "Disculpe, ¿cuánto es en total?",
     "What did he ask about?", "The price",
     ["The price", "Price", "How much it is", "How much", "The total", "Total", "The cost", "How much it costs"],
     ["F:cuanto_es", "F:en_total"], ["Where the restroom is", "The Wi-Fi"]),
    ("cafe:tap:hear:l5:wifi", "cafe:l5", 1,
     "Disculpe, ¿tienen wifi?",
     "What did he ask for?", "Wi-Fi",
     ["Wi-Fi", "Wifi", "The Wi-Fi", "Internet", "If they have Wi-Fi"],
     ["F:tienen_wifi"], ["The restroom", "The receipt"]),
    ("cafe:tap:hear:l5:bano", "cafe:l5", 2,
     "Disculpe, ¿me dice dónde está el baño?",
     "What is he looking for?", "The restroom",
     ["The restroom", "Restroom", "Bathroom", "The bathroom", "Toilet", "Washroom", "Baño"],
     ["F:donde_esta_el_bano"], ["The Wi-Fi", "The sugar"]),
]

# assemble: id, lesson, cx, card, prompt_en, target_es, accepted_es, seeds, confusables
ASSEMBLES = [
    ("cafe:tap:asm:l1:greet_cap", "cafe:l1", 1,
     card(facts=[GREET, DRINK["cap"]], stances=[PLEASE]),
     "Greet the barista and order a cappuccino, politely.",
     "Hola, buenos días. Quisiera un capuchino, por favor.",
     ["Hola, buenos días. Quisiera un capuchino, por favor.", "Hola, quisiera un capuchino, por favor.",
      "Buenos días, me da un capuchino, por favor.", "Hola, buenos días. Me da un capuchino, por favor.",
      "Hola, buenos días, un capuchino, por favor."],
     ["F:hola_buenos_dias", "F:quisiera_drink", "F:un_capuchino", "F:por_favor"],
     ["Hola, buenos días. Quisiera un café americano, por favor."]),
    ("cafe:tap:asm:l1:tea_thanks", "cafe:l1", 1,
     card(facts=[DRINK["tea"]], stances=[PLEASE], agenda=[T("thanks", "Say thanks", "🙏")]),
     "Ask for a hot tea, please, and thank the barista.",
     "Me da un té caliente, por favor. Gracias.",
     ["Me da un té caliente, por favor. Gracias.", "Quisiera un té caliente, por favor. Gracias.",
      "Un té caliente, por favor. Gracias.", "Me da un té caliente, por favor, gracias.",
      "Hola, me da un té caliente, por favor. Gracias."],
     ["F:me_da_drink", "F:un_te_caliente", "F:por_favor", "F:gracias"],
     ["Me da un café con leche, por favor. Gracias."]),
    ("cafe:tap:asm:l2:cap_med_oat", "cafe:l2", 2,
     card(facts=[DRINK["cap"], SIZE["m"], MILK["oat"]]),
     "Order a medium cappuccino with oat milk.",
     "Quisiera un capuchino mediano con leche de avena, por favor.",
     ["Quisiera un capuchino mediano con leche de avena, por favor.",
      "Me da un capuchino mediano con leche de avena, por favor.",
      "Un capuchino mediano con leche de avena, por favor.",
      "Quisiera un capuchino en tamaño mediano con leche de avena, por favor.",
      "Hola, quisiera un capuchino mediano con leche de avena."],
     ["F:quisiera_drink", "F:un_capuchino", "F:mediano", "F:con_milk_modifier", "F:leche_de_avena", "F:por_favor"],
     ["Quisiera un capuchino grande con leche de avena, por favor.",
      "Quisiera un capuchino mediano con leche de almendra, por favor."]),
    ("cafe:tap:asm:l2:amer_large_whole", "cafe:l2", 2,
     card(facts=[DRINK["amer"], SIZE["l"], MILK["whole"]]),
     "Order a large Americano with whole milk.",
     "Me da un café americano grande con leche entera, por favor.",
     ["Me da un café americano grande con leche entera, por favor.",
      "Quisiera un café americano grande con leche entera, por favor.",
      "Un café americano grande con leche entera, por favor.",
      "Me da un americano grande con leche entera, por favor.",
      "Me da un café americano en tamaño grande con leche entera, por favor."],
     ["F:me_da_drink", "F:un_cafe_americano", "F:grande", "F:con_milk_modifier", "F:leche_entera", "F:por_favor"],
     ["Me da un café americano pequeño con leche entera, por favor."]),
    ("cafe:tap:asm:l2:ask_almond", "cafe:l2", 2,
     card(facts=[DRINK["latte"]], agenda=[AGENDA["almond_q"]]),
     "Politely ask if they have almond milk.",
     "Disculpe, ¿tienen leche de almendra?",
     ["Disculpe, ¿tienen leche de almendra?", "¿Tienen leche de almendra?",
      "Disculpe, ¿tienen leche de almendra, por favor?", "Hola, disculpe, ¿tienen leche de almendra?"],
     ["F:disculpe", "F:tienen_slot", "F:leche_de_almendra"],
     ["Disculpe, ¿tienen leche de avena?"]),
    ("cafe:tap:asm:l2:tea_small", "cafe:l2", 2,
     card(facts=[DRINK["tea"], SIZE["s"]]),
     "Order a hot tea in a small size.",
     "Quisiera un té caliente en tamaño pequeño, por favor.",
     ["Quisiera un té caliente en tamaño pequeño, por favor.", "Quisiera un té caliente pequeño, por favor.",
      "Me da un té caliente pequeño, por favor.", "Un té caliente pequeño, por favor.",
      "Me da un té caliente en tamaño pequeño, por favor."],
     ["F:quisiera_drink", "F:un_te_caliente", "F:en_tamano_size", "F:pequeno", "F:por_favor"],
     ["Quisiera un té caliente en tamaño grande, por favor."]),
    ("cafe:tap:asm:l3:cap_croissant", "cafe:l3", 2,
     card(facts=[DRINK["cap"], PASTRY["croissant"]]),
     "Order a cappuccino and a croissant.",
     "Quisiera un capuchino y un croissant, por favor.",
     ["Quisiera un capuchino y un croissant, por favor.", "Me da un capuchino y un croissant, por favor.",
      "Un capuchino y un croissant, por favor.", "Hola, quisiera un capuchino y un cruasán, por favor."],
     ["F:quisiera_drink", "F:un_capuchino", "F:un_croissant", "F:por_favor"],
     ["Quisiera un capuchino y una empanada de queso, por favor."]),
    ("cafe:tap:asm:l4:togo_card", "cafe:l4", 2,
     card(facts=[DINING["togo"], PAY["card"]]),
     "Say it's to go and that you'll pay by card.",
     "Para llevar, por favor. Voy a pagar con tarjeta.",
     ["Para llevar, por favor. Voy a pagar con tarjeta.", "Para llevar. Voy a pagar con tarjeta.",
      "Es para llevar, y voy a pagar con tarjeta.", "Para llevar, por favor, con tarjeta.",
      "Para llevar, y con tarjeta, por favor."],
     ["F:para_llevar", "F:por_favor", "F:voy_a_pagar", "F:con_tarjeta"],
     ["Para aquí, por favor. Voy a pagar con tarjeta.", "Para llevar, por favor. Voy a pagar en efectivo."]),
    ("cafe:tap:asm:l4:here_total", "cafe:l4", 2,
     card(facts=[DINING["here"]], agenda=[AGENDA["total"]]),
     "Say it's for here and ask how much it is in total.",
     "Para aquí, por favor. ¿Cuánto es en total?",
     ["Para aquí, por favor. ¿Cuánto es en total?", "Para aquí. ¿Cuánto es en total?",
      "Para tomar aquí, por favor. ¿Cuánto es en total?", "Para aquí, por favor. ¿Cuánto es?",
      "Es para aquí. ¿Cuánto es en total, por favor?"],
     ["F:para_aqui", "F:por_favor", "F:cuanto_es", "F:en_total"],
     ["Para llevar, por favor. ¿Cuánto es en total?"]),
    ("cafe:tap:asm:l4:cash_here_you_go", "cafe:l4", 2,
     card(facts=[PAY["cash"]], agenda=[T("hand_over", "Hand over the money", "🤲")]),
     "Ask if you can pay in cash, then hand it over.",
     "¿Puedo pagar en efectivo? Aquí tiene.",
     ["¿Puedo pagar en efectivo? Aquí tiene.", "¿Puedo pagar en efectivo? Aquí tiene, por favor.",
      "Voy a pagar en efectivo. Aquí tiene.", "En efectivo, por favor. Aquí tiene."],
     ["F:puedo_pagar_method", "F:en_efectivo", "F:aqui_tiene"],
     ["¿Puedo pagar con tarjeta? Aquí tiene."]),
    ("cafe:tap:asm:l5:wifi_bano", "cafe:l5", 3,
     card(agenda=[AGENDA["wifi"], AGENDA["bano"]]),
     "Excuse yourself, ask if they have Wi-Fi, then where the restroom is.",
     "Disculpe, ¿tienen wifi? ¿Y me dice dónde está el baño?",
     ["Disculpe, ¿tienen wifi? ¿Y me dice dónde está el baño?",
      "Disculpe, ¿tienen wifi y me dice dónde está el baño, por favor?",
      "Disculpe, ¿tienen wifi? ¿Y dónde está el baño?", "¿Tienen wifi? ¿Y dónde está el baño, por favor?"],
     ["F:disculpe", "F:tienen_wifi", "F:me_dice", "F:donde_esta_el_bano"],
     ["Disculpe, ¿aceptan tarjeta? ¿Y dónde está el baño?"]),
    ("cafe:tap:asm:l5:receipt_thanks", "cafe:l5", 2,
     card(agenda=[AGENDA["recibo"], T("thanks", "Thank her warmly", "🙏")]),
     "Ask for the receipt, please, and thank her warmly.",
     "¿Me puede dar el recibo, por favor? Muchas gracias.",
     ["¿Me puede dar el recibo, por favor? Muchas gracias.", "¿Me puede dar el recibo? Muchas gracias.",
      "Disculpe, ¿me puede dar el recibo, por favor? Muchas gracias.",
      "¿Me puede dar el recibo, por favor? Gracias."],
     ["F:me_puede_dar_el_recibo", "F:por_favor", "F:muchas_gracias"],
     ["¿Me da unas servilletas, por favor? Muchas gracias."]),
]

# pivot: id, lesson, cx, beat1 (card, prompt, target, accepted, seeds),
#        beat2 (card, prompt, target, accepted, seeds), confusables
PIVOTS = [
    ("cafe:tap:piv:l1:drink_swap", "cafe:l1", 1,
     (card(facts=[DRINK["cap"]], stances=[PLEASE]), "Order a cappuccino.",
      "Me da un capuchino, por favor.",
      ["Me da un capuchino, por favor.", "Quisiera un capuchino, por favor.", "Un capuchino, por favor."],
      ["F:me_da_drink", "F:un_capuchino", "F:por_favor"]),
     (card(facts=[DRINK["amer"]], stances=[PLEASE], changed=["drink"]), "Now order an Americano instead.",
      "Me da un café americano, por favor.",
      ["Me da un café americano, por favor.", "Quisiera un café americano, por favor.",
       "Un café americano, por favor.", "Me da un americano, por favor."],
      ["F:me_da_drink", "F:un_cafe_americano", "F:por_favor"])),
    ("cafe:tap:piv:l1:tea_to_latte", "cafe:l1", 1,
     (card(facts=[DRINK["tea"]], stances=[PLEASE]), "Order a hot tea.",
      "Quisiera un té caliente, por favor.",
      ["Quisiera un té caliente, por favor.", "Me da un té caliente, por favor.", "Un té caliente, por favor."],
      ["F:quisiera_drink", "F:un_te_caliente", "F:por_favor"]),
     (card(facts=[DRINK["latte"]], stances=[PLEASE], changed=["drink"]), "Switch to a coffee with milk.",
      "Quisiera un café con leche, por favor.",
      ["Quisiera un café con leche, por favor.", "Me da un café con leche, por favor.",
       "Un café con leche, por favor."],
      ["F:quisiera_drink", "F:un_cafe_con_leche", "F:por_favor"])),
    ("cafe:tap:piv:l2:size_swap", "cafe:l2", 1,
     (card(facts=[DRINK["cap"], SIZE["m"]]), "Order a medium cappuccino.",
      "Un capuchino mediano, por favor.",
      ["Un capuchino mediano, por favor.", "Quisiera un capuchino mediano, por favor.",
       "Me da un capuchino mediano, por favor.", "Un capuchino en tamaño mediano, por favor."],
      ["F:un_capuchino", "F:mediano", "F:por_favor"]),
     (card(facts=[DRINK["cap"], SIZE["l"]], changed=["size"]), "Same drink, but large.",
      "Un capuchino grande, por favor.",
      ["Un capuchino grande, por favor.", "Quisiera un capuchino grande, por favor.",
       "Me da un capuchino grande, por favor.", "Mejor un capuchino grande, por favor."],
      ["F:un_capuchino", "F:grande", "F:por_favor"])),
    ("cafe:tap:piv:l2:milk_oat_almond", "cafe:l2", 2,
     (card(facts=[DRINK["latte"], MILK["oat"]]), "Ask for it with oat milk.",
      "Con leche de avena, por favor.",
      ["Con leche de avena, por favor.", "Con leche de avena.", "Leche de avena, por favor."],
      ["F:con_milk_modifier", "F:leche_de_avena", "F:por_favor"]),
     (card(facts=[DRINK["latte"], MILK["almond"]], changed=["milk"]), "Now with almond milk instead.",
      "Con leche de almendra, por favor.",
      ["Con leche de almendra, por favor.", "Con leche de almendra.", "Leche de almendra, por favor.",
       "Mejor con leche de almendra, por favor."],
      ["F:con_milk_modifier", "F:leche_de_almendra", "F:por_favor"])),
    ("cafe:tap:piv:l2:milk_oat_lactose_free", "cafe:l2", 2,
     (card(facts=[DRINK["amer"], SIZE["m"], MILK["oat"]]), "Order a medium Americano with oat milk.",
      "Un café americano mediano con leche de avena, por favor.",
      ["Un café americano mediano con leche de avena, por favor.",
       "Quisiera un café americano mediano con leche de avena, por favor.",
       "Me da un café americano mediano con leche de avena, por favor."],
      ["F:un_cafe_americano", "F:mediano", "F:con_milk_modifier", "F:leche_de_avena", "F:por_favor"]),
     (card(facts=[DRINK["amer"], SIZE["m"], MILK["lf"]], changed=["milk"]), "Same, but lactose-free milk.",
      "Un café americano mediano con leche sin lactosa, por favor.",
      ["Un café americano mediano con leche sin lactosa, por favor.",
       "Quisiera un café americano mediano con leche sin lactosa, por favor.",
       "Me da un café americano mediano con leche sin lactosa, por favor.",
       "Un americano mediano con leche deslactosada, por favor."],
      ["F:un_cafe_americano", "F:mediano", "F:con_milk_modifier", "F:leche_sin_lactosa", "F:por_favor"])),
    ("cafe:tap:piv:l3:pastry_swap", "cafe:l3", 2,
     (card(facts=[PASTRY["croissant"]]), "Add a croissant.",
      "Sí, también quisiera un croissant, por favor.",
      ["Sí, también quisiera un croissant, por favor.", "También quisiera un croissant, por favor.",
       "Sí, un croissant, por favor.", "Sí, me da un croissant, por favor."],
      ["F:si_tambien_quisiera_item", "F:un_croissant", "F:por_favor"]),
     (card(facts=[PASTRY["empanada"]], changed=["pastry"]), "Add a cheese empanada instead.",
      "Sí, también quisiera una empanada de queso, por favor.",
      ["Sí, también quisiera una empanada de queso, por favor.",
       "También quisiera una empanada de queso, por favor.", "Sí, una empanada de queso, por favor.",
       "Sí, me da una empanada de queso, por favor."],
      ["F:si_tambien_quisiera_item", "F:una_empanada_de_queso", "F:por_favor"])),
    ("cafe:tap:piv:l3:add_then_decline", "cafe:l3", 2,
     (card(facts=[PASTRY["cookie"]]), "Say yes, you'd also like a chocolate cookie.",
      "Sí, también quisiera una galleta de chocolate, por favor.",
      ["Sí, también quisiera una galleta de chocolate, por favor.",
       "También quisiera una galleta de chocolate, por favor.", "Sí, una galleta de chocolate, por favor."],
      ["F:si_tambien_quisiera_item", "F:una_galleta_de_chocolate", "F:por_favor"]),
     (card(stances=[NO_FOOD], changed=["extra_food"]), "This time, decline: nothing else.",
      "No, nada más, muchas gracias.",
      ["No, nada más, muchas gracias.", "No, nada más, gracias.", "No, nada más.",
       "No, nada más. Así está bien, gracias."],
      ["F:no_nada_mas", "F:muchas_gracias"])),
    ("cafe:tap:piv:l4:dining_flip", "cafe:l4", 1,
     (card(facts=[DINING["here"]]), "Say it's for here.",
      "Para aquí, por favor.",
      ["Para aquí, por favor.", "Para aquí.", "Para tomar aquí, por favor.", "Es para aquí, por favor."],
      ["F:para_aqui", "F:por_favor"]),
     (card(facts=[DINING["togo"]], changed=["dining"]), "Now say it's to go.",
      "Para llevar, por favor.",
      ["Para llevar, por favor.", "Para llevar.", "Es para llevar, por favor.", "No, mejor para llevar."],
      ["F:para_llevar", "F:por_favor"])),
    ("cafe:tap:piv:l4:payment_flip", "cafe:l4", 1,
     (card(facts=[PAY["card"]]), "Say you'll pay by card.",
      "Voy a pagar con tarjeta.",
      ["Voy a pagar con tarjeta.", "Con tarjeta, por favor.", "Voy a pagar con tarjeta, por favor."],
      ["F:voy_a_pagar", "F:con_tarjeta"]),
     (card(facts=[PAY["cash"]], changed=["payment"]), "Change of plan: pay in cash.",
      "Voy a pagar en efectivo.",
      ["Voy a pagar en efectivo.", "En efectivo, por favor.", "Voy a pagar en efectivo, por favor.",
       "Mejor en efectivo."],
      ["F:voy_a_pagar", "F:en_efectivo"])),
    ("cafe:tap:piv:l5:side_swap", "cafe:l5", 2,
     (card(agenda=[AGENDA["wifi"]]), "Excuse yourself and ask if they have Wi-Fi.",
      "Disculpe, ¿tienen wifi?",
      ["Disculpe, ¿tienen wifi?", "¿Tienen wifi?", "Disculpe, ¿tienen wifi, por favor?"],
      ["F:disculpe", "F:tienen_wifi"]),
     (card(agenda=[AGENDA["bano"]], changed=["side_question"]), "Now ask where the restroom is.",
      "Disculpe, ¿dónde está el baño?",
      ["Disculpe, ¿dónde está el baño?", "¿Dónde está el baño?", "Disculpe, ¿me dice dónde está el baño?",
       "¿Dónde está el baño, por favor?"],
      ["F:disculpe", "F:donde_esta_el_bano"])),
]

# coupled rows: dict per item (fields named, so the tables stay readable)
STATE_REPLIES = [
    dict(id="cafe:tap:sr:l1:order_americano", lesson="cafe:l1", cx=1,
         card=card(facts=[DRINK["amer"]], stances=[PLEASE], agenda=[GREET]),
         cue_es="¡Hola, buenas! ¿Qué le puedo servir hoy?", cue_en="Hi there! What can I get you today?",
         cue_seeds=["F:hola_buenas", "F:que_le_puedo_servir"],
         slot="drink", summary="The barista greeted the customer and asked what they would like to order.",
         prompt_en="Greet her and order an Americano.", hint_en="She's asking what you'd like.",
         target="Hola. Quisiera un café americano, por favor.",
         accepted=["Hola. Quisiera un café americano, por favor.", "Quisiera un café americano, por favor.",
                   "Hola, me da un café americano, por favor.", "Un café americano, por favor.",
                   "Hola, buenos días. Un americano, por favor."],
         seeds=["F:hola", "F:quisiera_drink", "F:un_cafe_americano", "F:por_favor"],
         confusables=["Hola. Quisiera un capuchino, por favor."]),
    dict(id="cafe:tap:sr:l1:order_cap", lesson="cafe:l1", cx=1,
         card=card(facts=[DRINK["cap"]], stances=[PLEASE], agenda=[GREET]),
         cue_es="¿Qué te pongo?", cue_en="What can I get you?",
         cue_seeds=["F:que_te_pongo"],
         slot="drink", summary="The barista asked what the customer would like.",
         prompt_en="Order a cappuccino.", hint_en="She wants your order.",
         target="Hola, buenos días. Me da un capuchino, por favor.",
         accepted=["Hola, buenos días. Me da un capuchino, por favor.", "Me da un capuchino, por favor.",
                   "Quisiera un capuchino, por favor.", "Un capuchino, por favor.",
                   "Hola, un capuchino, por favor."],
         seeds=["F:hola_buenos_dias", "F:me_da_drink", "F:un_capuchino", "F:por_favor"],
         confusables=["Me da un café con leche, por favor."]),
    dict(id="cafe:tap:sr:l1:order_tea", lesson="cafe:l1", cx=1,
         card=card(facts=[DRINK["tea"]], stances=[PLEASE], agenda=[T("thanks", "Say thanks", "🙏")]),
         cue_es="¡Hola! ¿Qué va a tomar hoy?", cue_en="Hi! What are you having today?",
         cue_seeds=["F:hola", "F:que_va_a_tomar"],
         slot="drink", summary="The barista asked what the customer is having to drink today.",
         prompt_en="Order a hot tea and thank her.", hint_en="'Tomar' here means to drink.",
         target="Un té caliente, por favor. Gracias.",
         accepted=["Un té caliente, por favor. Gracias.", "Quisiera un té caliente, por favor.",
                   "Me da un té caliente, por favor.", "Un té caliente, por favor.",
                   "Hola, un té caliente, por favor, gracias."],
         seeds=["F:un_te_caliente", "F:por_favor", "F:gracias"],
         confusables=["Un café con leche, por favor. Gracias."]),
    dict(id="cafe:tap:sr:l2:ask_size", lesson="cafe:l2", cx=1,
         card=card(facts=[DRINK["cap"], SIZE["m"], MILK["oat"]]),
         cue_es="Claro que sí. ¿De qué tamaño lo quiere?", cue_en="Of course. What size would you like it?",
         cue_seeds=["F:claro_que_si", "F:de_que_tamano_lo_quiere"],
         slot="size", summary="The barista asked what size the customer wants.",
         prompt_en="Answer: medium.", hint_en="She's asking about the size.",
         target="Mediano, por favor.",
         accepted=["Mediano, por favor.", "Mediano.", "En tamaño mediano, por favor.",
                   "Un capuchino mediano, por favor.", "Mediano, gracias."],
         seeds=["F:mediano", "F:por_favor"],
         confusables=["Con leche de avena, por favor.", "Grande, por favor."]),
    dict(id="cafe:tap:sr:l2:ask_milk", lesson="cafe:l2", cx=2,
         card=card(facts=[DRINK["cap"], SIZE["m"], MILK["oat"]]),
         cue_es="¿Con qué tipo de leche lo prefiere?", cue_en="What kind of milk would you like it with?",
         cue_seeds=["F:con_que_tipo_de_leche_lo_prefiere"],
         slot="milk", summary="The barista asked which type of milk the customer wants.",
         prompt_en="Answer: oat milk.", hint_en="She's asking about the milk.",
         target="Con leche de avena, por favor.",
         accepted=["Con leche de avena, por favor.", "Con leche de avena.", "Leche de avena, por favor.",
                   "De avena, por favor.", "Con leche de avena, gracias."],
         seeds=["F:con_milk_modifier", "F:leche_de_avena", "F:por_favor"],
         confusables=["Mediano, por favor.", "Con leche de almendra, por favor."]),
    dict(id="cafe:tap:sr:l2:size_options", lesson="cafe:l2", cx=2,
         card=card(facts=[DRINK["amer"], SIZE["l"], MILK["whole"]]),
         cue_es="¿En qué tamaño te lo pongo? ¿Pequeño, mediano o grande?",
         cue_en="What size shall I make it? Small, medium or large?",
         cue_seeds=["F:de_que_tamano_te_lo_pongo", "F:pequeno_mediano_o_grande"],
         slot="size", summary="The barista asked what size the drink should be, listing small, medium or large.",
         prompt_en="Answer: large.", hint_en="Pick one of the sizes she listed.",
         target="Grande, por favor.",
         accepted=["Grande, por favor.", "Grande.", "En tamaño grande, por favor.", "Grande, gracias.",
                   "Un americano grande, por favor."],
         seeds=["F:grande", "F:por_favor"],
         confusables=["Con leche entera, por favor.", "Pequeño, por favor."]),
    dict(id="cafe:tap:sr:l2:milk_options_list", lesson="cafe:l2", cx=2,
         card=card(facts=[DRINK["tea"], SIZE["m"], MILK["almond"]]),
         cue_es="¿Con qué leche te lo preparo? Tenemos entera, deslactosada, de avena o de almendra.",
         cue_en="What milk shall I make it with? We have whole, lactose-free, oat or almond.",
         cue_seeds=["F:con_que_leche_te_lo_preparo", "F:tenemos_entera_deslactosada_avena_almendra"],
         slot="milk", summary="The barista asked which milk to use and listed whole, lactose-free, oat or almond.",
         prompt_en="Answer: almond milk.", hint_en="She listed the milks. Pick yours.",
         target="Con leche de almendra, por favor.",
         accepted=["Con leche de almendra, por favor.", "De almendra, por favor.", "Leche de almendra, por favor.",
                   "Con leche de almendra.", "Con leche de almendra, gracias."],
         seeds=["F:con_milk_modifier", "F:leche_de_almendra", "F:por_favor"],
         confusables=["Con leche de avena, por favor.", "Mediano, por favor."]),
    dict(id="cafe:tap:sr:l3:anything_else_decline", lesson="cafe:l3", cx=2,
         card=card(facts=[DRINK["cap"], SIZE["m"]], stances=[NO_FOOD]),
         cue_es="Perfecto, anotado. ¿Le gustaría algo más para comer o tomar?",
         cue_en="Perfect, got it. Would you like anything else to eat or drink?",
         cue_seeds=["F:perfecto_anotado", "F:le_gustaria_algo_mas_comer_tomar"],
         slot="extra_food", summary="The barista asked if the customer wants anything else to eat or drink.",
         prompt_en="Say no, nothing else, thank you.", hint_en="She's asking 'anything else?'",
         target="No, nada más, muchas gracias.",
         accepted=["No, nada más, muchas gracias.", "No, nada más, gracias.", "No, nada más.",
                   "No, gracias, así está bien.", "No, nada más. Así está bien."],
         seeds=["F:no_nada_mas", "F:muchas_gracias"],
         confusables=["Sí, también quisiera un croissant, por favor."]),
    dict(id="cafe:tap:sr:l3:add_croissant", lesson="cafe:l3", cx=2,
         card=card(facts=[DRINK["amer"], SIZE["m"], PASTRY["croissant"]]),
         cue_es="¿Deseas agregar algo de comer o sería todo?", cue_en="Would you like to add something to eat, or is that all?",
         cue_seeds=["F:deseas_agregar_algo_o_seria_todo"],
         slot="pastry", summary="The barista asked if the customer wants to add something to eat or if that is all.",
         prompt_en="Add a croissant.", hint_en="'Agregar algo de comer' = add something to eat.",
         target="Sí, también quisiera un croissant, por favor.",
         accepted=["Sí, también quisiera un croissant, por favor.", "Sí, un croissant, por favor.",
                   "También quisiera un croissant, por favor.", "Sí, me da un croissant, por favor.",
                   "Sí, también quisiera un cruasán."],
         seeds=["F:si_tambien_quisiera_item", "F:un_croissant", "F:por_favor"],
         confusables=["No, nada más, gracias.", "Sí, también quisiera una empanada de queso, por favor."]),
    dict(id="cafe:tap:sr:l3:add_empanada", lesson="cafe:l3", cx=2,
         card=card(facts=[DRINK["latte"], SIZE["l"], PASTRY["empanada"]]),
         cue_es="¿Te pongo algo de comer para acompañar o nada más?",
         cue_en="Can I get you something to eat with it, or nothing else?",
         cue_seeds=["F:te_pongo_algo_para_acompanar_o_nada_mas"],
         slot="pastry", summary="The barista offered something to eat with the drink, or nothing else.",
         prompt_en="Add a cheese empanada.", hint_en="She's offering food with your drink.",
         target="Sí, también quisiera una empanada de queso, por favor.",
         accepted=["Sí, también quisiera una empanada de queso, por favor.", "Sí, una empanada de queso, por favor.",
                   "Sí, me da una empanada de queso, por favor.", "También quisiera una empanada de queso.",
                   "Una empanada de queso, por favor."],
         seeds=["F:si_tambien_quisiera_item", "F:una_empanada_de_queso", "F:por_favor"],
         confusables=["No, nada más, gracias.", "Sí, también quisiera un croissant, por favor."]),
    dict(id="cafe:tap:sr:l3:snack_decline", lesson="cafe:l3", cx=2,
         card=card(facts=[DRINK["tea"], SIZE["s"]], stances=[JUST_DRINK]),
         cue_es="¿Quieres alguna cosita más para picar o ya estaría?",
         cue_en="Want a little something to snack on, or is that it?",
         cue_seeds=["F:alguna_cosita_para_picar_o_ya_estaria"],
         slot="extra_food", summary="The barista asked if the customer wants a snack or if that is everything.",
         prompt_en="Say that's fine as it is.", hint_en="'Para picar' = to snack on.",
         target="No, gracias. Así está bien.",
         accepted=["No, gracias. Así está bien.", "No, nada más, gracias.", "Así está bien, gracias.",
                   "No, así está bien.", "No, nada más. Así está bien."],
         seeds=["F:gracias", "F:asi_esta_bien"],
         confusables=["Sí, también quisiera una galleta de chocolate, por favor."]),
    dict(id="cafe:tap:sr:l4:here_or_togo", lesson="cafe:l4", cx=1,
         card=card(facts=[DRINK["cap"], DINING["togo"], PAY["card"]]),
         cue_es="¿Es para tomar aquí o para llevar?", cue_en="Is it to have here or to go?",
         cue_seeds=["F:es", "F:para_tomar_aqui", "F:para_llevar"],
         slot="dining", summary="The barista asked whether the order is for here or to go.",
         prompt_en="Answer: to go.", hint_en="Here, or to go?",
         target="Para llevar, por favor.",
         accepted=["Para llevar, por favor.", "Para llevar.", "Es para llevar, por favor.",
                   "Para llevar, gracias."],
         seeds=["F:para_llevar", "F:por_favor"],
         confusables=["Para aquí, por favor.", "Con tarjeta, por favor."]),
    dict(id="cafe:tap:sr:l4:total_pay_cash", lesson="cafe:l4", cx=3,
         card=card(facts=[DRINK["amer"], DINING["here"], PAY["cash"]]),
         cue_es="Perfecto, en total son seis dólares con cincuenta. ¿Pagas en efectivo o con tarjeta?",
         cue_en="Perfect, that's six fifty in total. Are you paying cash or card?",
         cue_seeds=["F:perfecto", "F:en_total", "F:son_total_amount", "F:seis_dolares_con_cincuenta",
                    "F:pagas_en_efectivo", "F:con_tarjeta"],
         slot="payment", summary="The barista gave the total and asked whether the customer pays in cash or by card.",
         prompt_en="Answer: in cash.", hint_en="Cash or card?",
         target="En efectivo, por favor.",
         accepted=["En efectivo, por favor.", "En efectivo.", "Voy a pagar en efectivo.",
                   "En efectivo. Aquí tiene.", "En efectivo, gracias."],
         seeds=["F:en_efectivo", "F:por_favor"],
         confusables=["Con tarjeta, por favor.", "Para aquí, por favor."]),
    dict(id="cafe:tap:sr:l4:having_it_here", lesson="cafe:l4", cx=2,
         card=card(facts=[DRINK["latte"], PASTRY["croissant"], DINING["togo"]]),
         cue_es="¿Lo vas a tomar aquí?", cue_en="Are you having it here?",
         cue_seeds=["F:lo_vas_a_tomar_aqui"],
         slot="dining", summary="The barista asked if the customer is having it here (yes/no question).",
         prompt_en="Say no: to go.", hint_en="She assumes you're staying.",
         target="No, para llevar, por favor.",
         accepted=["No, para llevar, por favor.", "No, para llevar.", "No, es para llevar.",
                   "Para llevar, por favor.", "No, gracias, para llevar."],
         seeds=["F:para_llevar", "F:por_favor"],
         confusables=["Sí, para aquí, por favor."]),
    dict(id="cafe:tap:sr:l4:cash_or_card", lesson="cafe:l4", cx=1,
         card=card(facts=[DRINK["cap"], DINING["here"], PAY["card"]]),
         cue_es="¿Efectivo o tarjeta?", cue_en="Cash or card?",
         cue_seeds=["F:efectivo_o_tarjeta"],
         slot="payment", summary="The barista asked whether the customer pays in cash or by card.",
         prompt_en="Answer: card.", hint_en="Cash or card?",
         target="Con tarjeta, por favor.",
         accepted=["Con tarjeta, por favor.", "Con tarjeta.", "Voy a pagar con tarjeta.", "Tarjeta, por favor.",
                   "Con tarjeta, gracias."],
         seeds=["F:con_tarjeta", "F:por_favor"],
         confusables=["En efectivo, por favor.", "Para aquí, por favor."]),
    dict(id="cafe:tap:sr:l5:cash_assumption_rioplatense", lesson="cafe:l5", cx=2,
         card=card(facts=[DRINK["latte"], SIZE["m"], PAY["card"]], agenda=[AGENDA["recibo"]]),
         cue_es="Bárbaro. ¿Abonás en efectivo?", cue_en="Great. Are you paying cash?",
         cue_seeds=["F:barbaro", "F:abonas_en_efectivo"],
         slot="payment", summary="The barista (Argentine Spanish) asked if the customer is paying in cash.",
         prompt_en="Say no, by card.", hint_en="'Abonar' = to pay.",
         target="No, con tarjeta, por favor.",
         accepted=["No, con tarjeta, por favor.", "No, con tarjeta.", "No, voy a pagar con tarjeta.",
                   "Con tarjeta, por favor.", "No, con tarjeta, gracias."],
         seeds=["F:con_tarjeta", "F:por_favor"],
         confusables=["Sí, en efectivo.", "¿Me puede dar el recibo, por favor?"]),
    dict(id="cafe:tap:sr:l5:full_order", lesson="cafe:l5", cx=3,
         card=card(facts=[DRINK["cap"], SIZE["l"], MILK["oat"], DINING["togo"]]),
         cue_es="¡Hola! ¿Qué vas a pedir hoy?", cue_en="Hi! What are you ordering today?",
         cue_seeds=["F:hola", "F:que_vas_a_pedir_hoy"],
         slot="drink", summary="The barista asked what the customer is ordering today.",
         prompt_en="Order everything on your card in one go.", hint_en="Drink, size, milk, to go.",
         target="Quisiera un capuchino grande con leche de avena, para llevar, por favor.",
         accepted=["Quisiera un capuchino grande con leche de avena, para llevar, por favor.",
                   "Un capuchino grande con leche de avena para llevar, por favor.",
                   "Me da un capuchino grande con leche de avena, para llevar, por favor.",
                   "Hola, quisiera un capuchino grande con leche de avena para llevar.",
                   "Quisiera un capuchino grande con leche de avena, por favor."],
         seeds=["F:quisiera_drink", "F:un_capuchino", "F:grande", "F:con_milk_modifier", "F:leche_de_avena",
                "F:para_llevar", "F:por_favor"],
         confusables=["Quisiera un capuchino mediano con leche de almendra, para llevar, por favor."]),
]

# fact_check: is_match False rows name (heard distractor, expected) chunk ids
STANCE_REACTS = [
    dict(id="cafe:tap:st:l3:fresh_bread_decline", lesson="cafe:l3", cx=2,
         card=card(facts=[DRINK["cap"], SIZE["m"]], stances=[NO_FOOD]),
         cue_es="¡Acaba de salir pan dulce fresco! ¿Le gustaría algo más para comer o tomar?",
         cue_en="Fresh sweet bread just came out! Would you like anything else to eat or drink?",
         cue_seeds=["F:acaba_de_salir_pan_dulce", "F:le_gustaria_algo_mas_comer_tomar"],
         slot="decline_food", summary="The barista announced fresh sweet bread and asked if the customer wants anything else.",
         choices={"decline_food": "Politely declined / said nothing else",
                  "accept_food": "Accepted or ordered something to eat"},
         prompt_en="Stick to your plan: politely decline.", hint_en="Your card says no extra food.",
         target="No, nada más, muchas gracias.",
         accepted=["No, nada más, muchas gracias.", "No, nada más, gracias.", "No, gracias. Así está bien.",
                   "No, gracias, nada más.", "No, nada más."],
         seeds=["F:no_nada_mas", "F:muchas_gracias"],
         confusables=["Sí, también quisiera un croissant, por favor."]),
    dict(id="cafe:tap:st:l3:recommend_decline", lesson="cafe:l3", cx=2,
         card=card(facts=[DRINK["amer"]], stances=[JUST_DRINK]),
         cue_es="¿Y una empanada de queso? Está calentita, recién hecha.",
         cue_en="How about a cheese empanada? It's warm, freshly made.",
         cue_seeds=["F:una_empanada_de_queso"],
         slot="decline_food", summary="The barista suggested a warm cheese empanada.",
         choices={"decline_food": "Politely declined the recommendation / kept just the drink",
                  "accept_food": "Accepted the empanada or ordered food"},
         prompt_en="Politely say you're fine with just the drink.", hint_en="Your card says just the drink.",
         target="No, gracias. Así está bien.",
         accepted=["No, gracias. Así está bien.", "Así está bien, gracias.", "No, nada más, gracias.",
                   "No, gracias, así está bien.", "No, gracias."],
         seeds=["F:gracias", "F:asi_esta_bien"],
         confusables=["Sí, también quisiera una empanada de queso, por favor."]),
    dict(id="cafe:tap:st:l3:sweet_tooth_accept", lesson="cafe:l3", cx=2,
         card=card(facts=[DRINK["latte"]], stances=[T("craving", "Craving chocolate", "🍫")]),
         cue_es="Para acompañar hoy tenemos croissant y galletas de chocolate.",
         cue_en="To go with it, today we have croissants and chocolate cookies.",
         cue_seeds=["F:para_acompanar_hoy_tenemos"],
         slot="accept_food", summary="The barista listed today's pastries: croissant and chocolate cookies.",
         choices={"accept_food": "Ordered something to eat from what was offered",
                  "decline_food": "Declined food / said nothing else"},
         prompt_en="You're craving chocolate: order the cookie.", hint_en="Pick the chocolate option.",
         target="Sí, también quisiera una galleta de chocolate, por favor.",
         accepted=["Sí, también quisiera una galleta de chocolate, por favor.",
                   "Sí, una galleta de chocolate, por favor.", "Una galleta de chocolate, por favor.",
                   "También quisiera una galleta de chocolate.", "Sí, me da una galleta de chocolate, por favor."],
         seeds=["F:si_tambien_quisiera_item", "F:una_galleta_de_chocolate", "F:por_favor"],
         confusables=["Sí, también quisiera un croissant, por favor.", "No, nada más, gracias."]),
    dict(id="cafe:tap:st:l5:oos_empanada", lesson="cafe:l5", cx=3,
         card=card(facts=[DRINK["latte"], PASTRY["croissant"]], stances=[T("backup", "Backup: cheese empanada", "🥟")]),
         cue_es="Ay, disculpe, justo se nos acaba de terminar el croissant. Pero me queda pan de banano con "
                "chocolate o empanada de queso. ¿Le gustaría alguno?",
         cue_en="Oh, sorry, we just ran out of croissants. But I still have chocolate banana bread or a cheese "
                "empanada. Would you like one?",
         cue_seeds=["F:ay_disculpe_justo_se_acaba_de_terminar", "F:pero_me_queda_pan_de_banano_con_chocolate",
                    "F:o_empanada_de_queso", "F:le_gustaria_alguno"],
         slot="take_backup", summary="The croissant is sold out; the barista offered banana bread or a cheese empanada.",
         choices={"take_backup": "Accepted the cheese empanada as the alternative",
                  "other_alt": "Chose the banana bread instead",
                  "decline_food": "Declined any alternative",
                  "insist": "Insisted on the croissant / did not register it is sold out"},
         prompt_en="Croissants are gone. Go with your backup.", hint_en="Your card has a backup pastry.",
         target="No hay problema. Una empanada de queso, por favor.",
         accepted=["No hay problema. Una empanada de queso, por favor.",
                   "No hay problema, una empanada de queso, por favor.",
                   "Está bien, una empanada de queso, por favor.", "Entonces una empanada de queso.",
                   "No hay problema. La empanada de queso, por favor."],
         seeds=["F:no_hay_problema", "F:una_empanada_de_queso", "F:por_favor"],
         confusables=["Sí, también quisiera un croissant, por favor."]),
    dict(id="cafe:tap:st:l5:oos_flexible", lesson="cafe:l5", cx=2,
         card=card(facts=[DRINK["cap"], PASTRY["croissant"]], stances=[T("flexible", "Flexible: take their pick", "🤷")]),
         cue_es="Uy, perdón, de ese ya no nos queda. Te puedo ofrecer pan de banano.",
         cue_en="Oops, sorry, we're out of that one. I can offer you banana bread.",
         cue_seeds=["F:uy_perdon_ya_no_nos_queda", "F:te_puedo_ofrecer_pan_de_banano"],
         slot="take_offer", summary="The barista said the croissant is sold out and offered banana bread instead.",
         choices={"take_offer": "Accepted the offered alternative (banana bread)",
                  "decline_food": "Declined any alternative",
                  "insist": "Insisted on the croissant / did not register it is sold out"},
         prompt_en="You're flexible: accept what she offers.", hint_en="She's offering a replacement.",
         target="Está bien, entonces me llevo ese.",
         accepted=["Está bien, entonces me llevo ese.", "Está bien, entonces me llevo ese, por favor.",
                   "No hay problema, me llevo ese.", "Entonces me llevo ese, gracias.", "Está bien, me llevo ese."],
         seeds=["F:esta_bien", "F:entonces_me_llevo_ese"],
         confusables=["No, nada más, gracias.", "Quisiera un croissant, por favor."]),
    dict(id="cafe:tap:st:l5:oat_out_backup_lf", lesson="cafe:l5", cx=3,
         card=card(facts=[DRINK["latte"], SIZE["m"]],
                   stances=[T("milk_pref", "Prefer oat · backup lactose-free", "🌾")]),
         cue_es="Ay, disculpe, justo se nos acaba de terminar la leche de avena. "
                "¿Con qué tipo de leche lo prefiere?",
         cue_en="Oh, sorry, we just ran out of oat milk. What kind of milk would you like instead?",
         cue_seeds=["F:ay_disculpe_justo_se_acaba_de_terminar", "F:leche_de_avena",
                    "F:con_que_tipo_de_leche_lo_prefiere"],
         slot="backup_milk", summary="Oat milk is sold out; the barista asked which other milk the customer wants.",
         choices={"backup_milk": "Chose lactose-free milk (their backup)",
                  "other_milk": "Chose some other milk (whole, almond…)",
                  "insist": "Asked for oat milk again / did not register it is sold out"},
         prompt_en="Oat is gone. Go with your backup.", hint_en="Your card has a backup milk.",
         target="No hay problema. Con leche sin lactosa, por favor.",
         accepted=["No hay problema. Con leche sin lactosa, por favor.", "Con leche sin lactosa, por favor.",
                   "Está bien, con leche sin lactosa.", "No hay problema, sin lactosa, por favor.",
                   "Entonces con leche sin lactosa, por favor."],
         seeds=["F:no_hay_problema", "F:con_milk_modifier", "F:leche_sin_lactosa", "F:por_favor"],
         confusables=["Con leche de avena, por favor.", "Con leche de almendra, por favor."]),
    dict(id="cafe:tap:st:l5:too_fast_slow_down", lesson="cafe:l5", cx=2,
         card=card(facts=[PAY["card"]], stances=[T("lost", "Lost? Ask to slow down", "🐢")]),
         cue_es="Perfecto, en total son seis dólares con cincuenta, ¿pagas en efectivo o con tarjeta?",
         cue_en="Perfect, that's six fifty in total. Paying cash or card?",
         cue_seeds=["F:perfecto", "F:en_total", "F:son_total_amount", "F:seis_dolares_con_cincuenta",
                    "F:pagas_en_efectivo", "F:con_tarjeta"],
         slot="ask_slow", summary="The barista said the total and asked cash or card, quickly. The customer's plan is to ask her to slow down.",
         choices={"ask_slow": "Asked the barista to speak more slowly / repeat",
                  "answered": "Answered the payment question directly",
                  "off_topic": OFF_TOPIC},
         prompt_en="She spoke too fast. Ask her to slow down.", hint_en="Your card says: ask to slow down.",
         target="Disculpe, ¿puede hablar más despacio, por favor?",
         accepted=["Disculpe, ¿puede hablar más despacio, por favor?", "¿Puede hablar más despacio, por favor?",
                   "Disculpe, ¿puede hablar más despacio?", "Perdón, ¿puede hablar más despacio?",
                   "Perdón, no entendí bien. ¿Puede hablar más despacio, por favor?"],
         seeds=["F:disculpe", "F:puede_hablar_mas_despacio", "F:por_favor"],
         confusables=["Con tarjeta, por favor.", "¿Me lo puede repetir?"]),
]

ANSWER_AND_STEERS = [
    dict(id="cafe:tap:as:l4:togo_and_total", lesson="cafe:l4", cx=3,
         card=card(facts=[DRINK["cap"], DINING["togo"]], agenda=[AGENDA["total"]]),
         cue_es="¿Es para tomar aquí o para llevar?", cue_en="Is it to have here or to go?",
         cue_seeds=["F:es", "F:para_tomar_aqui", "F:para_llevar"],
         slot="dining", summary="The barista asked whether the order is for here or to go.",
         prompt_en="Answer (to go), then ask the total.", hint_en="Answer first, then your agenda.",
         target="Para llevar, por favor. ¿Cuánto es en total?",
         accepted=["Para llevar, por favor. ¿Cuánto es en total?", "Para llevar. ¿Cuánto es en total?",
                   "Para llevar, por favor. ¿Cuánto es?", "Es para llevar. ¿Cuánto es en total, por favor?"],
         seeds=["F:para_llevar", "F:por_favor", "F:cuanto_es", "F:en_total"],
         confusables=["Para aquí, por favor. ¿Cuánto es en total?"]),
    dict(id="cafe:tap:as:l4:nothing_else_and_total", lesson="cafe:l4", cx=3,
         card=card(facts=[DRINK["latte"], DINING["here"]], stances=[NO_FOOD], agenda=[AGENDA["total"]]),
         cue_es="Perfecto, anotado. ¿Le gustaría algo más para comer o tomar?",
         cue_en="Perfect, got it. Would you like anything else to eat or drink?",
         cue_seeds=["F:perfecto_anotado", "F:le_gustaria_algo_mas_comer_tomar"],
         slot="extra_food", summary="The barista asked if the customer wants anything else to eat or drink.",
         prompt_en="Say nothing else, then ask the total.", hint_en="Answer first, then your agenda.",
         target="No, nada más. ¿Cuánto es en total?",
         accepted=["No, nada más. ¿Cuánto es en total?", "No, nada más, gracias. ¿Cuánto es en total?",
                   "No, nada más. ¿Cuánto es?", "No, gracias. ¿Cuánto es en total?"],
         seeds=["F:no_nada_mas", "F:cuanto_es", "F:en_total"],
         confusables=["No, nada más, gracias.", "Sí, también quisiera un croissant. ¿Cuánto es en total?"]),
    dict(id="cafe:tap:as:l5:here_and_wifi", lesson="cafe:l5", cx=3,
         card=card(facts=[DRINK["cap"], DINING["here"]], agenda=[AGENDA["wifi"]]),
         cue_es="¿Lo vas a tomar aquí?", cue_en="Are you having it here?",
         cue_seeds=["F:lo_vas_a_tomar_aqui"],
         slot="dining", summary="The barista asked if the customer is having it here.",
         prompt_en="Say yes, for here, then ask about Wi-Fi.", hint_en="Answer first, then your agenda.",
         target="Sí, para aquí, por favor. ¿Tienen wifi?",
         accepted=["Sí, para aquí, por favor. ¿Tienen wifi?", "Sí, para aquí. ¿Tienen wifi?",
                   "Sí, para tomar aquí. Disculpe, ¿tienen wifi?", "Para aquí, por favor. ¿Tienen wifi?"],
         seeds=["F:para_aqui", "F:por_favor", "F:tienen_wifi"],
         confusables=["No, para llevar. ¿Tienen wifi?", "Sí, para aquí. ¿Dónde está el baño?"]),
    dict(id="cafe:tap:as:l5:card_and_receipt", lesson="cafe:l5", cx=3,
         card=card(facts=[PAY["card"]], agenda=[AGENDA["recibo"]]),
         cue_es="Son seis dólares con cincuenta. ¿Pagas en efectivo o con tarjeta?",
         cue_en="That's six fifty. Paying cash or card?",
         cue_seeds=["F:son_total_amount", "F:seis_dolares_con_cincuenta", "F:pagas_en_efectivo", "F:con_tarjeta"],
         slot="payment", summary="The barista gave the total and asked cash or card.",
         prompt_en="Answer (card), then ask for the receipt.", hint_en="Answer first, then your agenda.",
         target="Con tarjeta, por favor. ¿Me puede dar el recibo?",
         accepted=["Con tarjeta, por favor. ¿Me puede dar el recibo?", "Con tarjeta. ¿Me puede dar el recibo, por favor?",
                   "Voy a pagar con tarjeta. ¿Me puede dar el recibo?",
                   "Con tarjeta, por favor. Y ¿me puede dar el recibo?"],
         seeds=["F:con_tarjeta", "F:por_favor", "F:me_puede_dar_el_recibo"],
         confusables=["En efectivo, por favor. ¿Me puede dar el recibo?"]),
    dict(id="cafe:tap:as:l5:nothing_else_and_restroom", lesson="cafe:l5", cx=3,
         card=card(facts=[DRINK["tea"]], stances=[NO_FOOD], agenda=[AGENDA["bano"]]),
         cue_es="¿Le gustaría algo más para comer o tomar?", cue_en="Would you like anything else to eat or drink?",
         cue_seeds=["F:le_gustaria_algo_mas_comer_tomar"],
         slot="extra_food", summary="The barista asked if the customer wants anything else to eat or drink.",
         prompt_en="Say nothing else, then ask where the restroom is.", hint_en="Answer first, then your agenda.",
         target="No, nada más, gracias. ¿Me dice dónde está el baño?",
         accepted=["No, nada más, gracias. ¿Me dice dónde está el baño?", "No, nada más. ¿Dónde está el baño?",
                   "No, gracias. Disculpe, ¿dónde está el baño?",
                   "No, nada más, gracias. ¿Dónde está el baño, por favor?"],
         seeds=["F:no_nada_mas", "F:gracias", "F:me_dice", "F:donde_esta_el_bano"],
         confusables=["No, nada más, gracias. ¿Tienen wifi?"]),
    dict(id="cafe:tap:as:l5:oat_and_card_ok", lesson="cafe:l5", cx=3,
         card=card(facts=[DRINK["cap"], MILK["oat"]], agenda=[AGENDA["card_ok"]]),
         cue_es="¿Con qué tipo de leche lo prefiere?", cue_en="What kind of milk would you like it with?",
         cue_seeds=["F:con_que_tipo_de_leche_lo_prefiere"],
         slot="milk", summary="The barista asked which type of milk the customer wants.",
         prompt_en="Answer (oat), then ask if they take card.", hint_en="Answer first, then your agenda.",
         target="Con leche de avena, por favor. ¿Aceptan tarjeta?",
         accepted=["Con leche de avena, por favor. ¿Aceptan tarjeta?", "Con leche de avena. ¿Aceptan tarjeta?",
                   "De avena, por favor. Disculpe, ¿aceptan tarjeta?",
                   "Con leche de avena, por favor. Y ¿aceptan tarjeta?"],
         seeds=["F:con_milk_modifier", "F:leche_de_avena", "F:por_favor", "F:aceptan_tarjeta"],
         confusables=["Con leche de almendra, por favor. ¿Aceptan tarjeta?"]),
    dict(id="cafe:tap:as:l5:large_and_restroom", lesson="cafe:l5", cx=3,
         card=card(facts=[DRINK["amer"], SIZE["l"]], agenda=[AGENDA["bano"]]),
         cue_es="¿De qué tamaño te lo doy? ¿Chico, mediano o grande?",
         cue_en="What size shall I give you? Small, medium or large?",
         cue_seeds=["F:de_que_tamano_te_lo_doy", "F:chico_mediano_o_grande"],
         slot="size", summary="The barista asked what size, listing small, medium or large.",
         prompt_en="Answer (large), then ask where the restroom is.", hint_en="Answer first, then your agenda.",
         target="Grande, por favor. Disculpe, ¿dónde está el baño?",
         accepted=["Grande, por favor. Disculpe, ¿dónde está el baño?", "Grande. ¿Dónde está el baño?",
                   "Grande, por favor. ¿Me dice dónde está el baño?",
                   "Grande, por favor. Y ¿dónde está el baño?"],
         seeds=["F:grande", "F:por_favor", "F:disculpe", "F:donde_esta_el_bano"],
         confusables=["Mediano, por favor. ¿Dónde está el baño?", "Grande, por favor. ¿Tienen wifi?"]),
]

# micro-exchanges: the blackboard values below must make RoleplaySession.start() pick `opening`
_DRINK_DONE = {"greeted": True, "item_ordered": True, "drink_ordered": True}
_DETAILS_DONE = dict(_DRINK_DONE, size_decided=True, milk_decided=True)
MICRO_EXCHANGES = [
    dict(id="cafe:mx:l1_first_order", lesson_id="cafe:l1", title="Order your first drink",
         brief="Marta greets you at the counter. Greet her back and order from your plan.",
         state_card=card(facts=[GREET, DRINK["latte"]], stances=[PLEASE]),
         complication="never", focus_slots=["greeted", "drink_ordered", "item_ordered"],
         initial_blackboard={"greeted": False},
         required_chunks=["F:hola_buenos_dias", "F:quisiera_drink", "F:un_cafe_con_leche", "F:por_favor"],
         opening="npc_greet_and_prompt_order", extra_cues=[]),
    dict(id="cafe:mx:l2_customize", lesson_id="cafe:l2", title="Customize your drink",
         brief="Marta asks how you want your coffee. Answer from your plan.",
         state_card=card(facts=[DRINK["cap"], SIZE["m"], MILK["oat"]]),
         complication="never", focus_slots=["size_decided", "milk_decided"],
         initial_blackboard=dict(_DRINK_DONE),
         required_chunks=["F:mediano", "F:con_milk_modifier", "F:leche_de_avena"],
         opening="npc_ask_size", extra_cues=["F:con_que_tipo_de_leche_lo_prefiere"]),
    dict(id="cafe:mx:l3_anything_else", lesson_id="cafe:l3", title="Anything else?",
         brief="Your drink is sorted. Marta asks if you want anything else. Follow your plan.",
         state_card=card(facts=[DRINK["amer"], PASTRY["croissant"]], stances=[T("then_done", "Then nothing else", "✋")]),
         complication="never", focus_slots=["pastry_status", "order_complete"],
         initial_blackboard=dict(_DETAILS_DONE),
         required_chunks=["F:si_tambien_quisiera_item", "F:un_croissant", "F:no_nada_mas"],
         opening="npc_ask_anything_else", extra_cues=[]),
    dict(id="cafe:mx:l4_here_togo_pay", lesson_id="cafe:l4", title="To go, and pay",
         brief="Your order is in. Tell Marta it's to go, ask the total, and pay by card.",
         state_card=card(facts=[DINING["togo"], PAY["card"]], agenda=[AGENDA["total"]]),
         complication="never", focus_slots=["dining_mode", "total_announced", "payment_method"],
         initial_blackboard=dict(_DETAILS_DONE, order_complete=True, out_of_stock_resolved=True),
         required_chunks=["F:para_llevar", "F:cuanto_es", "F:con_tarjeta"],
         opening="npc_ask_for_here_or_to_go",
         extra_cues=["F:son_total_amount", "F:seis_dolares_con_cincuenta", "F:pagas_en_efectivo"]),
    dict(id="cafe:mx:l5_sold_out", lesson_id="cafe:l5", title="Sold out!",
         brief="Add a croissant to your order. If Marta has run out, go with your backup.",
         state_card=card(facts=[DRINK["latte"], PASTRY["croissant"]],
                         stances=[T("backup", "Backup: cheese empanada", "🥟")]),
         complication="always", focus_slots=["pastry_status", "out_of_stock_resolved", "order_complete"],
         initial_blackboard=dict(_DETAILS_DONE),
         required_chunks=["F:si_tambien_quisiera_item", "F:un_croissant", "F:no_hay_problema",
                          "F:una_empanada_de_queso"],
         opening="npc_ask_anything_else",
         extra_cues=["F:ay_disculpe_justo_se_acaba_de_terminar", "F:pero_me_queda_pan_de_banano_con_chocolate",
                     "F:o_empanada_de_queso", "F:le_gustaria_alguno"]),
]

MISSION_CARDS = {
    "cafe:mission:1": card(facts=[DRINK["cap"], SIZE["m"], MILK["oat"], DINING["here"], PAY["cash"]],
                           stances=[NO_FOOD]),
    "cafe:mission:2": card(facts=[DRINK["latte"], PASTRY["croissant"], DINING["togo"], PAY["card"]],
                           agenda=[AGENDA["total"]]),
    "cafe:mission:3": card(facts=[DRINK["latte"], PASTRY["croissant"], PAY["card"]],
                           stances=[T("backup", "Backup: cheese empanada", "🥟")], agenda=[AGENDA["bye"]]),
}


# ====================================================================== building

class Ctx:
    """Scene index + lesson gating used by both building and validation."""

    def __init__(self, data: dict):
        with open(PATCH_PATH, encoding="utf-8") as f:
            glue = set(json.load(f)["glue_words"])
        ab = data["abstraction"]
        self.data = data
        self.ix = Index(ab["form_chunks"], ab["atomic_slots"], glue)
        self.chunks = self.ix.chunks
        self.codes = {m["code"] if isinstance(m, dict) else m for m in ab["meaning_codes"]}
        self.slots = {s["name"]: s for s in data["skeleton"]["blackboard_slots"]}
        lessons = {les["id"]: les for les in data["curriculum"]["lessons"]}
        self.taught: dict[str, set] = {}       # learner may SAY these by lesson k
        self.heard: dict[str, set] = {}        # learner has met these (said or heard) by lesson k
        said, met = set(), set()
        for lid in LESSONS:
            les = lessons[lid]
            said |= set(les.get("target_chunks") or [])
            met |= set(les.get("target_chunks") or []) | set(les.get("comp_chunks") or [])
            self.taught[lid] = set(said)
            self.heard[lid] = set(met)

    def free(self, cid: str) -> bool:
        c = self.chunks.get(cid) or {}
        return c.get("kind") == "filler" and bool(c.get("cognate"))

    def heard_codes(self, lid: str) -> set:
        return {mc for cid in self.heard[lid] for mc in self.chunks[cid].get("meaning_codes") or []}

    def said_ids(self, text: str, seeds: list[str]) -> list[str]:
        return self.ix.cover(text, seeds, said=True)["chunk_ids"]

    def heard_ids(self, text: str, seeds: list[str]) -> list[str]:
        cov = self.ix.cover(text, seeds, said=False)
        listed = set(cov["chunk_ids"])
        return [cid for cid in seeds if cid in listed] + [c for c in cov["chunk_ids"] if c not in seeds]

    def codes_of(self, cids: list[str]) -> list[str]:
        out = []
        for cid in cids:
            c = self.chunks[cid]
            mcs = c.get("meaning_codes") or []
            if c.get("kind") == "filler" and len(mcs) > 1:
                mcs = [m for m in mcs if m not in FILLER_NOISE_CODES] or mcs
            out += mcs
        return dedupe(out)

    def boost(self, cids: list[str], extra=()) -> list[str]:
        out = []
        for cid in cids:
            text = self.chunks[cid]["text_es"]
            for part in re.split(r"\{\w+\}", text):
                part = part.strip(" ¿?¡!.,;:")
                if len(part) >= 4:              # skip bare frame glue such as "con"
                    out.append(part)
        return dedupe(out + list(extra))


def _variants(target: str, accepted: list[str]) -> list[str]:
    seen, out = set(), []
    for s in [target] + list(accepted):
        if norm(s) not in seen:
            seen.add(norm(s))
            out.append(s)
    return out


def _group(tap_type: str, lid: str) -> str:
    label = {
        "hear_check": "Hear check", "assemble": "Assemble", "pivot": "Pivot", "state_reply": "State reply",
        "stance_react": "Stance react", "answer_and_steer": "Answer & steer",
    }[tap_type]
    return f"{label} · Lesson {lid.rsplit('l', 1)[1]}"


def prod_item(ctx: Ctx, *, id, tap_type, lesson, cx, sc, prompt_en, target, accepted, seeds, confusables,
              group_type=None) -> dict:
    cids = ctx.said_ids(target, seeds)
    acc = _variants(target, accepted)
    return {
        "id": id,
        "tap_type": tap_type,
        "kind": "prod",
        "lesson_id": lesson,
        "tier": 0,
        "complexity": cx,
        "group": _group(group_type or tap_type, lesson),
        "state_card": copy.deepcopy(sc),
        "prompt_en": prompt_en,
        "target_es": target,
        "accepted_es": acc,
        "chunk_ids": cids,
        "meaning_codes": ctx.codes_of(cids),
        "prerequisites": [],
        "asr_steering": {"expected": list(acc), "boost_phrases": ctx.boost(cids), "confusables": list(confusables)},
    }


def coupled(ctx: Ctx, item: dict, row: dict, tap_type: str) -> dict:
    cue_chunks = ctx.heard_ids(row["cue_es"], row["cue_seeds"])
    item["coupled"] = True
    item["cue_es"] = row["cue_es"]
    item["cue_en"] = row["cue_en"]
    item["cue_chunks"] = cue_chunks
    item["cue_codes"] = ctx.codes_of(cue_chunks)
    if "choices" in row:
        choices = dict(row["choices"])
        choices.setdefault("off_topic", OFF_TOPIC)
        item["stimulus_check"] = {"expected_slot": row["slot"], "stimulus_summary": row["summary"],
                                  "slot_choices": choices}
    else:
        item["stimulus_check"] = {"expected_slot": row["slot"], "stimulus_summary": row["summary"],
                                  "slot_choices": slot_choices_for(row["slot"], row["card"])}
    item["hint_en"] = row["hint_en"]
    item["instruction_en"] = INSTRUCTIONS[tap_type]
    return item


def build_tap_items(ctx: Ctx) -> list[dict]:
    items = []
    LEFT_OUT.clear()
    for (iid, lid, cx, text, q, ans, acc, cids, conf) in HEAR_CHECKS:
        accepted = _variants(ans, acc)
        items.append({
            "id": iid, "tap_type": "hear_check", "kind": "comp_q", "lesson_id": lid, "tier": 0,
            "complexity": cx, "group": _group("hear_check", lid),
            "text_es": text, "dialogue_es": text, "english_gloss": ans, "question_en": q,
            "accepted_en": accepted, "voice": HEAR_VOICE,
            "chunk_ids": list(cids), "meaning_codes": ctx.codes_of(cids), "prerequisites": [],
            "carrier_chunks": ctx.heard_ids(text, list(cids)),
            "asr_steering": {"expected": list(accepted), "boost_phrases": [], "confusables": list(conf)},
        })
    for (iid, lid, cx, sc, prompt, target, acc, seeds, conf) in ASSEMBLES:
        items.append(prod_item(ctx, id=iid, tap_type="assemble", lesson=lid, cx=cx, sc=sc, prompt_en=prompt,
                               target=target, accepted=acc, seeds=seeds, confusables=conf))
    for (iid, lid, cx, b1, b2) in PIVOTS:
        it = prod_item(ctx, id=iid, tap_type="pivot", lesson=lid, cx=cx, sc=b1[0], prompt_en=b1[1],
                       target=b1[2], accepted=b1[3], seeds=b1[4], confusables=[b2[2]])
        it["step2"] = prod_item(ctx, id=f"{iid}:b2", tap_type="pivot_step2", lesson=lid, cx=cx, sc=b2[0],
                                prompt_en=b2[1], target=b2[2], accepted=b2[3], seeds=b2[4],
                                confusables=[b1[2]], group_type="pivot")
        items.append(it)
    for tap_type, rows in (("state_reply", STATE_REPLIES),
                           ("stance_react", STANCE_REACTS), ("answer_and_steer", ANSWER_AND_STEERS)):
        for row in rows:
            it = prod_item(ctx, id=row["id"], tap_type=tap_type, lesson=row["lesson"], cx=row["cx"],
                           sc=row["card"], prompt_en=row["prompt_en"], target=row["target"],
                           accepted=row["accepted"], seeds=row["seeds"], confusables=row["confusables"])
            it = coupled(ctx, it, row, tap_type)
            # Nothing is heard before it is introduced: a cue in a regional phrasing no lesson
            # teaches to follow is left out of the slate (it stays in the tables for a later lesson)
            beyond = [c for c in it["cue_chunks"] if c not in ctx.heard[row["lesson"]] and not ctx.free(c)]
            if beyond:
                LEFT_OUT.append(f"{row['id']} ({', '.join(beyond)})")
                continue
            items.append(it)
    return items


def opening_utterance(data: dict, beat_id: str) -> str:
    for bu in data["utterances"]["beat_utterances"]:
        if bu["beat_id"] == beat_id and bu.get("utterances"):
            return bu["utterances"][0]["text_es"]
    return ""


def build_micro_exchanges(ctx: Ctx) -> list[dict]:
    out = []
    for row in MICRO_EXCHANGES:
        opening_text = opening_utterance(ctx.data, row["opening"])
        cue = dedupe(ctx.heard_ids(opening_text, []) + list(row["extra_cues"]))
        out.append({
            "id": row["id"], "lesson_id": row["lesson_id"], "title": row["title"], "brief": row["brief"],
            "state_card": copy.deepcopy(row["state_card"]), "complication": row["complication"],
            "focus_slots": list(row["focus_slots"]), "initial_blackboard": dict(row["initial_blackboard"]),
            "required_chunks": list(row["required_chunks"]), "cue_chunks": cue,
        })
    return out


LAST_SKIPPED: dict | None = None
LEFT_OUT: list[str] = []


def build(data: dict) -> dict:
    out = copy.deepcopy(data)
    cur = out["curriculum"]
    # A phrase a lesson teaches only to follow, that nothing ever asks the learner to say, is one
    # to recognise: marked as something to say it could never get its first drill, so never its card
    asked = set()
    for key in ("items", "chunk_drills", "lines"):
        for it in cur.get(key) or []:
            if it.get("kind") == "prod":
                asked.update(it.get("chunk_ids") or [])
    for rail in cur.get("mini_roleplays") or []:
        for turn in rail.get("turns") or []:
            asked.update(turn.get("chunk_ids") or [])
    heard_only = {cid for l in cur.get("lessons") or [] for cid in l.get("comp_chunks") or []} - asked
    for c in out["abstraction"]["form_chunks"]:
        if c["chunk_id"] in heard_only and c.get("track") == "prod_and_comp":
            c["track"] = "comp_only"
    ctx = Ctx(out)
    cur["tap_items"] = build_tap_items(ctx)
    cur["micro_exchanges"] = build_micro_exchanges(ctx)
    # Scripted exchanges may only use introduced language: what each closing line carries
    for rail in cur.get("mini_roleplays") or []:
        if rail.get("closing_es"):
            rail["closing_chunks"] = ctx.heard_ids(rail["closing_es"], [])
        for turn in rail.get("turns") or []:
            if turn.get("npc_es"):
                turn["npc_chunks"] = ctx.heard_ids(turn["npc_es"], list(turn.get("npc_chunks") or []))
    global LAST_SKIPPED
    LAST_SKIPPED = cafe_practice.build(ctx, cur, LESSONS)
    for m in cur.get("missions") or []:
        if m["id"] in MISSION_CARDS:
            m["state_card"] = copy.deepcopy(MISSION_CARDS[m["id"]])
    return out


# ====================================================================== validation

def validate(data: dict, *, check_files: bool) -> list[str]:
    errors: list[str] = []
    add = errors.append
    ctx = Ctx(data)
    cur = data["curriculum"]
    taps = cur.get("tap_items") or []
    mxs = cur.get("micro_exchanges") or []

    def chunks_ok(where, cids, *, need_nonempty=False) -> bool:
        if need_nonempty and not cids:
            add(f"{where}: empty")
        bad = [c for c in cids if c not in ctx.chunks]
        for c in bad:
            add(f"{where}: unknown chunk {c}")
        return not bad

    def codes_ok(where, mcs, cids):
        allowed = {m for c in cids if c in ctx.chunks for m in ctx.chunks[c].get("meaning_codes") or []}
        for mc in mcs:
            if mc not in ctx.codes:
                add(f"{where}: unknown meaning code {mc}")
            elif mc not in allowed:
                add(f"{where}: meaning code {mc} is not carried by any listed chunk")

    def occurs(where, text, cids):
        _, idle = ctx.ix.check(text, cids)
        if idle:
            add(f"{where}: lists {idle} which do not occur in '{text}'")

    def said_ok(where, lid, cids, text):
        uncovered, idle = ctx.ix.check(text, cids)
        uncovered = [w for w in uncovered if w not in FREE_WORDS]
        if uncovered:
            add(f"{where}: words {uncovered} of '{text}' are not covered by any listed chunk")
        if idle:
            add(f"{where}: lists {idle} which do not occur in '{text}'")
        for cid in cids:
            c = ctx.chunks[cid]
            if c["track"] != "prod_and_comp":
                add(f"{where}: learner has to say comp_only chunk {cid}")
            if cid not in ctx.taught.get(lid, set()) and not ctx.free(cid):
                add(f"{where}: {cid} is not taught (target chunk) in lessons 1..{lid}")

    def heard_ok(where, lid, cids):
        known = ctx.heard.get(lid, set())
        for cid in cids:
            if cid in known or ctx.free(cid):
                continue
            add(f"{where}: heard chunk {cid} is beyond lessons 1..{lid}")

    def card_ok(where, sc, *, pivot2=False):
        if not isinstance(sc, dict):
            add(f"{where}: state_card missing")
            return
        n = 0
        for bucket in ("facts", "stances", "agenda"):
            tags = sc.get(bucket, [])
            if not isinstance(tags, list):
                add(f"{where}: state_card.{bucket} is not a list")
                continue
            for t in tags:
                n += 1
                if not t.get("slot") or not t.get("label"):
                    add(f"{where}: state_card tag without slot/label: {t}")
                if len((t.get("label") or "").split()) > 5:
                    add(f"{where}: state_card label too long: {t.get('label')!r}")
        if n == 0:
            add(f"{where}: state_card has no tags")
        if pivot2:
            slots = {t["slot"] for b in ("facts", "stances", "agenda") for t in sc.get(b, [])}
            ch = sc.get("changed_slots") or []
            if not ch:
                add(f"{where}: pivot step2 state_card has no changed_slots")
            for s in ch:
                if s not in slots:
                    add(f"{where}: changed_slot {s} is not a tag on the card")

    def prod_ok(where, it, lid):
        for k in ("prompt_en", "target_es"):
            if not it.get(k):
                add(f"{where}: no {k}")
        acc = it.get("accepted_es") or []
        if norm(it.get("target_es", "")) not in {norm(a) for a in acc}:
            add(f"{where}: accepted_es does not include target_es")
        if not 3 <= len(acc) <= 6:
            add(f"{where}: {len(acc)} accepted_es variants, want 3-6")
        cids = it.get("chunk_ids") or []
        if chunks_ok(f"{where} chunk_ids", cids, need_nonempty=True):
            said_ok(where, lid, cids, it.get("target_es", ""))
        codes_ok(f"{where} meaning_codes", it.get("meaning_codes") or [], cids)
        steer = it.get("asr_steering") or {}
        if not steer.get("expected") or norm(steer["expected"][0]) != norm(it.get("target_es", "")):
            add(f"{where}: asr_steering.expected must start with target_es")

    seen = set()

    def uniq(i):
        if not i:
            add("tap item without id")
        elif i in seen:
            add(f"duplicate id {i}")
        seen.add(i)

    counts: dict[str, int] = {}
    for it in taps:
        iid = it.get("id")
        where = f"tap {iid}"
        uniq(iid)
        tt = it.get("tap_type")
        counts[tt] = counts.get(tt, 0) + 1
        lid = it.get("lesson_id")
        if tt not in TAP_TYPES:
            add(f"{where}: invalid tap_type {tt!r}")
            continue
        if lid not in LESSONS:
            add(f"{where}: invalid lesson_id {lid!r}")
            continue
        if it.get("tier") != 0:
            add(f"{where}: tier must be 0")
        if it.get("complexity") not in (1, 2, 3):
            add(f"{where}: complexity must be 1..3")
        if it.get("prerequisites") != []:
            add(f"{where}: prerequisites must be []")
        if not it.get("group"):
            add(f"{where}: no group")
        if tt == "hear_check":
            if it.get("kind") != "comp_q":
                add(f"{where}: kind must be comp_q")
            for k in ("text_es", "english_gloss", "question_en", "accepted_en", "dialogue_es"):
                if not it.get(k):
                    add(f"{where}: no {k}")
            if it.get("dialogue_es") != it.get("text_es"):
                add(f"{where}: dialogue_es must equal text_es")
            if norm(it.get("english_gloss", "")) not in {norm(a) for a in it.get("accepted_en") or []}:
                add(f"{where}: accepted_en does not include english_gloss")
            if "state_card" in it:
                add(f"{where}: hear_check carries no state_card")
            if it.get("followups"):
                continue                       # a clip with several questions: checked by cafe_practice
            cids = it.get("chunk_ids") or []
            if chunks_ok(f"{where} chunk_ids", cids, need_nonempty=True):
                occurs(where, it.get("text_es", ""), cids)
                for cid in cids:
                    if ctx.chunks[cid]["track"] != "prod_and_comp":
                        add(f"{where}: hear_check must test prod_and_comp chunks, {cid} is comp_only")
                    if cid not in ctx.heard[lid] and not ctx.free(cid):
                        add(f"{where}: {cid} is beyond lessons 1..{lid}")
            codes_ok(f"{where} meaning_codes", it.get("meaning_codes") or [], cids)
            continue
        if it.get("kind") != "prod":
            add(f"{where}: kind must be prod")
        card_ok(where, it.get("state_card"))
        prod_ok(where, it, lid)
        if tt == "pivot":
            s2 = it.get("step2") or {}
            w2 = f"tap {s2.get('id')}"
            uniq(s2.get("id"))
            if s2.get("id") != f"{iid}:b2":
                add(f"{w2}: step2 id must be '{iid}:b2'")
            if s2.get("tap_type") != "pivot_step2" or s2.get("kind") != "prod":
                add(f"{w2}: step2 must be tap_type pivot_step2 / kind prod")
            card_ok(w2, s2.get("state_card"), pivot2=True)
            prod_ok(w2, s2, lid)
            if norm(s2.get("target_es", "")) == norm(it.get("target_es", "")):
                add(f"{w2}: step2 target equals beat 1")
        if tt in COUPLED_TYPES:
            if it.get("coupled") is not True:
                add(f"{where}: coupled must be true")
            for k in ("cue_es", "cue_en", "hint_en", "instruction_en"):
                if not it.get(k):
                    add(f"{where}: no {k}")
            cue = it.get("cue_chunks") or []
            if chunks_ok(f"{where} cue_chunks", cue, need_nonempty=True):
                occurs(f"{where} cue_es", it.get("cue_es", ""), cue)
                heard_ok(f"{where} cue_chunks", lid, cue)
            codes_ok(f"{where} cue_codes", it.get("cue_codes") or [], cue)
            sc = it.get("stimulus_check") or {}
            choices = sc.get("slot_choices") or {}
            if not sc.get("expected_slot") or not sc.get("stimulus_summary"):
                add(f"{where}: stimulus_check needs expected_slot and stimulus_summary")
            if sc.get("expected_slot") not in choices:
                add(f"{where}: expected_slot {sc.get('expected_slot')!r} is not one of slot_choices")
            if "off_topic" not in choices or len(choices) < 3:
                add(f"{where}: slot_choices need >= 3 options incl. off_topic")
            if any(not isinstance(v, str) or not v for v in choices.values()):
                add(f"{where}: slot_choices values must be non-empty strings")
            slots_on_card = {t["slot"] for b in ("facts", "stances", "agenda")
                             for t in (it.get("state_card") or {}).get(b, [])}
            if tt == "stance_react" and not (it.get("state_card") or {}).get("stances"):
                add(f"{where}: stance_react card needs stances")
            if tt == "answer_and_steer" and not (it.get("state_card") or {}).get("agenda"):
                add(f"{where}: answer_and_steer card needs agenda")
            if tt == "state_reply":
                n = sum(len(it["state_card"].get(b, [])) for b in ("facts", "stances", "agenda"))
                if not 3 <= n <= 5:
                    add(f"{where}: state_reply card has {n} tags, want 3-5")
                if sc.get("expected_slot") not in slots_on_card:
                    add(f"{where}: expected_slot {sc.get('expected_slot')} is not a tag on the card")

    # micro-exchanges
    from roleplay_engine import RoleplaySession  # local import: only validation needs the engine
    mx_lessons = set()
    for mx in mxs:
        mid = mx.get("id")
        where = f"micro_exchange {mid}"
        uniq(mid)
        lid = mx.get("lesson_id")
        mx_lessons.add(lid)
        if lid not in LESSONS:
            add(f"{where}: invalid lesson_id {lid!r}")
            continue
        for k in ("title", "brief"):
            if not mx.get(k):
                add(f"{where}: no {k}")
        if mx.get("complication") not in ("never", "sometimes", "always"):
            add(f"{where}: complication must be never/sometimes/always")
        card_ok(where, mx.get("state_card"))
        for s in mx.get("focus_slots") or []:
            if s not in ctx.slots:
                add(f"{where}: focus slot {s} is not a blackboard slot")
        ib = mx.get("initial_blackboard") or {}
        for s, v in ib.items():
            slot = ctx.slots.get(s)
            if slot is None:
                add(f"{where}: initial_blackboard slot {s} is not a blackboard slot")
            elif slot["type"] == "boolean" and not isinstance(v, bool):
                add(f"{where}: initial_blackboard {s}={v!r} must be a boolean")
            elif slot["type"] == "enum" and v not in slot["values"]:
                add(f"{where}: initial_blackboard {s}={v!r} not in {slot['values']}")
        req = mx.get("required_chunks") or []
        if chunks_ok(f"{where} required_chunks", req, need_nonempty=True):
            for cid in req:
                if ctx.chunks[cid]["track"] != "prod_and_comp":
                    add(f"{where}: required chunk {cid} is comp_only")
                if cid not in ctx.taught[lid] and not ctx.free(cid):
                    add(f"{where}: required chunk {cid} is not taught in lessons 1..{lid}")
        cue = mx.get("cue_chunks") or []
        if chunks_ok(f"{where} cue_chunks", cue, need_nonempty=True):
            heard_ok(f"{where} cue_chunks", lid, cue)
        # the engine must open on a real, precondition-satisfied NPC beat
        sess = RoleplaySession(data, trigger_out_of_stock=mx.get("complication") == "always")
        sess.blackboard.update(ib)
        eligible = [b["beat_id"] for b in sess.npc_beats
                    if b.get("beat_type") != "non_advancing_side_beat" and sess.preconditions_met(b)]
        entry = sess.start()
        want = next((r["opening"] for r in MICRO_EXCHANGES if r["id"] == mid), None)
        if not eligible:
            add(f"{where}: no NPC beat is eligible at start; RoleplaySession falls back to {entry['beat_id']}")
        elif entry["beat_id"] != eligible[0]:
            add(f"{where}: opening {entry['beat_id']} is not the first eligible beat {eligible[0]}")
        if want and entry["beat_id"] != want:
            add(f"{where}: opens on {entry['beat_id']}, expected {want}")
        if not entry.get("text_es") or entry["text_es"].startswith("[MISSING"):
            add(f"{where}: opening beat {entry['beat_id']} has no utterance")
        else:
            occurs(f"{where} opening line", entry["text_es"],
                   [c for c in cue if c in ctx.heard_ids(entry["text_es"], [])])
    if mx_lessons != set(LESSONS):
        add(f"micro_exchanges must cover every lesson, missing {sorted(set(LESSONS) - mx_lessons)}")

    # missions
    for m in cur.get("missions") or []:
        where = f"mission {m.get('id')}"
        for k in ("id", "lesson_id", "title", "brief", "goal_hints", "complication", "focus_slots"):
            if k not in m:
                add(f"{where}: lost field {k}")
        card_ok(where, m.get("state_card"))

    # coverage of the slate
    by_lesson = {lid: {t["tap_type"] for t in taps if t.get("lesson_id") == lid} for lid in LESSONS}
    for lid, types in by_lesson.items():
        if not types:
            add(f"lesson {lid} has no tap items")
    if any(t.get("tap_type") == "fact_check" for t in taps):
        add("fact_check items are no longer part of the slate")
    cafe_practice.validate(ctx, cur, LESSONS, add)

    if check_files:
        blobs = []
        for p in PATHS:
            with open(p, "rb") as f:
                blobs.append(f.read())
        if blobs[0] != blobs[1]:
            add(f"{os.path.relpath(PATHS[0], ROOT)} and {os.path.relpath(PATHS[1], ROOT)} differ")
    return errors


# ====================================================================== io / cli

def load(path: str) -> tuple[dict, str]:
    with open(path, encoding="utf-8") as f:
        text = f.read()
    return json.loads(text), text


def dump(data: dict, like: str) -> str:
    return json.dumps(data, ensure_ascii=False, indent=2) + ("\n" if like.endswith("\n") else "")


def summary(data: dict) -> str:
    cur = data["curriculum"]
    taps = cur.get("tap_items") or []
    lines = [f"tap_items: {len(taps)} (+{sum(1 for t in taps if t.get('step2'))} pivot step2 beats)"]
    types = ["hear_check", "assemble", "pivot", "state_reply", "stance_react", "answer_and_steer"]
    lines.append("  " + "  ".join(f"{t}={sum(1 for x in taps if x['tap_type'] == t)}" for t in types))
    for lid in LESSONS:
        row = [f"{t}={sum(1 for x in taps if x['tap_type'] == t and x['lesson_id'] == lid)}" for t in types]
        lines.append(f"  {lid}: " + " ".join(r for r in row if not r.endswith("=0")))
    lines.append(f"micro_exchanges: {len(cur.get('micro_exchanges') or [])}")
    lines.append(f"missions with state_card: {sum(1 for m in cur.get('missions') or [] if m.get('state_card'))}"
                 f"/{len(cur.get('missions') or [])}")
    lines.append(cafe_practice.summary(cur, LAST_SKIPPED, LESSONS))
    if LEFT_OUT:
        lines.append(f"left out (cue uses a phrase no lesson introduces): {len(LEFT_OUT)}")
        lines += ["  " + x for x in LEFT_OUT]
    return "\n".join(lines)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--check", action="store_true", help="validate the files on disk only (no write)")
    ap.add_argument("--report", action="store_true", help="build + validate, print stats, do not write")
    args = ap.parse_args()

    src, text = load(PATHS[0])
    if args.check:
        errors = validate(src, check_files=True)
        built = build(src)
        if dump(built, text) != text:
            errors.append("files on disk are stale: re-run scene_gen/build_cafe_tap.py")
        print(summary(src))
    else:
        built = build(src)
        errors = validate(built, check_files=False)
        print(summary(built))
        if not errors and not args.report:
            out = dump(built, text)
            for p in PATHS:
                with open(p, "w", encoding="utf-8") as f:
                    f.write(out)
            errors = validate(built, check_files=True)
            print("wrote " + ", ".join(os.path.relpath(p, ROOT) for p in PATHS))
    for e in errors:
        print("ERROR:", e)
    print("check: ok" if not errors else f"check: {len(errors)} error(s)")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())

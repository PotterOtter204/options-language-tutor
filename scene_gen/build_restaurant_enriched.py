#!/usr/bin/env python3
"""Build app/content/restaurant.json from scene_gen/runs/v4_restaurant/scene_complete.json.

Source file is only read. Output adds `curriculum`, `beat_asr_steering`,
`scene_asr_steering` and repairs empty `abstraction.buildup_sequences[*].steps[*].chunk_ids`.
"""
import copy
import json
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "scene_gen", "runs", "v4_restaurant", "scene_complete.json")
OUT = os.path.join(ROOT, "app", "content", "restaurant.json")

with open(SRC, encoding="utf-8") as f:
    scene = json.load(f)
out = copy.deepcopy(scene)
abst = out["abstraction"]
CH = {c["chunk_id"]: c for c in abst["form_chunks"]}

# ---------------------------------------------------------------- buildup fix
SIMPLE = [("por favor", "F:por_favor"), ("disculpe", "F:disculpe"),
          ("está bien", "F:esta_bien"), ("hola", "F:hola")]
for seq in abst["buildup_sequences"]:
    for st in seq["steps"]:
        ids = list(st["chunk_ids"])
        low = st["target_es"].lower()
        if seq["sequence_id"] == "buildup_pay_by_card":
            need = {1: ["F:con_tarjeta"], 2: ["F:voy_a_pagar", "F:con_tarjeta"],
                    3: ["F:voy_a_pagar", "F:con_tarjeta", "F:por_favor"]}[st["step"]]
            ids = need
        else:
            for phrase, cid in SIMPLE:
                if phrase not in low or cid in ids:
                    continue
                covered = any(phrase in CH[i]["text_es"].lower() for i in ids if i in CH)
                if not covered:
                    ids.append(cid)
        st["chunk_ids"] = ids


# ---------------------------------------------------------------- helpers
def cap(s):
    return s[:1].upper() + s[1:]


def dedupe(xs):
    seen, r = set(), []
    for x in xs:
        if x not in seen:
            seen.add(x)
            r.append(x)
    return r


def codes_for(chunks):
    r = []
    for c in chunks:
        for m in CH[c]["meaning_codes"]:
            if m not in r:
                r.append(m)
    return r


ITEMS = []


def P(slug, tier, group, en, es, chunks, pre, expected, boost, conf, variants=None):
    it = {
        "id": f"restaurant:t{tier}:{slug}", "tier": tier,
        "complexity": {1: 1, 2: 2, 3: 3, 4: 3}[tier], "kind": "prod", "group": group,
        "prompt_en": en, "target_es": es, "chunk_ids": chunks,
        "meaning_codes": codes_for(chunks), "prerequisites": pre,
        "slot_variants": variants or [],
        "asr_steering": {"expected": expected, "boost_phrases": boost, "confusables": conf},
    }
    ITEMS.append(it)


UTT = {u["utt_id"]: u for b in scene["utterances"]["beat_utterances"] for u in b["utterances"]}
ANN = {a["utt_id"]: a for a in abst["annotated_utterances"]}
BEAT_UTTS = {b["beat_id"]: [u["utt_id"] for u in b["utterances"]] for b in scene["utterances"]["beat_utterances"]}


def C(slug, tier, group, beat_id, idx, expected, conf):
    uid = BEAT_UTTS[beat_id][idx]
    u, a = UTT[uid], ANN[uid]
    ITEMS.append({
        "id": f"restaurant:t{tier}:{slug}", "tier": tier,
        "complexity": {1: 1, 2: 2, 3: 3, 4: 3}[tier], "kind": "comp", "group": group,
        "source_utt_id": uid, "beat_id": beat_id,
        "text_es": u["text_es"], "english_gloss": u["english_gloss"],
        "chunk_ids": a["chunk_ids"], "meaning_codes": a["meaning_codes"],
        "prerequisites": [], "slot_variants": [],
        "asr_steering": {"expected": expected, "boost_phrases": [], "confusables": conf},
    })


def build_variants(frames, vs, key, extra_conf=()):
    """vs: list of (prompt_en, slot_values, fill). key(fill) -> identity of meaning."""
    res = []
    for i, (en, sv, fill) in enumerate(vs, 1):
        exp = dedupe([cap(f.format(**fill)) for f in frames])
        others = [o[2] for o in vs if key(o[2]) != key(fill)]
        conf = [cap(frames[j % len(frames)].format(**o)) for j, o in enumerate(others[:3])]
        if len(conf) < 3 and others:
            conf.append(cap(frames[1].format(**others[0])))
        for x in extra_conf:
            if len(conf) < 3:
                conf.append(x)
        res.append({"variant_id": f"v{i}", "prompt_en": en, "target_es": exp[0],
                    "slot_values": sv, "expected_es": exp[:7], "confusables": dedupe(conf)[:3]})
    return res


def P_var(slug, tier, group, chunks, pre, variants, boost):
    v1 = variants[0]
    P(slug, tier, group, v1["prompt_en"], v1["target_es"], chunks, pre,
      v1["expected_es"], boost, v1["confusables"], variants)


# ================================================================= TIER 1
P("good_afternoon", 1, "Arrival & Greetings", "Good afternoon", "Buenas tardes.", ["F:buenas_tardes"], [],
  ["Buenas tardes.", "Buenas tardes", "Muy buenas tardes.", "Hola, buenas tardes.", "Buenas."],
  ["buenas tardes", "Buenas", "tardes", "Hola"],
  ["Buenos días.", "Buenas noches.", "Hasta luego."])
P("hello_good_afternoon", 1, "Arrival & Greetings", "Hello, good afternoon", "Hola, buenas tardes.", ["F:hola_buenas_tardes"], [],
  ["Hola, buenas tardes.", "Hola, buenas tardes", "Hola, muy buenas tardes.", "Buenas tardes, hola.", "Hola. Buenas tardes."],
  ["Hola", "buenas tardes", "Hola, buenas tardes", "buenas"],
  ["Hola, buenos días.", "Hola, buenas noches.", "Adiós, buenas tardes."])
C("welcome_arrival", 1, "Arrival & Greetings", "npc_welcome_arrival", 0,
  ["Hello, welcome, how many people are in your group?", "Good afternoon, welcome. Table for how many?",
   "They greet me and ask how many people there are.", "Welcome, how many are in your party?",
   "Hello, welcome. How many of you are there?"],
  ["Would you like to sit inside or outside on the terrace?", "Here is the menu. What would you like to drink?"])
P("please", 1, "Arrival & Greetings", "please", "Por favor.", ["F:por_favor"], [],
  ["Por favor.", "Por favor", "¡Por favor!", "Por favor, señor.", "Por favor, señora."],
  ["por favor", "Por favor", "favor"],
  ["Gracias.", "De nada.", "Perdón."])
P("table_for_two", 1, "Seating", "A table for two, please", "Una mesa para dos, por favor.", ["F:quisiera_una_mesa_para"], [],
  ["Una mesa para dos, por favor.", "Quisiera una mesa para dos, por favor.", "Mesa para dos, por favor.",
   "¿Tienen una mesa para dos?", "Una mesa para dos personas, por favor.", "Quisiera una mesa para dos personas.",
   "Para dos, por favor."],
  ["mesa para dos", "Quisiera", "una mesa", "personas", "por favor", "tienen"],
  ["Una mesa para tres, por favor.", "Una mesa para cuatro, por favor.", "Una mesa para uno, por favor."])
P("on_the_terrace", 1, "Seating", "On the terrace", "En la terraza.", ["F:en_la_terraza"], [],
  ["En la terraza.", "En la terraza, por favor.", "Afuera, en la terraza.", "Prefiero la terraza.", "Quisiera la terraza."],
  ["terraza", "en la terraza", "afuera", "patio"],
  ["Adentro, por favor.", "Dentro, en el salón.", "Adentro está bien."])
P("inside_is_fine", 1, "Seating", "Inside is fine", "Adentro está bien.", ["F:adentro_esta_bien"], [],
  ["Adentro está bien.", "Adentro está bien, gracias.", "Adentro, por favor.", "Prefiero adentro.", "Adentro, gracias."],
  ["adentro", "Adentro está bien", "está bien", "gracias"],
  ["Afuera en la terraza, por favor.", "Afuera está bien.", "En la terraza, por favor."])
C("ask_seating_area", 1, "Seating", "npc_ask_seating_area", 0,
  ["Of course. Do you want to sit inside or outside on the terrace?", "They're asking if I prefer inside or outside.",
   "Inside or on the terrace?", "Sure, would you like a table inside or outside?",
   "Where do you want to sit, indoors or on the terrace?"],
  ["How many people are in your group?", "What would you like to drink?"])
P("sparkling_water", 1, "Drinks", "I would like a sparkling water", "Quisiera un agua con gas.", ["F:quisiera_restaurant_drink"], [],
  ["Quisiera un agua con gas.", "Quisiera un agua con gas, por favor.", "Un agua con gas, por favor.",
   "Para mí, un agua con gas.", "Me trae un agua con gas, por favor.", "Voy a pedir un agua con gas."],
  ["agua con gas", "Quisiera", "un agua con gas", "por favor", "tomar"],
  ["Quisiera un vaso de agua.", "Quisiera una cerveza.", "Quisiera una limonada."])

# ================================================================= TIER 2
P("hello_table_request", 2, "Arrival & Greetings", "Hello, good afternoon. I would like a table for two people, please.",
  "Hola, buenas tardes. Quisiera una mesa para dos personas, por favor.",
  ["F:hola_buenas_tardes", "F:quisiera_una_mesa_para"], ["F:hola_buenas_tardes", "F:quisiera_una_mesa_para"],
  ["Hola, buenas tardes. Quisiera una mesa para dos personas, por favor.", "Hola, ¿tienen una mesa para dos, por favor?",
   "Buenas tardes, quisiera una mesa para dos, por favor.", "Hola, buenas tardes. Una mesa para dos, por favor.",
   "Hola, buenas tardes, ¿tienen mesa para dos personas?", "Buenas tardes. Quisiera una mesa para dos."],
  ["Hola, buenas tardes", "Quisiera", "mesa para dos", "personas", "por favor", "tienen"],
  ["Hola, buenas tardes. Quisiera una mesa para tres personas, por favor.",
   "Hola, buenas tardes. Tengo una reservación para dos.", "Hola, buenas noches. Quisiera una mesa para cuatro."])
P("reservation_for_two", 2, "Reservations", "Hello, I have a reservation for two.", "Hola, tengo una reservación para dos.",
  ["F:tengo_una_reservacion_para"], ["F:quisiera_una_mesa_para"],
  ["Hola, tengo una reservación para dos.", "Tengo una reservación para dos.", "Hola, tenemos una reservación para dos.",
   "Buenas tardes, tenemos una reservación para dos personas.", "Tengo una reserva para dos.",
   "Hola, tengo una reserva para dos personas."],
  ["reservación", "Tengo una reservación", "para dos", "tenemos", "reserva"],
  ["Hola, quisiera una mesa para dos.", "Tengo una reservación para tres.", "Tengo una reservación para cuatro."])
P("under_the_name", 2, "Reservations", "under the name García", "A nombre de García.", ["F:a_nombre_de"], ["F:tengo_una_reservacion_para"],
  ["A nombre de García.", "Está a nombre de García.", "La reservación es a nombre de García.", "Es a nombre de García.",
   "Bajo el nombre de García."],
  ["a nombre de", "García", "reservación"],
  ["A nombre de López.", "A nombre de Martínez."])
P("outside_terrace", 2, "Seating", "Outside on the terrace, please.", "Afuera en la terraza, por favor.",
  ["F:afuera_en_la_terraza"], ["F:en_la_terraza", "F:por_favor"],
  ["Afuera en la terraza, por favor.", "Afuera, en la terraza, por favor.", "En la terraza, por favor.", "Afuera, por favor.",
   "Prefiero afuera, en la terraza.", "Afuera en la terraza, gracias."],
  ["afuera", "terraza", "en la terraza", "por favor", "patio"],
  ["Adentro está bien, gracias.", "Adentro, por favor.", "Prefiero adentro."])
P("drink_full", 2, "Drinks", "To drink, I would like a sparkling water, please.", "Para tomar, quisiera un agua con gas, por favor.",
  ["F:para_tomar", "F:quisiera_restaurant_drink"], ["F:quisiera_restaurant_drink", "F:por_favor"],
  ["Para tomar, quisiera un agua con gas, por favor.", "Quisiera un agua con gas, por favor.", "Para beber, un agua con gas, por favor.",
   "Para tomar, un agua con gas, por favor.", "¿Me trae un agua con gas, por favor?", "Un agua con gas, por favor."],
  ["Para tomar", "Quisiera", "agua con gas", "por favor", "me trae"],
  ["Para tomar, quisiera un vaso de agua, por favor.", "Para tomar, quisiera una cerveza, por favor.",
   "Para tomar, quisiera un jugo de naranja, por favor."])
C("confirm_drink", 2, "Drinks", "npc_confirm_drink_prompt_food", 0,
  ["Sure, I'll bring it right away. Do you know what you want to eat, or do you have questions about the menu?",
   "He'll bring my drink and asks if I'm ready to order food.",
   "Of course, your drink is coming. Are you ready to order or do you have questions?",
   "They'll bring the drink right out and ask if I want to order food yet.",
   "Coming right up. Do you know what you want to eat?"],
  ["Here's your order, enjoy your meal!", "Here is the check. Will you pay in cash or by card?"])
P("main_dish_chicken", 2, "Ordering Food", "I would like the grilled chicken, please.", "Quisiera el pollo a la plancha, por favor.",
  ["F:quisiera_main_dish"], ["F:por_favor"],
  ["Quisiera el pollo a la plancha, por favor.", "Para mí, el pollo a la plancha, por favor.", "Voy a pedir el pollo a la plancha.",
   "El pollo a la plancha, por favor.", "Quisiera pedir el pollo a la plancha.", "Me trae el pollo a la plancha, por favor."],
  ["pollo a la plancha", "Quisiera", "Para mí", "voy a pedir", "por favor", "tacos de pescado"],
  ["Quisiera los tacos de pescado, por favor.", "Quisiera la pasta de la casa, por favor.",
   "Quisiera el filete de pescado, por favor."])
P("ask_for_bill", 2, "Bill & Payment", "Excuse me, could you bring me the check, please?", "Disculpe, ¿me trae la cuenta, por favor?",
  ["F:disculpe", "F:me_trae_la_cuenta"], ["F:por_favor"],
  ["Disculpe, ¿me trae la cuenta, por favor?", "¿Me trae la cuenta, por favor?", "La cuenta, por favor.",
   "Disculpe, la cuenta, por favor.", "Todo estuvo muy rico. La cuenta, por favor.", "Disculpe, ¿puede traerme la cuenta?"],
  ["Disculpe", "la cuenta", "me trae", "por favor", "estuvo muy rico"],
  ["Disculpe, ¿me trae el menú, por favor?", "Disculpe, ¿me trae unas servilletas, por favor?",
   "Disculpe, ¿me trae un recibo, por favor?"])
P("pay_by_card", 2, "Bill & Payment", "I'm going to pay by card, please.", "Voy a pagar con tarjeta, por favor.",
  ["F:voy_a_pagar", "F:con_tarjeta"], ["F:por_favor"],
  ["Voy a pagar con tarjeta, por favor.", "Con tarjeta, por favor.", "Voy a pagar con tarjeta.", "Pago con tarjeta, por favor.",
   "Con tarjeta.", "Quiero pagar con tarjeta, por favor."],
  ["Voy a pagar", "con tarjeta", "tarjeta", "por favor", "efectivo"],
  ["Voy a pagar en efectivo.", "En efectivo, por favor.", "Voy a pagar en efectivo, aquí tiene."])
C("present_bill", 2, "Bill & Payment", "npc_present_bill_ask_payment", 0,
  ["Here's the check. The total is eighteen. Cash or card?", "They bring the bill, it's eighteen total, and ask how I'll pay.",
   "The bill is eighteen. Will you pay with cash or card?", "Of course, here's the check; it comes to eighteen. How would you like to pay?",
   "The total is eighteen, do you pay cash or by card?"],
  ["Perfect, here is your receipt. Thanks for coming!", "Do you want to sit inside or on the terrace?"])

# ================================================================= TIER 3 (slot variants)
party_frames = ["Quisiera una mesa para {p}, por favor.", "¿Tienen una mesa para {p}, por favor?", "Una mesa para {p}, por favor.",
                "Buenas tardes, ¿tienen mesa para {p}?", "Hola, buenas tardes. Quisiera una mesa para {p}.",
                "Mesa para {p}, por favor.", "Quisiera una mesa para {n} personas, por favor."]
party_vs = [("I would like a table for two, please.", {"PARTY_SIZE": "dos"}, {"p": "dos", "n": "dos"}),
            ("I would like a table for three, please.", {"PARTY_SIZE": "tres"}, {"p": "tres", "n": "tres"}),
            ("I would like a table for four, please.", {"PARTY_SIZE": "cuatro"}, {"p": "cuatro", "n": "cuatro"}),
            ("I would like a table for two people, please.", {"PARTY_SIZE": "dos personas"}, {"p": "dos personas", "n": "dos"})]
P_var("table_party_size", 3, "Seating", ["F:quisiera_una_mesa_para", "F:tienen_una_mesa_para"], ["F:quisiera_una_mesa_para"],
      build_variants(party_frames, party_vs, key=lambda f: f["n"]),
      ["mesa para", "Quisiera", "tienen", "personas", "dos", "tres", "cuatro", "por favor"])

res_frames = ["Tengo una reservación para {p} a nombre de {n}.", "Hola, tengo una reservación para {p} a nombre de {n}.",
              "Tenemos una reservación para {p} a nombre de {n}.", "Tengo una reserva para {p} a nombre de {n}.",
              "Una reservación para {p} a nombre de {n}, por favor.", "La reservación es a nombre de {n}, para {p}."]
res_vs = [("I have a reservation for two under the name García.", {"PARTY_SIZE": "dos", "RESERVATION_NAME": "García"}, {"p": "dos", "n": "García"}),
          ("I have a reservation for three under the name López.", {"PARTY_SIZE": "tres", "RESERVATION_NAME": "López"}, {"p": "tres", "n": "López"}),
          ("I have a reservation for four under the name Martínez.", {"PARTY_SIZE": "cuatro", "RESERVATION_NAME": "Martínez"}, {"p": "cuatro", "n": "Martínez"}),
          ("We have a reservation for four under the name López.", {"PARTY_SIZE": "cuatro", "RESERVATION_NAME": "López"}, {"p": "cuatro", "n": "López"})]
res_vs[3] = (res_vs[3][0], res_vs[3][1], res_vs[3][2])
rv = build_variants(res_frames, res_vs, key=lambda f: (f["p"], f["n"]))
rv[3]["target_es"] = "Tenemos una reservación para cuatro a nombre de López."
rv[3]["expected_es"] = dedupe([rv[3]["target_es"]] + rv[3]["expected_es"])[:7]
P_var("reservation_name", 3, "Reservations", ["F:tengo_una_reservacion_para", "F:a_nombre_de", "F:tenemos_una_reservacion_para"],
      ["F:tengo_una_reservacion_para", "F:a_nombre_de"], rv,
      ["reservación", "a nombre de", "García", "López", "Martínez", "tengo", "tenemos", "para dos"])

drink_frames = ["Para tomar, quisiera {d}, por favor.", "Quisiera {d}, por favor.", "Para mí, {d}, por favor.",
                "Voy a pedir {d}, por favor.", "¿Me trae {d}, por favor?", "{d}, por favor."]
drink_vs = [("To drink, I would like a sparkling water, please.", {"RESTAURANT_DRINK": "un agua con gas"}, {"d": "un agua con gas"}),
            ("To drink, I would like a lemonade, please.", {"RESTAURANT_DRINK": "una limonada"}, {"d": "una limonada"}),
            ("To drink, I would like an orange juice, please.", {"RESTAURANT_DRINK": "un jugo de naranja"}, {"d": "un jugo de naranja"}),
            ("To drink, I would like a beer, please.", {"RESTAURANT_DRINK": "una cerveza"}, {"d": "una cerveza"})]
P_var("drink_slot", 3, "Drinks", ["F:para_tomar", "F:quisiera_restaurant_drink", "F:me_trae_restaurant_drink"],
      ["F:para_tomar", "F:quisiera_restaurant_drink"],
      build_variants(drink_frames, drink_vs, key=lambda f: f["d"]),
      ["Para tomar", "Quisiera", "agua con gas", "limonada", "jugo de naranja", "cerveza", "me trae", "por favor"])

main_frames = ["Quisiera {m}, por favor.", "Para mí, {m}, por favor.", "Voy a pedir {m}, por favor.", "{m}, por favor.",
               "Quisiera pedir {m}.", "¿Me trae {m}, por favor?"]
main_vs = [("For me, the fish tacos, please.", {"MAIN_DISH": "los tacos de pescado"}, {"m": "los tacos de pescado"}),
           ("For me, the house pasta, please.", {"MAIN_DISH": "la pasta de la casa"}, {"m": "la pasta de la casa"}),
           ("For me, the fish fillet, please.", {"MAIN_DISH": "el filete de pescado"}, {"m": "el filete de pescado"}),
           ("For me, the grilled chicken, please.", {"MAIN_DISH": "el pollo a la plancha"}, {"m": "el pollo a la plancha"})]
mv = build_variants(main_frames, main_vs, key=lambda f: f["m"])
for v in mv:  # this item teaches "Para mí, ..." / "Voy a pedir ..." as the lead frames
    ex = v["expected_es"]
    lead = [e for e in ex if e.startswith("Para mí")] + [e for e in ex if not e.startswith("Para mí")]
    v["expected_es"], v["target_es"] = lead, lead[0]
P_var("main_dish_slot", 3, "Ordering Food", ["F:para_mi_main_dish", "F:voy_a_pedir_main_dish", "F:quisiera_main_dish"],
      ["F:quisiera_main_dish"], mv,
      ["Para mí", "voy a pedir", "Quisiera", "tacos de pescado", "pasta de la casa", "filete de pescado", "pollo a la plancha", "por favor"])

C("item_unavailable", 3, "Ordering Food", "npc_item_unavailable_offer_alt", 0,
  ["Sorry, that dish just ran out. We still have the house pasta or the fish fillet. Would you like one?",
   "They're out of that dish and offer the pasta or the fish fillet.",
   "We just sold out of it; the house pasta or fish fillet are available.",
   "Excuse me, that's finished. Would you like the pasta or the fish?", "That dish is sold out, but there's pasta or fish fillet."],
  ["Today I recommend the grilled chicken or the fish tacos.", "Would you like anything else to eat or drink?"])

sw_frames = ["Está bien, entonces {m}, por favor.", "Entonces {m}, por favor.", "No hay problema, voy a pedir {m}.",
             "Está bien, voy a pedir {m}, por favor.", "Entonces quisiera {m}.", "Muy bien, para mí {m}, por favor."]
sw_vs = [("That's fine, then the house pasta, please.", {"MAIN_DISH": "la pasta de la casa"}, {"m": "la pasta de la casa"}),
         ("That's fine, then the fish fillet, please.", {"MAIN_DISH": "el filete de pescado"}, {"m": "el filete de pescado"}),
         ("That's fine, then the grilled chicken, please.", {"MAIN_DISH": "el pollo a la plancha"}, {"m": "el pollo a la plancha"}),
         ("That's fine, then the fish tacos, please.", {"MAIN_DISH": "los tacos de pescado"}, {"m": "los tacos de pescado"})]
P_var("switch_dish_slot", 3, "Ordering Food", ["F:esta_bien", "F:entonces_main_dish"], ["F:quisiera_main_dish"],
      build_variants(sw_frames, sw_vs, key=lambda f: f["m"]),
      ["Está bien", "entonces", "No hay problema", "voy a pedir", "pasta de la casa", "filete de pescado", "por favor"])

C("ask_side", 3, "Ordering Food", "npc_ask_side_choice", 0,
  ["It comes with a side. Do you want salad, rice, or fries?", "They're asking me to choose a side: salad, rice or French fries.",
   "Very good. Which side do you want: salad, rice, or fries?", "What side would you like, salad, rice or fries?",
   "It includes a side dish. Salad, rice, or fries?"],
  ["Sorry, we ran out of that dish.", "Would you like anything else?"])

side_frames = ["Con {s}, por favor.", "Prefiero {s}, por favor.", "Prefiero {s}.", "Con {s}, gracias.", "{s}, por favor.",
               "Quisiera {s}, por favor."]
side_vs = [("With salad, please.", {"SIDE_DISH": "ensalada"}, {"s": "ensalada"}),
           ("With rice, please.", {"SIDE_DISH": "arroz"}, {"s": "arroz"}),
           ("With French fries, please.", {"SIDE_DISH": "papas fritas"}, {"s": "papas fritas"})]
P_var("side_dish_slot", 3, "Ordering Food", ["F:con_side_dish", "F:prefiero_side_dish"], ["F:quisiera_main_dish"],
      build_variants(side_frames, side_vs, key=lambda f: f["s"]),
      ["Con", "Prefiero", "ensalada", "arroz", "papas fritas", "por favor"])

C("ask_anything_else", 3, "Ordering Food", "npc_ask_anything_else", 0,
  ["Perfect, it's noted. Would you like anything else?", "They wrote down my order and ask if I want anything more.",
   "Your order is written down. Anything else?", "Got it. Do you want to order anything else?",
   "It's all noted. Would you like something more?"],
  ["Here is your order. Enjoy your meal!", "Do you prefer salad, rice or fries?"])

diet_frames = ["¿Tienen opciones {o}?", "Disculpe, ¿tienen opciones {o}?", "¿Hay opciones {o}?", "Disculpe, ¿hay opciones {o}?",
               "¿Tienen opciones {o}, por favor?", "Quisiera saber si tienen opciones {o}."]
diet_vs = [("Excuse me, do you have vegetarian options?", {"DIETARY_OPTION": "vegetarianas"}, {"o": "vegetarianas"}),
           ("Excuse me, do you have gluten-free options?", {"DIETARY_OPTION": "sin gluten"}, {"o": "sin gluten"}),
           ("Excuse me, do you have vegan options?", {"DIETARY_OPTION": "veganas"}, {"o": "veganas"}),
           ("Excuse me, do you have dairy-free options?", {"DIETARY_OPTION": "sin lácteos"}, {"o": "sin lácteos"})]
dv = build_variants(diet_frames, diet_vs, key=lambda f: f["o"])
for v in dv:
    ex = v["expected_es"]
    lead = [e for e in ex if e.startswith("Disculpe")] + [e for e in ex if not e.startswith("Disculpe")]
    v["expected_es"], v["target_es"] = lead, lead[0]
P_var("dietary_slot", 3, "Dietary & Allergens", ["F:tienen_opciones_dietary"], ["F:disculpe"], dv,
      ["Disculpe", "opciones", "vegetarianas", "sin gluten", "veganas", "sin lácteos", "tienen", "hay"])

all_frames = ["Tengo alergia {a}.", "Tengo alergia {a}, ¿qué platos puedo pedir?", "Soy alérgico {a}.", "Soy alérgica {a}.",
              "Disculpe, tengo alergia {a}.", "Tengo una alergia {a}."]
all_vs = [("I have a nut allergy.", {"ALLERGEN_ITEM": "a las nueces"}, {"a": "a las nueces"}),
          ("I have a gluten allergy.", {"ALLERGEN_ITEM": "al gluten"}, {"a": "al gluten"}),
          ("I have a shellfish allergy.", {"ALLERGEN_ITEM": "a los mariscos"}, {"a": "a los mariscos"}),
          ("I have a peanut allergy.", {"ALLERGEN_ITEM": "al maní"}, {"a": "al maní"})]
P_var("allergen_slot", 3, "Dietary & Allergens", ["F:tengo_alergia_a"], ["F:tienen_opciones_dietary"],
      build_variants(all_frames, all_vs, key=lambda f: f["a"]),
      ["Tengo alergia", "alérgico", "nueces", "gluten", "mariscos", "maní", "qué platos puedo pedir"])

# ================================================================= TIER 4
P("ask_recommendation", 4, "Menu Questions", "What do you recommend to eat?", "¿Qué me recomienda para comer?",
  ["F:que_me_recomienda_para_comer", "F:cual_es_el_plato_del_dia"], ["F:disculpe"],
  ["¿Qué me recomienda para comer?", "Disculpe, ¿qué me recomienda?", "¿Cuál es el plato del día?", "¿Cuál es el plato del día hoy?",
   "¿Qué me recomienda para hoy?", "¿Qué me recomienda de la carta?"],
  ["¿Qué me recomienda?", "recomienda", "plato del día", "para comer", "hoy"],
  ["¿Cuánto cuesta el plato del día?", "¿Qué lleva el plato del día?", "¿Dónde está el baño?"])
C("give_recommendation", 4, "Menu Questions", "npc_give_recommendation", 0,
  ["Today I really recommend the grilled chicken or the fish tacos. What would you like to try?",
   "They recommend the grilled chicken or the fish tacos and ask what I'd like.",
   "The waiter suggests the chicken or the fish tacos; they're delicious.",
   "Chicken or fish tacos are recommended today. Which one?", "They say the chicken and fish tacos are very good and ask what I want."],
  ["Sorry, we just ran out of that dish.", "Do you have any questions about the menu?"])
P("speak_slowly", 4, "Repairs", "Sorry, I didn't understand well. Can you speak a little more slowly?",
  "Perdón, no entendí bien. ¿Puede hablar un poco más despacio?",
  ["F:perdon_no_entendi_bien", "F:puede_hablar_mas_despacio", "F:puede_repetir_eso", "F:mas_despacio"], ["F:disculpe"],
  ["Perdón, no entendí bien. ¿Puede hablar un poco más despacio?", "Disculpe, ¿puede repetir eso más despacio, por favor?",
   "¿Puede hablar más despacio, por favor?", "No entendí. ¿Puede hablar más despacio?", "¿Puede repetir eso, por favor?",
   "Más despacio, por favor.", "Perdón, ¿puede repetirlo más despacio?"],
  ["más despacio", "no entendí", "Perdón", "¿Puede repetir eso?", "un poco más despacio", "Disculpe"],
  ["¿Puede hablar más rápido?", "Necesito un minuto más para ver el menú.", "¿Dónde está el baño?"])
C("reply_slowly", 4, "Repairs", "npc_reply_repeat_or_speak_slowly", 0,
  ["Of course, don't worry. I'll speak more slowly. Tell me when you're ready.",
   "They say no problem, they'll talk slower and to tell them when I'm ready.",
   "Don't worry, I'll speak more slowly; let me know when you're ready.", "Sure, no worries. They'll slow down and wait for me.",
   "The waiter agrees to speak slowly and asks me to say when I'm ready."],
  ["Take your time, no rush. Let me know when you're ready to order.", "Was everything good? Let me know if you need anything."])
P("need_a_moment", 4, "Repairs", "I need one more minute to look at the menu, please.", "Necesito un minuto más para ver el menú, por favor.",
  ["F:necesito_un_minuto_mas", "F:para_ver_el_menu", "F:me_da_un_momento_mas", "F:todavia_no_se"], ["F:por_favor"],
  ["Necesito un minuto más para ver el menú, por favor.", "Todavía no sé, ¿me da un momento más, por favor?",
   "¿Me da un minuto más, por favor?", "Necesito un momento más, por favor.", "Un minuto más, por favor.",
   "Todavía no sé qué pedir. Un momento, por favor."],
  ["un minuto más", "un momento más", "Necesito", "el menú", "todavía no sé", "¿me da"],
  ["Quisiera el pollo a la plancha, por favor.", "La cuenta, por favor.", "Eso es todo por ahora, gracias."])
P("where_is_restroom", 4, "Table Needs", "Excuse me, where is the restroom, please?", "Disculpe, ¿dónde está el baño, por favor?",
  ["F:donde_esta_el_bano"], ["F:disculpe"],
  ["Disculpe, ¿dónde está el baño, por favor?", "¿Dónde está el baño?", "¿Dónde está el baño, por favor?",
   "Disculpe, ¿dónde queda el baño?", "¿Me dice dónde está el baño, por favor?", "¿Dónde están los servicios, por favor?"],
  ["¿Dónde está el baño?", "baño", "Disculpe", "servilletas", "wifi"],
  ["¿Me puede traer unas servilletas, por favor?", "¿Cuál es la clave del wifi?", "¿Aceptan tarjeta de crédito aquí?"])
P("cards_accepted", 4, "Bill & Payment", "Excuse me, do you accept credit cards here?", "Disculpe, ¿aceptan tarjeta de crédito aquí?",
  ["F:aceptan_tarjeta_de_credito"], ["F:disculpe", "F:con_tarjeta"],
  ["Disculpe, ¿aceptan tarjeta de crédito aquí?", "¿Aceptan tarjeta de crédito?", "¿Aceptan tarjetas?",
   "¿Puedo pagar con tarjeta aquí?", "Disculpe, ¿aceptan tarjeta?", "¿Se puede pagar con tarjeta?"],
  ["tarjeta de crédito", "aceptan", "tarjeta", "pagar por separado", "recibo", "efectivo"],
  ["¿Aceptan solo efectivo?", "¿Podemos pagar por separado?", "¿Me trae la cuenta, por favor?"])
P("price_and_contents", 4, "Menu Questions", "Excuse me, how much does the daily special cost and what comes in it?",
  "Disculpe, ¿cuánto cuesta el plato del día y qué lleva?",
  ["F:cuanto_cuesta_el_plato", "F:y_que_lleva", "F:una_pregunta"], ["F:disculpe"],
  ["Disculpe, ¿cuánto cuesta el plato del día y qué lleva?", "¿Cuánto cuesta el plato del día y qué lleva?",
   "¿Cuánto cuesta el plato del día? ¿Y qué lleva?", "Disculpe, ¿cuánto cuesta el plato del día?",
   "¿Qué lleva el plato del día y cuánto cuesta?", "Una pregunta, ¿cuánto cuesta el plato del día?"],
  ["cuánto cuesta", "plato del día", "qué lleva", "Una pregunta", "Disculpe", "picante"],
  ["Una pregunta, ¿este plato es picante?", "¿Qué me recomienda para comer?", "Disculpe, ¿me trae la cuenta, por favor?"])
C("reply_allergens", 4, "Dietary & Allergens", "npc_reply_allergens_or_dietary", 0,
  ["We have salads and simple dishes, but for allergies I'll check with the kitchen in case of traces.",
   "They have simple options but will check with the kitchen about allergies.",
   "The waiter offers salads and simple dishes and says they'll ask the kitchen to be safe.",
   "For allergies they prefer to check directly with the kitchen because of possible traces.",
   "They have some simple dishes, but they want to confirm allergies with the kitchen."],
  ["Yes, we accept cash and all cards, and we can split the bill.", "The restroom is at the back, on the right."])

# ================================================================= beat steering
BEAT = {
 "lrn_request_table_walkin": (
  ["Hola, buenas tardes. Quisiera una mesa para dos personas, por favor.", "Hola, ¿tienen una mesa para dos, por favor?",
   "Una mesa para dos, por favor.", "Quisiera una mesa para tres personas, por favor.", "Buenas tardes, ¿tienen mesa para dos?",
   "Una mesa para cuatro personas, por favor.", "Hola, buenas tardes. ¿Tienen mesa para dos personas?", "Mesa para dos, por favor."],
  ["buenas tardes", "Quisiera", "mesa para dos", "personas", "por favor", "tienen"]),
 "lrn_state_reservation": (
  ["Hola, tengo una reservación para dos a nombre de García.", "Buenas tardes, tenemos una reservación para dos personas.",
   "Tengo una reservación a nombre de García.", "Hola, tenemos una reservación para tres a nombre de López.",
   "Tengo una reserva para dos.", "Hola, buenas tardes. Tengo una reservación para cuatro a nombre de Martínez.",
   "Reservación para dos a nombre de García.", "Tenemos una reservación para dos personas a nombre de López."],
  ["reservación", "reserva", "a nombre de", "García", "López", "Martínez", "tengo una reservación", "tenemos"]),
 "lrn_choose_seating_area": (
  ["Afuera en la terraza, por favor.", "Adentro está bien, gracias.", "En la terraza, por favor.", "Adentro, por favor.",
   "Afuera, por favor.", "Prefiero la terraza.", "Prefiero adentro.", "Cualquiera está bien, gracias."],
  ["afuera", "terraza", "adentro", "está bien", "Prefiero", "patio", "por favor"]),
 "lrn_order_drink": (
  ["Para tomar, quisiera un agua con gas, por favor.", "¿Me trae un vaso de agua por ahora, por favor?",
   "Quisiera una limonada, por favor.", "Un jugo de naranja, por favor.", "Para mí, una cerveza, por favor.",
   "Quisiera un vaso de agua, por favor.", "Un agua con gas, por favor.", "Para tomar, una limonada, por favor."],
  ["Para tomar", "quisiera", "agua con gas", "un vaso de agua", "limonada", "jugo de naranja", "cerveza", "por ahora"]),
 "lrn_ask_recommendation": (
  ["¿Qué me recomienda para comer?", "¿Cuál es el plato del día hoy?", "¿Cuál es el plato del día?", "Disculpe, ¿qué me recomienda?",
   "¿Qué recomienda usted para hoy?", "¿Qué me recomienda de la carta?", "¿Qué es lo que más piden aquí?"],
  ["¿Qué me recomienda?", "para comer", "plato del día", "recomienda", "hoy", "carta"]),
 "lrn_order_main_dish": (
  ["Quisiera el pollo a la plancha, por favor.", "Para mí, los tacos de pescado, por favor.", "Quisiera la pasta de la casa, por favor.",
   "Voy a pedir el filete de pescado.", "El pollo a la plancha, por favor.", "Quisiera los tacos de pescado.",
   "Para mí, el pollo a la plancha.", "Voy a pedir la pasta de la casa, por favor."],
  ["Quisiera", "Para mí", "voy a pedir", "pollo a la plancha", "tacos de pescado", "pasta de la casa", "filete de pescado", "por favor"]),
 "lrn_switch_alternative_dish": (
  ["Está bien, entonces la pasta de la casa, por favor.", "No hay problema, voy a pedir el filete de pescado, por favor.",
   "Entonces el filete de pescado, por favor.", "Está bien, voy a pedir la pasta de la casa.",
   "No hay problema, entonces la pasta de la casa.", "La pasta de la casa, por favor.",
   "Entonces voy a pedir el filete de pescado.", "Está bien, el filete de pescado, por favor."],
  ["Está bien", "No hay problema", "entonces", "voy a pedir", "pasta de la casa", "filete de pescado", "por favor"]),
 "lrn_choose_side": (
  ["Con ensalada, por favor.", "Prefiero papas fritas, por favor.", "Con arroz, por favor.", "Prefiero ensalada.",
   "Con papas fritas, por favor.", "Prefiero arroz, por favor.", "Ensalada, por favor.", "Papas fritas, por favor."],
  ["Con", "Prefiero", "ensalada", "arroz", "papas fritas", "por favor"]),
 "lrn_confirm_nothing_else": (
  ["Eso es todo por ahora, muchas gracias.", "Nada más, gracias.", "Eso es todo, gracias.", "Nada más por ahora, gracias.",
   "Por ahora es todo, muchas gracias.", "No, nada más, gracias.", "Así está bien, gracias.", "Eso es todo por ahora."],
  ["Eso es todo", "por ahora", "nada más", "muchas gracias", "gracias", "así está bien"]),
 "lrn_ask_for_bill": (
  ["Disculpe, ¿me trae la cuenta, por favor?", "Todo estuvo muy rico. La cuenta, por favor.", "La cuenta, por favor.",
   "¿Me trae la cuenta, por favor?", "Disculpe, la cuenta, por favor.", "Todo estuvo delicioso. ¿Me trae la cuenta, por favor?",
   "Disculpe, ¿puede traerme la cuenta?", "Muy rico todo. La cuenta, por favor."],
  ["Disculpe", "la cuenta", "me trae", "por favor", "estuvo muy rico", "delicioso"]),
 "lrn_pay_by_card": (
  ["Voy a pagar con tarjeta, por favor.", "Con tarjeta, por favor.", "Voy a pagar con tarjeta.", "Pago con tarjeta, por favor.",
   "Con tarjeta.", "Voy a pagar con tarjeta de crédito, por favor.", "Con tarjeta, gracias.", "Quiero pagar con tarjeta, por favor."],
  ["Voy a pagar", "con tarjeta", "tarjeta", "tarjeta de crédito", "por favor", "sin contacto"]),
 "lrn_pay_by_cash": (
  ["Voy a pagar en efectivo. Aquí tiene.", "En efectivo, por favor. Así está bien.", "Voy a pagar en efectivo.", "En efectivo, por favor.",
   "Pago en efectivo. Aquí tiene.", "En efectivo. Aquí tiene, así está bien.", "Voy a pagar en efectivo, por favor.", "En efectivo, gracias."],
  ["Voy a pagar", "en efectivo", "efectivo", "Aquí tiene", "Así está bien", "por favor"]),
 "lrn_polite_farewell": (
  ["Muchas gracias por todo. ¡Hasta luego!", "Muchas gracias, estuvo delicioso. ¡Buen día!", "Muchas gracias. ¡Hasta luego!",
   "Gracias por todo. ¡Buen día!", "Muchas gracias, estuvo delicioso. ¡Hasta luego!", "Gracias, estuvo todo muy rico. ¡Hasta luego!",
   "Muchas gracias. ¡Buen día!", "Gracias, hasta luego."],
  ["Muchas gracias", "por todo", "estuvo delicioso", "Hasta luego", "Buen día", "gracias"]),
 "lrn_ask_repeat_or_speak_slowly": (
  ["Disculpe, ¿puede repetir eso más despacio, por favor?", "Perdón, no entendí bien. ¿Puede hablar un poco más despacio?",
   "¿Puede hablar más despacio, por favor?", "¿Puede repetir eso, por favor?", "No entendí. ¿Puede hablar más despacio?",
   "Más despacio, por favor.", "Perdón, ¿puede repetirlo más despacio?", "Disculpe, no entendí. ¿Puede repetir eso?"],
  ["más despacio", "no entendí", "Perdón", "Disculpe", "repetir eso", "un poco más despacio"]),
 "lrn_ask_moment_to_decide": (
  ["Necesito un minuto más para ver el menú, por favor.", "Todavía no sé, ¿me da un momento más, por favor?",
   "¿Me da un minuto más, por favor?", "Necesito un momento más, por favor.", "Un minuto más, por favor.",
   "Todavía no sé qué pedir. Un momento, por favor.", "Necesito un minuto más para decidir, por favor."],
  ["un minuto más", "un momento más", "Necesito", "el menú", "todavía no sé", "¿me da"]),
 "lrn_ask_allergens_or_dietary": (
  ["Disculpe, ¿tienen opciones vegetarianas o sin gluten?", "Tengo alergia a las nueces, ¿qué platos puedo pedir?",
   "¿Tienen opciones vegetarianas?", "¿Tienen opciones sin gluten?", "Tengo alergia al gluten, ¿qué platos puedo pedir?",
   "¿Tienen opciones veganas?", "Disculpe, tengo alergia a los mariscos.", "¿Tienen opciones sin lácteos?",
   "Tengo alergia al maní, ¿qué platos puedo pedir?"],
  ["opciones vegetarianas", "sin gluten", "Tengo alergia", "nueces", "mariscos", "maní", "lácteos", "qué platos puedo pedir"]),
 "lrn_ask_item_price_or_details": (
  ["Disculpe, ¿cuánto cuesta el plato del día y qué lleva?", "Una pregunta, ¿este plato es picante?",
   "¿Cuánto cuesta el plato del día?", "¿Qué lleva el plato del día?", "Una pregunta, ¿cuánto cuesta el plato del día?",
   "¿Este plato es picante?", "Disculpe, ¿todavía tienen el plato del día?"],
  ["cuánto cuesta", "plato del día", "qué lleva", "Una pregunta", "picante", "Disculpe"]),
 "lrn_ask_restroom_or_table_extras": (
  ["Disculpe, ¿dónde está el baño, por favor?", "¿Me puede traer unas servilletas y la clave del wifi, por favor?",
   "¿Dónde está el baño?", "¿Me puede traer unas servilletas, por favor?", "¿Cuál es la clave del wifi, por favor?",
   "Disculpe, ¿me puede traer la clave del wifi?", "¿Me puede traer unas servilletas?", "¿Dónde está el baño, por favor?"],
  ["¿Dónde está el baño?", "baño", "servilletas", "la clave del wifi", "wifi", "¿Me puede traer"]),
 "lrn_ask_receipt_or_payment_accepted": (
  ["Disculpe, ¿aceptan tarjeta de crédito aquí?", "¿Podemos pagar por separado y pedir un recibo, por favor?",
   "¿Aceptan tarjeta?", "¿Podemos pagar por separado?", "¿Me puede dar un recibo, por favor?",
   "Disculpe, ¿aceptan pago sin contacto?", "¿Podemos pagar por separado, por favor?", "¿Puedo pedir un recibo, por favor?"],
  ["aceptan", "tarjeta de crédito", "sin contacto", "pagar por separado", "un recibo", "por favor"]),
}
beat_asr = {k: {"expected_es": v[0], "boost_phrases": v[1]} for k, v in BEAT.items()}

SCENE_BOOST = [
 "buenas tardes", "Hola", "Bienvenidos", "Quisiera", "mesa para dos", "mesa para tres", "mesa para cuatro", "personas",
 "reservación", "reserva", "a nombre de", "García", "López", "Martínez", "terraza", "patio", "adentro", "afuera",
 "el menú", "la carta", "para tomar", "agua con gas", "un vaso de agua", "limonada", "jugo de naranja", "cerveza",
 "¿Qué me recomienda?", "plato del día", "pollo a la plancha", "tacos de pescado", "pasta de la casa", "filete de pescado",
 "ensalada", "arroz", "papas fritas", "guarnición", "Para mí", "voy a pedir", "por favor", "gracias", "Disculpe",
 "la cuenta", "con tarjeta", "en efectivo", "Voy a pagar", "recibo", "propina", "más despacio", "no entendí",
 "un momento más", "sin gluten", "vegetarianas", "alergia", "nueces", "mariscos", "¿Dónde está el baño?", "servilletas",
 "wifi", "pagar por separado", "Eso es todo", "Hasta luego", "buen provecho",
]
scene_asr = {
    "boost_phrases": SCENE_BOOST,
    "homophone_pairs": [["reservación", "reserva"], ["García", "Garcia"], ["López", "Lopez"], ["Martínez", "Martinez"],
                        ["menú", "menu"], ["wifi", "wi-fi"], ["maní", "mani"], ["lácteos", "lacteos"],
                        ["alérgenos", "alergenos"], ["tenéis", "teneis"], ["tenés", "tenes"], ["bárbaro", "barbaro"]],
}

# ================================================================= assemble
TIERS = [
 {"tier": 1, "id": "core_chunks", "title": "Core Building Blocks", "description": "Greetings, asking for a table, seating preference, and ordering a drink.", "target_complexity": 1},
 {"tier": 2, "id": "overlapping_buildup", "title": "Ordering & Checking In", "description": "Combine chunks for reservations, main dishes, sides, asking for the bill, and paying.", "target_complexity": 2},
 {"tier": 3, "id": "slot_assembly", "title": "Full Sentences & Slot Swaps", "description": "Assemble complete restaurant sentences with rotating party sizes, drinks, dishes, and sides.", "target_complexity": 3},
 {"tier": 4, "id": "repairs_and_complications", "title": "Recommendations, Swaps & Repairs", "description": "Ask for recommendations, switch sold-out dishes, ask about allergens/restroom, and ask to speak slowly.", "target_complexity": 3},
]
out["curriculum"] = {"tiers": TIERS, "items": ITEMS}
out["beat_asr_steering"] = beat_asr
out["scene_asr_steering"] = scene_asr

os.makedirs(os.path.dirname(OUT), exist_ok=True)
with open(OUT, "w", encoding="utf-8") as f:
    json.dump(out, f, ensure_ascii=False, indent=2)
    f.write("\n")
print("wrote", OUT, len(ITEMS), "items")

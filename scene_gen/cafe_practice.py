#!/usr/bin/env python3
"""Café practice beyond single phrases: full lines, multi-question clips and scripted exchanges.

Built by `build_cafe_tap.py` (which owns the file I/O and the coverage index) into `curriculum`:

  * `lines`      full customer turns to say (several phrases in one answer), each placed in the first
                 lesson that teaches every phrase it uses. A line may carry a `cue`: the barista's
                 question it answers, so the same line can be practised as a reply.
  * clips        `hear_check` tap items whose customer line carries several details; the first
                 question is the item itself, the others are its `followups` (graded on their own,
                 like a pivot's `step2`).
  * `exchanges`  scripted 2–4 turn exchanges in the shape of `mini_roleplays`, with the order varied,
                 for everyday practice (the lesson capstones stay in `mini_roleplays`).

Everything is deterministic: tables below, rotated over the drinks / sizes / milks / pastries.
Rule enforced by `validate`: nothing here uses a phrase beyond the lesson it is placed in, neither
in what the learner says nor in what they hear.
"""
from __future__ import annotations

import re

from recut_chunks import dedupe, norm, slug

HEAR_VOICE = "Puck"
FREE_WORDS = {"si", "no"}


def V(es: str, en: str, noun: str, cid: str, acc: list[str]) -> dict:
    return {"es": es, "en": en, "noun": noun, "cid": cid, "acc": acc}


DRINKS = {
    "latte": V("un café con leche", "a coffee with milk", "coffee with milk", "F:un_cafe_con_leche",
               ["A coffee with milk", "Coffee with milk", "Café con leche", "A latte", "Latte", "Coffee and milk"]),
    "cap": V("un capuchino", "a cappuccino", "cappuccino", "F:un_capuchino",
             ["A cappuccino", "Cappuccino", "Capuchino", "A capuchino"]),
    "amer": V("un café americano", "an Americano", "Americano", "F:un_cafe_americano",
              ["An Americano", "Americano", "An American coffee", "Black coffee", "Café americano"]),
    "tea": V("un té caliente", "a hot tea", "hot tea", "F:un_te_caliente",
             ["A hot tea", "Hot tea", "Tea", "A tea"]),
}
SIZES = {
    "s": V("pequeño", "small", "small", "F:pequeno", ["Small", "A small", "Small size", "Pequeño"]),
    "m": V("mediano", "medium", "medium", "F:mediano", ["Medium", "A medium", "Medium size", "Mediano"]),
    "l": V("grande", "large", "large", "F:grande", ["Large", "Big", "A large", "Large size", "Grande"]),
}
MILKS = {
    "oat": V("leche de avena", "oat milk", "oat milk", "F:leche_de_avena", ["Oat milk", "Oat", "Oats", "Avena"]),
    "almond": V("leche de almendra", "almond milk", "almond milk", "F:leche_de_almendra",
                ["Almond milk", "Almond", "Almonds", "Almendra"]),
    "whole": V("leche entera", "whole milk", "whole milk", "F:leche_entera",
               ["Whole milk", "Whole", "Regular milk", "Full-fat milk"]),
    "lf": V("leche sin lactosa", "lactose-free milk", "lactose-free milk", "F:leche_sin_lactosa",
            ["Lactose-free milk", "Lactose free", "Lactose-free", "No lactose", "Without lactose"]),
}
PASTRIES = {
    "croissant": V("un croissant", "a croissant", "croissant", "F:un_croissant", ["A croissant", "Croissant"]),
    "empanada": V("una empanada de queso", "a cheese empanada", "cheese empanada", "F:una_empanada_de_queso",
                  ["A cheese empanada", "Cheese empanada", "An empanada", "Empanada"]),
    "cookie": V("una galleta de chocolate", "a chocolate cookie", "chocolate cookie", "F:una_galleta_de_chocolate",
                ["A chocolate cookie", "Chocolate cookie", "A cookie", "Cookie", "A chocolate biscuit"]),
}
DINING = {
    "togo": V("para llevar", "to go", "to go", "F:para_llevar", ["To go", "Takeaway", "Take away", "To take away"]),
    "here": V("para aquí", "for here", "for here", "F:para_aqui", ["For here", "Here", "To have here", "Eat in"]),
    "here2": V("para tomar aquí", "to have here", "to have here", "F:para_tomar_aqui",
               ["For here", "Here", "To have here", "Eat in"]),
}
PAY = {
    "card": V("con tarjeta", "by card", "card", "F:con_tarjeta", ["By card", "Card", "With a card", "With card"]),
    "cash": V("en efectivo", "in cash", "cash", "F:en_efectivo", ["In cash", "Cash", "With cash"]),
}
GREET = {
    "hola": ("Hola", "Hi", "F:hola"),
    "bd": ("Hola, buenos días", "Hello, good morning", "F:hola_buenos_dias"),
}
FRAMES = {
    "quisiera": ("Quisiera", "I'd like", "F:quisiera_drink"),
    "me_da": ("Me da", "Could I get", "F:me_da_drink"),
}
ASKS = {  # a side question the customer asks: es, en, what it is about, chunk, accepted
    "total": ("¿Cuánto es en total?", "How much is it in total?", "The total", "F:cuanto_es",
              ["The total", "The price", "How much it is", "How much", "The cost"]),
    "wifi": ("¿Tienen wifi?", "Do you have Wi-Fi?", "The Wi-Fi", "F:tienen_wifi",
             ["The Wi-Fi", "Wi-Fi", "Wifi", "If they have Wi-Fi", "Internet"]),
    "bano": ("¿Dónde está el baño?", "Where is the restroom?", "The restroom", "F:donde_esta_el_bano",
             ["The restroom", "The bathroom", "Where the restroom is", "Where the bathroom is", "The toilet"]),
    "recibo": ("¿Me puede dar el recibo?", "Can you give me the receipt?", "The receipt", "F:me_puede_dar_el_recibo",
               ["The receipt", "A receipt", "For the receipt", "Receipt"]),
    "card_ok": ("¿Aceptan tarjeta?", "Do you accept card?", "If they take card", "F:aceptan_tarjeta",
                ["If they take card", "Paying by card", "Card", "If they accept card", "Whether they take cards"]),
}

QUESTIONS = {
    "drink": "What drink did he order?",
    "size": "What size?",
    "milk": "Which milk?",
    "pastry": "What food did he ask for?",
    "else_no": "Does he want anything else?",
    "dining": "For here or to go?",
    "pay": "How is he paying?",
    "ask": "What did he ask about?",
    "morning": "What time of day is it?",
}


def node(kind: str, v: dict | None = None, *, answer: str = "", acc: list[str] | None = None, cid: str = "") -> dict:
    if v is not None:
        answer = answer or (v["en"][0].upper() + v["en"][1:])
        acc = acc or v["acc"]
        cid = cid or v["cid"]
    return {"kind": kind, "answer": answer, "accepted": dedupe([answer] + list(acc or [])), "chunk": cid}


def cap(s: str) -> str:
    for i, ch in enumerate(s):
        if ch.isalpha():
            return s[:i] + ch.upper() + s[i + 1:]
    return s


def line(es: str, en: str, *, instr: str = "", nodes=(), alts=(), cue: str = "") -> dict:
    return {"es": es, "en": en, "instr": instr or en, "nodes": list(nodes), "alts": list(alts), "cue": cue}


def order(frame: str | None, d: str, size: str | None = None, milk: str | None = None, *, greet: str | None = None,
          dining: str | None = None, please: bool = True, cue: str = "open") -> dict:
    """A drink order: [greeting.] [frame] drink [size] [con milk][, dining][, por favor]."""
    dr, sz, mk, dn = DRINKS[d], SIZES.get(size or ""), MILKS.get(milk or ""), DINING.get(dining or "")

    def es_with(fr: str | None, pl: bool) -> str:
        body = (FRAMES[fr][0] + " " if fr else "") + dr["es"]
        if sz:
            body += " " + sz["es"]
        if mk:
            body += " con " + mk["es"]
        if dn:
            body += ", " + dn["es"]
        if pl:
            body += ", por favor"
        return (GREET[greet][0] + ". " if greet else "") + cap(body) + "."

    thing = "a " + (sz["en"] + " " if sz else "") + dr["noun"] if sz else dr["en"]
    if mk:
        thing += " with " + mk["en"]
    if dn:
        thing += ", " + dn["en"]
    lead = FRAMES[frame][1] + " " if frame else ""
    en = (GREET[greet][1] + ". " if greet else "") + cap(lead + thing) + (", please" if please else "")
    en += "?" if frame == "me_da" else "."
    instr = ("Greet Marta and order " if greet else "Order ") + thing + (", please." if please else ".")
    nodes = [node("drink", dr)]
    if sz:
        nodes.append(node("size", sz))
    if mk:
        nodes.append(node("milk", mk))
    if dn:
        nodes.append(node("dining", dn))
    if greet == "bd":
        nodes.append(node("morning", answer="Morning", acc=["Morning", "The morning", "In the morning"], cid="F:hola_buenos_dias"))
    others = [f for f in ("quisiera", "me_da", None) if f != frame]
    alts = [es_with(others[0], please), es_with(frame, not please), es_with(others[1], please)]
    return line(es_with(frame, please), en, instr=instr, nodes=nodes, alts=alts, cue=cue)


# The barista's lines (all phrases a lesson's `comp_chunks` teach to follow).
NPC = {
    "open_formal": ("¡Hola, buenos días! ¿Qué le puedo servir hoy?", "Hello, good morning! What can I get for you today?"),
    "open_casual": ("¡Hola, buenas! ¿Qué te pongo?", "Hi there! What can I get you?"),
    "size": ("Claro que sí. ¿De qué tamaño lo quiere: pequeño, mediano o grande?",
             "Of course. What size would you like: small, medium, or large?"),
    "milk": ("¿Con qué tipo de leche lo prefiere?", "What kind of milk do you prefer it with?"),
    "else": ("Perfecto, anotado. ¿Le gustaría algo más para comer o tomar?",
             "Perfect, got it. Would you like anything else to eat or drink?"),
    "dining": ("¿Es para tomar aquí o para llevar?", "Is it to have here or to go?"),
    "pay": ("Perfecto, en total son seis dólares con cincuenta. ¿Pagas en efectivo o con tarjeta?",
            "Perfect, that's six fifty in total. Are you paying in cash or by card?"),
    "pay_short": ("¿Pagas en efectivo o con tarjeta?", "Are you paying in cash or by card?"),
    "total": ("En total son seis dólares con cincuenta. ¿Pagas en efectivo o con tarjeta?",
              "That's six fifty in total. Are you paying in cash or by card?"),
    "oos": ("Ay, disculpe, justo se nos acaba de terminar. Pero me queda pan de banano con chocolate o empanada de queso. ¿Le gustaría alguno?",
            "Oh, sorry, we just ran out of that. But I still have chocolate banana bread or a cheese empanada. Would you like one?"),
    "wifi_pay": ("Sí tenemos wifi gratis. ¿Pagas en efectivo o con tarjeta?",
                 "Yes, we do have free Wi-Fi. Are you paying in cash or by card?"),
    "slow_pay": ("¡Claro, disculpe! Le hablo más despacio. ¿Pagas en efectivo o con tarjeta?",
                 "Of course, excuse me! I'll speak more slowly. Are you paying in cash or by card?"),
    "gusto": ("Con mucho gusto.", "With pleasure."),
    "bano": ("El baño queda al fondo a la derecha.", "The restroom is in the back on the right."),
    "bye": ("¡Hasta luego!", "See you later!"),
    "thanks_bye": ("¡Muchas gracias, hasta luego!", "Thank you very much, see you later!"),
    "claro_thanks": ("Claro que sí. ¡Gracias!", "Of course. Thank you!"),
    "anotado_thanks": ("Perfecto, anotado. ¡Gracias!", "Perfect, got it. Thank you!"),
}
# The question each kind of answer replies to (for practising a line as a reply).
CUES = {"open": ["open_formal", "open_casual"], "size": ["size"], "milk": ["milk"], "else": ["else"],
        "dining": ["dining"], "pay": ["pay_short", "pay"]}


def rot(seq, i: int, step: int = 1):
    seq = list(seq)
    return seq[(i * step) % len(seq)]


def all_lines() -> list[dict]:
    out: list[dict] = []
    d4, d3 = list(DRINKS), ["cap", "amer", "tea"]
    s3, m4, p3 = list(SIZES), list(MILKS), list(PASTRIES)

    # --- ordering a drink
    for i, d in enumerate(d4):
        out.append(order("quisiera", d, please=False))
        out.append(order("me_da", d, please=False))
        out.append(order(None, d))
        out.append(order(rot(["quisiera", "me_da"], i), d))
        out.append(order(rot(["me_da", "quisiera"], i), d))
        out.append(order(rot(["quisiera", "me_da"], i), d, greet=rot(["hola", "bd"], i)))
        out.append(order(rot(["me_da", "quisiera"], i), d, greet=rot(["bd", "hola"], i)))
        out.append(order(None, d, greet="hola"))
    out += [
        line("Gracias, hasta luego.", "Thanks, see you later.", instr="Thank Marta and say goodbye."),
        line("Hola, buenos días. Gracias.", "Hello, good morning. Thank you."),
        line("Un café con leche, por favor. Gracias.", "A coffee with milk, please. Thank you.",
             nodes=[node("drink", DRINKS["latte"])], cue="open"),
        line("Un té caliente, por favor. Gracias.", "A hot tea, please. Thank you.",
             nodes=[node("drink", DRINKS["tea"])], cue="open"),
        line("Hasta luego, gracias.", "See you later, thanks."),
    ]

    # --- size and milk
    for i, s in enumerate(s3):
        sz = SIZES[s]
        out.append(line(f"{cap(sz['es'])}, por favor.", f"{cap(sz['en'])}, please.", instr=f"Ask for a {sz['en']}.",
                        nodes=[node("size", sz)], alts=[f"{cap(sz['es'])}.", f"En tamaño {sz['es']}, por favor."], cue="size"))
        out.append(line(f"En tamaño {sz['es']}, por favor.", f"In a {sz['en']} size, please.", instr=f"Ask for a {sz['en']} size.",
                        nodes=[node("size", sz)], alts=[f"{cap(sz['es'])}, por favor.", f"En tamaño {sz['es']}."], cue="size"))
        for j in range(2):
            out.append(order(rot([None, "quisiera", "me_da"], i + j), rot(d4, i + 2 * j), s))
    for i, m in enumerate(m4):
        mk = MILKS[m]
        out.append(line(f"Con {mk['es']}, por favor.", f"With {mk['en']}, please.", instr=f"Ask for {mk['en']}, please.",
                        nodes=[node("milk", mk)], alts=[f"Con {mk['es']}.", f"{cap(mk['es'])}, por favor."], cue="milk"))
        out.append(order(rot([None, "quisiera"], i), rot(d3, i), None, m))
        out.append(order(rot(["quisiera", "me_da"], i), rot(d3, i + 1), rot(s3, i), m))
        out.append(order(rot(["me_da", None, "quisiera"], i), rot(d3, i + 2), rot(s3, i + 1), m))
    for m in ("oat", "almond"):
        mk = MILKS[m]
        out.append(line(f"Disculpe, ¿tienen {mk['es']}?", f"Excuse me, do you have {mk['en']}?",
                        instr=f"Politely ask whether they have {mk['en']}.", alts=[f"¿Tienen {mk['es']}?"]))
        out.append(line(f"¿Tienen {mk['es']}?", f"Do you have {mk['en']}?", alts=[f"Disculpe, ¿tienen {mk['es']}?"]))

    # --- adding food, or nothing else
    for i, p in enumerate(p3):
        pa = PASTRIES[p]
        out.append(line(f"Sí, también quisiera {pa['es']}, por favor.", f"Yes, I'd also like {pa['en']}, please.",
                        instr=f"Say yes: you'd also like {pa['en']}, please.", nodes=[node("pastry", pa)],
                        alts=[f"Sí, también quisiera {pa['es']}.", f"También quisiera {pa['es']}, por favor."], cue="else"))
        out.append(line(f"{cap(pa['es'])}, por favor.", f"{cap(pa['en'])}, please.", nodes=[node("pastry", pa)],
                        alts=[f"{cap(pa['es'])}."]))
        out.append(line(f"Sí, también quisiera {pa['es']}. Muchas gracias.", f"Yes, I'd also like {pa['en']}. Thank you very much.",
                        nodes=[node("pastry", pa)], cue="else"))
    no_else = node("else_no", answer="No, nothing else",
                   acc=["No", "Nothing else", "Nothing", "That's all", "No thanks", "No, that's it"], cid="F:no_nada_mas")
    fine = node("else_no", answer="No, nothing else",
                acc=["No", "Nothing else", "Nothing", "That's all", "No thanks", "No, that's it", "It's fine like that"], cid="F:asi_esta_bien")
    out += [
        line("No, nada más, muchas gracias.", "No, nothing else, thank you very much.", instr="Say no, nothing else, and thank her warmly.",
             nodes=[no_else], alts=["No, nada más, gracias.", "No, nada más."], cue="else"),
        line("No, nada más, gracias.", "No, nothing else, thanks.", instr="Say no, nothing else, thanks.",
             nodes=[no_else], alts=["No, nada más.", "No, nada más, muchas gracias."], cue="else"),
        line("No, gracias. Así está bien.", "No, thanks. That's fine like that.", instr="Decline: it's fine as it is.",
             nodes=[fine], alts=["Así está bien, gracias.", "No, así está bien."], cue="else"),
        line("Así está bien, muchas gracias.", "That's fine like that, thank you very much.", nodes=[fine],
             alts=["Así está bien, gracias.", "Así está bien."], cue="else"),
        line("Muchas gracias, hasta luego.", "Thank you very much, see you later.", instr="Thank Marta warmly and say goodbye.",
             alts=["Gracias, hasta luego."]),
        line("Así está bien, gracias.", "That's fine like that, thanks.", nodes=[fine], alts=["Así está bien."], cue="else"),
    ]

    # --- for here or to go, and paying
    for k, dn in DINING.items():
        out.append(line(f"{cap(dn['es'])}, por favor.", f"{cap(dn['en'])}, please.", instr=f"Say it's {dn['en']}, please.",
                        nodes=[node("dining", dn)], alts=[f"{cap(dn['es'])}."], cue="dining"))
        out.append(line(f"{cap(dn['es'])}, por favor. ¿Cuánto es en total?", f"{cap(dn['en'])}, please. How much is it in total?",
                        instr=f"Say it's {dn['en']}, then ask the total.",
                        nodes=[node("dining", dn), node("ask", answer=ASKS["total"][2], acc=ASKS["total"][4], cid=ASKS["total"][3])],
                        alts=[f"{cap(dn['es'])}. ¿Cuánto es?"], cue="dining"))
    for i in range(6):
        out.append(order(rot([None, "quisiera", "me_da"], i), rot(d4, i), rot(s3, i), dining=rot(["togo", "here", "here2"], i)))
    for k, pm in PAY.items():
        out += [
            line(f"{cap(pm['es'])}, por favor.", f"{cap(pm['en'])}, please.", instr=f"Say you'll pay {pm['en']}, please.",
                 nodes=[node("pay", pm)], alts=[f"{cap(pm['es'])}.", f"Voy a pagar {pm['es']}."], cue="pay"),
            line(f"Voy a pagar {pm['es']}.", f"I'm going to pay {pm['en']}.", nodes=[node("pay", pm)],
                 alts=[f"{cap(pm['es'])}.", f"{cap(pm['es'])}, por favor."], cue="pay"),
            line(f"¿Puedo pagar {pm['es']}?", f"Can I pay {pm['en']}?", nodes=[node("pay", pm)]),
            line(f"Voy a pagar {pm['es']}, aquí tiene.", f"I'm going to pay {pm['en']}, here you go.",
                 instr=f"Say you'll pay {pm['en']} and hand it over: here you go.", nodes=[node("pay", pm)],
                 alts=[f"{cap(pm['es'])}, aquí tiene."], cue="pay"),
            line(f"{cap(pm['es'])}, aquí tiene.", f"{cap(pm['en'])}, here you go.", nodes=[node("pay", pm)], cue="pay"),
        ]
    out += [
        line("¿Cuánto es en total?", "How much is it in total?", alts=["¿Cuánto es?"]),
        line("Disculpe, ¿cuánto es?", "Excuse me, how much is it?", alts=["Disculpe, ¿cuánto es en total?"]),
        line("No, nada más, gracias. ¿Cuánto es en total?", "No, nothing else, thanks. How much is it in total?",
             instr="Say nothing else, then ask the total.",
             nodes=[no_else, node("ask", answer=ASKS["total"][2], acc=ASKS["total"][4], cid=ASKS["total"][3])], cue="else"),
        line("Aquí tiene. Muchas gracias.", "Here you go. Thank you very much."),
        line("Disculpe, ¿puedo pagar con tarjeta?", "Excuse me, can I pay by card?", nodes=[node("pay", PAY["card"])],
             alts=["¿Puedo pagar con tarjeta?"]),
    ]

    # --- surprises and side questions
    def ask(k: str) -> dict:
        a = ASKS[k]
        return node("ask", answer=a[2], acc=a[4], cid=a[3])

    out += [
        line("Está bien, entonces me llevo ese.", "That's okay, I'll take that one then.", instr="Accept what she offers instead."),
        line("No hay problema. Está bien.", "No problem. That's okay."),
        line("Está bien, gracias.", "That's okay, thanks."),
        line("Está bien. Con tarjeta, por favor.", "That's okay. By card, please.", nodes=[node("pay", PAY["card"])]),
        line("No hay problema, entonces me llevo ese.", "No problem, I'll take that one then.", instr="Say it's no problem and take the one she offers."),
        line("Entonces me llevo ese, gracias.", "I'll take that one then, thanks."),
        line("¿Puede hablar más despacio, por favor?", "Can you speak more slowly, please?", alts=["¿Puede hablar más despacio?"]),
        line("Disculpe, ¿puede hablar más despacio?", "Excuse me, can you speak more slowly?", alts=["¿Puede hablar más despacio?"]),
        line("Para aquí, por favor. ¿Aceptan tarjeta?", "For here, please. Do you accept card?",
             instr="Say it's for here, then ask if they take card.", nodes=[node("dining", DINING["here"]), ask("card_ok")], cue="dining"),
        line("Muchas gracias. ¿Tienen wifi?", "Thank you very much. Do you have Wi-Fi?", nodes=[ask("wifi")]),
        line("Disculpe, ¿me dice dónde está el baño?", "Excuse me, can you tell me where the restroom is?", nodes=[ask("bano")],
             alts=["¿Me dice dónde está el baño?", "Disculpe, ¿dónde está el baño?"]),
        line("¿Me dice dónde está el baño?", "Can you tell me where the restroom is?", nodes=[ask("bano")],
             alts=["¿Dónde está el baño?"]),
        line("Disculpe, ¿puede hablar más despacio, por favor?", "Excuse me, can you speak more slowly, please?",
             instr="You didn't catch that: politely ask her to speak more slowly.",
             alts=["¿Puede hablar más despacio, por favor?", "Disculpe, ¿puede hablar más despacio?"]),
        line("Disculpe, ¿aceptan tarjeta?", "Excuse me, do you accept card?", nodes=[ask("card_ok")], alts=["¿Aceptan tarjeta?"]),
        line("Disculpe, ¿tienen wifi?", "Excuse me, do you have Wi-Fi?", nodes=[ask("wifi")], alts=["¿Tienen wifi?"]),
        line("Disculpe, ¿dónde está el baño?", "Excuse me, where is the restroom?", nodes=[ask("bano")], alts=["¿Dónde está el baño?"]),
        line("¿Me dice dónde está el baño, por favor?", "Can you tell me where the restroom is, please?", nodes=[ask("bano")],
             alts=["¿Me dice dónde está el baño?", "¿Dónde está el baño, por favor?"]),
        line("¿Me puede dar el recibo, por favor?", "Can you give me the receipt, please?", nodes=[ask("recibo")],
             alts=["¿Me puede dar el recibo?"]),
        line("Con tarjeta, por favor. ¿Me puede dar el recibo?", "By card, please. Can you give me the receipt?",
             instr="Say you'll pay by card, then ask for the receipt.", nodes=[node("pay", PAY["card"]), ask("recibo")], cue="pay"),
        line("En efectivo, por favor. ¿Me puede dar el recibo?", "In cash, please. Can you give me the receipt?",
             instr="Say you'll pay in cash, then ask for the receipt.", nodes=[node("pay", PAY["cash"]), ask("recibo")], cue="pay"),
        line("Para aquí, por favor. ¿Tienen wifi?", "For here, please. Do you have Wi-Fi?",
             instr="Say it's for here, then ask about Wi-Fi.", nodes=[node("dining", DINING["here"]), ask("wifi")], cue="dining"),
        line("Para llevar, por favor. ¿Aceptan tarjeta?", "To go, please. Do you accept card?",
             instr="Say it's to go, then ask if they take card.", nodes=[node("dining", DINING["togo"]), ask("card_ok")], cue="dining"),
        line("No, nada más, gracias. ¿Dónde está el baño?", "No, nothing else, thanks. Where is the restroom?",
             instr="Say nothing else, then ask where the restroom is.", nodes=[no_else, ask("bano")], cue="else"),
        line("Muchas gracias. ¿Dónde está el baño?", "Thank you very much. Where is the restroom?", nodes=[ask("bano")]),
    ]
    for i, p in enumerate(p3):
        pa = PASTRIES[p]
        out.append(line(f"No hay problema. {cap(pa['es'])}, por favor.", f"No problem. {cap(pa['en'])}, please.",
                        instr=f"Say it's no problem and take {pa['en']} instead.", nodes=[node("pastry", pa)],
                        alts=[f"No hay problema. {cap(pa['es'])}."]))
    for i, m in enumerate(m4):
        mk = MILKS[m]
        out.append(line(f"No hay problema. Con {mk['es']}, por favor.", f"No problem. With {mk['en']}, please.",
                        instr=f"Say it's no problem and ask for {mk['en']} instead.", nodes=[node("milk", mk)],
                        alts=[f"No hay problema. Con {mk['es']}."]))
    return out


def all_clips() -> list[dict]:
    """Customer lines with several details, each asked about."""
    out: list[dict] = []
    d4, d3, s3, m4, p3 = list(DRINKS), ["cap", "amer", "tea"], list(SIZES), list(MILKS), list(PASTRIES)
    for i, d in enumerate(d4):
        out.append(order(rot(["quisiera", "me_da"], i), d, greet="bd"))
    for i in range(6):
        out.append(order(rot(["quisiera", "me_da", None], i), rot(d3, i), rot(s3, i), rot(m4, i)))
    for i in range(3):
        out.append(order(rot([None, "me_da", "quisiera"], i), rot(d4, i + 1), rot(s3, i + 1)))
    no_else = node("else_no", answer="No, nothing else",
                   acc=["No", "Nothing else", "Nothing", "That's all", "No thanks", "No, that's it"], cid="F:no_nada_mas")
    for i, p in enumerate(p3):
        pa = PASTRIES[p]
        o = order(rot(["quisiera", "me_da", None], i), rot(d4, i), rot(s3, i + 2))
        out.append(line(o["es"] + " No, nada más, gracias.", "", nodes=o["nodes"] + [no_else]))
        out.append(line(f"Sí, también quisiera {pa['es']}, por favor. {cap(rot(['para llevar', 'para aquí', 'para tomar aquí'], i))}.", "",
                        nodes=[node("pastry", pa), node("dining", rot([DINING['togo'], DINING['here'], DINING['here2']], i))]))
    for i in range(6):
        o = order(rot([None, "quisiera", "me_da"], i), rot(d4, i), rot(s3, i), dining=rot(["togo", "here", "here2"], i), please=False)
        pm = rot([PAY["card"], PAY["cash"]], i)
        out.append(line(o["es"] + f" Voy a pagar {pm['es']}.", "", nodes=o["nodes"] + [node("pay", pm)]))
    for ln in all_lines():
        if sum(1 for n in ln["nodes"] if n["kind"] == "ask") and len(ln["nodes"]) >= 2:
            out.append(ln)
    o = order(None, "tea", "s", dining="togo", please=False)
    out.append(line(o["es"] + " ¿Aceptan tarjeta?", "", nodes=o["nodes"] + [node("ask", answer=ASKS["card_ok"][2], acc=ASKS["card_ok"][4], cid=ASKS["card_ok"][3])]))
    return out


def all_exchanges() -> list[dict]:
    """Scripted exchanges: (lesson, key, title, brief, goals, [(npc key or (es, en), line)], closing key)."""
    out: list[dict] = []
    d4, d3, s3, m4, p3 = list(DRINKS), ["cap", "amer", "tea"], list(SIZES), list(MILKS), list(PASTRIES)
    bye = line("Gracias, hasta luego.", "Thanks, see you later.", instr="Thank Marta and say goodbye.",
               alts=["Muchas gracias, hasta luego.", "Gracias."])

    def got(d: str) -> tuple[str, str]:
        return (f"Perfecto, {DRINKS[d]['es']}. ¡Gracias!", f"Perfect, {DRINKS[d]['en']}. Thank you!")

    def add(lesson: int, key: str, title: str, brief: str, goals: list[str], turns: list, closing: str) -> None:
        out.append({"lesson": lesson, "key": key, "title": title, "brief": brief, "goals": goals, "turns": turns, "closing": closing})

    for i, d in enumerate(d4):
        dr = DRINKS[d]
        add(1, f"formal_{d}", "Order at the counter", f"Marta greets you. Greet her, order {dr['en']} and say goodbye.",
            [f"Order {dr['en']}", "Say goodbye"],
            [("open_formal", order(rot(["quisiera", "me_da"], i), d, greet="bd")), (got(d), bye)], "bye")
        add(1, f"casual_{d}", "A quick order", f"Marta asks what you'd like. Order {dr['en']} and say goodbye.",
            [f"Order {dr['en']}", "Say goodbye"],
            [("open_casual", order(rot(["me_da", "quisiera"], i), d, greet="hola")), (got(d), bye)], "bye")

    for i in range(4):
        d, s, m = rot(d3, i), rot(s3, i), rot(m4, i)
        dr, sz, mk = DRINKS[d], SIZES[s], MILKS[m]
        size_ans = line(f"{cap(sz['es'])}, por favor.", "", instr=f"Ask for a {sz['en']}.", nodes=[node("size", sz)],
                        alts=[f"{cap(sz['es'])}.", f"En tamaño {sz['es']}, por favor."])
        if i % 2:
            size_ans = line(f"En tamaño {sz['es']}, por favor.", "", instr=f"Ask for a {sz['en']} size.", nodes=[node("size", sz)],
                            alts=[f"{cap(sz['es'])}, por favor.", f"En tamaño {sz['es']}."])
        milk_ans = line(f"Con {mk['es']}, por favor.", "", instr=f"Ask for {mk['en']}, please.", nodes=[node("milk", mk)],
                        alts=[f"Con {mk['es']}.", f"{cap(mk['es'])}, por favor."])
        add(2, f"steps_{i}", "Make it your way", f"Order {dr['en']}, then answer Marta about the size and the milk.",
            [f"Order {dr['en']}", f"Choose {sz['en']}", f"Ask for {mk['en']}"],
            [(rot(["open_formal", "open_casual"], i), order(rot(["quisiera", "me_da"], i), d)), ("size", size_ans), ("milk", milk_ans)],
            "claro_thanks")
        d2, s2, m2 = rot(d3, i + 1), rot(s3, i + 1), rot(m4, i + 2)
        mk2 = MILKS[m2]
        add(2, f"sized_{i}", "Size first", f"Order a {SIZES[s2]['en']} {DRINKS[d2]['noun']}, then choose the milk.",
            [f"Order a {SIZES[s2]['en']} {DRINKS[d2]['noun']}", f"Ask for {mk2['en']}"],
            [(rot(["open_casual", "open_formal"], i), order(rot(["me_da", "quisiera", None], i), d2, s2)),
             ("milk", line(f"Con {mk2['es']}, por favor.", "", instr=f"Ask for {mk2['en']}, please.", nodes=[node("milk", mk2)],
                           alts=[f"Con {mk2['es']}.", f"{cap(mk2['es'])}, por favor."]))],
            "claro_thanks")

    nothing = line("No, nada más, muchas gracias.", "", instr="Say no, nothing else, and thank her warmly.",
                   alts=["No, nada más, gracias.", "No, nada más."])
    fine = line("No, gracias. Así está bien.", "", instr="Decline: it's fine as it is.", alts=["Así está bien, gracias.", "No, así está bien."])
    for i in range(4):
        d, s, p = rot(d4, i), rot(s3, i + 1), rot(p3, i)
        pa = PASTRIES[p]
        add(3, f"pastry_{i}", "Something to eat?", f"Order your drink, add {pa['en']}, then say that's all.",
            ["Order your drink", f"Add {pa['en']}", "Say nothing else"],
            [(rot(["open_formal", "open_casual"], i), order(rot(["quisiera", "me_da"], i), d, s)),
             ("else", line(f"Sí, también quisiera {pa['es']}, por favor.", "", instr=f"Say yes: you'd also like {pa['en']}, please.",
                           nodes=[node("pastry", pa)], alts=[f"Sí, también quisiera {pa['es']}.", f"También quisiera {pa['es']}, por favor."])),
             ("else", nothing)], "anotado_thanks")
        add(3, f"decline_{i}", "Just the drink", "Order your drink and turn down anything else.",
            ["Order your drink", "Say nothing else"],
            [(rot(["open_casual", "open_formal"], i), order(rot(["me_da", "quisiera"], i), rot(d4, i + 2), rot(s3, i))),
             ("else", rot([fine, nothing], i))], "anotado_thanks")

    def pay_line(i: int) -> dict:
        pm = rot([PAY["card"], PAY["cash"]], i)
        return rot([
            line(f"{cap(pm['es'])}, por favor.", "", instr=f"Say you'll pay {pm['en']}, please.", alts=[f"{cap(pm['es'])}.", f"Voy a pagar {pm['es']}."]),
            line(f"Voy a pagar {pm['es']}, aquí tiene.", "", instr=f"Say you'll pay {pm['en']} and hand it over: here you go.",
                 alts=[f"{cap(pm['es'])}, aquí tiene.", f"Voy a pagar {pm['es']}."]),
        ], i // 2)

    for i in range(4):
        d, s = rot(d4, i + 1), rot(s3, i)
        dn = rot([DINING["togo"], DINING["here"], DINING["here2"]], i)
        add(4, f"pay_{i}", "Order and pay", f"Order your drink, say whether it's {DINING['here']['en']} or {DINING['togo']['en']}, and pay.",
            ["Order your drink", f"Say it's {dn['en']}", "Pay"],
            [(rot(["open_formal", "open_casual"], i), order(rot(["quisiera", "me_da"], i), d, s)),
             ("dining", line(f"{cap(dn['es'])}, por favor.", "", instr=f"Say it's {dn['en']}, please.", alts=[f"{cap(dn['es'])}."])),
             ("pay", pay_line(i))], "thanks_bye")
        dn2 = rot([DINING["here"], DINING["togo"]], i)
        add(4, f"total_{i}", "How much is it?", "Order, turn down food, ask the total and pay.",
            ["Order your drink", "Nothing else: ask the total", "Pay"],
            [(rot(["open_casual", "open_formal"], i), order(rot(["me_da", "quisiera", None], i), rot(d4, i), dining=("togo" if dn2 is DINING["togo"] else "here"))),
             ("else", line("No, nada más, gracias. ¿Cuánto es en total?", "", instr="Say nothing else, then ask the total.",
                           alts=["No, nada más. ¿Cuánto es?", "No, nada más, gracias. ¿Cuánto es?"])),
             ("total", pay_line(i + 1))], "thanks_bye")

    for i in range(3):
        d, s, m = rot(d3, i), rot(s3, i + 1), rot(m4, i + 1)
        add(5, f"full_{i}", "The whole visit", "Order with size and milk, turn down food, say where you'll have it, ask about Wi-Fi, pay and get the receipt.",
            ["Order with size and milk", "Nothing else", "For here: ask about Wi-Fi", "Pay by card: ask for the receipt"],
            [(rot(["open_formal", "open_casual"], i), order(rot(["quisiera", "me_da"], i), d, s, m)),
             ("else", line("No, nada más, gracias.", "", instr="Say no, nothing else, thanks.", alts=["No, nada más.", "No, nada más, muchas gracias."])),
             ("dining", line("Para aquí, por favor. ¿Tienen wifi?", "", instr="Say it's for here, then ask about Wi-Fi.",
                             alts=["Para aquí. ¿Tienen wifi?", "Para tomar aquí, por favor. ¿Tienen wifi?"])),
             ("wifi_pay", line("Con tarjeta, por favor. ¿Me puede dar el recibo?", "", instr="Say you'll pay by card, then ask for the receipt.",
                               alts=["Con tarjeta. ¿Me puede dar el recibo?", "Con tarjeta, por favor. ¿Me puede dar el recibo, por favor?"]))],
            "gusto")
        p = rot(["empanada", "empanada", "empanada"], i)
        add(5, f"oos_{i}", "They've run out", "Order, ask for a croissant, and when they have run out take the empanada instead.",
            ["Order your drink", "Ask for a croissant", "Take the empanada instead", "Pay"],
            [(rot(["open_casual", "open_formal"], i), order(rot(["me_da", "quisiera"], i), rot(d4, i + 1), rot(s3, i))),
             ("else", line("Sí, también quisiera un croissant, por favor.", "", instr="Say yes: you'd also like a croissant, please.",
                           alts=["Sí, también quisiera un croissant.", "También quisiera un croissant, por favor."])),
             ("oos", line(f"No hay problema. {cap(PASTRIES[p]['es'])}, por favor.", "", instr="Say it's no problem and take the cheese empanada.",
                          alts=[f"No hay problema. {cap(PASTRIES[p]['es'])}.", f"Está bien. {cap(PASTRIES[p]['es'])}, por favor."])),
             ("pay_short", pay_line(i))], "thanks_bye")
        add(5, f"slow_{i}", "Too fast", "You don't catch the total: ask Marta to slow down, pay, then ask for the restroom.",
            ["Ask her to speak more slowly", "Pay", "Ask where the restroom is"],
            [("pay", line("Disculpe, ¿puede hablar más despacio, por favor?", "", instr="You didn't catch that: politely ask her to speak more slowly.",
                          alts=["¿Puede hablar más despacio, por favor?", "Disculpe, ¿puede hablar más despacio?"])),
             ("slow_pay", pay_line(i + 1)),
             ("gusto", line(rot(["Muchas gracias. ¿Dónde está el baño?", "Disculpe, ¿dónde está el baño?", "¿Me dice dónde está el baño, por favor?"], i), "",
                            instr="Ask where the restroom is.", alts=["¿Dónde está el baño?", "Disculpe, ¿dónde está el baño?", "Muchas gracias. ¿Dónde está el baño?"]))],
            "bano")
    return out


# ====================================================================== building

def lesson_for(ctx, said: list[str], heard: list[str], lessons: list[str]) -> str | None:
    """The first lesson by which every phrase is taught (said) or met (heard)."""
    for lid in lessons:
        if all(c in ctx.taught[lid] or ctx.free(c) for c in said) and all(c in ctx.heard[lid] or ctx.free(c) for c in heard):
            return lid
    return None


def variants(target: str, alts: list[str]) -> list[str]:
    seen, out = set(), []
    for s in [target] + list(alts):
        if s and norm(s) not in seen:
            seen.add(norm(s))
            out.append(s)
    return out[:6]


def build(ctx, cur: dict, lessons: list[str]) -> dict:
    """Adds `lines`, `exchanges` and the clip tap items to `cur`. Returns what could not be placed."""
    skipped: dict[str, list[str]] = {"lines": [], "clips": [], "exchanges": []}

    def npc(key) -> tuple[str, str, list[str]]:
        es, en = NPC[key] if isinstance(key, str) else key
        return es, en, ctx.heard_ids(es, [])

    def cue_for(ln: dict, lid: str, i: int) -> dict | None:
        for k in ([rot(CUES[ln["cue"]], i)] + CUES[ln["cue"]]) if ln["cue"] else []:
            es, en, cids = npc(k)
            if all(c in ctx.heard[lid] or ctx.free(c) for c in cids):
                return {"text_es": es, "english_gloss": en, "chunk_ids": cids}
        return None

    def prod(ln: dict, iid: str, lid: str, group: str) -> dict:
        cids = ctx.said_ids(ln["es"], [])
        acc = variants(ln["es"], [a for a in ln["alts"] if not set(ctx.said_ids(a, [])) - ctx.taught[lid] - {c for c in ctx.chunks if ctx.free(c)}])
        return {
            "id": iid, "tier": 0, "complexity": min(3, max(1, len(cids) - 1)), "kind": "prod", "lesson_id": lid, "group": group,
            "prompt_en": ln["en"] or ln["instr"], "target_es": ln["es"], "accepted_es": acc, "chunk_ids": cids,
            "meaning_codes": ctx.codes_of(cids), "prerequisites": [], "slot_variants": [],
            "asr_steering": {"expected": list(acc), "boost_phrases": ctx.boost(cids), "confusables": []},
        }

    # lines
    lines, seen = [], set()
    for i, ln in enumerate(all_lines()):
        if norm(ln["es"]) in seen:
            continue
        seen.add(norm(ln["es"]))
        cids = ctx.said_ids(ln["es"], [])
        lid = lesson_for(ctx, cids, [], lessons)
        if lid is None or len(cids) < 2:
            skipped["lines"].append(ln["es"])
            continue
        it = prod(ln, f"cafe:ln:{lid.rsplit(':', 1)[1]}:{slug(ln['es'])}", lid, "Lines")
        cue = cue_for(ln, lid, i)
        if cue:
            it["cue"] = cue
        lines.append(it)
    cur["lines"] = lines

    # clips: appended to the tap slate as hear checks with follow-up questions
    clips, seen = [], set()
    for ln in all_clips():
        if norm(ln["es"]) in seen:
            continue
        seen.add(norm(ln["es"]))
        carrier = ctx.heard_ids(ln["es"], [])
        nodes = [n for n in ln["nodes"] if n["chunk"] in carrier]
        lid = lesson_for(ctx, [], carrier, lessons)
        if lid is None or len(nodes) < 2:
            skipped["clips"].append(ln["es"])
            continue
        base = f"cafe:tap:clip:{lid.rsplit(':', 1)[1]}:{slug(ln['es'])}"

        def question(n: dict, qid: str) -> dict:
            q = QUESTIONS[n["kind"]]
            if n["kind"] == "pastry" and not any(x["kind"] == "drink" for x in nodes):
                q = "What food did he ask for?"
            return {
                "id": qid, "tap_type": "hear_check", "kind": "comp_q", "lesson_id": lid, "tier": 0,
                "complexity": min(3, len(nodes)), "group": f"Clip · Lesson {lid.rsplit('l', 1)[1]}",
                "text_es": ln["es"], "dialogue_es": ln["es"], "english_gloss": n["answer"], "question_en": q,
                "accepted_en": list(n["accepted"]), "voice": HEAR_VOICE, "chunk_ids": [n["chunk"]],
                "meaning_codes": ctx.codes_of([n["chunk"]]), "carrier_chunks": carrier, "prerequisites": [],
                "asr_steering": {"expected": list(n["accepted"]), "boost_phrases": [], "confusables": []},
            }

        it = question(nodes[0], base)
        it["followups"] = [question(n, f"{base}:q{j + 2}") for j, n in enumerate(nodes[1:])]
        clips.append(it)
    cur["tap_items"] = [t for t in cur.get("tap_items") or [] if ":tap:clip:" not in t["id"]] + clips

    # exchanges
    exchanges = []
    for x in all_exchanges():
        lid = lessons[x["lesson"] - 1]
        xid = f"cafe:xch:{lid.rsplit(':', 1)[1]}:{x['key']}"
        turns, ok = [], True
        for j, (who, ln) in enumerate(x["turns"]):
            es, en, heard = npc(who)
            said = ctx.said_ids(ln["es"], [])
            if lesson_for(ctx, said, heard, [lid]) is None:
                ok = False
            t = prod(ln, f"{xid}:t{j + 1}", lid, "Exchange: " + x["title"])
            turns.append({
                "id": t["id"], "turn_id": f"t{j + 1}", "npc_es": es, "npc_en": en, "npc_chunks": heard,
                "prompt_en": ln["instr"], "target_es": t["target_es"], "accepted_es": t["accepted_es"],
                "chunk_ids": t["chunk_ids"], "meaning_codes": t["meaning_codes"], "hint_en": f"'{t['target_es']}'",
            })
        ces, cen, cheard = npc(x["closing"])
        if lesson_for(ctx, [], cheard, [lid]) is None:
            ok = False
        if not ok:
            skipped["exchanges"].append(xid)
            continue
        exchanges.append({
            "id": xid, "lesson_id": lid, "title": x["title"], "brief": x["brief"], "goal_summary": x["goals"],
            "turns": turns, "closing_es": ces, "closing_en": cen, "closing_chunks": cheard,
        })
    cur["exchanges"] = exchanges
    return skipped


def validate(ctx, cur: dict, lessons: list[str], add) -> None:
    """Coverage, scope and shape of the generated practice."""
    ids = set()

    def uniq(i: str) -> None:
        if i in ids:
            add(f"duplicate id {i}")
        ids.add(i)

    def said_ok(where: str, lid: str, cids: list[str], text: str) -> None:
        uncovered, idle = ctx.ix.check(text, cids)
        uncovered = [w for w in uncovered if w not in FREE_WORDS]
        if uncovered:
            add(f"{where}: words {uncovered} of '{text}' are not covered by any listed chunk")
        if idle:
            add(f"{where}: lists {idle} which do not occur in '{text}'")
        for cid in cids:
            if ctx.chunks[cid]["track"] != "prod_and_comp":
                add(f"{where}: learner has to say comp_only chunk {cid}")
            if cid not in ctx.taught[lid] and not ctx.free(cid):
                add(f"{where}: {cid} is not taught by {lid}")

    def heard_ok(where: str, lid: str, cids: list[str], text: str) -> None:
        uncovered, _ = ctx.ix.check(text, cids)
        uncovered = [w for w in uncovered if w not in FREE_WORDS]
        if uncovered:
            add(f"{where}: words {uncovered} of '{text}' are heard but belong to no phrase")
        for cid in cids:
            if cid not in ctx.heard[lid] and not ctx.free(cid):
                add(f"{where}: heard phrase {cid} is not introduced by {lid}")

    for it in cur.get("lines") or []:
        where = f"line {it['id']}"
        uniq(it["id"])
        lid = it["lesson_id"]
        if len(it["chunk_ids"]) < 2:
            add(f"{where}: a line needs at least two phrases")
        said_ok(where, lid, it["chunk_ids"], it["target_es"])
        for a in it["accepted_es"]:
            if not a:
                add(f"{where}: empty accepted answer")
        if it.get("cue"):
            heard_ok(f"{where} cue", lid, it["cue"]["chunk_ids"], it["cue"]["text_es"])
    for it in cur.get("tap_items") or []:
        if it.get("tap_type") != "hear_check":
            continue
        where = f"clip {it['id']}"
        lid = it["lesson_id"]
        carrier = it.get("carrier_chunks")
        if not carrier:
            add(f"{where}: no carrier_chunks")
            continue
        heard_ok(where, lid, carrier, it["text_es"])
        for q in [it] + list(it.get("followups") or []):
            if q is not it:
                uniq(q["id"])
            if not set(q["chunk_ids"]) <= set(carrier):
                add(f"{where}: question {q['id']} asks about a phrase the clip does not contain")
            if norm(q["english_gloss"]) not in {norm(a) for a in q["accepted_en"]}:
                add(f"{where}: accepted_en does not include the answer")
    for rails, kind in ((cur.get("exchanges") or [], "exchange"), (cur.get("mini_roleplays") or [], "mini_roleplay")):
        for x in rails:
            where = f"{kind} {x['id']}"
            uniq(x["id"])
            lid = x["lesson_id"]
            if kind == "exchange" and not 2 <= len(x["turns"]) <= 4:
                add(f"{where}: {len(x['turns'])} turns, want 2-4")
            for t in x["turns"]:
                if kind == "exchange":
                    uniq(t["id"])
                    said_ok(f"{where} {t['turn_id']}", lid, t["chunk_ids"], t["target_es"])
                heard_ok(f"{where} {t['turn_id']} npc", lid, t.get("npc_chunks") or [], t.get("npc_es") or "")
            if x.get("closing_es"):
                heard_ok(f"{where} closing", lid, x.get("closing_chunks") or [], x["closing_es"])

    # every phrase a lesson teaches to say can be practised in a line, and most in an exchange
    in_lines = {c for it in cur.get("lines") or [] for c in it["chunk_ids"]}
    in_turns = {c for x in cur.get("exchanges") or [] for t in x["turns"] for c in t["chunk_ids"]}
    counts: dict[str, int] = {}
    for it in cur.get("lines") or []:
        for c in it["chunk_ids"]:
            counts[c] = counts.get(c, 0) + 1
    lesson_rows = {les["id"]: les for les in cur.get("lessons") or []}
    for lid in lessons:
        for cid in lesson_rows[lid].get("target_chunks") or []:
            if "{" in ctx.chunks[cid]["text_es"] and not re.sub(r"\{\w+\}", "", ctx.chunks[cid]["text_es"]).strip():
                continue
            if counts.get(cid, 0) < 3:
                add(f"{lid}: {cid} is in {counts.get(cid, 0)} lines, want at least 3")
    missing = [c for lid in lessons for c in lesson_rows[lid].get("target_chunks") or [] if c not in in_turns and c in in_lines]
    if len(missing) > 6:
        add(f"phrases never said in an exchange: {missing}")


def summary(cur: dict, skipped: dict | None, lessons: list[str]) -> str:
    rows = []
    lines, xs = cur.get("lines") or [], cur.get("exchanges") or []
    clips = [t for t in cur.get("tap_items") or [] if t.get("followups")]
    rows.append(f"lines: {len(lines)}  clips with several questions: {len(clips)}  exchanges: {len(xs)}")
    for lid in lessons:
        rows.append(f"  {lid}: lines={sum(1 for x in lines if x['lesson_id'] == lid)} "
                    f"(as reply {sum(1 for x in lines if x['lesson_id'] == lid and x.get('cue'))}) "
                    f"clips={sum(1 for x in clips if x['lesson_id'] == lid)} exchanges={sum(1 for x in xs if x['lesson_id'] == lid)}")
    for k, v in (skipped or {}).items():
        if v:
            rows.append(f"  not placed ({k}): {len(v)}: " + "; ".join(v[:6]) + (" …" if len(v) > 6 else ""))
    return "\n".join(rows)

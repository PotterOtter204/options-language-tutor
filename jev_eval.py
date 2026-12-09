#!/usr/bin/env python3
"""
Jev evaluation for the language app.

  Test 1  Meaning grading   Did the learner's answer express the meaning of the prompt?
  Test 2  Response routing  Does Jev pick the right conversation node for what the learner said?

Run:  python jev_eval.py        (standard library only, reads OPENROUTER_KEY from .env, about 120 calls, a few cents at most)
"""
import json
import os
import re
import ssl
import statistics
import sys
import time
import urllib.error
import urllib.request

def load_env(path=None):
    """Read KEY=VALUE lines from the .env next to this file (stdlib only)."""
    path = path or os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env")
    try:
        with open(path) as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    k, v = line.split("=", 1)
                    os.environ.setdefault(k.strip(), v.strip().strip("\"'"))
    except FileNotFoundError:
        pass


load_env()
API_KEY = os.environ.get("OPENROUTER_KEY", "")

MODEL = os.environ.get("OPENROUTER_MODEL", "typesafe/jev-1.13")
URL = "https://openrouter.ai/api/alpha/decisions"
PASS_AT = 0.50              # meaning: probability at or above this counts as "same meaning"
ROUTE_AT = 0.70             # routing: below this confidence the character would ask again


# ---------------------------------------------------------------- API call

def make_ssl_context():
    """python.org builds on macOS often lack CA certs; fall back to certifi or the system bundle."""
    try:
        import certifi
        return ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        pass
    if os.path.exists("/etc/ssl/cert.pem"):
        return ssl.create_default_context(cafile="/etc/ssl/cert.pem")
    return ssl.create_default_context()


SSL_CONTEXT = make_ssl_context()


COST = {"usd": 0.0}   # running total of usage.cost reported by OpenRouter


def ask_jev(state, questions):
    """One request to the OpenRouter Decisions API. Returns (answers, input_tokens, seconds)."""
    body = json.dumps({"model": MODEL, "state": state, "questions": questions}).encode("utf-8")
    req = urllib.request.Request(URL, data=body, method="POST", headers={
        "Authorization": "Bearer " + API_KEY,
        "Content-Type": "application/json",
    })
    for attempt in range(5):
        start = time.perf_counter()
        try:
            with urllib.request.urlopen(req, timeout=60, context=SSL_CONTEXT) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            seconds = time.perf_counter() - start
            usage = data.get("usage", {})
            COST["usd"] += usage.get("cost") or 0
            return data["answers"], usage.get("input_tokens", 0), seconds
        except urllib.error.HTTPError as err:
            detail = err.read().decode("utf-8", "replace")
            if (err.code in (429, 529) or err.code >= 500) and attempt < 4:
                time.sleep(2 ** attempt)
                continue
            sys.exit(f"\nOpenRouter returned HTTP {err.code}:\n{detail}")
        except urllib.error.URLError as err:
            if attempt < 4:
                time.sleep(2 ** attempt)
                continue
            sys.exit(f"\nCould not reach OpenRouter: {err}")


# ---------------------------------------------------------------- Test 1 data
# Each prompt has learner answers labelled True (same meaning) or False.
# Kinds that should PASS:  exact      the textbook answer
#                          paraphrase different words, same meaning
#                          grammar    broken grammar, meaning still clear
# Kinds that should FAIL:  near_miss  almost the same words, different meaning
#                          missing    a key part left out
#                          wrong      a different meaning altogether
# "reference" is NOT sent to Jev. It is only used for the word-matching baseline.

MEANING = [
    {"answer_in": "Spanish", "prompt": "I'd like a coffee with milk, please.",
     "reference": "Quisiera un café con leche, por favor.",
     "answers": [
        ("Quisiera un café con leche, por favor.", True, "exact"),
        ("¿Me pone un café con leche, por favor?", True, "paraphrase"),
        ("Yo querer café con leche, por favor.", True, "grammar"),
        ("Quisiera un café sin leche, por favor.", False, "near_miss"),
        ("Quisiera un té con leche, por favor.", False, "near_miss"),
        ("Quisiera un café, por favor.", False, "missing"),
     ]},
    {"answer_in": "Spanish", "prompt": "Where is the train station?",
     "reference": "¿Dónde está la estación de tren?",
     "answers": [
        ("¿Dónde está la estación de tren?", True, "exact"),
        ("¿Me puede decir dónde queda la estación de tren?", True, "paraphrase"),
        ("¿Dónde es estación tren?", True, "grammar"),
        ("¿Dónde está la estación de autobuses?", False, "near_miss"),
        ("¿Cuándo sale el tren?", False, "wrong"),
     ]},
    {"answer_in": "Spanish", "prompt": "I don't eat meat.",
     "reference": "No como carne.",
     "answers": [
        ("No como carne.", True, "exact"),
        ("La carne no la como.", True, "paraphrase"),
        ("Yo no comer carne.", True, "grammar"),
        ("Como carne.", False, "near_miss"),
        ("No como pescado.", False, "near_miss"),
     ]},
    {"answer_in": "Spanish", "prompt": "We arrived yesterday.",
     "reference": "Llegamos ayer.",
     "answers": [
        ("Llegamos ayer.", True, "exact"),
        ("Ayer fue cuando llegamos.", True, "paraphrase"),
        ("Nosotros llegar ayer.", True, "grammar"),
        ("Llegamos mañana.", False, "near_miss"),
        ("Llegué ayer.", False, "near_miss"),
     ]},
    {"answer_in": "Spanish", "prompt": "How much does this cost?",
     "reference": "¿Cuánto cuesta esto?",
     "answers": [
        ("¿Cuánto vale esto?", True, "paraphrase"),
        ("¿Qué precio tiene esto?", True, "paraphrase"),
        ("¿Cuánto cuesta el billete?", False, "near_miss"),
        ("¿Cuántos quieres?", False, "wrong"),
     ]},
    {"answer_in": "Spanish", "prompt": "Can you speak more slowly, please?",
     "reference": "¿Puede hablar más despacio, por favor?",
     "answers": [
        ("¿Podría hablar más lento, por favor?", True, "paraphrase"),
        ("Hable más despacio, por favor.", True, "paraphrase"),
        ("¿Puede hablar más rápido, por favor?", False, "near_miss"),
        ("¿Puede hablar más alto, por favor?", False, "near_miss"),
     ]},
    {"answer_in": "Spanish", "prompt": "My sister lives in Madrid.",
     "reference": "Mi hermana vive en Madrid.",
     "answers": [
        ("Mi hermana vive en Madrid.", True, "exact"),
        ("Mi hermana vivir en Madrid.", True, "grammar"),
        ("Mi hermano vive en Madrid.", False, "near_miss"),
        ("Mi hermana vivía en Madrid.", False, "near_miss"),
        ("Mi hermana trabaja en Madrid.", False, "near_miss"),
     ]},
    {"answer_in": "Spanish", "prompt": "I have a reservation for two nights.",
     "reference": "Tengo una reserva para dos noches.",
     "answers": [
        ("Tengo una reservación por dos noches.", True, "paraphrase"),
        ("He reservado para dos noches.", True, "paraphrase"),
        ("Tengo una reserva para tres noches.", False, "near_miss"),
        ("Tengo una reserva para dos personas.", False, "near_miss"),
        ("Quiero una reserva para dos noches.", False, "near_miss"),
     ]},
    {"answer_in": "English", "prompt": "¿A qué hora cierra el museo?",
     "reference": "What time does the museum close?",
     "answers": [
        ("What time does the museum close?", True, "exact"),
        ("When does the museum shut?", True, "paraphrase"),
        ("What hour the museum is closing?", True, "grammar"),
        ("What time does the museum open?", False, "near_miss"),
        ("Where is the museum?", False, "wrong"),
     ]},
    {"answer_in": "English", "prompt": "No tengo hambre, pero tengo sed.",
     "reference": "I'm not hungry, but I'm thirsty.",
     "answers": [
        ("I'm not hungry but I am thirsty.", True, "exact"),
        ("I'm thirsty, not hungry.", True, "paraphrase"),
        ("I'm hungry but not thirsty.", False, "near_miss"),
        ("I'm not hungry.", False, "missing"),
     ]},
    {"answer_in": "English", "prompt": "El tren sale a las ocho y media.",
     "reference": "The train leaves at half past eight.",
     "answers": [
        ("The train leaves at eight thirty.", True, "exact"),
        ("The train departs at 8:30.", True, "paraphrase"),
        ("The train leaves at half past seven.", False, "near_miss"),
        ("The train arrives at half past eight.", False, "near_miss"),
        ("The bus leaves at half past eight.", False, "near_miss"),
     ]},
    {"answer_in": "English", "prompt": "Me duele la cabeza desde ayer.",
     "reference": "My head has hurt since yesterday.",
     "answers": [
        ("I've had a headache since yesterday.", True, "paraphrase"),
        ("My head hurts since yesterday.", True, "grammar"),
        ("I had a headache yesterday.", False, "near_miss"),
        ("My stomach has hurt since yesterday.", False, "near_miss"),
     ]},
]

MEANING_QUESTION = {"same_meaning": {
    "type": "noul",
    "instructions": (
        "Does the learner's answer express the same meaning as the prompt? "
        "The answer is in a different language from the prompt. Judge meaning only. "
        "Ignore grammar mistakes, spelling, word choice, word order and politeness level, "
        "as long as a listener would understand the same thing. "
        "Say no if any key information is missing, changed, added or contradicted "
        "(for example a different object, person, number, time, tense or a dropped negation)."
    ),
}}


# ---------------------------------------------------------------- Test 2 data

CAFE_NODES = {
    "order_drink": "Orders or asks for a drink.",
    "order_food": "Orders or asks for something to eat.",
    "ask_menu": "Asks what is available or asks to see the menu.",
    "ask_recommendation": "Asks what the barista recommends or what is best here.",
    "ask_price": "Asks the price of a specific item.",
    "pay": "Wants to pay, asks for the bill or the total owed.",
    "pay_method": "Asks about or states paying by card or cash.",
    "here_or_takeaway": "Says whether the order is to have here or to take away.",
    "nothing_else": "Says they want nothing more.",
    "change_order": "Changes or cancels something already ordered.",
    "ask_wifi": "Asks about wifi or its password.",
    "ask_toilet": "Asks where the toilet is.",
    "ask_directions": "Asks how to get somewhere in town.",
    "greet": "Greets the barista without asking for anything.",
    "thanks_goodbye": "Thanks the barista and/or says goodbye.",
    "ask_name": "Asks the barista's name or introduces themselves.",
    "ask_likes": "Asks what the barista likes or does in her free time.",
    "ask_mystery": "Asks about the clock tower or strange events in town.",
    "complain": "Says something is wrong with what they were served.",
    "ask_repeat": "Asks the barista to repeat or to speak more slowly.",
}

# Nodes from other scenes. Used only in the second run, to see what a big option list does.
OTHER_NODES = {
    "hotel_check_in": "Hotel: says they have a booking or want to check in.",
    "hotel_ask_breakfast": "Hotel: asks when or where breakfast is served.",
    "hotel_ask_wifi": "Hotel: asks for the hotel wifi password.",
    "hotel_room_problem": "Hotel: reports a problem with the room.",
    "hotel_check_out": "Hotel: wants to check out or asks the check-out time.",
    "hotel_ask_key": "Hotel: asks for a room key or says the key is lost.",
    "hotel_extra_night": "Hotel: asks to stay another night.",
    "hotel_luggage": "Hotel: asks to leave luggage at reception.",
    "taxi_destination": "Taxi: tells the driver where to go.",
    "taxi_ask_price": "Taxi: asks how much the ride will cost.",
    "taxi_ask_time": "Taxi: asks how long the ride takes.",
    "taxi_stop_here": "Taxi: asks the driver to stop here.",
    "taxi_pay": "Taxi: pays the driver or asks for a receipt.",
    "taxi_hurry": "Taxi: says they are in a hurry.",
    "taxi_luggage": "Taxi: asks for help with bags.",
    "taxi_airport": "Taxi: asks to go to the airport.",
    "museum_buy_ticket": "Museum: asks to buy an entry ticket.",
    "museum_ask_hours": "Museum: asks opening or closing time.",
    "museum_ask_discount": "Museum: asks about student or senior discounts.",
    "museum_ask_exhibit": "Museum: asks where a specific exhibit is.",
    "museum_ask_photos": "Museum: asks whether photos are allowed.",
    "museum_ask_tour": "Museum: asks about guided tours or audio guides.",
    "museum_cloakroom": "Museum: asks where to leave a coat or bag.",
    "museum_gift_shop": "Museum: asks where the gift shop is.",
    "pharmacy_headache": "Pharmacy: says they have a headache or asks for painkillers.",
    "pharmacy_cold": "Pharmacy: says they have a cold, cough or sore throat.",
    "pharmacy_allergy": "Pharmacy: says they have an allergy.",
    "pharmacy_stomach": "Pharmacy: says their stomach hurts.",
    "pharmacy_ask_dose": "Pharmacy: asks how often to take a medicine.",
    "pharmacy_prescription": "Pharmacy: asks whether a prescription is needed.",
    "pharmacy_sunscreen": "Pharmacy: asks for sunscreen.",
    "pharmacy_ask_doctor": "Pharmacy: asks where to find a doctor.",
    "shop_ask_size": "Shop: asks for a different size.",
    "shop_try_on": "Shop: asks to try something on.",
    "shop_ask_colour": "Shop: asks for a different colour.",
    "shop_ask_price": "Shop: asks how much an item costs.",
    "shop_return": "Shop: wants to return or exchange an item.",
    "shop_gift_wrap": "Shop: asks for gift wrapping.",
    "shop_just_looking": "Shop: says they are just looking.",
    "shop_ask_bag": "Shop: asks for a bag.",
}

NONE_FIT = {"none_fit": "None of the other options match what the learner said."}

GREETING = "Hola, ¿qué te pongo?"
# (what the barista just said, what the learner said, the node it should route to)
ROUTING = [
    (GREETING, "Un café solo, por favor.", "order_drink"),
    (GREETING, "¿Me pones un zumo de naranja?", "order_drink"),
    (GREETING, "Yo querer agua.", "order_drink"),
    (GREETING, "Dame una tostada con tomate.", "order_food"),
    ("¿Algo más?", "Una magdalena también.", "order_food"),
    (GREETING, "¿Qué tienes?", "ask_menu"),
    (GREETING, "¿Puedo ver la carta?", "ask_menu"),
    (GREETING, "¿Qué me recomiendas?", "ask_recommendation"),
    (GREETING, "¿Cuál es el mejor café de aquí?", "ask_recommendation"),
    (GREETING, "¿Cuánto es el cortado?", "ask_price"),
    ("¿Algo más?", "La cuenta, por favor.", "pay"),
    ("¿Algo más?", "¿Cuánto te debo?", "pay"),
    ("Son dos con veinte.", "¿Puedo pagar con tarjeta?", "pay_method"),
    ("¿Para tomar aquí o para llevar?", "Para llevar.", "here_or_takeaway"),
    ("¿Para tomar aquí o para llevar?", "Lo tomo aquí.", "here_or_takeaway"),
    ("¿Algo más?", "No, nada más, gracias.", "nothing_else"),
    ("Un café con leche, marchando.", "Perdona, mejor un té en vez del café.", "change_order"),
    (GREETING, "¿Cuál es la contraseña del wifi?", "ask_wifi"),
    (GREETING, "¿Dónde está el baño?", "ask_toilet"),
    (GREETING, "¿Cómo llego a la plaza mayor?", "ask_directions"),
    ("", "¡Hola, buenos días!", "greet"),
    ("Aquí tienes.", "Muchas gracias, hasta luego.", "thanks_goodbye"),
    (GREETING, "¿Cómo te llamas?", "ask_name"),
    ("Aquí tienes.", "¿Qué te gusta hacer los fines de semana?", "ask_likes"),
    ("Aquí tienes.", "¿Qué pasó con la torre del reloj?", "ask_mystery"),
    ("Aquí tienes.", "Este café está frío.", "complain"),
    (GREETING, "¿Puedes repetir, por favor?", "ask_repeat"),
    (GREETING, "Más despacio, por favor, no entiendo.", "ask_repeat"),
    # Off-tree: nothing in the list fits.
    (GREETING, "¿Dónde compraste los pendientes?", "none_fit"),
    (GREETING, "Mi perro se llama Bruno.", "none_fit"),
    ("Aquí tienes.", "¿Crees que va a llover mañana?", "none_fit"),
    ("Aquí tienes.", "¿Has visto la película nueva?", "none_fit"),
]

ROUTE_INSTRUCTIONS = (
    "The learner is a customer in a café and has just spoken to the barista. "
    "Which conversation node best matches what the learner said? "
    "Judge by meaning, not exact words. The learner is a beginner and may make grammar mistakes. "
    "Choose none_fit if no node matches."
)


# ---------------------------------------------------------------- helpers

def words(text):
    return set(re.findall(r"\w+", text.lower()))


def word_match_baseline(rows):
    """Best accuracy a pure word-overlap grader could reach on this test set."""
    scored = []
    for row in rows:
        a, b = words(row["answer"]), words(row["reference"])
        scored.append((len(a & b) / len(a | b), row["expected"]))
    best = 0
    for cut in sorted({s for s, _ in scored} | {1.01}):
        best = max(best, sum((s >= cut) == exp for s, exp in scored))
    return best / len(scored)


def pct(n, d):
    return f"{100 * n / d:5.1f}%" if d else "   n/a"


def usage_line(tokens, times):
    cost, COST["usd"] = COST["usd"], 0.0
    print(f"  {len(times)} calls · median {statistics.median(times) * 1000:.0f} ms · "
          f"{tokens:,} input tokens · ${cost:.5f} "
          f"(${cost / len(times):.6f} per call)")


# ---------------------------------------------------------------- Test 1

def test_meaning():
    print("\n=== TEST 1: MEANING GRADING ===")
    rows, tokens, times = [], 0, []
    for item in MEANING:
        for answer, expected, kind in item["answers"]:
            state = {
                "task": f"The learner was asked to say the prompt in {item['answer_in']}.",
                "prompt": item["prompt"],
                "learner_answer": answer,
            }
            answers, used, seconds = ask_jev(state, MEANING_QUESTION)
            p = float(answers["same_meaning"]["noul"])
            rows.append({"prompt": item["prompt"], "reference": item["reference"], "answer": answer,
                         "expected": expected, "kind": kind, "p": p,
                         "correct": (p >= PASS_AT) == expected})
            tokens += used
            times.append(seconds)
            print(".", end="", flush=True)
    print()

    right = sum(r["correct"] for r in rows)
    print(f"\n  Jev accuracy                {pct(right, len(rows))}  ({right}/{len(rows)})")
    print(f"  Word-matching could reach   {pct(word_match_baseline(rows) * len(rows), len(rows))}"
          "  (if Jev is near this, it is matching words)")

    print("\n  By kind of answer:")
    for kind in ["exact", "paraphrase", "grammar", "near_miss", "missing", "wrong"]:
        group = [r for r in rows if r["kind"] == kind]
        should = "should pass" if group[0]["expected"] else "should fail"
        print(f"    {kind:<11}{should:<13}{pct(sum(r['correct'] for r in group), len(group))}"
              f"  ({sum(r['correct'] for r in group)}/{len(group)})")

    wrong_pass = [r for r in rows if not r["expected"] and not r["correct"]]
    wrong_fail = [r for r in rows if r["expected"] and not r["correct"]]
    sure = [r for r in wrong_pass + wrong_fail if r["p"] >= 0.9 or r["p"] <= 0.1]
    print(f"\n  Passed but meaning was wrong   {len(wrong_pass)}")
    print(f"  Failed but meaning was right   {len(wrong_fail)}")
    print(f"  Mistakes made with 90%+ certainty   {len(sure)}")

    if wrong_pass or wrong_fail:
        print("\n  Mistakes:")
        for r in wrong_pass + wrong_fail:
            verdict = "passed" if r["p"] >= PASS_AT else "failed"
            print(f"    [{r['kind']}] {verdict} at {r['p']:.2f}:  {r['prompt']}  ->  {r['answer']}")
    print()
    usage_line(tokens, times)


# ---------------------------------------------------------------- Test 2

def test_routing(label, nodes):
    print(f"\n=== TEST 2: ROUTING, {label} ({len(nodes)} options) ===")
    question = {"node": {"type": "choice", "instructions": ROUTE_INSTRUCTIONS, "criteria": nodes}}
    rows, tokens, times = [], 0, []
    for npc_said, learner_said, expected in ROUTING:
        state = {"scene": "Café in a tourist town. The learner is a customer.",
                 "barista_said": npc_said, "learner_said": learner_said}
        answers, used, seconds = ask_jev(state, question)
        picked = answers["node"]["choice"]
        conf = float(answers["node"].get("confidence", 0))
        rows.append({"said": learner_said, "expected": expected, "picked": picked,
                     "conf": conf, "correct": picked == expected})
        tokens += used
        times.append(seconds)
        print(".", end="", flush=True)
    print()

    on_tree = [r for r in rows if r["expected"] != "none_fit"]
    off_tree = [r for r in rows if r["expected"] == "none_fit"]
    right = sum(r["correct"] for r in rows)
    print(f"\n  Right node overall          {pct(right, len(rows))}  ({right}/{len(rows)})")
    print(f"    in the tree               {pct(sum(r['correct'] for r in on_tree), len(on_tree))}")
    print(f"    off-tree, caught as such  {pct(sum(r['correct'] for r in off_tree), len(off_tree))}")

    acted = [r for r in rows if r["conf"] >= ROUTE_AT]
    print(f"\n  With the {ROUTE_AT:.2f} confidence line:")
    print(f"    acted on                  {pct(len(acted), len(rows))}")
    print(f"    of those, right           {pct(sum(r['correct'] for r in acted), len(acted))}")
    print(f"    asked to repeat instead   {pct(len(rows) - len(acted), len(rows))}")
    print(f"  Wrong with 90%+ confidence  {sum(1 for r in rows if not r['correct'] and r['conf'] >= 0.9)}")

    misses = [r for r in rows if not r["correct"]]
    if misses:
        print("\n  Mistakes:")
        for r in misses:
            print(f"    {r['said']}  ->  picked {r['picked']} at {r['conf']:.2f}, wanted {r['expected']}")
    print()
    usage_line(tokens, times)


# ---------------------------------------------------------------- main

if __name__ == "__main__":
    if not API_KEY:
        sys.exit("OPENROUTER_KEY not found in .env or the environment.")
    print(f"Model: {MODEL}")
    test_meaning()
    test_routing("café nodes only", {**CAFE_NODES, **NONE_FIT})
    test_routing("all scenes", {**CAFE_NODES, **OTHER_NODES, **NONE_FIT})

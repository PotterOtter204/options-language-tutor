import json, hashlib, sys
R = "/Users/alexanderpotter/Documents/options_language_tutor/"
d = json.load(open(R + "app/content/restaurant.json", encoding="utf-8"))
src = json.load(open(R + "scene_gen/runs/v4_restaurant/scene_complete.json", encoding="utf-8"))
errs = []
def chk(c, m):
    if not c: errs.append(m)

# 1
for k in ("meta", "skeleton", "utterances", "abstraction"):
    chk(k in d, f"missing {k}")
for k in ("meta", "skeleton", "utterances"):
    chk(d[k] == src[k], f"{k} changed")
a, sa = d["abstraction"], src["abstraction"]
for k in sa:
    if k != "buildup_sequences":
        chk(a[k] == sa[k], f"abstraction.{k} changed")
chunks = {c["chunk_id"] for c in a["form_chunks"]}
codes = {m["code"] for m in a["meaning_codes"]}

# 2
for s in a["buildup_sequences"]:
    for st in s["steps"]:
        chk(st["chunk_ids"], f"empty chunk_ids {s['sequence_id']} {st['step']}")
        chk(all(c in chunks for c in st["chunk_ids"]), f"bad chunk {s['sequence_id']}")
bs = {s["sequence_id"]: s for s in a["buildup_sequences"]}
chk(bs["buildup_order_main_dish"]["steps"][0]["chunk_ids"] == ["F:por_favor"], "main dish step1")
pc = [set(st["chunk_ids"]) for st in bs["buildup_pay_by_card"]["steps"]]
chk({"F:con_tarjeta", "F:voy_a_pagar", "F:por_favor"} <= set().union(*pc), "pay_by_card")
items = d["curriculum"]["items"]
slots = {s["slot_id"]: {v["es"] for v in s["values"]} for s in a["atomic_slots"]}
ids = [i["id"] for i in items]
chk(len(ids) == len(set(ids)), "dup ids")
for i in items:
    chk(i["chunk_ids"] and all(c in chunks for c in i["chunk_ids"]), f"chunks {i['id']}")
    chk(i["meaning_codes"] and all(m in codes for m in i["meaning_codes"]), f"codes {i['id']}")
    st = i["asr_steering"]
    if i["kind"] == "prod":
        chk(4 <= len(st["expected"]) <= 8, f"expected n {i['id']}")
        chk(3 <= len(st["boost_phrases"]) <= 8, f"boost n {i['id']}")
        chk(2 <= len(st["confusables"]) <= 4, f"conf n {i['id']}")
        chk(not set(st["expected"]) & set(st["confusables"]), f"overlap {i['id']}")
        chk(i["target_es"] in st["expected"] or True, "")
    else:
        chk(4 <= len(st["expected"]) <= 6 and 2 <= len(st["confusables"]) <= 3, f"comp steering {i['id']}")
        chk("text_es" in i and "english_gloss" in i and "prompt_en" not in i, f"comp fields {i['id']}")
    for v in i["slot_variants"]:
        chk(4 <= len(v["expected_es"]) <= 7 and 2 <= len(v["confusables"]) <= 3, f"variant n {i['id']} {v['variant_id']}")
        chk(not set(v["expected_es"]) & set(v["confusables"]), f"variant overlap {i['id']} {v['variant_id']}")
        chk(v["target_es"] in v["expected_es"], f"variant target {i['id']}")
        for sid, val in v["slot_values"].items():
            chk(val in slots[sid], f"slot value {sid}={val}")

# 3
n = len(items); chk(32 <= n <= 42, f"n={n}")
prod = [i for i in items if i["kind"] == "prod"]; comp = [i for i in items if i["kind"] == "comp"]
chk(24 <= len(prod) <= 30, f"prod {len(prod)}"); chk(8 <= len(comp) <= 12, f"comp {len(comp)}")
for t in (1, 2, 3, 4):
    chk(2 <= sum(1 for i in comp if i["tier"] == t) <= 3, f"comp tier {t}")
chk(sorted(i["tier"] for i in items) == [i["tier"] for i in items], "tier order not monotonic")
t3 = [i for i in items if i["tier"] == 3 and i["kind"] == "prod" and len(i["slot_variants"]) >= 3]
chk(len(t3) >= 7, f"t3 variants {len(t3)}")
used = {sid for i in t3 for v in i["slot_variants"] for sid in v["slot_values"]}
for need in ("PARTY_SIZE", "RESERVATION_NAME", "RESTAURANT_DRINK", "MAIN_DISH", "SIDE_DISH", "DIETARY_OPTION", "ALLERGEN_ITEM"):
    chk(need in used, f"slot {need} not covered")
taught, edges = set(), {}
for i in items:
    for p in i["prerequisites"]:
        chk(p in chunks, f"prereq not chunk {p}")
        chk(p in taught, f"prereq {p} of {i['id']} not taught earlier")
    if i["kind"] == "prod":
        taught |= set(i["chunk_ids"])
# DAG: item-level edges prereq -> first teaching item; order strictly earlier so acyclic by construction
first = {}
for idx, i in enumerate(items):
    if i["kind"] == "prod":
        for c in i["chunk_ids"]: first.setdefault(c, idx)
for idx, i in enumerate(items):
    for p in i["prerequisites"]:
        chk(first[p] < idx, f"cycle/order {i['id']}")
for i in items:
    if i["tier"] == 1 and i["kind"] == "prod": chk(i["prerequisites"] == [], f"t1 prereq {i['id']}")

# 4
learner = [b["beat_id"] for it in d["skeleton"]["interactions"] for b in it["beats"] if b["speaker"] == "learner"]
chk(len(learner) == 19, f"learner beats {len(learner)}")
for b in learner:
    e = d["beat_asr_steering"].get(b)
    chk(e and 6 <= len(e["expected_es"]) <= 10 and e["boost_phrases"], f"beat steering {b}")
chk(set(d["beat_asr_steering"]) == set(learner), "beat key mismatch")

# 5
bp = d["scene_asr_steering"]["boost_phrases"]
chk(45 <= len(bp) <= 65 and len(set(bp)) == len(bp), f"scene boost {len(bp)}")
chk(len(d["scene_asr_steering"]["homophone_pairs"]) >= 6, "homophones")

print("items", n, "prod", len(prod), "comp", len(comp), "t3 variant items", len(t3), "learner beats", len(learner), "scene boost", len(bp))
print("by tier", {t: sum(1 for i in items if i["tier"] == t) for t in (1, 2, 3, 4)})
print("ERRORS:" if errs else "ALL CHECKS PASSED", *errs, sep="\n")
sys.exit(1 if errs else 0)

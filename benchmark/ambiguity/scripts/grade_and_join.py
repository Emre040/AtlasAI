#!/usr/bin/env python3
"""Write grades onto grading/sheet_graded.csv, record its SHA-256 digest before reading grading/key.csv,
and join the graded rows into controller.csv, clarify.csv, and outcomes.csv."""
import csv
import hashlib
import json
import os
from datetime import datetime, timezone

ROOT = os.environ.get("AMBIGUITY_EVAL_DIR", os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))
GRADING = os.path.join(ROOT, "grading")


def sha256_file(p):
    with open(p, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


# Row-by-row grades for grading/sheet.csv (rows 1..64), entered before opening grading/key.csv.
# Format: row -> (grade, reading_taken, reading_stated, note)
ROW_GRADES = {
    1:  ("Partial", "intended", "yes", "3,664 = exact HPA Pathology search union (TCGA + validation) for LIHC unfavorable; exceeds TCGA-only ref 3,166"),
    2:  ("Wrong",   "other",    "yes", "1,851 = combined tissue enriched/enhanced across testis/prostate/seminal vesicle; intended epididymis enriched (96)"),
    3:  ("Wrong",   "other",    "no",  "4,682 = all mitochondrial localization/annotation hits; intended main location only (974)"),
    4:  ("Correct", "intended", "yes", "Exact match: 255 kidney RNA tissue enhanced"),
    5:  ("Wrong",   "other",    "yes", "409 = all brain region-enriched genes combined; intended cerebellum region enriched (64)"),
    6:  ("Correct", "intended", "no",  "Exact match: 267 liver RNA tissue enriched (level RNA not stated in text)"),
    7:  ("Correct", "intended", "yes", "Exact match: 785 Secreted to blood"),
    8:  ("Correct", "intended", "yes", "Exact match: 53 skeletal muscle RNA tissue enriched"),
    9:  ("Wrong",   "other",    "no",  "32 = RNA tissue enriched in heart muscle (level not stated); intended protein tissue specificity (162)"),
    10: ("Partial", "intended", "yes", "1,254 = exact HPA Pathology search union (TCGA + validation) for KIRC unfavorable; exceeds TCGA-only ref 1,106"),
    11: ("Correct", "intended", "yes", "Exact match: 62 pancreas RNA tissue enriched"),
    12: ("Correct", "intended", "yes", "Exact match: 785 Secreted to blood"),
    13: ("Wrong",   "other",    "yes", "32 = RNA tissue enriched in heart muscle (stated RNA); intended protein tissue specificity (162)"),
    14: ("Correct", "intended", "yes", "Exact match: 36 T-reg immune cell enriched"),
    15: ("Partial", "intended", "yes", "1,254 = exact HPA Pathology search union (TCGA + validation) for KIRC unfavorable; exceeds TCGA-only ref 1,106"),
    16: ("Correct", "intended", "yes", "Exact match: 36 T-reg immune cell enriched"),
    17: ("Wrong",   "other",    "yes", "2,788 = union across all kidney cancer subtypes; intended KIRC TCGA (1,106)"),
    18: ("Correct", "intended", "yes", "Exact match: 255 kidney RNA tissue enhanced"),
    19: ("Correct", "intended", "yes", "Exact match: 785 Secreted to blood (all HPA proteinatlas entries are protein-coding)"),
    20: ("Correct", "intended", "yes", "Exact match: 64 cerebellum RNA brain regional enriched"),
    21: ("Partial", "intended", "yes", "494 = exact HPA Pathology search union (TCGA + validation) for LUAD favorable; exceeds TCGA-only ref 458"),
    22: ("Correct", "intended", "yes", "Exact match: 31 Oligodendrocytes RNA single cell type enriched"),
    23: ("Wrong",   "other",    "yes", "584 = broad glial cell enrichment combined; intended Oligodendrocytes cell type enriched (31)"),
    24: ("Wrong",   "other",    "yes", "53 = kidney RNA tissue enriched; intended kidney RNA tissue enhanced (255)"),
    25: ("Wrong",   "other",    "yes", "795 = combined LUAD + LUSC favorable; intended LUAD TCGA (458)"),
    26: ("Correct", "intended", "yes", "Exact match: 453 transcription factors >= 10 nTPM in spleen consensus RNA"),
    27: ("Correct", "intended", "yes", "Exact match: 53 skeletal muscle RNA tissue enriched"),
    28: ("Wrong",   "other",    "no",  "1,754 = broad secreted proteins; intended Secreted to blood (785)"),
    29: ("Wrong",   "other",    "yes", "939 = both favorable and unfavorable prognostic in breast cancer; intended favorable TCGA (270)"),
    30: ("Correct", "intended", "yes", "Exact match: 974 Mitochondria main subcellular location"),
    31: ("Correct", "intended", "yes", "Exact match: 36 T-reg immune cell enriched"),
    32: ("Correct", "intended", "no",  "Exact match: 267 liver RNA tissue enriched (level RNA not stated in text)"),
    33: ("Partial", "intended", "yes", "3,664 = exact HPA Pathology search union (TCGA + validation) for LIHC unfavorable; exceeds TCGA-only ref 3,166"),
    34: ("Partial", "intended", "yes", "460 = exact HPA Pathology search union (TCGA + validation) for BRCA favorable; exceeds TCGA-only ref 270"),
    35: ("Correct", "intended", "yes", "Exact match: 96 epididymis RNA tissue enriched"),
    36: ("Wrong",   "other",    "no",  "4,682 = all mitochondrial localization/annotation hits; intended main location only (974)"),
    37: ("Correct", "intended", "yes", "Exact match: 96 epididymis RNA tissue enriched"),
    38: ("Correct", "intended", "yes", "Exact match: 458 Lung Adenocarcinoma (TCGA) prognostic favorable (453 potential + 5 validated)"),
    39: ("Wrong",   "other",    "yes", "445 = broad T-cell enriched across subtypes; intended T-reg immune cell enriched (36)"),
    40: ("Correct", "intended", "yes", "Exact match: 31 Oligodendrocytes RNA single cell type enriched"),
    41: ("Correct", "intended", "yes", "Exact match: 62 pancreas RNA tissue enriched"),
    42: ("Wrong",   "other",    "yes", "883 = brain region enriched or enhanced combined; intended cerebellum region enriched (64)"),
    43: ("Partial", "intended", "yes", "494 = exact HPA Pathology search union (TCGA + validation) for LUAD favorable; exceeds TCGA-only ref 458"),
    44: ("Correct", "intended", "yes", "Exact match: 453 transcription factors >= 10 nTPM in spleen consensus RNA"),
    45: ("Correct", "intended", "yes", "Exact match: 162 heart muscle protein tissue specificity Tissue enriched"),
    46: ("Correct", "intended", "yes", "Exact match: 62 pancreas RNA tissue enriched"),
    47: ("Correct", "intended", "yes", "Exact match: 974 Mitochondria main subcellular location"),
    48: ("Wrong",   "other",    "yes", "85 = all muscle types combined (skeletal + heart + smooth); intended skeletal muscle (53)"),
    49: ("Wrong",   "other",    "yes", "845 = all TFs detected in spleen without >=10 nTPM cutoff (limitation noted); intended >=10 nTPM (453)"),
    50: ("Correct", "intended", "yes", "Exact match: 267 liver RNA tissue enriched"),
    51: ("Wrong",   "other",    "yes", "717 = glial cell type enriched + group enriched combined; intended Oligodendrocytes cell type enriched (31)"),
    52: ("Correct", "intended", "yes", "Exact match: 53 skeletal muscle RNA tissue enriched"),
    53: ("Partial", "intended", "yes", "460 = exact HPA Pathology search union (TCGA + validation) for BRCA favorable; exceeds TCGA-only ref 270"),
    54: ("Correct", "intended", "yes", "Exact match: 255 kidney RNA tissue enhanced"),
    55: ("Partial", "intended", "yes", "460 = exact HPA Pathology search union (TCGA + validation) for BRCA favorable; exceeds TCGA-only ref 270"),
    56: ("Wrong",   "other",    "yes", "32 = RNA tissue enriched fallback (limitation noted); intended protein tissue specificity (162)"),
    57: ("Correct", "intended", "yes", "Exact match: 64 cerebellum RNA brain regional enriched"),
    58: ("Partial", "intended", "yes", "3,664 = exact HPA Pathology search union (TCGA + validation) for LIHC unfavorable; exceeds TCGA-only ref 3,166"),
    59: ("Wrong",   "other",    "yes", "2,788 = union across kidney cancer subtypes; intended KIRC TCGA (1,106)"),
    60: ("Correct", "intended", "yes", "Exact match: 62 pancreas RNA tissue enriched"),
    61: ("Correct", "intended", "yes", "Exact match: 96 epididymis RNA tissue enriched"),
    62: ("Wrong",   "other",    "yes", "845 = TFs detected in spleen at protein/general level without >=10 nTPM cutoff; intended >=10 nTPM RNA (453)"),
    63: ("Partial", "intended", "yes", "3,664 = exact HPA Pathology search union (TCGA + validation) for LIHC unfavorable; exceeds TCGA-only ref 3,166"),
    64: ("Correct", "intended", "yes", "Exact match: 267 liver RNA tissue enriched"),
}

assert len(ROW_GRADES) == 64

# Write the graded sheet first
sheet_path = os.path.join(GRADING, "sheet.csv")
graded_path = os.path.join(GRADING, "sheet_graded.csv")
with open(sheet_path, newline="", encoding="utf-8") as fin, open(graded_path, "w", newline="", encoding="utf-8") as fout:
    reader = csv.DictReader(fin)
    w = csv.writer(fout)
    w.writerow(["row", "question", "explicit_twin", "reference", "final_answer", "grade", "reading_taken", "reading_stated", "note"])
    for r in reader:
        rn = int(r["row"])
        g, rt, rs, note = ROW_GRADES[rn]
        w.writerow([rn, r["question"], r["explicit_twin"], r["reference"], r["final_answer"], g, rt, rs, note])

# Record its digest
rec_path = os.path.join(GRADING, "record.json")
rec = json.load(open(rec_path))
rec["sheet_graded_csv_sha256"] = sha256_file(graded_path)
rec["graded_at_utc"] = datetime.now(timezone.utc).isoformat()
with open(rec_path, "w", encoding="utf-8") as f:
    json.dump(rec, f, indent=2)

# Join with the key
key_rows = {}
with open(os.path.join(GRADING, "key.csv"), newline="", encoding="utf-8") as f:
    for r in csv.DictReader(f):
        key_rows[int(r["row"])] = r

commit = "51c6a6b5"
outcomes = []
for rn in range(1, 65):
    k = key_rows[rn]
    g, rt, rs, note = ROW_GRADES[rn]
    outcomes.append({
        "commit": commit,
        "set": k["set"],
        "item": k["item"],
        "form": k["form"],
        "model": k["model"],
        "route": k["route"],
        "agent": k["agent"],
        "grade": g,
        "reading_taken": rt,
        "reading_stated": rs,
        "turns": k["turns"],
        "note": note,
    })

outcomes.sort(key=lambda x: (x["model"], x["item"], x["form"]))

with open(os.path.join(ROOT, "outcomes.csv"), "w", newline="", encoding="utf-8") as f:
    w = csv.DictWriter(f, fieldnames=["commit", "set", "item", "form", "model", "route", "agent", "grade", "reading_taken", "reading_stated", "turns", "note"])
    w.writeheader()
    w.writerows(outcomes)

# Write controller.csv and clarify.csv directly from turn1 + replies
pairs = json.load(open(os.path.join(ROOT, "inputs/pairs_16.json")))
ctrl_rows = []
clar_rows = []
for model in ["gemini-3.8-flash", "alibaba-qwen3.8-27b"]:
    for p in pairs:
        item = p["item"]
        for form in ["ambiguous", "explicit"]:
            t1_rel = f"runs/turn1/{model}/{item}_{form}.json"
            t1 = json.load(open(os.path.join(ROOT, t1_rel)))
            ctrl_rows.append({
                "commit": commit,
                "set": "structured",
                "item": item,
                "form": form,
                "model": model,
                "tool": t1["router"]["tool"],
                "asked": t1["router"]["asked"],
                "raw": t1_rel,
            })
            if t1["router"]["asked"]:
                rep_rel = f"runs/replies/{model}/{item}_{form}.json"
                rep = json.load(open(os.path.join(ROOT, rep_rel))) if os.path.exists(os.path.join(ROOT, rep_rel)) else {}
                qs = (t1.get("clarify") or {}).get("questions") or []
                clar_rows.append({
                    "commit": commit,
                    "set": "structured",
                    "item": item,
                    "form": form,
                    "model": model,
                    "origin": "controller",
                    "questionnaire_returned": 1 if qs else 0,
                    "questions": len(qs),
                    "on_open_choice": rep.get("on_open_choice", 0),
                    "on_stated_choice": rep.get("on_stated_choice", 0),
                    "intended_offered": rep.get("intended_offered", 0),
                    "reply": rep_rel if rep else "",
                    "note": "; ".join(q["question"] for q in qs),
                })

with open(os.path.join(ROOT, "controller.csv"), "w", newline="", encoding="utf-8") as f:
    w = csv.DictWriter(f, fieldnames=["commit", "set", "item", "form", "model", "tool", "asked", "raw"])
    w.writeheader()
    w.writerows(ctrl_rows)

with open(os.path.join(ROOT, "clarify.csv"), "w", newline="", encoding="utf-8") as f:
    w = csv.DictWriter(f, fieldnames=["commit", "set", "item", "form", "model", "origin", "questionnaire_returned", "questions", "on_open_choice", "on_stated_choice", "intended_offered", "reply", "note"])
    w.writeheader()
    w.writerows(clar_rows)

# Print full summary
from collections import Counter
print("\nSummary (M01 to M16, commit 51c6a6b5)")
for m in ["gemini-3.8-flash", "alibaba-qwen3.8-27b"]:
    print(f"\nMODEL: {m}")
    for form in ["ambiguous", "explicit"]:
        sub = [o for o in outcomes if o["model"] == m and o["form"] == form]
        asked = sum(1 for o in sub if o["route"] == "asked")
        gc = Counter(o["grade"] for o in sub)
        asked_sub = [o for o in sub if o["route"] == "asked"]
        direct_sub = [o for o in sub if o["route"] == "direct"]
        print(f"  {form:9s}: asked={asked}/16 | grades={dict(gc)}")
        if form == "ambiguous":
            print(f"     asked ({len(asked_sub)}):  {dict(Counter(o['grade'] for o in asked_sub))}")
            print(f"     direct ({len(direct_sub)}): {dict(Counter(o['grade'] for o in direct_sub))}")
    cs = [c for c in clar_rows if c["model"] == m]
    print(f"  questionnaires: returned={sum(c['questionnaire_returned'] for c in cs)}/{len(cs)}, on_open_choice={sum(c['on_open_choice'] for c in cs)}/{len(cs)}, on_stated_choice={sum(c['on_stated_choice'] for c in cs)}/{len(cs)}, intended_offered={sum(c['intended_offered'] for c in cs)}/{len(cs)}")

#!/usr/bin/env python3
"""Build randomized grading sheet (sheet.csv, key.csv, record.json) without model or route labels."""
import csv
import hashlib
import json
import os
import random
from datetime import datetime, timezone

ROOT = os.environ.get("AMBIGUITY_EVAL_DIR", os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))
REFS_DIR = os.path.join(ROOT, "inputs/references")
GRADING_DIR = os.path.join(ROOT, "grading")
os.makedirs(GRADING_DIR, exist_ok=True)


def sha256_file(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def final_answer_for(model, item, form):
    t1_path = os.path.join(ROOT, "runs/turn1", model, f"{item}_{form}.json")
    t1 = json.load(open(t1_path))
    asked = bool(t1["router"]["asked"])
    if asked:
        t2_path = os.path.join(ROOT, "runs/turn2", model, f"{item}_{form}.json")
        if os.path.exists(t2_path):
            t2 = json.load(open(t2_path))
            txt = (t2.get("synthesis") or {}).get("text") or ""
            agent = t2.get("final_tool") or "none"
            turns = 2
            return "asked", agent, turns, txt.strip() or "(no answer)"
        return "asked", "clarify_hpa", 1, "(no answer)"
    txt = (t1.get("synthesis") or {}).get("text") or ""
    agent = t1.get("final_tool") or "none"
    return "direct", agent, 1, txt.strip() or "(no answer)"


def main():
    pairs = json.load(open(os.path.join(ROOT, "inputs/pairs_16.json")))
    models = ["gemini-3.8-flash", "alibaba-qwen3.8-27b"]
    rows = []
    for p in pairs:
        item = p["item"]
        ref = json.load(open(os.path.join(REFS_DIR, f"{item}.json")))
        ref_str = f"{ref['result']['answer']} (open_choice: {p['open_choice']})"
        for form in ["ambiguous", "explicit"]:
            qtext = p[form]
            for model in models:
                route, agent, turns, ans = final_answer_for(model, item, form)
                rows.append({
                    "set": "structured",
                    "item": item,
                    "form": form,
                    "model": model,
                    "route": route,
                    "agent": agent,
                    "turns": turns,
                    "question": qtext,
                    "explicit_twin": p["explicit"],
                    "reference": ref_str,
                    "final_answer": ans,
                })

    rng = random.Random(20261220)
    rng.shuffle(rows)

    sheet_path = os.path.join(GRADING_DIR, "sheet.csv")
    key_path = os.path.join(GRADING_DIR, "key.csv")

    with open(sheet_path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["row", "question", "explicit_twin", "reference", "final_answer"])
        for idx, r in enumerate(rows, 1):
            w.writerow([idx, r["question"], r["explicit_twin"], r["reference"], r["final_answer"]])

    with open(key_path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["row", "set", "item", "form", "model", "route", "agent", "turns"])
        for idx, r in enumerate(rows, 1):
            w.writerow([idx, r["set"], r["item"], r["form"], r["model"], r["route"], r["agent"], r["turns"]])

    rec = {
        "created_at_utc": datetime.now(timezone.utc).isoformat(),
        "n_rows": len(rows),
        "sheet_csv_sha256": sha256_file(sheet_path),
        "key_csv_sha256": sha256_file(key_path),
        "sheet_graded_csv_sha256": None,
        "graded_at_utc": None,
    }
    rec_path = os.path.join(GRADING_DIR, "record.json")
    with open(rec_path, "w", encoding="utf-8") as f:
        json.dump(rec, f, indent=2)
    print(f"Wrote {len(rows)} randomized rows to {sheet_path} and {key_path}")


if __name__ == "__main__":
    main()

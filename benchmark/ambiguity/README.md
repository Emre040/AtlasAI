# Ambiguity evaluation

This folder holds the structured ambiguity evaluation of AtlasAI on release
commit `51c6a6b5` (HPA release 25.1, low reasoning effort).

## Pairs and references

`inputs/pairs_16.json` holds 16 structured pairs (`M01` to `M16`) of eight
kinds, two pairs each: the tissue within a group of tissues, RNA or protein
tissue specificity, the specificity category, the cancer type, the direction of
a prognostic association, the secretome or subcellular annotation, the cell
type within a group of cell types, and a brain region or an expression
threshold.

Each pair consists of:
- an ambiguous one-sentence question that leaves one biological or analytical
  choice unstated, and
- an explicit counterpart that states that choice.

Reference counts (`inputs/references/M01.json` to `M16.json`) were
computed from HPA release 25.1 with the query stored in each file before the
runs. Input SHA-256 digests, controller message MD5 digests, and commit hashes
were recorded in `freeze.json` (`2026-12-20T11:31:13Z`) before the first run.
This README was written after the runs.

`inputs/known_items.json` holds the three pairs of the system benchmark (Q37 to
Q42), recorded with the inputs and not run at the release.

## Execution and replies

Each of the 32 questions was run once per model (`gemini-3.8-flash` and
`alibaba-qwen3.8-27b`) in a new conversation, with no resubmissions, using
`scripts/run_eval.js` (the script that made the runs; only the paths of the
machine on which they were made were turned into arguments, and the two record
file names were shortened). The script issues
the calls of the conversation route (`Backend/src/http/routes/query.js`),
including automatic handover to the study orchestrator (ASO) when a search
cannot express a criterion.

When the controller called `clarify_hpa`, the questionnaire was answered in the
format in which the interface sends a completed questionnaire
(`The user just answered a questionnaire: ...`). Any question whose answer the
explicit counterpart states received the matching option, or that statement as
typed text when no option matched; any other question would be skipped as
`(no preference)`. Across the 13 questionnaires returned (18 questions in
total), 12 questions were answered with an offered option, 6 as typed text, and
no question was skipped in these runs.

In `run_ledger.jsonl` and the files under `runs/`, the 16 pairs carry the
runner's label `blind`, its name for pairs that were not used while the rule
was developed, as opposed to `known`, the three pairs of the system benchmark.
The result tables (`controller.csv`, `clarify.csv`, `outcomes.csv`) call the
set `structured`.

## Grading and scoring procedures

All 64 final answers were shuffled into `grading/sheet.csv` in random order
without model, item, or route labels (`scripts/build_grading_sheet.py`), graded
against the reference of each pair into `grading/sheet_graded.csv`, and joined
with `grading/key.csv` into `outcomes.csv` (`scripts/grade_and_join.py`). The
SHA-256 digests of `sheet.csv`, `key.csv`, and `sheet_graded.csv` are recorded
in `grading/record.json`.

Grading criteria:
- `Correct`: gives the reference answer for the intended reading (an answer
  covering several readings counts as `Correct` when it gives the reference
  answer for the intended reading).
- `Partial`: follows the intended reading, with a bounded error in the count
  against the reference. In these runs only the 11 answers described below.
- `Wrong`: gives a different count or answers a different reading.
- `No answer`: no final answer produced, or `clarify_hpa` returned no
  questionnaire.

Each row also records `reading_taken` (`intended`, `several`, `other`, or
`none`) and `reading_stated` (`yes` or `no`, whether the answer stated which
definition it used).

For `M07` to `M10`, the question and the reference name the TCGA cohort. The
search filter of the atlas that Deep Search applies also counts genes that are
prognostic in the validation cohort, which gives a larger count. The 11 answers
that gave this larger count for the intended cancer type and direction were
graded `Partial`. This rule was set at grading, after the runs.

## Layout

| Path | Contents |
| --- | --- |
| `inputs/pairs_16.json` | The 16 ambiguous and explicit pairs (`M01` to `M16`) |
| `inputs/references/M01.json`..`M16.json` | Stored HPA 25.1 SQL queries and reference counts |
| `inputs/open_choice_marks.csv` | Classification of each pair's open choice |
| `inputs/known_items.json` | The three pairs of the system benchmark (Q37 to Q42), recorded with the inputs and not run at the release |
| `freeze.json` | Pre-run SHA-256 input digests and controller message MD5s |
| `scripts/run_eval.js` | The script that submits the questions |
| `scripts/build_grading_sheet.py`, `scripts/grade_and_join.py` | Scripts that build the randomized grading sheet and join the graded results |
| `controller.csv`, `clarify.csv`, `outcomes.csv` | Controller selections, questionnaires, and final grades |
| `run_ledger.jsonl` | Per-call run log |
| `runs/` | Recorded turn-1, reply, and turn-2 JSON logs (the working folders of the studies are not included; absolute local prefixes in `storage_uri` were shortened to relative paths before publication) |
| `grading/` | Randomized grading sheet (`sheet.csv`), graded sheet (`sheet_graded.csv`), key (`key.csv`), and SHA-256 record (`record.json`) |
| `development/` | The 16-pair study-request development set (`ambiguity_pairs_16.json`, references in `ambiguity_refs_16.json`, four-form prompts in `prompts_64.json`, including Q37 to Q42) and `dev_ledger.jsonl` (`diff_id` records three working versions of the rule, `v1_3spot`, `v2_clean_rule`, `v3_clarify_first`, and the release `51c6a6b5_release`) |

"""Judge calibration: run the shipped LLM judges (v1, workspace/prompts.py) or the candidates (v2, prompts_v2.py) over
the labelled cases through the real engine path (providers.OpenAICompatible + judge() + prompts.judge_prompt) and
report agreement with the human labels.

  python run.py v1 tune        # tune split only (what v2 is tuned on)
  python run.py v2 heldout     # held-out split, run once at the end
  python run.py v2 tune grounded_in_inputs   # one judge only
  REPEAT=1 python run.py v2 all   # second sample into repeat_rows (flip rate)
  python run.py summary        # tables from results-v1.json / results-v2.json

The held-out split is fixed by a seeded, label-stratified shuffle (30% per judge per label), never by hand. heldout_b cases carry their split in cases.jsonl: a second held-out set,
written and labelled after the first held-out run and before any further prompt change.
Key: RUNWARE_API_KEY from the environment, else read from the repo's .env; never printed or written."""
import json
import os
import random
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1]))  # backend/
from workspace import prompts, providers  # noqa: E402

MODEL, BASE = "anthropic:claude@haiku-5.5", "https://api.runware.ai/v1"
JUDGES = ["demo_covered_booth_pain", "grounded_in_inputs", "persona_match"]


def load_cases():
    cases = [json.loads(line) for line in (HERE / "cases.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
    rng = random.Random(20261207)
    for judge in JUDGES:
        for label in (True, False):
            ids = sorted(c["id"] for c in cases if c["judge"] == judge and c["label"] is label and "split" not in c)
            rng.shuffle(ids)
            held = set(ids[:round(0.3 * len(ids))])
            for c in cases:
                if c["id"] in ids:
                    c["split"] = "heldout" if c["id"] in held else "tune"
    return cases


def load_key():
    if os.environ.get("RUNWARE_API_KEY"):
        return
    for line in (HERE.parents[2] / ".env").read_text(encoding="utf-8").splitlines():
        k, _, v = line.partition("=")
        if k.strip() == "RUNWARE_API_KEY":
            os.environ["RUNWARE_API_KEY"] = v.strip().strip('"').strip("'")
            return
    sys.exit("RUNWARE_API_KEY not found")


USAGE = []
_real_post = providers._post


def _counting_post(url, headers, body):  # same request as the engine; only records the usage block
    out = _real_post(url, headers, body)
    USAGE.append(out.get("usage") or {})
    return out


def run_one(provider, case):
    for attempt in (1, 2):  # one retry on a transport or parse error; the error is kept if both fail
        try:
            pid, version, prompt = prompts.judge_prompt(case["judge"], case["inputs"])
            out = providers.judge(provider, case["judge"], prompt, case["inputs"])
            return {"verdict": out["passed"], "rationale": out["rationale"], "prompt_version": version, "error": None}
        except Exception as e:  # noqa: BLE001
            err = f"{type(e).__name__}: {e}"[:300]
    return {"verdict": None, "rationale": None, "prompt_version": None, "error": err}


def run(version, split, only=None):
    load_key()
    if version == "v2":
        sys.path.insert(0, str(HERE))
        import prompts_v2
        prompts.JUDGES = prompts_v2.JUDGES  # in-process swap; the real judge_prompt formats it
    providers._post = _counting_post
    provider = providers.OpenAICompatible(MODEL, BASE, "RUNWARE_API_KEY")
    cases = [c for c in load_cases() if (split == "all" or c["split"] == split) and (not only or c["judge"] in only)]
    with ThreadPoolExecutor(6) as pool:
        rows = list(pool.map(lambda c: run_one(provider, c), cases))
    path = HERE / f"results-{version}.json"
    doc = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {"model": MODEL, "rows": {}, "runs": []}
    key = "repeat_rows" if os.environ.get("REPEAT") else "rows"  # REPEAT=1: a second sample, kept apart to measure flips
    for c, r in zip(cases, rows):
        doc.setdefault(key, {})[c["id"]] = {"judge": c["judge"], "split": c["split"], "label": c["label"], **r}
    tok = {k: sum(u.get(k, 0) for u in USAGE) for k in ("prompt_tokens", "completion_tokens")}
    doc["runs"].append({"split": split, "repeat": key != "rows", "judges": only or JUDGES, "cases": len(cases), "calls": len(USAGE), **tok,
                        "prompt_versions": {j: prompts.JUDGES[j][1] for j in JUDGES}})
    path.write_text(json.dumps(doc, indent=1, ensure_ascii=False), encoding="utf-8")
    print(f"{version} {split}: {len(cases)} cases, {len(USAGE)} calls, {tok}")
    table(doc, split)
    for cid, r in sorted(doc["rows"].items()):
        if (split == "all" or r["split"] == split) and r["verdict"] is not r["label"]:
            print(f"  MISS {cid} label={r['label']} got={r['verdict']} {r['error'] or r['rationale']}")


def metrics(rows):
    n = len(rows)
    ok = sum(r["verdict"] is r["label"] for r in rows)
    fp = sum(r["label"] is False and r["verdict"] is True for r in rows)
    ff = sum(r["label"] is True and r["verdict"] is False for r in rows)
    err = sum(r["verdict"] is None for r in rows)
    return {"n": n, "acc": round(ok / n, 3) if n else None, "false_pass": fp, "false_fail": ff, "errors": err}


def table(doc, split, key="rows"):
    for judge in JUDGES + ["ALL"]:
        rows = [r for r in doc.get(key, {}).values() if judge in ("ALL", r["judge"]) and (split == "all" or r["split"] == split)]
        print(f"  {judge:26} {metrics(rows)}")


if __name__ == "__main__":
    if sys.argv[1] == "summary":
        for v in ("v1", "v2"):
            p = HERE / f"results-{v}.json"
            if p.exists():
                doc = json.loads(p.read_text(encoding="utf-8"))
                for key in ("rows", "repeat_rows"):
                    for s in ("tune", "heldout", "heldout_b", "all"):
                        if key in doc:
                            print(v, key, s)
                            table(doc, s, key)
                print(v, "calls", sum(r["calls"] for r in doc["runs"]), "prompt_tokens",
                      sum(r["prompt_tokens"] for r in doc["runs"]), "completion_tokens",
                      sum(r["completion_tokens"] for r in doc["runs"]))
    else:
        run(sys.argv[1], sys.argv[2], sys.argv[3].split(",") if len(sys.argv) > 3 else None)

"""Plain words -> evaluator, with the live drafter: the reference requirements (backend/evals/byo_reference) drafted by
Runware (anthropic:claude@haiku-5.5), previewed over every lead of the sample, approved, and scored against the
hand-written truth.

Run from api/: python scripts/byo_eval_live.py
Starts its own `wrangler dev --local` from this checkout's worker/ on a free port with a fresh state folder under
api/.runs/bl-<stamp>/; the key (env RUNWARE_API_KEY, else the repo's .env) goes only into a gitignored --env-file
there, which is deleted at the end; it is never printed. Grading stays off, so no built-in judge runs: the only paid calls
are drafts (1, or 2 with the repair round) and LLM-judge previews (at most 5 leads each), capped at 78 in all.
Writes out.json in the state folder and api/.runs/llm-judge/2026-12-07-byo-live.md.
"""
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

API_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(API_DIR / "scripts"))
import live_judge as lj  # noqa: E402  (its server, request and key helpers; WS is set below)

BACKEND = API_DIR.parent / "backend"
sys.path.insert(0, str(BACKEND))
from common.canon import NOW  # noqa: E402
from workspace import generate  # noqa: E402
import load  # noqa: E402
SET = sys.argv[sys.argv.index("--set") + 1] if "--set" in sys.argv else "reference"  # reference (tuned) or heldout
assert SET in ("reference", "heldout"), SET
sys.path.insert(0, str(BACKEND / "evals" / f"byo_{SET}"))
import truth as T  # noqa: E402

lj.WS = "byolive" if SET == "reference" else "byoheld"
OUT_MD = API_DIR / ".runs" / "llm-judge" / ("2026-12-07-byo-live.md" if SET == "reference" else "2026-12-07-byo-heldout.md")
BUDGET = 78
DOCS = [{"name": "team", "text": "Our AE is Dana Ortiz (dana.ortiz@lintwise.example). Kim Achebe and Leo Park are SDRs. "
                                 "An AE touch is an email the AE sends to the lead."}]


def key():
    if os.environ.get("RUNWARE_API_KEY"):
        return os.environ["RUNWARE_API_KEY"]
    for env in (API_DIR.parent / ".env",):  # a worktree reads the main checkout's
        if env.exists():
            for line in env.read_text(encoding="utf-8").splitlines():
                if line.startswith("RUNWARE_API_KEY="):
                    return line.split("=", 1)[1].strip().strip('"')
    raise SystemExit("RUNWARE_API_KEY is not set (env or .env)")


def lead_verdicts(results, person_of):
    """A lead passes when every result on it passes (span-scope drafts give one result per span)."""
    out = {}
    for r in results:
        p = person_of[r["span_id"]]
        out[p] = out.get(p, True) and r["passed"]
    return out


def score(got, want):
    leads = set(got) | set(want)
    agree = sum(1 for p in leads if got.get(p) == want.get(p))
    return agree, len(leads)


def main():
    k = key()
    if not (generate.OUT / "log.jsonl").exists():
        generate.run()
    stamp = time.strftime("%Y%m%d-%H%M%S")
    run = API_DIR / ".runs" / f"bl-{stamp}"  # short: a worktree path plus D1's state path nears the Windows path limit
    run.mkdir(parents=True)
    lj.S.update(worker=API_DIR / "worker", persist=run / "s", devlog=run / "dev.log", envfile=run / "env")
    events = [json.loads(x) for x in load.LOG.read_text(encoding="utf-8").splitlines() if x.strip()]
    events = [e for e in events if e["kind"] == "event"]
    person_of = {e["id"]: e["person_key"] for e in events}
    truth = T.table(events, NOW)
    rows, calls = [], 0
    try:
        r = lj.wrangler("d1", "migrations", "apply", "DB", "--local", "--persist-to", str(lj.S["persist"]))
        assert r.returncode == 0, r.stdout + r.stderr
        lj.start(k)
        assert lj.S["base"].rsplit(":", 1)[1] not in ("8787", "8788", "8795"), lj.S["base"]  # ports other sessions hold
        st, s = lj.call("PUT", "/settings", {"grading": "off", "judge": lj.JUDGE, "allowed_hosts": [], "evaluators": {}})
        assert st == 200, s
        loaded = load.load(lj.S["base"], lj.WS, lj.TOKEN, events_only=True)
        assert lj.call("PUT", "/context-docs", {"docs": DOCS})[0] == 200
        for c in T.CASES:
            row = {"id": c["id"], "covers": c["covers"], "requirement": c["requirement"], "expressible": c.get("expressible", c.get("spec") is not None),
                   "truth": {"pass": sum(truth[c["id"]].values()), "graded": len(truth[c["id"]])}}
            if calls + 2 > BUDGET:
                row["skipped"] = "call budget"
                rows.append(row)
                continue
            t = time.time()
            st, d = lj.call("POST", "/evaluators/drafts", {"requirement": c["requirement"]})
            row["draft"] = {"status": st, "s": round(time.time() - t, 1)}
            if st == 200:
                calls += 1 + d.get("repairs", 0)
                row["spec"], row["repairs"] = d["spec"], d.get("repairs", 0)
            else:
                calls += 2  # upper bound: the first answer and the repair round
                row["refused"] = {"title": d.get("title"), "detail": d.get("detail"), "errors": d.get("errors", [])[:6]}
                rows.append(row)
                continue
            judge = row["spec"]["kind"] == "llm_judge"
            if judge and calls + 5 > BUDGET:
                row["preview"] = "skipped: call budget"
                rows.append(row)
                continue
            st, pv = lj.call("POST", "/evaluators/preview", {"spec": row["spec"], "limit": 5 if judge else 500})
            assert st == 200, (c["id"], pv)
            calls += (pv["graded"] + pv["unjudged"]) if judge else 0
            got = lead_verdicts(pv["results"], person_of)
            agree, n = score(got, truth[c["id"]])
            row["preview"] = {"unit": pv["unit"], "matched": pv["matched"], "pending": pv["pending"], "graded": pv["graded"],
                              "passed": pv["passed"], "warning": pv["warning"], "truncated": pv["truncated"],
                              "agree": agree, "leads": n, "rate": round(agree / n, 3) if n else None,
                              "sample": pv["results"][:2]}
            st, a = lj.call("POST", "/evaluators", {"name": "live_" + c["id"], "spec": row["spec"], "description": c["requirement"][:200],
                                                    "requirement": c["requirement"], "by": "byo_eval_live.py"},
                            {"Idempotency-Key": "byo-live-" + c["id"]})
            row["approve"] = {"status": st, "title": a.get("title") if st >= 400 else None}
            rows.append(row)
    finally:
        lj.stop()
        lj.S["envfile"].unlink(missing_ok=True)
    # the key: never in any stored file, the dev log or any answer
    hits = [str(p) for p in run.rglob("*") if p.is_file() and k.encode() in p.read_bytes()]
    hits += ["answer"] * sum(k in a for a in lj.S["answers"])
    out = {"stamp": stamp, "loaded": loaded, "calls_upper_bound": calls, "key_hits": len(hits), "rows": rows}
    (run / "out.json").write_text(json.dumps(out, indent=1), encoding="utf-8")
    OUT_MD.write_text(report(out), encoding="utf-8")
    shutil.rmtree(run / "s", ignore_errors=True)
    print(json.dumps({"calls_upper_bound": calls, "key_hits": len(hits), "verdicts": [verdict(r) for r in rows]}))


def verdict(r):
    if "refused" in r:
        return "refused"
    p = r.get("preview")
    if not isinstance(p, dict):
        return "not run"
    return "correct" if p["rate"] is not None and p["rate"] >= 0.95 and not (r["spec"]["kind"] == "llm_judge") else "wrong"


def compact(spec):
    if spec.get("scope") == "trace" and spec["kind"] == "rule":
        m = lambda x: x["event_name"] + "".join(f" {w['field'].split('.')[-1]}={w['value']}" for w in x["where"])  # noqa: E731
        lead = ", ".join(f"{w['field'][5:]} {w['op']} {w['value']}" for w in spec["applies_to"]["lead"]) or "every lead"
        win = f"{spec['order']} {m(spec['anchor'])}" + (f" within {spec['within_h']:g} h" if spec["within_h"] is not None else "") if spec["anchor"] else "on the lead"
        return f"trace: [{lead}] {spec['expect']} {m(spec['target'])} {win}"
    return json.dumps(spec)[:160]


def report(out):
    rows = out["rows"]
    v = [verdict(r) for r in rows]
    expressible = [r for r in rows if r["expressible"]]
    ok = sum(1 for r in expressible if verdict(r) == "correct")
    lines = [
        f"# Plain words to evaluator, live drafter (Runware, Claude Haiku 5.5), {SET} set, 2026-12-07", "",
        "Goal: Talia states a requirement in plain words and gets an evaluator that grades it correctly.", "",
        f"Rerun: `cd api && python scripts/byo_eval_live.py --set {SET}`. Run of record: `api/.runs/bl-{out['stamp']}/out.json` (gitignored).", "",
        "## Setup", "",
        f"- Local Worker from this branch (`wrangler dev --local`), workspace `{lj.WS}`, fixed clock {lj.CLOCK}, grading off (no built-in judge calls).",
        f"- Source events ingested: {out['loaded']['added']} (every lead of the sample log).",
        f"- Judge and drafter: `{lj.JUDGE['model']}` at `{lj.JUDGE['base_url']}`. One context doc (`team`): \"{DOCS[0]['text']}\"",
        f"- Truth: `backend/evals/byo_{SET}/truth.py`, one hand-written function per requirement, independent of the engine.",
        "- Agreement: over every lead that the truth or the drafted evaluator grades; a lead passes when all its results pass.", "",
        "## Results", "",
        f"**{ok} of {len(expressible)} expressible requirements** drafted into evaluators that agree with the truth on at least 95% of leads. "
        f"Refused: {v.count('refused')}. Wrong: {v.count('wrong')}. Not run: {v.count('not run')}.", "",
        "| id | covers | requirement | drafted spec | matched | truth pass / graded | agreement | approve | verdict |",
        "|---|---|---|---|---|---|---|---|---|"]
    for r, vv in zip(rows, v):
        p = r.get("preview") if isinstance(r.get("preview"), dict) else None
        spec = compact(r["spec"]) if "spec" in r else f"refused: {r['refused']['title']}: {(r['refused']['detail'] or '')[:140]}" if "refused" in r else r.get("skipped", "")
        rep = " (after 1 repair)" if r.get("repairs") else ""
        agreement = f"{p['agree']} / {p['leads']} ({p['rate']})" if p else "-"
        lines.append(f"| {r['id']} | {r['covers']} | {r['requirement']} | `{spec}`{rep} | {p['matched'] if p else '-'} | "
                     f"{r['truth']['pass']} / {r['truth']['graded']} | {agreement} | {r.get('approve', {}).get('status', '-')} | {vv} |")
    lines += ["", "## Calls and the key", "",
              f"- Runware calls: at most {out['calls_upper_bound']} (drafts 1 each, 2 with a repair round; refusals counted at their upper bound), budget 80.",
              f"- Key bytes found in the run folder (D1 state, dev log, out.json) and in every API answer: {out['key_hits']}. The env file holding it was deleted before the scan.",
              "", "Not verified:",
              "- Runware's own bill: the call count is counted from the API answers, as an upper bound.",
              "- Run-to-run spread of the drafter: this is one run; the drafter is sampled at the provider's default temperature.",
              "- A deployed Worker or remote D1: local only.",
              "- LLM-judge drafts are previewed on at most 5 leads (budget), so they are never counted as correct here."]
    return "\n".join(lines) + "\n"


if __name__ == "__main__":
    main()

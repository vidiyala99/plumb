"""Load her drafts into a running local Plumb and print what each page shows (briefs/aws-list-runbook.md step 3-4).

  python -I scripts/aws_list/run.py <drafts.jsonl> <base url> <workspace> <env file with TOKEN_<WS>> [<out.json>]

Uses scripts/realdata/run_plumb.py's ingest (batches, retries on a dropped batch, idempotent replay) and reads the API
the pages read: /channels (funnel + leak), /traces totals (Lead health), /accounts, /incidents, /meta.
"""
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "realdata"))
from run_plumb import all_pages, call, ingest  # noqa: E402


def totals(base, ws, tok, **q):
    st, o = call(base, ws, tok, "GET", "/traces?" + "&".join(f"{k}={v}" for k, v in q.items()) + "&page_size=1")
    return o.get("total") if st == 200 else {"status": st, "error": o}


def main(drafts, base, ws, env, out=None):
    tok = dict(l.strip().split("=", 1) for l in Path(env).read_text().splitlines() if "=" in l)[f"TOKEN_{ws.upper().replace('-', '_')}"]
    lines = [x for x in Path(drafts).read_text(encoding="utf-8").splitlines() if x.strip()]
    t = time.time()
    res = {"ingest": ingest(base, ws, tok, lines)}
    res["ingest_s"] = round(time.time() - t, 1)
    res["ingest"].pop("batch_s", None)
    res["channels"] = call(base, ws, tok, "GET", "/channels")[1]
    ev = next((c for c in res["channels"].get("channels", []) if c["channel"] == "events"), None)
    res["page"] = {
        "events_funnel": ev and {"outcome": ev["outcome"], "stages": ev.get("stages"), "leak": ev.get("leak")},
        "lead_health": {k: totals(base, ws, tok, channel="events", **q) for k, q in {
            "all": {}, "qualified": {"qualified": "yes"}, "no_reply": {"outcome": "stalled_first_email"},
            "never_contacted": {"outcome": "no_first_email"}, "unqualified": {"qualified": "unqualified"},
            "hot": {"rating": "Hot"}, "hot_never_contacted": {"rating": "Hot", "outcome": "no_first_email"}}.items()},
        "traces": {k: totals(base, ws, tok, kind=k) for k in ("lead", "deal", "account")},
        "fixes": len(res["channels"].get("fixes", [])), "warnings": len(res["channels"].get("warnings", [])),
    }
    acc = all_pages(base, ws, tok, "/accounts")
    res["page"]["accounts"] = {"total": acc.get("total"), "first": acc.get("items", [])[:3]}
    res["incidents"] = call(base, ws, tok, "GET", "/incidents")[1]
    res["meta"] = call(base, ws, tok, "GET", "/meta")[1]
    if out:
        Path(out).write_text(json.dumps(res, indent=1), encoding="utf-8")
    print(json.dumps({"ingest": res["ingest"], "ingest_s": res["ingest_s"], **res["page"]}, indent=1)[:6000])


if __name__ == "__main__":
    main(*sys.argv[1:])

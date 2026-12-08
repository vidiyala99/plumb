"""workspace.json: a read-out of the log in LangSmith's objects (projects -> traces -> spans, evaluators + feedback,
monitors + alerts, datasets + experiments, playground, annotation queues). A pure function of the log rows: nothing
here is typed in, so every count recomputes from the log (tests/test_workspace.py checks that)."""
from collections import Counter

from common.canon import NOW, iso
from shape_b.replay import view

from . import annotations, evaluators, experiment, monitors, traces
from .connectors import CONNECTED

LIMITS = [
    "Sample data: fictional companies on .example domains and fictional people; raw records made by workspace/synth.py.",
    "LLM-judge verdicts in the sample come from the deterministic stub provider (rules standing in for a model); "
    "with her own key the same prompts go to the provider she picks.",
    "Replay is exact only for rules (routing, first-touch timing). Meeting figures under a rule change are estimates: "
    "they compare fast- and slow-followed leads in the dataset, and Hot leads are both routed to the AE (faster) and "
    "likelier to meet, so the estimate overstates the effect.",
    "Monitors and online evaluators only fire for moments after the workspace connected (" + iso(CONNECTED) + ").",
]


def _rate(k, n):
    return round(k / n, 3) if n else None


def build(log, now=NOW):
    v = view(log, now)
    trs, spans = traces.build(v.events, now)
    rolls, roll_spans = traces.rollups(v.events, now)
    span_of = {s["id"]: s for s in spans}
    labels = {o["decision_id"]: o for o in v.outcomes if o["result"]["kind"] == "review"}
    feedback = []
    for d in (d for d in v.decisions if d["layer"] == "eval"):
        lab = labels.get(d["id"])
        feedback.append({"id": d["id"], "evaluator": d["decided_by"]["name"], "version": d["decided_by"]["version"],
                         "kind": evaluators.REGISTRY[d["decided_by"]["name"]]["kind"], "project": d["funnels"][0],
                         "trace_id": span_of[d["target_event"]]["trace_id"], "span_id": d["target_event"], "at": d["decided_at"],
                         "passed": d["passed"], "rationale": d["rationale"], "judge": d["judge"],
                         "label": {"right": lab["result"]["right"], "by": lab["result"]["by"], "at": lab["resolved_at"],
                                   "note": lab["result"]["note"]} if lab else None, "in_queue": annotations.in_queue(d)})
    alerts = [{"id": d["id"], "monitor": d["decided_by"]["name"].removeprefix("monitor:"), "version": d["decided_by"]["version"],
               "project": d["funnels"][0], "trace_id": span_of[d["stall_event"]]["trace_id"], "span_id": d["stall_event"],
               "fired_at": d["decided_at"], "reason": d["reason"]}
              for d in v.decisions if d["layer"] == "stall" and d["decided_by"]["name"].startswith("monitor:")]
    for s in spans:
        s["feedback"] = [f["id"] for f in feedback if f["span_id"] == s["id"]]
    for s in roll_spans:  # a deal or account span carries the grades of the event it shows
        s["feedback"] = [f["id"] for f in feedback if f["span_id"] == s.get("event_id")]
    projects = []
    for name in sorted({t["project"] for t in trs}):
        ts = [t for t in trs if t["project"] == name]
        fb = [f for f in feedback if f["project"] == name]
        projects.append({"name": name, "traces": len(ts), "spans": sum(t["span_count"] for t in ts),
                         "errors": sum(t["error_count"] for t in ts), "llm_calls": sum(t["llm_calls"] for t in ts),
                         "tokens": sum(t["tokens"] for t in ts), "cost_usd": round(sum(t["cost_usd"] for t in ts), 6),
                         "alerts": sum(a["project"] == name for a in alerts),
                         "feedback": {e: {"runs": sum(f["evaluator"] == e for f in fb),
                                          "passed": sum(f["evaluator"] == e and f["passed"] for f in fb)} for e in evaluators.REGISTRY}})
    evs = []
    for name, reg in evaluators.REGISTRY.items():
        fb = [f for f in feedback if f["evaluator"] == name]
        lab = [f for f in fb if f["label"]]
        evs.append({"name": name, **reg, "judge": fb[0]["judge"] if fb else None, "runs": len(fb),
                    "passed": sum(f["passed"] for f in fb), "pass_rate": _rate(sum(f["passed"] for f in fb), len(fb)),
                    "labelled": len(lab), "agreed": sum(f["label"]["right"] for f in lab),
                    "agreement": _rate(sum(f["label"]["right"] for f in lab), len(lab))})
    mons = [{"name": n, **reg, "fired": sum(a["monitor"] == n for a in alerts)} for n, reg in monitors.REGISTRY.items()]
    exp_rows = [d for d in v.decisions if d["layer"] == "experiment"]
    replayed = experiment.replay(log, now) if exp_rows else None
    queue = [f for f in feedback if f["in_queue"]]
    trace_of = {t["person"]: t["id"] for t in trs if t["person"]}
    contact_person = {e["raw"]["row"]["id"]: e["person_key"] for e in v.events
                      if e["event_name"] == "crm" and e["fields"]["action"] == "contact_created"}
    play = [{"id": e["id"], "at": e["occurred_at"], "prompt_id": e["fields"]["prompt_id"], "prompt_version": e["fields"]["prompt_version"],
             "byok": e["fields"]["byok"], "ran_on": {"provider": e["fields"]["provider"], "model": e["fields"]["model"]},
             "inputs": e["fields"]["inputs"], "output": e["fields"]["output"],
             "lead_trace_id": trace_of.get(contact_person.get(e["raw"]["row"]["links"]["hubspot_contact_id"]))}
            for e in v.events if e["source"]["system"] == "playground"]
    return {
        "meta": {"now": iso(now), "connected": iso(CONNECTED), "log_rows": dict(sorted(Counter(r["kind"] for r in log).items())),
                 "limits": LIMITS},
        "projects": projects, "traces": trs, "spans": spans, "rollups": rolls, "rollup_spans": roll_spans,
        "evaluators": evs, "feedback": feedback,
        "monitors": mons, "alerts": alerts,
        "datasets": [{**experiment.DATASET, "examples": [{"trace_id": r["trace_id"], "inputs": {"scan_at": r["scan_at"], "account": r["account"]},
                                                          "reference": {"meeting_14d": r["meeting_14d"], "replied_30d": r["replied_30d"]}}
                                                         for r in (replayed or {"rows": []})["rows"]]}],
        "experiments": [{"id": d["id"], "dataset": experiment.DATASET["name"], "change": experiment.CHANGE, "decided_at": d["decided_at"],
                         "metric": d["metric"], "predicted_effect_pts": d["predicted_effect_pts"], "predicted": d["predicted"],
                         "flips": d["flips"], "resolution": d["resolution"], "summary": replayed["summary"], "rows": replayed["rows"],
                         "limits": [LIMITS[2], "AE daily capacity is the most first emails the AE sent on one day in the dataset; "
                                               "overflow slips one day."]} for d in exp_rows],
        "playground": play,
        "annotation_queues": [{**annotations.QUEUE, "items": [f["id"] for f in queue],
                               "pending": sum(f["label"] is None for f in queue), "labelled": sum(f["label"] is not None for f in queue)}],
    }

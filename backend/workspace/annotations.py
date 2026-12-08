"""Annotation clicks (our app's annotation queue export) -> outcome rows. A click marks one evaluator verdict right or
wrong; that is the verdict's pre-registered resolution (REVIEW), and the graders' ground truth."""
from common.canon import sha

from .connectors import finish, load

QUEUE = {"name": "judge-review", "rule": "every LLM-judge verdict on a call, plus every failed LLM-judge verdict"}


def in_queue(d):
    return d["layer"] == "eval" and d["decided_by"]["kind"] == "model" and \
        (d["decided_by"]["name"] == "demo_covered_booth_pain" or not d["passed"])


def rows(raw, log):
    path = raw / "annotations" / "clicks.jsonl"
    decisions = {r["id"]: r for r in log if r["kind"] == "decision"}
    out = []
    for c in load(path) if path.exists() else []:
        d = decisions[c["feedback_id"]]
        out.append(finish({"v": "b1", "kind": "outcome", "observed_at": c["at"], "decision_id": d["id"],
                           "rule_id": d["resolution"]["rule_id"], "resolved_at": c["at"],
                           "result": {"kind": "review", "right": c["value"] == "right", "by": c["by"], "note": c["note"]}},
                          "oc_" + sha(["annotation", c["id"]])[:20]))
    return out

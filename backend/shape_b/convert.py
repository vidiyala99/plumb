"""Shape B fixture: facts -> fixture/log.jsonl (one ordered log). Run: python -m shape_b.convert (from backend/)."""
import json
from datetime import timedelta
from pathlib import Path

from common import facts as F
from common.canon import content_hash, iso, parse, rule_id, sha
from .validate import event_id, validate

V, MAPPING = "b1", "m1"
FIXTURE = Path(__file__).parent / "fixture"
EVENT_KEYS = ("event_name", "account_key", "person_key", "source", "occurred_at", "occurred_at_precision",
              "observed_at", "raw", "caveats", "fields")
ORDER = {"event": 0, "decision": 1, "action": 2, "outcome": 3, "correction": 4}


def finish(row, rid):
    return {"id": rid, "content_hash": content_hash(row), **row}


def horizon(decided_at, rule):
    days = rule.get("within_days") or rule.get("measure_after_days")
    return iso(parse(decided_at) + timedelta(days=days)) if days else None


def build():
    f = F.build()
    rows, ev = [], {}
    for e in f.events:
        row = {"v": V, "kind": "event", "mapping_version": MAPPING, **{k: e[k] for k in EVENT_KEYS}}
        rows.append(finish(row, event_id(row)))
        ev[e["ref"]] = rows[-1]["id"]
    ids = {d["ref"]: "dc_" + sha(d["ref"])[:20] for d in f.decisions}
    for d in f.decisions:
        body = {k: v for k, v in d.items() if k not in ("ref", "evidence", "resolution")}
        rule = d["resolution"]["rule"]
        if body["layer"] == "queue":
            body.setdefault("period", None)
            if body["cooling"] and body["cooling"]["anchor_event"]:
                body["cooling"] = {**body["cooling"], "anchor_event": ev[body["cooling"]["anchor_event"]]}
        if body["layer"] == "stall":
            body["stall_event"] = ev[body["stall_event"]]
        if body["layer"] == "leak":
            body["members"] = [{**m, "cause_event": ev[m["cause_event"]]} for m in body["members"]]
        if body["layer"] == "experiment":
            body["flips"] = [{**x, "past_decision": ids.get(x["past_decision"])} for x in body["flips"]]
        row = {"v": V, "kind": "decision", "observed_at": d["decided_at"], **body,
               "evidence": [ev[r] for r in d["evidence"]],
               "resolution": {"rule_id": rule_id(rule), "horizon_at": horizon(d["decided_at"], rule), "rule": rule}}
        rows.append(finish(row, ids[d["ref"]]))
    for a in f.actions:
        row = {"v": V, "kind": "action", "observed_at": a["observed_at"], "decision_id": ids[a["decision"]],
               "action": a["action"], "by": a["by"], "at": a["at"], "arm": a.get("arm"), "subject": a.get("subject"),
               "edited_body": None}
        rows.append(finish(row, "ac_" + sha(a["ref"])[:20]))
    for o in f.outcomes:
        result = dict(o["result"])
        if "evidence" in result:
            result["evidence"] = [ev[r] for r in result["evidence"]]
        row = {"v": V, "kind": "outcome", "observed_at": o["observed_at"], "decision_id": ids[o["decision"]],
               "rule_id": o["rule_id"], "resolved_at": o["resolved_at"], "result": result}
        rows.append(finish(row, "oc_" + sha(o["ref"])[:20]))
    rows.sort(key=lambda r: (r["observed_at"], ORDER[r["kind"]]))  # append order
    return rows


def write(log, folder=FIXTURE):
    folder.mkdir(exist_ok=True)
    with open(folder / "log.jsonl", "w", encoding="utf-8", newline="\n") as fh:
        for r in log:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")


def read(folder=FIXTURE):
    return [json.loads(line) for line in (folder / "log.jsonl").read_text(encoding="utf-8").splitlines()]


if __name__ == "__main__":
    log = build()
    errs = validate(log)
    if errs:
        raise SystemExit("\n".join(errs[:20]))
    write(log)
    print(f"shape B: {len(log)} rows -> {FIXTURE}")


def remap(log, remap_fields, version, at):
    """Fix a wrong event format without rewriting: for each event whose fields change, append the re-mapped event
    (new id, since the mapping version is part of it) and a correction that cancels the old one and names its
    replacement. Decisions keep citing the rows they saw."""
    out = list(log)
    for e in log:
        if e["kind"] != "event" or remap_fields(e) == e["fields"]:
            continue
        row = {k: v for k, v in e.items() if k not in ("id", "content_hash")}
        row.update(mapping_version=version, fields=remap_fields(e), observed_at=iso(at))
        new = finish(row, event_id(row))
        fix = {"v": V, "kind": "correction", "observed_at": iso(at), "target_id": e["id"], "cancels": True,
               "reason": f"re-mapped from raw under {version}", "replacement_id": new["id"], "at": iso(at)}
        out += [new, finish(fix, "co_" + sha([e["id"], version])[:20])]
    return out

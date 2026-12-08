"""Shape A fixture: facts -> fixture/events.jsonl + fixture/decisions.jsonl. Run: python -m shape_a.convert (from backend/)."""
import json
from datetime import timedelta
from pathlib import Path

from common import facts as F
from common.canon import content_hash, parse, iso, rule_id, sha
from .validate import event_id, validate

V, MAPPING = "a1", "m1"
FIXTURE = Path(__file__).parent / "fixture"
EVENT_KEYS = ("event_name", "account_key", "person_key", "source", "occurred_at", "occurred_at_precision",
              "observed_at", "raw", "caveats", "fields")


def _finish(row, rid):
    return {"id": rid, "content_hash": content_hash(row), **row}


def horizon(decided_at, rule):
    days = rule.get("within_days") or rule.get("measure_after_days")
    return iso(parse(decided_at) + timedelta(days=days)) if days else None


def build():
    f = F.build()
    events, ev = [], {}
    for e in f.events:
        row = {"v": V, "mapping_version": MAPPING, **{k: e[k] for k in EVENT_KEYS}}
        rid = event_id(row)
        events.append(_finish(row, rid))
        ev[e["ref"]] = events[-1]
    ids = {d["ref"]: "dc_" + sha(d["ref"])[:20] for d in f.decisions}
    rows = []
    for d in f.decisions:
        body = {k: v for k, v in d.items() if k not in ("ref", "evidence", "resolution")}
        rule = d["resolution"]["rule"]
        if body["layer"] == "queue":
            body.setdefault("period", None)
            if body["cooling"] and body["cooling"]["anchor_event"]:
                body["cooling"] = {**body["cooling"], "anchor_event": ev[body["cooling"]["anchor_event"]]["id"]}
        if body["layer"] == "stall":
            body["stall_event"] = ev[body["stall_event"]]["id"]
        if body["layer"] == "leak":
            body["members"] = [{**m, "cause_event": ev[m["cause_event"]]["id"]} for m in body["members"]]
        if body["layer"] == "experiment":
            body["flips"] = [{**x, "past_decision": ids.get(x["past_decision"])} for x in body["flips"]]
        row = {"v": V, "kind": "decision", "observed_at": d["decided_at"], **body,
               "evidence": [{"event_id": ev[r]["id"], "content_hash": ev[r]["content_hash"]} for r in d["evidence"]],
               "resolution": {"rule_id": rule_id(rule), "horizon_at": horizon(d["decided_at"], rule), "rule": rule}}
        rows.append(_finish(row, ids[d["ref"]]))
    for a in f.actions:
        row = {"v": V, "kind": "action", "observed_at": a["observed_at"], "decision_id": ids[a["decision"]],
               "action": a["action"], "by": a["by"], "at": a["at"], "arm": a.get("arm"), "subject": a.get("subject"),
               "edited_body": None}
        rows.append(_finish(row, "ac_" + sha(a["ref"])[:20]))
    for o in f.outcomes:
        result = dict(o["result"])
        if "evidence" in result:
            result["evidence"] = [ev[r]["id"] for r in result["evidence"]]
        row = {"v": V, "kind": "outcome", "observed_at": o["observed_at"], "decision_id": ids[o["decision"]],
               "rule_id": o["rule_id"], "resolved_at": o["resolved_at"], "result": result}
        rows.append(_finish(row, "oc_" + sha(o["ref"])[:20]))
    order = {"decision": 0, "action": 1, "outcome": 2, "correction": 3}
    rows.sort(key=lambda r: (r["observed_at"], order[r["kind"]]))  # append order
    events.sort(key=lambda r: r["observed_at"])
    return {"events": events, "decisions": rows}


def write(store, folder=FIXTURE):
    folder.mkdir(exist_ok=True)
    for name in ("events", "decisions"):
        with open(folder / f"{name}.jsonl", "w", encoding="utf-8", newline="\n") as fh:
            for r in store[name]:
                fh.write(json.dumps(r, ensure_ascii=False, sort_keys=False) + "\n")


def read(folder=FIXTURE):
    return {name: [json.loads(line) for line in (folder / f"{name}.jsonl").read_text(encoding="utf-8").splitlines()]
            for name in ("events", "decisions")}


if __name__ == "__main__":
    store = build()
    errs = validate(store)
    if errs:
        raise SystemExit("\n".join(errs[:20]))
    write(store)
    print(f"shape A: {len(store['events'])} event rows, {len(store['decisions'])} decision-log rows -> {FIXTURE}")


def rebuild(store, remap, version):
    """Fix a wrong event format: re-map every event from its raw part under a new mapping version.

    Ids stay (they come from the source record, not the mapping), so decisions still resolve their evidence; the
    pinned content hashes no longer match, which validate.drift() reports. The decision log is not touched.
    """
    events = []
    for e in store["events"]:
        row = {k: v for k, v in e.items() if k not in ("id", "content_hash")}
        row.update(mapping_version=version, fields=remap(e))
        events.append(_finish(row, e["id"]))
    return {"events": events, "decisions": list(store["decisions"])}

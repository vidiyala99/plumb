"""Shape A validator: schema.json per row, then the cross-row rules.

Store = {"events": [event_row...], "decisions": [decision/action/outcome/correction rows...]}.
Each rule is a function in RULES(store, index) -> list of error strings; mutation_check.py switches them off one at a time.
"""
import json
from pathlib import Path

from common.canon import content_hash, rule_id, sha
from common.jsonschema_lite import validate as schema_validate

SCHEMA = json.loads((Path(__file__).parent / "schema.json").read_text(encoding="utf-8"))


class Rejected(ValueError):
    pass


def event_id(row):
    s = row["source"]
    return "ev_" + sha([s["system"], s["source_ref"], row["raw"]["unit"], row["raw"]["row_hash"]])[:20]


def event_refs(row):
    """Every event id a decision-log row points at."""
    refs = [e["event_id"] for e in row.get("evidence", [])]
    refs += [m["cause_event"] for m in row.get("members", [])]
    refs += [row[k] for k in ("stall_event",) if row.get(k)]
    refs += [(row.get("cooling") or {}).get("anchor_event")] if (row.get("cooling") or {}).get("anchor_event") else []
    refs += (row.get("result") or {}).get("evidence", [])
    return refs


def r_schema(store, ix):
    errs = [f"schema: {r.get('id')}: {e}" for r in store["events"]
            for e in schema_validate(r, {"$ref": "#/$defs/event_row"}, SCHEMA)]
    return errs + [f"schema: {r.get('id')}: {e}" for r in store["decisions"]
                   for e in schema_validate(r, {"$ref": "#/$defs/decision_log_row"}, SCHEMA)]


def r_hash_matches(store, ix):
    return [f"hash_matches: {r['id']}: content_hash does not match the row" for log in store.values() for r in log
            if r.get("content_hash") != content_hash(r)]


def r_id_from_natural_key(store, ix):
    return [f"id_from_natural_key: {r['id']}: event id must be {event_id(r)}" for r in store["events"] if r["id"] != event_id(r)]


def r_one_mapping_version(store, ix):
    versions = {r["mapping_version"] for r in store["events"]}
    return [f"one_mapping_version: event log mixes {sorted(versions)}; rebuild it whole"] if len(versions) > 1 else []


def _seen(log):
    seen = {}
    for r in log:
        seen.setdefault(r["id"], []).append(r["content_hash"])
    return seen


def r_no_duplicate_row(store, ix):
    return [f"no_duplicate_row: {i}: same row stored {len(h)} times" for log in store.values()
            for i, h in _seen(log).items() if len(h) > len(set(h))]


def r_no_edit(store, ix):
    return [f"no_edit: {i}: {len(set(h))} different contents under one id" for log in store.values()
            for i, h in _seen(log).items() if len(set(h)) > 1]


def r_parent_exists(store, ix):
    return [f"parent_exists: {r['id']}: decision {r['decision_id']} not in the log" for r in store["decisions"]
            if r["kind"] in ("action", "outcome") and ix["dlog"].get(r["decision_id"], {}).get("kind") != "decision"]


def r_correction_target_exists(store, ix):
    return [f"correction_target_exists: {r['id']}: {k} {r[k]} not in the decision log" for r in store["decisions"]
            if r["kind"] == "correction" for k in ("target_id", "replacement_id") if r[k] and r[k] not in ix["dlog"]]


def r_evidence_exists(store, ix):
    return [f"evidence_exists: {r['id']}: event {e} not in the event log" for r in store["decisions"]
            for e in event_refs(r) if e not in ix["events"]]


def r_evidence_known_at_decision(store, ix):
    return [f"evidence_known_at_decision: {r['id']}: cites {e['event_id']} observed after the decision"
            for r in store["decisions"] if r["kind"] == "decision" for e in r["evidence"]
            if e["event_id"] in ix["events"] and ix["events"][e["event_id"]]["observed_at"] > r["decided_at"]]


def r_outcome_after_decision(store, ix):
    return [f"outcome_after_decision: {r['id']}: resolved {r['resolved_at']} before the decision" for r in store["decisions"]
            if r["kind"] == "outcome" and r["decision_id"] in ix["dlog"]
            and r["resolved_at"] < ix["dlog"][r["decision_id"]]["decided_at"]]


def r_outcome_rule_matches(store, ix):
    return [f"outcome_rule_matches: {r['id']}: resolved under {r['rule_id']}, decision registered "
            f"{ix['dlog'][r['decision_id']]['resolution']['rule_id']}" for r in store["decisions"]
            if r["kind"] == "outcome" and r["decision_id"] in ix["dlog"]
            and r["rule_id"] != ix["dlog"][r["decision_id"]]["resolution"]["rule_id"]]


def r_rule_id_matches_body(store, ix):
    return [f"rule_id_matches_body: {r['id']}: rule_id is not the hash of its rule" for r in store["decisions"]
            if r["kind"] == "decision" and r["resolution"]["rule_id"] != rule_id(r["resolution"]["rule"])]


RULES = {
    "schema": r_schema, "hash_matches": r_hash_matches, "id_from_natural_key": r_id_from_natural_key,
    "one_mapping_version": r_one_mapping_version, "no_duplicate_row": r_no_duplicate_row, "no_edit": r_no_edit,
    "parent_exists": r_parent_exists, "correction_target_exists": r_correction_target_exists,
    "evidence_exists": r_evidence_exists, "evidence_known_at_decision": r_evidence_known_at_decision,
    "outcome_after_decision": r_outcome_after_decision, "outcome_rule_matches": r_outcome_rule_matches,
    "rule_id_matches_body": r_rule_id_matches_body,
}


def validate(store):
    ix = {"events": {r["id"]: r for r in store["events"]}, "dlog": {}}
    for r in store["decisions"]:
        ix["dlog"].setdefault(r["id"], r)
    return [e for rule in RULES.values() for e in rule(store, ix)]


def append(store, log, row):
    """Append one row. Same id and content again is a no-op ('duplicate'); anything invalid raises Rejected."""
    trial = {**store, log: store[log] + [row]}
    errs = validate(trial)
    if not errs:
        store[log].append(row)
        return "added"
    if all(e.startswith("no_duplicate_row:") for e in errs):
        return "duplicate"
    raise Rejected(errs)


def drift(store):
    """Decisions whose cited events changed content since the decision (after a rebuild). Visible, not silent."""
    ix = {r["id"]: r for r in store["events"]}
    return [(r["id"], e["event_id"]) for r in store["decisions"] if r["kind"] == "decision" for e in r["evidence"]
            if e["event_id"] in ix and ix[e["event_id"]]["content_hash"] != e["content_hash"]]

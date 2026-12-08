"""Shape B validator: schema.json per row, then the cross-row rules, over one ordered log.

Each rule is a function in RULES(log, index) -> list of error strings; mutation_check.py switches them off one at a time.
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
    return "ev_" + sha([s["system"], s["source_ref"], row["raw"]["unit"], row["raw"]["row_hash"], row["mapping_version"]])[:20]


def event_refs(row):
    refs = list(row.get("evidence", []))
    refs += [m["cause_event"] for m in row.get("members", [])]
    refs += [row["stall_event"]] if row.get("stall_event") else []
    refs += [row["target_event"]] if row.get("target_event") else []
    refs += [(row.get("cooling") or {}).get("anchor_event")] if (row.get("cooling") or {}).get("anchor_event") else []
    refs += (row.get("result") or {}).get("evidence", [])
    return refs


def all_refs(row):
    """Every id a row points at, of any kind."""
    refs = event_refs(row) + [row[k] for k in ("decision_id", "target_id", "replacement_id") if row.get(k)]
    return refs + [x["past_decision"] for x in row.get("flips", []) if x["past_decision"]]


def r_schema(log, ix):
    return [f"schema: {r.get('id')}: {e}" for r in log for e in schema_validate(r, {"$ref": "#/$defs/row"}, SCHEMA)]


def r_hash_matches(log, ix):
    return [f"hash_matches: {r['id']}: content_hash does not match the row" for r in log if r.get("content_hash") != content_hash(r)]


def r_id_from_natural_key(log, ix):
    return [f"id_from_natural_key: {r['id']}: event id must be {event_id(r)}" for r in log
            if r["kind"] == "event" and r["id"] != event_id(r)]


def _seen(log):
    seen = {}
    for r in log:
        seen.setdefault(r["id"], []).append(r["content_hash"])
    return seen


def r_no_duplicate_row(log, ix):
    return [f"no_duplicate_row: {i}: same row stored {len(h)} times" for i, h in _seen(log).items() if len(h) > len(set(h))]


def r_no_edit(log, ix):
    return [f"no_edit: {i}: {len(set(h))} different contents under one id" for i, h in _seen(log).items() if len(set(h)) > 1]


def r_refs_point_backwards(log, ix):
    return [f"refs_point_backwards: {r['id']}: points at {ref}, which is below it" for n, r in enumerate(log)
            for ref in all_refs(r) if ref in ix["pos"] and ix["pos"][ref] > n]


def r_appended_in_time_order(log, ix):
    # observed_at is self-declared; tying it to log order stops a backdated row from rewriting the past record
    return [f"appended_in_time_order: {log[n]['id']}: observed_at {log[n]['observed_at']} is before the row above it "
            f"({log[n - 1]['observed_at']})" for n in range(1, len(log)) if log[n]["observed_at"] < log[n - 1]["observed_at"]]


def r_parent_exists(log, ix):
    return [f"parent_exists: {r['id']}: decision {r['decision_id']} not in the log" for r in log
            if r["kind"] in ("action", "outcome") and ix["row"].get(r["decision_id"], {}).get("kind") != "decision"]


def r_correction_target_exists(log, ix):
    return [f"correction_target_exists: {r['id']}: {k} {r[k]} not in the log" for r in log
            if r["kind"] == "correction" for k in ("target_id", "replacement_id") if r[k] and r[k] not in ix["row"]]


def r_evidence_exists(log, ix):
    return [f"evidence_exists: {r['id']}: event {e} not in the log" for r in log
            for e in event_refs(r) if ix["row"].get(e, {}).get("kind") != "event"]


def r_evidence_known_at_decision(log, ix):
    return [f"evidence_known_at_decision: {r['id']}: cites {e} observed after the decision" for r in log
            if r["kind"] == "decision" for e in r["evidence"]
            if e in ix["row"] and ix["row"][e]["observed_at"] > r["decided_at"]]


def r_outcome_after_decision(log, ix):
    return [f"outcome_after_decision: {r['id']}: resolved {r['resolved_at']} before the decision" for r in log
            if r["kind"] == "outcome" and r["decision_id"] in ix["row"]
            and r["resolved_at"] < ix["row"][r["decision_id"]]["decided_at"]]


def r_outcome_rule_matches(log, ix):
    return [f"outcome_rule_matches: {r['id']}: resolved under {r['rule_id']}, decision registered "
            f"{ix['row'][r['decision_id']]['resolution']['rule_id']}" for r in log
            if r["kind"] == "outcome" and r["decision_id"] in ix["row"]
            and r["rule_id"] != ix["row"][r["decision_id"]]["resolution"]["rule_id"]]


def r_outcome_kind_matches_rule(log, ix):
    # a review click must not land on a decision judged by an event window, nor the reverse
    return [f"outcome_kind_matches_rule: {r['id']}: {r['result']['kind']} result on a "
            f"{ix['row'][r['decision_id']]['resolution']['rule']['kind']} rule" for r in log
            if r["kind"] == "outcome" and r["decision_id"] in ix["row"]
            and r["result"]["kind"] != ix["row"][r["decision_id"]]["resolution"]["rule"]["kind"]]


def r_rule_id_matches_body(log, ix):
    return [f"rule_id_matches_body: {r['id']}: rule_id is not the hash of its rule" for r in log
            if r["kind"] == "decision" and r["resolution"]["rule_id"] != rule_id(r["resolution"]["rule"])]


RULES = {
    "schema": r_schema, "hash_matches": r_hash_matches, "id_from_natural_key": r_id_from_natural_key,
    "no_duplicate_row": r_no_duplicate_row, "no_edit": r_no_edit, "refs_point_backwards": r_refs_point_backwards,
    "appended_in_time_order": r_appended_in_time_order,
    "parent_exists": r_parent_exists, "correction_target_exists": r_correction_target_exists,
    "evidence_exists": r_evidence_exists, "evidence_known_at_decision": r_evidence_known_at_decision,
    "outcome_after_decision": r_outcome_after_decision, "outcome_rule_matches": r_outcome_rule_matches,
    "rule_id_matches_body": r_rule_id_matches_body, "outcome_kind_matches_rule": r_outcome_kind_matches_rule,
}


def validate(log):
    ix = {"row": {}, "pos": {}}
    for n, r in enumerate(log):
        ix["row"].setdefault(r["id"], r)
        ix["pos"].setdefault(r["id"], n)
    return [e for rule in RULES.values() for e in rule(log, ix)]


def append(log, row):
    """Append one row. Same id and content again is a no-op ('duplicate'); anything invalid raises Rejected."""
    if any(r["id"] == row["id"] and r.get("content_hash") == row.get("content_hash") for r in log):
        return "duplicate"  # re-import of a row already stored: no-op before any order check
    errs = validate(log + [row])
    if not errs:
        log.append(row)
        return "added"
    if all(e.startswith("no_duplicate_row:") for e in errs):
        return "duplicate"
    raise Rejected(errs)

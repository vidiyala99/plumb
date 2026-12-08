"""Connectors: one module per source system. Each turns that system's raw records into shape B event rows and says,
from the record's own ids, which other records it hangs off (keys/parents), so traces.py can build trees.

Module contract: SYSTEMS (source.system values it writes), rows(raw_dir) -> [event row], and for one of its event rows
keys(ev) -> [str] (ids other records can point at) and parents(ev) -> [str] (ids it points at, nearest first).
Re-reading the same raw gives the same ids (shape B: id = hash of system, source_ref, unit, row hash, mapping), so
ingest() is idempotent: a second import adds nothing.
"""
from datetime import timedelta

from common.canon import content_hash, iso, parse, sha
from shape_b.validate import event_id
from workspace.synth import CONNECTED, OUR_DOMAIN

V, MAPPING = "b1", "m1"
ORDER = {"event": 0, "decision": 1, "action": 2, "outcome": 3, "correction": 4}


def finish(row, rid):
    return {"id": rid, "content_hash": content_hash(row), **row}


def seen_at(occurred, lag_minutes):
    """When a polling connector read a record: a few minutes after it happened, or the backfill at connect time."""
    return iso(max(CONNECTED, parse(occurred) + timedelta(minutes=lag_minutes)))


def domain(email):
    return email.split("@")[1].lower() if email and "@" in email else None


def external(*emails):
    """The other party's address: the first one not on our own domain."""
    return next((e.lower() for e in emails if e and domain(e) != OUR_DOMAIN), None)


def event(name, fields, *, system, source_ref, unit, raw_row, occurred, observed, person, caveats=(), origin="history", account=None):
    row = {"v": V, "kind": "event", "mapping_version": MAPPING, "event_name": name, "account_key": account or domain(person),
           "person_key": person, "source": {"system": system, "source_ref": source_ref, "account_ref": None,
                                            "origin": origin, "snapshot_as_of": observed if origin == "snapshot" else None},
           "occurred_at": occurred, "occurred_at_precision": "exact" if occurred else "none", "observed_at": observed,
           "raw": {"row": raw_row, "row_hash": "sha256:" + sha(raw_row), "unit": unit},
           "caveats": list(caveats), "fields": fields}
    return finish(row, event_id(row))


def assemble(log, rows):
    """Add rows whose id is not stored yet; return the log in append (time) order.

    shortcut: the sample is built in one pass and sorted once; a live store appends as rows arrive and rejects late ones.
    """
    have = {r["id"] for r in log}
    new = []
    for r in rows:
        if r["id"] not in have:
            have.add(r["id"])
            new.append(r)
    return sorted(log + new, key=lambda r: (r["observed_at"], ORDER[r["kind"]], r["id"]))


def load(path):
    import json
    text = path.read_text(encoding="utf-8")
    return [json.loads(x) for x in text.splitlines() if x] if path.suffix == ".jsonl" else json.loads(text)


def modules():
    from . import gcal, gmail, hubspot, llmlog, recorder, segment, socio, tools
    return [socio, hubspot, gmail, gcal, recorder, segment, llmlog, tools]


def ingest(raw_dir, log=()):
    rows = [r for m in modules() for r in m.rows(raw_dir)]
    return assemble(list(log), rows)

"""Shape A replay: rows -> the prototype's numbers, as known on any date. Run: python -m shape_a.replay [YYYY-MM-DD]."""
import sys
from types import SimpleNamespace

from common import numbers
from common.canon import NOW, iso
from . import convert


def view(store, as_of=NOW):
    """Rows observed by as_of; a correction known by then hides its target (and that target's actions and outcomes).

    The event log has no history of its own: it is the current rebuild, so 'as known on D' sees today's mapping
    of the raw rows observed by D.
    """
    t = iso(as_of)
    dlog = [r for r in store["decisions"] if r["observed_at"] <= t]
    gone = {r["target_id"] for r in dlog if r["kind"] == "correction"}
    live = [r for r in dlog if r["id"] not in gone and r.get("decision_id") not in gone]
    return SimpleNamespace(
        events=[e for e in store["events"] if e["observed_at"] <= t],
        all_events=[e for e in store["events"] if e["observed_at"] <= t],
        decisions=[{**r, "evidence": [e["event_id"] for e in r["evidence"]]} for r in live if r["kind"] == "decision"],
        actions=[r for r in live if r["kind"] == "action"],
        outcomes=[r for r in live if r["kind"] == "outcome"])


def replay(store=None, as_of=NOW):
    return numbers.compute(view(store or convert.read(), as_of), as_of)


if __name__ == "__main__":
    from common.report import report
    print(report("A", replay, sys.argv[1:]))

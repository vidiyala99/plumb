"""Shape B replay: rows -> the prototype's numbers, as known on any date. Run: python -m shape_b.replay [YYYY-MM-DD]."""
import sys
from types import SimpleNamespace

from common import numbers
from common.canon import NOW, iso
from . import convert


def view(log, as_of=NOW):
    """Rows observed by as_of; a correction known by then hides its target (and that target's actions and outcomes).

    Event rows are never rewritten, so 'as known on D' sees exactly the events, under the mapping, that existed on D.
    """
    t = iso(as_of)
    known = [r for r in log if r["observed_at"] <= t]
    gone = {r["target_id"] for r in known if r["kind"] == "correction"}
    live = [r for r in known if r["id"] not in gone and r.get("decision_id") not in gone]
    return SimpleNamespace(all_events=[r for r in known if r["kind"] == "event"], **{
        name: [r for r in live if r["kind"] == kind] for name, kind in
        (("events", "event"), ("decisions", "decision"), ("actions", "action"), ("outcomes", "outcome"))})


def replay(log=None, as_of=NOW):
    return numbers.compute(view(log or convert.read(), as_of), as_of)


if __name__ == "__main__":
    from common.report import report
    print(report("B", replay, sys.argv[1:]))

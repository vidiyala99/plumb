"""Side-by-side of the page's numbers and a shape's replay, grouped by gap kind."""
from collections import defaultdict
from datetime import datetime

from .canon import NOW, UTC
from .gaps import gap_for
from .prototype import screen_numbers


def cold_by_disagreements(got):
    return {k.split(".")[2]: (got[k], got[k.replace("days_from_events", "days")]) for k in got
            if k.endswith(".days_from_events") and got[k] != got[k.replace("days_from_events", "days")]}


def report(shape, replay, argv=()):
    as_of = datetime.strptime(argv[0], "%Y-%m-%d").replace(tzinfo=UTC, hour=23, minute=59) if argv else NOW
    got, want = replay(as_of=as_of), screen_numbers()
    same = [k for k in want if got.get(k) == want[k]]
    lines = [f"Shape {shape}, as known on {as_of:%Y-%m-%d %H:%M} UTC: {len(same)} of {len(want)} on-screen numbers "
             f"recomputed exactly."]
    by_kind = defaultdict(list)
    for k in want:
        if got.get(k) != want[k]:
            kind, reason = gap_for(k) or ("UNEXPLAINED", "")
            by_kind[(kind, reason)].append(f"{k}: page {want[k]}, rows {got.get(k, 'not computable')}")
    for (kind, reason), rows in sorted(by_kind.items()):
        lines += ["", f"[{kind}] {reason}"] + [f"  {r}" for r in rows]
    lines += ["", "[sample] cold-by from the cited event + cooling curve disagrees with the page's days left:"]
    lines += [f"  {n}: events give {a}, page shows {b}" for n, (a, b) in cold_by_disagreements(got).items()]
    return "\n".join(lines)

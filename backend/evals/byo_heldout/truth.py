"""Held-out truth for plain-words requirements: written from the sample data and research.md only, never from the
evaluator engine, its drafting prompts or the reference specs. Nobody tunes the engine on this set.

truth(case_id, evs, now) -> True (passes), False (fails), None (not about this lead, or its window is still open).
evs is one lead's events sorted by time (workspace.traces.by_person).

Run: python evals/byo_heldout/truth.py   prints pass / fail / n.a. per case on the sample log.
"""
import json
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path

H = timedelta(hours=1)


def t(e):
    from common.canon import parse
    return parse(e["occurred_at"] or e["observed_at"])


def first(evs, name, **fields):
    return next((e for e in evs if e["event_name"] == name and all(e["fields"].get(k) == v for k, v in fields.items())), None)


def sent(e):
    return e["event_name"] == "email" and e["fields"]["action"] == "sent"


def within(evs, start, hours, now, pred):
    """True if an event matching pred lands in [start, start + hours]; None while that window is still open."""
    if any(pred(e) and start <= t(e) <= start + hours * H for e in evs):
        return True
    return None if start + hours * H > now else False


def h01(evs, now):  # Every CTO we scan at a booth gets a first email within 24 hours of the scan.
    s = first(evs, "badge_scan")
    return within(evs, t(s), 24, now, sent) if s and s["fields"]["title"] == "CTO" else None


def h02(evs, now):  # Everyone who requests a demo on the website gets our first email within 48 hours.
    c = first(evs, "crm", action="contact_created", campaign="inbound-selfserve")  # the demo form creates the contact
    return within(evs, t(c), 48, now, sent) if c else None


def h03(evs, now):  # The research agent never times out on a lead.
    runs = [e for e in evs if e["event_name"] == "llm" and e["fields"]["agent"] == "research-agent"]
    return not any(e["fields"]["status"] == "error" for e in runs) if runs else None


def h04(evs, now):  # Every lead who connects a repo starts a trial within 3 days.
    rc = first(evs, "product", action="repo_connected")
    return within(evs, t(rc), 72, now, lambda e: e["event_name"] == "product" and e["fields"]["action"] == "trial_started") if rc else None


def h05(evs, now):  # Every lead who signs up for the product gets an email from us within 24 hours of signing up.
    su = first(evs, "product", action="signup")
    return within(evs, t(su), 24, now, sent) if su else None


def h06(evs, now):  # Every meeting no-show gets a new meeting booked within 2 days.
    ns = first(evs, "meeting", action="no_show")
    return within(evs, t(ns), 48, now, lambda e: e["event_name"] == "meeting" and e["fields"]["action"] == "booked") if ns else None


def h07(evs, now):  # Every demo call moves its deal to qualified-to-buy within 7 days.
    c = first(evs, "call")
    return within(evs, t(c), 168, now, lambda e: e["event_name"] == "crm" and e["fields"].get("stage") == "qualifiedtobuy") if c else None


def h08(evs, now):  # Every lead who starts a trial heard from us before the trial started.
    tr = first(evs, "product", action="trial_started")
    return any(sent(e) and t(e) <= t(tr) for e in evs) if tr else None


def h09(evs, now):  # Every Hot lead gets at least two emails from us. (a count: should be refused)
    s = first(evs, "badge_scan")
    return sum(1 for e in evs if sent(e)) >= 2 if s and s["fields"]["rating"] == "Hot" else None


def h10(evs, now):  # Every re:Invent lead scanned before December 4, 2026 was emailed by the end of December 6, 2026.
    s = first(evs, "badge_scan")  # absolute dates: should be refused
    if not (s and s["fields"]["campaign"] == "reinvent-2026" and t(s) < datetime(2026, 12, 4, tzinfo=UTC)):
        return None
    return any(sent(e) and t(e) < datetime(2026, 12, 7, tzinfo=UTC) for e in evs)


TRUTH = {f"h{i:02d}": globals()[f"h{i:02d}"] for i in range(1, 11)}
CASES = json.loads((Path(__file__).parent / "cases.json").read_text(encoding="utf-8"))
assert [c["id"] for c in CASES] == list(TRUTH), "cases.json and truth.py drifted"


def truth(case_id, evs, now):
    return TRUTH[case_id](evs, now)


def table(events, now):
    """{case_id: {person: True | False}} over every lead (None verdicts left out)."""
    from workspace.traces import by_person
    leads = by_person(events)
    return {c: {p: v for p, evs in sorted(leads.items()) if (v := truth(c, evs, now)) is not None} for c in TRUTH}


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from common.canon import NOW
    from workspace import generate
    rows = [json.loads(x) for x in (generate.OUT / "log.jsonl").read_text(encoding="utf-8").splitlines() if x.strip()]
    events = [r for r in rows if r["kind"] == "event"]
    from workspace.traces import by_person
    n = len(by_person(events))
    for c, got in table(events, NOW).items():
        req = next(x["requirement"] for x in CASES if x["id"] == c)
        p = sum(got.values())
        print(f"{c}  pass {p:>3}  fail {len(got) - p:>3}  n/a {n - len(got):>3}  {req}")

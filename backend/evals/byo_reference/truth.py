"""The truth for the plain-words reference requirements, written by hand: one small function per requirement over a
lead's events, independent of the evaluator engine (no spec, no shared matcher), so the engine is checked against it.

truth(case_id, evs, now) -> True (passes), False (fails), None (not about this lead, or its window is still open).
evs is one lead's events sorted by time (workspace.traces.by_person).

Run: python evals/byo_reference/truth.py   prints pass / fail / n.a. per case on the sample log.
"""
import json
import sys
from datetime import timedelta
from pathlib import Path

H = timedelta(hours=1)
AE = "dana.ortiz@lintwise.example"


def t(e):
    from common.canon import parse
    return parse(e["occurred_at"] or e["observed_at"])


def scan(evs):
    return next((e for e in evs if e["event_name"] == "badge_scan"), None)


def rating(evs):
    s = scan(evs)
    return s["fields"]["rating"] if s else None


def sent(e):
    return e["event_name"] == "email" and e["fields"]["action"] == "sent"


def replied(e):
    return e["event_name"] == "email" and e["fields"]["action"] == "replied"


def booked(e):
    return e["event_name"] == "meeting" and e["fields"]["action"] == "booked"


def emailed_within(evs, start, hours, now, pred=sent):
    """True if an email matching pred went out in [start, start + hours]; None while that window is still open."""
    if any(pred(e) and start <= t(e) <= start + hours * H for e in evs):
        return True
    return None if start + hours * H > now else False


def r01(evs, now):  # Every Hot lead gets a first email within 12 hours of the badge scan.
    s = scan(evs)
    return emailed_within(evs, t(s), 12, now) if s and rating(evs) == "Hot" else None


def r02(evs, now):  # Every Warm lead from re:Invent gets an email within 24 hours of their badge scan.
    s = scan(evs)
    return emailed_within(evs, t(s), 24, now) if s and rating(evs) == "Warm" and s["fields"]["campaign"] == "reinvent-2026" else None


def r03(evs, now):  # Every Hot lead gets an AE touch before day 3 (the AE is Dana; a touch is an email she sends).
    s = scan(evs)
    return emailed_within(evs, t(s), 72, now, lambda e: sent(e) and e["fields"]["by"] == AE) if s and rating(evs) == "Hot" else None


def r04(evs, now):  # No AI SDR draft goes out without a booth note.
    d = next((e for e in evs if e["event_name"] == "llm" and e["fields"]["agent"] == "ai-sdr"), None)
    return any(e["event_name"] == "booth_note" and t(e) <= t(d) for e in evs) if d else None


def r05(evs, now):  # When a lead replies, we answer within 24 hours.
    r = next((e for e in evs if replied(e)), None)
    return emailed_within(evs, t(r), 24, now) if r else None


def r06(evs, now):  # Every booked meeting gets a call recording within 7 days.
    m = next((e for e in evs if booked(e)), None)
    if not m:
        return None
    if any(e["event_name"] == "call" and t(m) <= t(e) <= t(m) + 168 * H for e in evs):
        return True
    return None if t(m) + 168 * H > now else False


def settled(evs, now):
    """A whole-lead verdict is known once its newest row has been seen for the grading lag (10 min)."""
    from common.canon import parse
    return max(parse(e["observed_at"]) for e in evs) + 10 * H / 60 <= now


def r07(evs, now):  # No Cold lead gets a meeting booked.
    return not any(booked(e) for e in evs) if rating(evs) == "Cold" and settled(evs, now) else None


def r08(evs, now):  # Every Hot lead has a booth note.
    return any(e["event_name"] == "booth_note" for e in evs) if rating(evs) == "Hot" else None


def r09(evs, now):  # Every lead who books a meeting replied to us first.
    m = next((e for e in evs if booked(e)), None)
    return any(replied(e) and t(e) <= t(m) for e in evs) if m else None


def r10(evs, now):  # For KubeCon leads, the research agent runs before the first email goes out.
    s = scan(evs)
    first = next((e for e in evs if sent(e)), None)
    if not (s and s["fields"]["campaign"] == "kubecon-2026" and first):
        return None
    return any(e["event_name"] == "llm" and e["fields"]["agent"] == "research-agent" and t(e) <= t(first) for e in evs)


def r11(evs, now):  # Every lead who starts a trial hears from us within 72 hours.
    tr = next((e for e in evs if e["event_name"] == "product" and e["fields"]["action"] == "trial_started"), None)
    return emailed_within(evs, t(tr), 72, now) if tr else None


def r12(evs, now):  # Every lead that reached the meeting stage got its first email within 24 hours of the badge scan.
    s = scan(evs)
    first = next((e for e in evs if sent(e)), None)
    reply = first and next((e for e in evs if replied(e) and t(e) >= t(first)), None)  # stages: email, then reply, then meeting
    reached = reply and any(booked(e) and t(e) >= t(reply) for e in evs)
    return emailed_within(evs, t(s), 24, now) if s and reached else None


def r13(evs, now):  # No lead gets more than one email from us before they reply.(a count: the grammar cannot say it).
    r = next((e for e in evs if replied(e)), None)
    end = t(r) if r else now
    return sum(1 for e in evs if sent(e) and t(e) <= end) <= 1


TRUTH = {f"r{i:02d}": globals()[f"r{i:02d}"] for i in range(1, 14)}
CASES = json.loads((Path(__file__).parent / "cases.json").read_text(encoding="utf-8"))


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
    for c, got in table([r for r in rows if r["kind"] == "event"], NOW).items():
        req = next(x["requirement"] for x in CASES if x["id"] == c)
        print(f"{c}  pass {sum(got.values()):>3}  fail {len(got) - sum(got.values()):>3}  {req}")

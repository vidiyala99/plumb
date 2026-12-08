"""Experiments on real leaks (briefs/api-gaps-evals.md), and what each evaluator's verdict predicts.

An experiment replays one rule over past leads of a leak: the leads the rule would have acted on, split into those we
did act on in time and those we did not, compared on meetings. Like-aged only: a lead whose outcome window has not
closed is `open` and counts in neither arm (it is why an experiment reads `running`). The verdict uses the gate every
$ figure here uses (channels.py): WORKED when at least MIN_CONVERTED acted-on leads met and the lift passes z >= Z;
DID NOT when every window has closed short of that; RUNNING while windows are open. Its pipeline $ is priced only
when it WORKED. The acted arm was chosen by people, not at random, so a lift here overstates the rule (limits).

Evaluator outcome: every result joined to whether a meeting was booked on its account within OUTCOME_DAYS of the step
it graded, pass side vs fail side, with z and p. api/worker/src/experiments.ts is a port; the contract tests compare.
"""
import math
from datetime import timedelta

from common.canon import parse

from .channels import MIN_CONVERTED, Z, _r, _z, dollars, significance
from .outcomes import event_time
from .traces import FREE_MAIL, deal_key

OUTCOME_DAYS, DEAL_DAYS = 14, 60
EXPERIMENTS = [{
    "id": "ex_pricing_followup",
    "name": "Email every pricing-page visitor within 7 days",
    "hypothesis": "An account that reads the pricing page is choosing a vendor; the ones we write to that week book a call.",
    "rule": "when an account in the CRM visits the pricing page, its owner emails it within 7 days",
    "cohort": "every account that fired a pricing_page_visit signal (first visit per account)",
    "trigger": {"event_name": "signal", "field": "signal_type", "value": "pricing_page_visit"}, "unit": "account", "until": None,
    "act_days": 7, "channel": "inbound", "incident": "signal:pricing_page_visit", "fix": "signal:pricing_page_visit",
    "metric": "meeting booked on the account within 14 days of the visit",
}, {
    "id": "ex_intent_routing",
    "name": "Route every intent-surge account to an AE within 7 days",
    "hypothesis": "Accounts researching AI code review (Bombora surge) book meetings when an AE reaches out that week.",
    "rule": "when an account fires an intent surge, an AE emails it within 7 days",
    "cohort": "every account that fired an intent_surge signal (first signal per account)",
    "trigger": {"event_name": "signal", "field": "signal_type", "value": "intent_surge"}, "unit": "account", "until": None,
    "act_days": 7, "channel": "outbound", "incident": "signal:intent_surge", "fix": "signal:intent_surge",
    "metric": "meeting booked on the account within 14 days of the signal",
}, {
    "id": "ex_activated_trials",
    "name": "Email every activated trial within 7 days",
    "hypothesis": "Trials that connect a repo and hear from us book meetings; the ones nobody emails go quiet.",
    "rule": "when a trial connects its first repo, sales emails that person within 7 days",
    "cohort": "every lead whose product trial connected a repo (activated)",
    "trigger": {"event_name": "product", "field": "action", "value": "repo_connected"}, "unit": "person", "until": None,
    "act_days": 7, "channel": "inbound", "incident": "monitor:trial_no_touch_72h", "fix": None,
    "metric": "meeting booked on the account within 14 days of activation",
}, {
    "id": "ex_job_change",
    "name": "Email every new engineering leader within 7 days of the job change",
    "hypothesis": "A new VP Engineering re-picks tools in the first month, so a note that week books a call.",
    "rule": "when Sales Navigator reports a new engineering leader at an account, its owner emails them within 7 days",
    "cohort": "every account with a job_change signal from Oct 19 to Nov 21 (first per account); the test ended Nov 22",
    "trigger": {"event_name": "signal", "field": "signal_type", "value": "job_change"}, "unit": "account",
    "until": "2026-11-22T00:00:00Z", "act_days": 7, "channel": "outbound", "incident": None, "fix": None,
    "metric": "meeting booked on the account within 14 days of the job change",
}, {
    "id": "ex_hiring_devex",
    "name": "Email accounts hiring a developer-productivity engineer within 7 days",
    "hypothesis": "An account hiring for developer productivity has the pain we solve, so a note that week books a call.",
    "rule": "when Apollo sees a Developer Productivity Engineer job post at an account, its owner emails it within 7 days",
    "cohort": "every account with a hiring_devex signal from Oct 19 to Nov 21 (first per account); the test ended Nov 22",
    "trigger": {"event_name": "signal", "field": "signal_type", "value": "hiring_devex"}, "unit": "account",
    "until": "2026-11-22T00:00:00Z",
    "act_days": 7, "channel": "outbound", "incident": None, "fix": None,
    "metric": "meeting booked on the account within 14 days of the job post",
}]
LIMITS = ["Replayed on past leads: who was emailed in time was chosen by people, not at random, so the acted arm's "
          "meeting rate overstates what the rule would add.",
          "A lead activated less than 14 days ago is open and counts in neither arm until its window closes."]
EXPERIMENT_OF_INCIDENT = {x["incident"]: x["id"] for x in EXPERIMENTS if x["incident"]}
EXPERIMENT_OF_FIX = {x["fix"]: x["id"] for x in EXPERIMENTS if x["fix"]}


def erfc(x):
    """Numerical Recipes erfcc (fractional error < 1.2e-7); written out so the Worker's port gives the same bits."""
    z = abs(x)
    t = 1 / (1 + 0.5 * z)
    r = t * math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (
        0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))))
    return r if x >= 0 else 2 - r


def p_value(z):
    """Two-sided p of a z score, 4 places."""
    return round(erfc(abs(z) / math.sqrt(2)), 4)


def _arm(rows):
    n, k = len(rows), sum(r["meeting"] for r in rows)
    return {"n": n, "meetings": k, "rate": _r(k / n) if n else None}


def _key(e):
    """Whose events say a meeting happened: the account, or the person on a free-mail domain."""
    return ("a", e["account_key"]) if e["account_key"] and e["account_key"] not in FREE_MAIL else ("p", e["person_key"])


def _index(events):
    by = {}
    for e in events:
        if e["event_name"] in ("meeting", "crm", "email"):
            k = _key(e)
            by.setdefault(k, []).append(e)
            if k[0] == "a" and e["person_key"]:  # a person's own events, for "did we email them"
                by.setdefault(("p", e["person_key"]), []).append(e)
    return by


def _hit(evs, t0, days, pred):
    end = t0 + timedelta(days=days)
    return any(t0 <= parse(event_time(e)) <= end and pred(e) for e in evs)


def _booked(e):
    return e["event_name"] == "meeting" and e["fields"]["action"] == "booked"


def learned(status, x, acted, ignored, z, p):
    """What the replay says in words, from its own numbers (None while it runs)."""
    if status == "running":
        return None
    arms = f"Written to within {x['act_days']} days: {acted['meetings']} of {acted['n']} met. Not written to: {ignored['meetings']} of {ignored['n']} met"
    if status == "worked":
        return f"{arms}. Writing in time booked more meetings, past the noise (z {z:g}, p {p:g})."
    if (acted["rate"] or 0) > (ignored["rate"] or 0):
        return f"{arms}. Writing in time looked better, but not past the noise once every window closed (z {z:g}, p {p:g})."
    return f"{arms}. Writing in time booked no more meetings once every window closed (z {z:g}, p {p:g})."


def build(events, traces, channels_out, now):
    by = _index(events)
    trace_of = {t["person"]: t["id"] for t in traces if t["person"]}
    per_meeting = {c["channel"]: c["outcome"]["pipeline_usd"] / c["outcome"]["meetings"] if c["outcome"]["meetings"] else 0
                   for c in channels_out["channels"]}
    out = []
    for x in EXPERIMENTS:
        first, tr = {}, x["trigger"]
        for e in sorted(events, key=lambda e: (event_time(e), e["id"])):
            k = e["person_key"] if x["unit"] == "person" else e["account_key"]
            if e["event_name"] == tr["event_name"] and e["fields"].get(tr["field"]) == tr["value"] and k                     and (not x["until"] or event_time(e) < x["until"]):
                first.setdefault(k, e)
        rows = []
        for p, a in sorted(first.items()):
            t0 = parse(event_time(a))
            mine = by.get(("p", p) if x["unit"] == "person" else _key(a), [])
            acted = _hit(mine, t0, x["act_days"], lambda e: e["event_name"] == "email" and e["fields"]["action"] == "sent")
            open_ = t0 + timedelta(days=OUTCOME_DAYS) > now
            rows.append({"trace_id": trace_of.get(a["person_key"]), "person": a["person_key"], "account": a["account_key"], "at": event_time(a),
                         "arm": "open" if open_ else "acted" if acted else "ignored",
                         "meeting": None if open_ else _hit(by.get(_key(a), []), t0, OUTCOME_DAYS, _booked)})
        acted, ignored = _arm([r for r in rows if r["arm"] == "acted"]), _arm([r for r in rows if r["arm"] == "ignored"])
        z = _z(acted["meetings"], acted["n"], ignored["meetings"], ignored["n"])
        sig = significance(z, acted["n"])
        lift = max(0.0, (acted["rate"] or 0) - (ignored["rate"] or 0))
        worked = acted["meetings"] >= MIN_CONVERTED and z >= Z
        n_open = sum(r["arm"] == "open" for r in rows)
        status = "worked" if worked else "running" if n_open else "did_not"
        if not worked:  # the acted-on n at which both would hold at today's rates
            sig["needed"] = max(sig["needed"] or 0, -(-MIN_CONVERTED * acted["n"] // acted["meetings"])) if lift and acted["meetings"] else None
        added = round(ignored["n"] * lift, 2)
        per = round(per_meeting.get(x["channel"], 0), 2)
        ranked = {f["id"] for f in channels_out["fixes"]}
        out.append({"id": x["id"], "name": x["name"], "hypothesis": x["hypothesis"], "rule": x["rule"], "cohort": x["cohort"],
                    "metric": x["metric"], "method": "replay", "channel": x["channel"], "incident": x["incident"], "fix": x["fix"] if x["fix"] in ranked else None,
                    "summary": {"leads": len(rows), "open": n_open, "acted": acted, "ignored": ignored, "lift": _r(lift),
                                "z": _r(z, 2), "p_value": p_value(z), "significance": sig,
                                "meetings_added": added if worked else None, "usd_per_meeting": per,
                                "pipeline_usd_delta": dollars(added, per) if worked else None},
                    "result": {"status": status, "decided_by": f">= {MIN_CONVERTED} acted-on leads met and z >= {Z:g}",
                               "learned": learned(status, x, acted, ignored, _r(z, 2), p_value(z))},
                    "limits": LIMITS, "row_count": len(rows), "rows": rows})
    return out


def evaluator_outcomes(feedback, events, deals, now, versions):
    """name -> {pass, fail, z, p_value, significance, pipeline_usd_per_100} for {name: current version}: did a meeting follow the graded step, and
    the pipeline $ of deals created on its account within DEAL_DAYS (pass minus fail per 100 steps, significant only)."""
    by, ev = _index(events), {e["id"]: e for e in events}
    amount = {t["deal"]["id"]: t["deal"]["amount"] or 0 for t in deals}
    out = {}
    for name, version in versions.items():  # the current version only: an old one graded the same steps again
        rows = {True: [], False: []}
        for f in feedback:
            e = ev.get(f["span_id"])
            if f["evaluator"] != name or f["version"] != version or not e:
                continue
            t0 = parse(event_time(e))
            if t0 + timedelta(days=OUTCOME_DAYS) > now:
                continue
            mine = by.get(_key(e), [])
            usd = sum(amount.get(deal_key(d), 0) for d in mine
                      if d["event_name"] == "crm" and d["fields"].get("action") == "deal_created"
                      and t0 <= parse(event_time(d)) <= t0 + timedelta(days=DEAL_DAYS))
            rows[f["passed"]].append({"meeting": _hit(mine, t0, OUTCOME_DAYS, _booked), "usd": usd})
        p, q = _arm(rows[True]), _arm(rows[False])
        z = _z(p["meetings"], p["n"], q["meetings"], q["n"])
        sig = significance(z, p["n"])
        per = lambda xs: sum(r["usd"] for r in xs) / len(xs) * 100 if xs else 0  # noqa: E731
        out[name] = {"pass": p, "fail": q, "z": _r(z, 2), "p_value": p_value(z), "significance": sig,
                     "pipeline_usd_per_100": round(per(rows[True]) - per(rows[False]), 2) if sig["significant"] else None}
    return out

"""Recompute the prototype's on-screen numbers from a view of rows. Shape-neutral.

A view (built by each shape's replay.py) has:
  events     - effective event rows known at as_of (cancelled ones removed), event_name/fields/source/... as in the schemas
  all_events - every event row known at as_of, cancelled ones included (what a decision cited)
  decisions  - effective decision rows known at as_of, evidence normalised to a list of event ids
  actions, outcomes - effective rows known at as_of; outcome/action point at decision_id
Keys match prototype.screen_numbers(); a key this module cannot fill is left out and listed in gaps.py.
"""
import math
from collections import defaultdict
from datetime import timedelta

from .canon import iso, parse
from .resolve import matches, on_account, resolve_event_window


def js_round1(x):
    return math.floor(x * 10 + 0.5) / 10


def pct(k, n):
    return int(k / n * 100 + 0.5)


def compute(view, as_of):
    out = {}
    by_dec = defaultdict(list)
    for o in view.outcomes:
        by_dec[o["decision_id"]].append(o)
    acts = defaultdict(list)
    for a in view.actions:
        acts[a["decision_id"]].append(a)
    ev = {e["id"]: e for e in view.all_events}  # by id, cancelled ones included: decisions cite what they saw
    events = sorted(view.events, key=lambda e: (e["occurred_at"] or "", e["id"]))

    def account_events(ref):
        return [e for e in events if e["occurred_at"] and on_account(e, ref)]

    for fid in ("reinvent", "selfserve"):
        decs = [d for d in view.decisions if fid in d["funnels"]]
        is_open = lambda d: (d["resolution"]["horizon_at"] or "9") > iso(as_of)  # noqa: E731  not yet judgeable
        queue_open = [d for d in decs if d["layer"] == "queue" and d["decided_by"]["kind"] == "model" and is_open(d)]
        # Queue: worth = (odds if acted - odds now) x deal, the page's formula
        for d in queue_open:
            k = f"{fid}.queue.{d['subject']['account_name']}"
            now, act = round(d["prediction"]["p_now"] * 100), round(d["prediction"]["p_if_acted"] * 100)
            deal = d["deal_usd"] / 1000
            out[k + ".worth"] = js_round1((act - now) / 100 * deal)
            out.update({k + ".now": now, k + ".act": act, k + ".deal": int(deal) if deal == int(deal) else deal,
                        k + ".days": (parse(d["cold_by"] + "T00:00:00Z").date() - as_of.date()).days})
            c = d["cooling"]
            if c and c["curve_days"] and c["anchor_event"] in ev:
                cold = parse(ev[c["anchor_event"]]["occurred_at"]) + timedelta(days=c["curve_days"])
                out[k + ".days_from_events"] = (cold.date() - as_of.date()).days
        out[f"{fid}.queue.count"] = len(queue_open)
        ranked = sorted(queue_open, key=lambda d: -out[f"{fid}.queue.{d['subject']['account_name']}.worth"])
        out[f"{fid}.queue.top"] = [d["subject"]["account_name"] for d in ranked][:7]
        # Traces: one account's events in time order; gaps between steps
        for d in [d for d in decs if d["layer"] in ("queue", "stall") and d["decided_by"]["kind"] == "model"
                  and is_open(d)]:
            steps = account_events(d["subject"]["account_ref"])
            out[f"{fid}.traces.{d['subject']['account_name']}.gaps_h"] = [
                round((parse(b["occurred_at"]) - parse(a["occurred_at"])).total_seconds() / 3600, 2)
                for a, b in zip(steps, steps[1:])]
        out[f"{fid}.traces.stalled"] = sum(1 for d in decs if d["layer"] == "stall" and is_open(d))
        # Leaks: count, and "members disagree" = a member moved forward after the leak's cause step
        leaks = [d for d in decs if d["layer"] == "leak"]
        out[f"{fid}.leaks.count"] = len(leaks)
        forward = ["page_view", "email:replied", "meeting:booked"]
        for d in leaks:
            out[f"{fid}.leaks.{d['name']}.flagged"] = any(
                e["occurred_at"] > ev[m["cause_event"]]["occurred_at"] and matches(e, forward)
                for m in d["members"] for e in account_events(m["account_ref"]))
        # Changes and shipped tests: prediction vs (after - before), kept = moved the right way
        changes = [d for d in decs if d["layer"] == "change"]
        measured = [(d, by_dec[d["id"]][-1]["result"]) for d in changes if by_dec[d["id"]]]
        out[f"{fid}.changes.kept"] = [sum(r["kept"] for _, r in measured), len(measured)]
        offs = []
        for d, r in measured:
            rolled = any(a["action"] == "rolled_back" for a in acts[d["id"]])
            out[f"{fid}.changes.{d['name']}.alarm"] = not r["kept"] and not rolled
            if d["predicted_effect_pts"] is not None:
                off = abs(d["predicted_effect_pts"] - (r["after"] - r["before"]))
                out[f"{fid}.experiments.done.{d['name']}.off_by"] = round(off)
                offs.append(off)
        if offs:
            out[f"{fid}.experiments.mean_off_by"] = round(sum(offs) / len(offs), 1)
            out[f"{fid}.record.experiments.off_by"] = round(sum(offs) / len(offs), 1)

    ri = [d for d in view.decisions if "reinvent" in d["funnels"]]
    now_q = [d for d in ri if d["layer"] == "queue" and not d.get("period")]
    model_q = [d for d in now_q if d["decided_by"]["kind"] == "model"]
    rule_q = [d for d in now_q if d["decided_by"]["kind"] == "rule"]
    ppl = lambda ds, v=None: sum(len(d["subject"]["people"]) for d in ds if not v or d["verdict"] == v)  # noqa: E731
    out.update({"reinvent.queue.people": ppl(model_q), "reinvent.queue.people_push": ppl(model_q, "push"),
                "reinvent.queue.people_keep": ppl(model_q, "keep")})
    scans = {e["person_key"] or e["source"]["source_ref"] for e in view.events
             if e["event_name"] == "badge_scan" and e["source"]["system"] == "badge-scanner:reinvent-2026"}
    out["reinvent.scoreboard.scanned"] = out["reinvent.traces.total"] = len(scans)
    for v, key in (("push", "push"), ("keep", "keep"), ("drop", "drop")):
        out[f"reinvent.scoreboard.{key}"] = ppl(now_q, v)
    out.update({"reinvent.rules.handled": ppl(rule_q), "reinvent.rules.drop": ppl(rule_q, "drop"),
                "reinvent.rules.closed": ppl([d for d in rule_q if d["route"] is None], "drop"),
                "reinvent.rules.moved": ppl([d for d in rule_q if d["route"] == "selfserve"]),
                "reinvent.rules.nurture": ppl(rule_q, "keep")})

    # Past verdicts: what happened (descriptive) and the track record under each decision's own rule
    past = [d for d in ri if d["layer"] == "queue" and d.get("period")]
    replied = lambda d: any(matches(e, ["email:replied"]) for e in account_events(d["subject"]["account_ref"]))  # noqa: E731
    met = lambda d: any(matches(e, ["meeting:booked"]) for e in account_events(d["subject"]["account_ref"]))  # noqa: E731
    pv = lambda v: [d for d in past if d["verdict"] == v]  # noqa: E731
    out.update({"reinvent.held.push": len(pv("push")), "reinvent.held.push_replied": sum(map(replied, pv("push"))),
                "reinvent.held.push_meetings": sum(map(met, pv("push"))), "reinvent.held.keep": len(pv("keep")),
                "reinvent.held.keep_came_back": sum(map(replied, pv("keep"))), "reinvent.held.drop": len(pv("drop")),
                "reinvent.held.drop_replied_later": sum(map(replied, pv("drop")))})
    scored = [(d, by_dec[d["id"]][-1]["result"]) for d in past if by_dec[d["id"]]]
    right = sum(r["right"] for _, r in scored)
    if scored:
        out["reinvent.record.queue.k_n"] = [right, len(scored)]
        out["reinvent.record.queue.pct"] = float(pct(right, len(scored)))
        periods = list(dict.fromkeys(d["period"] for d, _ in sorted(scored, key=lambda x: x[0]["decided_at"])))
        out["reinvent.record.queue.by_period"] = [
            float(pct(sum(r["right"] for d, r in scored if d["period"] == p), sum(d["period"] == p for d, _ in scored)))
            for p in periods]
        wrong = [d for d, r in scored if not r["right"]]
        out["reinvent.record.misses"] = [len(wrong), len(scored)] + [sum(d["verdict"] == v for d in wrong)
                                                                     for v in ("push", "keep", "drop")]
        out["reinvent.record.missed_named"] = len(wrong)
        bins = defaultdict(lambda: [0, 0])
        for d, _ in scored:
            t = d["prediction"]["target"]
            hit = resolve_event_window(d, {**t, "right_if": "happened"}, view.events, as_of, id_field="id")["happened"]
            b = bins[round(d["prediction"]["p_now"] * 100)]
            b[0] += 1
            b[1] += hit
        out["reinvent.record.cal"] = [[s, n, k, pct(k, n)] for s, (n, k) in sorted(bins.items())]

    # Experiments: live split from assignment rows + metric events; replay from its frozen prediction
    for d in [d for d in ri if d["layer"] == "experiment"]:
        if d["method"] == "split":
            arms = []
            for arm in d["arms"]:
                subj = [a["subject"] for a in acts[d["id"]] if a["action"] == "assigned" and a["arm"] == arm]
                k = sum(any(matches(e, d["resolution"]["rule"]["matches"]) for e in account_events(s)) for s in subj)
                arms.append([len(subj), k, pct(k, len(subj))])
            out["reinvent.experiments.running.arms"] = arms
            out["reinvent.experiments.running.so_far_pts"] = arms[0][2] - arms[1][2]
            out["reinvent.experiments.running.predicted_pts"] = d["predicted_effect_pts"]
            out["reinvent.experiments.running.funnels"] = sorted(d["funnels"])
        else:
            base_m, base_r = sum(map(met, past)), sum(map(replied, past))
            pr = d["predicted"]
            out["reinvent.experiments.replay.leads"] = len(past)
            out["reinvent.experiments.replay.meetings"] = [base_m, pr["meetings"]]
            out["reinvent.experiments.replay.replies"] = [base_r, pr["replies"]]
            out["reinvent.experiments.replay.rate_pct"] = [round(base_m / len(past) * 100, 1), pr["meeting_rate_pct"]]
            out["reinvent.experiments.replay.flips"] = [sum(x["direction"] == "win" for x in d["flips"]),
                                                        sum(x["direction"] == "loss" for x in d["flips"])]
    return out

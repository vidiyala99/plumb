"""Dataset + experiment: replay one routing rule over past leads whose outcomes are known.

Honest limit: replay is exact only for rules. Who gets routed to whom and
when the first email goes out are exact under the rule and the AE's measured daily capacity. Whether those leads would
then have met is NOT replayable; the meeting figure is an estimate from this dataset's own rates and is labelled so.
Reference outcomes use the owner's pre-registered windows (common.facts.RULES): a meeting within 14 days (Push), a
reply within 30 days (Drop/Keep), counted on the account, from the scan.
"""
from collections import Counter
from datetime import timedelta

from common.canon import NOW, iso, parse, rule_id, sha
from .connectors import finish
from .outcomes import anchor_of, first, is_sent, reference
from .synth import AE
from .traces import by_person, project_of, trace_id

DATASET = {"name": "kubecon-2026-leads", "project": "kubecon-2026",
           "description": "KubeCon NA 2026 booth leads; outcomes known (owner rule windows)"}
CHANGE = {"name": "route multi-scan accounts to the AE same day",
          "rule": "when 2 or more people from one account are scanned, the AE sends the first email within 3 h of each scan",
          "route_to": AE["email"], "within_h": 3}
METRIC_RULE = {"kind": "metric_vs_before", "metric": "meetings within 14 days of the scan (owner Push window)",
               "direction": "higher", "measure_after_days": 14, "set_by": "sample experiment; window from owner call 2"}


def replay(log, as_of=NOW):
    from shape_b.replay import view
    v = view(log, as_of)
    people = {p: evs for p, evs in by_person(v.events).items() if project_of(evs) == DATASET["project"]}
    on_account = {}
    for e in v.events:
        on_account.setdefault(e["account_key"], []).append(e)
    scans = Counter(evs[0]["account_key"] for evs in people.values() if anchor_of(evs)["event_name"] == "badge_scan")
    graded = {(d["subject"]["people"][0], d["decided_by"]["name"]): d["id"] for d in v.decisions if d["layer"] == "eval"}
    rows = []
    for person, evs in sorted(people.items()):
        a, sent = anchor_of(evs), first(evs, is_sent)
        t0 = parse(a["occurred_at"])
        base = parse(sent["occurred_at"]) if sent else None
        routed = scans[evs[0]["account_key"]] >= 2
        rows.append({"trace_id": trace_id(DATASET["project"], person), "anchor_id": a["id"], "person": person, "account": evs[0]["account_key"],
                     "company": a["fields"].get("company"), "scan_at": a["occurred_at"], "routed": routed,
                     "base_at": base, "base_by": sent["fields"]["by"] if sent else None,
                     "cand_at": min(x for x in (base, t0 + timedelta(hours=CHANGE["within_h"])) if x) if routed else base,
                     "past_decision": graded.get((person, "followup_24h")),
                     **reference(on_account[evs[0]["account_key"]], t0)})
    # AE capacity = the most first emails the AE sent on one day in this dataset (measured, not assumed)
    ae_days = Counter(r["base_at"].date() for r in rows if r["base_by"] == CHANGE["route_to"])
    cap = max(ae_days.values())
    day_load = {}
    for r in sorted(rows, key=lambda r: (not r["routed"], r["cand_at"] or parse(iso(NOW)))):
        if r["cand_at"] and (r["routed"] or r["base_by"] == CHANGE["route_to"]):
            day = r["cand_at"].date()
            day_load[day] = day_load.get(day, 0) + 1
            if day_load[day] > cap:  # shortcut: overflow slips one day, no cascade into the next day's load
                r["cand_at"] += timedelta(days=1)
    for r in rows:
        t0 = parse(r["scan_at"])
        for arm in ("base", "cand"):
            at = r.pop(f"{arm}_at")
            h = round((at - t0).total_seconds() / 3600, 1) if at else None
            r[arm] = {"first_touch_h": h, "followup_24h": h is not None and h <= 24}
        r["flip"] = {(False, True): "win", (True, False): "loss"}.get((r["base"]["followup_24h"], r["cand"]["followup_24h"]))
    n = len(rows)
    rate = lambda pred: sum(r["meeting_14d"] for r in rows if pred(r)) / max(1, sum(1 for r in rows if pred(r)))  # noqa: E731
    lift = rate(lambda r: r["base"]["followup_24h"]) - rate(lambda r: not r["base"]["followup_24h"])
    wins, losses = sum(r["flip"] == "win" for r in rows), sum(r["flip"] == "loss" for r in rows)
    meetings = sum(r["meeting_14d"] for r in rows)
    summary = {"leads": n, "routed": sum(r["routed"] for r in rows), "ae_daily_capacity": cap,
               "base_pass": sum(r["base"]["followup_24h"] for r in rows), "cand_pass": sum(r["cand"]["followup_24h"] for r in rows),
               "wins": wins, "losses": losses, "meetings_14d": meetings,
               "meeting_rate_if_fast": round(rate(lambda r: r["base"]["followup_24h"]), 3),
               "meeting_rate_if_slow": round(rate(lambda r: not r["base"]["followup_24h"]), 3),
               "est_meetings_14d": meetings + round((wins - losses) * lift)}
    summary["effect_pts"] = round(100 * (summary["cand_pass"] - summary["base_pass"]) / n, 1)
    return {"rows": rows, "summary": summary}


def decision(log, at):
    out = replay(log, at)
    s, flips = out["summary"], [r for r in out["rows"] if r["flip"]]
    row = {"v": "b1", "kind": "decision", "observed_at": iso(at), "layer": "experiment", "funnels": [DATASET["project"]],
           "decided_at": iso(at), "decided_by": {"kind": "person", "name": "workspace owner", "version": "replay-1"},
           "evidence": [r["anchor_id"] for r in flips],
           "input_snapshot": {"id": "snap_" + sha(["experiment", iso(at)])[:16], "as_of": iso(at), "event_count": len(flips)},
           "resolution": {"rule_id": rule_id(METRIC_RULE), "horizon_at": iso(at + timedelta(days=14)), "rule": METRIC_RULE},
           "name": CHANGE["name"], "method": "replay",
           "metric": "leads emailed within 24 h of the scan (exact under the rule); meetings within 14 days (estimate)",
           "arms": ["baseline", CHANGE["name"]], "share": None, "predicted_effect_pts": s["effect_pts"],
           "predicted": {"meetings": s["est_meetings_14d"], "meeting_rate_pct": round(100 * s["est_meetings_14d"] / s["leads"], 1)},
           "flips": [{"account_name": r["company"] or r["account"], "period": DATASET["description"].split(";")[0],
                      "direction": r["flip"],
                      "why": f"first email {r['base']['first_touch_h']} h -> {r['cand']['first_touch_h']} h after the scan",
                      "past_decision": r["past_decision"]} for r in flips],
           "stop_rule": None}
    return finish(row, "dc_" + sha(["experiment", CHANGE["name"], DATASET["name"]])[:20])

"""Online monitors: rules over live traffic. Each alert is a `stall` decision decided by `monitor:<name>`, fired at
the moment its condition became true, and only for moments after the workspace connected (no back-dated alerts)."""
from datetime import timedelta

from common.canon import NOW, parse
from common.facts import STALL_RULE

from .connectors import CONNECTED
from .evaluators import decision, first, is_sent
from .traces import by_person

REGISTRY = {
    "hot_no_reply_48h": {"version": "1", "description": "Booth rating Hot, first email sent, no reply within 48 h."},
    "trial_no_touch_72h": {"version": "1", "description": "Trial started and no email from us within 72 h."},
    "no_show_not_rebooked_24h": {"version": "1", "description": "Prospect missed the call and nothing was rebooked within 24 h."},
}


def _quiet(evs, after, hours, pred):
    """True if no event matching pred happened in (after, after + hours]."""
    t0, t1 = parse(after["occurred_at"]), parse(after["occurred_at"]) + timedelta(hours=hours)
    return not any(pred(e) and t0 < parse(e["occurred_at"]) <= t1 for e in evs if e["occurred_at"]), t1


def _alert(name, evs, evidence, stall, fire, reason):
    if fire < CONNECTED or fire > NOW:
        return None
    reg = REGISTRY[name]
    return decision("stall", "monitor:" + name, reg["version"], "rule", evs=evs, evidence=evidence, fire=fire, rule=STALL_RULE,
                    extra={"stall_event": stall["id"], "reason": reason})


def check(evs):
    scan = first(evs, lambda e: e["event_name"] == "badge_scan")
    sent = first(evs, is_sent)
    if scan and sent and sent["occurred_at"] and scan["fields"]["rating"] == "Hot":
        quiet, t1 = _quiet(evs, sent, 48, lambda e: e["event_name"] == "email" and e["fields"]["action"] in ("replied", "received"))
        if quiet:
            yield _alert("hot_no_reply_48h", evs, [scan, sent], sent, t1,
                         f"Rated Hot at the booth; emailed {sent['occurred_at']}; no reply by {t1:%Y-%m-%d %H:%M} UTC.")
    for t in (e for e in evs if e["event_name"] == "product" and e["fields"]["action"] == "trial_started" and e["occurred_at"]):
        quiet, t1 = _quiet(evs, t, 72, is_sent)
        if quiet:
            yield _alert("trial_no_touch_72h", evs, [t], t, t1, f"Trial started {t['occurred_at']}; no email from us in 72 h.")
    for n in (e for e in evs if e["event_name"] == "meeting" and e["fields"]["action"] == "no_show" and e["occurred_at"]):
        quiet, t1 = _quiet(evs, n, 24, lambda e: e["event_name"] == "meeting" and e["fields"]["action"] == "booked")
        if quiet:
            yield _alert("no_show_not_rebooked_24h", evs, [n], n, t1, f"No-show on {n['occurred_at']}; nothing rebooked in 24 h.")


def run(log):
    from shape_b.replay import view
    return [r for _, evs in sorted(by_person(view(log, NOW).events).items()) for r in check(evs) if r]

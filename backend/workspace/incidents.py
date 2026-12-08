"""Incidents (briefs/incidents.md): one leak worth acting on, grouped by cause, never by person. Three sources, one
model: a channel warning that fired (channels.py: a tool rate worse than its 4-week baseline), a high-yield signal
type left unworked (fired, nobody emailed the account within the act window), and a monitor that fired on leads.
Status comes from `incident_status` events in the log (open / acknowledged / resolved); a resolved incident whose
cause was seen again after it was resolved reads `regressed`. api/worker/src/incidents.ts is a port."""
from collections import Counter

from .experiments import EXPERIMENT_OF_INCIDENT
from .channels import DROP, FUNNELS, RATES, SIGNAL_ACT_DAYS, _signals, dollars

STATUSES = ("open", "acknowledged", "resolved", "regressed")
SET_STATUSES = ("open", "acknowledged", "resolved")
# Required actions per cause, ranked; {campaign} {tool} {first_day} {n} fill in (strings and integers only).
ACTIONS = {
    "bounce_rate": ["Pause sends from {campaign} on {tool}", "Verify every address imported since {first_day} before the next send",
                    "Re-send to the verified contacts from this week's {n} leads' accounts"],
    "delivery_rate": ["Check the sending domain's SPF, DKIM and DMARC on {tool}", "Pause the newest list in {campaign}"],
    "open_rate": ["Seed-test the next {campaign} send: inbox vs promotions placement", "Send the next issue as plain text with one link",
                  "Move the send time and compare opens on the next issue"],
    "click_rate": ["Put one clear link above the fold in {campaign}"],
    "reply_rate": ["Rewrite step one of {campaign} around the account's own signal"],
    "positive_rate": ["Sharpen the offer in the {campaign} step that gets replies"],
    "spam_rate": ["Cut {campaign} to contacts who opened in the last 90 days"],
    "unsub_rate": ["Send {campaign} less often"],
    "ctr": ["Check {campaign} on {tool} for paused or disapproved ad groups", "Refresh the ad copy for the top keyword"],
    "signup_rate": ["Test the signup form on Safari and mobile", "Compare signups per visitor by browser since {first_day}"],
    "activation_rate": ["Shorten the first-run setup", "Email every signup since {first_day} who did not activate"],
}
TITLES = {"up": "{label}: {metric} up", "down": "{label}: {metric} down"}


def _most(xs):
    """The most common non-null value (ties: alphabetical), or None."""
    c = Counter(x for x in xs if x)
    return sorted(c.items(), key=lambda x: (-x[1], x[0]))[0][0] if c else None


def _lead(t):
    return {"id": t["id"], "name": t["name"], "company": t["company"], "team": t["team"], "funnel": t["funnel"],
            "current_stage": t["current_stage"], "start": t["start"]}


def build(events, traces, rollups, alerts, monitors, channels_out, now):
    leads = [t for t in traces if t["person"]]
    by_id = {t["id"]: t for t in leads}
    deals = [t for t in rollups if t["kind"] == "deal"]
    stats = [e for e in events if e["event_name"] == "send_stats"]
    week0, today = channels_out["window"]["week"]
    base0 = channels_out["window"]["baseline"][0]
    per_lead = {}
    for c in channels_out["channels"]:
        per_lead[c["channel"]] = c["outcome"]["pipeline_usd"] / c["outcome"]["leads"] if c["outcome"]["leads"] else 0
    out = []

    for w in channels_out["warnings"]:
        num, den, worse, _, _ = RATES[w["metric"]]
        rows = [e for e in stats if e["fields"]["channel"] == w["channel"] and base0 <= e["fields"]["day"] < today]
        days = sorted({e["fields"]["day"] for e in rows})
        series = []
        for d in days:
            k = sum(e["fields"].get(num, 0) for e in rows if e["fields"]["day"] == d)
            n = sum(e["fields"].get(den, 0) for e in rows if e["fields"]["day"] == d)
            if n:
                series.append({"day": d, "value": round(k / n, 4), "n": n})
        bad = [x["day"] for x in series if x["day"] >= week0 and ((x["value"] - w["base"]) / w["base"] >= DROP if worse == "up"
                                                                  else (w["base"] - x["value"]) / w["base"] >= DROP)]
        ts = [t for t in leads if t["funnel"] == w["channel"] and week0 <= t["start"][:10] < today]
        tools = sorted({e["fields"]["tool"] for e in rows if e["fields"]["day"] >= week0})
        camps = sorted({e["fields"]["campaign"] for e in rows if e["fields"]["day"] >= week0})
        fill = {"campaign": camps[0] if camps else "the campaign", "tool": tools[0] if tools else "the tool",
                "first_day": bad[0] if bad else week0, "n": len(ts)}
        out.append({"id": w["id"], "kind": "warning", "channel": w["channel"], "source_tool": tools[0] if tools else None,
                    "title": TITLES[worse].format(label=FUNNELS[w["channel"]]["label"], metric=w["metric"].replace("_", " ")),
                    "cause": {"metric": w["metric"], "now": w["now"], "base": w["base"], "n_now": w["n_now"], "n_base": w["n_base"],
                              "change_pct": w["change_pct"], "monitor": None, "signal_type": None},
                    "first_seen": (bad[0] if bad else week0) + "T00:00:00Z", "last_seen": (bad[-1] if bad else week0) + "T23:59:59Z",
                    "usd_at_stake": w["usd_at_stake"], "units": w["units_lost"], "unit": w["unit"], "usd_per_unit": w["usd_per_unit"], "leads": ts, "accounts": len({t["account"] for t in ts if t["account"]}),
                    "actions": [a.format(**fill) for a in ACTIONS.get(w["metric"], [w["fix"]])], "series": series})

    ignored = []
    sigs = {s["signal_type"]: s for s in _signals(events, deals, now, ignored)}
    for st, s in sorted(sigs.items()):
        if s["status"] != "ranked":
            continue
        evs = [e for e in ignored if e["fields"]["signal_type"] == st]
        accts = {e["account_key"] for e in evs}
        ts = [t for t in leads if t["account"] in accts]
        times = sorted(e["occurred_at"] for e in evs)
        series = [{"day": d, "value": n, "n": n} for d, n in sorted(Counter(x[:10] for x in times).items())]
        out.append({"id": "signal:" + st, "kind": "signal", "channel": None, "source_tool": s["tools"][0],
                    "title": f"{st.replace('_', ' ').capitalize()} signals left unworked",
                    "cause": {"metric": "act_rate", "now": s["act_rate"], "base": None, "n_now": s["fired"], "n_base": None,
                              "change_pct": None, "monitor": None, "signal_type": st},
                    "first_seen": times[0], "last_seen": times[-1], "usd_at_stake": s["usd_at_stake"], "units": s["lift_basis"]["pipeline_conversions"],
                    "unit": "pipeline conversion", "usd_per_unit": s["lift_basis"]["usd_per_conversion"], "leads": ts, "accounts": len(accts),
                    "actions": [f"Route the {len(accts)} unworked accounts to an AE today",
                                f"Email each new {st.replace('_', ' ')} account within {SIGNAL_ACT_DAYS} days (a sequence trigger on {s['tools'][0]})"],
                    "series": series})

    for m in monitors:
        fired = [a for a in alerts if a["monitor"] == m["name"]]
        if not fired:
            continue
        ts = [by_id[i] for i in sorted({a["trace_id"] for a in fired}) if i in by_id]
        times = sorted(a["fired_at"] for a in fired)
        series = [{"day": d, "value": n, "n": n} for d, n in sorted(Counter(x[:10] for x in times).items())]
        ch = _most(t["funnel"] for t in ts)
        per = round(per_lead.get(ch, 0), 2)  # shortcut: priced at the main channel's pipeline $ per lead, even for leads from others
        out.append({"id": "monitor:" + m["name"], "kind": "monitor", "channel": ch,
                    "source_tool": None, "title": m["description"],
                    "cause": {"metric": "fired", "now": len(fired), "base": None, "n_now": len(fired), "n_base": None,
                              "change_pct": None, "monitor": m["name"], "signal_type": None},
                    "first_seen": times[0], "last_seen": times[-1],
                    "usd_at_stake": dollars(len(ts), per), "units": len(ts), "unit": "flagged lead", "usd_per_unit": per, "leads": ts,
                    "accounts": len({t["account"] for t in ts if t["account"]}),
                    "actions": [f"Work the {len(ts)} flagged leads today", "Give the rule an owner so each alert is routed to a person"],
                    "series": series})

    history = {}
    for e in events:
        if e["event_name"] == "incident_status":
            history.setdefault(e["fields"]["incident"], []).append({"status": e["fields"]["status"], "at": e["occurred_at"],
                                                                     "by": e["fields"]["by"], "note": e["fields"]["note"]})
    for i in out:
        h = sorted(history.get(i["id"], []), key=lambda x: x["at"])
        last = h[-1] if h else None
        i["status"] = ("regressed" if i["last_seen"] > last["at"] else "resolved") if last and last["status"] == "resolved" \
            else last["status"] if last else "open"
        i["history"] = h
        i["owner_team"] = _most(t["team"] for t in i["leads"])
        i["leads"] = [_lead(t) for t in sorted(i["leads"], key=lambda t: t["id"])]
        i["lead_count"] = len(i["leads"])
        i["experiment"] = EXPERIMENT_OF_INCIDENT.get(i["id"])
    return sorted(out, key=lambda i: (i["status"] == "resolved", -i["usd_at_stake"], i["id"]))

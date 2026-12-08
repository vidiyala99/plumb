"""Channel funnels (briefs/channel-funnels.md): each channel from its source tool's top of funnel to pipeline $ and
won $, the week's early warnings against a 4-week baseline, what each signal type yields, and fixes ranked by
pipeline $ at stake. A pure function of the log's events plus the traces built from them; api/worker/src/channels.ts
is a port, and the contract tests check both give the same numbers.

Stage kinds: agg (a send_stats metric summed over the window), leads (the channel's lead traces), reached (lead
traces that reached a lead stage; meeting counts a deal too), pipeline_usd / won_usd (deal traces of the channel).
Inbox placement is never estimated: no ESP or sequencer API reports it; it needs a seed test.
"""
import math
from collections import Counter
from datetime import timedelta

from common.canon import iso, parse

from .outcomes import event_time
from .traces import deal_key

WEEK_DAYS, BASE_DAYS = 7, 28
FUNNELS = {
    "email_marketing": {"label": "Email marketing", "tools": ["HubSpot marketing email", "Customer.io", "Loops"], "stages": [
        ("sent", "Sent", "agg"), ("delivered", "Delivered", "agg"), ("opened", "Opened", "agg"), ("clicked", "Clicked", "agg"),
        ("lead", "Lead", "leads"), ("meeting", "Meeting", "reached"), ("pipeline", "Pipeline $", "pipeline_usd"), ("won", "Won $", "won_usd")]},
    "outbound": {"label": "Outbound sequences", "tools": ["Apollo", "Smartlead", "Instantly", "HubSpot sequences"], "stages": [
        ("sent", "Contacted", "agg"), ("delivered", "Delivered", "agg"), ("replied", "Replied", "agg"), ("positive", "Positive reply", "agg"),
        ("meeting", "Meeting", "reached"), ("pipeline", "Pipeline $", "pipeline_usd"), ("won", "Won $", "won_usd")]},
    "events": {"label": "Events", "tools": ["Badge scans", "Luma"], "stages": [
        ("lead", "Scanned", "leads"), ("email", "Contacted", "reached"), ("reply", "Replied", "reached"), ("meeting", "Meeting", "reached"),
        ("pipeline", "Pipeline $", "pipeline_usd"), ("won", "Won $", "won_usd")]},
    "paid": {"label": "Paid", "tools": ["Google Ads", "LinkedIn Ads"], "stages": [
        ("spend_usd", "Spend $", "agg"), ("clicked", "Clicks", "agg"), ("lead", "Leads", "leads"), ("meeting", "Meeting", "reached"),
        ("pipeline", "Pipeline $", "pipeline_usd"), ("won", "Won $", "won_usd")]},
    "inbound": {"label": "Inbound and product", "tools": ["Site forms", "Product signups"], "stages": [
        ("visitors", "Visitors", "agg"), ("signups", "Signups", "agg"), ("activated", "Activated", "agg"), ("meeting", "Meeting", "reached"),
        ("pipeline", "Pipeline $", "pipeline_usd"), ("won", "Won $", "won_usd")]},
    # leads no source named (no HubSpot source, no agent `channel`, no badge, no signup): shown as unknown, never inbound
    "unattributed": {"label": "Unattributed (no source)", "tools": [], "stages": [
        ("lead", "Leads", "leads"), ("meeting", "Meeting", "reached"), ("pipeline", "Pipeline $", "pipeline_usd"), ("won", "Won $", "won_usd")]},
}
# Week-over-week rates on tool counts: (numerator, denominator, which way is worse, the stage a unit lost would have
# reached, what to try). A warning fires when the week is worse than its 4-week baseline by 25% or more AND by 3
# standard errors (two-proportion z), so noise on small counts never fires.
RATES = {
    "bounce_rate": ("bounced", "sent", "up", "delivered", "Pause the newest list and verify its addresses before the next send"),
    "delivery_rate": ("delivered", "sent", "down", "delivered", "Check the sending domain's authentication and the newest list"),
    "open_rate": ("opened", "delivered", "down", "opened", "Test the subject line and the send time"),
    "click_rate": ("clicked", "delivered", "down", "clicked", "Put one clear link above the fold"),
    "reply_rate": ("replied", "delivered", "down", "replied", "Rewrite step one around the account's own signal"),
    "positive_rate": ("positive", "replied", "down", "positive", "Sharpen the offer in the step that gets replies"),
    "spam_rate": ("spam", "delivered", "up", "delivered", "Cut the send to engaged contacts only"),
    "unsub_rate": ("unsub", "delivered", "up", "delivered", "Send less often to this list"),
    "ctr": ("clicked", "impressions", "down", "clicked", "Refresh the ad copy for the top keyword"),
    "signup_rate": ("signups", "visitors", "down", "signups", "Check the signup form on the pages with most visitors"),
    "activation_rate": ("activated", "signups", "down", "activated", "Shorten the first-run setup"),
}
DROP, Z = 0.25, 3.0
SIGNAL_ACT_DAYS, SIGNAL_OUTCOME_DAYS, SIGNAL_DEAL_DAYS = 7, 30, 60
SMALL = 10  # below this many, a number carries a small-sample label
MIN_ACTED = 5  # below this many cold accounts on either side, a signal's lift carries a small-sample label
MIN_CONVERTED = 3  # a signal ranks only when at least this many acted-on cold accounts converted AND its lift passes |z| >= Z
OUTLIER_SHARE, OUTLIER_MIN_DEALS = 0.5, 3  # one deal over half a channel's pipeline $ (of 3+ deals) is flagged, never silently summed
TOO_EARLY = "Too early to call: no week of entries is old enough (each step's usual lag) to compare with the weeks before it yet"
NO_DATA = "No leads or tool counts in this channel yet"
STALE = "Nothing recent to compare: the newest entry is from {day}, before the weeks the leak compares"


def _rate(k, n):
    return k / n if n else None


def _z(k1, n1, k0, n0):
    if not n1 or not n0:
        return 0.0
    p = (k1 + k0) / (n1 + n0)
    se = math.sqrt(p * (1 - p) * (1 / n1 + 1 / n0))
    return 0.0 if se == 0 else (k1 / n1 - k0 / n0) / se


def _r(x, n=4):
    return None if x is None else round(x, n)


def dollars(units, per):
    """Every $ figure is units x $ per unit, both returned and both rounded first, so the reader can redo the sum."""
    return round(round(units, 2) * round(per, 2), 2)


RELIABILITY = {"opened": "inflated (Apple MPP)"}  # Apple Mail privacy protection pre-fetches images: opens over-count


def _reached(t, stage):
    have = {s["stage"] for s in t["stages"]}
    return stage in have or (stage == "meeting" and "deal" in have)


def build(events, traces, rollups, now):
    week0 = (now - timedelta(days=WEEK_DAYS)).date().isoformat()
    base0 = (now - timedelta(days=WEEK_DAYS + BASE_DAYS)).date().isoformat()
    today = now.date().isoformat()
    stats = [e for e in events if e["event_name"] == "send_stats"]
    leads = [t for t in traces if t["person"]]
    deals = [t for t in rollups if t["kind"] == "deal"]

    def agg(ch, metric, lo=None, hi=None):
        return sum(e["fields"].get(metric, 0) for e in stats if e["fields"]["channel"] == ch
                   and (lo is None or e["fields"]["day"] >= lo) and (hi is None or e["fields"]["day"] < hi))

    channels, warnings = [], []
    for ch, spec in FUNNELS.items():
        ls = [t for t in leads if t["funnel"] == ch]
        ds = [t for t in deals if t["funnel"] == ch]
        amt = lambda xs: round(sum((t["deal"]["amount"] or 0) for t in xs), 2)  # noqa: E731
        won = [t for t in ds if t["outcome"] == "won"]
        lost = [t for t in ds if t["outcome"] == "lost"]
        stages = []
        for key, label, kind in spec["stages"]:
            if kind == "agg":
                v = round(agg(ch, key), 2) if key == "spend_usd" else agg(ch, key)
            elif kind == "leads":
                v = len(ls)
            elif kind == "reached":
                v = sum(_reached(t, key) for t in ls)
            else:
                v = amt(ds) if kind == "pipeline_usd" else amt(won)
            stages.append({"key": key, "label": label, "kind": kind, "value": v, "reliability": RELIABILITY.get(key)})
        counts = [s for s in stages if s["kind"] in ("leads", "reached") or (s["kind"] == "agg" and s["key"] != "spend_usd")]
        for a, b in zip(counts, counts[1:]):
            b["conv"] = _r(_rate(b["value"], a["value"]))
        leak = _leak(ch, counts, ls, stages, agg, week0, today, base0, now)
        newest = max([t["start"][:10] for t in ls] + [e["fields"]["day"] for e in stats if e["fields"]["channel"] == ch], default=None)
        note = None if leak else NO_DATA if not any(s["value"] for s in counts) else TOO_EARLY if newest and newest >= base0 else STALE.format(day=newest)
        meetings = sum(_reached(t, "meeting") for t in ls)
        spend = round(agg(ch, "spend_usd"), 2)
        pipe = amt(ds)
        reasons = Counter(t["deal"]["lost_reason"] or "No reason given" for t in lost)
        has_stats = any(e["fields"]["channel"] == ch for e in stats)
        sent = agg(ch, "sent")
        channels.append({
            "channel": ch, "label": spec["label"], "tools": spec["tools"], "stages": stages,
            "leak": leak, "leak_note": note, "watch": [], "outliers": _outliers(ds, pipe),
            "outcome": {"leads": len(ls), "meetings": meetings, "deals": len(ds), "won": len(won), "lost": len(lost),
                        "pipeline_usd": pipe, "won_usd": amt(won), "spend_usd": spend if spend else None,
                        "currencies": sorted({t["deal"]["currency"] for t in ds if t["deal"]["currency"]}),
                        "cost_per_meeting": round(spend / meetings, 2) if spend and meetings else None,
                        "cost_per_pipeline_usd": round(spend / pipe, 4) if spend and pipe else None,
                        "small_sample": len(ls) < SMALL},
            "health": {"sent": sent, "bounced": agg(ch, "bounced"), "spam": agg(ch, "spam"), "unsub": agg(ch, "unsub"),
                       "bounce_rate": _r(_rate(agg(ch, "bounced"), sent)), "spam_rate": _r(_rate(agg(ch, "spam"), sent), 5),
                       "unsub_rate": _r(_rate(agg(ch, "unsub"), sent)), "inbox_placement": None,
                       "inbox_placement_note": "needs a seed test: no ESP or sequencer API reports inbox vs spam folder"} if sent else None,
            "lost_reasons": [{"reason": r, "n": n, "usd": amt([t for t in lost if (t["deal"]["lost_reason"] or "No reason given") == r])}
                             for r, n in sorted(reasons.items(), key=lambda x: (-x[1], x[0]))],
            "splits": {split: _splits(ls, ds, split) for split in ("team", "vertical")},
            "has_tool_data": has_stats,
        })
        # early warnings: this week vs the 4 weeks before it
        for name, (num, den, worse, stage, fix) in RATES.items():
            k1, n1, k0, n0 = agg(ch, num, week0, today), agg(ch, den, week0, today), agg(ch, num, base0, week0), agg(ch, den, base0, week0)
            if not n1 or not n0 or not (k0 + k1):
                continue
            r1, r0 = k1 / n1, k0 / n0
            change = (r1 - r0) / r0 if r0 else math.inf
            z = _z(k1, n1, k0, n0)
            dropped = change >= DROP if worse == "up" else change <= -DROP
            if not dropped:
                continue
            sig = significance(z, n1)
            if not sig["significant"] or (z < 0 if worse == "up" else z > 0):  # past the threshold, not past the noise: watch it
                channels[-1]["watch"].append({"metric": name, "now": _r(r1), "base": _r(r0), "n_now": n1, "n_base": n0,
                                              "change_pct": _r(100 * change, 1) if change != math.inf else None, "significance": sig})
                continue
            total = agg(ch, stage)
            per = pipe / total if total else 0
            lost_units, per = round(abs(r1 - r0) * n1, 2), round(per, 2)
            warnings.append({"id": f"{ch}:{name}", "channel": ch, "metric": name, "now": _r(r1), "base": _r(r0), "n_now": n1, "n_base": n0,
                             "change_pct": _r(100 * change, 1) if change != math.inf else None, "z": _r(z, 2), "significance": sig,
                             "units_lost": lost_units, "unit": stage, "usd_per_unit": per,
                             "usd_at_stake": dollars(lost_units, per), "fix": fix,
                             "window": {"week": [week0, today], "baseline": [base0, week0]}})

    signals = _signals(events, deals, now)
    fixes = [{"id": "warn:" + w["id"], "kind": "warning", "channel": w["channel"], "title": w["fix"], "usd_at_stake": w["usd_at_stake"],
              "units": w["units_lost"], "unit": w["unit"], "usd_per_unit": w["usd_per_unit"], "n": w["n_now"], "basis": {"warning": w["id"], "units_lost": w["units_lost"], "unit": w["unit"], "usd_per_unit": w["usd_per_unit"]},
              "experiment": None} for w in warnings]
    for s in signals:
        if s["status"] == "ranked":
            fixes.append({"id": "signal:" + s["signal_type"], "kind": "signal", "channel": None,
                          "title": f"Act on every {s['signal_type'].replace('_', ' ')} within {SIGNAL_ACT_DAYS} days", "usd_at_stake": s["usd_at_stake"],
                          "units": s["lift_basis"]["pipeline_conversions"], "unit": "pipeline conversion", "usd_per_unit": s["lift_basis"]["usd_per_conversion"],
                          "n": s["ignored"], "basis": {"signal_type": s["signal_type"], **s["lift_basis"], "act_days": SIGNAL_ACT_DAYS},
                          "experiment": None})
    # no speed-to-first-email fix: the owner ruled it out (2026-12-07, "sending emails early almost makes no diff")
    fixes.sort(key=lambda f: (-f["usd_at_stake"], f["id"]))
    for i, f in enumerate(fixes):
        f["rank"] = i + 1
    return {"as_of": iso(now), "window": {"week": [week0, today], "baseline": [base0, week0]},
            "channels": channels, "warnings": sorted(warnings, key=lambda w: (-w["usd_at_stake"], w["id"])),
            "signals": signals, "fixes": fixes}


def _outliers(ds, pipe):
    """Deals whose amount is over OUTLIER_SHARE of the channel's pipeline $ (a self-reported or mistyped figure can be
    most of it): listed so a reader sees what the total rests on."""
    priced = [t for t in ds if t["deal"]["amount"]]
    if len(priced) < OUTLIER_MIN_DEALS or not pipe:
        return []
    out = [{"deal_id": t["deal"]["id"], "trace_id": t["id"], "amount": t["deal"]["amount"], "currency": t["deal"]["currency"],
            "share": _r(t["deal"]["amount"] / pipe)} for t in priced if t["deal"]["amount"] > OUTLIER_SHARE * pipe]
    return sorted(out, key=lambda o: (-o["amount"], o["deal_id"]))


def significance(z, n):
    """|z| >= Z is significant; needed = the n at which the same gap would be (n x (Z / |z|)^2), None when no gap."""
    return {"z": _r(z, 2), "n": n, "needed": math.ceil(n * (Z / abs(z)) ** 2) if z else None, "significant": abs(z) >= Z}


CURRENT = {"lead": "entered", "email": "email", "reply": "reply", "meeting": "meeting"}  # a funnel stage -> trace current_stage


def _entered(t, key):
    """When a lead entered a funnel stage (lead = its start; meeting also counts a deal), or None."""
    if key == "lead":
        return parse(t["start"])
    ts = [parse(s["entered_at"]) for s in t["stages"] if s["stage"] == key or (key == "meeting" and s["stage"] == "deal")]
    return min(ts) if ts else None


def _lag_days(ls, a, b):
    """The step's typical lag: the median days from entering a to entering b over every lead that made it, rounded up
    (at least 1; WEEK_DAYS when nobody has made it yet)."""
    lags = sorted((tb - ta).total_seconds() / 86400 for t in ls if (ta := _entered(t, a)) and (tb := _entered(t, b)) and tb >= ta)
    if not lags:
        return WEEK_DAYS
    m = len(lags) // 2
    mid = lags[m] if len(lags) % 2 else (lags[m - 1] + lags[m]) / 2
    return max(1, math.ceil(mid))


def _leak(ch, counts, ls, stages, agg, week0, today, base0, now):
    """The count step that cost the most this week vs its own 4 weeks before: expected (baseline conversion x this
    week's entries) minus actual, then meetings (the channel's meetings per unit of that stage), then pipeline $ (its
    own $ per meeting). When no step fell short, the lowest-converting step, at cost 0. Always with a drill action.
    A channel with nothing in those 4 weeks (an event that ran once) compares with everything before the week.
    Lead steps compare the newest matured week (no right-censoring): leads that entered `from` in
    [now - cohort_days - 7d, now - cohort_days) vs the 4 weeks before that, converted when they entered `to` within
    cohort_days (the step's typical lag). A slow step (a 14-day lag) is still compared; None when no step has a matured
    week with a baseline (build() then says "too early to call")."""
    total = {s["key"]: s["value"] for s in stages}
    meetings, pipe = total.get("meeting", 0), total.get("pipeline", 0)
    per_meeting = pipe / meetings if meetings else 0

    def n(s, lo, hi):
        if s["kind"] == "agg":
            return agg(ch, s["key"], lo, hi)
        xs = [t for t in ls if lo <= t["start"][:10] < hi]
        return len(xs) if s["kind"] == "leads" else sum(_reached(t, s["key"]) for t in xs)

    def cohort(a, b, days, lo, hi):
        """(entered a in [lo, hi) and at least `days` ago, of those entered b within `days`)."""
        span = timedelta(days=days)
        xs = [(t, ta) for t in ls if (ta := _entered(t, a)) and lo <= ta.date().isoformat() < hi and ta + span <= now]
        return len(xs), sum(1 for t, ta in xs if (tb := _entered(t, b)) and tb <= ta + span)

    best = None
    for a, b in zip(counts, counts[1:]):
        if a["kind"] == "agg":
            days, win = None, {"week": [week0, today], "baseline": [base0 or None, week0]}
            aw, bw, ab, bb = n(a, week0, today), n(b, week0, today), n(a, base0, week0), n(b, base0, week0)
        else:
            days = _lag_days(ls, a["key"], b["key"])
            ago = lambda d: (now - timedelta(days=d)).date().isoformat()  # noqa: E731
            w0, w1 = ago(days + WEEK_DAYS), ago(days)
            b0 = ago(days + WEEK_DAYS + BASE_DAYS) if base0 else ""
            win = {"week": [w0, w1], "baseline": [b0 or None, w0]}
            (aw, bw), (ab, bb) = cohort(a["key"], b["key"], days, w0, w1), cohort(a["key"], b["key"], days, b0, w0)
        if not aw or not ab:
            continue
        base_conv = bb / ab
        missing = max(0.0, base_conv * aw - bw)
        m_per = 1.0 if b["key"] == "meeting" else (meetings / total[b["key"]] if total[b["key"]] else 0)
        c, mp = round(missing, 2), round(m_per, 4)
        cost = {"conversions": c, "meetings_per_conversion": mp, "meetings": round(c * mp, 2), "usd_per_meeting": round(per_meeting, 2),
                "pipeline_usd": round(c * mp * round(per_meeting, 2), 2)}
        row = {"from": a["key"], "to": b["key"], "conv": _r(bw / aw), "base_conv": _r(base_conv), "baseline_from": base0 or None, "cohort_days": days,
               "n": aw, "window": win, "expected": round(base_conv * aw, 1),
               "actual": bw, "cost": cost, "significance": significance(_z(bw, aw, bb, ab), aw), "_from": a}
        key = (cost["pipeline_usd"], cost["conversions"], -(bw / aw))
        if best is None or key > best[0]:
            best = (key, row)
    if not best:
        return _leak(ch, counts, ls, stages, agg, week0, today, "", now) if base0 else None
    row = best[1]
    a = row.pop("_from")
    # same gate as warnings and signals: a leak ranks and carries $ only when the step fell (never a rise) past the noise
    sig = row["significance"]
    if sig["z"] is None or sig["z"] >= 0:
        sig["significant"], sig["needed"] = False, None
    row["status"] = "ranked" if sig["significant"] and row["cost"]["pipeline_usd"] > 0 else "watching"
    if row["status"] == "watching":
        row["cost"]["pipeline_usd"] = None
    if a["kind"] == "agg":
        k = sum(1 for t in ls if week0 <= t["start"][:10])  # = the drill's start_after filter
        drill = {"kind": "drill", "text": f"Open the {k} leads this channel brought in this week",
                 "params": {"channel": ch, "start_after": week0 + "T00:00:00Z"}, "n": k}
    else:
        k = sum(1 for t in ls if t["current_stage"] == CURRENT[a["key"]])
        drill = {"kind": "drill", "text": f"Open the {k} leads stuck at {a['label']}", "params": {"channel": ch, "stage": CURRENT[a["key"]]}, "n": k}
    fix = next((f for num, den, _, _, f in RATES.values() if num == row["to"] and den == row["from"]), None)
    row["actions"] = [drill] + ([{"kind": "fix", "text": fix, "params": None, "n": None}] if fix else [])
    return row


def _splits(ls, ds, split):
    keys = sorted({t[split] for t in ls} | {t[split] for t in ds}, key=lambda k: (k is None, k or ""))
    out = []
    for k in keys:
        a, d = [t for t in ls if t[split] == k], [t for t in ds if t[split] == k]
        lost = [t for t in d if t["outcome"] == "lost"]
        top = Counter(t["deal"]["lost_reason"] or "No reason given" for t in lost).most_common()
        top.sort(key=lambda x: (-x[1], x[0]))
        out.append({"key": k, "leads": len(a), "meetings": sum(_reached(t, "meeting") for t in a), "deals": len(d),
                    "won": sum(t["outcome"] == "won" for t in d), "lost": len(lost),
                    "pipeline_usd": round(sum(t["deal"]["amount"] or 0 for t in d), 2),
                    "won_usd": round(sum(t["deal"]["amount"] or 0 for t in d if t["outcome"] == "won"), 2),
                    "top_lost_reason": top[0][0] if top else None, "small_sample": len(a) < SMALL})
    return out


def _signals(events, deals, now, ignored=None):
    """Per signal type: fired -> acted on (we emailed the account within 7 days) -> replied / meeting (30 days) ->
    pipeline $ / won $ (deals on the account created within 60 days). A deal can follow several signals: they overlap."""
    by_acct = {}
    for e in events:
        if e["account_key"] and e["event_name"] in ("email", "meeting"):
            by_acct.setdefault(e["account_key"], []).append(e)
    deal_at = {t["deal"]["id"]: t for t in deals}
    created = [(e["account_key"], parse(event_time(e)), deal_at.get(deal_key(e))) for e in events
               if e["event_name"] == "crm" and e["fields"].get("action") == "deal_created"]

    def hit(k, t0, days, pred):
        end = t0 + timedelta(days=days)
        return any(t0 <= parse(event_time(e)) <= end and pred(e) for e in by_acct.get(k, []))

    rows = {}
    for s in (e for e in events if e["event_name"] == "signal"):
        k, t0, f = s["account_key"], parse(event_time(s)), s["fields"]
        r = rows.setdefault(f["signal_type"], {"signal_type": f["signal_type"], "tools": set(), "fired": 0, "acted": 0, "replied": 0,
                                                "meetings": 0, "pipeline_usd": 0.0, "won_usd": 0.0, "acted_conv": 0, "ignored_conv": 0, "conv": 0,
                                                "cold_acted": 0, "cold_ignored": 0, "warm": 0})
        r["tools"].add(f["source_tool"])
        r["fired"] += 1
        acted = hit(k, t0, SIGNAL_ACT_DAYS, lambda e: e["event_name"] == "email" and e["fields"]["action"] == "sent")
        r["acted"] += acted
        if not acted and ignored is not None:
            ignored.append(s)
        r["replied"] += hit(k, t0, SIGNAL_OUTCOME_DAYS, lambda e: e["event_name"] == "email" and e["fields"]["action"] == "replied")
        r["meetings"] += hit(k, t0, SIGNAL_OUTCOME_DAYS, lambda e: e["event_name"] == "meeting" and e["fields"]["action"] == "booked")
        ds = [d for a, at, d in created if d and a == k and t0 <= at <= t0 + timedelta(days=SIGNAL_DEAL_DAYS)]
        usd = sum(d["deal"]["amount"] or 0 for d in ds)
        r["pipeline_usd"] += usd
        r["won_usd"] += sum(d["deal"]["amount"] or 0 for d in ds if d["outcome"] == "won")
        r["conv"] += bool(ds)
        # the lift compares cold accounts only: on an account already in talks the email and the deal would have come anyway
        if any(t0 - timedelta(days=SIGNAL_OUTCOME_DAYS) <= parse(event_time(e)) < t0 for e in by_acct.get(k, [])):
            r["warm"] += 1
            continue
        r["cold_acted" if acted else "cold_ignored"] += 1
        r["acted_conv" if acted else "ignored_conv"] += bool(ds)
    out = []
    for r in rows.values():
        # incremental lift, not $ per acted: the acted ones were picked because they looked promising
        ignored = r["fired"] - r["acted"]
        ra = r["acted_conv"] / r["cold_acted"] if r["cold_acted"] else 0.0
        rb = r["ignored_conv"] / r["cold_ignored"] if r["cold_ignored"] else 0.0
        per = r["pipeline_usd"] / r["conv"] if r["conv"] else 0.0
        units = round(r["cold_ignored"] * max(0.0, ra - rb), 2)
        # the same gate as a warning: a lift that is not past the noise prices nothing ("watching: n, needed")
        sig = significance(_z(r["acted_conv"], r["cold_acted"], r["ignored_conv"], r["cold_ignored"]), r["cold_acted"])
        ranked = r["acted_conv"] >= MIN_CONVERTED and sig["significant"] and ra > rb
        if not ranked:  # needed: the acted-on n at which both would hold at today's rates (None: nothing converted yet)
            sig["needed"] = max(sig["needed"] or 0, -(-MIN_CONVERTED * r["cold_acted"] // r["acted_conv"])) if ra > rb and r["acted_conv"] else None
        out.append({"signal_type": r["signal_type"], "tools": sorted(r["tools"]), "fired": r["fired"], "acted": r["acted"],
                    "act_rate": _r(r["acted"] / r["fired"]), "replied": r["replied"], "meetings": r["meetings"],
                    "pipeline_usd": round(r["pipeline_usd"], 2), "won_usd": round(r["won_usd"], 2),
                    "usd_per_100": round(100 * r["pipeline_usd"] / r["fired"], 2), "ignored": ignored,
                    "lift_basis": {"warm_excluded": r["warm"], "acted": r["cold_acted"], "acted_converted": r["acted_conv"],
                                   "ignored": r["cold_ignored"], "ignored_converted": r["ignored_conv"],
                                   "rate_acted": _r(ra), "rate_ignored": _r(rb), "lift": _r(max(0.0, ra - rb)),
                                   "pipeline_conversions": units, "usd_per_conversion": round(per, 2)},
                    "significance": sig, "status": "ranked" if ranked else "watching",
                    "usd_at_stake": dollars(units, per) if ranked else None,
                    "small_sample": r["cold_acted"] < MIN_ACTED or r["cold_ignored"] < MIN_ACTED})
    return sorted(out, key=lambda r: (-r["usd_per_100"], r["signal_type"]))


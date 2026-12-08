"""Accounts (the Traces page's default unit, briefs/HANDOFF.md 22:48): one row per account trace, its leads nested, with
the channels and tools that brought them, the furthest lead stage, team and vertical, pipeline and won $ from the
deals on its leads, the lost reason when every deal is lost, the open incident it is part of, and the last touch.
A lead with no account (a free-mail address with no HubSpot company) has no account trace and no row.
api/worker/src/accounts.ts is a port; GET /accounts filters the leads by the /traces params and keeps the accounts
that have one."""
from collections import Counter

from .outcomes import STAGES

NO_REASON = "No reason given"
LIVE = ("open", "acknowledged", "regressed")  # an incident that is not resolved


def person(t):
    return {"id": t["id"], "name": t["name"], "funnel": t["funnel"], "source_tool": t["source_tool"],
            "current_stage": t["current_stage"], "start": t["start"]}


def row(a, members, shown, deals, incidents):
    """a: the account trace; members: its lead traces; shown: the ones a filter kept (the nested people; every other
    field is the whole account's); deals: deal traces on its leads; incidents: every incident, highest $ first."""
    ids = {t["id"] for t in members}
    won = [d for d in deals if d["outcome"] == "won"]
    lost = [d for d in deals if d["outcome"] == "lost"]
    outcome = "won" if won else "open" if len(lost) < len(deals) else "lost" if deals else None
    reasons = sorted(Counter(d["deal"]["lost_reason"] or NO_REASON for d in lost).items(), key=lambda x: (-x[1], x[0]))
    inc = next((i for i in incidents if i["status"] in LIVE and ids & {x["id"] for x in i["leads"]}), None)
    return {"id": a["id"], "account": a["account"], "name": a["name"],
            "people": [person(t) for t in sorted(shown, key=lambda t: (t["start"], t["id"]))], "people_total": len(members),
            "channels": sorted({t["funnel"] for t in members}), "source_tools": sorted({t["source_tool"] for t in members if t["source_tool"]}),
            "furthest_stage": max((t["current_stage"] for t in members), key=STAGES.index),
            "team": a["team"], "vertical": a["vertical"], "deals": len(deals),
            "pipeline_usd": round(sum(d["deal"]["amount"] or 0 for d in deals), 2), "won_usd": round(sum(d["deal"]["amount"] or 0 for d in won), 2),
            "deal_outcome": outcome, "lost_reason": reasons[0][0] if outcome == "lost" else None,
            "incident": {"id": inc["id"], "title": inc["title"], "usd_at_stake": inc["usd_at_stake"]} if inc else None,
            "last_touch": a["end"]}


def order(rows):
    """Default order: pipeline $ high to low, then the latest touch, then id."""
    rows.sort(key=lambda r: r["id"])
    rows.sort(key=lambda r: r["last_touch"], reverse=True)
    rows.sort(key=lambda r: r["pipeline_usd"], reverse=True)
    return rows


def build(traces, rollups, incidents, keep=None):
    """keep: the lead trace ids a filter kept (None = every lead)."""
    leads = {t["person"]: t for t in traces if t["person"]}
    deals = [t for t in rollups if t["kind"] == "deal"]
    out = []
    for a in (t for t in rollups if t["kind"] == "account"):
        members = [leads[p] for p in a["members"] if p in leads]
        shown = [t for t in members if keep is None or t["id"] in keep]
        if shown:
            out.append(row(a, members, shown, [d for d in deals if set(a["members"]) & set(d["members"])], incidents))
    return order(out)

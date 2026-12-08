"""Lead stages and outcomes, defined once. The trace view (stages, `outcome=` filter, stage-leg stats) and the experiment
replay both use these, and the Worker's readmodel.ts is a port of this file (the contract tests check them equal).

Stages: entered (the trace's first event), then email (first `email:sent`), reply (`email:replied`), meeting
(`meeting:booked`), deal (`crm:deal_created`). Each later stage is the first matching event at or after the stage
before it was reached, so a stage path never runs backwards in time; a stage the lead skipped is absent.

Outcomes, checked in this order (the first that holds wins):
  meeting_14d          a meeting booked on the lead's account within 14 days of the anchor (owner Push window)
  replied_30d          a reply on the account within 30 days of the anchor (owner Drop window)
  no_first_email       we never emailed the lead
  stalled_first_email  emailed, no meeting or reply in those windows, and STALL_AFTER_H hours have passed
  moving               emailed, no meeting or reply yet, under STALL_AFTER_H hours since the first email
The anchor is the badge scan, else the CRM contact (a demo request creates one), else the trace's first event.
"""
from datetime import timedelta

from common.canon import parse
from common.facts import RULES
from common.resolve import event_key, matches

STAGES = ("entered", "email", "reply", "meeting", "deal")
STAGE_OF = {"email:sent": "email", "email:replied": "reply", "meeting:booked": "meeting", "crm:deal_created": "deal"}
STALL_AFTER_H = 48  # the hot_no_reply_48h monitor's window, applied to every emailed lead
OUTCOMES = ("meeting_14d", "replied_30d", "no_first_email", "stalled_first_email", "moving")


def first(evs, pred):
    return next((e for e in evs if pred(e)), None)


def is_sent(e):
    return e["event_name"] == "email" and e["fields"]["action"] == "sent"


def anchor_of(evs):
    """Where the lead's clock starts: the badge scan, else the CRM contact (a demo request creates one)."""
    return first(evs, lambda e: e["event_name"] == "badge_scan") or \
        first(evs, lambda e: e["event_name"] == "crm" and e["fields"]["action"] == "contact_created")


def event_time(e):
    """When it happened; a source that gives no time falls back to when we saw it (the span says which)."""
    return e["occurred_at"] or e["observed_at"]


def within(evs, t0, rule):
    end = t0 + timedelta(days=rule["within_days"])
    return any(e["occurred_at"] and t0 <= parse(e["occurred_at"]) <= end and matches(e, rule["matches"]) for e in evs)


def reference(account_events, t0):
    """Outcomes under the owner's pre-registered windows, counted on the account, from t0."""
    return {"meeting_14d": within(account_events, t0, RULES["push"]), "replied_30d": within(account_events, t0, RULES["drop"])}


def stages(evs):
    """[(stage, at)] in stage order; evs sorted by event_time."""
    out = [("entered", event_time(evs[0]))]
    for k in STAGES[1:]:
        prev = out[-1][1]
        e = first(evs, lambda e: event_time(e) >= prev and STAGE_OF.get(event_key(e)[-1]) == k)
        if e:
            out.append((k, event_time(e)))
    return out


def outcome_base(evs, account_events):
    """-> (outcome or "emailed", stall_at or None). "emailed" turns into stalled_first_email at stall_at, else moving."""
    a = anchor_of(evs)
    t0 = parse(a["occurred_at"]) if a and a["occurred_at"] else parse(event_time(evs[0]))
    ref = reference(account_events, t0)
    if ref["meeting_14d"]:
        return "meeting_14d", None
    if ref["replied_30d"]:
        return "replied_30d", None
    sent = first(evs, is_sent)
    if not sent:
        return "no_first_email", None
    return "emailed", parse(event_time(sent)) + timedelta(hours=STALL_AFTER_H)


# Deal traces (briefs/deal-account-traces.md): the stages are the deal's HubSpot dealstage values in time order.
# shortcut: order and won/lost come from HubSpot's default pipeline; a custom pipeline's stage ids sort after these and
# read as "open" until the connector reads /crm/v3/pipelines/deals.
DEAL_STAGES = ("appointmentscheduled", "qualifiedtobuy", "presentationscheduled", "decisionmakerboughtin", "contractsent",
               "closedwon", "closedlost")
DEAL_OUTCOMES = ("won", "lost", "open")


def deal_path(own):
    """[(stage, at)] from a deal's own events (sorted by time): each change of value, repeats dropped. HubSpot: its
    dealstage history, else the stage on its record at creation. Any other CRM (agent bridge): the stage its
    deal_created row names, then each stage_changed row's stage."""
    c = next(e for e in own if e["fields"].get("action") == "deal_created")
    hub = c["source"]["system"] == "hubspot"
    hist = [(e["fields"]["stage"], event_time(e)) for e in own if e["fields"].get("action") == "stage_changed"
            and (e["raw"]["row"]["property"] == "dealstage" if hub else bool(e["fields"].get("stage")))]
    if not hub and c["fields"].get("stage"):
        hist.insert(0, (c["fields"]["stage"], event_time(c)))
    if not hist:
        hist = [((c["raw"]["row"]["properties"].get("dealstage") if hub else None) or "unknown", event_time(c))]
    out = []
    for k, at in sorted(hist, key=lambda x: x[1]):
        if not out or out[-1][0] != k:
            out.append((k, at))
    return out


def deal_outcome(stage):
    """won / lost / open. HubSpot's closedwon / closedlost; another CRM may say won, Closed Won, closed-lost..."""
    s = "".join(ch for ch in stage.lower() if ch.isalpha())
    return "won" if s in ("closedwon", "won") else "lost" if s in ("closedlost", "lost") else "open"


def outcome_at(base, stall_at, now):
    if base != "emailed":
        return base
    return "stalled_first_email" if now >= stall_at else "moving"

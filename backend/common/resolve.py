"""Apply a decision's own pre-registered resolution rule to events. Shared by the converter and both replays."""
from datetime import timedelta

from .canon import iso, parse


def event_key(e):
    action = (e.get("fields") or {}).get("action")
    return [e["event_name"]] + ([f"{e['event_name']}:{action}"] if action else [])


def on_account(e, account_ref):
    """Join by domain, or by the source's own account id while the domain is still unknown (late resolution)."""
    src = e["source"].get("account_ref")
    return e["account_key"] == account_ref or (src is not None and "ref:" + src == account_ref)


def matches(e, patterns):
    return any(k in patterns for k in event_key(e))


def resolve_event_window(decision, rule, events, as_of=None, id_field="ref"):
    """Did one of `rule.matches` happen for the subject's account inside the window, as known at `as_of`?

    Events with no occurred_at cannot be placed in a window and never count.
    """
    start = parse(decision["decided_at"])
    end = start + timedelta(days=rule["within_days"])
    known = iso(as_of) if as_of else None
    hits = [e for e in events
            if on_account(e, decision["subject"]["account_ref"]) and e["occurred_at"]
            and iso(start) <= e["occurred_at"] <= iso(end) and matches(e, rule["matches"])
            and (known is None or e["observed_at"] <= known)]
    happened = bool(hits)
    return {"happened": happened, "right": happened == (rule["right_if"] == "happened"),
            "resolved_at": end, "evidence": sorted(e[id_field] for e in hits)}

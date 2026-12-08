"""Product events as Segment `track` calls (messageId, event, userId, timestamp, context.traits, context.campaign)."""
from . import event, load, seen_at

SYSTEMS = ("segment",)
ACTIONS = {"Signed Up": "signup", "Repo Connected": "repo_connected", "Trial Started": "trial_started"}


def rows(raw):
    out = []
    for t in load(raw / "segment" / "tracks.jsonl"):
        out.append(event("product", {"action": ACTIONS.get(t["event"], t["event"]), "text": f"{t['event']} ({t['userId']})",
                                     "by": None, "campaign": t["context"].get("campaign", {}).get("name")},
                         system="segment", source_ref=f"segment:{t['messageId']}", unit="activity", raw_row=t,
                         occurred=t["timestamp"], observed=seen_at(t["timestamp"], 2),
                         person=(t["context"]["traits"].get("email") or "").lower() or None))
    return out


def keys(ev):
    t = ev["raw"]["row"]
    return [f"segment:{t['messageId']}"] + ([f"seguser:{t['userId']}"] if t["event"] == "Signed Up" else [])


def parents(ev):
    t = ev["raw"]["row"]
    return [f"seguser:{t['userId']}"] if t["event"] != "Signed Up" else []

"""Gmail API messages (users.messages.get, format=full): headers, internalDate in ms, base64url body."""
import base64
from datetime import datetime

from common.canon import UTC, iso

from . import event, external, load, seen_at

SYSTEMS = ("gmail",)


def headers(m):
    return {h["name"].lower(): h["value"] for h in m["payload"]["headers"]}


def rows(raw):
    out = []
    for m in load(raw / "gmail" / "messages.jsonl"):
        h, data = headers(m), m["payload"]["body"]["data"]
        body = base64.urlsafe_b64decode(data + "=" * (-len(data) % 4)).decode("utf-8")
        sent = "SENT" in m["labelIds"]
        at = iso(datetime.fromtimestamp(int(m["internalDate"]) / 1000, UTC))
        out.append(event("email", {"action": "sent" if sent else ("replied" if "in-reply-to" in h else "received"),
                                   "subject": h.get("subject"), "text": body, "by": h["from"] if sent else None},
                         system="gmail", source_ref=f"gmail:{m['id']}", unit="message", raw_row=m, occurred=at,
                         observed=seen_at(at, 5), person=external(h.get("to"), h.get("from")) if sent else external(h.get("from"))))
    return out


def keys(ev):
    return [f"msgid:{headers(ev['raw']['row'])['message-id']}", f"gmail:{ev['raw']['row']['id']}"]


def parents(ev):
    h = headers(ev["raw"]["row"])
    return ([f"msgid:{h['in-reply-to']}"] if "in-reply-to" in h else []) + [f"drafted:gmail:{ev['raw']['row']['id']}"]

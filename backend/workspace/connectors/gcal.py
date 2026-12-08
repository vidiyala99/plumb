"""Google Calendar events (events.list items): a meeting is booked when the event is created."""
from . import event, external, load, seen_at

SYSTEMS = ("google-calendar",)


def rows(raw):
    out = []
    for e in load(raw / "gcal" / "events.json")["items"]:
        out.append(event("meeting", {"action": "booked" if e["status"] == "confirmed" else e["status"],
                                     "text": f"{e['summary']}, starts {e['start']['dateTime']}",
                                     "by": e["organizer"]["email"], "campaign": None},
                         system="google-calendar", source_ref=f"gcal:{e['id']}", unit="meeting", raw_row=e,
                         occurred=e["created"], observed=seen_at(e["created"], 5),
                         person=external(*[a["email"] for a in e.get("attendees", [])])))
    return out


def keys(ev):
    return [f"gcal:{ev['raw']['row']['id']}"]


def parents(ev):
    prior = ev["raw"]["row"].get("extendedProperties", {}).get("private", {}).get("rebookOf")
    return [f"gcal:{prior}"] if prior else []

"""Call recorder: one record per scheduled call, with the calendar event id, status and a speaker-labelled transcript.
A completed call is a `call` span; a call nobody from the prospect joined is a `meeting:no_show` span."""
from datetime import timedelta

from common.canon import iso, parse

from . import OUR_DOMAIN, event, external, load, seen_at

SYSTEMS = ("call-recorder",)


def rows(raw):
    out = []
    for r in load(raw / "recorder" / "transcripts.jsonl"):
        ours = next((p for p in r["participants"] if p.endswith("@" + OUR_DOMAIN)), None)
        done = seen_at(iso(parse(r["started_at"]) + timedelta(seconds=r["duration_s"])), 20)
        common = dict(system="call-recorder", source_ref=f"recorder:{r['id']}", unit="meeting", raw_row=r,
                      occurred=r["started_at"], observed=done, person=external(*r["invitees"]))
        if r["status"] == "no_show":
            out.append(event("meeting", {"action": "no_show", "text": "No one from the prospect joined", "by": ours, "campaign": None}, **common))
        else:
            out.append(event("call", {"text": f"Call recording, {r['duration_s'] // 60} min", "duration_s": r["duration_s"], "by": ours,
                                      "excerpts": [{"at_s": t["start_s"], "speaker": t["speaker"], "text": t["text"]} for t in r["transcript"]]},
                             **common))
    return out


def keys(ev):
    return [f"recorder:{ev['raw']['row']['id']}"]


def parents(ev):
    return [f"gcal:{ev['raw']['row']['meeting_id']}"]

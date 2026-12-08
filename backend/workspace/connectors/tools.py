"""Tools the CRM never sees per lead, sent as agent-bridge drafts (api/worker/src/ingest.ts completeDraft, ported):
send_stats (an ESP, sequencer, ad or web-analytics tool's counts for one campaign and day) and signal (an account
signal: intent, a job change, a pricing-page visit). Neither has a person, so neither lands in a lead trace."""
from . import event, load, seen_at

SYSTEMS = ("apollo", "hubspot-marketing", "hubspot-web", "google-ads", "plausible", "sales-navigator", "bombora", "plumb")


def draft(d, observed):
    """A draft -> its shape B event, exactly as the Worker's completeDraft fills it (observed = when it was read)."""
    person = d["person_key"].strip().lower() if isinstance(d.get("person_key"), str) else None
    row = event(d["event_name"], d["fields"], system=d.get("system") or "agent", source_ref=d["source_ref"], unit=d.get("unit") or "activity",
                raw_row=d, occurred=d.get("occurred_at"), observed=observed, person=person, caveats=d.get("caveats") or [],
                account=d.get("account_key"))
    return row


def rows(raw):
    out = []
    for name in ("send_stats.jsonl", "signals.jsonl", "incident_status.jsonl"):
        f = raw / "tools" / name
        if f.exists():
            out += [draft(d, seen_at(d["occurred_at"], 30)) for d in load(f)]
    return out


def keys(ev):
    return []


def parents(ev):
    return []

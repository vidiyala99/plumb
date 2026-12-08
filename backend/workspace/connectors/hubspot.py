"""HubSpot CRM v3 objects read with propertiesWithHistory (research/backend-references.md 1b). Contacts and deals
become a created event plus one stage_changed event per history entry; the dedup key per entry is
(object, id, property, timestamp, value), as the reference note recommends. Email, meeting and call engagements map to
email / meeting / call events. api/worker/src/hubspot.ts is the same mapping for her live portal (api/HUBSPOT.md 4);
a contract test checks both give the same rows for the same records."""
import re
from datetime import datetime

from common.canon import UTC, iso

from . import event, load, seen_at

SYSTEMS = ("hubspot",)
LAG = 15  # minutes: the connector polls
EMAIL = re.compile(r"^[^@\s]+@[a-z0-9-]+(\.[a-z0-9-]+)+$")  # shape B's person_key pattern
# Traffic source (the contact's original source and drill-downs; api/HUBSPOT.md 4b). Which drill-down holds the
# utm_campaign depends on the source (knowledge.hubspot.com "Understand Original and Latest traffic source properties").
CHANNEL_PROPS = ("hs_analytics_source", "hs_analytics_source_data_1", "hs_analytics_source_data_2", "hs_latest_source")
SOURCES = ("ORGANIC_SEARCH", "PAID_SEARCH", "EMAIL_MARKETING", "SOCIAL_MEDIA", "REFERRALS", "OTHER_CAMPAIGNS", "DIRECT_TRAFFIC",
           "OFFLINE", "PAID_SOCIAL", "AI_REFERRALS")
CAMPAIGN_IN = {"PAID_SEARCH": 1, "EMAIL_MARKETING": 1, "OTHER_CAMPAIGNS": 1, "SOCIAL_MEDIA": 2, "PAID_SOCIAL": 2, "AI_REFERRALS": 2}
DIRECTION = {"EMAIL": "sent", "INCOMING_EMAIL": "replied", "FORWARDED_EMAIL": "forwarded"}


def ts(t):
    """HubSpot times are ISO with milliseconds (or epoch ms for hs_timestamp on some reads); the log keeps whole seconds."""
    if not t:
        return None
    if str(t).isdigit():
        return iso(datetime.fromtimestamp(int(t) // 1000, UTC))
    return t[:19] + "Z"


def _change(obj, rec, prop, entry, person, by):
    ref = f"hubspot:{obj}:{rec['id']}:{prop}:{entry['timestamp']}:{entry['value']}"
    at = ts(entry["timestamp"])
    return event("crm", {"action": "stage_changed", "text": f"{prop} -> {entry['value']}", "stage": entry["value"], "by": by,
                         "campaign": None},
                 system="hubspot", source_ref=ref, unit="state", raw_row={"object": obj, "id": rec["id"], "property": prop, "entry": entry},
                 occurred=at, observed=seen_at(at, LAG), person=person)


def _person(email):
    """The person key: her contact's email, lower-cased; None when it is missing or not an address shape B accepts."""
    e = (email or "").strip().lower()
    return e if EMAIL.match(e) else None


def _who(p):
    name = " ".join(x for x in (p.get("firstname"), p.get("lastname")) if x) or p.get("email") or "(no name)"
    role = " at ".join(x for x in (p.get("jobtitle"), p.get("company")) if x)
    return f"{name}, {role}" if role else name


def _amount(a):
    try:
        return f" (${int(float(a)):,})"
    except (TypeError, ValueError):
        return ""


ENTITY = {"&nbsp;": " ", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&amp;": "&"}


def html_text(h):
    """hs_email_html as plain text when HubSpot has no hs_email_text: tags out, a few entities decoded, spaces collapsed.
    shortcut: not an HTML parser (no numeric entities beyond &#39;); enough for a span's preview text. Same as hubspot.ts."""
    t = re.sub(r"<(script|style)\b[^>]*>[\s\S]*?</\1\s*>", " ", str(h or ""), flags=re.I)
    t = re.sub(r"&(nbsp|lt|gt|quot|#39|amp);", lambda m: ENTITY[m.group(0)], re.sub(r"<[^>]*>", " ", t))
    return re.sub(r"\s+", " ", t).strip()


def team_of(owner):
    """An owner's team: the one HubSpot marks primary, else the first; None when the owner is on no team."""
    ts = (owner or {}).get("teams") or []
    t = next((t for t in ts if t.get("primary")), ts[0] if ts else None)
    return t.get("name") if t else None


def _first_contact(rec):
    rs = rec.get("associations", {}).get("contacts", {}).get("results", [])
    return rs[0]["id"] if rs else None


def contact_rows(c, owners, companies=None):
    """companies: company id -> record, when the install may read companies; the first associated company's industry
    is the lead's vertical (traces.vertical_of). shortcut: read with the contact, so a later industry edit on the
    company reaches only contacts read after it."""
    p = c["properties"]
    person = _person(p.get("email"))
    owner = owners.get(p.get("hubspot_owner_id")) or {}
    by = owner.get("email")
    co = next((companies[x["id"]] for x in c.get("associations", {}).get("companies", {}).get("results", [])
               if companies and x["id"] in companies), None)
    at = ts(c["createdAt"])
    base = {"object": "contact", "id": c["id"], "createdAt": c["createdAt"],
            "properties": {k: p.get(k) for k in ("email", "firstname", "lastname", "jobtitle", "company", "lead_campaign", *CHANNEL_PROPS)},
            # a free-mail lead's account is its HubSpot company (traces.account_key); read when the install may read companies
            **({"associations": {"companies": c["associations"]["companies"]}} if c.get("associations", {}).get("companies") else {}),
            "owner_team": team_of(owner), **({"industry": co["properties"].get("industry")} if co else {})}
    out = [event("crm", {"action": "contact_created", "text": _who(p), "stage": None, "by": by, "campaign": p.get("lead_campaign")},
                 system="hubspot", source_ref=f"hubspot:contact:{c['id']}", unit="contact", raw_row=base,
                 occurred=at, observed=seen_at(at, LAG), person=person)]
    return out + [_change("contact", c, prop, e, person, by) for prop, es in c.get("propertiesWithHistory", {}).items() for e in es]


def deal_rows(d, owners, email_of):
    p = d["properties"]
    contact = _first_contact(d)
    owner = owners.get(p.get("hubspot_owner_id")) or {}
    person, by = email_of.get(contact), owner.get("email")
    at = ts(d["createdAt"])
    base = {"object": "deal", "id": d["id"], "createdAt": d["createdAt"], "associations": d.get("associations", {}),
            "properties": {k: p.get(k) for k in ("dealname", "amount", "pipeline", "dealstage", "closedate", "closed_lost_reason")},
            "owner_team": team_of(owner)}
    out = [event("crm", {"action": "deal_created", "text": f"{p.get('dealname') or '(no name)'}{_amount(p.get('amount'))}",
                         "stage": None, "by": by, "campaign": None},
                 system="hubspot", source_ref=f"hubspot:deal:{d['id']}", unit="state", raw_row=base,
                 occurred=at, observed=seen_at(at, LAG), person=person)]
    return out + [_change("deal", d, prop, e, person, by) for prop, es in d.get("propertiesWithHistory", {}).items() for e in es]


def engagement_rows(kind, r, owners, email_of):
    """One email, meeting or call object; None when it maps to nothing (a call with no notes)."""
    p = r["properties"]
    person, by = email_of.get(_first_contact(r)), (owners.get(p.get("hubspot_owner_id")) or {}).get("email")
    # a meeting's hs_timestamp is its start (often in the future): the booking happened when the record was created
    at = ts(r["createdAt"] if kind == "meeting" else p.get("hs_timestamp") or r["createdAt"])
    raw = {"object": kind, "id": r["id"], "createdAt": r["createdAt"], "associations": r.get("associations", {}), "properties": p}
    common = dict(system="hubspot", source_ref=f"hubspot:{kind}:{r['id']}", raw_row=raw, occurred=at,
                  observed=seen_at(at, LAG), person=person)
    if kind == "email":
        return event("email", {"action": DIRECTION.get(p.get("hs_email_direction"), "received"), "subject": p.get("hs_email_subject"),
                               "text": p.get("hs_email_text") or html_text(p.get("hs_email_html")) or "(no text)", "by": by}, unit="message", **common)
    if kind == "meeting":
        canceled = (p.get("hs_meeting_outcome") or "").upper() == "CANCELED"
        start = p.get("hs_meeting_start_time")
        return event("meeting", {"action": "canceled" if canceled else "booked",
                                 "text": (p.get("hs_meeting_title") or "Meeting") + (f", starts {start}" if start else ""),
                                 "by": by, "campaign": None}, unit="meeting", **common)
    if not p.get("hs_call_body"):
        return None
    return event("call", {"text": p.get("hs_call_title") or "Call", "duration_s": int(float(p.get("hs_call_duration") or 0)) // 1000,
                          "by": by, "excerpts": [{"at_s": 0, "speaker": "notes", "text": p["hs_call_body"]}]},
                 unit="activity", caveats=["call notes, not a transcript"], **common)


def map_records(owners_list, contacts, deals, engagements=(), companies=()):
    """Raw HubSpot API records -> event rows. engagements: (kind, record) pairs, kind in email / meeting / call.
    companies: company records (read only when the install may read companies)."""
    owners = {o["id"]: o for o in owners_list}
    email_of = {c["id"]: _person(c["properties"].get("email")) for c in contacts}
    cos = {x["id"]: x for x in companies}
    out = [r for c in contacts for r in contact_rows(c, owners, cos)]
    out += [r for d in deals for r in deal_rows(d, owners, email_of)]
    return out + [x for kind, r in engagements if (x := engagement_rows(kind, r, owners, email_of))]


def rows(raw):
    d = raw / "hubspot"
    eng = [(k, r) for k in ("email", "meeting", "call") if (d / f"{k}s.json").exists() for r in load(d / f"{k}s.json")["results"]]
    cos = load(d / "companies.json")["results"] if (d / "companies.json").exists() else []
    return map_records(load(d / "owners.json")["results"], load(d / "contacts.json")["results"], load(d / "deals.json")["results"], eng, cos)


def keys(ev):
    r = ev["raw"]["row"]
    return [f"hs:{r['object']}:{r['id']}"] if ev["fields"].get("action") != "stage_changed" else []


def parents(ev):
    r = ev["raw"]["row"]
    if ev["fields"].get("action") == "stage_changed":
        return [f"hs:{r['object']}:{r['id']}"]
    if ev["fields"].get("action") == "deal_created" or r["object"] in ("email", "meeting", "call"):
        return [f"hs:contact:{x['id']}" for x in r.get("associations", {}).get("contacts", {}).get("results", [])]
    return []


def channel(evs):
    """The trace's channel: its HubSpot contact's original traffic source, or None when no contact carries one.
    detail = the drill-down that is not the campaign; campaign = the utm_campaign drill-down, else the contact's
    lead_campaign (an event's badge import)."""
    c = next((e for e in evs if e["source"]["system"] == "hubspot" and e["fields"].get("action") == "contact_created"
              and e["raw"]["row"]["properties"].get("hs_analytics_source")), None)
    if not c:
        return None
    p = c["raw"]["row"]["properties"]
    k = CAMPAIGN_IN.get(p["hs_analytics_source"])
    d1, d2 = p.get("hs_analytics_source_data_1"), p.get("hs_analytics_source_data_2")
    return {"source": p["hs_analytics_source"], "detail": d2 if k == 1 else d1,
            "campaign": d1 if k == 1 else d2 if k == 2 else p.get("lead_campaign"), "latest_source": p.get("hs_latest_source")}

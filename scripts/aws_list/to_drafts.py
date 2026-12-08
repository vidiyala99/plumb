"""Her event list as CSV -> agent-bridge drafts (api/worker/src/ingest.ts INGEST_SCHEMA), one JSON row per line.

  python -I scripts/aws_list/to_drafts.py <out.jsonl> <file.csv> [<file.csv> ...]
  python -I scripts/aws_list/to_drafts.py --selftest

Each file is told apart by its headers (briefs/aws-list-readiness.md "Real export headers"):
  AWS re:Invent lead report  (Lead ID, Scan Date and Time)  -> badge_scan per scan (+ booth_note when Notes or answers)
  HubSpot contacts export    (Record ID, Lifecycle Stage)   -> crm contact_created, email sent (Last Contacted),
                                                               email replied (Recent Sales Email Replied Date),
                                                               crm stage_changed (Lifecycle Stage)
A file it does not know stops the run and names the headers it looked for; a row with no email is skipped and counted.
Prints a one-line JSON summary (rows read, drafts written, skipped and why) to stdout.
"""
import csv
import json
import re
import sys
from datetime import datetime, timedelta

PST = timedelta(hours=8)  # re:Invent is in Las Vegas; December is PST (UTC-8)
TZ_CAVEAT = "Scan Date and Time read as Las Vegas local time (PST); the AWS report does not name its time zone"
LAST_CONTACTED = "HubSpot Last Contacted: the last logged call, sales email or meeting, read as an email sent"
STAGE_NO_TIME = "Stage from an export: current value; the export has no change time, so it is dated at contact creation (earliest possible)"
CAMPAIGN = {"Booth": "reinvent-2026-booth", "Session": "reinvent-2026-session"}
EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def norm(s):
    return re.sub(r"[^a-z0-9]", "", (s or "").lower())


def kind_of(headers):
    h = {norm(x) for x in headers}
    if {"leadid", "scandateandtime", "email"} <= h:
        return "aws"
    if {"recordid", "email", "lifecyclestage"} <= h:
        return "hubspot"
    return None


def aws_time(s):
    """'12/01/2026 09:00 AM' (Las Vegas local) -> '2026-12-01T17:00:00Z'; None when blank or unreadable."""
    for fmt in ("%m/%d/%Y %I:%M %p", "%m/%d/%Y %H:%M", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M"):
        try:
            return (datetime.strptime(s.strip(), fmt) + PST).strftime("%Y-%m-%dT%H:%M:%SZ")
        except ValueError:
            pass
    return None


def hub_time(s):
    """HubSpot export times are in the portal's time zone; read as UTC (caveat on the row)."""
    for fmt in ("%Y-%m-%d %H:%M", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d"):
        try:
            return datetime.strptime(s.strip(), fmt).strftime("%Y-%m-%dT%H:%M:%SZ")
        except ValueError:
            pass
    return None


def get(row, label):
    for k, v in row.items():
        if norm(k) == norm(label):
            return (v or "").strip()
    return ""


def aws_rows(row, extra_cols):
    email = get(row, "Email").lower()
    lid, kind = get(row, "Lead ID"), get(row, "Type of Scan") or "Booth"
    at = aws_time(get(row, "Scan Date and Time"))
    base = {"system": "reinvent", "person_key": email, "occurred_at": at, "caveats": [TZ_CAVEAT]}
    name = f"{get(row, 'First Name')} {get(row, 'Last Name')}".strip() or None
    out = [{**base, "event_name": "badge_scan", "source_ref": f"reinvent:lead:{lid}", "unit": "scan",
            "fields": {"person_name": name, "title": get(row, "Job Title") or None, "company": get(row, "Company") or None,
                       "employees": None, "rating": "Hot" if get(row, "Hot Lead").lower() in ("yes", "true", "1", "hot") else None,
                       "campaign": CAMPAIGN.get(kind, "reinvent-2026")}}]
    said = [get(row, "Notes")] + [f"{c}: {get(row, c)}" for c in extra_cols if get(row, c)]
    if get(row, "Session Title"):
        said.append(f"Session: {get(row, 'Session Title')}")
    said = [s for s in said if s]
    if said:
        out.append({**base, "event_name": "booth_note", "source_ref": f"reinvent:lead:{lid}:note", "unit": "note",
                    "fields": {"text": "; ".join(said)}})
    return out


def hubspot_rows(row):
    email, rid = get(row, "Email").lower(), get(row, "Record ID")
    owner = get(row, "Contact owner") or None
    who = f"{get(row, 'First Name')} {get(row, 'Last Name')}".strip() or email
    base = {"system": "hubspot-export", "person_key": email}
    out = [{**base, "event_name": "crm", "source_ref": f"hubspot-export:contact:{rid}", "unit": "contact",
            "occurred_at": hub_time(get(row, "Create Date")),
            "fields": {"action": "contact_created", "text": f"{who}, {get(row, 'Company Name') or 'no company'}", "stage": None,
                       "by": owner, "campaign": get(row, "Original Traffic Source Drill-Down 2") or None,
                       "owner_team": owner}}]  # the export has no team column: the owner is the split Plumb shows
    last, replied = hub_time(get(row, "Last Contacted")), hub_time(get(row, "Recent Sales Email Replied Date"))
    if last:
        out.append({**base, "event_name": "email", "source_ref": f"hubspot-export:contact:{rid}:last-contacted", "unit": "message",
                    "occurred_at": last, "caveats": [LAST_CONTACTED],
                    "fields": {"action": "sent", "subject": None, "text": "Last contacted (HubSpot export)", "by": owner}})
    if replied:
        out.append({**base, "event_name": "email", "source_ref": f"hubspot-export:contact:{rid}:replied", "unit": "message",
                    "occurred_at": replied, "fields": {"action": "replied", "subject": None, "text": "Sales email replied (HubSpot export)", "by": None}})
    created = out[0]["occurred_at"]  # undated stage rows would be stamped at import time and read as "touched today"
    stage = norm(get(row, "Lifecycle Stage"))
    if stage:
        out.append({**base, "event_name": "crm", "source_ref": f"hubspot-export:contact:{rid}:lifecyclestage:{stage}", "unit": "state",
                    "occurred_at": created, "caveats": [STAGE_NO_TIME],
                    "fields": {"action": "stage_changed", "text": f"lifecycle stage -> {get(row, 'Lifecycle Stage')}", "stage": stage,
                               "by": owner, "campaign": None}})
    status = norm(get(row, "Lead Status"))
    if status == "unqualified":
        out.append({**base, "event_name": "crm", "source_ref": f"hubspot-export:contact:{rid}:leadstatus:unqualified", "unit": "state",
                    "occurred_at": created, "caveats": [STAGE_NO_TIME],
                    "fields": {"action": "stage_changed", "text": "lead status -> Unqualified", "stage": "unqualified", "by": owner, "campaign": None}})
    return out


AWS_KNOWN = {norm(x) for x in ["Lead ID", "Type of Scan", "Session Title", "Scan Date and Time", "Device Name", "First Name",
             "Last Name", "Email", "City", "State", "Postal Code", "Country", "Phone", "Job Title", "Company", "Company Size",
             "Company Type", "Level of AWS Usage", "Industry", "Job Role", "Purpose", "Hot Lead", "Notes"]}


def convert(text):
    """CSV text -> (kind, drafts, summary)."""
    rd = csv.DictReader(text.splitlines())
    kind = kind_of(rd.fieldnames or [])
    if not kind:
        raise SystemExit(f"unknown export: headers {rd.fieldnames[:8] if rd.fieldnames else []}...; expected an AWS lead report "
                         "(Lead ID, Scan Date and Time, Email) or a HubSpot contacts export (Record ID, Email, Lifecycle Stage)")
    extra = [c for c in rd.fieldnames if norm(c) not in AWS_KNOWN] if kind == "aws" else []  # her qualifier questions
    drafts, n, skipped = [], 0, {"no_email": 0, "no_time": 0}
    for row in rd:
        n += 1
        if not EMAIL.match(get(row, "Email")):
            skipped["no_email"] += 1
            continue
        rows = aws_rows(row, extra) if kind == "aws" else hubspot_rows(row)
        skipped["no_time"] += rows[0]["occurred_at"] is None
        drafts += rows
    return kind, drafts, {"kind": kind, "rows": n, "drafts": len(drafts), "skipped": skipped, "qualifier_columns": extra}


def main(out, files):
    summaries, lines = [], []
    for f in files:
        with open(f, encoding="utf-8-sig", newline="") as fh:
            _, drafts, s = convert(fh.read())
        summaries.append({"file": f, **s})
        lines += [json.dumps(d, sort_keys=True) for d in drafts]
    # oldest first (INGEST_SCHEMA "how"); rows with no time last
    lines.sort(key=lambda x: json.loads(x).get("occurred_at") or "9999")
    with open(out, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")
    print(json.dumps(summaries))


def selftest():
    aws = ("Lead ID,Type of Scan,Session Title,Scan Date and Time,Device Name,First Name,Last Name,Email,Hot Lead,Notes,Team size?\n"
           "RF-1,Booth,,12/01/2026 09:00 AM,Booth Scanner 1,Ana,Abara,Ana@X.example,Yes,wants a trial,11-50\n"
           "RF-2,Session,DEV342,12/02/2026 01:30 PM,Session Scanner,Ben,Brandt,ben@y.example,No,,\n"
           "RF-3,Booth,,12/02/2026 01:30 PM,Booth Scanner 2,No,Email,,No,,\n")
    kind, d, s = convert(aws)
    assert kind == "aws" and s["skipped"]["no_email"] == 1 and s["qualifier_columns"] == ["Team size?"], s
    scan = d[0]
    assert scan["person_key"] == "ana@x.example" and scan["occurred_at"] == "2026-12-01T17:00:00Z", scan
    assert scan["fields"]["rating"] == "Hot" and scan["fields"]["campaign"] == "reinvent-2026-booth", scan
    assert d[1]["event_name"] == "booth_note" and d[1]["fields"]["text"] == "wants a trial; Team size?: 11-50", d[1]
    assert d[2]["fields"]["rating"] is None and d[2]["occurred_at"] == "2026-12-02T21:30:00Z" and d[3]["fields"]["text"] == "Session: DEV342"
    hub = ("Record ID,First Name,Last Name,Email,Lifecycle Stage,Lead Status,Contact owner,Create Date,Last Contacted,"
           "Recent Sales Email Replied Date\n"
           "7,Ana,Abara,ana@x.example,Sales Qualified Lead,Connected,Dana,2026-12-05 09:00,2026-12-05 16:00,2026-12-06 08:00\n"
           "8,Ben,Brandt,ben@y.example,Lead,Unqualified,,2026-12-05 09:00,,\n")
    kind, d, s = convert(hub)
    assert d[3]["occurred_at"] == d[0]["occurred_at"] == "2026-12-05T09:00:00Z", d[3]
    assert d[0]["fields"]["owner_team"] == "Dana" and d[4]["fields"]["owner_team"] is None, d[0]
    acts = [(x["event_name"], x["fields"]["action"], x["fields"].get("stage")) for x in d]
    assert kind == "hubspot" and acts == [("crm", "contact_created", None), ("email", "sent", None), ("email", "replied", None),
        ("crm", "stage_changed", "salesqualifiedlead"), ("crm", "contact_created", None), ("crm", "stage_changed", "lead"),
        ("crm", "stage_changed", "unqualified")], acts
    try:
        convert("name,email,created_at,approval_status,checked_in_at\n")
        raise AssertionError("a Luma file must stop with the headers it looked for")
    except SystemExit as e:
        assert "unknown export" in str(e)
    print("selftest ok")


if __name__ == "__main__":
    if sys.argv[1:] == ["--selftest"]:
        selftest()
    else:
        main(sys.argv[1], sys.argv[2:])

"""Socio lead-retrieval CSV exports (columns per research/backend-references.md section 2), one file per export with
its export time in manifest.json. A row is one person (rescans collapsed into First/Last Scan Time)."""
import csv
import json

from . import event

SYSTEMS = ("socio",)
CAMPAIGNS = {"AWS re:Invent 2026": "reinvent-2026", "KubeCon NA 2026": "kubecon-2026"}  # Lead Source -> project
CAVEAT = "First Scan Time read as UTC; Socio does not document its time zone"


def rows(raw):
    out = []
    for name, exported in sorted(json.loads((raw / "socio" / "manifest.json").read_text(encoding="utf-8")).items()):
        with open(raw / "socio" / name, encoding="utf-8", newline="") as fh:
            for r in csv.DictReader(fh):
                person = r["Attendee Email 1"].strip().lower() or None
                common = dict(system="socio", raw_row=r, occurred=r["First Scan Time"] or None, observed=exported,
                              person=person, origin="snapshot", caveats=[CAVEAT])
                out.append(event("badge_scan", {
                    "person_name": f"{r['First Name']} {r['Last Name']}".strip() or None, "title": r["Title"] or None,
                    "company": r["Company"] or None, "employees": None, "rating": r["Rating"] or None,
                    "campaign": CAMPAIGNS.get(r["Lead Source"])}, source_ref=f"socio:{r['ID']}", unit="scan", **common))
                if r["Notes"]:
                    out.append(event("booth_note", {"text": r["Notes"]}, source_ref=f"socio:{r['ID']}:note", unit="note", **common))
    return out


def keys(ev):
    return [ev["source"]["source_ref"]]


def parents(ev):
    return [ev["source"]["source_ref"].removesuffix(":note")] if ev["event_name"] == "booth_note" else []

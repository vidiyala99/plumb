"""A fictional AWS re:Invent lead report and the same people as a HubSpot contacts export (briefs/aws-list-readiness.md).

Run from companies/lintwise: python -I scripts/aws_list/make_sample.py [out dir, default .runs/aws-list]
Writes reinvent-sample.csv (AWS headers, Lead Retrieval FAQ) and reinvent-hubspot-sample.csv (HubSpot labels).
Every person and company is invented; every address is on a .example domain. Seeded, so the same bytes every run.

The planted leak (what a run should find): the Hot leads scanned on one device (Booth Scanner 3) were mostly never
contacted, and session scans were contacted less than booth scans.
"""
import csv
import random
import sys
from datetime import datetime, timedelta
from pathlib import Path

AWS = ["Lead ID", "Type of Scan", "Session Title", "Scan Date and Time", "Device Name", "First Name", "Last Name", "Email",
       "City", "State", "Postal Code", "Country", "Phone", "Job Title", "Company", "Company Size", "Company Type",
       "Level of AWS Usage", "Industry", "Job Role", "Purpose", "Hot Lead", "Notes",
       "How many engineers ship code at your company?", "Do you use AI code review today?"]
HUB = ["Record ID", "First Name", "Last Name", "Email", "Company Name", "Lifecycle Stage", "Lead Status", "Contact owner",
       "Create Date", "Last Contacted", "Recent Sales Email Replied Date", "Original Traffic Source",
       "Original Traffic Source Drill-Down 2"]

FIRST = "Ana Ben Chloe Dev Elif Femi Gita Hugo Ines Jai Kofi Lena Mo Nadia Omar Priya Quinn Rafa Sana Tomas Uma Vik Wen Xavi Yara Zeke".split()
LAST = "Abara Brandt Costa Dahl Eze Fournier Gupta Haddad Iqbal Jansen Kowal Lindqvist Moreau Nakamura Okafor Petrov Quist Rossi Sato Tanaka Ueda Varga Weiss Xu Yilmaz Zeller".split()
ROOTS = "acorn birch cinder delta ember fjord granite harbor indigo juniper kestrel lumen meridian nimbus orchard pylon quarry ridge summit tundra umber vector willow xenon yarrow zephyr".split()
TAILS = "labs cloud data works systems ai io stack ops grid".split()
TITLES = [("VP Engineering", "Engineering leadership"), ("Director of Engineering", "Engineering leadership"),
          ("Engineering Manager", "Engineering management"), ("Staff Engineer", "Developer"), ("Senior Software Engineer", "Developer"),
          ("Platform Engineer", "DevOps"), ("CTO", "C-level executive"), ("Head of Developer Productivity", "Engineering leadership"),
          ("Solutions Architect", "Architect"), ("Product Manager", "Product")]
SIZES = ["1-50", "51-200", "201-1,000", "1,001-5,000", "5,001-10,000", "10,000+"]
TYPES = ["Enterprise", "Startup", "Independent Software Vendor", "Consulting / System Integrator"]
USAGE = ["Evaluating", "Getting started", "Intermediate", "Advanced"]
INDUSTRIES = ["Software & Internet", "Financial Services", "Healthcare", "Retail", "Media & Entertainment", "Manufacturing"]
PURPOSE = ["Learn about the product", "Evaluate for purchase", "Partner opportunity", "Just browsing"]
CITIES = [("Seattle", "WA", "98101", "USA"), ("San Francisco", "CA", "94105", "USA"), ("Austin", "TX", "78701", "USA"),
          ("New York", "NY", "10001", "USA"), ("Toronto", "ON", "M5H 2N2", "Canada"), ("London", "", "EC2A 4NE", "United Kingdom")]
SESSION = "DEV342: Cutting review time with AI code review (sponsored)"
NOTES = ["Reviews take 2 days, PRs pile up on Fridays", "Wants a trial for 40 engineers", "Uses another AI reviewer, unhappy with noise",
         "Asked about self-hosting", "Security team must approve; send the SOC 2 report", "Budget in Q1", "Came back with their manager",
         "Interested in the engineering metrics dashboard", "", "", "", ""]
DEVICES = ["Booth Scanner 1", "Booth Scanner 2", "Booth Scanner 3"]
OWNERS = {"Booth Scanner 1": "Dana Whitfield", "Booth Scanner 2": "Sam Ortega", "Booth Scanner 3": "Jordan Pike"}  # invented reps
DAYS = [datetime(2026, 12, d) for d in (1, 2, 3, 4)]  # Expo days, Las Vegas local time


def people(rng, n_companies=110):
    comps, pairs = [], rng.sample([(r, t) for r in ROOTS for t in TAILS], n_companies)  # unique invented names
    for root, tail in pairs:
        comps.append({"name": f"{root.capitalize()} {tail.capitalize()}", "domain": f"{root}{tail}.example",
                      "size": rng.choice(SIZES), "type": rng.choice(TYPES), "industry": rng.choice(INDUSTRIES)})
    out, seen = [], set()
    for c in comps:
        for _ in range(rng.choices([1, 2, 3, 4], [55, 25, 12, 8])[0]):  # some companies send a buying group
            while True:
                f, l = rng.choice(FIRST), rng.choice(LAST)
                email = f"{f.lower()}.{l.lower()}@{c['domain']}"
                if email not in seen:
                    seen.add(email)
                    break
            t, role = rng.choice(TITLES)
            out.append({"first": f, "last": l, "email": email, "title": t, "role": role, "co": c, "city": rng.choice(CITIES)})
    return out


def main(out_dir):
    rng = random.Random(20261208)
    ps = people(rng)
    scans, lead_id = [], 900100
    for p in ps:
        session = rng.random() < 0.22
        kinds = ["Session"] if session else ["Booth"]
        if not session and rng.random() < 0.1:
            kinds.append("Session")  # scanned at the booth and at the talk: two report rows
        for k in kinds:
            lead_id += 7
            day = rng.choice(DAYS)
            at = day.replace(hour=rng.randint(9, 17), minute=rng.choice(range(0, 60, 3)))
            dev = "Session Scanner" if k == "Session" else rng.choices(DEVICES, [40, 35, 25])[0]
            hot = k == "Booth" and rng.random() < 0.28
            scans.append({"p": p, "kind": k, "at": at, "dev": dev, "hot": hot, "id": f"RF-{lead_id}"})
    out_dir.mkdir(parents=True, exist_ok=True)
    with open(out_dir / "reinvent-sample.csv", "w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        w.writerow(AWS)
        for s in sorted(scans, key=lambda s: s["at"]):
            p, c, (city, st, zipc, ctry) = s["p"], s["p"]["co"], s["p"]["city"]
            w.writerow([s["id"], s["kind"], SESSION if s["kind"] == "Session" else "", s["at"].strftime("%m/%d/%Y %I:%M %p"), s["dev"],
                        p["first"], p["last"], p["email"], city, st, zipc, ctry, f"+1 555 01{rng.randint(10, 99)}", p["title"], c["name"],
                        c["size"], c["type"], rng.choice(USAGE), c["industry"], p["role"], rng.choice(PURPOSE), "Yes" if s["hot"] else "No",
                        rng.choice(NOTES) if s["kind"] == "Booth" else "",
                        rng.choice(["1-10", "11-50", "51-200", "200+"]) if s["kind"] == "Booth" else "",
                        rng.choice(["Yes", "No", "Trialing one"]) if s["kind"] == "Booth" else ""])
    # her HubSpot after the import: one contact per person; follow-up by the rep who owns the device, from Dec 5
    first_scan = {}
    for s in sorted(scans, key=lambda s: s["at"]):
        first_scan.setdefault(s["p"]["email"], s)
    hot = {s["p"]["email"] for s in scans if s["hot"]}
    rid = 70100
    with open(out_dir / "reinvent-hubspot-sample.csv", "w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        w.writerow(HUB)
        for email, s in first_scan.items():
            p, rid = s["p"], rid + 3
            owner = OWNERS.get(s["dev"], "")
            if s["kind"] == "Session":
                contacted = rng.random() < 0.35
            elif s["dev"] == "Booth Scanner 3":
                contacted = rng.random() < 0.25  # the leak: Jordan Pike's scans sat in the import
            else:
                contacted = rng.random() < (0.9 if email in hot else 0.7)
            last = DAYS[-1] + timedelta(days=rng.choice([1, 1, 2, 3]), hours=rng.randint(15, 23)) if contacted else None
            replied = last + timedelta(hours=rng.randint(3, 40)) if contacted and rng.random() < (0.35 if email in hot else 0.15) else None
            if replied and replied > datetime(2026, 12, 8, 8):
                replied = None
            stage = "Sales Qualified Lead" if replied and rng.random() < 0.6 else ("Marketing Qualified Lead" if email in hot else "Lead")
            status = "Connected" if replied else ("Attempted to contact" if contacted else "New")
            f = lambda d: d.strftime("%Y-%m-%d %H:%M") if d else ""  # noqa: E731
            w.writerow([rid, p["first"], p["last"], email, p["co"]["name"], stage, status, owner,
                        f(DAYS[-1] + timedelta(days=1, hours=9)), f(last), f(replied), "Offline Sources", "AWS re:Invent 2026"])
    print(f"{len(scans)} scans, {len(first_scan)} people, {len({p['co']['domain'] for p in ps})} companies -> {out_dir}")


if __name__ == "__main__":
    main(Path(sys.argv[1]) if len(sys.argv) > 1 else Path(".runs/aws-list"))

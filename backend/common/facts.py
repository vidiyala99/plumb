"""Convert the prototype's sample data (prototype.json) into shape-neutral facts.

Both shapes emit their rows from these facts, so the two fixtures hold the same information.
A fact refers to another by `ref` (a local name); each shape turns refs into its own ids.

Where the prototype states only a count, the converter makes that many rows and marks the raw row
{"synthetic": true, ...}. It never invents a value the prototype shows on screen; every such choice is in
ASSUMPTIONS below, and the replay report repeats it next to any number it touches.
"""
import re
from datetime import timedelta

from .canon import NOW, REINVENT_T0, iso, sha, rule_id
from .prototype import load

ASSUMPTIONS = [
    "Badge scans and booth notes arrive as one CSV snapshot exported Thu 2026-12-04 18:00 UTC; rule verdicts run on "
    "that import at 18:05 (the prototype draws rule steps at scan time).",
    "Gmail, product, website and calendar events are observed 5 minutes after they happen (live connectors).",
    "The odds on a Queue verdict are odds of an email reply within 30 days. The prototype never says odds of what; "
    "its calibration rows count replies.",
    "'Keep warm is right if they engage within 30 days' (owner call 2) reads 'engage' as any inbound reply, meeting, "
    "page view or product use.",
    "Past events: Platform Summit 30 weeks, DevTools Day 18 weeks, KubeCon 9 weeks before 2026-12-07; verdicts made 3 "
    "days after the scan; per-event verdict mix chosen so the 84/87/89% per-event figures and the misses fit.",
    "Past replies with no stated timing land 5 days after the verdict, past meetings 7 days after.",
    "Past calibration: each lead's odds put in the bin (5/15/30/60%) that reproduces the prototype's bin counts.",
    "The 68 rule-handled people not shown, the 'and N teammates' scans, and the 89 trials in the live split are "
    "synthetic rows with no scan time (occurred_at null).",
    "A change is measured 14 days after it ships (prototype: 'checked 2 weeks after it ships').",
]

OWNER = "owner call 2, funnel-debugger-spec.md 2026-12-07"  # provenance of pre-registered rules; frozen
RULES = {
    "push": {"kind": "event_window", "matches": ["meeting:booked"], "within_days": 14, "right_if": "happened",
             "source_of_truth": "calendar", "set_by": OWNER},
    "keep": {"kind": "event_window", "matches": ["email:replied", "meeting:booked", "page_view", "product"],
             "within_days": 30, "right_if": "happened", "source_of_truth": "gmail, calendar, website, product",
             "set_by": OWNER + "; 'engage' read as any inbound reply, meeting, page view or product use"},
    "drop": {"kind": "event_window", "matches": ["email:replied"], "within_days": 30, "right_if": "not_happened",
             "source_of_truth": "gmail", "set_by": OWNER},
}
STALL_RULE = {"kind": "review", "text": "the stall it named was the step that moved leads once fixed",
              "set_by": "prototype copy (Traces view); no owner rule yet"}
LEAK_RULE = {"kind": "review", "text": "the group held up when its members were reviewed",
             "set_by": "prototype copy (Leaks view); no owner rule yet"}
CHANGE_RULE_DAYS = 14
TARGET = {"matches": ["email:replied"], "within_days": 30}
CSV_AT = REINVENT_T0 + timedelta(days=3, hours=18)  # Thu 2026-12-04 18:00
RULE_AT = CSV_AT + timedelta(minutes=5)
DECIDED_NOW = NOW - timedelta(minutes=5)
LIVE_LAG = timedelta(minutes=5)
SCORER = {"kind": "model", "name": "queue-calibrated", "version": "0.1.0"}
AGENT = {"name": "drafter", "version": "0.1.0"}
SRC = {"Badge scan": ("badge_scan", "scan"), "Booth note": ("booth_note", "note"), "Demo": ("demo", "note"),
       "Gmail": ("email", "message"), "Website": ("page_view", "view"), "Product": ("product", "state"),
       "Support chat": ("support_chat", "chat")}
SYSTEM = {"badge_scan": "badge-scanner", "booth_note": "badge-scanner", "demo": "badge-scanner", "email": "gmail",
          "page_view": "website", "product": "product", "support_chat": "support", "meeting": "calendar"}
EXACT = re.compile(r"^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d\d:\d\d$")
PAST = {"ps": 30, "dd": 18, "kc": 9}  # weeks before NOW


def slug(name):
    return re.sub(r"[^a-z0-9]+", "", name.lower())


def curve_days(text):
    m = re.search(r"about (\d+) days", text or "")
    return int(m.group(1)) if m else None


def email_action(title):
    t = title.lower()
    for word, action in (("replied", "replied"), ("forwarded", "forwarded"), ("opened", "opened"), ("sent", "sent")):
        if word in t:
            return action
    return "received"


class Facts:
    def __init__(self):
        self.events, self.decisions, self.actions, self.outcomes = [], [], [], []
        self._refs = set()

    def _ref(self, ref):
        assert ref not in self._refs, f"duplicate ref {ref}"
        self._refs.add(ref)
        return ref

    def event(self, ref, name, fields, raw, unit, *, account, person, source_ref, occurred, observed,
              precision, origin="history", caveats=(), account_src=None):
        system = SYSTEM[name] + (":reinvent-2026" if name in ("badge_scan", "booth_note", "demo") and
                                 ref.startswith("ri:") else "")
        self.events.append({
            "ref": self._ref(ref), "event_name": name, "account_key": account, "person_key": person,
            "source": {"system": system, "source_ref": source_ref, "account_ref": account_src, "origin": origin,
                       "snapshot_as_of": iso(CSV_AT) if origin == "snapshot" else None},
            "occurred_at": iso(occurred) if occurred else None,
            "occurred_at_precision": precision if occurred else "none",
            "observed_at": iso(observed), "raw": {"row": raw, "row_hash": "sha256:" + sha(raw), "unit": unit},
            "caveats": list(caveats), "fields": fields})
        return ref

    def decision(self, ref, **body):
        self.decisions.append({"ref": self._ref(ref), **body})
        return ref

    def action(self, ref, decision, action, by, at, **detail):
        self.actions.append({"ref": self._ref(ref), "decision": decision, "action": action, "by": by,
                             "at": iso(at), "observed_at": iso(at + LIVE_LAG), **detail})

    def outcome(self, ref, decision, rule, resolved, result):
        self.outcomes.append({"ref": self._ref(ref), "decision": decision, "rule_id": rule_id(rule),
                              "resolved_at": iso(resolved), "observed_at": iso(resolved), "result": result})


def fields_for(name, step):
    raw, title = step["raw"], step["title"]
    if name == "badge_scan":
        parts = raw.split(", ")
        emp = re.match(r"^([\d,]+) employees$", parts[-1]) if len(parts) > 3 else None
        return {"person_name": parts[0], "title": parts[1] if len(parts) > 1 else None,
                "company": parts[2] if len(parts) > 2 else None,
                "employees": int(emp.group(1).replace(",", "")) if emp else None}
    if name == "email":
        subj = re.search(r"Subject: ([^.]+)\.", raw)
        return {"action": email_action(title), "subject": subj.group(1) if subj else None, "text": raw}
    if name == "page_view":
        path = re.search(r"(/[\w/]*)", raw)
        return {"path": path.group(1) if path else None, "text": raw}
    if name == "product":
        return {"action": title, "text": raw}
    return {"text": raw}


def build():
    p = load()
    f = Facts()
    f.assumptions = ASSUMPTIONS
    _reinvent_accounts(f, p)
    _rule_handled(f, p)
    _past_verdicts(f, p)
    _selfserve(f, p)
    _leaks(f, p)
    _experiments(f, p)
    _changes(f, p)
    _snapshots(f)
    return f


# ---------------------------------------------------------------- re:Invent queue (29 accounts)
def _steps(f, prefix, acct, steps, t0, account, people_keys, *, snapshot_sources=True, account_src=None):
    """One event per trace step (rule/verdict steps are decisions, not events). Returns {step index: ref}."""
    refs = {}
    for i, s in enumerate(steps):
        if s["src"] not in SRC:
            continue
        name, unit = SRC[s["src"]]
        occurred = t0 + timedelta(hours=s["at"])
        snap = snapshot_sources and name in ("badge_scan", "booth_note", "demo")
        refs[i] = f.event(
            f"{prefix}:{acct}:{i}", name, fields_for(name, s), s["raw"], unit, account=account,
            person=people_keys.get(s["who"]), source_ref=f"{prefix}:{acct}:step{i}", occurred=occurred,
            observed=CSV_AT if snap else occurred + LIVE_LAG,
            precision="exact" if EXACT.match(s["when"]) else "approx", origin="snapshot" if snap else "history",
            account_src=account_src or f"{prefix}:{acct}")
    return refs


def _person_keys(a):
    """Lead's email from the draft; teammates have none in the sample (late resolution, by source_ref)."""
    lead_first = a["people"][0].split(" ")[0]
    to = a["draft"]["to"]
    return {lead_first: to if "@" in to else None}


def _queue_decision(f, ref, a, funnel, evidence, anchor, people, decided, account_ref):
    verdict = a["verdict"]
    days = a["days"]
    f.decision(
        ref, layer="queue", funnels=[funnel], decided_at=iso(decided), decided_by=SCORER, agent=AGENT,
        subject={"account_ref": account_ref, "account_name": a["company"], "people": people},
        verdict=verdict, route=None,
        prediction={"target": TARGET, "p_now": a["now"] / 100, "p_if_acted": a["act"] / 100},
        deal_usd=a["deal"] * 1000,
        cooling={"signal": a.get("signal") or a["curve"], "curve_days": curve_days(a["curve"]), "anchor_event": anchor},
        cold_by=(decided.date() + timedelta(days=days)).isoformat(),
        proposed_action={"kind": a["draft"]["kind"], "to": a["draft"]["to"], "subject": a["draft"]["subject"],
                         "body": a["draft"]["body"]},
        evidence=evidence, resolution={"rule": RULES[verdict]})


ANCHOR = {"pricing visit": ("page_view",), "comparison page": ("page_view",), "booth demo": ("demo", "booth_note"),
          "booth chat": ("booth_note", "badge_scan"), "scan only": ("badge_scan",), "idle trial": ("product",)}


def _anchor(f, refs, signal):
    """The latest event of the kind the cooling curve starts from."""
    by_ref = {e["ref"]: e for e in f.events}
    for kind in ANCHOR.get(signal, ()):
        hits = [r for r in refs.values() if by_ref[r]["event_name"] == kind]
        if signal == "idle trial":
            hits = [r for r in hits if "trial" in by_ref[r]["fields"]["action"].lower()]
        if hits:
            return max(hits, key=lambda r: by_ref[r]["occurred_at"])
    return None


def _reinvent_accounts(f, p):
    for a in p["ACCOUNTS"]:
        acct = a["id"]
        domain = a["draft"]["to"].split("@")[1]
        keys = _person_keys(a)
        refs = _steps(f, "ri", acct, a["steps"], REINVENT_T0, domain, keys)
        people = [keys.get(n.split(" ")[0]) or f"ref:ri:{acct}:{n.split(',')[0]}" for n in a["people"]]
        for n in range(a.get("more") or 0):  # "and N teammates who scanned": a count only
            r = f.event(f"ri:{acct}:tm{n}", "badge_scan",
                        {"person_name": None, "title": None, "company": a["company"], "employees": None},
                        {"synthetic": True, "why": "prototype shows 'and N teammates who scanned' as a count"},
                        "scan", account=domain, person=None, source_ref=f"ri:{acct}:teammate{n}", occurred=None,
                        observed=CSV_AT, precision="none", origin="snapshot",
                        caveats=["scan time not in the sample"], account_src=f"ri:{acct}")
            people.append(f"ref:ri:{acct}:teammate{n}")
        evidence = [refs[i] for i, s in enumerate(a["steps"]) if s.get("cited") and i in refs]
        _queue_decision(f, f"dq:ri:{acct}", a, "reinvent", evidence, _anchor(f, refs, a["signal"]), people,
                        DECIDED_NOW, domain)
        stall = next((i for i, s in enumerate(a["steps"]) if s.get("stall")), None)
        if stall is not None:
            f.decision(f"ds:ri:{acct}", layer="stall", funnels=["reinvent"], decided_at=iso(DECIDED_NOW),
                       decided_by=SCORER, subject={"account_ref": domain, "account_name": a["company"],
                                                   "people": people},
                       stall_event=refs[stall], reason=a["stallWhy"], evidence=[refs[stall]],
                       resolution={"rule": STALL_RULE})


# ---------------------------------------------------------------- 71 people handled by rules
def _rule_handled(f, p):
    named = {t["id"]: t for t in p["D"]["reinvent"]["extraTraces"]}
    plan = [("students", "drop", None, "x-pike", 29), ("competitors", "drop", None, "x-codeward", 0),
            ("under 10 people", "drop", "selfserve", "x-pixelfold", 11), ("light-touch nurture", "keep", None, None, 28)]
    for rule_name, verdict, route, named_id, synth in plan:
        rows = []
        if named_id:
            t = named[named_id]
            dom = slug(t["company"]) + ".example"
            refs = _steps(f, "ri", named_id, t["steps"], REINVENT_T0, dom, {})
            rows.append((named_id, t["company"], dom, list(refs.values()), f"ref:ri:{named_id}:{t['people'][0].split(',')[0]}"))
        for n in range(synth):
            sid = f"rule-{slug(rule_name)}-{n:02d}"
            dom = f"{sid}.example"
            r = f.event(f"ri:{sid}:scan", "badge_scan",
                        {"person_name": None, "title": None, "company": None, "employees": None},
                        {"synthetic": True, "why": "prototype shows only the count handled by this rule"}, "scan",
                        account=dom, person=None, source_ref=f"ri:{sid}", occurred=None, observed=CSV_AT,
                        precision="none", origin="snapshot", caveats=["scan time not in the sample"],
                        account_src=f"ri:{sid}")
            rows.append((sid, None, dom, [r], f"ref:ri:{sid}"))
        for rid, company, dom, ev, person in rows:
            d = f.decision(f"dq:ri:{rid}", layer="queue", funnels=["reinvent"], decided_at=iso(RULE_AT),
                           decided_by={"kind": "rule", "name": rule_name, "version": "her rules 2026-11"}, agent=None,
                           subject={"account_ref": dom, "account_name": company, "people": [person]},
                           verdict=verdict, route=route, prediction=None, deal_usd=None, cooling=None, cold_by=None,
                           proposed_action=None, evidence=ev, resolution={"rule": RULES[verdict]})
            f.action(f"ac:{d}", d, "auto_handled", "rule:" + rule_name, RULE_AT + timedelta(minutes=1))


# ---------------------------------------------------------------- 125 past verdicts with what happened
# Per event: (push misses named, push hits, keep came back named, keep quiet, drop named, drop quiet).
MIX = {"ps": (6, 14, 12), "dd": (6, 11, 10), "kc": (10, 23, 17)}
LATER = {"Larkspur Health": 10, "Nettle Robotics": 5, "Marrow Finance": 10, "Juniper Apps": 10, "Oakline": 5,
         "Kestrel Cloud": 5, "Grayline Systems": 35}
BOOKED = {"Marrow Finance", "Oakline", "Kestrel Cloud"}


def _past_verdicts(f, p):
    rec = p["D"]["reinvent"]["record"]
    named = {k: [m for m in rec["misses"] if m[3] == k] for k in PAST}
    odds = {"push_miss": [.6] * 7 + [.3] * 2, "push_hit": [.6] * 14 + [.3] * 7 + [.15],
            "keep_back": {"Kestrel Cloud": .05}, "keep_quiet": [.3] * 17 + [.15] * 31, "drop_quiet": [.05] * 38 + [.15]}
    meetings_left = {k: 4 for k in PAST}
    for ev, weeks in PAST.items():
        scan_at = NOW - timedelta(weeks=weeks)
        scan_at = scan_at.replace(hour=12, minute=0)
        decided = scan_at + timedelta(days=3)
        push_hits, keep_quiet, drop_quiet = MIX[ev]
        leads = [(m[0], m[1], m[2], m[4], "miss") for m in named[ev]]
        leads += [(f"Past lead {ev}-push-{n:02d}", None, "push", None, "hit") for n in range(push_hits)]
        leads += [(f"Past lead {ev}-keep-{n:02d}", None, "keep", None, "quiet") for n in range(keep_quiet)]
        leads += [(f"Past lead {ev}-drop-{n:02d}", None, "drop", None, "quiet") for n in range(drop_quiet)]
        for company, person, verdict, note, kind in leads:
            sid = slug(company)
            dom = f"{sid}.example"
            raw = f"{person}, {company}" if person else {"synthetic": True, "why": "prototype gives counts only"}
            scan = f.event(f"past:{sid}:scan", "badge_scan",
                           {"person_name": person.split(",")[0] if person else None,
                            "title": person.split(", ")[1] if person else None, "company": company, "employees": None},
                           raw, "scan", account=dom, person=None, source_ref=f"past:{ev}:{sid}", occurred=scan_at,
                           observed=scan_at + timedelta(hours=6), precision="day", origin="snapshot",
                           account_src=f"past:{sid}")
            evidence = [scan]
            if note:
                evidence.append(f.event(f"past:{sid}:note", "booth_note", {"text": note}, note, "note", account=dom,
                                        person=None, source_ref=f"past:{ev}:{sid}:note", occurred=scan_at,
                                        observed=scan_at + timedelta(hours=6), precision="day", origin="snapshot",
                                        account_src=f"past:{sid}"))
            if kind == "miss":
                pr = odds["push_miss"].pop(0) if verdict == "push" else odds["keep_back"].get(company, .15 if verdict == "keep" else .05)
            elif verdict == "push":
                pr = odds["push_hit"].pop(0)
            else:
                pr = odds[f"{verdict}_quiet"].pop(0)
            replied_after = LATER.get(company) or (5 if verdict == "push" and kind == "hit" else None)
            if replied_after:
                at = (scan_at if company == "Grayline Systems" else decided) + timedelta(days=replied_after)
                f.event(f"past:{sid}:reply", "email", {"action": "replied", "subject": None, "text": "reply"},
                        {"synthetic": True, "why": "prototype gives the reply, not the email"}, "message",
                        account=dom, person=None, source_ref=f"past:{ev}:{sid}:reply", occurred=at,
                        observed=at + LIVE_LAG, precision="day", account_src=f"past:{sid}")
                booked = company in BOOKED or (verdict == "push" and meetings_left[ev] > 0)
                if booked:
                    if verdict == "push":
                        meetings_left[ev] -= 1
                    m_at = at if company in BOOKED else decided + timedelta(days=7)
                    f.event(f"past:{sid}:meeting", "meeting", {"action": "booked", "text": "meeting booked"},
                            {"synthetic": True, "why": "prototype gives a meeting count"}, "meeting", account=dom,
                            person=None, source_ref=f"past:{ev}:{sid}:meeting", occurred=m_at,
                            observed=m_at + LIVE_LAG, precision="day", account_src=f"past:{sid}")
            f.decision(f"dq:past:{sid}", layer="queue", funnels=["reinvent"], decided_at=iso(decided),
                       decided_by=SCORER, agent=AGENT,
                       subject={"account_ref": dom, "account_name": company, "people": [f"ref:past:{ev}:{sid}"]},
                       verdict=verdict, route=None, prediction={"target": TARGET, "p_now": pr, "p_if_acted": pr},
                       deal_usd=None, cooling=None, cold_by=None, proposed_action=None, evidence=evidence,
                       resolution={"rule": RULES[verdict]}, period=ev)
    assert not odds["push_miss"] and not odds["push_hit"] and not odds["keep_quiet"] and not odds["drop_quiet"]
    _resolve_past(f)


def _resolve_past(f):
    from .resolve import resolve_event_window
    for d in f.decisions:
        if not d["ref"].startswith("dq:past:"):
            continue
        rule = d["resolution"]["rule"]
        res = resolve_event_window(d, rule, f.events, as_of=None)
        f.outcome(f"oc:{d['ref']}", d["ref"], rule, res["resolved_at"],
                  {"kind": "event_window", "happened": res["happened"], "right": res["right"],
                   "evidence": res["evidence"]})


# ---------------------------------------------------------------- Self-serve trials (queue, stalls)
def _selfserve(f, p):
    d = p["D"]["selfserve"]
    for a in d["accounts"] + d["extraTraces"]:
        acct = a["id"]
        days_ago = int(re.match(r"(\d+) days ago", a["steps"][0]["when"]).group(1))
        t0 = NOW.replace(hour=0, minute=0) - timedelta(days=days_ago)  # trial clocks start at midnight
        to = a.get("draft", {}).get("to", "")
        domain = to.split("@")[1] if "@" in to else None
        account_ref = domain or f"ref:product:workspace:{acct}"
        keys = _person_keys(a) if "draft" in a else {}
        refs = _steps(f, "ss", acct, a["steps"], t0, domain, keys, snapshot_sources=False,
                      account_src=f"product:workspace:{acct}")
        people = [keys.get(n.split(" ")[0]) or f"ref:ss:{acct}:{n.split(',')[0]}" for n in a["people"]]
        evidence = [refs[i] for i, s in enumerate(a["steps"]) if s.get("cited") and i in refs]
        if "draft" in a:
            _queue_decision(f, f"dq:ss:{acct}", a, "selfserve", evidence, None, people, DECIDED_NOW, account_ref)
        stall = next((i for i, s in enumerate(a["steps"]) if s.get("stall")), None)
        if stall is not None:
            f.decision(f"ds:ss:{acct}", layer="stall", funnels=["selfserve"], decided_at=iso(DECIDED_NOW),
                       decided_by=SCORER, subject={"account_ref": account_ref, "account_name": a["company"],
                                                   "people": people},
                       stall_event=refs[stall], reason=a["stallWhy"], evidence=[refs[stall]],
                       resolution={"rule": STALL_RULE})


# ---------------------------------------------------------------- Leaks
LEAK_CAUSE_STEP = {"l-link": "Follow-up sent", "l-repo": "No repo", "l-late": "Follow-up sent",
                   "s-repo": "No repo", "s-invite": "No teammate"}


def _leaks(f, p):
    by_ref = {e["ref"]: e for e in f.events}
    accts = {d["ref"].split(":")[-1]: d for d in f.decisions if d["layer"] == "queue"}
    for funnel, prefix in (("reinvent", "ri"), ("selfserve", "ss")):
        for leak in p["D"][funnel]["leaks"]:
            members = []
            for m in leak["members"]:
                causes = [e for e in by_ref.values() if e["ref"].startswith(f"{prefix}:{m}:")
                          and e["event_name"] in ("email", "product")
                          and _title_has(p, funnel, m, e["ref"], LEAK_CAUSE_STEP[leak["id"]])]
                acct_ref = accts[m]["subject"]["account_ref"] if m in accts else \
                    next(d["subject"]["account_ref"] for d in f.decisions if d["ref"] == f"ds:{prefix}:{m}")
                members.append({"account_ref": acct_ref, "cause_event": causes[0]["ref"]})
            f.decision(f"dl:{prefix}:{leak['id']}", layer="leak", funnels=[funnel], decided_at=iso(DECIDED_NOW),
                       decided_by={"kind": "model", "name": "leak-grouper", "version": "0.1.0"},
                       name=leak["name"], cause=leak["cause"], members=members,
                       fix={"kind": leak["fix"]["kind"], "text": leak["fix"]["text"]},
                       evidence=[m["cause_event"] for m in members], resolution={"rule": LEAK_RULE})


def _title_has(p, funnel, acct, ref, text):
    d = p["D"][funnel]
    a = next(x for x in d["accounts"] + d["extraTraces"] if x["id"] == acct)
    return text in a["steps"][int(ref.split(":")[-1])]["title"]


# ---------------------------------------------------------------- Experiments
def _experiments(f, p):
    r = p["D"]["reinvent"]["running"]
    funnels = [k for k in ("reinvent", "selfserve") if p["D"][k]["running"] and p["D"][k]["running"]["id"] == r["id"]]
    split_rule = {"kind": "split_metric", "matches": ["product:repo_connected"], "within_days": 14,
                  "set_by": "prototype copy ('connected a repo'); window assumed"}
    exp = f.decision(f"de:{r['id']}", layer="experiment", funnels=funnels, decided_at=iso(NOW - timedelta(days=12)),
                     decided_by={"kind": "person", "name": "Talia", "version": "n/a"}, name=r["name"],
                     method="split", metric=r["metric"], arms=[a["name"] for a in r["arms"]], share=0.2,
                     predicted_effect_pts=r["predicted"], predicted={}, flips=[], stop_rule=r["call"],
                     evidence=[], resolution={"rule": split_rule})
    n = 0
    for arm in r["arms"]:
        for i in range(arm["n"]):
            subj = f"ref:trial:{n:03d}"
            at = NOW - timedelta(days=11) + timedelta(hours=n)
            f.action(f"ac:assign:{n:03d}", exp, "assigned", "splitter", at, arm=arm["name"], subject=subj)
            if i < arm["k"]:
                f.event(f"trial:{n:03d}:repo", "product", {"action": "repo_connected", "text": "repo connected"},
                        {"synthetic": True, "why": "prototype gives arm counts only"}, "state", account=None,
                        person=None, source_ref=subj, occurred=at + timedelta(days=1),
                        observed=at + timedelta(days=1) + LIVE_LAG, precision="day", account_src=subj[4:])
            n += 1
    rp = p["D"]["reinvent"]["replay"]
    nums = {m[0]: m for m in rp["metrics"]}
    past = {d["subject"]["account_name"]: d["ref"] for d in f.decisions if d["ref"].startswith("dq:past:")}
    f.decision(f"de:{rp['id']}", layer="experiment", funnels=["reinvent"], decided_at=iso(DECIDED_NOW),
               decided_by={"kind": "model", "name": "rule-replayer", "version": "0.1.0"}, name=rp["name"],
               method="replay", metric="meetings", arms=[], share=None,
               predicted_effect_pts=float(nums["Meeting rate"][2].rstrip("%")) - float(nums["Meeting rate"][1].rstrip("%")),
               predicted={"meetings": int(nums["Meetings"][2]), "replies": int(nums["Replies"][2]),
                          "meeting_rate_pct": float(nums["Meeting rate"][2].rstrip("%"))},
               flips=[{"account_name": c, "period": ev, "direction": w, "why": why, "past_decision": past.get(c)}
                      for c, ev, w, why in rp["flips"]],
               stop_rule=None, evidence=[], resolution={"rule": {
                   "kind": "split_metric", "matches": ["meeting:booked"], "within_days": 14,
                   "set_by": "prototype copy ('first read in 7 days'); measured on new scans after ship"}})


# ---------------------------------------------------------------- Changes (shipped, measured)
# Numbers the prototype shows as text, as (metric, direction, before, after).
CHANGE_METRIC = {
    "c-day3": ("keep warm reply rate %", "higher", 11, 9), "c-sec": ("reply rate %", "higher", 18, 21),
    "c-sean": ("meeting rate %", "higher", 8, 13), "c-budget": ("drops that replied later", "lower", 1, 0),
    "c-small": ("small-team calls that bought %", "higher", 0, 22.2),
    "s-c1": ("conversion %", "higher", 9, 13), "s-c2": ("active seats %", "higher", 31, 35),
    "s-c3": ("week 2 logins %", "higher", 40, 46), "s-c4": ("conversion %", "higher", 13, 11)}


def _weeks_ago(text):
    return NOW - timedelta(weeks=int(re.match(r"(\d+) weeks ago", text).group(1)))


def _changes(f, p):
    for funnel in ("reinvent", "selfserve"):
        for c in p["D"][funnel]["changes"]:
            metric, direction, before, after = CHANGE_METRIC[c["id"]]
            pred = re.match(r"^([+-]\d+(?:\.\d+)?) pts?$", c["pred"])
            rule = {"kind": "metric_vs_before", "metric": metric, "direction": direction,
                    "measure_after_days": CHANGE_RULE_DAYS, "set_by": "prototype copy (Changes view)"}
            shipped = _weeks_ago(c["when"])
            d = f.decision(f"dc:{c['id']}", layer="change", funnels=[funnel], decided_at=iso(shipped),
                           decided_by={"kind": "person", "name": c["who"], "version": "n/a"}, name=c["name"],
                           leak=c["leak"], why=c["why"], metric=metric, direction=direction, before=before,
                           predicted_effect_pts=float(pred.group(1)) if pred else None, predicted_text=c["pred"],
                           evidence=[], resolution={"rule": rule})
            f.action(f"ac:ship:{c['id']}", d, "shipped", c["who"], shipped)
            measured = shipped + timedelta(days=CHANGE_RULE_DAYS)
            kept = after >= before if direction == "higher" else after <= before
            f.outcome(f"oc:{c['id']}", d, rule, measured,
                      {"kind": "metric_vs_before", "before": before, "after": after, "kept": kept})
            if c.get("rolledAlready"):
                f.action(f"ac:roll:{c['id']}", d, "rolled_back", c["who"], measured + timedelta(hours=1))


def _snapshots(f):
    """Each decision records which events existed when it was made (dataset version pinning)."""
    observed = sorted((e["observed_at"], e["ref"]) for e in f.events)
    for d in f.decisions:
        seen = [r for t, r in observed if t <= d["decided_at"]]
        d["input_snapshot"] = {"id": "snap_" + sha([d["decided_at"], seen])[:16], "as_of": d["decided_at"],
                               "event_count": len(seen)}

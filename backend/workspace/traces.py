"""Traces from the log: one trace per (project, lead), spans = that lead's events, nested by the source records' own
ids (Gmail In-Reply-To, HubSpot deal->contact association, calendar id on a recording, an LLM call's parent call).
Events with no person (a source that could not tell who) land in one "unattributed" trace per project: visible, never
dropped. Playground runs are not funnel activity and are listed under the playground instead.
Pure function of event rows; nothing here is stored."""
import hashlib
import hmac
from datetime import timedelta

from common.canon import canonical, iso, parse
from common.resolve import event_key

from .connectors import hubspot, modules
from .outcomes import deal_outcome, deal_path, event_time, outcome_at, outcome_base, stages

INPUTS = {"llm": ("agent", "provider", "model", "prompt_id", "prompt_version", "inputs"), "email": ("action", "subject"),
          "crm": ("action",), "meeting": ("action",), "product": ("action",)}
# The sample workspace's trace key. A real workspace's key is its own secret (Worker secret TRACE_KEY_<WS>), so a trace
# id cannot be computed from an email address by anyone without it.
TRACE_KEY = b"sample-workspace-trace-key"


# Personal and free-mail domains name no company: their leads get an account trace only through a HubSpot company.
FREE_MAIL = ("gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com", "ymail.com",
             "icloud.com", "me.com", "mac.com", "aol.com", "proton.me", "protonmail.com", "pm.me", "gmx.com", "gmx.de",
             "mail.com", "zoho.com", "yandex.com", "yandex.ru", "qq.com", "163.com", "126.com", "hey.com", "fastmail.com")


def _hmac(parts, n=16):
    return hmac.new(TRACE_KEY, canonical(parts).encode("utf-8"), hashlib.sha256).hexdigest()[:n]


def trace_id(project, person):
    return "tr_" + _hmac([project, person])


def rollup_id(kind, key):
    """A deal or account trace's id: three parts, so it never equals a lead's [project, person]."""
    return "tr_" + _hmac(["rollup", kind, key])


def span_id(tid, event):
    """A deal or account trace's span for an event that also has a span (id = event id) on its lead trace."""
    return "sp_" + _hmac([tid, event])


def project_of(events):
    """The campaign on the lead's earliest event that carries one (badge Lead Source, HubSpot lead_campaign, UTM)."""
    tagged = [e for e in sorted(events, key=event_time) if e["fields"].get("campaign")]
    return tagged[0]["fields"]["campaign"] if tagged else "unattributed"


def duration_s(e):
    f = e["fields"]
    return f["latency_ms"] / 1000 if e["event_name"] == "llm" else f.get("duration_s", 0)


def status(e):
    f = e["fields"]
    return "error" if f.get("status") == "error" or f.get("action") == "no_show" else "ok"


def span(e, tid, parent):
    f, keep = e["fields"], INPUTS.get(e["event_name"], ())
    start = event_time(e)
    return {"id": e["id"], "trace_id": tid, "parent_id": parent,
            "name": f"llm:{f['agent']}" if e["event_name"] == "llm" else event_key(e)[-1],
            "run_type": "llm" if e["event_name"] == "llm" else e["event_name"], "source": e["source"]["system"],
            "source_record": {"system": e["source"]["system"], "ref": e["source"]["source_ref"]},
            "start": start, "end": iso(parse(start) + timedelta(seconds=duration_s(e))), "duration_s": duration_s(e),
            "time_from": "occurred_at" if e["occurred_at"] else "observed_at",
            "by": f.get("by"), "status": status(e),
            "inputs": {k: f[k] for k in keep}, "outputs": {k: v for k, v in f.items() if k not in keep and k != "by"},
            "tokens": f["tokens_in"] + f["tokens_out"] if e["event_name"] == "llm" else 0,
            "cost_usd": f["cost_usd"] if e["event_name"] == "llm" else 0}


def groups(events):
    """-> [(project, person or None, events by time)]: every non-playground event in exactly one group."""
    out = [(project_of(evs), person, evs) for person, evs in sorted(by_person(events).items())]
    loose = {}
    for e in events:
        if not e["person_key"] and e["source"]["system"] != "playground":
            loose.setdefault(e["fields"].get("campaign") or "unattributed", []).append(e)
    return out + [(p, None, sorted(evs, key=lambda e: (event_time(e), e["id"]))) for p, evs in sorted(loose.items())]


def contact_name(evs):
    """The HubSpot contact's first and last name, for a lead with no badge scan."""
    p = next((e["raw"]["row"]["properties"] for e in evs if e["source"]["system"] == "hubspot"
              and e["fields"].get("action") == "contact_created"), {})
    return " ".join(x for x in (p.get("firstname"), p.get("lastname")) if x) or None


def stage_rows(path, now):
    return [{"stage": k, "entered_at": at, "left_at": path[i + 1][1] if i + 1 < len(path) else None,
             "wait_s": max(0, int(((parse(path[i + 1][1]) if i + 1 < len(path) else now) - parse(at)).total_seconds()))}
            for i, (k, at) in enumerate(path)]


def one(project, person, evs, account_events, now, order, mod, tid=None, kind="lead"):
    """One trace and its spans. order: event id -> log position (aliases resolve in append order, within the trace).
    account_events: the events the outcome's reference window reads (the lead's account; a rollup's own events)."""
    tid = tid or trace_id(project, person)
    alias = {}
    for e in sorted(evs, key=lambda e: order[e["id"]]):
        for k in mod[e["source"]["system"]].keys(e):
            alias.setdefault(k, e["id"])
    kids = [span(e, tid, next((alias[k] for k in mod[e["source"]["system"]].parents(e) if k in alias), tid)) for e in evs]
    if kind != "lead":
        sid = {s["id"]: span_id(tid, s["id"]) for s in kids}
        for s in kids:
            s["event_id"], s["id"], s["parent_id"] = s["id"], sid[s["id"]], sid.get(s["parent_id"], tid)
    badge = next((e["fields"] for e in evs if e["event_name"] == "badge_scan"), {})
    start, end = kids[0]["start"], max(s["end"] for s in kids)
    root = {"id": tid, "trace_id": tid, "parent_id": None, "name": kind, "run_type": "chain", "source": None,
            "source_record": None, "start": start, "end": end, "duration_s": (parse(end) - parse(start)).total_seconds(),
            "time_from": kids[0]["time_from"], "by": None,
            "status": "error" if any(s["status"] == "error" for s in kids) else "ok",
            "inputs": {"person": person, "account": evs[0]["account_key"]}, "outputs": {}, "tokens": 0, "cost_usd": 0}
    path = stages(evs)
    st = stage_rows(path, now)
    base, stall_at = outcome_base(evs, account_events)
    trace = {"id": tid, "kind": kind, "project": project, "person": person, "account": evs[0]["account_key"],
             "name": (badge.get("person_name") or contact_name(evs) or person) if person else "Unattributed events", "company": badge.get("company"),
             "rating": badge.get("rating"), "start": start, "end": end, "span_count": len(kids) + 1,
             "error_count": sum(s["status"] == "error" for s in kids),
             "llm_calls": sum(s["run_type"] == "llm" for s in kids), "tokens": sum(s["tokens"] for s in kids),
             "cost_usd": round(sum(s["cost_usd"] for s in kids), 6), "status": root["status"],
             "stages": st, "current_stage": path[-1][0], "outcome": outcome_at(base, stall_at, now), "channel": hubspot.channel(evs), "deal": None}
    return trace, [root] + kids


def build(events, now):
    """-> (traces, spans): every event with a person key, and every unattributed one, lands in exactly one trace."""
    mod = {s: m for m in modules() for s in m.SYSTEMS}
    order = {e["id"]: i for i, e in enumerate(events)}
    on_account = {}
    for e in events:
        on_account.setdefault(e["account_key"], []).append(e)
    traces, spans = [], []
    for project, person, evs in groups(events):
        t, s = one(project, person, evs, on_account.get(evs[0]["account_key"], []), now, order, mod)
        traces.append(t)
        spans += s
    return traces, spans


def by_person(events):
    out = {}
    for e in events:
        if e["person_key"]:
            out.setdefault(e["person_key"], []).append(e)
    return {p: sorted(evs, key=lambda e: (event_time(e), e["id"])) for p, evs in out.items()}


def _hub(e, action=None):
    return e["source"]["system"] == "hubspot" and (action is None or e["fields"].get("action") == action)


def account_key(evs):
    """A lead's account trace key: its email domain, else (a free-mail domain) the HubSpot company its contact is
    associated with, else None (no account trace)."""
    k = evs[0]["account_key"]
    if k and k not in FREE_MAIL:
        return k
    c = next((r for e in evs if _hub(e, "contact_created")
              for r in e["raw"]["row"].get("associations", {}).get("companies", {}).get("results", [])), None)
    return f"hubspot-company:{c['id']}" if c else None


def _by_time(evs):
    return sorted({e["id"]: e for e in evs}.values(), key=lambda e: (event_time(e), e["id"]))


def rollups(events, now):
    """-> (traces, spans): one deal trace per HubSpot deal (its own events + every event of each associated contact) and
    one account trace per account key (every event of its leads). Spans get their own ids (span_id) and carry event_id;
    grades stay on the events, so nothing is graded twice."""
    mod = {s: m for m in modules() for s in m.SYSTEMS}
    order = {e["id"]: i for i, e in enumerate(events)}
    people = by_person(events)
    email_of = {e["raw"]["row"]["id"]: e["person_key"] for e in events if _hub(e, "contact_created")}
    company_by_id = {e["raw"]["row"]["id"]: e["raw"]["row"]["properties"].get("company") for e in events if _hub(e, "contact_created")}
    company_of = {e["person_key"]: e["raw"]["row"]["properties"].get("company") for e in events
                  if _hub(e, "contact_created") and e["person_key"]}
    traces, spans = [], []

    def put(t, s, members):
        t["members"] = sorted(members)
        traces.append(t)
        spans.extend(s)

    for d in (e for e in events if _hub(e, "deal_created")):
        r = d["raw"]["row"]
        own = _by_time(e for e in events if _hub(e) and e["raw"]["row"].get("object") == "deal" and e["raw"]["row"]["id"] == r["id"])
        members = {email_of.get(x["id"]) for x in r.get("associations", {}).get("contacts", {}).get("results", [])} - {None}
        evs = _by_time(own + [e for p in members for e in people.get(p, [])])
        tid = rollup_id("deal", r["id"])
        t, s = one(project_of(evs), None, evs, evs, now, order, mod, tid=tid, kind="deal")
        path, p = deal_path(own), r["properties"]
        first = next(iter(r.get("associations", {}).get("contacts", {}).get("results", [])), {}).get("id")
        t.update(name=p.get("dealname") or "(no name)", company=company_by_id.get(first), stages=stage_rows(path, now),
                 current_stage=path[-1][0], outcome=deal_outcome(path[-1][0]),
                 deal={"id": r["id"], "name": p.get("dealname"), "amount": float(p["amount"]) if p.get("amount") else None,
                       "pipeline": p.get("pipeline"), "stage": path[-1][0], "closedate": hubspot.ts(p.get("closedate"))})
        put(t, s, members)

    groups_ = {}
    for person, evs in people.items():
        k = account_key(evs)
        if k:
            groups_.setdefault(k, []).append(person)
    for k, members in sorted(groups_.items()):
        evs = _by_time(e for p in members for e in people[p])
        t, s = one(project_of(evs), None, evs, evs, now, order, mod, tid=rollup_id("account", k), kind="account")
        co = next((company_of[p] for p in sorted(members) if company_of.get(p)), None)
        t.update(name=co or k, company=co, account=k)
        put(t, s, members)
    return traces, spans

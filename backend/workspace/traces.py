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


# Tool counts and account signals belong to no lead: they feed the channel funnels (channels.py), never a trace.
UNTRACED = ("send_stats", "signal", "incident_status")
# The channel funnel a lead came through (briefs/channel-funnels.md): a badge scan is an event; else its HubSpot original
# source (OFFLINE without a scan = a sequencer's sync, e.g. Apollo; any other known source is inbound); else the
# `channel` an agent-bridge row names; else a product signup is inbound; else nobody said: unattributed.
FUNNEL_NAMES = ("email_marketing", "outbound", "events", "paid", "inbound", "unattributed")
FUNNEL_OF_SOURCE = {"EMAIL_MARKETING": "email_marketing", "PAID_SEARCH": "paid", "PAID_SOCIAL": "paid", "OFFLINE": "outbound"}


# The tool that brought the lead in (the Traces `source_tool` filter): a badge scanner's system, else by HubSpot source;
# a sequencer's sync (OFFLINE) is named by its drill-down ("Apollo.io" -> apollo); a form fill is hubspot.
SOURCE_TOOL = {"PAID_SEARCH": "google-ads", "PAID_SOCIAL": "linkedin-ads", "EMAIL_MARKETING": "hubspot-marketing"}


def source_tool(evs):
    scan = next((e for e in evs if e["event_name"] == "badge_scan"), None)
    if scan:
        return scan["source"]["system"]
    c = next((e["raw"]["row"]["properties"] for e in evs if _hub(e, "contact_created") and e["raw"]["row"]["properties"].get("hs_analytics_source")), None)
    if not c:  # a self-serve signup with no CRM contact: the product tool
        return next((e["source"]["system"] for e in evs if e["event_name"] == "product"), None)
    if c["hs_analytics_source"] == "OFFLINE" and c.get("hs_analytics_source_data_2"):
        return c["hs_analytics_source_data_2"].split(".")[0].lower()
    return SOURCE_TOOL.get(c["hs_analytics_source"], "hubspot")


def funnel_of(evs):
    if any(e["event_name"] == "badge_scan" for e in evs):
        return "events"
    src = (hubspot.channel(evs) or {}).get("source")
    if src:
        return FUNNEL_OF_SOURCE.get(src, "inbound")
    named = next((e["fields"]["channel"] for e in evs if e["event_name"] not in UNTRACED and e["fields"].get("channel") in FUNNEL_NAMES), None)
    if named:
        return named
    return "inbound" if any(e["event_name"] == "product" for e in evs) else "unattributed"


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
        if not e["person_key"] and e["source"]["system"] != "playground" and e["event_name"] not in UNTRACED:
            loose.setdefault(e["fields"].get("campaign") or "unattributed", []).append(e)
    return out + [(p, None, sorted(evs, key=lambda e: (event_time(e), e["id"]))) for p, evs in sorted(loose.items())]


def contact_name(evs):
    """The HubSpot contact's first and last name, for a lead with no badge scan."""
    p = next((e["raw"]["row"]["properties"] for e in evs if e["source"]["system"] == "hubspot"
              and e["fields"].get("action") == "contact_created"), {})
    return " ".join(x for x in (p.get("firstname"), p.get("lastname")) if x) or None


def segment(evs):
    """(team, vertical) of a lead or account: its earliest HubSpot contact's owner team and company industry (the
    connector puts both on the contact row); None when unknown. A deal trace takes its first contact's: the team that
    sourced it (the deal owner, usually the AE, is on its spans)."""
    c = next((e["raw"]["row"] for e in evs if _hub(e, "contact_created")), None)
    if c is None:  # agent bridge: a CRM with no connector names the owner's team on its contact_created draft
        return next((e["fields"]["owner_team"] for e in evs if e["fields"].get("action") == "contact_created" and e["fields"].get("owner_team")), None), None
    return c.get("owner_team"), c.get("industry")


def stage_rows(path, now):
    return [{"stage": k, "entered_at": at, "left_at": path[i + 1][1] if i + 1 < len(path) else None,
             "wait_s": max(0, int(((parse(path[i + 1][1]) if i + 1 < len(path) else now) - parse(at)).total_seconds()))}
            for i, (k, at) in enumerate(path)]


class _Flat:  # a system with no connector module (an agent-bridge CRM): its spans hang flat under the trace
    keys = parents = staticmethod(lambda e: [])


def _modules():
    from collections import defaultdict
    mod = defaultdict(lambda: _Flat)
    mod.update({s: m for m in modules() for s in m.SYSTEMS})
    return mod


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
             "rating": next((e["fields"]["rating"] for e in evs if e["event_name"] == "badge_scan" and e["fields"].get("rating")), None), "start": start, "end": end, "span_count": len(kids) + 1,
             "error_count": sum(s["status"] == "error" for s in kids),
             "llm_calls": sum(s["run_type"] == "llm" for s in kids), "tokens": sum(s["tokens"] for s in kids),
             "cost_usd": round(sum(s["cost_usd"] for s in kids), 6), "status": root["status"],
             "stages": st, "current_stage": path[-1][0], "outcome": outcome_at(base, stall_at, now), "channel": hubspot.channel(evs), "deal": None}
    trace["team"], trace["vertical"] = segment(evs)
    trace["funnel"], trace["source_tool"] = funnel_of(evs), source_tool(evs)
    return trace, [root] + kids


def build(events, now):
    """-> (traces, spans): every event with a person key, and every unattributed one, lands in exactly one trace."""
    mod = _modules()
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


def deal_key(e):
    """The deal a CRM row belongs to, or None: HubSpot's deal id; for any other system `<system>:<fields.deal>` (a
    deal_created with no `deal` field is keyed by its own source_ref)."""
    if e["event_name"] != "crm":
        return None
    if _hub(e):
        r = e["raw"]["row"]
        return r["id"] if r.get("object") == "deal" else None
    f = e["fields"]
    d = f.get("deal") or (e["source"]["source_ref"] if f.get("action") == "deal_created" else None)
    return f"{e['source']['system']}:{d}" if d else None


def deal_props(c):
    """A deal_created row's record: HubSpot's properties, or an agent-bridge draft's own fields."""
    if _hub(c):
        r, p = c["raw"]["row"], c["raw"]["row"]["properties"]
        return {"name": p.get("dealname"), "amount": float(p["amount"]) if p.get("amount") else None, "currency": None,
                "pipeline": p.get("pipeline"), "closedate": hubspot.ts(p.get("closedate")), "lost_reason": p.get("closed_lost_reason"),
                "owner_team": r.get("owner_team")}
    f = c["fields"]
    return {"name": f.get("text"), "amount": float(f["amount"]) if f.get("amount") is not None else None, "currency": f.get("currency"),
            "pipeline": None, "closedate": f.get("close_date"), "lost_reason": f.get("lost_reason"), "owner_team": f.get("owner_team")}


def _first_contact_id(c):
    return next(iter(c["raw"]["row"].get("associations", {}).get("contacts", {}).get("results", [])), {}).get("id")


def _by_time(evs):
    return sorted({e["id"]: e for e in evs}.values(), key=lambda e: (event_time(e), e["id"]))


def rollups(events, now):
    """-> (traces, spans): one deal trace per HubSpot deal (its own events + every event of each associated contact) and
    one account trace per account key (every event of its leads). Spans get their own ids (span_id) and carry event_id;
    grades stay on the events, so nothing is graded twice."""
    mod = _modules()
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

    own_of = {}
    for e in events:
        if (k := deal_key(e)) is not None:
            own_of.setdefault(k, []).append(e)
    done = set()
    for c in events:  # one deal trace per deal, in the order the deals were created; changes with no created row wait
        k = deal_key(c)
        if k is None or k in done or c["fields"].get("action") != "deal_created":
            continue
        done.add(k)
        own, p = _by_time(own_of[k]), deal_props(c)
        if _hub(c):
            first = _first_contact_id(c)
            members = {email_of.get(x["id"]) for x in c["raw"]["row"].get("associations", {}).get("contacts", {}).get("results", [])} - {None}
        else:
            first, members = None, {e["person_key"] for e in own if e["person_key"]}
        # its people's activity, not their other deals' rows: a champion on 100 deals would put every deal in each
        # (briefs/real-data-tryout.md Scale 6), and a deal's trace is about this deal
        evs = _by_time(own + [e for m in members for e in people.get(m, []) if deal_key(e) is None])
        t, s = one(project_of(evs), None, evs, evs, now, order, mod, tid=rollup_id("deal", k), kind="deal")
        path = deal_path(own)
        fc = next((e for e in evs if _hub(e, "contact_created") and e["raw"]["row"]["id"] == first), None) if first is not None else None
        stage = path[-1][0]
        # the deal's team: the team that sourced it (its first contact's owner), else the deal owner's (many CRMs leave
        # contacts unowned and own only the deal: briefs/real-data-tryout.md bug 4)
        t.update(name=p["name"] or "(no name)", company=company_by_id.get(first), stages=stage_rows(path, now),
                 current_stage=stage, outcome=deal_outcome(stage),
                 team=(fc["raw"]["row"].get("owner_team") if fc else None) or p["owner_team"], vertical=fc["raw"]["row"].get("industry") if fc else None,
                 deal={"id": k, "name": p["name"], "amount": p["amount"], "currency": p["currency"], "pipeline": p["pipeline"], "stage": stage,
                       "closedate": p["closedate"], "lost_reason": p["lost_reason"] if deal_outcome(stage) == "lost" else None})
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

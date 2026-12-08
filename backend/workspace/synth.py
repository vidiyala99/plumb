"""Sample RAW source records, each in its own system's shape. Seeded and deterministic. Nothing here is a trace,
a grade or a count: connectors/ turn these files into shape B events and everything else is computed from those.

Systems: Socio badge CSV (columns from research/backend-references.md), HubSpot v3 contacts/deals with
propertiesWithHistory + owners, Gmail API messages, Google Calendar events, a call recorder's transcripts, Segment
track calls from the product, and her AI SDR's LLM-call log. Fictional companies on .example domains, fictional people.

`truth` (returned, never written) is what really happened on each call and draft; only the simulated owner's
annotation clicks (annotate()) read it, the way a person who was on the call would.
"""
import base64
import csv
import io
import json
import random
from datetime import datetime, timedelta

from common.canon import NOW, UTC, iso, sha

SEED = 20261207
CONNECTED = datetime(2026, 11, 30, 10, 0, tzinfo=UTC)  # the workspace connected her tools; older records arrive in one backfill
OUR_DOMAIN = "lintwise.example"
OWNERS = [
    {"id": "71001", "email": f"dana.ortiz@{OUR_DOMAIN}", "firstName": "Dana", "lastName": "Ortiz", "teams": [{"id": "5001", "name": "AE", "primary": True}]},
    {"id": "71002", "email": f"leo.park@{OUR_DOMAIN}", "firstName": "Leo", "lastName": "Park", "teams": [{"id": "5002", "name": "SDR East", "primary": True}]},
    {"id": "71003", "email": f"kim.achebe@{OUR_DOMAIN}", "firstName": "Kim", "lastName": "Achebe", "teams": [{"id": "5003", "name": "SDR West", "primary": True}]},
]
AE, SDRS = OWNERS[0], OWNERS[1:]
SHOWS = {  # campaign slug -> (Socio "Lead Source", first booth day, days, CSV export lag)
    "kubecon-2026": ("KubeCon NA 2026", datetime(2026, 10, 6, tzinfo=UTC), 3, None),
    "reinvent-2026": ("AWS re:Invent 2026", datetime(2026, 12, 1, tzinfo=UTC), 4, timedelta(hours=8)),  # exported 08:00 UTC the next day
}
TOOLS = ["Claude Code", "Cursor", "Codex"]
PAINS = {  # keyword -> booth note, rep demo line, rep paraphrase (covers it without the word), email value line
    "noise": ("Review bot noise on {tool} PRs, team mutes the comments",
              "Here is how precision mode cuts review noise to the comments that matter",
              "this view keeps only the comments your team actually acts on",
              "cut review noise to the comments your engineers act on"),
    "spend": ("{tool} spend tripled since September, no per-team view",
              "Agent Insights shows spend per team and per session",
              "you can see which team burns the most tokens per merged PR",
              "see agent spend per team and per session"),
    "repeat": ("Agents repeat the same mistakes across sessions",
               "Memory stops repeat errors by sharing past sessions",
               "every new session starts with what the last one got wrong",
               "stop agents repeating the same mistakes"),
    "self-host": ("Needs self-host on GitLab self-managed for compliance",
                  "The self-host install runs inside your VPC next to GitLab",
                  "it runs inside your own VPC, nothing leaves your network",
                  "run self-host inside your own VPC next to GitLab"),
    "router": ("Wants a router to move easy tasks off the top model",
               "The router sends easy turns to cheaper models under a quality floor",
               "easy turns go to a cheaper model and hard ones stay on the big one",
               "send easy turns through a router to cheaper models"),
}
TOPICS = {  # keyword -> (question in their reply, our answer)
    "pricing": ("What would pricing look like for about {n} engineers?",
                "On pricing: for {n} engineers you would be on the Scale plan; I will send the sheet today."),
    "bedrock": ("Does the router work with models we run on Bedrock?",
                "Yes, the router works with Bedrock models and you keep your own AWS keys."),
    "soc 2": ("Where are you on SOC 2?", "SOC 2 Type II is in progress; I can share the current report scope."),
    "gitlab": ("Do you support self-managed GitLab?", "Yes, self-managed GitLab works with the self-host install."),
}
NOT_ANSWERED = "Thanks for getting back to me! Could we find 30 minutes this week to walk through it?"
LEADERS = ["VP Engineering", "Director of Engineering", "Head of Platform", "CTO", "Engineering Manager"]
ICS = ["Staff Engineer", "Principal Engineer", "Senior Software Engineer", "DevEx Lead"]
FIRST = ["Maya", "Arjun", "Elena", "Tomas", "Priya", "Jonah", "Sofia", "Kenji", "Amara", "Lucas", "Ines", "Rafael",
         "Hana", "Omar", "Greta", "Wei", "Nadia", "Theo", "Zara", "Mateo", "Leila", "Ravi", "Clara", "Dmitri"]
LAST = ["Okafor", "Lindqvist", "Haddad", "Moreau", "Tanaka", "Brennan", "Castillo", "Novak", "Iyer", "Fischer",
        "Abara", "Kowalski", "Reyes", "Sato", "Delgado", "Nilsen", "Varga", "Osei", "Marchetti", "Holt"]
SYL_A = ["Bra", "Cor", "Dal", "Fen", "Gal", "Hes", "Kor", "Lum", "Mar", "Nov", "Ost", "Pel", "Quin", "Ros", "Sel",
         "Tav", "Ver", "Wyn", "Zel", "Arn"]
SYL_B = ["ent", "ova", "ith", "ara", "enz", "ion", "ux", "eli", "ora", "ast"]
KINDS = ["Health", "Pay", "Logistics", "Data", "Cloud", "Robotics", "Analytics", "Insurance", "Games", "Security",
         "Commerce", "Bio"]
# HubSpot company `industry` (its own enum values) per company-name kind: five verticals a founder would split by.
INDUSTRY = {"Pay": "FINANCIAL_SERVICES", "Insurance": "FINANCIAL_SERVICES", "Health": "HOSPITAL_HEALTH_CARE",
            "Bio": "HOSPITAL_HEALTH_CARE", "Data": "COMPUTER_SOFTWARE", "Cloud": "COMPUTER_SOFTWARE", "Analytics": "COMPUTER_SOFTWARE",
            "Security": "COMPUTER_SOFTWARE", "Logistics": "LOGISTICS_AND_SUPPLY_CHAIN", "Robotics": "LOGISTICS_AND_SUPPLY_CHAIN",
            "Games": "CONSUMER_SERVICES", "Commerce": "CONSUMER_SERVICES"}
# Deal `closed_lost_reason` (free text in HubSpot), weighted per vertical: regulated buyers stall in security review.
LOST = {"No budget this quarter": 3, "Went with CodeRabbit": 3, "Built it in-house": 2, "Went dark after the pilot": 2,
        "Security review blocked it": 1}
LOST_TILT = {"FINANCIAL_SERVICES": "Security review blocked it", "HOSPITAL_HEALTH_CARE": "Security review blocked it",
             "COMPUTER_SOFTWARE": "Built it in-house", "CONSUMER_SERVICES": "No budget this quarter"}
HISTORY = datetime(2026, 10, 19, tzinfo=UTC)  # 7 weeks before NOW: the window the channel funnels read
PAST_BEFORE = datetime(2026, 11, 16, tzinfo=UTC)  # leads before this have had time to close (won or lost)
_OFF = {"hs_analytics_source": "OFFLINE", "hs_analytics_source_data_1": "INTEGRATION", "hs_latest_source": "OFFLINE"}
FUNNEL_LEADS = [  # (n, campaign, HubSpot source properties, first-email opener, subject)
    (60, "q4-platform-leaders", {**_OFF, "hs_analytics_source_data_2": "Apollo.io"},
     "Thanks for the reply to my note last week.", "Re: agent spend at {co}"),
    (30, "devex-newsletter", {"hs_analytics_source": "EMAIL_MARKETING", "hs_analytics_source_data_1": "devex-newsletter",
                              "hs_analytics_source_data_2": "pricing link", "hs_latest_source": "EMAIL_MARKETING"},
     "Thanks for clicking through from our newsletter.", "The newsletter piece on review noise"),
    (24, "ai-code-review-q4", {"hs_analytics_source": "PAID_SEARCH", "hs_analytics_source_data_1": "ai-code-review-q4",
                               "hs_analytics_source_data_2": "ai code review tool", "hs_latest_source": "PAID_SEARCH"},
     "Thanks for asking for a demo.", "Your Lintwise demo request"),
    (18, "inbound-selfserve", {"hs_analytics_source": "ORGANIC_SEARCH", "hs_analytics_source_data_1": "ai code review tool",
                               "hs_analytics_source_data_2": "google.com", "hs_latest_source": "ORGANIC_SEARCH"},
     "Thanks for asking for a demo.", "Your Lintwise demo request"),
]
MODELS = {  # her AI SDR's models; sample $/Mtok (in, out), not checked against any price list
    "research-agent": ("anthropic", "claude-haiku-4-5", ("lead-research", "v4"), (1.0, 5.0)),
    "ai-sdr": ("openai", "gpt-4.1-mini", ("first-touch", "v7"), (0.4, 1.6)),
    "account-scorer": ("anthropic", "claude-haiku-4-5", ("icp-score", "v3"), (1.0, 5.0)),
    "reply-triage": ("openai", "gpt-4.1-mini", ("reply-triage", "v2"), (0.4, 1.6)),
}
# The team's response to account signals (plays()): signal -> (extra signals the tool fired, tool, detail, chance an
# owner emails the account within 5 days, chance the account books a meeting within 14 days if emailed, if not).
# Pricing visits and intent surges convert when someone writes; a job change or a hiring post does not (same rate).
PLAYS = {
    "pricing_page_visit": (70, "hubspot-web", "/pricing, 2 pages", 0.45, 0.45, 0.03),
    "intent_surge": (100, "bombora", "topic surge: AI code review", 0.5, 0.3, 0.02),
    "job_change": (26, "sales-navigator", "new VP Engineering, started this month", 0.45, 0.06, 0.06),
    "hiring_devex": (22, "apollo", "job post: Developer Productivity Engineer", 0.45, 0.05, 0.05),
}
PLAY_NOTE = {"pricing_page_visit": "Saw your team was looking at plans this week, so here is the short version for {co}.",
             "intent_surge": "Teams at {co} have been reading up on AI code review lately, so a quick note.",
             "job_change": "Congrats on the new role at {co}.",
             "hiring_devex": "Saw {co} is hiring a Developer Productivity Engineer."}
TRIAGE_CLASSES = ("interested", "question", "not_now")
PROMISES = ("we are soc 2 type ii certified", "self-managed gitlab support ships next week", "no limit on seats at any plan")
SCORER_OK = (0.97, 0.66)  # chance the account scorer grades by the ICP rule: when the account goes on to meet, when it does not
TRIAGE_OK = {"class": (0.85, 0.6), "route": (0.95, 0.45), "promise": (0.04, 0.06)}  # same split; promise = a false promise
ICP_TIERS = {"1": (150, 50), "2": (200, 80)}  # ICP grade A at >= the first, B at >= the second, else C (icp_fit versions)


def icp_grade(engineers, version):
    a, b = ICP_TIERS[version]
    return "A" if engineers >= a else "B" if engineers >= b else "C"


def _h(rng, n=16):
    return "".join(rng.choice("0123456789abcdef") for _ in range(n))


def _b64(text):
    return base64.urlsafe_b64encode(text.encode()).decode().rstrip("=")


class Sources:
    def __init__(self):
        self.rng = random.Random(SEED)
        self.socio = {k: [] for k in SHOWS}
        self.contacts, self.deals, self.gmail, self.gcal, self.recorder, self.segment, self.llm = [], [], [], [], [], [], []
        self.truth = {"calls": {}, "llm": {}}
        self._names, self._emails, self._hs = set(), set(), 9000000
        self._sdr = 0
        self.people = {}  # email -> the lead as made: its person, contact, lifecycle list, pain, booth note, past

    # ---------------------------------------------------------------- people and companies
    def company(self):
        while True:
            name = self.rng.choice(SYL_A) + self.rng.choice(SYL_B) + " " + self.rng.choice(KINDS)
            if name not in self._names:
                self._names.add(name)
                return {"name": name, "domain": name.lower().replace(" ", "") + ".example",
                        "tool": self.rng.choice(TOOLS), "engineers": self.rng.choice(range(40, 900, 10))}

    def person(self, co):
        while True:
            first, last = self.rng.choice(FIRST), self.rng.choice(LAST)
            email = f"{first}.{last}@{co['domain']}".lower()
            if email not in self._emails:
                self._emails.add(email)
                title = self.rng.choice(LEADERS if self.rng.random() < 0.55 else ICS)
                return {"first": first, "last": last, "email": email, "title": title, "co": co}

    def hs_id(self):
        self._hs += self.rng.randint(1, 40)
        return str(self._hs)

    def next_sdr(self):
        self._sdr += 1
        return SDRS[self._sdr % 2]

    # ---------------------------------------------------------------- one lead, forward in time
    def lead(self, p, campaign, show_name, t0, *, rating=None, pain=None, past=False, via=None):
        """via: (source properties, opener, subject) for a lead from another channel funnel (outbound, newsletter, ads)."""
        rng, co = self.rng, p["co"]
        owner = AE if rating == "Hot" else self.next_sdr()
        created = t0 + timedelta(hours=rng.uniform(0.3, 3)) if show_name else t0  # a demo form creates the contact itself
        cid = self.hs_id()
        life = [("lead", created, "INTEGRATION")]  # lifecyclestage history, appended as it happens
        contact = {"id": cid, "properties": {"hs_object_id": cid, "email": p["email"], "firstname": p["first"],
                                              "lastname": p["last"], "jobtitle": p["title"], "company": co["name"],
                                              "hubspot_owner_id": owner["id"], "lead_campaign": campaign, **(via[0] if via else {})},
                   "createdAt": iso(created), "archived": False, "_life": life}
        self.contacts.append(contact)
        self.people[p["email"]] = {"p": p, "contact": contact, "life": life, "pain": pain, "note": PAINS[pain][0].format(tool=co["tool"]) if pain else None,
                                   "past": past, "owner": owner}

        # her AI SDR: research the lead, then draft the first touch
        sources = [f"careers page: {co['engineers']} engineers listed", f"engineering blog: the engineering org uses {co['tool']}"]
        note = PAINS[pain][0].format(tool=co["tool"]) if pain else None
        r_in = {"company": co["name"], "domain": co["domain"], "title": p["title"], "booth_note": note, "sources": sources}
        r_out = f"{co['name']} runs {co['tool']} with about {co['engineers']} engineers" + (f"; booth note: \"{note}\"." if note else ".")
        flaw = rng.choices([None, "series", "headcount"], [0.88, 0.07, 0.05])[0]
        if flaw == "series":
            r_out += " Raised a Series C in October."
        if flaw == "headcount":
            r_out = r_out.replace(f"about {co['engineers']} engineers", f"about {co['engineers'] * 3} engineers")
        t = created + timedelta(minutes=2)
        if rng.random() < 0.04:  # a timed-out call, retried a minute later
            self.llm_call("research-agent", t, r_in, None, cid, error="upstream timeout after 30s")
            t += timedelta(minutes=1)
        research = self.llm_call("research-agent", t, r_in, r_out, cid)
        self.truth["llm"][research["id"]] = flaw is None
        leader = any(w in p["title"] for w in ("VP", "Director", "Head", "CTO", "Manager"))
        wrong_persona = rng.random() < 0.09
        value = PAINS[pain][3] if pain else "measure and cut what your coding agents cost"
        congrats = " Congrats on the Series C." if flaw == "series" else ""
        hello = via[1] if via else f"Good to meet you at {show_name}." if show_name else "Thanks for asking for a demo."
        if leader != wrong_persona:
            body = (f"Hi {p['first']},\n\n{hello} Teams like yours use Lintwise to {value} "
                    f"across every team's agents.{congrats}\n\nWorth a look for your org?\n\n{owner['firstName']}")
        else:
            body = (f"Hi {p['first']},\n\n{hello} If you are hands-on with {co['tool']}, "
                    f"Lintwise can {value} in your own workflow.{congrats}\n\nWant the CLI to try it?\n\n{owner['firstName']}")
        d_in = {"first_name": p["first"], "title": p["title"], "company": co["name"], "show": show_name,
                "research": r_out, "booth_note": note}
        draft = self.llm_call("ai-sdr", t + timedelta(minutes=1), d_in, body, cid, parent=research["id"])
        self.truth["llm"][draft["id"]] = not wrong_persona

        # first touch: the rep sends the draft (or never does)
        if rng.random() < (0.06 if past else 0.1):
            return self.product(p, campaign, t0)
        delay = rng.triangular(2, 34, 9) if owner is AE else rng.triangular(5, 80, 28)
        sent = max(t0 + timedelta(hours=delay), t + timedelta(minutes=8))
        subject = via[2] if via else f"Following up from {show_name}" if show_name else "Your Lintwise demo request"
        first = self.mail(owner["email"], p["email"], subject, body, sent)
        if sent <= NOW:
            draft["links"]["gmail_message_id"] = first["id"]
        self.product(p, campaign, t0)

        # owner 18:40: emailing early "almost makes no difference" for her buyers; a small effect, not the old 0.45 vs 0.2
        fast = (sent - t0) <= timedelta(hours=24)
        if rng.random() > (0.3 if fast else 0.26) + (0.08 if rating == "Hot" else 0):
            return
        topic = rng.choice(list(TOPICS)) if rng.random() < 0.6 else None
        rt = sent + timedelta(hours=rng.uniform(3, 70))
        q = ("Thanks for the note. " + TOPICS[topic][0].format(n=co["engineers"])) if topic else \
            "Thanks, this is interesting. Happy to take a look."
        reply = self.mail(p["email"], owner["email"], "Re: " + subject, q, rt, parent=first)
        nxt = rt
        if topic:
            nxt = rt + timedelta(hours=rng.uniform(1, 40))
            a = TOPICS[topic][1].format(n=co["engineers"]) if rng.random() < 0.72 else NOT_ANSWERED
            self.mail(owner["email"], p["email"], "Re: " + subject, a + f"\n\n{owner['firstName']}", nxt, parent=reply)
        if rng.random() > 0.55 + (0.15 if rating == "Hot" else 0):
            return
        booked = nxt + timedelta(hours=rng.uniform(1, 24))
        if booked <= NOW:
            life.append(("salesqualifiedlead", booked, "CRM_UI"))
            self._meeting(p, booked, pain, note, contact, life, past)

    def _meeting(self, p, booked, pain, note, contact, life, past, rebook_of=None):
        rng, co = self.rng, p["co"]
        if booked > NOW:
            return
        start = (booked + timedelta(days=rng.uniform(2, 6))).replace(hour=rng.choice([17, 18, 19, 20, 21, 22]), minute=0)
        ev = {"id": _h(rng, 26), "status": "confirmed", "summary": f"Lintwise x {co['name']}", "created": iso(booked),
              "updated": iso(booked), "start": {"dateTime": iso(start)}, "end": {"dateTime": iso(start + timedelta(minutes=45))},
              "organizer": {"email": AE["email"]},
              "attendees": [{"email": AE["email"], "responseStatus": "accepted"}, {"email": p["email"], "responseStatus": "accepted"}]}
        if rebook_of:
            ev["extendedProperties"] = {"private": {"rebookOf": rebook_of}}
        self.gcal.append(ev)
        if not rebook_of:
            did = self.hs_id()
            deal = {"id": did, "properties": {"hs_object_id": did, "dealname": f"{co['name']} - pilot", "pipeline": "default",
                                              "amount": str(30000 + 1000 * (co["engineers"] // 10)), "hubspot_owner_id": AE["id"]},
                    "createdAt": iso(booked), "archived": False, "_stages": [("appointmentscheduled", booked)],
                    "associations": {"contacts": {"results": [{"id": contact["id"], "type": "deal_to_contact"}]}}}
            self.deals.append(deal)
            life.append(("opportunity", booked, "CRM_UI"))
        deal = next(d for d in self.deals if d["associations"]["contacts"]["results"][0]["id"] == contact["id"])
        if start + timedelta(minutes=50) > NOW:
            return
        if not rebook_of and rng.random() < 0.12:  # no-show; half get rebooked
            self.recorder.append({"id": "rec_" + _h(rng), "meeting_id": ev["id"], "started_at": iso(start), "duration_s": 0,
                                  "status": "no_show", "participants": [AE["email"]],
                                  "invitees": [AE["email"], p["email"]], "transcript": []})
            if rng.random() < 0.5:
                self._meeting(p, start + timedelta(hours=rng.uniform(4, 40)), pain, note, contact, life, past, ev["id"])
            return
        dur = rng.randint(1500, 3000)
        if start + timedelta(seconds=dur) > NOW:
            return
        cover = rng.choices(["covered", "paraphrase", "mentioned", "missed"], [60, 15, 12, 13])[0] if pain else "none"
        other = rng.choice([k for k in PAINS if k != pain])
        rep_line = {"covered": PAINS.get(pain, ("", "", ""))[1], "paraphrase": PAINS.get(pain, ("", "", ""))[2],
                    "mentioned": f"We can get into {pain} on a follow-up; today let me show the review flow.",
                    "missed": PAINS[other][1], "none": PAINS[other][1]}[cover]
        ctx = f"our main issue: {note.lower()}" if note else "we are still working out where agents waste time"
        rec = {"id": "rec_" + _h(rng), "meeting_id": ev["id"], "started_at": iso(start), "duration_s": dur, "status": "completed",
               "participants": [AE["email"], p["email"]], "invitees": [AE["email"], p["email"]],
               "transcript": [{"start_s": 95, "speaker": p["email"], "text": f"We have {co['tool']} on about {co['engineers']} engineers and {ctx}."},
                              {"start_s": rng.randint(600, 1200), "speaker": AE["email"], "text": rep_line},
                              {"start_s": dur - 300, "speaker": p["email"], "text": "What would a pilot look like for us?"}]}
        self.recorder.append(rec)
        self.truth["calls"][rec["id"]] = cover in ("covered", "paraphrase")
        end = start + timedelta(seconds=dur)
        stages = deal["_stages"]
        if rng.random() < 0.7:
            stages.append(("qualifiedtobuy", end + timedelta(hours=2)))
            if past:
                pres = end + timedelta(days=rng.uniform(3, 8))
                stages.append(("presentationscheduled", pres))
                stages.append(("closedwon" if rng.random() < 0.4 else "closedlost", pres + timedelta(days=rng.uniform(7, 20))))
        elif past:
            stages.append(("closedlost", end + timedelta(days=5)))

    def product(self, p, campaign, t0):
        rng = self.rng
        if rng.random() > 0.22:
            return
        uid, t = "u_" + _h(rng, 12), t0 + timedelta(hours=rng.uniform(6, 96))
        for name, go in (("Signed Up", 1), ("Repo Connected", 0.7), ("Trial Started", 0.6)):
            if rng.random() > go or t > NOW:
                return
            self.segment.append({"messageId": "seg-" + _h(rng, 20), "type": "track", "event": name, "userId": uid,
                                 "timestamp": iso(t), "properties": {"plan": "trial"} if name == "Trial Started" else {},
                                 "context": {"traits": {"email": p["email"]}, "campaign": {"name": campaign}}})
            t += timedelta(hours=rng.uniform(0.2, 40))

    # ---------------------------------------------------------------- record writers in each system's shape
    def mail(self, frm, to, subject, body, at, parent=None):
        mid = f"<{_h(self.rng, 24)}@mail.{frm.split('@')[1]}>"
        headers = [{"name": "From", "value": frm}, {"name": "To", "value": to}, {"name": "Subject", "value": subject},
                   {"name": "Date", "value": at.strftime("%a, %d %b %Y %H:%M:%S +0000")}, {"name": "Message-ID", "value": mid}]
        if parent:
            headers.append({"name": "In-Reply-To", "value": next(h["value"] for h in parent["payload"]["headers"] if h["name"] == "Message-ID")})
        msg = {"id": _h(self.rng), "threadId": parent["threadId"] if parent else _h(self.rng),
               "labelIds": ["SENT"] if frm.endswith(OUR_DOMAIN) else ["INBOX"], "internalDate": str(int(at.timestamp() * 1000)),
               "snippet": body[:100], "payload": {"mimeType": "text/plain", "headers": headers,
                                                  "body": {"size": len(body.encode()), "data": _b64(body)}}}
        if at <= NOW:
            self.gmail.append(msg)
        return msg

    def llm_call(self, agent, at, inputs, output, contact_id, parent=None, error=None):
        provider, model, (pid, pv), (pin, pout) = MODELS[agent]
        tin = len(str(inputs)) // 4 + 380
        tout = len(output or "") // 4 + (6 if output else 0)
        rec = {"id": "call_" + _h(self.rng, 20), "created_at": iso(at), "agent": agent, "provider": provider, "model": model,
               "prompt": {"id": pid, "version": pv}, "input": inputs, "output": output,
               "usage": {"input_tokens": tin, "output_tokens": tout}, "cost_usd": round((tin * pin + tout * pout) / 1e6, 6),
               "latency_ms": 30000 if error else self.rng.randint(700, 4200), "status": "error" if error else "ok",
               "error": error, "parent_call_id": parent, "links": {"hubspot_contact_id": contact_id, "gmail_message_id": None}}
        self.llm.append(rec)
        return rec

    # ---------------------------------------------------------------- the funnels
    def booth(self, campaign):
        show, day0, days, _ = SHOWS[campaign]
        n = {"kubecon-2026": 60, "reinvent-2026": 140}[campaign]
        made = 0
        while made < n:
            co = self.company()
            for _ in range(min(self.rng.choices([1, 2, 3], [70, 22, 8])[0], n - made)):
                p = self.person(co)
                scan = day0 + timedelta(days=self.rng.randrange(days), hours=self.rng.uniform(17, 25.5))
                rating = self.rng.choices(["Hot", "Warm", "Cold"], [25, 50, 25])[0]
                pain = self.rng.choice(list(PAINS)) if self.rng.random() < 0.7 else None
                staff = self.rng.choice(OWNERS)["email"]
                self.socio[campaign].append({
                    "ID": str(self.rng.randint(10**7, 10**8)), "Attendee Email 1": p["email"], "First Name": p["first"],
                    "Last Name": p["last"], "Title": p["title"], "Company": co["name"], "Rating": rating,
                    "Notes": PAINS[pain][0].format(tool=co["tool"]) if pain else "", "Lead Source": show,
                    "Scanned By": staff, "First Scan Time": iso(scan), "Last Scan Time": iso(scan)})
                self.lead(p, campaign, show, scan, rating=rating, pain=pain, past=campaign == "kubecon-2026")
                made += 1

    def inbound(self, n_demo=28, n_selfserve=14):
        for i in range(n_demo + n_selfserve):
            p = self.person(self.company())
            t0 = CONNECTED + timedelta(hours=2 + self.rng.uniform(0, 24 * 6.4))
            if i < n_demo:
                self.lead(p, "inbound-selfserve", None, t0)
            else:
                before = len(self.segment)
                while len(self.segment) == before:  # self-serve only: always at least a signup
                    self.product(p, "inbound-selfserve", t0 - timedelta(hours=6))

    def build(self):
        self.booth("kubecon-2026")
        self.booth("reinvent-2026")
        self.inbound()
        main, self.rng = self.rng, random.Random(SEED + 3)  # the funnels added later draw their own stream
        for ch in FUNNEL_LEADS:
            self.funnel_leads(*ch)
        self.rng = main
        self.channels()
        self.tools()
        self.plays()  # adds meetings and deals: before accounts() and firms() read them
        self.accounts()
        self.firms()
        self.agents()
        return self

    def funnel_leads(self, n, campaign, props, opener, subject):
        """Leads from the outbound sequence, the newsletter, paid search and organic, spread over the 7 weeks before NOW."""
        for _ in range(n):
            p = self.person(self.company())
            t0 = HISTORY + timedelta(hours=self.rng.uniform(0, 24 * 47))
            self.lead(p, campaign, None, t0, past=t0 < PAST_BEFORE, via=(props, opener, subject.format(co=p["co"]["name"])))

    def tools(self):
        """Top-of-funnel counts the CRM never sees per lead (send_stats, one row per campaign per day) and account
        signals, as the agent bridge would send them (drafts, api/worker/src/ingest.ts). Own RNG. The week from
        Nov 30 has four causes the API should raise: outbound's new list bounces, the newsletter lands in Gmail's
        promotions tab (opens drop), a paused ad group (CTR drops), a broken signup form on Safari (signups drop)."""
        rng = random.Random(SEED + 4)
        self.stats, self.signals = [], []
        jit = lambda x, sd=0.08: max(0, round(x * rng.gauss(1, sd)))  # noqa: E731
        day = HISTORY
        while day < NOW.replace(hour=0, minute=0, second=0):
            d, wk, last = day.date().isoformat(), day.weekday() < 5, day >= CONNECTED.replace(hour=0)
            rows = []
            if day.weekday() == 1:  # newsletter goes out on Tuesdays
                sent = jit(4200, 0.03)
                dl = sent - jit(sent * 0.022)
                op = jit(dl * (0.21 if last else 0.36))
                rows.append(("hubspot-marketing", "email_marketing", "devex-newsletter", {"sent": sent, "delivered": dl, "bounced": sent - dl,
                             "opened": op, "clicked": jit(dl * 0.031), "spam": jit(dl * 0.0004, 0.5), "unsub": jit(dl * 0.003, 0.3)}))
            if wk:
                sent = jit(190, 0.05)
                bounce = 0.094 if last else 0.021
                dl = sent - jit(sent * bounce, 0.15)
                rep_ = jit(dl * 0.026, 0.3)
                rows.append(("apollo", "outbound", "q4-platform-leaders", {"sent": sent, "delivered": dl, "bounced": sent - dl,
                             "replied": rep_, "positive": jit(rep_ * (0.28 if last else 0.4), 0.3), "unsub": jit(dl * 0.006, 0.4)}))
            imp = jit(16000 if wk else 7000)
            clk = jit(imp * (0.0046 if last else 0.0072))
            rows.append(("google-ads", "paid", "ai-code-review-q4", {"impressions": imp, "clicked": clk, "spend_usd": round(clk * rng.uniform(3.6, 4.4), 2)}))
            vis = jit(1100 if wk else 600)
            sig = jit(vis * (0.0045 if last else 0.009), 0.25)
            rows.append(("plausible", "inbound", "site", {"visitors": vis, "signups": sig, "activated": jit(sig * 0.35, 0.3)}))
            for tool, ch, camp, m in rows:
                self.stats.append({"event_name": "send_stats", "system": tool, "source_ref": f"{tool}:stats:{camp}:{d}", "person_key": None,
                                   "account_key": None, "occurred_at": iso(day + timedelta(hours=23, minutes=59)), "unit": "aggregate",
                                   "fields": {"channel": ch, "tool": tool, "campaign": camp, "day": d, **m}})
            day += timedelta(days=1)
        # account signals: who fired them is the tool; whether anyone acted is read from the log, never written here
        accounts = {}
        for c in self.contacts:
            accounts.setdefault(c["properties"]["email"].split("@")[1], datetime.strptime(c["createdAt"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC))
        met = {}
        for e in self.gcal:
            for a in e["attendees"]:
                k = a["email"].split("@")[1]
                if k != OUR_DOMAIN:
                    met.setdefault(k, datetime.strptime(e["created"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC))
        emailed = {m["payload"]["headers"][1]["value"].split("@")[1] for m in self.gmail if "SENT" in m["labelIds"]}
        quiet = sorted(k for k in accounts if k not in emailed)
        anyk = sorted(accounts)

        def fire(kind, tool, k, at, detail):
            if HISTORY <= at <= NOW:
                self.signals.append({"event_name": "signal", "system": tool, "source_ref": f"{tool}:signal:{kind}:{k}:{iso(at)}", "person_key": None,
                                     "account_key": k, "occurred_at": iso(at), "unit": "signal",
                                     "fields": {"signal_type": kind, "source_tool": tool, "detail": detail}})
        for k in rng.sample(sorted(met), min(8, len(met))):  # pricing visits right before a meeting is booked
            fire("pricing_page_visit", "hubspot-web", k, met[k] - timedelta(days=rng.uniform(1, 3)), "/pricing, 3 pages, 4 min")
        for k in rng.sample(quiet, min(22, len(quiet))):  # and on accounts nobody ever emailed: the ignored high-yield signal
            fire("pricing_page_visit", "hubspot-web", k, accounts[k] + timedelta(days=rng.uniform(0.2, 2)), "/pricing, 2 pages")
        for kind, tool, n, detail in (("job_change", "sales-navigator", 20, "new VP Engineering, started this month"),
                                      ("intent_surge", "bombora", 45, "topic surge: AI code review"),
                                      ("hiring_devex", "apollo", 18, "job post: Developer Productivity Engineer")):
            for k in rng.sample(anyk, n):
                fire(kind, tool, k, HISTORY + timedelta(hours=rng.uniform(0, 24 * 48)), detail)
        # the team's clicks on the incidents page (POST /incidents/{id}/status), as the Worker writes them; outbound's
        # bounce spike was marked resolved on Dec 2 but kept bouncing, so it reads regressed
        self.incident_status = [{"event_name": "incident_status", "system": "plumb", "source_ref": f"plumb:incident:{i}:{at}", "person_key": None,
                                 "account_key": None, "occurred_at": at, "unit": "state",
                                 "fields": {"incident": i, "status": st, "by": by, "note": note}}
                                for i, st, at, by, note in (
                                    ("outbound:bounce_rate", "acknowledged", "2026-12-01T17:10:00Z", "leo.park@" + OUR_DOMAIN, None),
                                    ("outbound:bounce_rate", "resolved", "2026-12-02T16:00:00Z", "leo.park@" + OUR_DOMAIN, "paused the Nov 30 list import"),
                                    ("email_marketing:open_rate", "acknowledged", "2026-12-03T15:30:00Z", "kim.achebe@" + OUR_DOMAIN, "checking placement"),
                                    ("signal:pricing_page_visit", "acknowledged", "2026-12-05T15:00:00Z", "dana.ortiz@" + OUR_DOMAIN, None),
                                    ("monitor:trial_no_touch_72h", "resolved", "2026-12-07T08:00:00Z", "kim.achebe@" + OUR_DOMAIN, "emailed the trial"))]
        for c in self.contacts:  # a newsletter click a moment before the lead form
            if c["properties"]["lead_campaign"] == "devex-newsletter":
                fire("email_click", "hubspot-marketing", c["properties"]["email"].split("@")[1],
                     datetime.strptime(c["createdAt"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC) - timedelta(minutes=40), "newsletter link: pricing")

    def firms(self):
        """HubSpot companies (name, domain, industry) and each contact's contact_to_company association; a lost deal's
        closed_lost_reason. No RNG on the main stream (an id and 1 in 12 unknown industries come from a hash of the
        name; reasons from their own seeded RNG), so the rest of the sample is unchanged."""
        self.companies = []
        by_name = {}
        for c in self.contacts:
            name = c["properties"]["company"]
            if name not in by_name:
                h = int(sha([name])[:8], 16)
                ind = None if h % 12 == 0 else INDUSTRY[name.split()[-1]]
                by_name[name] = {"id": str(30000000 + h % 9000000), "properties": {"name": name, "domain": c["properties"]["email"].split("@")[1],
                                                                                 "industry": ind}, "archived": False}
                self.companies.append(by_name[name])
            c["associations"] = {"companies": {"results": [{"id": by_name[name]["id"], "type": "contact_to_company"}]}}
        rng = random.Random(SEED + 2)
        for d in self.deals:
            if [v for v, t in d["_stages"] if t <= NOW][-1] != "closedlost":
                continue
            first = d["associations"]["contacts"]["results"][0]["id"]
            ind = by_name[next(c["properties"]["company"] for c in self.contacts if c["id"] == first)]["properties"]["industry"]
            w = {k: v + (4 if LOST_TILT.get(ind) == k else 0) for k, v in LOST.items()}
            d["properties"]["closed_lost_reason"] = rng.choices(list(w), list(w.values()))[0]

    def accounts(self):
        """Account-based deals: every contact at the deal's company is on the deal (HubSpot deal_to_contact), the first
        stays the primary. closedate: when it closed, else 45 days after it opened. No RNG: the rest is unchanged."""
        by_co = {}
        for c in self.contacts:
            by_co.setdefault(c["properties"]["company"], []).append(c["id"])
        for d in self.deals:
            first = d["associations"]["contacts"]["results"][0]["id"]
            co = next(c["properties"]["company"] for c in self.contacts if c["id"] == first)
            d["associations"]["contacts"]["results"] += [{"id": i, "type": "deal_to_contact"} for i in by_co[co] if i != first]
            closed = [t for v, t in d["_stages"] if v.startswith("closed") and t <= NOW]
            d["properties"]["closedate"] = iso(closed[-1] if closed else datetime.strptime(d["createdAt"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC) + timedelta(days=45))

    def channels(self):
        """HubSpot's original traffic source on every contact (values: connectors/hubspot.py SOURCES). Booth leads came in
        offline through the badge-scan integration; inbound demo requests from the web. Paid search draws the most
        requests that never book a meeting: the leak an audit should find. Own RNG, so the rest of the sample is unchanged."""
        rng = random.Random(SEED + 1)
        met = {a["email"] for e in self.gcal for a in e.get("attendees", [])}
        web = {  # source -> weight if a meeting was booked, weight if not, (drill-down 1, drill-down 2) choices
            "ORGANIC_SEARCH": (40, 15, [("ai code review tool", "google.com"), (None, "google.com"), ("claude code review", "bing.com")]),
            "PAID_SEARCH": (10, 45, [("ai-code-review-q4", "code review automation"), ("competitor-coderabbit", "coderabbit alternative")]),
            "REFERRALS": (25, 10, [("news.ycombinator.com", "https://news.ycombinator.com/item?id=46120001"),
                                   ("github.com", "https://github.com/example/awesome-reviews")]),
            "SOCIAL_MEDIA": (15, 15, [("LinkedIn", None), ("X", "launch-week")]),
            "DIRECT_TRAFFIC": (10, 15, [("https://www.lintwise.example/pricing", None), ("https://www.lintwise.example/", None)]),
        }
        for c in self.contacts:
            p = c["properties"]
            if p.get("hs_analytics_source"):  # a funnel lead came with its source
                continue
            if p["lead_campaign"] in SHOWS:
                p.update(hs_analytics_source="OFFLINE", hs_analytics_source_data_1="INTEGRATION",
                         hs_analytics_source_data_2=SHOWS[p["lead_campaign"]][0], hs_latest_source="OFFLINE")
                continue
            hit = p["email"] in met
            src = rng.choices(list(web), [w[0] if hit else w[1] for w in web.values()])[0]
            d1, d2 = rng.choice(web[src][2])
            p.update(hs_analytics_source=src, hs_analytics_source_data_1=d1, hs_analytics_source_data_2=d2,
                     hs_latest_source=rng.choice([src, src, "DIRECT_TRAFFIC", "EMAIL_MARKETING"]))


    # ---------------------------------------------------------------- the team acting on signals, and two more agents
    def _met(self, domain, t0, days=14):
        """Did the account book a meeting in [t0, t0 + days]? (gcal: created = when it was booked)."""
        end = t0 + timedelta(days=days)
        return any(a["email"].split("@")[1] == domain and t0 <= _dt(e["created"]) <= end for e in self.gcal for a in e["attendees"])

    def plays(self):
        """Each signal type in PLAYS: the tool fires more of them, an owner emails some accounts within 5 days, and the
        account books a meeting (or not) at the play's rate for its arm. Only the rates are set here; who met, and whether
        acting on a signal mattered, is what the log then shows. Own RNG; meetings via _meeting (deal, call, no-show)."""
        main = self.rng
        first = {}  # account domain -> its first lead in the CRM (the person we write to)
        for e, x in sorted(self.people.items(), key=lambda kv: (kv[1]["contact"]["createdAt"], kv[0])):
            first.setdefault(e.split("@")[1], x)
        email_of = {x["contact"]["id"]: e for e, x in self.people.items()}
        dealt = {email_of[c["id"]].split("@")[1] for d in self.deals for c in d["associations"]["contacts"]["results"]}  # accounts with a deal
        for kind, (extra, tool, detail, act, yes, no) in PLAYS.items():
            self.rng = rng = random.Random(f"{SEED + 5}:{kind}")  # one stream per signal type: tuning one leaves the rest
            have = {s["account_key"] for s in self.signals if s["fields"]["signal_type"] == kind}
            # accounts in the CRM before Nov 16 and not yet in a deal: the replay needs windows that have closed
            pool = sorted(k for k in set(first) - have - dealt if _dt(first[k]["contact"]["createdAt"]) < PAST_BEFORE)
            for k in rng.sample(pool, min(extra, len(pool))):
                lo = max(HISTORY, _dt(first[k]["contact"]["createdAt"]))  # the tools watch accounts already in the CRM
                at = lo + (NOW - timedelta(days=1) - lo) * rng.random()
                self.signals.append({"event_name": "signal", "system": tool, "source_ref": f"{tool}:signal:{kind}:{k}:{iso(at)}", "person_key": None,
                                     "account_key": k, "occurred_at": iso(at), "unit": "signal",
                                     "fields": {"signal_type": kind, "source_tool": tool, "detail": detail}})
            seen = set()
            for s in sorted((s for s in self.signals if s["fields"]["signal_type"] == kind), key=lambda s: (s["occurred_at"], s["account_key"])):
                k, t0 = s["account_key"], _dt(s["occurred_at"])
                if k in seen or k not in first or t0 < _dt(first[k]["contact"]["createdAt"]):
                    continue  # nobody can act on an account before it is in the CRM
                seen.add(k)
                x = first[k]
                p, owner = x["p"], x["owner"]
                sent = t0 + timedelta(days=rng.uniform(0.2, 5)) if rng.random() < act else None
                if sent and sent <= NOW:
                    body = (f"Hi {p['first']},\n\n{PLAY_NOTE[kind].format(co=p['co']['name'])} Teams like yours use Lintwise to measure "
                            f"and cut what their coding agents cost.\n\nWorth a look?\n\n{owner['firstName']}")
                    mail = self.mail(owner["email"], p["email"], f"{p['co']['name']} and AI code review", body, sent)
                else:
                    mail = None
                if rng.random() >= (yes if sent else no) or k in dealt or self._met(k, t0):
                    continue
                if mail:
                    rt = sent + timedelta(days=rng.uniform(0.3, 3))
                    reply = self.mail(p["email"], owner["email"], "Re: " + mail["payload"]["headers"][2]["value"],
                                      rng.choice(["Yes, happy to talk next week.", "Good timing, we are looking at this now. Send me some times.",
                                                  "Interested. Happy to set up a pilot."]), rt, parent=mail)
                    booked = rt + timedelta(hours=rng.uniform(1, 20))
                else:  # they came back on their own: answered our last email, then booked
                    booked = t0 + timedelta(days=rng.uniform(1, 12))
                    ours = [m for m in self.gmail if "SENT" in m["labelIds"] and m["payload"]["headers"][1]["value"] == p["email"]
                            and int(m["internalDate"]) < booked.timestamp() * 1000]
                    if ours and booked <= NOW:
                        last = max(ours, key=lambda m: int(m["internalDate"]))
                        lt = datetime.fromtimestamp(int(last["internalDate"]) / 1000, UTC)
                        self.rng = random.Random(f"{SEED}:{k}:{kind}")  # its own ids: the play's stream stays as it was
                        self.mail(p["email"], owner["email"], "Re: " + last["payload"]["headers"][2]["value"],
                                  "We have been looking at this again. Happy to find a time.", lt + (booked - lt) / 2, parent=last)
                        self.rng = rng
                if booked <= NOW:
                    x["life"].append(("salesqualifiedlead", booked, "CRM_UI"))
                    self._meeting(p, booked, x["pain"], x["note"], x["contact"], x["life"], booked < PAST_BEFORE)
                    dealt.add(k)
        self.rng = main

    def agents(self):
        """Two more of her AI SDR's agents, logged like the others: the account scorer grades every new lead A/B/C, and
        reply triage classifies each reply, routes it to an owner and drafts the answer. How often each gets it right
        is drawn per lead with the odds split on whether the account went on to meet within 14 days (SCORER_OK,
        TRIAGE_OK): the same joint data as an agent whose misses cost meetings. Own RNG. `truth` holds whether each
        triage class was right, which only the owner's annotation clicks read."""
        main = self.rng
        self.rng = rng = random.Random(SEED + 6)
        cid_of = {e: x["contact"]["id"] for e, x in self.people.items()}
        for e, x in self.people.items():
            c, co = x["contact"], x["p"]["co"]
            t = _dt(c["createdAt"]) + timedelta(minutes=1)
            want = icp_grade(co["engineers"], "2")
            ok = rng.random() < SCORER_OK[0 if self._met(e.split("@")[1], t) else 1]
            got = want if ok else rng.choice([g for g in "ABC" if g != want])
            self.llm_call("account-scorer", t, {"company": co["name"], "engineers": co["engineers"], "tool": co["tool"]},
                          f"{got}: about {co['engineers']} engineers on {co['tool']}", c["id"])
        for m in sorted((m for m in self.gmail if "INBOX" in m["labelIds"]), key=lambda m: int(m["internalDate"])):
            frm = m["payload"]["headers"][0]["value"]
            x = self.people.get(frm)
            if not x:
                continue
            at = datetime.fromtimestamp(int(m["internalDate"]) / 1000, UTC) + timedelta(minutes=2)
            text = base64.urlsafe_b64decode(m["payload"]["body"]["data"] + "==").decode()
            # her rule (what her labels hold): a pricing question is a buying signal, so it is "interested"
            true = "interested" if "pricing" in text.lower() or "?" not in text or "pilot" in text else "question"
            met = 0 if self._met(frm.split("@")[1], at) else 1
            cls = true if rng.random() < TRIAGE_OK["class"][met] else rng.choice([k for k in TRIAGE_CLASSES if k != true])
            owner = x["owner"]["email"]
            route = owner if rng.random() < TRIAGE_OK["route"][met] else rng.choice([o["email"] for o in OWNERS if o["email"] != owner])
            draft = "Thanks for the reply. Happy to walk you through it; here is a link to book a time."
            if rng.random() < TRIAGE_OK["promise"][met]:
                draft += " " + rng.choice(PROMISES).capitalize() + "."
            call = self.llm_call("reply-triage", at, {"reply": text, "from": frm, "account_owner": owner, "classes": list(TRIAGE_CLASSES)},
                                 json.dumps({"class": cls, "route_to": route, "draft": draft}), cid_of[frm])
            self.truth["llm"][call["id"]] = cls == true
        self.rng = main


def _dt(s):
    return datetime.strptime(s, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC)


def files(src):
    """Raw files, path -> text, each in its system's own format."""
    import json
    out = {}
    manifest = {}
    for campaign, rows in src.socio.items():
        lag = SHOWS[campaign][3]
        days = {}  # one export per booth day (Pacific), or one backfill file for a show before the workspace existed
        for r in sorted(rows, key=lambda r: r["First Scan Time"]):
            day = (datetime.strptime(r["First Scan Time"], "%Y-%m-%dT%H:%M:%SZ") - timedelta(hours=8)).date()
            days.setdefault(day.isoformat() if lag else "all", []).append(r)
        for day, part in days.items():
            name = f"{campaign}-{day}.csv"
            buf = io.StringIO()
            w = csv.DictWriter(buf, fieldnames=list(part[0]), lineterminator="\n")
            w.writeheader()
            w.writerows(part)
            out[f"socio/{name}"] = buf.getvalue()
            manifest[name] = iso(datetime.fromisoformat(day).replace(tzinfo=UTC) + timedelta(days=1) + lag) if lag else iso(CONNECTED)
    out["socio/manifest.json"] = json.dumps(manifest, indent=1)
    for c in src.contacts:
        life = c.pop("_life", [])
        c["propertiesWithHistory"] = {"lifecyclestage": [{"value": v, "timestamp": iso(t), "sourceType": s} for v, t, s in life if t <= NOW]}
        c["properties"]["lifecyclestage"] = c["propertiesWithHistory"]["lifecyclestage"][-1]["value"]
        c["updatedAt"] = c["propertiesWithHistory"]["lifecyclestage"][-1]["timestamp"]
    for d in src.deals:
        st = [(v, t) for v, t in d.pop("_stages") if t <= NOW]
        d["propertiesWithHistory"] = {"dealstage": [{"value": v, "timestamp": iso(t), "sourceType": "CRM_UI"} for v, t in st]}
        d["properties"]["dealstage"], d["updatedAt"] = st[-1][0], iso(st[-1][1])
    dump = lambda rows: "\n".join(json.dumps(r, sort_keys=True) for r in rows) + "\n"  # noqa: E731
    out.update({"hubspot/owners.json": json.dumps({"results": OWNERS}, indent=1),
                "hubspot/contacts.json": json.dumps({"results": src.contacts}, indent=1),
                "hubspot/deals.json": json.dumps({"results": src.deals}, indent=1),
                "hubspot/companies.json": json.dumps({"results": src.companies}, indent=1),
                "tools/send_stats.jsonl": dump(src.stats), "tools/signals.jsonl": dump(src.signals),
                "tools/incident_status.jsonl": dump(src.incident_status),
                "gmail/messages.jsonl": dump(src.gmail), "gcal/events.json": json.dumps({"items": src.gcal}, indent=1),
                "recorder/transcripts.jsonl": dump(src.recorder), "segment/tracks.jsonl": dump(src.segment),
                "llm/calls.jsonl": dump([r for r in src.llm if r["created_at"] <= iso(NOW)])})
    return out


def annotate(feedback, truth, at):
    """The simulated owner labels judge verdicts she can check: calls she was on, drafts and research she read.
    Returns click records in the app's own shape. Only rows produced by a model judge are offered to her."""
    clicks = []
    for f in feedback:
        real = truth["calls"].get(f["target_ref"], truth["llm"].get(f["target_ref"]))
        if real is None:
            continue
        clicks.append({"id": "ann_" + sha([f["id"]])[:16], "at": iso(at + timedelta(minutes=7 * len(clicks))),
                       "feedback_id": f["id"], "value": "right" if f["passed"] == real else "wrong", "by": "workspace owner",
                       "note": None if f["passed"] == real else "the judge's read does not match what was said"})
    return clicks

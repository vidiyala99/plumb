"""Real-CRM bugs (briefs/real-data-tryout.md): agent-bridge deals and channels, the leak on slow steps, the unattributed
funnel, team from the deal owner, outlier and currency flags. Small hand-made logs, each number checkable by hand."""
import unittest
from datetime import datetime, timedelta, timezone

from common.canon import iso
from workspace import channels, traces
from workspace.connectors import event

NOW = datetime(2026, 6, 30, 12, tzinfo=timezone.utc)


def draft(name, fields, ref, person, at, system="attio", unit="state"):
    """A completed agent-bridge draft, the way ingest.ts completeDraft stores it (raw.row = the draft)."""
    row = {"event_name": name, "system": system, "source_ref": ref, "person_key": person, "occurred_at": at, "unit": unit, "fields": fields}
    return event(name, fields, system=system, source_ref=ref, unit=unit, raw_row=row, occurred=at, observed=at, person=person)


def crm(action, **f):
    return {"action": action, "text": f.pop("text", action), "stage": f.pop("stage", None), "by": f.pop("by", None),
            "campaign": f.pop("campaign", None), **f}


def readout(events):
    events = sorted(events, key=lambda e: (e["observed_at"], e["id"]))
    trs, _ = traces.build(events, NOW)
    rolls, _ = traces.rollups(events, NOW)
    return trs, rolls, channels.build(events, trs, rolls, NOW)


def ch(out, name):
    return next(c for c in out["channels"] if c["channel"] == name)


T0 = "2026-06-01T10:00:00Z"


class AgentDeals(unittest.TestCase):
    def setUp(self):
        self.evs = [
            draft("crm", crm("contact_created", channel="paid"), "attio:person:1", "ann@acme.io", T0, unit="contact"),
            draft("crm", crm("deal_created", deal="42", amount=12000, currency="USD", stage="proposal", owner_team="East",
                             close_date="2026-06-20T00:00:00Z", by="Sam"), "attio:deal:42", "ann@acme.io", "2026-06-02T10:00:00Z"),
            draft("crm", crm("stage_changed", deal="42", stage="closedwon"), "attio:deal:42:stage:1", "ann@acme.io", "2026-06-10T10:00:00Z"),
            draft("crm", crm("contact_created", channel="paid"), "attio:person:2", "bob@beta.io", T0, unit="contact"),
            draft("crm", crm("deal_created", deal="43", amount=3000, stage="lost"), "attio:deal:43", "bob@beta.io", "2026-06-03T10:00:00Z"),
        ]

    def test_a_draft_deal_is_a_deal_trace_that_counts_in_pipeline_and_won(self):
        trs, rolls, out = readout(self.evs)
        deals = {t["deal"]["id"]: t for t in rolls if t["kind"] == "deal"}
        self.assertEqual(set(deals), {"attio:42", "attio:43"})
        d = deals["attio:42"]
        self.assertEqual((d["outcome"], d["deal"]["amount"], d["deal"]["currency"], d["team"], d["funnel"], d["members"]),
                         ("won", 12000.0, "USD", "East", "paid", ["ann@acme.io"]))
        self.assertEqual(deals["attio:43"]["outcome"], "lost")
        o = ch(out, "paid")["outcome"]
        self.assertEqual((o["leads"], o["deals"], o["won"], o["lost"], o["pipeline_usd"], o["won_usd"]), (2, 2, 1, 1, 15000.0, 12000.0))

    def test_b_a_drafts_channel_sets_the_funnel_and_no_source_is_unattributed(self):
        evs = self.evs + [draft("crm", crm("contact_created"), "attio:person:3", "cat@gamma.io", T0, unit="contact")]
        trs, _, out = readout(evs)
        funnel = {t["person"]: t["funnel"] for t in trs if t["person"]}
        self.assertEqual(funnel, {"ann@acme.io": "paid", "bob@beta.io": "paid", "cat@gamma.io": "unattributed"})
        self.assertEqual(ch(out, "unattributed")["outcome"]["leads"], 1)
        self.assertEqual(ch(out, "inbound")["outcome"]["leads"], 0)

    def test_c_signals_link_deals_from_any_system(self):
        evs = self.evs + [event("signal", {"signal_type": "job_change", "source_tool": "x", "detail": "d"}, system="x", source_ref="x:1",
                                unit="signal", raw_row={"a": 1}, occurred="2026-05-30T00:00:00Z", observed="2026-05-30T00:00:00Z",
                                person=None, account="acme.io")]
        _, _, out = readout(evs)
        s = next(x for x in out["signals"] if x["signal_type"] == "job_change")
        self.assertEqual(s["pipeline_usd"], 12000.0)

    def test_d_an_outlier_deal_is_flagged_never_silently_ranked(self):
        evs = self.evs + [
            draft("crm", crm("contact_created", channel="paid"), "attio:person:9", "big@whale.io", T0, unit="contact"),
            draft("crm", crm("deal_created", deal="99", amount=50_000_000, currency="BRL", stage="won"), "attio:deal:99", "big@whale.io", "2026-06-04T10:00:00Z"),
        ]
        _, _, out = readout(evs)
        c = ch(out, "paid")
        self.assertEqual([(o["deal_id"], o["amount"]) for o in c["outliers"]], [("attio:99", 50_000_000.0)])
        self.assertGreater(c["outliers"][0]["share"], 0.5)
        self.assertEqual(c["outcome"]["currencies"], ["BRL", "USD"])


    def test_e_a_deal_trace_holds_its_people_activity_not_their_other_deals(self):
        evs = self.evs + [draft("crm", crm("deal_created", deal="44", amount=1), "attio:deal:44", "ann@acme.io", "2026-06-05T10:00:00Z"),
                          draft("email", {"action": "sent", "subject": "s", "text": "t", "by": None}, "attio:email:1", "ann@acme.io",
                                "2026-06-04T10:00:00Z", unit="message")]
        events = sorted(evs, key=lambda e: (e["observed_at"], e["id"]))
        _, spans = traces.rollups(events, NOW)
        rolls, _ = traces.rollups(events, NOW)
        d42 = next(t for t in rolls if t["kind"] == "deal" and t["deal"]["id"] == "attio:42")
        shown = {s["event_id"] for s in spans if s["trace_id"] == d42["id"] and s.get("event_id")}
        refs = {e["id"]: e["source"]["source_ref"] for e in events}
        self.assertEqual(sorted(refs[i] for i in shown), ["attio:deal:42", "attio:deal:42:stage:1", "attio:email:1", "attio:person:1"])


class HubSpotTeam(unittest.TestCase):
    def test_a_deal_takes_its_owners_team_not_its_contacts(self):
        contact = {"id": "c1", "createdAt": "2026-06-01T10:00:00.000Z", "properties": {"email": "ann@acme.io", "hs_analytics_source": "PAID_SEARCH"}}
        deal = {"id": "d1", "createdAt": "2026-06-02T10:00:00.000Z", "associations": {"contacts": {"results": [{"id": "c1"}]}},
                "properties": {"dealname": "Acme", "amount": "500", "dealstage": "closedwon", "hubspot_owner_id": "o1"}}
        from workspace.connectors.hubspot import map_records
        evs = map_records([{"id": "o1", "email": "rep@us.io", "teams": [{"name": "East", "primary": True}]}], [contact], [deal])
        _, rolls, _ = readout(evs)
        d = next(t for t in rolls if t["kind"] == "deal")
        self.assertEqual(d["team"], "East")


def lag_leads(lag_days):
    """repro_leak.py's funnel: 20 leads a day for 60 days; lead -> meeting falls from 50% to 10% for leads of the last 25
    days; a lead that converts does so lag_days after it entered."""
    out = []
    for d in range(60, 0, -1):
        start = NOW - timedelta(days=d)
        rate = 0.1 if d <= 25 else 0.5
        for i in range(20):
            stages = [{"stage": "entered", "entered_at": iso(start)}]
            if i < round(20 * rate) and start + timedelta(days=lag_days) <= NOW:
                stages.append({"stage": "meeting", "entered_at": iso(start + timedelta(days=lag_days))})
            out.append({"start": iso(start), "stages": stages, "current_stage": stages[-1]["stage"], "funnel": "paid"})
    return out


def leak(ls):
    met = sum(len(t["stages"]) > 1 for t in ls)
    stages = [{"key": "lead", "label": "Leads", "kind": "leads", "value": len(ls)},
              {"key": "meeting", "label": "Meeting", "kind": "reached", "value": met},
              {"key": "pipeline", "label": "Pipeline $", "kind": "pipeline_usd", "value": 1000.0 * met}]
    week0, base0 = (NOW - timedelta(days=7)).date().isoformat(), (NOW - timedelta(days=35)).date().isoformat()
    return channels._leak("paid", stages[:2], ls, stages, lambda *a: 0, week0, NOW.date().isoformat(), base0, NOW)


class SlowStepLeak(unittest.TestCase):
    def test_a_a_14_day_step_still_shows_its_drop(self):
        for lag in (3, 14):
            r = leak(lag_leads(lag))
            self.assertIsNotNone(r, lag)
            self.assertEqual((r["from"], r["to"], r["cohort_days"]), ("lead", "meeting", lag))
            self.assertLess(r["conv"], r["base_conv"], lag)
            self.assertEqual(r["status"], "ranked", lag)
            hi = (NOW - timedelta(days=lag)).date().isoformat()
            self.assertEqual(r["window"]["week"][1], hi, "the newest matured week ends lag days ago")

    def test_b_no_matured_cohort_says_too_early(self):
        ls = [t for t in lag_leads(14) if t["start"] >= iso(NOW - timedelta(days=10))]
        self.assertIsNone(leak(ls))
        evs = [draft("crm", crm("contact_created", channel="paid"), "attio:person:1", "ann@acme.io", iso(NOW - timedelta(days=2)), unit="contact")]
        _, _, out = readout(evs)
        c = ch(out, "paid")
        self.assertIsNone(c["leak"])
        self.assertTrue(c["leak_note"].startswith("Too early to call"), c["leak_note"])


if __name__ == "__main__":
    unittest.main()


class EventList(unittest.TestCase):
    """briefs/aws-list-readiness.md: an AWS re:Invent lead report plus her HubSpot contacts export, as drafts."""

    def scan(self, ref, person, at, rating):
        f = {"person_name": "Ana Abara", "title": "CTO", "company": "Acorn", "employees": None, "rating": rating, "campaign": "reinvent-2026-booth"}
        return draft("badge_scan", f, ref, person, at, system="reinvent", unit="scan")

    def test_a_hot_at_the_booth_stays_hot_after_a_session_rescan(self):
        evs = [self.scan("reinvent:lead:1", "ana@acorn.io", "2026-06-01T10:00:00Z", None),
               self.scan("reinvent:lead:2", "ana@acorn.io", "2026-06-01T12:00:00Z", "Hot")]
        trs, _, _ = readout(evs)
        self.assertEqual([t["rating"] for t in trs if t["person"]], ["Hot"])

    def test_b_a_drafts_owner_team_is_the_leads_team(self):
        evs = [self.scan("reinvent:lead:1", "ana@acorn.io", T0, None),
               draft("crm", crm("contact_created", by="Jordan", owner_team="Jordan"), "hs:contact:7", "ana@acorn.io", T0, unit="contact"),
               self.scan("reinvent:lead:3", "bo@birch.io", T0, None)]
        trs, _, _ = readout(evs)
        self.assertEqual({t["person"]: t["team"] for t in trs if t["person"]}, {"ana@acorn.io": "Jordan", "bo@birch.io": None})

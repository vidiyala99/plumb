"""The plain-words reference requirements (evals/byo_reference): each canned trace-scope spec, run by the Python engine,
gives exactly the hand-written truth on every lead of the sample log; the grammar edges hold."""
import importlib.util
import json
import unittest
from pathlib import Path

from common.canon import NOW
from common.jsonschema_lite import validate as sv
from workspace import evaluators, generate
from workspace.traces import by_person

REF = Path(__file__).resolve().parents[1] / "evals" / "byo_reference"
_spec = importlib.util.spec_from_file_location("byo_truth", REF / "truth.py")
truth = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(truth)


def engine(spec, leads):
    """{person: passed} for the leads the engine grades now."""
    out = {}
    for p, evs in leads.items():
        row = evaluators.custom_trace("ref_case", "1", spec, evs)
        if row:
            out[p] = row["passed"]
    return out


class TestByoReference(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not (generate.OUT / "log.jsonl").exists():
            generate.run()
        rows = [json.loads(x) for x in (generate.OUT / "log.jsonl").read_text(encoding="utf-8").splitlines() if x.strip()]
        cls.events = [r for r in rows if r["kind"] == "event"]
        cls.leads = by_person(cls.events)
        cls.truth = truth.table(cls.events, NOW)

    def test_every_expressible_case_equals_the_hand_truth_on_every_lead(self):
        cases = [c for c in truth.CASES if c["spec"]]
        self.assertGreaterEqual(len(cases), 12)
        for c in cases:
            with self.subTest(c["id"]):
                got = engine(c["spec"], self.leads)
                self.assertEqual(got, self.truth[c["id"]], c["requirement"])
                self.assertTrue(0 < len(got), "a reference case must grade some leads")

    def test_every_canned_spec_is_valid_shape_b(self):
        schema = json.loads((Path(__file__).resolve().parents[1] / "shape_b" / "schema.json").read_text(encoding="utf-8"))
        for c in truth.CASES:
            if c["spec"]:
                self.assertEqual(sv(c["spec"], {"$ref": "#/$defs/evaluator_spec"}, schema), [], c["id"])
        bad = {**truth.CASES[0]["spec"], "expect": "maybe"}
        self.assertTrue(sv(bad, {"$ref": "#/$defs/evaluator_spec"}, schema))

    def test_results_wait_for_the_window_to_close(self):
        lead = next(evs for evs in self.leads.values() if any(e["event_name"] == "badge_scan" for e in evs))
        spec = {**truth.CASES[0]["spec"], "applies_to": {"lead": []}, "within_h": 1e4 / 2}  # a window that closes after NOW
        sent = [e for e in lead if e["event_name"] == "email" and e["fields"]["action"] == "sent"]
        r = evaluators.custom_trace("ref_case", "1", {**spec, "target": {"event_name": "call", "where": []}}, lead)
        if not any(e["event_name"] == "call" for e in lead):
            self.assertIsNone(r, "no hit and an open window: no result yet")
        self.assertTrue(sent)
        r = evaluators.custom_trace("ref_case", "1", spec, lead)
        self.assertTrue(r["passed"], "a hit inside an open window passes now")

    def test_not_exists_fails_on_the_first_hit_and_names_it(self):
        spec = next(c["spec"] for c in truth.CASES if c["id"] == "r07")
        cold_booked = next(evs for evs in self.leads.values() if evaluators.lead_of(evs)["lead"]["rating"] == "Cold"
                           and any(e["event_name"] == "meeting" and e["fields"]["action"] == "booked" for e in evs))
        r = evaluators.custom_trace("ref_case", "1", spec, cold_booked)
        self.assertFalse(r["passed"])
        self.assertIn("meeting on this lead: yes, meeting ", r["rationale"])
        self.assertEqual(len(r["evidence"]), 2)


if __name__ == "__main__":
    unittest.main()

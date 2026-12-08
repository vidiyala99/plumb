"""The calibration loop (workspace/calibrate.py, briefs/judge-calibration-loop.md): the pure parts, then the loop on the
sample: deterministic, replayed from recorded calls, idempotent, and resumable after a crash at every call.

Run from backend/: python -m unittest tests.test_calibrate
"""
import json
import unittest

from common.canon import NOW, parse
from workspace import calibrate, evaluators, generate
from workspace.generate import CALIBRATED_AT
from workspace.providers import Stub


def before(log):
    """The sample as it stood before the loop ran: no calibration row, no grade by a promoted version."""
    return [r for r in log if r.get("layer") != "calibration" and not (r.get("layer") == "eval" and r["decided_by"]["name"] == "reply_classified"
                                                                        and r["decided_by"]["version"] != "1")]


class Counting(Stub):
    def __init__(self, crash_after=None):
        self.n, self.crash_after = 0, crash_after

    def complete(self, prompt, task=None, temperature=None):
        assert temperature == 0, "every loop call runs at temperature 0"
        if self.crash_after is not None and self.n >= self.crash_after:
            raise RuntimeError("killed")
        self.n += 1
        return super().complete(prompt, task, temperature)


class Pure(unittest.TestCase):
    def test_trigger_needs_20_labels_under_80_percent(self):
        rows = lambda n, k: [{"passed": i < k, "expected": True} for i in range(n)]  # noqa: E731
        self.assertTrue(calibrate.trigger(rows(33, 26)))
        self.assertFalse(calibrate.trigger(rows(19, 0)), "too few labels")
        self.assertFalse(calibrate.trigger(rows(20, 16)), "exactly 80% is trusted")
        self.assertTrue(calibrate.trigger(rows(20, 15)))

    def test_split_is_a_stable_seeded_hash(self):
        ids = [f"ev_{i:020x}" for i in range(400)]
        held = [i for i in ids if calibrate.held_out(i)]
        self.assertEqual(held, [i for i in ids if calibrate.held_out(i)])
        self.assertTrue(120 <= len(held) <= 200, len(held))  # about 40%
        self.assertTrue(calibrate.held_out("ev_093397df62986ec7a2d5"))  # pinned: a change of seed or hash shows here

    def test_gate(self):
        row = lambda e, b, a: {"expected": e, "before": b, "after": a}  # noqa: E731
        ok = [row(True, True, True)] * 9 + [row(True, False, True)]
        self.assertEqual(calibrate.gate(ok)[0], True)  # 9 -> 10 of 10: +10 points
        self.assertEqual(calibrate.gate(ok[:9] + [row(True, True, True)])[0], False)  # no gain
        self.assertIn("wrong that the current version gets right", calibrate.gate(ok + [row(True, True, False)] + [row(True, False, True)] * 3)[1])
        self.assertIn("needs 10", calibrate.gate(ok[:9])[1])
        self.assertEqual(calibrate.gate([row(True, True, True)] * 19 + [row(True, False, True)])[0], True)  # +5 points exactly
        self.assertEqual(calibrate.gate([row(True, True, True)] * 20 + [row(True, False, True)])[0], False)  # +4.8

    def test_labels_carry_to_the_version_that_graded_the_step(self):
        d = lambda i, v, s, p: {"id": i, "layer": "eval", "decided_by": {"name": "j", "version": v}, "target_event": s, "passed": p,  # noqa: E731
                                "rationale": "r"}
        o = lambda i, right, at: {"decision_id": i, "resolved_at": at, "result": {"kind": "review", "right": right}}  # noqa: E731
        decs = [d("a1", "1", "s1", False), d("a2", "2", "s1", True), d("b1", "1", "s2", True)]
        outs = [o("a1", False, "2026-12-01T00:00:00Z"), o("b1", True, "2026-12-01T00:00:00Z")]
        self.assertEqual([(r["span_id"], r["expected"], r["passed"]) for r in calibrate.labelled(decs, outs, "j", "2")], [("s1", True, True)])
        self.assertEqual([(r["span_id"], r["expected"]) for r in calibrate.labelled(decs, outs, "j", "1")], [("s1", True), ("s2", True)])


class Loop(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not (generate.OUT / "log.jsonl").exists():
            generate.run()
        cls.full = generate.read()
        cls.log = before(cls.full)

    def test_the_sample_promotes_reply_classified(self):
        rows = calibrate.run(self.log, Stub(), CALIBRATED_AT, {})
        self.assertEqual([(r["name"], r["promoted"], r["version"]) for r in rows], [("reply_classified", True, "2")])
        self.assertEqual(rows, [r for r in self.full if r.get("layer") == "calibration"], "the sample holds this very row")

    def test_running_twice_gives_identical_bytes_and_replays_every_call(self):
        calls, first = {}, Counting()
        a = calibrate.run(self.log, first, CALIBRATED_AT, calls)
        again = Counting()
        b = calibrate.run(self.log, again, CALIBRATED_AT, calls)
        self.assertEqual(json.dumps(a, sort_keys=True), json.dumps(b, sort_keys=True))
        self.assertGreater(first.n, 0)
        self.assertEqual(again.n, 0, "a rerun replays the recorded calls")
        self.assertEqual(json.dumps(a), json.dumps(calibrate.run(self.log, Stub(), CALIBRATED_AT, {})), "a fresh store decides the same")

    def test_a_stored_attempt_is_not_run_again(self):
        rows = calibrate.run(self.log, Stub(), CALIBRATED_AT, {})
        self.assertEqual(calibrate.run(self.log + rows, Counting(0), CALIBRATED_AT, {}), [])

    def test_killed_after_any_call_a_rerun_ends_the_same(self):
        want = calibrate.run(self.log, Stub(), CALIBRATED_AT, {})
        total = Counting()
        calibrate.run(self.log, total, CALIBRATED_AT, {})
        for k in range(total.n):
            calls = {}
            with self.assertRaises(RuntimeError):
                calibrate.run(self.log, Counting(k), CALIBRATED_AT, calls)
            self.assertEqual(len(calls), k)
            self.assertEqual(calibrate.run(self.log, Stub(), CALIBRATED_AT, calls), want, k)

    def test_the_promoted_version_grades_from_when_it_went_live(self):
        cal = calibrate.promoted(self.full)
        mine = [r for r in self.full if r.get("layer") == "eval" and r["decided_by"]["name"] == "reply_classified"]
        live = parse(cal["reply_classified"][0]["since"])
        steps = {r["id"]: r for r in self.full if r["kind"] == "event"}
        for r in mine:
            seen = parse(steps[r["target_event"]]["observed_at"])
            if r["decided_by"]["version"] == "1":
                self.assertLess(seen, live)
            else:
                self.assertGreaterEqual(parse(r["decided_at"]), live)
                self.assertEqual(r["judge"]["prompt_version"], "v2")
        self.assertEqual(len([r for r in mine if r["decided_by"]["version"] == "2"]), len({r["target_event"] for r in mine}))
        self.assertTrue(all(parse(r["decided_at"]) <= NOW for r in mine))
        self.assertEqual(evaluators.current("reply_classified", cal), "2")

    def test_a_check_below_the_bar_does_not_trigger(self):
        """demo_covered_booth_pain has fewer than 20 labels: no attempt, whatever its agreement."""
        from shape_b.replay import view
        v = view(self.log, CALIBRATED_AT)
        rows = calibrate.labelled(v.decisions, v.outcomes, "demo_covered_booth_pain", "3")
        self.assertLess(len(rows), 20)
        self.assertNotIn("demo_covered_booth_pain", [r["name"] for r in calibrate.run(self.log, Stub(), CALIBRATED_AT, {})])


if __name__ == "__main__":
    unittest.main()

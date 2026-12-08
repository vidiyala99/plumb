"""The sample workspace: built forward from raw records, valid shape B, idempotent, and every count on the read-out
recomputes from rows. Builds once into a temp folder and compares with the committed workspace/out."""
import copy
import json
import re
import shutil
import tempfile
import unittest
from collections import Counter
from pathlib import Path

from common.canon import NOW, content_hash, iso
from common.facts import RULES
from common.resolve import resolve_event_window
from shape_b.validate import validate
from workspace import evaluators, experiment, generate, monitors, readout
from workspace.connectors import CONNECTED, assemble, ingest
from workspace.providers import Stub, judge


class TestWorkspace(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not (generate.OUT / "log.jsonl").exists():  # a clean clone: out/ is generated, not committed
            generate.run()
        cls.out = Path(tempfile.mkdtemp())
        cls.log = generate.run(cls.out)
        cls.ws = json.loads((cls.out / "workspace.json").read_text(encoding="utf-8"))

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.out)

    # ---- the log
    def test_log_is_valid_shape_b(self):
        self.assertEqual(validate(self.log), [])

    def test_committed_output_is_what_generate_writes(self):
        for name in ("log.jsonl", "workspace.json"):
            self.assertEqual((generate.OUT / name).read_text(encoding="utf-8"), (self.out / name).read_text(encoding="utf-8"),
                             f"{name} is stale: rerun python -m workspace.generate")

    def test_reimport_adds_nothing(self):
        self.assertEqual(ingest(self.out / "raw", self.log), self.log)

    def test_evaluators_and_monitors_are_deterministic_and_rerun_adds_nothing(self):
        rows = evaluators.evaluate(self.log, Stub())
        self.assertEqual(rows, evaluators.evaluate(self.log, Stub()))
        self.assertEqual(assemble(self.log, rows + monitors.run(self.log)), self.log)

    def test_nothing_after_now_and_no_backdated_alerts(self):
        self.assertTrue(all(r["observed_at"] <= iso(NOW) for r in self.log))
        alerts = [r for r in self.log if r["kind"] == "decision" and r["layer"] == "stall"]
        self.assertTrue(alerts)
        self.assertTrue(all(r["decided_at"] >= iso(CONNECTED) for r in alerts))

    def test_rejects_an_eval_whose_target_span_is_missing(self):
        d = copy.deepcopy(next(r for r in self.log if r["kind"] == "decision" and r["layer"] == "eval"))
        d.update(target_event="ev_" + "0" * 20, observed_at=iso(NOW), decided_at=iso(NOW), id="dc_" + "1" * 20)
        d["content_hash"] = content_hash(d)
        self.assertTrue(any(e.startswith("evidence_exists:") for e in validate(self.log + [d])))

    def test_no_span_input_holds_a_placeholder(self):
        """A generator key ("repeat"), an unfilled {slot}, or "pain: <key>" is synth leaking into what an agent saw."""
        from workspace.synth import PAINS, TOPICS
        keys = set(PAINS) | set(TOPICS)

        def strings(x):
            if isinstance(x, dict):
                return [s for v in x.values() for s in strings(v)]
            if isinstance(x, list):
                return [s for v in x for s in strings(v)]
            return [x] if isinstance(x, str) else []
        bad = [(r["id"], s) for r in self.log if r["kind"] == "event" and r["event_name"] == "llm"
               for s in strings(r["fields"]["inputs"])
               if s.strip().lower() in keys or re.search(r"\{[a-z_]+\}|\bpain: \w+", s)]
        self.assertEqual(bad, [])

    def test_no_key_in_any_row_or_raw_file(self):
        texts = [(self.out / "log.jsonl").read_text(encoding="utf-8")] + \
                [p.read_text(encoding="utf-8") for p in (self.out / "raw").rglob("*") if p.is_file()]
        for t in texts:
            self.assertIsNone(re.search(r"sk-[A-Za-z0-9]{8,}|api[_-]?key|x-api-key|Bearer ", t, re.I))
        byok = [r["fields"]["byok"] for r in self.log if r["kind"] == "event" and r["event_name"] == "llm" and r["fields"]["byok"]]
        self.assertTrue(byok)
        self.assertTrue(all(set(b) == {"provider", "model", "base_url"} for b in byok))

    # ---- evaluators
    def test_judges_record_model_prompt_and_rationale(self):
        evals = [r for r in self.log if r["kind"] == "decision" and r["layer"] == "eval"]
        for r in evals:
            self.assertTrue(r["rationale"])
            if r["decided_by"]["kind"] == "model":
                self.assertEqual(set(r["judge"]), {"provider", "model", "prompt_id", "prompt_version"})
            else:
                self.assertIsNone(r["judge"])

    def test_llm_failures_are_in_the_data_and_caught(self):
        fails = Counter(f["evaluator"] for f in self.ws["feedback"] if not f["passed"])
        self.assertGreater(fails["grounded_in_inputs"], 0)
        self.assertGreater(fails["persona_match"], 0)
        self.assertTrue(any(s["run_type"] == "llm" and s["status"] == "error" for s in self.ws["spans"]))

    def test_judge_parses_a_real_provider_answer_and_refuses_a_bad_one(self):
        class Fake:
            def __init__(self, text):
                self.text = text

            def complete(self, prompt, task=None):
                return self.text

        self.assertEqual(judge(Fake('{"passed": false, "rationale": "names a Series C"}'), "x", "p", {})["passed"], False)
        for bad in ("not json", '{"passed": "yes", "rationale": "r"}', '{"passed": true}'):
            with self.assertRaises(ValueError):
                judge(Fake(bad), "x", "p", {})

    # ---- the read-out
    def test_workspace_is_a_readout_of_the_log(self):
        self.assertEqual(json.loads(json.dumps(readout.build(self.log))), self.ws)

    def test_every_span_hangs_in_its_own_trace(self):
        spans = {s["id"]: s for s in self.ws["spans"]}
        for t in self.ws["traces"]:
            mine = [s for s in self.ws["spans"] if s["trace_id"] == t["id"]]
            self.assertEqual([s["id"] for s in mine if s["parent_id"] is None], [t["id"]])
            self.assertTrue(all(s["parent_id"] is None or spans[s["parent_id"]]["trace_id"] == t["id"] for s in mine))
        self.assertTrue(any(spans[s["parent_id"]]["run_type"] == "llm" for s in self.ws["spans"]
                            if s["parent_id"] and s["run_type"] == "email"), "a sent email nests under the AI SDR call that drafted it")

    def test_counts_recompute_from_rows(self):
        ws, fb, spans = self.ws, self.ws["feedback"], self.ws["spans"]
        self.assertEqual(ws["meta"]["log_rows"], dict(Counter(r["kind"] for r in self.log)))
        for t in ws["traces"]:
            mine = [s for s in spans if s["trace_id"] == t["id"]]
            self.assertEqual(t["span_count"], len(mine))
            self.assertEqual(t["error_count"], sum(s["status"] == "error" for s in mine if s["parent_id"]))
            self.assertEqual(t["llm_calls"], sum(s["run_type"] == "llm" for s in mine))
        for p in ws["projects"]:
            ts = [t for t in ws["traces"] if t["project"] == p["name"]]
            self.assertEqual(p["traces"], len(ts))
            self.assertEqual(p["spans"], sum(s["trace_id"] in {t["id"] for t in ts} for s in spans))
            self.assertEqual(p["alerts"], sum(a["project"] == p["name"] for a in ws["alerts"]))
            for name, c in p["feedback"].items():
                mine = [f for f in fb if f["project"] == p["name"] and f["evaluator"] == name]
                self.assertEqual((c["runs"], c["passed"]), (len(mine), sum(f["passed"] for f in mine)))
        self.assertEqual(sum(p["traces"] for p in ws["projects"]), len(ws["traces"]))
        for e in ws["evaluators"]:
            mine = [f for f in fb if f["evaluator"] == e["name"]]
            lab = [f for f in mine if f["label"]]
            self.assertEqual((e["runs"], e["passed"], e["labelled"], e["agreed"]),
                             (len(mine), sum(f["passed"] for f in mine), len(lab), sum(f["label"]["right"] for f in lab)))
        for m in ws["monitors"]:
            self.assertEqual(m["fired"], sum(a["monitor"] == m["name"] for a in ws["alerts"]))
        q = ws["annotation_queues"][0]
        items = [f for f in fb if f["id"] in set(q["items"])]
        self.assertEqual((q["pending"], q["labelled"]), (sum(not f["label"] for f in items), sum(bool(f["label"]) for f in items)))
        x = ws["experiments"][0]
        rows, s = x["rows"], x["summary"]
        self.assertEqual((s["leads"], s["base_pass"], s["cand_pass"], s["wins"], s["losses"], s["meetings_14d"]),
                         (len(rows), sum(r["base"]["followup_24h"] for r in rows), sum(r["cand"]["followup_24h"] for r in rows),
                          sum(r["flip"] == "win" for r in rows), sum(r["flip"] == "loss" for r in rows), sum(r["meeting_14d"] for r in rows)))
        self.assertEqual(len(ws["datasets"][0]["examples"]), s["leads"])

    def test_dataset_baseline_matches_the_graders(self):
        """The replay's baseline pass/fail per lead is the followup_24h verdict already in the log for that lead."""
        verdict = {f["id"]: f["passed"] for f in self.ws["feedback"]}
        rows = self.ws["experiments"][0]["rows"]
        self.assertTrue(all(verdict[r["past_decision"]] == r["base"]["followup_24h"] for r in rows))

    def test_experiment_flips_are_what_the_replay_computes(self):
        d = next(r for r in self.log if r["kind"] == "decision" and r["layer"] == "experiment")
        flips = [(r["company"], r["flip"]) for r in experiment.replay(self.log, NOW)["rows"] if r["flip"]]
        self.assertEqual([(f["account_name"], f["direction"]) for f in d["flips"]], flips)
        self.assertEqual(d["resolution"]["rule"]["measure_after_days"], RULES["push"]["within_days"])

    def test_dataset_reference_uses_the_owner_windows(self):
        events = [r for r in self.log if r["kind"] == "event"]
        for x in self.ws["datasets"][0]["examples"]:
            stub = {"decided_at": x["inputs"]["scan_at"], "subject": {"account_ref": x["inputs"]["account"]}}
            self.assertEqual(x["reference"]["meeting_14d"], resolve_event_window(stub, RULES["push"], events, id_field="id")["happened"])
            self.assertEqual(x["reference"]["replied_30d"], resolve_event_window(stub, RULES["drop"], events, id_field="id")["happened"])

    def test_playground_records_the_chosen_provider(self):
        runs = self.ws["playground"]
        self.assertEqual(sorted(r["prompt_version"] for r in runs), ["v1", "v2"])
        self.assertEqual({r["byok"]["provider"] for r in runs}, {"anthropic", "openai-compatible"})
        self.assertTrue(all(r["ran_on"]["provider"] == "stub" for r in runs), "sample runs say they ran on the stub")


if __name__ == "__main__":
    unittest.main()

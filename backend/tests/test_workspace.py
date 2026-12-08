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

from common.canon import NOW, content_hash, iso, parse
from shape_b.validate import validate
from workspace import calibrate, evaluators, generate, monitors, readout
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
        cal = calibrate.promoted(self.log)
        rows = evaluators.evaluate(self.log, Stub(), cal)
        self.assertEqual(rows, evaluators.evaluate(self.log, Stub(), cal))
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
            # her labels carried to the current version: on each step she labelled, does its verdict match hers
            right = {f["span_id"]: f["passed"] == f["label"]["right"] for f in sorted((f for f in mine if f["label"]), key=lambda f: (f["label"]["at"], f["id"]))}
            cur = [f for f in mine if f["version"] == e["version"] and f["span_id"] in right]
            self.assertEqual((e["runs"], e["passed"], e["labelled"], e["agreed"]),
                             (len(mine), sum(f["passed"] for f in mine), len(cur), sum(f["passed"] == right[f["span_id"]] for f in cur)))
        for m in ws["monitors"]:
            self.assertEqual(m["fired"], sum(a["monitor"] == m["name"] for a in ws["alerts"]))
        q = ws["annotation_queues"][0]
        items = [f for f in fb if f["id"] in set(q["items"])]
        self.assertEqual((q["pending"], q["labelled"]), (sum(not f["label"] for f in items), sum(bool(f["label"]) for f in items)))

    def test_no_speed_to_first_email_premise_anywhere(self):
        """Owner 2026-12-07: first-email speed is not a lever. No grader, experiment, fix or field built on it."""
        self.assertNotIn("followup_24h", evaluators.REGISTRY)
        self.assertEqual(self.ws["datasets"], [])
        self.assertFalse([x for x in self.ws["experiments"] if "first email" in (x["name"] + x["rule"]).lower()])
        text = json.dumps(self.ws).lower()
        for bad in ("followup_24h", "first_touch_h", "within 24 h of the scan", "hours to first email", "speed:"):
            self.assertNotIn(bad, text)

    def test_a_signal_ranks_only_past_the_noise(self):
        """Same gate as a warning: >= 3 acted-on accounts converted and |z| >= 3; else watching, no $ figure."""
        ch = self.ws["channels"]
        for s in ch["signals"]:
            b, sig = s["lift_basis"], s["significance"]
            self.assertEqual(sig["n"], b["acted"])
            ranked = b["acted_converted"] >= 3 and sig["significant"] and b["rate_acted"] > b["rate_ignored"]
            self.assertEqual(s["status"], "ranked" if ranked else "watching", s["signal_type"])
            self.assertEqual(s["usd_at_stake"] is None, not ranked)
        job = next(s for s in ch["signals"] if s["signal_type"] == "job_change")
        self.assertEqual((job["status"], job["usd_at_stake"]), ("watching", None))
        ranked = {s["signal_type"] for s in ch["signals"] if s["status"] == "ranked"}
        self.assertEqual(ranked, {"pricing_page_visit"})  # intent surge WORKED on 14 days (experiments) but not on the 30-day cold-account gate
        self.assertEqual({f["basis"]["signal_type"] for f in ch["fixes"] if f["kind"] == "signal"}, ranked)
        self.assertEqual({i["cause"]["signal_type"] for i in self.ws["incidents"] if i["kind"] == "signal"}, ranked)

    def test_a_leak_carries_dollars_only_when_the_step_fell_past_the_noise(self):
        from workspace.channels import RATES
        for c in self.ws["channels"]["channels"]:
            self.assertEqual(c["leak"] is None, c["leak_note"] is not None, c["channel"])  # never silently empty
            if c["leak"] is None:
                continue
            lk, sg = c["leak"], c["leak"]["significance"]
            ranked = sg["z"] is not None and sg["z"] <= -3 and lk["cost"]["conversions"] > 0
            self.assertEqual((lk["status"], sg["significant"], lk["cost"]["pipeline_usd"] is None),
                             ("ranked" if ranked else "watching", ranked, not ranked), c["channel"])
        self.assertEqual({c["channel"] for c in self.ws["channels"]["channels"] if c["leak"] and c["leak"]["status"] == "ranked"},
                         {"inbound", "email_marketing"}, "the sample's signup and open-rate drops; email's newest matured lead week holds")
        for w in self.ws["channels"]["warnings"]:  # an improving rate never warns
            self.assertTrue(w["z"] >= 3 if RATES[w["metric"]][2] == "up" else w["z"] <= -3, w["id"])
            self.assertGreater(w["usd_at_stake"], 0, w["id"])

    def test_experiments_replay_real_leaks_and_take_the_dollar_gate(self):
        exps = self.ws["experiments"]
        self.assertEqual([x["id"] for x in exps], ["ex_pricing_followup", "ex_intent_routing", "ex_activated_trials", "ex_job_change", "ex_hiring_devex"])
        fixes = {f["id"]: f for f in self.ws["channels"]["fixes"]}
        incidents = {i["id"]: i for i in self.ws["incidents"]}
        for x in exps:
            s, rows = x["summary"], x["rows"]
            self.assertEqual((x["row_count"], s["leads"]), (len(rows), len(rows)))
            for arm in ("acted", "ignored"):
                mine = [r for r in rows if r["arm"] == arm]
                self.assertEqual((s[arm]["n"], s[arm]["meetings"]), (len(mine), sum(r["meeting"] for r in mine)), (x["id"], arm))
            self.assertEqual(s["open"], sum(r["arm"] == "open" and r["meeting"] is None for r in rows))
            worked = s["acted"]["meetings"] >= 3 and s["z"] >= 3
            self.assertEqual(x["result"]["status"], "worked" if worked else "running" if s["open"] else "did_not", x["id"])
            self.assertEqual(s["pipeline_usd_delta"] is None, not worked)
            self.assertTrue(0 <= s["p_value"] <= 1)
            self.assertEqual(x["result"]["learned"] is None, x["result"]["status"] == "running")
            if x["result"]["learned"]:  # the words carry the arms' own numbers
                self.assertIn(f'{s["acted"]["meetings"]} of {s["acted"]["n"]} met', x["result"]["learned"])
            self.assertEqual(x["fix"] in fixes, x["fix"] is not None)  # a fix only when it is ranked, and it links back
            if x["fix"]:
                self.assertEqual(fixes[x["fix"]]["experiment"], x["id"])
            if x["incident"] in incidents:  # a monitor that never fired has no incident to link
                self.assertEqual(incidents[x["incident"]]["experiment"], x["id"])
        self.assertTrue(any(x["incident"] in incidents for x in exps))
        self.assertEqual({f["experiment"] for f in fixes.values()} - {None}, {x["id"] for x in exps if x["fix"]})
        self.assertTrue(all(r["at"] < "2026-11-22" for r in exps[3]["rows"]), "a closed test counts only its window")
        pricing = exps[0]["summary"]
        self.assertEqual((pricing["acted"]["n"], pricing["acted"]["meetings"], pricing["ignored"]["n"], pricing["p_value"]), (36, 21, 21, 0.0003))
        self.assertEqual([x["result"]["status"] for x in exps], ["worked", "worked", "running", "did_not", "did_not"])

    def test_evaluator_outcome_is_meetings_after_pass_vs_fail(self):
        for e in self.ws["evaluators"]:
            o = e["outcome"]
            cur = [f for f in self.ws["feedback"] if f["evaluator"] == e["name"] and f["version"] == e["version"]]
            self.assertLessEqual(o["pass"]["n"] + o["fail"]["n"], len(cur), e["name"])  # the current version's results only
            self.assertEqual(o["pipeline_usd_per_100"] is None, not o["significance"]["significant"])
            for side in ("pass", "fail"):
                if o[side]["n"]:
                    self.assertAlmostEqual(o[side]["rate"], o[side]["meetings"] / o[side]["n"], places=4)
        from workspace.experiments import p_value
        self.assertEqual((p_value(0), p_value(1.96), p_value(3)), (1.0, 0.05, 0.0027))

    def test_the_sample_shows_every_kind_of_check(self):
        """Owner 23:49 (a full page on a cold read): checks that predict meetings, one that predicts nothing, one her labels
        disagree with (>= 30 labels, the judge-calibration loop's case), and version history over weeks of steps."""
        evs = {e["name"]: e for e in self.ws["evaluators"]}
        o = lambda n: evs[n]["outcome"]  # noqa: E731
        predicts = {n for n in evs if o(n)["significance"]["significant"] and o(n)["pass"]["rate"] > o(n)["fail"]["rate"]}
        self.assertGreaterEqual(predicts, {"icp_fit", "right_owner"})
        self.assertTrue(any(abs(o(n)["z"]) < 2 and o(n)["pass"]["n"] + o(n)["fail"]["n"] >= 100 for n in evs), "one predicts nothing")
        # the one her labels disagreed with (33 labels, 26 agreed) went through the calibration loop and was promoted
        c = evs["reply_classified"]["calibration"]
        self.assertEqual((c["promoted"], c["from_version"], c["version"], c["labels"]), (True, "1", "2", 33))
        self.assertEqual(next(d for d in self.log if d.get("layer") == "calibration")["labels"], {"n": 33, "agreed": 26})
        self.assertGreaterEqual(c["held_out"], 10)
        self.assertGreaterEqual(100 * (c["after"] - c["before"]), 5 * c["held_out"])
        self.assertEqual([x for x in c["changed"] if not x["right"]], [], "nothing she marked right went wrong")
        self.assertEqual([n for n in evs if evs[n]["labelled"] >= 20 and evs[n]["agreement"] < 0.8], [], "nothing left to calibrate")
        step = {sp["id"]: sp["start"] for sp in self.ws["spans"]}
        for n in evaluators.VERSION_HISTORY:
            fb = [f for f in self.ws["feedback"] if f["evaluator"] == n]
            self.assertEqual({f["version"] for f in fb}, {v for v, _ in evaluators.VERSION_HISTORY[n]})
            days = sorted(step[f["span_id"]] for f in fb)
            self.assertGreaterEqual((parse(days[-1]) - parse(days[0])).days, 42, n)

    def test_accounts_nest_every_lead_with_an_account_and_add_up(self):
        ws, accts = self.ws, self.ws["accounts"]
        rolls = {t["id"]: t for t in ws["rollups"]}
        leads = {t["id"]: t for t in ws["traces"] if t["person"]}
        nested = [p["id"] for a in accts for p in a["people"]]
        self.assertEqual(len(nested), len(set(nested)), "a lead sits in two accounts")
        self.assertEqual(len(accts), sum(t["kind"] == "account" for t in ws["rollups"]))
        deals = [t for t in ws["rollups"] if t["kind"] == "deal"]
        for a in accts:
            t = rolls[a["id"]]
            self.assertEqual((a["account"], a["people_total"], a["last_touch"]), (t["account"], len(a["people"]), t["end"]))
            self.assertEqual({leads[p["id"]]["person"] for p in a["people"]}, set(t["members"]) & {x["person"] for x in leads.values()})
            mine = [d for d in deals if set(d["members"]) & set(t["members"])]
            self.assertEqual(a["pipeline_usd"], round(sum(d["deal"]["amount"] or 0 for d in mine), 2))
            self.assertEqual(a["channels"], sorted({p["funnel"] for p in a["people"]}))
            if a["lost_reason"]:
                self.assertEqual(a["deal_outcome"], "lost")
            if a["incident"]:
                inc = next(i for i in ws["incidents"] if i["id"] == a["incident"]["id"])
                self.assertNotEqual(inc["status"], "resolved")
                self.assertTrue({p["id"] for p in a["people"]} & {x["id"] for x in inc["leads"]})
        self.assertEqual([a["pipeline_usd"] for a in accts], sorted((a["pipeline_usd"] for a in accts), reverse=True))
        self.assertTrue(any(a["incident"] for a in accts) and any(a["deal_outcome"] == "lost" for a in accts))

    def test_playground_records_the_chosen_provider(self):
        runs = self.ws["playground"]
        self.assertEqual(sorted(r["prompt_version"] for r in runs), ["v1", "v2"])
        self.assertEqual({r["byok"]["provider"] for r in runs}, {"anthropic", "openai-compatible"})
        self.assertTrue(all(r["ran_on"]["provider"] == "stub" for r in runs), "sample runs say they ran on the stub")


if __name__ == "__main__":
    unittest.main()

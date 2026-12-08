"""Behaviour tests, run once per shape. Each test builds a row the way a writer would and checks what the store does."""
import copy
import json
import re
import unittest
from datetime import datetime, timedelta, timezone

from common import prototype
from common.canon import NOW, UTC, content_hash, iso, parse, rule_id, sha
from common.facts import RULES
from common.gaps import COLD_BY_DISAGREES, GAPS, gap_for
from common.report import cold_by_disagreements
from shape_a import convert as conv_a, replay as replay_a, validate as val_a
from shape_b import convert as conv_b, replay as replay_b, validate as val_b

FIXTURE_A, FIXTURE_B = conv_a.read(), conv_b.read()


def finish(row):
    row = {k: v for k, v in row.items() if k != "content_hash"}
    return {"id": row.pop("id"), "content_hash": content_hash(row), **row}


class ShapeA:
    name, val, replay = "A", val_a, staticmethod(replay_a.replay)

    @staticmethod
    def store():
        return copy.deepcopy(FIXTURE_A)

    @staticmethod
    def rows(store):
        return store["events"] + store["decisions"]

    @staticmethod
    def append(store, row):
        return val_a.append(store, "decisions" if "kind" in row else "events", row)

    @staticmethod
    def count(store):
        return len(store["events"]) + len(store["decisions"])

    @staticmethod
    def cite(store, event_id):
        ev = next((e for e in store["events"] if e["id"] == event_id), None)
        return {"event_id": event_id, "content_hash": ev["content_hash"] if ev else "sha256:" + "0" * 64}

    @staticmethod
    def is_event(row):
        return "kind" not in row


class ShapeB:
    name, val, replay = "B", val_b, staticmethod(replay_b.replay)

    @staticmethod
    def store():
        return copy.deepcopy(FIXTURE_B)

    @staticmethod
    def rows(store):
        return store

    @staticmethod
    def append(store, row):
        return val_b.append(store, row)

    @staticmethod
    def count(store):
        return len(store)

    @staticmethod
    def cite(store, event_id):
        return event_id

    @staticmethod
    def is_event(row):
        return row.get("kind") == "event"


class Contract:
    """The same behaviour, asked of each shape."""
    S = None

    def setUp(self):
        self.store = self.S.store()

    def decision(self, account="Corvid Health", layer="queue"):
        return next(r for r in self.S.rows(self.store) if r.get("kind") == "decision" and r["layer"] == layer
                    and r.get("subject", {}).get("account_name") == account)

    def past_decision(self, account="Grayline Systems"):
        return self.decision(account)

    def rejects(self, row, rule):
        with self.assertRaises(self.S.val.Rejected) as ctx:
            self.S.append(self.store, row)
        self.assertTrue(any(e.startswith(rule + ":") for e in ctx.exception.args[0]), ctx.exception.args[0])

    def new_decision(self, **change):
        d = copy.deepcopy(self.decision())
        d.update(id="dc_" + sha(["test", change])[:20], observed_at=iso(NOW), decided_at=iso(NOW), **change)
        return finish(d)

    def outcome(self, d, rule, resolved_at):
        return finish({"id": "oc_" + sha(["test", d["id"], resolved_at, rule_id(rule)])[:20], "v": d["v"],
                       "kind": "outcome", "observed_at": iso(NOW + timedelta(days=30)), "decision_id": d["id"],
                       "rule_id": rule_id(rule), "resolved_at": resolved_at,
                       "result": {"kind": "event_window", "happened": False, "right": False, "evidence": []}})

    def correction(self, target, at=NOW, reason="reply came from a different person at the same domain"):
        return finish({"id": "co_" + sha(["test", target, iso(at)])[:20], "v": "a1" if self.S.name == "A" else "b1",
                       "kind": "correction", "observed_at": iso(at), "target_id": target, "cancels": True,
                       "reason": reason, "replacement_id": None, "at": iso(at)})

    # ---- the fixture itself
    def test_fixture_is_valid(self):
        self.assertEqual(self.S.val.validate(self.store), [])

    def test_fixture_is_what_the_converter_writes(self):
        built = (conv_a if self.S.name == "A" else conv_b).build()
        self.assertEqual(json.loads(json.dumps(built)), self.store, "fixture is stale: rerun convert")

    # ---- every on-screen number: equal, or a listed gap that really does not reproduce
    def test_replay_matches_the_page_or_a_listed_gap(self):
        got, want = self.S.replay(), prototype.screen_numbers()
        unexplained = [k for k in want if got.get(k) != want[k] and not gap_for(k)]
        self.assertEqual(unexplained, [], "numbers that differ from the page with no gap listed")
        stale = [k for k in want if gap_for(k) and got.get(k) == want[k]]
        self.assertEqual(stale, [], "listed as a gap but reproduces: remove it from gaps.py")
        used = {p for p, _, _ in GAPS if any(re.search(p, k) for k in want)}
        self.assertEqual(used, {p for p, _, _ in GAPS}, "a gap pattern matches no on-screen number")
        self.assertGreaterEqual(sum(got.get(k) == want[k] for k in want), 254)

    def test_cold_by_from_events_disagrees_only_where_listed(self):
        self.assertEqual(cold_by_disagreements(self.S.replay()), COLD_BY_DISAGREES)

    def test_as_known_on_a_past_date(self):
        # After Platform Summit's verdicts resolved, before DevTools Day's: only 38 scored, current queue not yet made.
        got = self.S.replay(as_of=datetime(2026, 7, 1, tzinfo=UTC))
        self.assertEqual(got["reinvent.record.queue.k_n"][1], 38)
        self.assertEqual(got["reinvent.queue.count"], 0)

    # ---- must REJECT
    def test_rejects_evidence_pointing_at_a_missing_event(self):
        d = self.new_decision()
        d["evidence"] = d["evidence"] + [self.S.cite(self.store, "ev_" + "0" * 20)]
        self.rejects(finish(d), "evidence_exists")

    def test_duplicate_reimport_gets_the_same_id_and_adds_no_row(self):
        old = next(r for r in self.S.rows(self.store) if self.S.is_event(r) and r["event_name"] == "badge_scan")
        again = {k: v for k, v in copy.deepcopy(old).items() if k not in ("id", "content_hash")}
        again["observed_at"] = old["observed_at"]  # the same source record, read again
        again = finish({"id": self.S.val.event_id(again), **again})
        self.assertEqual(again["id"], old["id"])
        before = self.S.count(self.store)
        self.assertEqual(self.S.append(self.store, again), "duplicate")
        self.assertEqual(self.S.count(self.store), before)
        doubled = self.S.store()
        (doubled["events"] if self.S.name == "A" else doubled).append(again)
        self.assertTrue(any(e.startswith("no_duplicate_row:") for e in self.S.val.validate(doubled)))

    def test_rejects_an_edited_decision(self):
        d = copy.deepcopy(self.decision())
        d["verdict"] = "drop"  # same id, new content, hash recomputed so only the edit itself is wrong
        self.rejects(finish(d), "no_edit")

    def test_rejects_an_outcome_dated_before_its_decision(self):
        d = self.decision()
        early = iso(parse(d["decided_at"]) - timedelta(days=1))
        self.rejects(self.outcome(d, d["resolution"]["rule"], early), "outcome_after_decision")

    def test_rejects_an_outcome_judged_by_a_changed_rule(self):
        d = self.decision()  # a Push: right if a meeting within 14 days
        looser = {**d["resolution"]["rule"], "within_days": 30}
        self.rejects(self.outcome(d, looser, d["resolution"]["horizon_at"]), "outcome_rule_matches")

    def test_rejects_a_correction_of_a_row_that_does_not_exist(self):
        self.rejects(self.correction("oc_" + "0" * 20), "correction_target_exists")

    # ---- must ACCEPT
    def test_accepts_a_valid_correction_and_the_record_moves_only_from_then_on(self):
        d = self.past_decision()
        oc = next(r for r in self.S.rows(self.store) if r.get("kind") == "outcome" and r["decision_id"] == d["id"])
        at = NOW + timedelta(hours=1)
        self.assertEqual(self.S.append(self.store, self.correction(oc["id"], at)), "added")
        self.assertEqual(self.S.val.validate(self.store), [])
        self.assertEqual(self.S.replay(self.store, NOW)["reinvent.record.queue.k_n"], [58, 125])
        self.assertEqual(self.S.replay(self.store, at)["reinvent.record.queue.k_n"], [57, 124])

    def test_event_fields_are_typed_per_kind(self):
        old = next(r for r in self.S.rows(self.store) if self.S.is_event(r) and r["event_name"] == "booth_note")
        bad = finish({**copy.deepcopy(old), "fields": {"text": old["fields"]["text"], "mood": "keen"}})
        errs = self.S.val.validate([bad] if self.S.name == "B" else {"events": [bad], "decisions": []})
        self.assertTrue(any("unexpected field mood" in e for e in errs), errs)

    def test_owner_rules_are_frozen_on_every_queue_decision(self):
        qs = [r for r in self.S.rows(self.store) if r.get("kind") == "decision" and r["layer"] == "queue"]
        self.assertEqual({r["resolution"]["rule_id"] for r in qs}, {rule_id(RULES[v]) for v in ("push", "keep", "drop")})


class TestShapeA(Contract, unittest.TestCase):
    S = ShapeA

    def test_rebuilding_the_event_log_keeps_ids_and_shows_drift(self):
        rebuilt = conv_a.rebuild(self.store, unquote_notes, "m2")
        self.assertEqual(val_a.validate(rebuilt), [])
        self.assertEqual([e["id"] for e in rebuilt["events"]], [e["id"] for e in self.store["events"]])
        self.assertEqual(self.S.replay(rebuilt), self.S.replay(self.store))
        cited = sum(len(r["evidence"]) for r in rebuilt["decisions"] if r["kind"] == "decision")
        self.assertEqual(len(val_a.drift(rebuilt)), cited, "every cited event now differs from its pin")
        mixed = {**rebuilt, "events": rebuilt["events"][:-1] + self.store["events"][-1:]}
        self.assertTrue(any(e.startswith("one_mapping_version:") for e in val_a.validate(mixed)))


class TestShapeB(Contract, unittest.TestCase):
    S = ShapeB

    def test_remapping_appends_new_events_and_cancels_the_old(self):
        at = NOW + timedelta(hours=2)
        log = conv_b.remap(self.store, unquote_notes, "m2", at)
        changed = sum(1 for r in self.store if r["kind"] == "event" and unquote_notes(r) != r["fields"])
        self.assertEqual(len(log), len(self.store) + 2 * changed)
        self.assertEqual(log[:len(self.store)], self.store, "nothing above the new rows changed")
        self.assertEqual(val_b.validate(log), [])
        self.assertEqual(self.S.replay(log, at), self.S.replay(self.store, at))
        before = replay_b.view(log, NOW).events
        self.assertTrue(all(e["mapping_version"] == "m1" for e in before), "as known before the remap: old mapping")

    def test_rejects_a_row_that_points_below_itself(self):
        d = self.new_decision()
        later = finish({**copy.deepcopy(next(r for r in self.store if r["kind"] == "event")),
                        "source": {**self.store[0]["source"], "source_ref": "late-row"}})
        later = finish({**later, "id": val_b.event_id(later)})
        d["evidence"] = [later["id"]]
        log = self.store + [finish(d), later]
        self.assertTrue(any(e.startswith("refs_point_backwards:") for e in val_b.validate(log)))

    def test_rejects_a_review_click_on_an_event_window_decision(self):
        d = self.decision()  # a Push, judged by its meeting window, not by a person's click
        at = iso(NOW + timedelta(days=60))
        click = finish({"id": "oc_" + sha(["test-review", d["id"]])[:20], "v": "b1", "kind": "outcome", "observed_at": at,
                        "decision_id": d["id"], "rule_id": d["resolution"]["rule_id"], "resolved_at": at,
                        "result": {"kind": "review", "right": True, "by": "workspace owner", "note": None}})
        self.rejects(click, "outcome_kind_matches_rule")

    def test_rejects_a_backdated_correction(self):
        oc = next(r for r in self.store if r["kind"] == "outcome")
        self.rejects(self.correction(oc["id"], datetime(2026, 6, 30, tzinfo=timezone.utc)), "appended_in_time_order")


def unquote_notes(e):
    """A mapping fix: booth notes lose the quote marks the scanner export wraps them in."""
    if e["event_name"] == "booth_note" and isinstance(e["raw"]["row"], str):
        return {"text": e["raw"]["row"].strip('"')}
    return e["fields"]


if __name__ == "__main__":
    unittest.main()

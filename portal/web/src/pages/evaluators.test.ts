// Run: node portal/web/src/pages/evaluators.test.ts
import assert from "node:assert/strict";
import { nextAction, xpView } from "./evaluators.logic.ts";

const ev = (o: any) => ({ name: "g", version: 1, versions: [{ version: 1, runs: 10, passed: 7 }], labelled: 0, agreed: 0, agreement: 0, ...o });
// below 80% agreement on 5+ labels: the urgent fix comes first, even with results waiting
const a = nextAction(ev({ labelled: 13, agreed: 6, agreement: 6 / 13 }), 4);
assert.equal(a.label, "See 7 wrong"); assert.equal(a.urgent, true);
// fewer than 5 labels is not enough to judge trust: review first
assert.equal(nextAction(ev({ labelled: 3, agreed: 0, agreement: 0 }), 4).label, "Review 4 results");
// nothing waits: show the failures, then plain Open
assert.equal(nextAction(ev({}), 0).label, "See 3 failures");
assert.equal(nextAction(ev({ versions: [{ version: 1, runs: 5, passed: 5 }] }), 0).label, "Open");

const now = new Date("2026-12-08T00:00:00Z");
// the data lane's shape: acted vs ignored arms, a measured status and $
const arm = (n: number, k: number) => ({ n, meetings: k, rate: k / n });
const w = xpView({ id: "x", name: "Email every activated trial", rule: "r", result: { status: "worked" },
  summary: { leads: 70, open: 0, acted: arm(30, 9), ignored: arm(40, 4), meetings_added: 8, pipeline_usd_delta: 41000 } }, now);
assert.equal(w.status, "worked"); assert.equal(w.with!.meetings, 9); assert.equal(w.without!.n, 40); assert.equal(w.usd, 41000); assert.equal(w.est, false);
assert.equal(xpView({ id: "y", name: "n", result: { status: "running" }, summary: { leads: 5, open: 3, acted: arm(1, 0), ignored: arm(1, 0) } }, now).note, "3 leads still inside their 14-day window");
// the older replay shape: an estimate on the same leads, never a measured status
const o = xpView({ id: "z", change: { name: "route", rule: "r" }, resolution: { horizon_at: "2026-12-21T00:00:00Z" }, summary: { leads: 60, meetings_14d: 20, est_meetings_14d: 29 } }, now);
assert.equal(o.status, "running"); assert.equal(o.meetings, 9); assert.equal(o.est, true);
assert.equal(xpView({ id: "z", change: { name: "r" }, summary: { leads: 60, meetings_14d: 20 } }, now).meetings, null);
console.log("ok evaluators.logic");

// the calibration line: tune labels and held-out agreement before -> after; a kept attempt says so
import { learned } from "./evaluators.logic.ts";
const cal = { promoted: true, tune: 21, held_out: 12, before: 10, after: 12, change: "A reply that asks about pricing is a buying signal.", reason: "r",
  changed: [{ span_id: "a", right: true }, { span_id: "b", right: true }] };
assert.equal(learned(cal)!.line, "Learned from 21 of your labels: 83% → 100% agree");
assert.equal(learned(cal)!.fixed, 2);
assert.match(learned(cal)!.gate, /12 of your labels it did not learn from: it agreed on 10 before and 12 after/);
assert.equal(learned({ ...cal, promoted: false, after: 9 })!.line, "Tried a fix from your labels; kept the current one");
assert.equal(learned(null), null);
console.log("ok evaluators.learned");

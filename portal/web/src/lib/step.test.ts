import assert from "node:assert/strict";
import { stepBreakdown, lever, extremes, series, finding, biggest, cadence, type Lead } from "./step.ts";
const L = (stages: [string, string, string | null][], o: Partial<Lead> = {}): Lead => ({ stages: stages.map(([stage, entered_at, left_at]) => ({ stage, entered_at, left_at })),
  deal: null, project: "a", team: "AE", source_tool: "luma", ...o });
const ls = [
  L([["entered", "2026-12-01T00:00:00Z", "2026-12-01T10:00:00Z"], ["email", "2026-12-01T10:00:00Z", "2026-12-02T10:00:00Z"], ["reply", "2026-12-02T10:00:00Z", null]], { project: "b" }),
  L([["entered", "2026-12-01T00:00:00Z", "2026-12-01T02:00:00Z"], ["email", "2026-12-01T02:00:00Z", null]]),
  L([["entered", "2026-12-03T00:00:00Z", "2026-12-03T04:00:00Z"], ["email", "2026-12-03T04:00:00Z", "2026-12-04T00:00:00Z"], ["reply", "2026-12-04T00:00:00Z", "x"]], { deal: {}, project: "b" }),
];
// Contacted (email): 3 reached it; per day by the day they entered email; median lead->email wait of 10h, 2h, 4h = 4h
let b = stepBreakdown(ls, "email", "lead", "reply");
assert.deepEqual(b.perDay, [["2026-12-01", 2], ["2026-12-03", 1]]);
assert.equal(b.medianWaitS, 4 * 3600);
assert.equal(b.waiting, 1); // only the second lead still sits at email
assert.equal(b.wentOn, 2);
assert.deepEqual(b.splits.find(([k]) => k === "project")![1], [{ key: "b", n: 2, on: 2 }, { key: "a", n: 1, on: 0 }]);
assert.equal(b.splits.some(([k]) => k === "team"), false); // one team: no split shown
// first step "lead" is the trace stage "entered"; meeting counts a deal
b = stepBreakdown(ls, "lead", null, "email");
assert.deepEqual(b.perDay, [["2026-12-01", 2], ["2026-12-03", 1]]);
assert.equal(b.medianWaitS, null);
assert.equal(stepBreakdown(ls.slice(2), "reply", "email", "meeting").wentOn, 1);
// even count median averages the middle two
assert.equal(stepBreakdown(ls.slice(0, 2), "email", "lead", null).medianWaitS, 6 * 3600);
// lever: 30% -> 40% of 1,000 delivered = 100 more; 0.05 meetings each = 5 meetings; $20k each = $100k
assert.deepEqual(lever(0.3, 0.4, 1000, 0.05, 20000), { units: 100, meetings: 5, usd: 100000 });
assert.deepEqual(lever(0.5, 0.4, 1000, 0.05, 20000), { units: 0, meetings: 0, usd: 0 }); // already above best: nothing
// extremes ignore groups under 5 leads; need 2+ groups
const ex = extremes([{ key: "a", n: 10, on: 5 }, { key: "b", n: 4, on: 4 }, { key: "c", n: 20, on: 2 }])!;
assert.equal(ex.best.key, "a"); assert.equal(ex.worst.key, "c"); assert.equal(ex.worst.rate, 0.1);
assert.equal(extremes([{ key: "a", n: 10, on: 5 }, { key: "b", n: 4, on: 4 }]), null);
// series: gaps filled with zeros; over 21 days summed by Monday-start week, total kept
assert.deepEqual(series([["2026-12-01", 2], ["2026-12-03", 1]]).map((x) => x.v), [2, 0, 1]);
const w = series([["2026-10-07", 2], ["2026-11-04", 1], ["2026-11-05", 3]]);
assert.equal(w[0].d, "2026-10-05"); assert.equal(w.reduce((a, x) => a + x.v, 0), 6); assert.ok(w.every((x) => x.week));
// finding: the furthest point on the bad side of usual, ranked against all points (email open rate, Dec 1 lowest of 7)
const opens = [["10-20", 0.344], ["10-27", 0.369], ["11-03", 0.37], ["11-10", 0.373], ["11-17", 0.402], ["11-24", 0.341], ["12-01", 0.223]].map(([d, v]) => ({ d: d as string, v: v as number }));
assert.deepEqual(finding(opens, 0.347), { d: "12-01", v: 0.223, of: 7, latest: true });
assert.equal(finding(opens, 0.347, false)!.d, "11-17"); // bounce-like step: higher is worse
assert.equal(finding([{ d: "a", v: 5 }, { d: "b", v: 6 }], 4), null); // nothing under usual: no finding
assert.equal(finding([{ d: "a", v: 1 }], 4), null); // one point ranks against nothing
// biggest: the largest lever wins; no lever worth anything opens nothing in particular
assert.equal(biggest([{ k: "a", usd: 10 }, { k: "b", usd: 30 }, { k: "c", usd: 20 }])!.k, "b");
assert.equal(biggest([{ k: "a", usd: 0 }]), null);
// cadence: weekly sends, last Dec 1 seen on Dec 8 = 7 days ago, next expected Dec 8; duplicates and order ignored
assert.deepEqual(cadence(["2026-12-01", "2026-11-24", "2026-11-17", "2026-11-24"], "2026-12-08"), { last: "2026-12-01", ago: 7, every: 7, next: "2026-12-08" });
assert.deepEqual(cadence(["2026-12-01"], "2026-12-03"), { last: "2026-12-01", ago: 2, every: null, next: null });
assert.equal(cadence([], "2026-12-03"), null);
console.log("25 passed");

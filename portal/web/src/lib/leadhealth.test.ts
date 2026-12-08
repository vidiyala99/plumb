import assert from "node:assert/strict";
import { topChecks } from "./leadhealth.ts";
const L = (...e: string[]) => ({ failing_evaluators: e });
const many = (n: number, ...e: string[]) => Array.from({ length: n }, () => L(...e));
// events sample shape: icp_fit 47/90 dead vs 13/36 replied -> 52% vs 36%, shown
let t = topChecks([...many(47, "icp_fit"), ...many(43)], [...many(13, "icp_fit"), ...many(23)]);
assert.deepEqual(t.map((x) => [x.e, x.a, x.b, x.k]), [["icp_fit", 52, 36, 47]]);
// a gap under 10 points, or under 3 leads, is not shown
assert.equal(topChecks([...many(5, "a"), ...many(5)], [...many(5, "a"), ...many(6)]).length, 0);
assert.equal(topChecks([...many(2, "b"), ...many(3)], many(10)).length, 0);
// a check listed twice on one lead counts once; biggest gap first; at most 2
t = topChecks([L("x", "x"), L("x"), L("x"), ...many(4, "y"), ...many(4, "z"), L()], many(10));
assert.deepEqual(t.map((x) => x.e), ["y", "z"]);
assert.equal(t.length, 2);
assert.deepEqual(topChecks([], many(3, "a")), []);
console.log("5 passed");

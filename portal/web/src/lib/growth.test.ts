import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { lever } from "./step.ts";
import { fromApi } from "./money.ts";
import { overviewGrowth, accountsGrowth, opportunitiesGrowth, incidentsGrowth, experimentsGrowth, evaluatorsGrowth, traceGrowth, sourcesGrowth, type Growth, type Incident, type Trace } from "./growth.ts";

// Real answers from the sample workspace: GET /channels (channels.sample.json) and the rest (growth.sample.json).
const ch = JSON.parse(readFileSync(new URL("./channels.sample.json", import.meta.url), "utf8"));
const s = JSON.parse(readFileSync(new URL("./growth.sample.json", import.meta.url), "utf8"));
const inc: Incident[] = s.incidents.items, traces: Trace[] = s.traces.items;
const empty = { ...ch, channels: [], fixes: [], warnings: [], signals: [] };
const L = (g: Growth) => { assert.ok(g.lever, g.why); assert.ok(g.start, "a lever always has a start"); return g.lever!; };
// no lever: the head is still a finding sentence (never a question), and why says what is missing
const none = (g: Growth, head: RegExp, why?: RegExp) => { assert.equal(g.lever, null); assert.match(g.head, head); assert.doesNotMatch(g.head, /\?$/); if (why) assert.match(g.why!, why); };

// Outcome: every page opens on the same totals, the sum of the channels (80 meetings, $6.01M pipeline).
const all = [overviewGrowth(ch, inc), accountsGrowth(ch, s.accounts.items), opportunitiesGrowth(ch, inc), incidentsGrowth(ch, inc, s.meta.now),
  experimentsGrowth(ch, s.experiments.items), evaluatorsGrowth(ch, s.evaluators.items), traceGrowth(ch, traces[0], traces), sourcesGrowth(ch, s.meta, 3)];
for (const g of all) assert.deepEqual(g.outcome, { meetings: 80, pipelineUsd: 6010000, href: { meetings: "/traces?view=leads&funnel_stage=meeting", pipeline: "/traces?view=deals" } });
for (const g of all) if (g.lever) assert.equal(g.lever.worth.estimate, true);
for (const g of all) assert.doesNotMatch(g.head, /\?$/); // every head is a finding, never the page's question
// starts in plain words: no tool or campaign slug from the API (ai-code-review-q4 on google-ads)
for (const g of all) if (g.start) assert.doesNotMatch(g.start.text, /\b[a-z0-9]+-[a-z0-9-]*\d|google-ads|\bapollo\b/);
assert.deepEqual(overviewGrowth(empty, []).outcome, { meetings: 0, pipelineUsd: 0, href: all[0].outcome.href });

// One $ per problem: a lever on a priced issue shows the Model's $ for it, never a second number.
const model = fromApi(ch, new Date());
const same = (g: Growth, pick: (i: (typeof model.issues)[number]) => boolean) => assert.equal(L(g).worth.usd, Math.round(model.issues.find(pick)!.usd));

// Overview: the same top item as its "Do this now" (model.issues[0], the biggest $ overall): the pricing-page signal,
// $823,341, not paid click-through ($47,749, which stays a line in "Next up").
let l = L(all[0]);
assert.equal(model.issues[0].id, "signal:pricing_page_visit");
same(all[0], (i) => i === model.issues[0]);
assert.deepEqual([all[0].head, all[0].start], [all[2].head, all[2].start]); // one start, whichever of the two she opens
none(overviewGrowth(empty, []), /^Every channel is on its usual rates$/, /past the noise/);

// Accounts: AE wins 3 of 5 closed; SDR West 5 of 15 and SDR East 4 of 10 matching that on their open pipeline
// ($1.924M, $1.367M) is (0.6 - 1/3) x 1,924,000 + (0.6 - 0.4) x 1,367,000 = $786,467 won.
l = L(all[1]);
assert.equal(l.now.value, 0.4); assert.equal(l.best.value, 0.6); assert.match(l.best.label, /^AE: 3 of 5/);
assert.equal(l.worth.usd, Math.round((0.6 - 1 / 3) * 1924000 + 0.2 * 1367000));
assert.deepEqual([all[1].start!.n, all[1].start!.href, all[1].start!.text], [25, "/traces?view=accounts&team=SDR%20West&deals=open", "25 open accounts on SDR West, $1.92M pipeline (wins 33%)"]);
none(accountsGrowth(ch, []), /^No team has enough closed deals/, /5 closed deals/);
// a team under 5 closed deals is never the best, however good its rate
const acc = (team: string, won: number, lost: number, open = 0) => [...Array(won)].map(() => ({ team, deal_outcome: "won" })).concat([...Array(lost)].map(() => ({ team, deal_outcome: "lost" })), [...Array(open)].map(() => ({ team, deal_outcome: "open", pipeline_usd: 1000 }))) as any[];
none(accountsGrowth(ch, [...acc("A", 4, 0), ...acc("B", 2, 8, 3)]), /^No team has enough closed deals/);
assert.equal(L(accountsGrowth(ch, [...acc("A", 4, 1), ...acc("B", 2, 8, 3)])).worth.usd, Math.round((0.8 - 0.2) * 3000));

// Opportunities: the top item overall, pricing-page signal. Ignored accounts converted 2 of 24, acted-on 8 of 15;
// (0.5333 - 0.0833) x 24 = 10.8 conversions x $76,235 = $823,341, and lever() agrees with the API's $.
l = L(all[2]);
same(all[2], (i) => i.usd > 0);
assert.deepEqual([l.now.value, l.best.value, l.worth.meetings, l.worth.usd, all[2].start!.n], [0.0833, 0.5333, 10.8, 823341, 43]);
assert.equal(lever(l.now.value, l.best.value, 24, 1, 76235.29).usd, l.worth.usd);
assert.equal(all[2].start!.text, "Route the 43 unworked accounts to an AE today");
none(opportunitiesGrowth(empty, []), /^Nothing is priced yet$/);
// fewer than 5 acted-on accounts: no best to quote, but the head still states the item and its $, and where to start
const thin = structuredClone(ch); thin.fixes[0].basis.acted = 4;
const tg = opportunitiesGrowth(thin, inc);
none(tg, /^Pricing page visit signals left unworked: \$823k at stake$/, /Too few cases/);
assert.equal(tg.start!.text, "Route the 43 unworked accounts to an AE today");
// an API action's slugs read as names: paid click-through on its own is the top item
const paidOnly = { ...ch, fixes: ch.fixes.filter((f: any) => f.id === "warn:paid:ctr") };
assert.equal(L(opportunitiesGrowth(paidOnly, inc)).now.label, "Click-through rate this week");
assert.equal(opportunitiesGrowth(paidOnly, inc).start!.text, "Check AI code review Q4 on Google Ads for paused or disapproved ad groups");

// Incidents: 1 resolved in the sample, so no usual time to fix; with 5 resolved (median 2 days), the 2 unresolved
// ones older than 2 days are the $ her own pace would have stopped.
// no question: the unresolved $ and the biggest one, its first action as the start
none(all[3], /^6 unresolved incidents put \$1\.19M at stake; the biggest is Pricing page visit signals left unworked \(\$823k\)$/, /^Time to fix needs 5 resolved incidents; 1 so far$/);
assert.deepEqual([all[3].start!.text, all[3].start!.href], ["Route the 43 unworked accounts to an AE today", "/incidents?peek=incident%3Asignal%3Apricing_page_visit"]);
const I = (id: string, status: string, first: string, last: string, usd = 0, lead_count = 0): Incident => ({ id, status, title: id, first_seen: first, last_seen: last, usd_at_stake: usd, channel: null, accounts: 0, lead_count, actions: [] });
const done = [1, 2, 2, 3, 9].map((d, k) => I("r" + k, "resolved", "2026-11-01T00:00:00Z", `2026-11-${String(1 + d).padStart(2, "0")}T00:00:00Z`));
const g = incidentsGrowth(ch, [...done, I("a", "open", "2026-12-01T00:00:00Z", "", 75125, 7), I("b", "regressed", "2026-12-04T00:00:00Z", "", 150250), I("c", "open", "2026-12-06T12:00:00Z", "", 999)], "2026-12-07T00:00:00Z");
l = L(g);
assert.equal(l.best.value, 2); assert.equal(l.now.value, 3); // ages 6, 3, 0.5 days
assert.deepEqual(l.worth, { meetings: 3, usd: 225375, estimate: true }); // a + b, at the blended $75,125 per meeting
assert.deepEqual([g.start!.text, g.start!.n, g.start!.href], ["a, open 6 days", 7, "/incidents?peek=incident%3Aa"]);
none(incidentsGrowth(ch, done, "2026-12-07T00:00:00Z"), /^Every incident is resolved$/);
none(incidentsGrowth(ch, [], "2026-12-07T00:00:00Z"), /^Every incident is resolved$/);

// Experiments: of the 2 that paid past the noise, intent routing paid most. Not acted on 2 of 43 met, acted on
// 10 of 31; the API's 11.87 meetings and $995,181. lever() on the same rates lands within 0.1% of the API's $.
l = L(all[4]);
assert.deepEqual([l.now.value, l.best.value, l.worth.meetings, l.worth.usd, all[4].start!.n], [0.0465, 0.3226, 11.9, 995181, 43]);
// the $ is labelled as the roll-out, and the start does not repeat the headline's name
assert.equal(l.gain, "rolling it out to the 43 leads that did not get it");
assert.equal(all[4].start!.text, "Roll it out to the 43 leads that did not get it");
assert.ok(Math.abs(lever(0.0465, 0.3226, 43, 1, 83840).usd - l.worth.usd) / l.worth.usd < 0.001);
const unpaid = s.experiments.items.filter((x: any) => !x.summary.significance.significant);
none(experimentsGrowth(ch, unpaid), /^No experiment has paid past the noise yet; the closest, .+, has 14 of the 142 acted-on leads it needs$/);
assert.match(experimentsGrowth(ch, unpaid).start!.text, /^Keep .+ running$/);
none(experimentsGrowth(ch, []), /^No experiment has run yet$/);

// Evaluators: of the 2 checks past the noise (icp_fit, right_owner), icp_fit costs most. Failed: 1 of 44 met;
// passed: 41 of 119. (0.3445 - 0.0227) x 44 = 14.2 meetings x $75,125 blended = $1,063,710.
l = L(all[5]);
assert.deepEqual([l.now.value, l.best.value, l.worth.meetings, l.worth.usd, all[5].start!.n], [0.0227, 0.3445, 14.2, 1063710, 44]);
assert.deepEqual([all[5].start!.text, all[5].start!.href], ['Stop or re-route leads failing "icp_fit"', "/traces?view=leads&evaluator_failing=icp_fit"]); // an action
assert.equal(l.gain, "re-routing the failing leads, if they then meet at the passing rate (34%),"); // what the $ assumes
none(evaluatorsGrowth(ch, s.evaluators.items.filter((e: any) => !e.outcome?.significance?.significant)), /^No check's failures line up/, /past the noise/);
none(evaluatorsGrowth(ch, []), /^No check's failures line up/);

// Trace: a google-ads lead at email for 3 days, against the 13 google-ads leads that moved on to reply (median
// 1.7 days at email; 10 of 13 met, so moving it on is worth 0.8 meetings x $75,125).
const T = (id: string, src: string, stages: [string, number][], deal: unknown = null): Trace => ({ id, source_tool: src, current_stage: stages.at(-1)![0], deal, failing_evaluators: [], stages: stages.map(([stage, d]) => ({ stage, wait_s: d * 86400 })) });
const stuck = T("me", "google-ads", [["entered", 0.1], ["email", 3]]);
l = L(traceGrowth(ch, stuck, traces));
const tg3 = traceGrowth(ch, stuck, traces);
l = L(tg3);
assert.deepEqual([l.now.value, l.best.value, l.worth.meetings, l.worth.usd, tg3.start!.n], [3, 1.7, 0.8, Math.round((10 / 13) * 75125), 13]);
assert.equal(tg3.start!.href, "/traces?view=leads&source_tool=google-ads&funnel_stage=reply"); // the Leads view: the start names leads
// entered -> email: the funnel calls the first step "lead", the next one "email"
assert.match(traceGrowth(ch, T("me", "socio", [["entered", 2]]), traces).start!.href, /funnel_stage=email$/);
none(traceGrowth(ch, T("me", "google-ads", [["entered", 1], ["email", 1], ["reply", 1], ["meeting", 1]]), traces), /^This lead reached a meeting$/);
none(traceGrowth(ch, T("me", "google-ads", [["entered", 1]], {}), traces), /^This lead reached a meeting$/); // a deal counts as a meeting
none(traceGrowth(ch, { ...stuck, stages: [] }, traces), /^This lead has no funnel stage yet$/);
// no 5 to compare with: a plain finding against the project's typical time, never "why this lead stalled?"
const nb = { src: "Nowhere", stage: (k: string) => ({ entered: "Entered", email: "First email" })[k] ?? k, typical: { stage: "reply" as const, hours: 66 } };
none(traceGrowth(ch, T("me", "nowhere", [["entered", 2 / 24]]), traces, nb), /^Too new to judge: 2 h at Entered; a typical lead replies in 2 d 18 h$/, /^0 other Nowhere leads moved past Entered; 5 are needed/);
none(traceGrowth(ch, T("me", "nowhere", [["entered", 4]]), traces, nb), /^Past the usual time: 4 d at Entered; a typical lead replies in 2 d 18 h$/);
// sat less than the leads that moved on: too new to call it stalled, so no lever
none(traceGrowth(ch, T("me", "google-ads", [["entered", 0.1], ["email", 1]]), traces, { src: "Google Ads" }), /^Too new to judge: 24 h at email; Google Ads leads that moved on sat 41 h there \(median\)$/);

// Sources: no lever (no expected rows per tool in the API), but a finding: sources connected and the $ not covered,
// with the tool behind the biggest gap as the start (Events, fed by badge scans and Luma: the CSV tile).
none(all[7], /^3 of 6 sources connected; \$1\.94M of pipeline not covered: Events has no source$/, /^4,081 rows in from 16 tools; no spend on Email marketing, Outbound sequences, Events, Inbound and product; no tool data for Events$/);
assert.deepEqual(all[7].start, { text: "Connect a CSV for Events", href: "/sources#csv" });
none(sourcesGrowth(empty, { rows_by_source: {} }, 0), /^0 of 6 sources connected, covering all \$0 of pipeline$/);
assert.equal(sourcesGrowth(empty, { rows_by_source: {} }, 0).start, null);

// Each head is the page headline: the finding with its numbers, never a title or a count.
assert.deepEqual([all[0], all[1], all[2], all[4], all[5]].map((g) => g.head), [
  "Accounts acted on within 7 days converted at 53%, the 24 left alone at 8.3%",
  "AE wins 60% of closed deals (3 of 5); all teams together win 40% (12 of 30)",
  "Accounts acted on within 7 days converted at 53%, the 24 left alone at 8.3%",
  "Route every intent-surge account to an AE within 7 days: leads it was sent to met at 32%, the rest at 4.7%",
  'Leads that failed "icp_fit" met at 2.3%; leads that passed at 34%']);
const named = evaluatorsGrowth(ch, s.evaluators.items.map((e: any) => ({ ...e, title: "Account grade matches your ICP" })));
assert.deepEqual([named.head, named.start!.text], ['Leads that failed "Account grade matches your ICP" met at 2.3%; leads that passed at 34%', 'Stop or re-route leads failing "Account grade matches your ICP"']);
assert.equal(traceGrowth(ch, stuck, traces, { src: "Google Ads", stage: () => "First email" }).head, "This lead has sat 3 days at First email; Google Ads leads that moved on sat 1.7 days (median)");
assert.equal(g.head, "Your open incidents have run 3 days (median); you usually fix one in 2 days");
assert.deepEqual([all[0], all[1], all[2], all[4], all[5]].map((g) => L(g).unit), ["rate", "rate", "rate", "rate", "rate"]);
assert.equal(L(g).unit, "days");

console.log("growth: ok");

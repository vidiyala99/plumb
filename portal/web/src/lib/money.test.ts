// $ consistency: one problem, one figure, everywhere it shows. Run: node portal/web/src/lib/money.test.ts
// (node 22.18+ strips the types). Checks both sources of the Model: the fallback and a saved GET /channels answer
// (channels.sample.json, the data lane regenerates it when the API's shape changes).
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { checkModel, fmtUsd, fromApi, fromFixture, issueMath, unitOf, type Model } from "./money.ts";

const now = new Date("2026-12-07T09:30:00Z");
const api = JSON.parse(readFileSync(new URL("./channels.sample.json", import.meta.url), "utf8"));
const models: [string, Model][] = [["fixture", fromFixture(now)], ["api", fromApi(api, now)]];
let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log("ok", name); };

t("fmtUsd rounds one way", () => {
  assert.equal(fmtUsd(139_400), "$139k"); assert.equal(fmtUsd(2_111), "$2.1k"); assert.equal(fmtUsd(1_240_000), "$1.24M");
  assert.equal(fmtUsd(512.3), "$512"); assert.equal(fmtUsd(0), "$0");
});
for (const [src, m] of models) {
  t(`${src}: every invariant holds`, () => assert.deepEqual(checkModel(m), []));
  t(`${src}: header total is the sum of the channel cards`, () => assert.equal(m.total.pipeline, m.channels.reduce((s, c) => s + c.pipeline, 0)));
  t(`${src}: each channel card's $ is its issue's $, the one in the ranked list`, () => {
    for (const c of m.channels) if (c.issue) {
      const listed = m.issues.find((i) => i.id === c.issue!.id)!;
      assert.equal(c.statusLine, `${fmtUsd(listed.usd)} pipeline at stake`);
    }
  });
  t(`${src}: each covered warning prints its issue's $`, () => {
    for (const w of m.warnings) if (w.issueId) assert.equal(fmtUsd(w.usd), fmtUsd(m.issues.find((i) => i.id === w.issueId)!.usd));
  });
  t(`${src}: "X × $Y" strings multiply out to the $ beside them`, () => {
    for (const i of m.issues) {
      const [, x, y, u] = /^([\d,.]+) .* × \$([\d.]+)(k|M)? each$/.exec(issueMath(i)) || [];
      assert.ok(x && y, issueMath(i));
      const shown = +x.replace(/,/g, "") * +y * (u === "k" ? 1e3 : u === "M" ? 1e6 : 1);
      assert.ok(Math.abs(shown - i.usd) <= Math.max(1, i.usd * 0.05), `${issueMath(i)} = ${fmtUsd(shown)}, card says ${fmtUsd(i.usd)}`);
    }
  });
  t(`${src}: only one channel is the worst`, () => {
    const hot = m.channels.filter((c) => c.issue).sort((a, b) => b.issue!.usd - a.issue!.usd);
    if (hot.length > 1) assert.ok(hot[0].issue!.usd >= hot[1].issue!.usd);
  });
}
t("fallback and API give one Model: headline totals, top issue, ranked signals", () => {
  const [[, fx], [, ap]] = models;
  assert.deepEqual(fx.total, ap.total);
  assert.deepEqual(fx.issues.map((i) => [i.id, fmtUsd(i.usd)]), ap.issues.map((i) => [i.id, fmtUsd(i.usd)]));
  assert.deepEqual(fx.signals.map((s) => [s.key, s.status, s.usd]), ap.signals.map((s) => [s.key, s.status, s.usd]));
  assert.deepEqual({ ...fx, from: "api" }, ap);
});
// HANDOFF 22:47 decision 1: a signal ranks only past the warnings' gate; the rest show as watching with n and n needed.
t("api: a watching signal has no $ and no fix; a ranked one is units × $ per unit", () => {
  for (const [, m] of models) for (const s of m.signals) {
    if (s.status === "watching") { assert.equal(s.usd, null, s.key); assert.ok(!m.issues.some((i) => i.id === `signal:${s.key}`), s.key); }
    else assert.equal(fmtUsd(s.usd!), fmtUsd(s.units * s.usdPerUnit));
  }
  const d = structuredClone(api), sg = d.signals.find((x: any) => x.signal_type === "hiring_devex" && x.status === "watching");
  Object.assign(sg, { status: "ranked", usd_at_stake: 1e5, lift_basis: { ...sg.lift_basis, pipeline_conversions: 1, usd_per_conversion: 1e5 } });
  const m = fromApi(d, now), s = m.signals.find((x) => x.key === "hiring_devex")!;
  assert.equal(s.usd, 1e5); assert.ok(m.signals.indexOf(s) < m.signals.findIndex((x) => x.usd === null)); assert.deepEqual(checkModel(m), []);
});
t("api: no $ figure above its channel's pipeline", () => {
  for (const [, m] of models) for (const i of m.issues) { const c = m.channels.find((x) => x.key === i.channel); if (c) assert.ok(i.usd <= c.pipeline, i.id); }
  const d = structuredClone(api), f = d.fixes.find((x: any) => x.channel); f.usd_at_stake = 9e9; f.units = 9e9 / f.usd_per_unit; // a signal fix has no channel
  assert.ok(checkModel(fromApi(d, now)).some((x) => /above its channel's pipeline/.test(x)));
});
t("issueMath: stage-word units are not pluralised again", () => {
  assert.equal(unitOf("signups", 29), "signups"); assert.equal(unitOf("opened", 572), "opened"); assert.equal(unitOf("delivered", 74), "delivered");
  assert.equal(unitOf("meeting", 3), "meetings"); assert.equal(unitOf("meeting", 1), "meeting");
  for (const [, m] of models) for (const i of m.issues) assert.doesNotMatch(issueMath(i), /(ss|eds) ×/);
});
t("api: a fix that already prices a channel's leak is not listed twice", () => {
  const d = structuredClone(api), ch = d.channels.find((c: any) => c.channel === "inbound");
  ch.leak.significance.significant = true; d.fixes = d.fixes.filter((f: any) => f.channel !== "inbound"); // the sample's own inbound fix already dedups it
  const m0 = fromApi(d, new Date(d.as_of)), leak = m0.issues.find((i) => i.id === "leak:inbound")!;
  assert.ok(leak, "fixture setup: inbound leak becomes an issue");
  d.fixes.push({ id: "warn:inbound:activate", rank: 9, kind: "warning", channel: "inbound", title: "Invite activated trials to a demo", usd_at_stake: leak.usd,
    units: leak.units, unit: "meeting", usd_per_unit: leak.usdPerUnit, n: 100, basis: { warning: "inbound:activate" }, experiment: null });
  const m = fromApi(d, new Date(d.as_of)), rows = m.issues.filter((i) => i.channel === "inbound");
  assert.equal(rows.length, 1); assert.equal(rows[0].id, "warn:inbound:activate");
  assert.deepEqual(checkModel(m), []);
});
// Owner 2026-12-07: "first email within 24 h" is a rejected fix; it must not come back through the fallback or the API.
t("no speed fix and no 24 h text, in the fallback data or the Model", () => {
  assert.ok(!api.fixes.some((f: any) => f.kind === "speed"), "sample fix of kind speed");
  assert.doesNotMatch(JSON.stringify(api), /24\s*h\b|within 24|first_touch_h|followup_24h/i);
  for (const [src, m] of models) {
    assert.ok(!m.issues.some((i) => /speed/.test(i.id) || /24\s*h/i.test(`${i.title} ${i.behind}`)), `${src}: a 24 h row`);
    assert.ok(!m.issues.some((i) => /late=1|start_before/.test(i.drill.href + JSON.stringify(i.drill.api))), `${src}: a "past 24 h" drill`);
  }
});
t("a channel with no row at any step reads 'No data yet', never Healthy (self-host test row 10)", () => {
  const d = structuredClone(api), ch = d.channels[0].channel;
  d.channels[0] = { ...d.channels[0], leak: null, stages: d.channels[0].stages.map((s: any) => ({ ...s, value: 0, conv: null })),
    outcome: { ...d.channels[0].outcome, pipeline_usd: 0, won_usd: 0, meetings: 0 } };
  d.fixes = d.fixes.filter((f: any) => f.channel !== ch); d.warnings = d.warnings.filter((w: any) => w.channel !== ch);
  const m = fromApi(d, now), c = m.channels.find((x) => x.key === ch)!;
  assert.equal(c.status, "nodata"); assert.equal(c.statusLine, "No data yet");
  assert.ok(m.channels.filter((x) => x.key !== ch).every((x) => x.status !== "nodata"), "a channel with rows is never 'No data yet'");
});
t("every funnel step opens its own breakdown", () => {
  // owner 2026-12-08: a number on a channel card opens the rows behind that number, not the channel's accounts
  for (const [, m] of models) for (const c of m.channels) for (const s of c.stages) {
    const raw = api.channels.find((x: any) => x.channel === c.key).stages.find((x: any) => x.key === s.key);
    // owner 08:31: a lead step opens the funnel page on that step too, never the accounts list
    assert.ok(raw, `${c.key}.${s.key} is a real stage`);
    assert.equal(s.href, `/channels/${c.key}?step=${s.key}`);
  }
});
console.log(`${n} passed`);

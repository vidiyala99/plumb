// Accounts page rules. Run: node portal/web/src/lib/accounts.test.ts (node 22.18+ strips the types).
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { filtersOf, filterSample, summary, accountOf, type Account } from "./accounts.ts";

const all: Account[] = JSON.parse(readFileSync(new URL("./accounts.sample.json", import.meta.url), "utf8")).items;
let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log("ok", name); };

t("a drill's params become API params and one removable chip each; at -> stage, late -> alert", () => {
  const { api, chips } = filtersOf(new URLSearchParams("channel=events&at=email&late=1&page=2&peek=incident:x"));
  assert.deepEqual(api, { channel: "events", stage: "email", alert: "any" });
  assert.deepEqual(chips.map((c) => c.key), ["channel", "at", "late"]);
});

t("no first-email speed filter or chip exists", () => {
  const { chips } = filtersOf(new URLSearchParams("late=1"));
  assert.ok(chips.every((c) => !/24|first email/i.test(c.label)));
});

t("demo filtering keeps an account when one lead matches and nests only those leads", () => {
  const { items, skipped } = filterSample(all, { channel: "events" });
  assert.deepEqual(skipped, []);
  assert.ok(items.length > 0 && items.length < all.length);
  for (const a of items) assert.ok(a.people.every((x) => x.funnel === "events"));
  const mixed = all.find((a) => new Set(a.people.map((x) => x.funnel)).size > 1);
  if (mixed) { const kept = items.find((a) => a.id === mixed.id); if (kept) assert.equal(kept.people_total, mixed.people_total); }
});

t("demo filtering names the filters its rows cannot apply", () => {
  assert.deepEqual(filterSample(all, { signal_type: "intent_surge", team: "AE" }).skipped, ["signal_type"]);
});

t("headline: pipeline is every account's deals; $ at stake counts each open incident once", () => {
  const s = summary(all);
  assert.equal(s.pipeline, all.reduce((x, a) => x + a.pipeline_usd, 0));
  assert.equal(s.byOutcome.won.usd + s.byOutcome.open.usd + s.byOutcome.lost.usd, s.pipeline);
  const ids = new Set(all.flatMap((a) => (a.incident ? [a.incident.id] : [])));
  assert.equal(s.incidents.length, ids.size);
  assert.equal(s.incidents.reduce((x, i) => x + i.accounts, 0), all.filter((a) => a.incident).length);
  assert.ok(s.incidents.every((i, k) => !k || s.incidents[k - 1].usd_at_stake >= i.usd_at_stake));
});

t("a trace finds its account by id, nested lead, or domain", () => {
  const a = all[0], p = a.people[0];
  assert.equal(accountOf(all, { id: a.id })?.id, a.id);
  assert.equal(accountOf(all, { id: p.id })?.id, a.id);
  assert.equal(accountOf(all, { id: "tr_none", account: a.account })?.id, a.id);
  assert.equal(accountOf(all, { id: "tr_none", account: "nobody.example" }), null);
});

console.log(`${n} passed`);

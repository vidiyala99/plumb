// Sources page rules. Run: node portal/web/src/lib/sources.test.ts (node 22.18+ strips the types).
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { fromApi, fromFixture, type Model } from "./money.ts";
import { TOOLS, assign, coverage, lead, askOf, bridgePrompt } from "./sources.ts";

const now = new Date("2026-12-07T09:30:00Z");
const api = JSON.parse(readFileSync(new URL("./channels.sample.json", import.meta.url), "utf8"));
const models: [string, Model][] = [["fixture", fromFixture(now)], ["api", fromApi(api, now)]];
let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log("ok", name); };

t("truth rule: HubSpot is the only native connector; every other tile goes through her agent", () => {
  assert.deepEqual(TOOLS.filter((x) => x.how === "key").map((x) => x.key), ["hubspot"]);
});

for (const [src, m] of models) {
  t(`${src}: covered + not covered = all channel pipeline, each channel within its own $`, () => {
    const c = coverage(m);
    assert.ok(Math.abs(c.covered + c.missing - c.total) < 0.01);
    assert.equal(c.total, m.channels.reduce((s, x) => s + x.pipeline, 0));
    for (const ch of c.byChannel) assert.ok(ch.covered >= 0 && ch.covered <= ch.pipeline + 0.01, `${ch.key} over-covered`);
  });
  t(`${src}: every Model source lands on exactly one tile or in "also sending rows"`, () => {
    const { own, other } = assign(m);
    assert.equal([...own.values()].flat().length + other.length, m.sources.length);
  });
}

t("a source with no rows covers nothing", () => {
  const m = fromFixture(now);
  const off: Model = { ...m, sources: m.sources.map((s) => ({ ...s, status: "not_connected" as const })) };
  assert.equal(coverage(off).covered, 0);
});

t("bridge prompt names the tool and the workspace's ingest URL, never a token", () => {
  const p = bridgePrompt({ base: "https://x.example/", ws: "main" }, askOf(TOOLS.find((x) => x.key === "apollo")!));
  assert.match(p, /^Using my Apollo connector/);
  assert.match(p, /https:\/\/x\.example\/v1\/workspaces\/main\/ingest/);
  assert.match(p, /\$PLUMB_TOKEN/);
});

t("rows in but no deal $ yet: the page leads with the rows, never 'nothing yet' (self-host test row 23)", () => {
  const m = fromFixture(now), flat: Model = { ...m, channels: m.channels.map((c) => ({ ...c, pipeline: 0 })) };
  assert.equal(lead(m, 0), "coverage");
  assert.equal(lead(flat, 1800), "rows");
  assert.equal(lead(flat, 0), "none");
});

console.log(`${n} passed`);

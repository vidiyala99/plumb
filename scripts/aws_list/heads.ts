// What each page's growth head says on her list: the portal's own growth.ts run on the API's answers (no browser).
//   node scripts/aws_list/heads.ts <base url> <workspace> <env file with TOKEN_<WS>>      (from companies/lintwise)
import { readFileSync } from "node:fs";
import { overviewGrowth, accountsGrowth, opportunitiesGrowth, incidentsGrowth, experimentsGrowth, evaluatorsGrowth, sourcesGrowth, pc } from "../../portal/web/src/lib/growth.ts";
import { stepBreakdown, extremes, finding, reached } from "../../portal/web/src/lib/step.ts";

const [base, ws, envFile] = process.argv.slice(2);
const key = `TOKEN_${ws.toUpperCase().replace(/-/g, "_")}=`;
const token = readFileSync(envFile, "utf8").split(/\r?\n/).find((l) => l.startsWith(key))!.slice(key.length);
const get = async (p: string) => {
  const r = await fetch(`${base}/v1/workspaces/${ws}${p}`, { headers: { authorization: `Bearer ${token}` } });
  if (!r.ok) throw new Error(`${p}: ${r.status} ${await r.text()}`);
  return r.json();
};
const all = async (p: string) => {
  const out: any[] = [];
  for (let page = 1; ; page++) {
    const r = await get(`${p}${p.includes("?") ? "&" : "?"}page=${page}&page_size=100`);
    out.push(...r.items);
    if (page >= r.total_pages) return out;
  }
};
const items = (r: any) => r.items ?? r;
const [ch, inc, acc, xps, evs, meta] = await Promise.all([get("/channels"), get("/incidents").then(items), all("/accounts"),
  get("/experiments").then(items), get("/evaluators").then(items), get("/meta")]);
const now = new Date().toISOString();
const heads = { overview: overviewGrowth(ch, inc), accounts: accountsGrowth(ch, acc), opportunities: opportunitiesGrowth(ch, inc),
  incidents: incidentsGrowth(ch, inc, now), experiments: experimentsGrowth(ch, xps), evaluators: evaluatorsGrowth(ch, evs), sources: sourcesGrowth(ch, meta) };
for (const [page, g] of Object.entries(heads))
  console.log(`${page}: ${g.question} | outcome ${g.outcome.meetings} meetings, $${g.outcome.pipelineUsd} | ${g.lever ? g.lever.head : "no lever: " + g.why}`);

// Events funnel step pages (pages/Sends.tsx leadModel): the split whose best and worst groups are furthest apart, and
// its finding. Mirrors pickOf and the head sentence there; the page itself is not read (another lane owns it).
const ev = ch.channels.find((c: any) => c.channel === "events");
const leads = await all("/traces?channel=events");
const steps = ev.stages.filter((s: any) => ["leads", "reached"].includes(s.kind));
for (let i = 0; i < steps.length - 1; i++) {
  const st = steps[i], next = steps[i + 1], fs = (k: string) => k;
  const b = stepBreakdown(leads.filter((t: any) => reached(t, fs(st.key))), fs(st.key), i ? fs(steps[i - 1].key) : null, fs(next.key));
  const went = b.wentOn / (st.value || 1);
  const pick = b.splits.map(([k, rs]) => ({ k, rs, ex: extremes(rs) })).filter((x) => x.ex)
    .sort((x, y) => (y.ex!.best.rate - y.ex!.worst.rate) - (x.ex!.best.rate - x.ex!.worst.rate))[0];
  const f = pick && finding(pick.rs.filter((r) => r.n >= 5).map((r) => ({ d: r.key, v: r.on / r.n })), went);
  const groups = pick ? pick.rs.filter((r) => r.n >= 5).map((r) => `${r.key} ${r.on}/${r.n}`).join(", ") : "";
  console.log(`events step ${st.label} -> ${next.label}: ${b.wentOn} of ${st.value} went on (${pc(went)})` +
    (f ? ` | head: leads from ${f.d} went on at ${pc(f.v)}, lowest of ${f.of} (${pick!.k}: ${groups})` : " | no split finding"));
}

// The one $ selector for the Overview and the home (design critique 2026-12-07, systemic fix 1). Every dollar the
// pages print comes from a Model built here, and every $ string from fmtUsd. A problem has one id and one $: a channel
// card, "Do this now", the warnings list and the home all read the same Issue. Two sources feed the same Model:
// fromApi (GET /channels, every $ = units x usd_per_unit as returned) and fromFixture (the same adapter on the saved
// sample answer channels.sample.json, the fallback when the API does not answer). Swapping the source is one call in lib/model.ts.
// Pure: no DOM, no fetch, so money.test.ts runs it under plain node.
import sample from "./channels.sample.json" with { type: "json" };

// ---------- formatters (the only ones) ----------
export function fmtUsd(x: number): string {
  const a = Math.abs(x), s = x < 0 ? "-" : "";
  if (a >= 1e6) return `${s}$${(a / 1e6).toFixed(2)}M`;
  if (a >= 1e4) return `${s}$${Math.round(a / 1e3)}k`;
  if (a >= 1e3) return `${s}$${(Math.round(a / 100) / 10).toString()}k`;
  return `${s}$${Math.round(a)}`;
}
// Counts are whole; small fractional counts (meetings at stake) keep enough digits that "X × $Y" multiplies out.
export const fmtNum = (x: number) => !(x % 1) || Math.abs(x) >= 10 ? Math.round(x).toLocaleString("en-US")
  : (Math.round(x * (Math.abs(x) < 1 ? 100 : 10)) / (Math.abs(x) < 1 ? 100 : 10)).toString();
export const fmtPct = (r: number) => `${Math.round(r * 1000) / 10}%`;

// ---------- the model ----------
export type Drill = { href: string; api: Record<string, string> }; // href: the Traces page; api: the same filter for GET /traces
export type Stage = { key: string; label: string; n: number; conv: number | null; caveat: string | null; href: string };
// Where a funnel step's number opens: a tool count (kind agg) opens the campaign-by-day breakdown it sums, a lead step
// opens the leads that reached it (GET /traces funnel_stage, api/openapi.yaml /channels).
// Every funnel step opens the channel's funnel page on that step (pages/Sends.tsx): a tool count's campaign-by-day split,
// or for a lead step its arrivals, timing, who waits there and where they come from (owner 2026-12-08 08:31).
export const stageHref = (channel: string, s: { key: string; kind: string }) =>
  `/channels/${encodeURIComponent(channel)}?step=${encodeURIComponent(s.key)}`;
export type Status = "nodata" | "leaking" | "warning" | "watch" | "healthy";
export type Leak = { from: string; to: string; rate: number; base: number; meetings: number; usd: number; significant: boolean; note: string | null; drill: Drill & { label: string } };
export type Issue = { id: string; title: string; channel: string | null; usd: number; units: number; unit: string; usdPerUnit: number; behind: string; drill: Drill; replay: string | null };
export type Channel = {
  key: string; label: string; tools: string[]; stages: Stage[]; pipeline: number; won: number; meetings: number; spend: number | null;
  leak: Leak | null; status: Status; statusLine: string; issue: Issue | null; drill: Drill;
};
export type Warning = { id: string; title: string; channel: string; now: number; base: number; n: number; usd: number; issueId: string | null; firstSeen: string | null; drill: Drill };
// A signal is "ranked" only past the warnings' gate (>= 3 acted-on cold accounts converted, |z| >= 3); then usd = units
// (pipeline conversions) x usdPerUnit. "watching" has no $: n cold accounts acted on so far, needed = n at which it would rank.
export type Signal = { key: string; label: string; tool: string; fired: number; acted: number; untouched: number; status: "ranked" | "watching";
  usd: number | null; units: number; usdPerUnit: number; n: number; needed: number | null; smallSample: boolean; hot: boolean; drill: Drill };
export type Source = { key: string; tool: string; feeds: string; status: "connected" | "via_agent" | "not_connected"; rows: number | null; lastSync: string | null; channels: { channel: string; share: number }[]; drill: Drill };
export type Model = { from: "api" | "fixture"; asOf: string | null; channels: Channel[]; issues: Issue[]; warnings: Warning[]; signals: Signal[]; sources: Source[]; total: { pipeline: number; won: number } };

// "X x $Y" for an issue: the inputs its $ is made of, printed next to it.
// Units arrive as nouns ("meeting") or as stage words already counting people ("signups", "opened", "delivered").
export const unitOf = (unit: string, n: number) => n === 1 || /(s|ed)$/.test(unit) ? unit : unit + "s";
export const issueMath = (i: Issue) => `${fmtNum(i.units)} ${unitOf(i.unit, i.units)} × ${fmtUsd(i.usdPerUnit)} each`;

// The shared tail of both adapters: rank issues by $, give each channel its top issue, a status and a status line.
function finish(m: Omit<Model, "issues" | "channels"> & { issues: Issue[]; channels: Omit<Channel, "status" | "statusLine" | "issue">[] }): Model {
  // A ranked fix on the same channel already prices this leak (the API ranks warnings that sit on the leak step), so the
  // derived leak:<channel> row would show the same $ twice.
  // shortcut: "same cause" is read as same channel and the same $ within 2%; match on the stage once fixes name it.
  const dup = (l: Issue) => l.id.startsWith("leak:") && m.issues.some((o) => o !== l && !o.id.startsWith("leak:") && o.channel === l.channel && Math.abs(o.usd - l.usd) <= 0.02 * l.usd);
  const issues = m.issues.filter((i) => !dup(i)).sort((a, b) => b.usd - a.usd);
  const channels = m.channels.map((c) => {
    const issue = issues.find((i) => i.channel === c.key && i.usd > 0) || null;
    const warns = m.warnings.filter((w) => w.channel === c.key);
    const dip = c.leak && c.leak.rate < c.leak.base * 0.95;
    // "Leaking" only for a funnel step measurably below its baseline; a priced fix or a warning elsewhere is "At risk".
    // No row at any step and no $: nothing to judge, so never "Healthy".
    const empty = !c.pipeline && c.stages.every((s) => !s.n);
    const status: Status = empty ? "nodata" : c.leak?.significant && dip ? "leaking" : issue || warns.length ? "warning" : dip ? "watch" : "healthy";
    const statusLine = empty ? "No data yet" : issue ? `${fmtUsd(issue.usd)} pipeline at stake` : warns.length ? `${warns[0].title}, no $ measured yet`
      : dip ? (c.leak!.note || "Below its usual rate, too few leads to call it") : "On its usual rates";
    return { ...c, issue, status, statusLine };
  });
  return { ...m, issues, channels };
}

// Issue lines in a GTM person's words (owner 23:45, cut jargon): the sample size and the per-signal math stay in
// issueMath and the details, never in the line itself.
const hot = (n: number) => `${fmtNum(n)} hot accounts nobody followed up`;
const label = (k: string) => k.replace(/_/g, " ").replace(/^./, (x) => x.toUpperCase());

// ---------- GET /channels ----------
const STAGE_MONEY = new Set(["pipeline_usd", "won_usd"]);
const METRIC: Record<string, string> = { open_rate: "Open rate", bounce_rate: "Bounce rate", ctr: "Click-through rate", spam_rate: "Spam rate", unsub_rate: "Unsubscribe rate", positive_rate: "Positive reply rate", signup_rate: "Signup rate", reply_rate: "Reply rate" };
const SIGNAL: Record<string, string> = { pricing_page_visit: "Pricing page visit", email_click: "Email click", job_change: "Job change", intent_surge: "Intent surge", hiring_devex: "Hiring for DevEx", product_signup: "Product signup" };
const TOOL: Record<string, string> = { "hubspot-web": "HubSpot (site)", "hubspot-marketing": "HubSpot (email)", "sales-navigator": "Sales Navigator", bombora: "Bombora", apollo: "Apollo" };
// GET /traces takes `stage`; the Traces page spells the current stage `at` and maps it back.
export function tracesHref(api: Record<string, string>) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(api)) if (k === "stage") q.set("at", v); else if (k !== "start_before") q.set(k, v);
  if (api.start_before) q.set("late", "1");
  return `/traces?${q}`;
}
const drillOf = (api: Record<string, string>): Drill => ({ href: tracesHref(api), api });

export function fromApi(d: any, now: Date): Model {
  const issues: Issue[] = [], warnings: Warning[] = [];
  const fixDrill = (f: any): Drill =>
    // A signal fix is about the accounts nobody followed up: the Accounts incident sheet lists exactly those (the
    // signal_type filter alone also returns accounts already worked and won). api stays the fired set, for counts.
    f.kind === "signal" ? { href: "/traces?peek=" + encodeURIComponent("incident:signal:" + f.basis.signal_type), api: { signal_type: f.basis.signal_type } }
      : f.kind === "warning" ? drillOf({ warning: f.basis.warning })
        : drillOf(f.channel ? { channel: f.channel } : {});
  // The owner rejected the "first email within 24 h" fix (kind speed, 2026-12-07); an API that still sends it is not shown.
  for (const f of d.fixes.filter((x: any) => x.kind !== "speed")) issues.push({ id: f.id, title: f.title, channel: f.channel, usd: f.usd_at_stake, units: f.units, unit: f.unit, usdPerUnit: f.usd_per_unit,
    behind: f.kind === "signal" ? hot(f.n) : `${fmtNum(f.units)} fewer ${f.unit} than the 4-week rate`,
    drill: fixDrill(f), replay: f.experiment ?? null });
  for (const w of d.warnings) {
    const up = w.now > w.base, fix = issues.find((i) => i.id === `warn:${w.id}`);
    warnings.push({ id: w.id, title: `${METRIC[w.metric] || label(w.metric)} ${up ? "up" : "down"}`, channel: w.channel, now: w.now, base: w.base, n: w.n_now,
      usd: fix ? fix.usd : w.usd_at_stake, issueId: fix ? fix.id : null, firstSeen: null, drill: drillOf({ warning: w.id }) });
  }
  // "Unattributed" is where rows with no known source land; with no rows there is nothing to show and nothing to connect.
  const channels = d.channels.filter((c: any) => c.channel !== "unattributed" || c.stages.some((s: any) => s.value) || c.outcome?.pipeline_usd)
    .map((c: any) => {
    const st: Stage[] = c.stages.filter((s: any) => !STAGE_MONEY.has(s.kind) && s.key !== "spend_usd")
      .map((s: any, i: number) => ({ key: s.key, label: s.label, n: s.value, conv: i ? s.conv ?? null : null, caveat: s.reliability, href: stageHref(c.channel, s) }));
    const name = (k: string) => st.find((s) => s.key === k)?.label || label(k);
    const l = c.leak, sig = l?.significance;
    const act = l?.actions?.find((a: any) => a.kind === "drill");
    const leak: Leak | null = l && {
      from: name(l.from), to: name(l.to), rate: l.conv, base: l.base_conv, meetings: l.cost.meetings, usd: l.cost.pipeline_usd, significant: !!sig?.significant,
      note: sig && !sig.significant ? `Below its usual rate on ${fmtNum(sig.n)} lead${sig.n === 1 ? "" : "s"}${sig.needed ? `; needs ${fmtNum(sig.needed)} to call it` : ""}` : null,
      drill: { ...drillOf(act?.params || { channel: c.channel }), label: act?.text || `Open the ${c.label} leads` },
    };
    if (leak?.significant && leak.usd > 0) issues.push({ id: `leak:${c.channel}`, title: leak.drill.label, channel: c.channel, usd: leak.usd,
      units: l.cost.conversions * l.cost.meetings_per_conversion, unit: "meeting", // cost.meetings is rounded; this multiplies out to the $
      usdPerUnit: l.cost.usd_per_meeting, behind: `${leak.from} to ${leak.to} at ${fmtPct(leak.rate)}, usually ${fmtPct(leak.base)} (4-week)`, drill: leak.drill, replay: null });
    return { key: c.channel, label: c.label, tools: c.tools, stages: st, pipeline: c.outcome.pipeline_usd, won: c.outcome.won_usd, meetings: c.outcome.meetings,
      spend: c.outcome.spend_usd, leak, drill: drillOf({ channel: c.channel }) };
  });
  const tools = new Map<string, Source>();
  for (const c of d.channels) for (const t of c.tools) {
    const s: Source = tools.get(t) || { key: t, tool: t, feeds: "", status: c.has_tool_data ? "connected" : "not_connected", rows: null, lastSync: null, channels: [], drill: drillOf({ channel: c.channel }) };
    s.channels.push({ channel: c.channel, share: 1 / c.tools.length });
    s.feeds = s.channels.map((x) => channels.find((y: any) => y.key === x.channel)!.label).join(", ");
    tools.set(t, s);
  }
  const signals: Signal[] = d.signals.map((s: any) => ({ key: s.signal_type, label: SIGNAL[s.signal_type] || label(s.signal_type), tool: TOOL[s.tools[0]] || s.tools[0] || "",
    fired: s.fired, acted: s.acted, untouched: s.ignored, status: s.status, usd: s.status === "ranked" ? s.usd_at_stake : null,
    units: s.lift_basis.pipeline_conversions, usdPerUnit: s.lift_basis.usd_per_conversion, n: s.significance.n, needed: s.significance.needed ?? null,
    smallSample: !!s.small_sample, hot: s.status === "ranked" && s.act_rate < 0.3, drill: drillOf({ signal_type: s.signal_type }) }));
  return finish({ from: "api", asOf: d.as_of, channels, issues, warnings, signals: signals.sort((a, b) => (b.usd ?? -1) - (a.usd ?? -1)), sources: [...tools.values()],
    total: { pipeline: channels.reduce((n: number, c: any) => n + c.pipeline, 0), won: channels.reduce((n: number, c: any) => n + c.won, 0) } });
}

// ---------- the fallback ----------
// When GET /channels does not answer, the page reads the saved sample answer through the same adapter, so the fallback
// carries the API's math (significance-gated signals, no 24 h fix) and cannot drift from it. The data lane regenerates
// channels.sample.json; nothing here needs a re-run.
export const fromFixture = (now: Date): Model => ({ ...fromApi(sample, now), from: "fixture" });

// ---------- the invariants money.test.ts checks (also asserted in dev) ----------
export function checkModel(m: Model): string[] {
  const bad: string[] = [];
  const near = (a: number, b: number) => fmtUsd(a) === fmtUsd(b) || Math.abs(a - b) <= Math.max(1, Math.abs(b) * 0.005);
  if (m.total.pipeline !== m.channels.reduce((n, c) => n + c.pipeline, 0)) bad.push("total pipeline != sum of channels");
  for (let i = 1; i < m.issues.length; i++) if (m.issues[i].usd > m.issues[i - 1].usd) bad.push("issues not ranked by $");
  for (const i of m.issues) if (!near(i.units * i.usdPerUnit, i.usd)) bad.push(`issue ${i.id}: ${fmtNum(i.units)} x ${fmtUsd(i.usdPerUnit)} != ${fmtUsd(i.usd)}`);
  for (const c of m.channels) if (c.issue && c.issue !== m.issues.find((i) => i.id === c.issue!.id)) bad.push(`channel ${c.key}: issue is a copy`);
  for (const w of m.warnings) if (w.issueId && w.usd !== m.issues.find((i) => i.id === w.issueId)?.usd) bad.push(`warning ${w.id}: $ differs from its issue`);
  for (const s of m.signals) if (s.status === "ranked" ? s.usd === null || !near(s.units * s.usdPerUnit, s.usd) : s.usd !== null) bad.push(`signal ${s.key} (${s.status}): ${fmtNum(s.units)} x ${fmtUsd(s.usdPerUnit)} vs ${s.usd}`);
  for (const i of m.issues) { const c = m.channels.find((x) => x.key === i.channel); if (c && i.usd > c.pipeline) bad.push(`issue ${i.id}: ${fmtUsd(i.usd)} above its channel's pipeline ${fmtUsd(c.pipeline)}`); }
  const ids = m.issues.map((i) => i.id);
  if (new Set(ids).size !== ids.length) bad.push("duplicate issue id");
  return bad;
}

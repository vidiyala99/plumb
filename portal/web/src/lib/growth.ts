// The growth head every page opens on (briefs/growth-levers-math.md, growth-head-all-pages.md). One shape for every
// page: the finding as a sentence (the headline, never a question), the outcome (meetings, pipeline $), one place to
// start (one page, one start), and a lever (where it stands, her own best, what matching it is worth) when the data
// supports one; with no lever, `why` says why in one short line. Pure: no DOM, no fetch, so growth.test.ts runs
// it under plain node on the API's own answers (channels.sample.json, growth.sample.json).
// One $ per problem (lib/money.ts): a lever on a priced issue reuses the Model's $, never recomputes it; lever() from
// lib/step.ts prices only what the API does not.
import { lever, extremes } from "./step.ts";
import { fromApi, fmtNum, fmtUsd, tracesHref, type Issue, type Model } from "./money.ts";
import { TOOLS, coverage } from "./sources.ts";
import { plain } from "./names.ts";

type Href = string; // an in-app link to the exact rows behind a number
export type Start = { text: string; href: Href; n?: number };
export type Lever = {
  unit: "rate" | "days"; // what now.value and best.value are
  now: { label: string; value: number; href: Href };
  best: { label: string; value: number; href: Href };
  worth: { meetings: number; usd: number; estimate: true };
  gain?: string; // what earns the worth, when not "matching the lever below": the head says "<gain> adds about ..."
};
export type Growth = {
  head: string; // the finding as a sentence with its number: the page's headline
  outcome: { meetings: number; pipelineUsd: number; href: { meetings: Href; pipeline: Href } };
  start: Start | null; // the page's one starting point; a lever always has one
  lever: Lever | null;
  why?: string;
};

// ---------- API answers (api/openapi.yaml; only the fields read here) ----------
type Sig = { significant: boolean; n: number; needed: number | null } | null;
type ChLeak = { from: string; to: string; conv: number; base_conv: number; cost: { meetings: number }; actions?: { kind: string; text: string; params: Record<string, string> | null; n: number | null }[] };
type ChRow = { channel: string; label: string; has_tool_data?: boolean; tools: string[]; outcome: { leads: number; meetings: number; pipeline_usd: number; spend_usd: number | null }; leak: ChLeak | null };
type Fix = { id: string; basis: Record<string, any> };
type Warn = { id: string; now: number; base: number; n_base: number };
export type Channels = { channels: ChRow[]; fixes: Fix[]; warnings: Warn[]; [k: string]: unknown }; // GET /channels
export type Incident = { id: string; status: string; title: string; first_seen: string; last_seen: string; usd_at_stake: number; channel: string | null; accounts: number; lead_count: number; actions: string[] };
export type Account = { id: string; name: string; team: string | null; pipeline_usd: number; won_usd: number; deal_outcome: "won" | "open" | "lost" | null };
type Arm = { n: number; meetings: number; rate: number };
export type Experiment = { id: string; name: string; summary: { acted: Arm; ignored: Arm; significance: Sig; meetings_added: number | null; pipeline_usd_delta: number | null } };
export type Evaluator = { name: string; title?: string; outcome: { pass: Arm; fail: Arm; significance: Sig } | null };
export type Trace = { id: string; source_tool: string | null; current_stage: string; deal: unknown; failing_evaluators: string[]; stages: { stage: string; wait_s: number | null }[] };
export type Meta = { rows_by_source: Record<string, number> };

// ---------- the shared outcome ----------
const MEETINGS = "/traces?view=leads&funnel_stage=meeting", PIPELINE = "/traces?view=deals";
const live = (ch: Channels) => ch.channels.filter((c) => c.outcome.meetings || c.outcome.pipeline_usd);
function outcome(ch: Channels): Growth["outcome"] {
  const cs = live(ch);
  return { meetings: cs.reduce((n, c) => n + c.outcome.meetings, 0), pipelineUsd: cs.reduce((n, c) => n + c.outcome.pipeline_usd, 0), href: { meetings: MEETINGS, pipeline: PIPELINE } };
}
// Pipeline per meeting: a channel's own, or blended across channels when the lever has no channel.
function perMeeting(ch: Channels, channel: string | null) {
  const cs = live(ch).filter((c) => !channel || c.channel === channel), m = cs.reduce((n, c) => n + c.outcome.meetings, 0);
  return m ? cs.reduce((n, c) => n + c.outcome.pipeline_usd, 0) / m : 0;
}
const r1 = (x: number) => Math.round(x * 10) / 10;
/** A rate as a percent with enough digits to tell 0.46% from 0.72%. */
export const pc = (r: number) => (r === 0 ? "0" : r < 0.01 ? (r * 100).toFixed(2) : r < 0.1 ? (r * 100).toFixed(1) : String(Math.round(r * 100))) + "%";
// a lever always carries its start; a head with no lever may have one (or nothing to start on) and says why
function grow(ch: Channels, head: string, start: Start, l: Lever): Growth;
function grow(ch: Channels, head: string, start: Start | null, l: null, why?: string): Growth;
function grow(ch: Channels, head: string, start: Start | null, l: Lever | null, why?: string): Growth {
  return { head, outcome: outcome(ch), start, lever: l, ...(why ? { why } : {}) };
}
const unpriced = (s: Sig) => (s?.needed ? `${fmtNum(s.n)} of the ${fmtNum(s.needed)} acted-on leads it needs` : `${fmtNum(s?.n ?? 0)} acted-on leads, too few to call`);
const plural = (n: number, w: string) => `${fmtNum(n)} ${w}${n === 1 ? "" : "s"}`;
const peek = (id: string) => "/incidents?peek=" + encodeURIComponent("incident:" + id);

// A priced issue (the Model's $) as a lever: her own rate before, the rate now, and the leads to start on.
function issueLever(ch: Channels, m: Model, inc: Incident[], i: Issue): { head: string; start: Start; lever: Lever } | null {
  const fix = ch.fixes.find((f) => f.id === i.id), incident = inc.find((x) => x.id === i.id || "warn:" + x.id === i.id);
  const at = { label: "", value: 0, href: i.drill.href }, cl = ch.channels.find((c) => c.channel === i.channel)?.label;
  let now = at, best = at, head = "";
  if (i.id.startsWith("signal:") && fix) {
    const b = fix.basis;
    if (b.acted < 5) return null;
    now = { ...at, label: `Accounts nobody acted on within ${b.act_days} days: ${fmtNum(b.ignored_converted)} of ${fmtNum(b.ignored)} converted`, value: b.rate_ignored };
    best = { ...at, label: `Accounts acted on in time: ${fmtNum(b.acted_converted)} of ${fmtNum(b.acted)} converted`, value: b.rate_acted };
    head = `Accounts acted on within ${b.act_days} days converted at ${pc(b.rate_acted)}, the ${fmtNum(b.ignored)} left alone at ${pc(b.rate_ignored)}`;
  } else if (i.id.startsWith("warn:")) {
    const w = ch.warnings.find((x) => "warn:" + x.id === i.id);
    if (!w || w.n_base < 5) return null;
    const t = m.warnings.find((x) => x.id === w.id)?.title ?? i.title;
    now = { ...at, label: `${t.replace(/ (down|up)$/, "")} this week`, value: w.now };
    best = { ...at, label: "Your own 4-week rate", value: w.base };
    const said = t.replace(/ (down|up)$/, (_, d) => (d === "down" ? " fell" : " rose")); // "Click-through rate down" -> "... fell"
    head = `${cl ? cl + " " + said.toLowerCase() : said} to ${pc(w.now)} this week, from your usual ${pc(w.base)}`;
  } else if (i.id.startsWith("leak:")) {
    const l = ch.channels.find((c) => c.channel === i.channel)?.leak;
    if (!l) return null;
    now = { ...at, label: `${l.from} to ${l.to} this week`, value: l.conv };
    best = { ...at, label: "Your own 4-week rate", value: l.base_conv };
    head = `${cl ? cl + ": " : ""}${l.from} to ${l.to} fell to ${pc(l.conv)} this week, from your usual ${pc(l.base_conv)}`;
  } else return null;
  // A signal's units are pipeline conversions (each a deal, so a meeting); other units turn into meetings at the channel's $ per meeting.
  const pm = perMeeting(ch, i.channel), meetings = i.id.startsWith("signal:") ? i.units : pm ? i.usd / pm : 0;
  const drill = ch.channels.find((c) => c.channel === i.channel)?.leak?.actions?.find((a) => a.kind === "drill");
  const n = i.id.startsWith("signal:") ? incident?.accounts ?? fix?.basis.ignored ?? 0 : incident?.lead_count ?? drill?.n ?? 0;
  return { head, start: { text: plain(incident?.actions[0] || i.title), href: i.drill.href, n }, lever: { unit: "rate", now, best, worth: { meetings: r1(meetings), usd: Math.round(i.usd), estimate: true } } };
}

// ---------- the pages ----------

/** The item worth the most $ (the Model's ranking, one $ per problem: the same item Overview's "Do this now" shows)
 *  and the leads behind it. `none` is the head when nothing is priced. */
function topGrowth(ch: Channels, inc: Incident[], none: string): Growth {
  const m = fromApi(ch, new Date()), top = m.issues[0]?.usd > 0 ? m.issues[0] : undefined;
  if (!top) return grow(ch, none, null, null, "No warning, leak or signal is past the noise");
  const x = issueLever(ch, m, inc, top);
  if (x) return grow(ch, x.head, x.start, x.lever);
  const incident = inc.find((y) => y.id === top.id || "warn:" + y.id === top.id);
  // the incident title names the problem; the Model's title for a fix is its action
  return grow(ch, `${plain(incident?.title ?? top.title).replace(/\.$/, "")}: ${fmtUsd(top.usd)} at stake`, { text: incident?.actions[0] ? plain(incident.actions[0]) : "Open the leads behind it", href: top.drill.href },
    null, "Too few cases on either side to compare it with your own best");
}
/** Overview: where the next $ of pipeline comes from: the top item, the one "Do this now" names. */
export const overviewGrowth = (ch: Channels, inc: Incident[]) => topGrowth(ch, inc, "Every channel is on its usual rates");
/** Opportunities: what to do next for the most $. */
export const opportunitiesGrowth = (ch: Channels, inc: Incident[]) => topGrowth(ch, inc, "Nothing is priced yet");

/** Accounts: open pipeline closes at each team's win rate; matching the best team's (5+ closed deals) on the other
 *  teams' open pipeline is the won $ at stake. worth.usd is won $ (these accounts already have their meetings). */
export function accountsGrowth(ch: Channels, accounts: Account[]): Growth {
  const teams = new Map<string, { key: string; n: number; on: number; open: number; openUsd: number }>();
  for (const a of accounts) {
    if (!a.team || !a.deal_outcome) continue;
    const t = teams.get(a.team) ?? teams.set(a.team, { key: a.team, n: 0, on: 0, open: 0, openUsd: 0 }).get(a.team)!;
    if (a.deal_outcome === "open") { t.open++; t.openUsd += a.pipeline_usd; } else { t.n++; if (a.deal_outcome === "won") t.on++; }
  }
  const ex = extremes([...teams.values()]);
  if (!ex) return grow(ch, "No team has enough closed deals to compare win rates yet", null, null, "Each needs 5 closed deals, and 2 teams are needed");
  const closed = [...teams.values()].reduce((s, t) => s + t.n, 0), won = [...teams.values()].reduce((s, t) => s + t.on, 0);
  const usd = [...teams.values()].filter((t) => t.n >= 5 && t !== ex.best).reduce((s, t) => s + lever(t.on / t.n, ex.best.rate, t.openUsd, 1, 1).usd, 0);
  const w = ex.worst, team = (k: string, d: string) => `/traces?view=accounts&team=${encodeURIComponent(k)}&deals=${d}`;
  return grow(ch, `${ex.best.key} wins ${pc(ex.best.rate)} of closed deals (${fmtNum(ex.best.on)} of ${fmtNum(ex.best.n)}); all teams together win ${pc(won / closed)} (${fmtNum(won)} of ${fmtNum(closed)})`,
    { text: `${fmtNum(w.open)} open accounts on ${w.key}, ${fmtUsd(w.openUsd)} pipeline (wins ${pc(w.rate)})`, href: team(w.key, "open"), n: w.open }, {
    unit: "rate",
    now: { label: `All teams: ${fmtNum(won)} of ${fmtNum(closed)} closed deals won`, value: won / closed, href: "/traces?view=accounts&deals=won,lost" },
    best: { label: `${ex.best.key}: ${fmtNum(ex.best.on)} of ${fmtNum(ex.best.n)} closed deals won`, value: ex.best.rate, href: team(ex.best.key, "won") },
    worth: { meetings: 0, usd, estimate: true },
  });
}

const DAY = 86400000, median = (xs: number[]) => { const v = [...xs].sort((a, b) => a - b), h = v.length >> 1; return v.length % 2 ? v[h] : (v[h - 1] + v[h]) / 2; };
/** Incidents: what broke growth and what it cost: the unresolved incidents' $ and the biggest to start on. With 5+
 *  resolved, her own pace (median days first seen to resolved) prices the open ones already older than it. `now` is ISO. */
export function incidentsGrowth(ch: Channels, inc: Incident[], now: string): Growth {
  const done = inc.filter((i) => i.status === "resolved"), open = inc.filter((i) => i.status !== "resolved");
  if (!open.length) return grow(ch, "Every incident is resolved", null, null);
  const top = open.reduce((a, i) => (i.usd_at_stake > a.usd_at_stake ? i : a)), stake = open.reduce((s, i) => s + i.usd_at_stake, 0);
  const days = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / DAY;
  if (done.length < 5) return grow(ch, `${plural(open.length, "unresolved incident")} put ${fmtUsd(stake)} at stake; the biggest is ${plain(top.title).replace(/\.$/, "")} (${fmtUsd(top.usd_at_stake)})`,
    { text: plain(top.actions[0] || top.title), href: peek(top.id), n: top.lead_count }, null, `Time to fix needs 5 resolved incidents; ${fmtNum(done.length)} so far`);
  const pace = median(done.map((i) => days(i.first_seen, i.last_seen))), age = (i: Incident) => days(i.first_seen, now);
  const late = open.filter((i) => age(i) > pace), oldest = open.reduce((a, i) => (age(i) > age(a) ? i : a));
  const usd = late.reduce((s, i) => s + i.usd_at_stake, 0), pm = perMeeting(ch, null);
  return grow(ch, `Your open incidents have run ${fmtNum(r1(median(open.map(age))))} days (median); you usually fix one in ${fmtNum(r1(pace))} days`,
    { text: `${plain(oldest.title).replace(/\.$/, "")}, open ${fmtNum(Math.round(age(oldest)))} days`, href: peek(oldest.id), n: oldest.lead_count }, {
    unit: "days",
    now: { label: `Median days open, ${fmtNum(open.length)} unresolved incidents`, value: r1(median(open.map(age))), href: "/incidents" },
    best: { label: `Median days to fix, ${fmtNum(done.length)} resolved`, value: r1(pace), href: "/incidents?status=resolved" },
    worth: { meetings: r1(pm ? usd / pm : 0), usd: Math.round(usd), estimate: true },
  });
}

/** Experiments: the result that paid most, past the noise. Not acted on vs acted on; rolling it out to the leads
 *  nobody acted on is the API's own meetings_added and pipeline_usd_delta (one $ per result). */
export function experimentsGrowth(ch: Channels, xps: Experiment[]): Growth {
  const ok = xps.filter((x) => { const s = x.summary; return s.significance?.significant && s.acted.n >= 5 && s.ignored.n >= 5 && s.acted.rate > s.ignored.rate && s.pipeline_usd_delta; });
  if (!ok.length) {
    const near = xps.reduce<Experiment | null>((a, x) => (!a || (x.summary.significance?.n ?? 0) > (a.summary.significance?.n ?? 0) ? x : a), null);
    return near ? grow(ch, `No experiment has paid past the noise yet; the closest, ${near.name}, has ${unpriced(near.summary.significance)}`, { text: `Keep ${near.name} running`, href: `/experiments?id=${encodeURIComponent(near.id)}` }, null)
      : grow(ch, "No experiment has run yet", null, null);
  }
  const x = ok.reduce((a, y) => (y.summary.pipeline_usd_delta! > a.summary.pipeline_usd_delta! ? y : a)), s = x.summary, href = `/experiments?id=${encodeURIComponent(x.id)}`;
  return grow(ch, `${x.name}: leads it was sent to met at ${pc(s.acted.rate)}, the rest at ${pc(s.ignored.rate)}`,
    { text: `Roll it out to the ${fmtNum(s.ignored.n)} leads that did not get it`, href, n: s.ignored.n }, {
    unit: "rate",
    now: { label: `Not sent to: ${fmtNum(s.ignored.meetings)} of ${fmtNum(s.ignored.n)} met`, value: s.ignored.rate, href },
    best: { label: `Sent to: ${fmtNum(s.acted.meetings)} of ${fmtNum(s.acted.n)} met`, value: s.acted.rate, href },
    worth: { meetings: r1(s.meetings_added ?? 0), usd: Math.round(s.pipeline_usd_delta!), estimate: true },
    gain: `rolling it out to the ${fmtNum(s.ignored.n)} leads that did not get it`,
  });
}

/** Evaluators: the failing check that costs the most meetings, past the noise (the API's own pass/fail meeting rates
 *  and z). Failing leads meeting at the passing rate, at the blended pipeline per meeting. */
export function evaluatorsGrowth(ch: Channels, evs: Evaluator[]): Growth {
  const pm = perMeeting(ch, null);
  const ok = evs.flatMap((e) => { const o = e.outcome; return o?.significance?.significant && o.pass.n >= 5 && o.fail.n >= 5 && o.pass.rate > o.fail.rate ? [{ e, o, w: lever(o.fail.rate, o.pass.rate, o.fail.n, 1, pm) }] : []; });
  if (!ok.length) return grow(ch, "No check's failures line up with fewer meetings yet", null, null, "A check needs 5 passing and 5 failing leads, and a gap past the noise");
  // start names no count: fail.n counts graded steps with a closed 14-day window (backend evaluator_outcomes), and
  // GET /traces has no filter for that window, so its link opens every lead failing the check now
  const { e, o, w } = ok.reduce((a, x) => (x.w.usd > a.w.usd ? x : a)), t = e.title ?? e.name, href = `/evaluators?name=${encodeURIComponent(e.name)}`;
  return grow(ch, `Leads that failed "${t}" met at ${pc(o.fail.rate)}; leads that passed at ${pc(o.pass.rate)}`,
    { text: `Stop or re-route leads failing "${t}"`, href: `/traces?view=leads&evaluator_failing=${encodeURIComponent(e.name)}`, n: o.fail.n }, {
    unit: "rate",
    now: { label: `Leads that failed it: ${fmtNum(o.fail.meetings)} of ${fmtNum(o.fail.n)} met`, value: o.fail.rate, href },
    best: { label: `Leads that passed: ${fmtNum(o.pass.meetings)} of ${fmtNum(o.pass.n)} met`, value: o.pass.rate, href },
    worth: { meetings: w.meetings, usd: w.usd, estimate: true },
    gain: `re-routing the failing leads, if they then meet at the passing rate (${pc(o.pass.rate)}),`,
  });
}

// Trace stages in funnel order; the funnel calls the first one "lead" (api/openapi.yaml funnel_stage).
const ORDER = ["entered", "email", "reply", "meeting", "deal"], FUNNEL: Record<string, string> = { entered: "lead" };
const has = (t: Trace, s: string) => t.stages.some((x) => x.stage === s) || (s === "meeting" && !!t.deal);
// hours as the trace page writes them (ui.js dur, which needs the browser to load)
const hrs = (h: number) => (h < 1 ? `${Math.round(h * 60)} min` : h < 48 ? `${Math.round(h)} h` : `${Math.floor(h / 24)} d${Math.round(h % 24) ? ` ${Math.round(h % 24)} h` : ""}`);
export type TraceNames = { src?: string; stage?: (k: string) => string; typical?: { stage: "reply" | "meeting"; hours: number } };
/** Trace: where this lead stopped. Against leads from the same source that moved past that step (5+): how long they
 *  sat there, and how many reached a meeting (what moving this one lead on is worth). A lead that has sat less than
 *  they did, or has no 5 to compare with, is judged against `typical`: the project's median time to its next milestone. */
export function traceGrowth(ch: Channels, t: Trace, all: Trace[], names: TraceNames = {}): Growth {
  if (has(t, "meeting")) return grow(ch, "This lead reached a meeting", null, null);
  const at = t.stages[t.stages.length - 1]?.stage, k = ORDER.indexOf(at), next = k < 0 ? undefined : ORDER[k + 1];
  if (!next) return grow(ch, "This lead has no funnel stage yet", null, null);
  const moved = all.filter((x) => x.id !== t.id && x.source_tool === t.source_tool && has(x, at) && has(x, next));
  const src = t.source_tool ?? "unknown source", sn = names.src ?? src, st = names.stage?.(at) ?? at;
  const sat = (x: Trace) => (x.stages.find((s) => s.stage === at)?.wait_s ?? 0) / 86400, mid = moved.length >= 5 ? median(moved.map(sat)) : null;
  const toNext = tracesHref({ view: "leads", source_tool: src, funnel_stage: FUNNEL[next] ?? next });
  if (mid == null || sat(t) <= mid) {
    const age = t.stages.reduce((s, x) => s + (x.wait_s ?? 0), 0) / 3600, ty = names.typical;
    const vs = mid != null ? `${sn} leads that moved on sat ${hrs(mid * 24)} there (median)` : ty ? `a typical lead ${ty.stage === "reply" ? "replies" : "meets"} in ${hrs(ty.hours)}` : null;
    const late = mid == null && ty && age > ty.hours;
    return grow(ch, `${late ? "Past the usual time" : "Too new to judge"}: ${hrs(sat(t) * 24)} at ${st}${vs ? "; " + vs : ""}`,
      moved.length ? { text: `The ${plural(moved.length, `${sn} lead`)} that moved past ${st}`, href: toNext, n: moved.length } : { text: `The ${sn} leads`, href: tracesHref({ view: "leads", source_tool: src }) },
      null, mid == null ? `${plural(moved.length, `other ${sn} lead`)} moved past ${st}; 5 are needed to compare` : undefined);
  }
  const met = moved.filter((x) => has(x, "meeting")).length, w = lever(0, 1, 1, met / moved.length, perMeeting(ch, null));
  return grow(ch, `This lead has sat ${fmtNum(r1(sat(t)))} days at ${st}; ${sn} leads that moved on sat ${fmtNum(r1(mid))} days (median)`,
    { text: `The ${plural(moved.length, `${sn} lead`)} that moved past ${st}`, href: toNext, n: moved.length }, {
    unit: "days",
    now: { label: `Days at ${st}, this lead`, value: r1(sat(t)), href: `/traces/${encodeURIComponent(t.id)}` },
    best: { label: `Median days at ${st}, ${fmtNum(moved.length)} ${sn} leads that moved on (${fmtNum(met)} met)`, value: r1(mid), href: toNext },
    worth: { meetings: w.meetings, usd: w.usd, estimate: true },
  });
}

/** Sources: whether the data is complete enough to trust: how many of the tools are connected (`on`, counted by the
 *  page, which also knows a HubSpot key with no rows yet) and the pipeline $ no connected source covers, from the same
 *  coverage() the page's bar draws. The start connects the tool behind the biggest gap. No lever: the API returns rows
 *  received per tool (GET /meta rows_by_source) but not rows expected, so missing rows cannot be priced. */
export function sourcesGrowth(ch: Channels, meta: Meta, on: number): Growth {
  const cs = live(ch), noSpend = cs.filter((c) => c.outcome.spend_usd == null), noTool = cs.filter((c) => c.has_tool_data === false);
  const c = coverage(fromApi(ch, new Date()));
  const gap = c.byChannel.filter((x) => x.pipeline - x.covered > 0.5).sort((a, b) => (b.pipeline - b.covered) - (a.pipeline - a.covered))[0];
  const tool = gap && TOOLS.find((t) => ch.channels.find((x) => x.channel === gap.key)?.tools.some((n) => t.match.test(n)));
  const rows = Object.values(meta.rows_by_source).reduce((s, n) => s + n, 0);
  const why = [`${fmtNum(rows)} rows in from ${fmtNum(Object.keys(meta.rows_by_source).length)} tools`,
    noSpend.length && `no spend on ${noSpend.map((x) => x.label).join(", ")}`,
    noTool.length && `no tool data for ${noTool.map((x) => x.label).join(", ")}`].filter(Boolean).join("; ");
  const head = `${fmtNum(on)} of ${fmtNum(TOOLS.length)} sources connected` + (gap ? `; ${fmtUsd(c.missing)} of pipeline not covered: ${gap.label} has no source` : `, covering all ${fmtUsd(c.total)} of pipeline`);
  return grow(ch, head, gap ? { text: `Connect ${!tool ? "a source" : tool.key === "csv" ? "a CSV" : tool.key === "crm" ? "your CRM" : tool.name} for ${gap.label}`, href: tool ? `/sources#${tool.key}` : "/sources" } : null, null, why);
}

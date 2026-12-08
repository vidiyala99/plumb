// Plumb API (contract: api/openapi.yaml). Every path is under /v1/workspaces/{ws}/ and needs that
// workspace's bearer token. Reads serve read models kept in step with the append-only log (store.ts); writes (ingest,
// playground run, label) all go through store.append. Grading runs off the request path: a Queue consumer and a
// 15-minute Cron Trigger (grade.ts).
import REG from "./registry.json";
import { canonical, eventId, finish, hmacKey, iso, J, Obj, parseKeep, plain, pyRound, sha } from "./canon";
import { calibrated, complete, customSpecs, drain, tick } from "./grade";
import { agreed, labelled, labelledFeedback, latestAttempts, summary as calSummary } from "./calibrate";
import { approve, draft, getDataset, getDocs, listDatasets, preview, putDataset, putDocs } from "./evals";
import * as hubspot from "./hubspot";
import { completeDraft, draftErrors, INGEST_SCHEMA, isDraft } from "./ingest";
import { mcp } from "./mcp";
import { specTarget } from "./dsl";
import { CHANNELS, quantiles, traceAt } from "./readmodel";
import { channels as channelFunnels, FUNNEL_NAMES, segmentFilters, sends } from "./channels";
import * as incidents from "./incidents";
import { accounts, SORTS as ACCOUNT_SORTS } from "./accounts";
import { evaluatorOutcomes, experiments } from "./experiments";
import { append, Ctx, defaults, Env, loadSettings, lookup, Problem, Settings } from "./store";

const bad = (detail: string) => new Problem(400, "Bad request", detail);
const notFound = (what: string) => new Problem(404, "Not found", `${what} does not exist`);
const unauthorized = () => new Problem(401, "Unauthorized", "send Authorization: Bearer <this workspace's token>");

// ---- CORS: only the configured origins, and only they see the response
function cors(req: Request, env: Env): Record<string, string> {
  const origin = req.headers.get("origin");
  const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!origin || !allowed.includes(origin)) return { vary: "Origin" };
  return { vary: "Origin", "access-control-allow-origin": origin, "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
    "access-control-allow-headers": "authorization, content-type, idempotency-key, x-provider-key", "access-control-max-age": "600" };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const problem = (p: Problem, instance: string) => new Response(JSON.stringify({ type: "about:blank", title: p.title,
  status: p.status, detail: p.detail, instance, ...p.extra }), { status: p.status, headers: { "content-type": "application/problem+json",
  ...(p.status === 401 ? { "www-authenticate": 'Bearer realm="gtm"' } : {}) } });

// ---- workspaces and auth
const WS_RX = /^[a-z0-9][a-z0-9-]{0,62}$/;
const envName = (prefix: string, ws: string) => prefix + ws.toUpperCase().replace(/-/g, "_");
const clock = (env: Env) => () => env.CLOCK ?? iso(Date.now());
export async function context(env: Env, ws: string): Promise<Ctx> {
  const secret = env[envName("TRACE_KEY_", ws)];
  if (typeof secret !== "string" || !secret) throw new Problem(500, "Workspace not configured", "this workspace has no trace key secret");
  return { env, db: env.DB, ws, key: await hmacKey(secret), now: clock(env) };
}
const workspaces = (env: Env) => (env.WORKSPACES ?? "").split(",").map((x) => x.trim()).filter((x) => WS_RX.test(x));
async function authorize(req: Request, env: Env, ws: string) {
  // PUBLIC_WORKSPACES: a demo workspace anyone may read with no token; writes and any sent token still check as usual.
  const open = (env.PUBLIC_WORKSPACES ?? "").split(",").map((x) => x.trim());
  if ((req.method === "GET" || req.method === "HEAD") && !req.headers.has("authorization") && workspaces(env).includes(ws) && open.includes(ws)) return context(env, ws);
  const token = env[envName("TOKEN_", ws)], m = /^Bearer ([\x21-\x7e]{1,512})$/.exec(req.headers.get("authorization") ?? "");
  if (!workspaces(env).includes(ws) || typeof token !== "string" || !token || !m) throw unauthorized();
  const [a, b] = await Promise.all([sha(m[1]), sha(token)]); // equal-length digests: the compare leaks nothing about the token
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  if (diff) throw unauthorized();
  return context(env, ws);
}

// ---- query parameters (the boundary: everything is parsed here, handlers trust the result)
const SLUG = /^[a-z0-9-]+$/, NAME = /^[a-z0-9_:-]+$/, TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, RATING = /^[A-Za-z][A-Za-z -]{0,39}$/;
function q(url: URL) {
  const known = new Set<string>();
  const get = (k: string) => { known.add(k); const v = url.searchParams.getAll(k); if (v.length > 1) throw bad(`query parameter ${k} given twice`); return v[0] ?? null; };
  const api = {
    str(k: string, rx?: RegExp, max = 200) {
      const v = get(k);
      if (v === null || v === "") return null;
      if (v.length > max || (rx && !rx.test(v))) throw bad(`query parameter ${k} is not valid`);
      return v;
    },
    many<T extends string>(k: string, allowed: readonly T[] | RegExp): T[] {
      known.add(k);
      const vs = url.searchParams.getAll(k).flatMap((v) => v.split(",")).filter((v) => v !== "");
      for (const v of vs) if (Array.isArray(allowed) ? !allowed.includes(v as T) : !(allowed as RegExp).test(v)) {
        throw bad(`query parameter ${k}: ${JSON.stringify(v)} is not allowed` + (Array.isArray(allowed) ? ` (one of: ${allowed.join(", ")})` : ""));
      }
      if (vs.length > 20) throw bad(`query parameter ${k}: at most 20 values`);
      return [...new Set(vs)] as T[];
    },
    oneOf<T extends string>(k: string, allowed: readonly T[]): T | null {
      const v = get(k);
      if (v === null || v === "") return null;
      if (!allowed.includes(v as T)) throw bad(`query parameter ${k} must be one of: ${allowed.join(", ")}`);
      return v as T;
    },
    bool(k: string) { const v = api.oneOf(k, ["true", "false"] as const); return v === null ? null : v === "true"; },
    int(k: string, def: number, min: number, max: number) {
      const v = get(k);
      if (v === null || v === "") return def;
      if (!/^\d+$/.test(v) || +v < min || +v > max) throw bad(`query parameter ${k} must be an integer from ${min} to ${max}`);
      return +v;
    },
    range(a: string, b: string) {
      const after = api.str(a, TS), before = api.str(b, TS);
      if (after && before && after > before) throw bad(`${a} is after ${b}`);
      return [after, before] as const;
    },
    page() { return { page: api.int("page", 1, 1, 1_000_000), size: api.int("page_size", 50, 1, 100) }; },
    done() {
      const extra = [...new Set(url.searchParams.keys())].filter((k) => !known.has(k));
      if (extra.length) throw bad(`unknown query parameter(s): ${extra.join(", ")}`);
    },
  };
  return api;
}

type Page = { page: number; size: number };
/** One page and its total from the same transaction (a D1 batch), so count and rows always agree. */
async function paged<T = any>(db: D1Database, select: string, from: string, params: unknown[], order: string, p: Page,
  map: (r: any) => T = (r) => JSON.parse(r.body)) {
  const [c, rows] = await db.batch([db.prepare(`SELECT count(*) AS n FROM ${from}`).bind(...params),
    db.prepare(`SELECT ${select} FROM ${from} ORDER BY ${order} LIMIT ? OFFSET ?`).bind(...params, p.size, (p.page - 1) * p.size)]);
  const total = (c.results[0] as { n: number }).n;
  return { items: rows.results.map(map), page: p.page, page_size: p.size, total, total_pages: Math.ceil(total / p.size) };
}
const pageOf = <T>(all: T[], p: Page) => ({ items: all.slice((p.page - 1) * p.size, p.page * p.size), page: p.page, page_size: p.size,
  total: all.length, total_pages: Math.ceil(all.length / p.size) });
async function one(db: D1Database, sql: string, ...params: unknown[]) {
  const r = await db.prepare(sql).bind(...params).first<{ body: string }>();
  return r ? JSON.parse(r.body) : null;
}
const item = (c: Ctx, collection: string, id: string) =>
  one(c.db, "SELECT body FROM rm_items WHERE ws = ? AND collection = ? AND id = ?", c.ws, collection, id);
const items = (c: Ctx, collection: string, p: Page, extra = "", params: unknown[] = [], desc = false) =>
  paged(c.db, "body", `rm_items WHERE ws = ? AND collection = ?${extra}`, [c.ws, collection, ...params], `ord ${desc ? "DESC" : "ASC"}`, p);

// ---- read shapes
const fbOut = (r: any) => ({ ...JSON.parse(r.body), trace_id: r.trace_id, label: r.label ? JSON.parse(r.label) : null });
const alOut = (r: any) => ({ ...JSON.parse(r.body), trace_id: r.trace_id });
const FB = "body, trace_id, label", AL = "body, trace_id";
const split = (s: string | null) => (s ? [...new Set(s.split(","))].sort() : []);
/** A grade or alert (alias x) is on trace t: a lead's own, or (deal/account trace) one on an event the trace shows. */
const ON_TRACE = (x: string) => `(${x}.trace_id = t.id OR (t.kind <> 'lead' AND ${x}.span_id IN
  (SELECT s.event_id FROM rm_spans s WHERE s.ws = t.ws AND s.trace_id = t.id)))`;
const TRACE_COLS = `t.body, t.outcome_base, t.stall_at,
  (SELECT group_concat(DISTINCT f.evaluator) FROM rm_feedback f WHERE f.ws = t.ws AND ${ON_TRACE("f")} AND f.passed = 0) AS failing,
  (SELECT group_concat(a.monitor) FROM rm_alerts a WHERE a.ws = t.ws AND ${ON_TRACE("a")}) AS mons`;
const traceOut = (now: string) => (r: any) => {
  const mons: string[] = r.mons ? r.mons.split(",") : [];
  return { ...traceAt(JSON.parse(r.body), r.outcome_base, r.stall_at, now), alert_count: mons.length,
    monitors: [...new Set(mons)].sort(), failing_evaluators: split(r.failing) };
};

const QUALIFIED = ["salesqualifiedlead", "opportunity", "customer", "evangelist"];
/** The trace filters shared by the list and the stage stats. */
function traceFilter(a: ReturnType<typeof q>, c: Ctx, custom: Set<string>) {
  const w = ["t.ws = ?"], p: unknown[] = [c.ws], now = c.now();
  const project = a.str("project", SLUG), ratings = a.many("rating", RATING), unrated = a.bool("unrated");
  const outcomes = a.many("outcome", [...REG.outcomes, ...REG.deal_outcomes] as readonly string[]), stages = a.many("stage", REG.stages as readonly string[]);
  const kinds = a.many("kind", ["lead", "deal", "account"] as const), qual = a.many("qualified", ["yes", "unqualified"] as const);
  const failing = a.str("evaluator_failing", NAME), alert = a.str("alert", NAME), text = a.str("q"), ids = a.many("id", /^tr_[0-9a-f]{16}$/);
  const channels = a.many("channel", [...CHANNELS, ...FUNNEL_NAMES, "unknown"] as const);
  const [after, before] = a.range("start_after", "start_before");
  if (failing && failing !== "any" && !REG.evaluators.some((e) => e.name === failing) && !custom.has(failing)) throw bad(`unknown evaluator ${failing}`);
  if (alert && alert !== "any" && !REG.monitors.some((m) => m.name === alert)) throw bad(`unknown monitor ${alert}`);
  // no kind = leads only, as before deal and account traces existed
  w.push(`t.kind IN (${(kinds.length ? kinds : ["lead"]).map(() => "?").join(",")})`); p.push(...(kinds.length ? kinds : ["lead"]));
  if (project) { w.push("t.project = ?"); p.push(project); }
  if (ids.length) { w.push(`t.id IN (${ids.map(() => "?").join(",")})`); p.push(...ids); }
  if (ratings.length || unrated) {
    const or = [...(ratings.length ? [`t.rating IN (${ratings.map(() => "?").join(",")})`] : []), ...(unrated ? ["t.rating IS NULL"] : [])];
    w.push(`(${or.join(" OR ")})`); p.push(...ratings);
  }
  if (outcomes.length) {
    const or = outcomes.map((o) => o === "stalled_first_email" ? "(t.outcome_base = 'emailed' AND t.stall_at <= ?)"
      : o === "moving" ? "(t.outcome_base = 'emailed' AND t.stall_at > ?)" : "t.outcome_base = ?");
    w.push(`(${or.join(" OR ")})`); p.push(...outcomes.map((o) => (o === "stalled_first_email" || o === "moving" ? now : o)));
  }
  segmentFilters(a, w, p, now, channels.filter((x) => FUNNEL_NAMES.includes(x)), bad, c.ws); // channel funnel, its stage, team, vertical, tool, signal, warning
  if (channels.filter((x) => !FUNNEL_NAMES.includes(x)).length) {
    const known = channels.filter((x) => x !== "unknown" && !FUNNEL_NAMES.includes(x));
    const or = [...(known.length ? [`t.channel IN (${known.map(() => "?").join(",")})`] : []), ...(channels.includes("unknown") ? ["t.channel IS NULL"] : [])];
    w.push(`(${or.join(" OR ")})`); p.push(...known);
  }
  // the customer's own qualification, from HubSpot history (hubspot.ts change()): lifecycle stage reached sales-qualified
  // or later, or lead status set to UNQUALIFIED. Uncorrelated IN: the log is scanned once, not once per trace.
  for (const v of qual) {
    const [prop, vals] = v === "yes" ? ["lifecyclestage", QUALIFIED] : ["hs_lead_status", ["UNQUALIFIED"]];
    // agent bridge: a CRM with no connector states a lead's stage on a stage_changed draft with no deal (any case)
    w.push(`t.person IN (SELECT json_extract(body, '$.person_key') FROM log WHERE ws = ? AND kind = 'event' AND json_extract(body, '$.fields.action') = 'stage_changed'
      AND (json_extract(body, '$.raw.row.property') = ? OR (json_extract(body, '$.source.system') <> 'hubspot' AND json_extract(body, '$.fields.deal') IS NULL))
      AND lower(json_extract(body, '$.fields.stage')) IN (${vals.map(() => "?").join(",")}))`);
    p.push(c.ws, prop, ...vals.map((v) => v.toLowerCase()));
  }
  if (stages.length) { w.push(`t.current_stage IN (${stages.map(() => "?").join(",")})`); p.push(...stages); }
  // EXISTS with equality, not LIKE over a joined list: "_" in an evaluator name is a LIKE wildcard
  if (failing) { w.push(`EXISTS (SELECT 1 FROM rm_feedback f WHERE f.ws = t.ws AND ${ON_TRACE("f")} AND f.passed = 0${failing === "any" ? "" : " AND f.evaluator = ?"})`); if (failing !== "any") p.push(failing); }
  if (alert) { w.push(`EXISTS (SELECT 1 FROM rm_alerts x WHERE x.ws = t.ws AND ${ON_TRACE("x")}${alert === "any" ? "" : " AND x.monitor = ?"})`); if (alert !== "any") p.push(alert); }
  if (after) { w.push("t.start >= ?"); p.push(after); }
  if (before) { w.push("t.start <= ?"); p.push(before); }
  if (text) { w.push("t.search LIKE ? ESCAPE '\\'"); p.push(`%${text.toLowerCase().replace(/[\\%_]/g, (ch) => "\\" + ch)}%`); }
  return { from: "rm_traces t WHERE " + w.join(" AND "), params: p };
}

async function traceList(url: URL, c: Ctx) {
  const a = q(url), f = traceFilter(a, c, await customNames(c));
  const sort = a.oneOf("sort", ["start", "-start", "end", "-end", "cost_usd", "-cost_usd", "tokens", "-tokens", "span_count",
    "-span_count", "error_count", "-error_count", "name", "-name"] as const) ?? "-start";
  const pg = a.page(); a.done();
  const col = { start: "start", end: "end_at", cost_usd: "cost_usd", tokens: "tokens", span_count: "span_count",
    error_count: "error_count", name: "name" }[sort.replace("-", "")]!;
  return json(await paged(c.db, TRACE_COLS, f.from, f.params, `t.${col} ${sort.startsWith("-") ? "DESC" : "ASC"}, t.id ASC`, pg, traceOut(c.now())));
}

/** GET /accounts: the /traces lead filters pick leads; every account with one of them is a row, those leads nested. */
async function accountList(url: URL, c: Ctx) {
  if (url.searchParams.has("kind")) throw bad("unknown query parameter(s): kind (accounts nest leads)");
  const a = q(url), f = traceFilter(a, c, await customNames(c));
  const sort = a.oneOf("sort", ACCOUNT_SORTS) ?? "-pipeline_usd", pg = a.page(); a.done();
  const keep = new Set((await c.db.prepare(`SELECT t.id FROM ${f.from} AND t.person IS NOT NULL`).bind(...f.params).all<{ id: string }>()).results.map((r) => r.id));
  return json(pageOf(await accounts(c, keep, sort), pg));
}

async function stageLegs(url: URL, c: Ctx) {
  const a = q(url), f = traceFilter(a, c, await customNames(c)); a.done();
  const now = c.now();
  const ts = (await c.db.prepare(`SELECT ${TRACE_COLS} FROM ${f.from}`).bind(...f.params).all()).results.map(traceOut(now));
  // lead stages, then the default deal pipeline's, then any other pipeline stage by name
  const extra = [...new Set(ts.flatMap((t) => t.stages.map((s: any) => s.stage)))].filter((k) => ![...REG.stages, ...REG.deal_stages].includes(k)).sort();
  const order = [...REG.stages, ...REG.deal_stages, ...extra] as string[], legs = new Map<string, number[]>(), reached = new Map<string, number[]>(), waiting = new Map<string, number[]>();
  const push = (m: Map<string, number[]>, k: string, v: number) => (m.get(k) ?? m.set(k, []).get(k)!).push(v);
  for (const t of ts) {
    t.stages.forEach((s: any, i: number) => {
      if (s.left_at) push(legs, `${s.stage}>${t.stages[i + 1].stage}`, s.wait_s);
      else push(waiting, s.stage, s.wait_s);
      if (i) push(reached, s.stage, (Date.parse(s.entered_at) - Date.parse(t.start)) / 1000);
    });
  }
  const idx = (k: string) => order.indexOf(k);
  return json({ as_of: now, traces: ts.length,
    legs: [...legs.entries()].map(([k, v]) => { const [from, to] = k.split(">"); return { from, to, ...quantiles(v) }; })
      .sort((x, y) => idx(x.from) - idx(y.from) || idx(x.to) - idx(y.to)),
    reached: order.slice(1).filter((k) => reached.has(k)).map((k) => ({ stage: k, ...quantiles(reached.get(k)!) })),
    waiting: order.filter((k) => waiting.has(k)).map((k) => ({ stage: k, ...quantiles(waiting.get(k)!) })) });
}

// group columns are expressions over the metric's table (x); channel = the source of the trace the row belongs to
const CHANNEL_OF_TRACE = "(SELECT t.channel FROM rm_traces t WHERE t.ws = x.ws AND t.id = x.trace_id)";
const METRICS = {
  monitor_fires: { table: "rm_alerts", time: "fired_at", groups: { monitor: ["monitor"], channel: [CHANNEL_OF_TRACE] } as Record<string, string[]> },
  // by when the graded step happened (LangSmith charts feedback by run time): a backfill grades weeks of steps at once
  evaluator_pass_rate: { table: "rm_feedback", time: "(SELECT coalesce(json_extract(l.body, '$.occurred_at'), json_extract(l.body, '$.observed_at')) FROM log l WHERE l.ws = x.ws AND l.id = x.span_id)", groups: { evaluator_version: ["evaluator", "version"], channel: [CHANNEL_OF_TRACE] } as Record<string, string[]> },
  traces_started: { table: "rm_traces", time: "start", groups: { rating: ["rating"], channel: ["channel"] } as Record<string, string[]> },
};
async function timeseries(url: URL, c: Ctx) {
  const a = q(url), metric = a.oneOf("metric", Object.keys(METRICS) as (keyof typeof METRICS)[]);
  a.oneOf("interval", ["day"] as const);
  const groupBy = a.oneOf("group_by", ["monitor", "evaluator_version", "rating", "channel"] as const), project = a.str("project", SLUG);
  const [after, before] = a.range("after", "before"); a.done();
  if (!metric) throw bad("metric is required");
  const m = METRICS[metric];
  if (groupBy && !m.groups[groupBy]) throw bad(`group_by ${groupBy} does not apply to ${metric} (use: ${Object.keys(m.groups).join(", ")})`);
  const exprs = groupBy ? m.groups[groupBy] : [];
  const cols = groupBy === "channel" ? ["channel"] : exprs; // the label name; exprs[i] AS cols[i]
  const w = ["ws = ?", ...(metric === "traces_started" ? ["kind = 'lead'"] : [])], p: unknown[] = [c.ws];
  if (project) { w.push("project = ?"); p.push(project); }
  if (after) { w.push(`${m.time} >= ?`); p.push(after); }
  if (before) { w.push(`${m.time} <= ?`); p.push(before); }
  const sel = [`substr(${m.time}, 1, 10) AS day`, ...exprs.map((e, i) => `${e} AS ${cols[i]}`), "count(*) AS n", metric === "evaluator_pass_rate" ? "sum(passed) AS k" : "NULL AS k"];
  const rows = (await c.db.prepare(`SELECT ${sel.join(", ")} FROM ${m.table} x WHERE ${w.join(" AND ")} GROUP BY ${["day", ...cols].join(", ")}`)
    .bind(...p).all<any>()).results;
  const lo = after?.slice(0, 10) ?? rows.map((r) => r.day).sort()[0], hi = before?.slice(0, 10) ?? rows.map((r) => r.day).sort().at(-1);
  const days: string[] = [];
  if (lo && hi) for (let t = Date.parse(lo + "T00:00:00Z"); t <= Date.parse(hi + "T00:00:00Z"); t += 864e5) {
    days.push(iso(t).slice(0, 10));
    if (days.length > 400) throw bad("at most 400 days per series: narrow after/before");
  }
  const series = new Map<string, { labels: Record<string, string | null>; by: Map<string, any> }>();
  for (const r of rows) {
    const labels = Object.fromEntries(cols.map((k) => [k, r[k]]));
    const key = JSON.stringify(labels);
    (series.get(key) ?? series.set(key, { labels, by: new Map() }).get(key)!).by.set(r.day, r);
  }
  const rate = metric === "evaluator_pass_rate";
  return json({ metric, interval: "day", group_by: groupBy, days, series: [...series.entries()].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
    .map(([, s]) => ({ labels: s.labels, points: days.map((d) => { const r = s.by.get(d), n = r?.n ?? 0, k = rate ? r?.k ?? 0 : null;
      return { day: d, n, k, value: rate ? (n ? pyRound(k! / n, 3) : null) : n }; }) })) });
}

// a trace's grades and alerts: on its own spans, or on the events its spans show (deal and account traces)
const ON_SPANS = "(trace_id = ? OR span_id IN (SELECT event_id FROM rm_spans WHERE ws = ? AND trace_id = ?))";
async function traceDetail(c: Ctx, id: string) {
  const r = await c.db.prepare(`SELECT ${TRACE_COLS} FROM rm_traces t WHERE t.ws = ? AND t.id = ?`).bind(c.ws, id).first();
  if (!r) throw notFound(`trace ${id}`);
  const trace = traceOut(c.now())(r);
  const MAX = 1000;
  const [sp, fb, al] = await c.db.batch([
    c.db.prepare("SELECT body FROM rm_spans WHERE ws = ? AND trace_id = ? ORDER BY ord LIMIT ?").bind(c.ws, id, MAX + 1),
    c.db.prepare(`SELECT ${FB} FROM rm_feedback WHERE ws = ? AND ${ON_SPANS} ORDER BY at, id`).bind(c.ws, id, c.ws, id),
    c.db.prepare(`SELECT ${AL} FROM rm_alerts WHERE ws = ? AND ${ON_SPANS} ORDER BY fired_at, id`).bind(c.ws, id, c.ws, id)]);
  const spans = sp.results.map((x: any) => JSON.parse(x.body)), fbs = fb.results.map(fbOut), als = al.results.map(alOut);
  const nodes = new Map(spans.slice(0, MAX).map((s) => [s.id, { ...s, feedback: fbs.filter((f) => f.span_id === (s.event_id ?? s.id)),
    alerts: als.filter((x) => x.span_id === (s.event_id ?? s.id)), children: [] as any[] }]));
  let root: any = null;
  for (const n of nodes.values()) {
    if (n.parent_id === null) root = n;
    else (nodes.get(n.parent_id) ?? root)?.children.push(n);
  }
  return json({ trace, root, span_count: trace.span_count, truncated: spans.length > MAX });
}

async function spanDetail(c: Ctx, id: string) {
  const s = await one(c.db, "SELECT body FROM rm_spans WHERE ws = ? AND id = ?", c.ws, id);
  if (!s) throw notFound(`span ${id}`);
  const ev = s.event_id ?? id;
  const [fb, al] = await c.db.batch([c.db.prepare(`SELECT ${FB} FROM rm_feedback WHERE ws = ? AND span_id = ? ORDER BY at, id`).bind(c.ws, ev),
    c.db.prepare(`SELECT ${AL} FROM rm_alerts WHERE ws = ? AND span_id = ? ORDER BY fired_at, id`).bind(c.ws, ev)]);
  return json({ ...s, feedback: fb.results.map(fbOut), alerts: al.results.map(alOut) });
}

async function logPage(url: URL, c: Ctx) {
  const a = q(url), after = a.int("after", 0, 0, Number.MAX_SAFE_INTEGER), size = a.int("page_size", 100, 1, 100); a.done();
  const rows = (await c.db.prepare("SELECT seq, body FROM log WHERE ws = ? AND seq > ? ORDER BY seq LIMIT ?").bind(c.ws, after, size + 1)
    .all<{ seq: number; body: string }>()).results;
  const page = rows.slice(0, size), more = rows.length > size;
  // rows go out as stored text: re-serializing would turn 0.0 into 0 and break content_hash for the reader
  const text = `{"items":[${page.map((r) => r.body).join(",")}],"next_after":${more ? page.at(-1)!.seq : "null"}}`;
  return new Response(text, { headers: { "content-type": "application/json" } });
}

const rate = (k: number, n: number) => (n ? pyRound(k / n, 3) : null);
async function projects(c: Ctx) {
  const [t, al, fb] = await c.db.batch([
    c.db.prepare(`SELECT project, count(*) AS n, sum(span_count) AS spans, sum(error_count) AS errors, sum(llm_calls) AS llm, sum(tokens) AS tokens,
      sum(cost_usd) AS cost FROM rm_traces WHERE ws = ? AND kind = 'lead' GROUP BY project ORDER BY project`).bind(c.ws),
    c.db.prepare("SELECT project, count(*) AS n FROM rm_alerts WHERE ws = ? GROUP BY project").bind(c.ws),
    c.db.prepare("SELECT project, evaluator, count(*) AS n, sum(passed) AS k FROM rm_feedback WHERE ws = ? GROUP BY project, evaluator").bind(c.ws)]);
  const alerts = new Map(al.results.map((r: any) => [r.project, r.n])), fbs = fb.results as any[];
  return t.results.map((r: any) => ({ name: r.project, traces: r.n, spans: r.spans, errors: r.errors, llm_calls: r.llm, tokens: r.tokens,
    cost_usd: pyRound(r.cost, 6), alerts: alerts.get(r.project) ?? 0,
    feedback: Object.fromEntries(REG.evaluators.map((e) => { const x = fbs.find((f) => f.project === r.project && f.evaluator === e.name);
      return [e.name, { runs: x?.n ?? 0, passed: x?.k ?? 0 }]; })) }));
}
async function evaluators(c: Ctx) {
  const vs = (c.env.EVALUATOR_VERSIONS ? JSON.parse(c.env.EVALUATOR_VERSIONS) : {}) as Record<string, string>;
  const [g, j] = await c.db.batch([
    c.db.prepare(`SELECT evaluator, version, count(*) AS n, sum(passed) AS k FROM rm_feedback WHERE ws = ? GROUP BY evaluator, version`).bind(c.ws),
    c.db.prepare(`SELECT evaluator, body FROM rm_feedback f WHERE ws = ? AND seq = (SELECT min(seq) FROM rm_feedback g WHERE g.ws = f.ws
      AND g.evaluator = f.evaluator)`).bind(c.ws)]);
  const groups = g.results as any[];
  const custom = [...(await customSpecs(c.db, c.ws)).values()].map((x) => ({ name: x.name, version: x.version,
    kind: x.spec.kind === "rule" ? "code" : "llm_judge", target: specTarget(x.spec),
    description: x.description, custom: { spec: x.spec, requirement: x.requirement, approved_by: x.by, approved_at: x.at, decision_id: x.id } }));
  const all = [...REG.evaluators, ...custom];
  const [cal, fbLab, tries] = await Promise.all([calibrated(c.db, c.ws), labelledFeedback(c), latestAttempts(c)]);
  const cur = (e: any): string => "custom" in e ? e.version : cal.get(e.name)?.at(-1)?.version ?? vs[e.name] ?? e.version;
  const outcome = await evaluatorOutcomes(c, all.map((e) => ({ name: e.name, version: cur(e) })));
  return all.map((reg) => {
    const mine = groups.filter((x) => x.evaluator === reg.name).sort((x, y) => (x.version < y.version ? -1 : 1));
    const sum = (k: string) => mine.reduce((acc, x) => acc + x[k], 0);
    const firstFb = (j.results as any[]).find((x) => x.evaluator === reg.name);
    // agreement: her labels carried to the current version (calibrate.labelled)
    const lab = labelled(fbLab.get(reg.name) ?? [], cur(reg)), t = tries.get(reg.name);
    return { ...reg, version: cur(reg), judge: firstFb ? JSON.parse(firstFb.body).judge : null, runs: sum("n"),
      passed: sum("k"), pass_rate: rate(sum("k"), sum("n")), labelled: lab.length, agreed: agreed(lab), agreement: rate(agreed(lab), lab.length),
      calibration: t ? calSummary(t) : null,
      versions: mine.map((x) => ({ version: x.version, runs: x.n, passed: x.k, pass_rate: rate(x.k, x.n) })), outcome: outcome[reg.name] };
  });
}
const customNames = async (c: Ctx) => new Set((await customSpecs(c.db, c.ws)).keys());
async function monitors(c: Ctx) {
  const n = new Map(((await c.db.prepare("SELECT monitor, count(*) AS n FROM rm_alerts WHERE ws = ? GROUP BY monitor").bind(c.ws).all()).results as any[])
    .map((r) => [r.monitor, r.n]));
  return REG.monitors.map((m) => ({ ...m, fired: n.get(m.name) ?? 0 }));
}
async function queues(c: Ctx) {
  const r = (await c.db.prepare("SELECT count(*) AS n, sum(label IS NULL) AS pending FROM rm_feedback WHERE ws = ? AND in_queue = 1").bind(c.ws).first<any>())!;
  return [{ ...REG.annotation_queue, item_count: r.n, pending: r.pending ?? 0, labelled: r.n - (r.pending ?? 0) }];
}
async function meta(c: Ctx) {
  const [k, g, src] = await c.db.batch([c.db.prepare("SELECT kind, count(*) AS n FROM log WHERE ws = ? GROUP BY kind ORDER BY kind").bind(c.ws),
    c.db.prepare("SELECT count(*) AS n FROM grade_pending WHERE ws = ?").bind(c.ws),
    c.db.prepare(`SELECT json_extract(body, '$.source.system') AS s, count(*) AS n FROM log WHERE ws = ? AND kind = 'event'
      GROUP BY json_extract(body, '$.source.system') ORDER BY 1`).bind(c.ws)]);
  // the sample's limits and clock belong to the sample workspaces only (SAMPLE_WORKSPACES, default "sample"); a
  // founder's own workspace must not read "Sample data" (briefs/selfhost-test.md row 13)
  const sample = (c.env.SAMPLE_WORKSPACES ?? "sample").split(",").map((x) => x.trim()).includes(c.ws);
  return { is_sample: sample, sample_now: sample ? REG.sample_now : null, connected: REG.connected, now: c.now(),
    log_rows: Object.fromEntries(k.results.map((r: any) => [r.kind, r.n])),
    rows_by_source: Object.fromEntries(src.results.map((r: any) => [r.s, r.n])), grading_backlog: (g.results[0] as any).n, limits: sample ? REG.limits : [] };
}

// ---- writes
async function body(req: Request, max = 8 * 1024 * 1024): Promise<string> {
  if (!(req.headers.get("content-type") ?? "").includes("application/json")) throw new Problem(415, "Unsupported media type", "send application/json");
  const text = await req.text();
  if (text.length > max) throw new Problem(413, "Payload too large", `body over ${max} bytes`);
  return text;
}
function parseObj(text: string): Obj {
  let v: J;
  try { v = parseKeep(text); } catch (e) { throw bad((e as Error).message); }
  if (!v || typeof v !== "object" || Array.isArray(v) || !(Object.getPrototypeOf(v) === Object.prototype)) throw bad("body must be a JSON object");
  return v as Obj;
}
function onlyFields(o: Obj, allowed: string[]) {
  const extra = Object.keys(o).filter((k) => !allowed.includes(k));
  if (extra.length) throw bad(`unexpected field(s): ${extra.join(", ")}`);
}
function idemKey(req: Request, required: boolean) {
  const key = req.headers.get("idempotency-key");
  if (key === null && !required) return null;
  if (!key || !/^[A-Za-z0-9._:-]{1,128}$/.test(key)) throw bad("send an Idempotency-Key header (1-128 of A-Z a-z 0-9 . _ : -)");
  return key;
}

async function ingest(req: Request, c: Ctx) {
  const key = idemKey(req, false), text = await body(req);
  const o = parseObj(text);
  onlyFields(o, ["rows"]);
  if (!Array.isArray(o.rows) || o.rows.length < 1) throw bad("rows must be a non-empty array");
  if (o.rows.length > 1000) throw new Problem(413, "Payload too large", "at most 1000 rows per request");
  const rows = o.rows as J[], drafts = rows.flatMap((x, n) => (isDraft(x) ? draftErrors(x, n) : []));
  if (drafts.length) throw new Problem(422, "Rows rejected", `${drafts.length} rule violation(s); nothing was appended`, { errors: drafts.slice(0, 50), error_count: drafts.length });
  const count = async () => (await c.db.prepare("SELECT count(*) AS n FROM log WHERE ws = ?").bind(c.ws).first<{ n: number }>())!.n;
  const r = await append(c, (last) => withDrafts(c, rows, last), key ? { idem: { scope: "ingest", key, reqHash: await sha(text),
    result: (x) => JSON.stringify({ added: x.added, duplicates: x.duplicates }) } } : {});
  if (r.replay) return json({ ...JSON.parse(r.replay), log_rows: await count(), replayed: true });
  return json({ added: r.added, duplicates: r.duplicates, log_rows: await count(), replayed: false });
}

/** Drafts completed at a stamp no earlier than the newest stored row; a draft already stored keeps its stored stamp, so
 *  it checks as a duplicate (same content) instead of an edit. Full shape B rows pass through untouched. */
async function withDrafts(c: Ctx, rows: J[], last: string | null): Promise<J[]> {
  if (!rows.some(isDraft)) return rows;
  const now = c.now(), stamp = last && last > now ? last : now;
  const first = await Promise.all(rows.map((x) => (isDraft(x) ? completeDraft(x, stamp) : x)));
  const stored = await lookup(c.db, c.ws, first.filter((x, n) => isDraft(rows[n])).map((x) => (x as Obj).id as string));
  return Promise.all(first.map((x, n) => { const s = isDraft(rows[n]) && stored.get((x as Obj).id as string);
    return s ? completeDraft(rows[n] as Obj, s.observed_at) : x; }));
}

const PROVIDERS = ["stub", "anthropic", "openai", "openai-compatible"] as const;
const KEY_HEADER = "x-provider-key";
const DEFAULT_HOSTS = ["api.anthropic.com", "api.openai.com", "api.runware.ai"]; // runware: OpenAI-compatible, base https://api.runware.ai/v1 (owner pick)

/** A BYOK endpoint: https, an allowed host, no credentials, query or fragment. Returns scheme + host + path only. */
export function cleanBaseUrl(raw: unknown, s: Settings, env: Env): string {
  if (typeof raw !== "string" || raw.length > 500) throw bad("base_url must be a URL string");
  let u: URL;
  try { u = new URL(raw); } catch { throw bad("base_url is not a URL"); }
  const dev = (env.DEV_INSECURE_HOSTS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (u.username || u.password || /@/.test(raw.split("/")[2] ?? "")) throw bad("base_url must not carry credentials; send the key in X-Provider-Key");
  if (u.search || u.hash || raw.includes("?") || raw.includes("#")) throw bad("base_url must not have a query string or fragment");
  if (u.protocol !== "https:" && !(u.protocol === "http:" && dev.includes(u.hostname))) throw bad("base_url must be https");
  if (![...DEFAULT_HOSTS, ...s.allowed_hosts, ...dev].includes(u.hostname)) throw bad(`base_url host ${u.hostname} is not allowed; add it to the workspace settings (allowed_hosts)`);
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
}

function stubDraft(v: Record<string, string>, version: string) {
  return version === "v1" ? `Hi ${v.first_name},\n\nFollowing up on my note from last week. Would a quick look be useful?`
    : `Hi ${v.first_name},\n\nAt the booth you said: "${v.booth_note}". Is that still the top issue for your team this quarter?`;
}
const randomHex = (n: number) => [...crypto.getRandomValues(new Uint8Array(n / 2))].map((b) => b.toString(16).padStart(2, "0")).join("");

async function playgroundOut(c: Ctx, id: string) {
  const r = await c.db.prepare(`SELECT i.body, (SELECT t.id FROM rm_traces t WHERE t.ws = i.ws AND t.person = i.tag) AS lead
    FROM rm_items i WHERE i.ws = ? AND i.collection = 'playground' AND i.id = ?`).bind(c.ws, id).first<any>();
  return { ...JSON.parse(r.body), lead_trace_id: r.lead ?? null };
}

async function playgroundRun(req: Request, c: Ctx) {
  const ikey = idemKey(req, false), text = await body(req, 64 * 1024);
  const o = plain(parseObj(text));
  onlyFields(o, ["trace_id", "prompt_version", "provider", "model", "base_url"]);
  if (typeof o.trace_id !== "string" || !/^tr_[0-9a-f]{16}$/.test(o.trace_id)) throw bad("trace_id must be a trace id (tr_ + 16 hex)");
  if (!Object.keys(REG.playground_prompts).includes(o.prompt_version)) throw bad(`prompt_version must be one of: ${Object.keys(REG.playground_prompts).join(", ")}`);
  if (!PROVIDERS.includes(o.provider)) throw bad(`provider must be one of: ${PROVIDERS.join(", ")}`);
  if (typeof o.model !== "string" || !o.model || o.model.length > 200) throw bad("model must be a non-empty string");
  const settings = await loadSettings(c.db, c.ws);
  const baseUrl = o.base_url == null ? null : cleanBaseUrl(o.base_url, settings, c.env);
  if (o.provider === "openai-compatible" && !baseUrl) throw bad("openai-compatible needs base_url");
  const key = req.headers.get(KEY_HEADER);
  if (o.provider !== "stub" && !key) throw bad(`send the provider key in the ${KEY_HEADER} header (it is never stored)`);
  const reqHash = await sha(canonical({ ...o, base_url: baseUrl }));
  if (ikey) {
    const prior = await c.db.prepare("SELECT req_hash, result FROM idem WHERE ws = ? AND scope = 'playground' AND key = ?").bind(c.ws, ikey).first<any>();
    if (prior) {
      if (prior.req_hash !== reqHash) throw new Problem(409, "Idempotency key reused", "this Idempotency-Key was used with a different request");
      return json({ created: false, run: await playgroundOut(c, JSON.parse(prior.result).id) });
    }
  }

  const trace = await one(c.db, "SELECT body FROM rm_traces WHERE ws = ? AND id = ?", c.ws, o.trace_id);
  if (!trace || !trace.person) throw notFound(`trace ${o.trace_id}`);
  const evs = (await c.db.prepare("SELECT body FROM log WHERE ws = ? AND kind = 'event' AND person_key = ?").bind(c.ws, trace.person)
    .all<{ body: string }>()).results.map((r) => JSON.parse(r.body))
    .sort((a, b) => ((a.occurred_at ?? a.observed_at) < (b.occurred_at ?? b.observed_at) ? -1 : 1));
  const find = (p: (e: any) => boolean) => evs.find(p);
  const badge = find((e) => e.event_name === "badge_scan")?.fields;
  const note = find((e) => e.event_name === "booth_note");
  const sent = evs.filter((e) => e.event_name === "email" && e.fields.action === "sent").at(-1);
  const contact = find((e) => e.event_name === "crm" && e.fields.action === "contact_created");
  if (!badge?.person_name || !sent || !contact) {
    throw new Problem(422, "Lead not runnable", "the follow-up prompt needs a badge scan with a name, a sent email and a CRM contact on this trace");
  }
  const vars: Record<string, string> = { first_name: badge.person_name.split(/\s+/)[0], title: badge.title, company: badge.company,
    booth_note: note ? note.fields.text : "(no booth note)", last_subject: sent.fields.subject, last_sent_at: sent.occurred_at };
  const prompt = (REG.playground_prompts as Record<string, string>)[o.prompt_version].replace(/\{(\w+)\}/g, (_, k) => vars[k]);
  const t = Date.now();
  const out = o.provider === "stub" ? { text: stubDraft(vars, o.prompt_version), error: null }
    : await complete(o.provider, o.model, baseUrl, key!, prompt);
  const latency = o.provider === "stub" ? 0 : Date.now() - t;
  const ranOn = o.provider === "stub" ? { provider: "stub", model: "stub-rules-v1" }
    : { provider: o.provider === "openai-compatible" && baseUrl?.startsWith("https://api.openai.com") ? "openai" : o.provider, model: o.model };
  const byok = o.provider === "stub" ? null : { provider: o.provider, model: o.model, base_url: baseUrl };
  const cp = (s: string) => [...s].length;
  const runId = "pg_" + randomHex(16); // random: two runs in the same second on the same lead never collide
  let evId = "";
  const r = await append(c, async (last) => {
    const now = c.now(), at = last && last > now ? last : now; // stamped: never before the newest stored row
    const run = { id: runId, created_at: at, agent: "playground", provider: ranOn.provider, model: ranOn.model,
      prompt: { id: "followup-draft", version: o.prompt_version }, input: vars, output: out.text,
      usage: { input_tokens: Math.floor(cp(prompt) / 4), output_tokens: Math.floor(cp(out.text ?? "") / 4) },
      cost_usd: 0, // shortcut: live providers are not priced yet (as in workspace/playground.py); add a per-model price table
      latency_ms: latency, status: out.error ? "error" : "ok", error: out.error,
      parent_call_id: null, links: { hubspot_contact_id: contact.raw.row.id, gmail_message_id: null }, byok };
    // the llmlog connector's mapping (backend/workspace/connectors/llmlog.py)
    const ev: Obj = { v: "b1", kind: "event", mapping_version: "m1", event_name: "llm", account_key: null, person_key: null,
      source: { system: "playground", source_ref: `playground:${run.id}`, account_ref: null, origin: "history", snapshot_as_of: null },
      occurred_at: at, occurred_at_precision: "exact", observed_at: at,
      raw: { row: run as unknown as Obj, row_hash: "sha256:" + (await sha(run as unknown as Obj)), unit: "activity" }, caveats: [],
      fields: { agent: "playground", provider: run.provider, model: run.model, prompt_id: "followup-draft", prompt_version: o.prompt_version,
        inputs: vars, output: out.text, tokens_in: run.usage.input_tokens, tokens_out: run.usage.output_tokens, cost_usd: 0,
        latency_ms: run.latency_ms, status: run.status, error: out.error, byok } as unknown as Obj };
    const row = await finish(ev, await eventId(ev));
    evId = row.id as string;
    return [row];
  }, { server: true, ...(ikey ? { idem: { scope: "playground", key: ikey, reqHash, result: () => JSON.stringify({ id: evId }) } } : {}) });
  if (r.replay) return json({ created: false, run: await playgroundOut(c, JSON.parse(r.replay).id) });
  return json({ created: true, run: await playgroundOut(c, evId) }, 201);
}

async function label(req: Request, c: Ctx, feedbackId: string) {
  const key = idemKey(req, true)!;
  const o = plain(parseObj(await body(req, 16 * 1024)));
  onlyFields(o, ["right", "by", "note"]);
  if (typeof o.right !== "boolean") throw bad("right must be true or false");
  if (typeof o.by !== "string" || !o.by.trim() || o.by.length > 200) throw bad("by must be a non-empty string");
  const note = o.note ?? null;
  if (note !== null && (typeof note !== "string" || note.length > 2000)) throw bad("note must be a string or null");
  const d = await one(c.db, "SELECT body FROM log WHERE ws = ? AND id = ? AND kind = 'decision'", c.ws, feedbackId);
  if (!d || d.layer !== "eval") throw notFound(`feedback ${feedbackId}`);
  const id = "oc_" + (await sha(["annotation", key])).slice(0, 20); // same scheme as the annotation export (annotations.py)
  const result = { kind: "review", right: o.right, by: o.by, note };
  const fb = async () => fbOut(await c.db.prepare(`SELECT ${FB} FROM rm_feedback WHERE ws = ? AND id = ?`).bind(c.ws, feedbackId).first());
  const replay = async () => {
    const prior = await one(c.db, "SELECT body FROM log WHERE ws = ? AND id = ?", c.ws, id);
    if (!prior) return null;
    if (prior.decision_id !== feedbackId || canonical(prior.result) !== canonical(result)) {
      throw new Problem(409, "Idempotency key reused", "this Idempotency-Key already labelled something else");
    }
    return json({ created: false, outcome_id: id, feedback: await fb() });
  };
  const early = await replay();
  if (early) return early;
  try {
    await append(c, async (last) => {
      const now = c.now();
      const at = [now, last ?? "", d.decided_at].reduce((a, b) => (b > a ? b : a)); // stamped: passes time order, after the decision
      return [await finish({ v: "b1", kind: "outcome", observed_at: at, decision_id: feedbackId, rule_id: d.resolution.rule_id,
        resolved_at: at, result } as Obj, id)];
    });
  } catch (e) {
    // a same-key request won the race: answer as its replay (same body) or 409 (different body)
    if (e instanceof Problem && e.status === 422) { const r = await replay(); if (r) return r; }
    throw e;
  }
  return json({ created: true, outcome_id: id, feedback: await fb() }, 201);
}

// ---- settings
async function putSettings(req: Request, c: Ctx) {
  const o = plain(parseObj(await body(req, 64 * 1024)));
  onlyFields(o, ["grading", "judge", "allowed_hosts", "evaluators"]);
  const s = defaults();
  if (!["on", "off"].includes(o.grading)) throw bad("grading must be on or off");
  s.grading = o.grading;
  if (!Array.isArray(o.allowed_hosts) || o.allowed_hosts.length > 50 || !o.allowed_hosts.every((h: unknown) => typeof h === "string" && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(h) && h.length <= 253)) {
    throw bad("allowed_hosts must be a list of at most 50 lower-case host names");
  }
  s.allowed_hosts = [...new Set(o.allowed_hosts as string[])].sort();
  if (o.judge !== null) {
    if (!o.judge || typeof o.judge !== "object") throw bad("judge must be an object or null");
    onlyFields(o.judge, ["provider", "model", "base_url"]);
    if (!PROVIDERS.includes(o.judge.provider)) throw bad(`judge.provider must be one of: ${PROVIDERS.join(", ")}`);
    if (typeof o.judge.model !== "string" || !o.judge.model || o.judge.model.length > 200) throw bad("judge.model must be a non-empty string");
    const baseUrl = o.judge.base_url == null ? null : cleanBaseUrl(o.judge.base_url, s, c.env);
    if (o.judge.provider === "openai-compatible" && !baseUrl) throw bad("openai-compatible needs judge.base_url");
    s.judge = { provider: o.judge.provider, model: o.judge.model, base_url: baseUrl };
  } else s.judge = null;
  if (!o.evaluators || typeof o.evaluators !== "object" || Array.isArray(o.evaluators)) throw bad("evaluators must be an object");
  const custom = await customNames(c);
  for (const [name, v] of Object.entries(o.evaluators as Record<string, any>)) {
    if (!(name in s.evaluators) && !custom.has(name)) throw bad(`unknown evaluator ${name}`);
    if (!v || typeof v !== "object") throw bad(`evaluators.${name} must be an object`);
    onlyFields(v, ["sample_rate", "daily_cap"]);
    if (typeof v.sample_rate !== "number" || v.sample_rate < 0 || v.sample_rate > 1) throw bad(`evaluators.${name}.sample_rate must be 0 to 1`);
    if (v.daily_cap !== null && !(Number.isInteger(v.daily_cap) && v.daily_cap >= 0 && v.daily_cap <= 1_000_000)) throw bad(`evaluators.${name}.daily_cap must be an integer 0 to 1000000, or null`);
    s.evaluators[name] = { sample_rate: v.sample_rate, daily_cap: v.daily_cap };
  }
  await c.db.prepare("INSERT INTO settings (ws, body) VALUES (?, ?) ON CONFLICT (ws) DO UPDATE SET body = excluded.body").bind(c.ws, JSON.stringify(s)).run();
  return json(s);
}

// ---- routes (relative to /v1/workspaces/{ws})
type Handler = (m: RegExpMatchArray, req: Request, c: Ctx, url: URL) => Promise<Response>;
const noQuery = (f: (m: RegExpMatchArray, c: Ctx, req: Request) => Promise<Response>): Handler => async (m, req, c, url) => { q(url).done(); return f(m, c, req); };
const listOf = (f: (c: Ctx) => Promise<any[]>): Handler => async (_m, _r, c, url) => { const a = q(url), p = a.page(); a.done(); return json(pageOf(await f(c), p)); };
const id = (m: RegExpMatchArray) => decodeURIComponent(m[1]);

const ROUTES: [string, RegExp, Handler][] = [
  ["GET", /^\/meta$/, noQuery(async (_m, c) => json(await meta(c)))],
  ["GET", /^\/settings$/, noQuery(async (_m, c) => json(await loadSettings(c.db, c.ws)))],
  ["PUT", /^\/settings$/, noQuery(async (_m, c, req) => putSettings(req, c))],
  ["GET", /^\/log$/, (_m, _r, c, url) => logPage(url, c)],
  ["POST", /^\/ingest$/, noQuery(async (_m, c, req) => ingest(req, c))],
  ["GET", /^\/ingest\/schema$/, noQuery(async () => json(INGEST_SCHEMA))],
  ["GET", /^\/ingest\/schema$/, noQuery(async () => json(INGEST_SCHEMA))],
  ["GET", /^\/projects$/, listOf(projects)],
  ["GET", /^\/projects\/([^/]+)$/, noQuery(async (m, c) => json((await projects(c)).find((p) => p.name === id(m)) ?? (() => { throw notFound(`project ${id(m)}`); })()))],
  ["GET", /^\/traces$/, (_m, _r, c, url) => traceList(url, c)],
  ["GET", /^\/accounts$/, (_m, _r, c, url) => accountList(url, c)],
  ["GET", /^\/traces\/([^/]+)$/, noQuery((m, c) => traceDetail(c, id(m)))],
  ["GET", /^\/spans\/([^/]+)$/, noQuery((m, c) => spanDetail(c, id(m)))],
  ["GET", /^\/channels$/, noQuery(async (_m, c) => json(await channelFunnels(c)))],
  ["GET", /^\/channels\/([^/]+)\/sends$/, noQuery(async (m, c) => json((await sends(c, id(m))) ?? (() => { throw notFound(`channel ${id(m)}`); })()))],
  ["GET", /^\/incidents$/, async (_m, _r, c, url) => json(await incidents.list(c, q(url), FUNNEL_NAMES))],
  ["GET", /^\/incidents\/([^/]+)$/, noQuery(async (m, c) => json((await incidents.one(c, id(m))) ?? (() => { throw notFound(`incident ${id(m)}`); })()))],
  ["POST", /^\/incidents\/([^/]+)\/status$/, noQuery(async (m, c, req) => {
    const o = plain(parseObj(await body(req, 16 * 1024))); onlyFields(o, ["status", "by", "note"]);
    return json((await incidents.setStatus(c, id(m), o, bad)) ?? (() => { throw notFound(`incident ${id(m)}`); })());
  })],
  ["GET", /^\/stats\/stage-legs$/, (_m, _r, c, url) => stageLegs(url, c)],
  ["GET", /^\/timeseries$/, (_m, _r, c, url) => timeseries(url, c)],
  ["GET", /^\/evaluators$/, listOf(evaluators)],
  ["GET", /^\/evaluators\/([^/]+)$/, noQuery(async (m, c) => json((await evaluators(c)).find((e) => e.name === id(m)) ?? (() => { throw notFound(`evaluator ${id(m)}`); })()))],
  ["GET", /^\/evaluators\/([^/]+)\/results$/, async (m, _r, c, url) => {
    const a = q(url), passed = a.bool("passed"), labelled = a.bool("labelled"), project = a.str("project", SLUG), trace = a.str("trace_id", /^tr_[0-9a-f]{16}$/);
    const [after, before] = a.range("after", "before"), p = a.page(); a.done();
    if (!REG.evaluators.some((e) => e.name === id(m)) && !(await customNames(c)).has(id(m))) throw notFound(`evaluator ${id(m)}`);
    const w = ["ws = ?", "evaluator = ?"], v: unknown[] = [c.ws, id(m)];
    if (passed !== null) { w.push("passed = ?"); v.push(+passed); }
    if (labelled !== null) w.push(labelled ? "label IS NOT NULL" : "label IS NULL");
    if (project) { w.push("project = ?"); v.push(project); }
    if (trace) { w.push("trace_id = ?"); v.push(trace); }
    if (after) { w.push("at >= ?"); v.push(after); }
    if (before) { w.push("at <= ?"); v.push(before); }
    return json(await paged(c.db, FB, "rm_feedback WHERE " + w.join(" AND "), v, "at DESC, id ASC", p, fbOut));
  }],
  ["GET", /^\/monitors$/, listOf(monitors)],
  ["GET", /^\/alerts$/, async (_m, _r, c, url) => {
    const a = q(url), monitor = a.str("monitor", NAME), project = a.str("project", SLUG), trace = a.str("trace_id", /^tr_[0-9a-f]{16}$/);
    const [after, before] = a.range("after", "before"), p = a.page(); a.done();
    const w = ["ws = ?"], v: unknown[] = [c.ws];
    for (const [sql, val] of [["monitor = ?", monitor], ["project = ?", project], ["trace_id = ?", trace], ["fired_at >= ?", after], ["fired_at <= ?", before]] as const) {
      if (val !== null) { w.push(sql); v.push(val); }
    }
    return json(await paged(c.db, AL, "rm_alerts WHERE " + w.join(" AND "), v, "fired_at DESC, id ASC", p, alOut));
  }],
  ["GET", /^\/datasets$/, listOf(async () => [])], // none since the speed replay went (2026-12-07)
  ["GET", /^\/datasets\/([^/]+)\/examples$/, async (m, _r, c, url) => {
    const a = q(url), p = a.page(); a.done();
    // no dataset: the sample's only one fed the first-email speed replay (owner rejected the premise, 2026-12-07)
    throw notFound(`dataset ${id(m)}`);
  }],
  ["GET", /^\/experiments$/, listOf(async (c) => (await experiments(c)).map(({ rows: _r, ...x }) => x))],
  ["GET", /^\/experiments\/([^/]+)$/, noQuery(async (m, c) => {
    const x = (await experiments(c)).find((e) => e.id === id(m));
    if (!x) throw notFound(`experiment ${id(m)}`);
    const { rows: _r, ...rest } = x;
    return json(rest);
  })],
  ["GET", /^\/experiments\/([^/]+)\/rows$/, async (m, _r, c, url) => {
    const a = q(url), arm = a.oneOf("arm", ["acted", "ignored", "open"] as const), p = a.page(); a.done();
    const x = (await experiments(c)).find((e) => e.id === id(m));
    if (!x) throw notFound(`experiment ${id(m)}`);
    return json(pageOf(x.rows.filter((r) => arm === null || r.arm === arm), p));
  }],
  ["GET", /^\/playground\/runs$/, async (_m, _r, c, url) => {
    const a = q(url), p = a.page(); a.done();
    return json(await paged(c.db, "i.body, (SELECT t.id FROM rm_traces t WHERE t.ws = i.ws AND t.person = i.tag) AS lead",
      "rm_items i WHERE i.ws = ? AND i.collection = 'playground'", [c.ws], "i.ord DESC", p, (r) => ({ ...JSON.parse(r.body), lead_trace_id: r.lead ?? null })));
  }],
  ["POST", /^\/playground\/runs$/, noQuery(async (_m, c, req) => playgroundRun(req, c))],
  ["GET", /^\/annotation-queues$/, listOf(queues)],
  ["GET", /^\/annotation-queues\/([^/]+)\/items$/, async (m, _r, c, url) => {
    const a = q(url), status = a.oneOf("status", ["pending", "labelled"] as const), p = a.page(); a.done();
    if (id(m) !== REG.annotation_queue.name) throw notFound(`annotation queue ${id(m)}`);
    // the lead each item is about, so a queue view needs no trace download to name it
    const lead = `(SELECT json_object('name', t.name, 'company', json_extract(t.body, '$.company'), 'project', t.project) FROM rm_traces t
      WHERE t.ws = f.ws AND t.id = f.trace_id) AS lead`;
    return json(await paged(c.db, `${FB}, ${lead}`, "rm_feedback f WHERE ws = ? AND in_queue = 1" + (status ? ` AND label IS ${status === "labelled" ? "NOT " : ""}NULL` : ""),
      [c.ws], "at ASC, id ASC", p, (r) => ({ ...fbOut(r), lead: r.lead ? JSON.parse(r.lead) : null })));
  }],
  ["POST", /^\/feedback\/([^/]+)\/label$/, noQuery(async (m, c, req) => label(req, c, id(m)))],
  // bring-your-own evals (evals.ts)
  ["GET", /^\/context-docs$/, noQuery(async (_m, c) => json(await getDocs(c)))],
  ["PUT", /^\/context-docs$/, noQuery(async (_m, c, req) => json(await putDocs(plain(parseObj(await body(req, 256 * 1024))), c)))],
  ["GET", /^\/eval-datasets$/, listOf(listDatasets)],
  ["GET", /^\/eval-datasets\/([^/]+)$/, noQuery(async (m, c) => json(await getDataset(c, id(m))))],
  ["PUT", /^\/eval-datasets\/([^/]+)$/, noQuery(async (m, c, req) => json(await putDataset(plain(parseObj(await body(req, 1024 * 1024))), c, id(m))))],
  ["POST", /^\/evaluators\/drafts$/, noQuery(async (_m, c, req) => json(await draft(plain(parseObj(await body(req, 64 * 1024))), c)))],
  ["POST", /^\/evaluators\/preview$/, noQuery(async (_m, c, req) => json(await preview(plain(parseObj(await body(req, 64 * 1024))), c)))],
  ["POST", /^\/evaluators$/, noQuery(async (_m, c, req) => {
    const key = idemKey(req, true)!, r = await approve(plain(parseObj(await body(req, 64 * 1024))), c, key);
    return json(r, r.created ? 201 : 200);
  })],
  ["GET", /^\/export\/otel$/, noQuery(async () => { throw new Problem(501, "Not implemented",
    "OTel export (to her LangSmith or Langfuse) is not built yet; read the whole log in order from GET .../log instead"); })],
  // her HubSpot portal (hubspot.ts, api/HUBSPOT.md)
  ["GET", /^\/connectors\/hubspot$/, noQuery(async (_m, c) => hubspot.status(c))],
  ["POST", /^\/connectors\/hubspot\/install$/, noQuery(async (_m, c, req) => {
    const text = (req.headers.get("content-type") ?? "").includes("application/json") ? await body(req, 4096) : "";
    const o = text.trim() ? plain(parseObj(text)) : {};
    onlyFields(o, ["return_to"]);
    return hubspot.install(c, o);
  })],
  ["POST", /^\/connectors\/hubspot\/token$/, noQuery(async (_m, c, req) => {
    const o = plain(parseObj(await body(req, 4096)));
    onlyFields(o, ["token"]);
    if (typeof o.token !== "string" || !/^[\x21-\x7e]{10,512}$/.test(o.token)) throw new Problem(400, "Bad request", "token must be a HubSpot private app access token");
    return hubspot.connectToken(c, o.token);
  })],
  ["POST", /^\/connectors\/hubspot\/backfill$/, noQuery(async (_m, c) => hubspot.restartBackfill(c))],
  // MCP (mcp.ts): every tool is an internal request through route() with the caller's own token
  ["POST", /^\/mcp$/, noQuery(async (_m, c, req) => mcp(req, c, new URL(req.url), (r) => route(r, c.env, new URL(r.url))))],
];

/** A workspace this deployment serves, for requests that prove themselves another way (signed state, signature). */
const servedContext = (env: Env) => async (ws: string) => {
  if (!workspaces(env).includes(ws)) throw notFound(`workspace ${ws}`);
  return context(env, ws);
};

async function route(req: Request, env: Env, url: URL): Promise<Response> {
  try {
    if (url.pathname === "/oauth/hubspot/callback" || url.pathname === "/webhooks/hubspot") {
      const want = url.pathname === "/webhooks/hubspot" ? "POST" : "GET";
      if (req.method !== want) throw new Problem(405, "Method not allowed", `${req.method} is not allowed on ${url.pathname}`);
      return want === "GET" ? await hubspot.callback(url, env, servedContext(env)) : await hubspot.webhook(req, env, servedContext(env));
    }
    const m = /^\/v1\/workspaces\/([^/]+)(\/.*)$/.exec(url.pathname);
    if (!m) throw notFound(`path ${url.pathname}`);
    const rest = m[2], hits = ROUTES.filter(([, rx]) => rx.test(rest));
    if (!hits.length) throw notFound(`path ${url.pathname}`);
    const route = hits.find(([meth]) => meth === req.method);
    if (!route) throw new Problem(405, "Method not allowed", `${req.method} is not allowed on ${url.pathname}`);
    const c = await authorize(req, env, decodeURIComponent(m[1]));
    return await route[2](rest.match(route[1])!, req, c, url);
  } catch (e) {
    if (e instanceof Problem) return problem(e, url.pathname);
    console.error("unhandled:", (e as Error).name, (e as Error).message); // never the request headers: they may hold a key
    return problem(new Problem(500, "Internal error", "the server failed"), url.pathname);
  }
}

/** DEV_INSECURE_HOSTS lets the tests call a mock provider over http; a deployed copy must never run with it. */
export const insecureOutsideLocal = (env: Env, url: URL) => !!(env.DEV_INSECURE_HOSTS ?? "").trim() && !["localhost", "127.0.0.1"].includes(url.hostname);

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (insecureOutsideLocal(env, url)) {
      return problem(new Problem(500, "Misconfigured deployment", "DEV_INSECURE_HOSTS is a local test setting; remove it from this deployment"), url.pathname);
    }
    const h = cors(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
    const res = await route(req, env, url);
    for (const [k, v] of Object.entries(h)) res.headers.set(k, v);
    return res;
  },

  /** Graders: a nudge per workspace; the work list (grade_pending) lives in D1, so a lost or repeated message is harmless. */
  async queue(batch: MessageBatch<{ ws: string; hubspot?: hubspot.HubJob }>, env: Env): Promise<void> {
    for (const m of batch.messages) { // connector jobs: one at a time, each retried on its own (a 429 or 5xx from HubSpot)
      const job = m.body.hubspot;
      if (!job) continue;
      try {
        if (workspaces(env).includes(m.body.ws) && (await hubspot.step(await context(env, m.body.ws), job)) && env.GRADE_QUEUE) {
          await env.GRADE_QUEUE.send({ ws: m.body.ws, hubspot: job });
        }
        m.ack();
      } catch (e) {
        console.error(`hubspot ${m.body.ws}:`, (e as Error).message);
        m.retry();
      }
    }
    for (const ws of new Set(batch.messages.filter((m) => !m.body.hubspot).map((m) => m.body.ws))) {
      if (!workspaces(env).includes(ws)) continue;
      const d = await drain(await context(env, ws));
      if (d.more && env.GRADE_QUEUE) await env.GRADE_QUEUE.send({ ws });
    }
    for (const m of batch.messages) if (!m.body.hubspot) m.ack();
  },

  /** Monitors and due evaluator results, every 15 minutes (wrangler.toml [triggers]). */
  async scheduled(_ev: ScheduledController, env: Env): Promise<void> {
    for (const ws of workspaces(env)) {
      try { await tick(await context(env, ws)); } catch (e) { console.error(`tick ${ws}:`, (e as Error).message); }
    }
  },
};

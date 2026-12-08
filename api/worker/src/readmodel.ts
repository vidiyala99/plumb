// Read-model pieces: a port of backend/workspace/{traces,outcomes,experiment,readout}.py and the connectors' keys and
// parents. Pure functions of log rows; store.ts decides which rows to recompute on each append. The contract tests
// check every number against the Python readout of the same log.
import REG from "./registry.json";
import { canonical, hmacHex, hubTs, iso, ms, pyRound } from "./canon";

type Row = any;
const HOUR = 3600e3, DAY = 24 * HOUR;
const FAR = Date.UTC(9999, 0, 1);
export const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// ---- connectors: ids a record exposes (keys) and ids it hangs off (parents), from the source's own ids
const header = (m: Row) => Object.fromEntries(m.payload.headers.map((h: Row) => [h.name.toLowerCase(), h.value]));
const CONNECT: Record<string, { keys: (e: Row) => string[]; parents: (e: Row) => string[] }> = {
  socio: { keys: (e) => [e.source.source_ref],
    parents: (e) => (e.event_name === "booth_note" ? [e.source.source_ref.replace(/:note$/, "")] : []) },
  hubspot: {
    keys: (e) => (e.fields.action !== "stage_changed" ? [`hs:${e.raw.row.object}:${e.raw.row.id}`] : []),
    parents: (e) => e.fields.action === "stage_changed" ? [`hs:${e.raw.row.object}:${e.raw.row.id}`]
      : e.fields.action === "deal_created" || ["email", "meeting", "call"].includes(e.raw.row.object)
        ? (e.raw.row.associations?.contacts?.results ?? []).map((x: Row) => `hs:contact:${x.id}`) : [] },
  gmail: { keys: (e) => [`msgid:${header(e.raw.row)["message-id"]}`, `gmail:${e.raw.row.id}`],
    parents: (e) => { const h = header(e.raw.row); return [...("in-reply-to" in h ? [`msgid:${h["in-reply-to"]}`] : []), `drafted:gmail:${e.raw.row.id}`]; } },
  "google-calendar": { keys: (e) => [`gcal:${e.raw.row.id}`],
    parents: (e) => { const p = e.raw.row.extendedProperties?.private?.rebookOf; return p ? [`gcal:${p}`] : []; } },
  "call-recorder": { keys: (e) => [`recorder:${e.raw.row.id}`], parents: (e) => [`gcal:${e.raw.row.meeting_id}`] },
  segment: { keys: (e) => [`segment:${e.raw.row.messageId}`, ...(e.raw.row.event === "Signed Up" ? [`seguser:${e.raw.row.userId}`] : [])],
    parents: (e) => (e.raw.row.event !== "Signed Up" ? [`seguser:${e.raw.row.userId}`] : []) },
};
const llm = { keys: (e: Row) => { const c = e.raw.row; return [`llm:${c.id}`, ...(c.links?.gmail_message_id ? [`drafted:gmail:${c.links.gmail_message_id}`] : [])]; },
  parents: (e: Row) => { const c = e.raw.row; return c.parent_call_id ? [`llm:${c.parent_call_id}`] : [`hs:contact:${c.links?.hubspot_contact_id}`]; } };
CONNECT["llm-log"] = llm; CONNECT.playground = llm;
const NONE = { keys: () => [], parents: () => [] };
const conn = (e: Row) => CONNECT[e.source.system] ?? NONE; // shortcut: an unknown source system gets flat spans

/** connectors/hubspot.py channel(): the HubSpot contact's original traffic source; the drill-down holding utm_campaign
 *  depends on the source. null when no contact carries a source. */
export const CHANNELS = ["ORGANIC_SEARCH", "PAID_SEARCH", "EMAIL_MARKETING", "SOCIAL_MEDIA", "REFERRALS", "OTHER_CAMPAIGNS",
  "DIRECT_TRAFFIC", "OFFLINE", "PAID_SOCIAL", "AI_REFERRALS"] as const;
const CAMPAIGN_IN: Record<string, number> = { PAID_SEARCH: 1, EMAIL_MARKETING: 1, OTHER_CAMPAIGNS: 1, SOCIAL_MEDIA: 2, PAID_SOCIAL: 2, AI_REFERRALS: 2 };
export function channelOf(evs: Row[]) {
  const c = evs.find((e) => e.source.system === "hubspot" && e.fields.action === "contact_created" && e.raw.row.properties?.hs_analytics_source);
  if (!c) return null;
  const p = c.raw.row.properties, k = CAMPAIGN_IN[p.hs_analytics_source];
  const d1 = p.hs_analytics_source_data_1 ?? null, d2 = p.hs_analytics_source_data_2 ?? null;
  return { source: p.hs_analytics_source, detail: k === 1 ? d2 : d1, campaign: k === 1 ? d1 : k === 2 ? d2 : p.lead_campaign ?? null,
    latest_source: p.hs_latest_source ?? null };
}

// ---- stages and outcomes (workspace/outcomes.py)
export const eventKey = (e: Row) => [e.event_name, ...(e.fields?.action ? [`${e.event_name}:${e.fields.action}`] : [])];
export const eventTime = (e: Row): string => e.occurred_at ?? e.observed_at;
export const first = (evs: Row[], pred: (e: Row) => boolean) => evs.find(pred) ?? null;
export const isSent = (e: Row) => e.event_name === "email" && e.fields.action === "sent";
export const anchorOf = (evs: Row[]) => first(evs, (e) => e.event_name === "badge_scan") ??
  first(evs, (e) => e.event_name === "crm" && e.fields.action === "contact_created");
const matches = (e: Row, pats: string[]) => eventKey(e).some((k) => pats.includes(k));
function within(evs: Row[], t0: number, rule: Row) {
  const end = t0 + rule.within_days * DAY;
  return evs.some((e) => e.occurred_at && t0 <= ms(e.occurred_at) && ms(e.occurred_at) <= end && matches(e, rule.matches));
}
export const reference = (acct: Row[], t0: number) =>
  ({ meeting_14d: within(acct, t0, REG.rules.push), replied_30d: within(acct, t0, REG.rules.drop) });
const STAGE_OF = REG.stage_of as Record<string, string>;

export function stagesOf(evs: Row[]): [string, string][] {
  const out: [string, string][] = [["entered", eventTime(evs[0])]];
  for (const k of REG.stages.slice(1)) {
    const prev = out.at(-1)![1];
    const e = first(evs, (e) => eventTime(e) >= prev && STAGE_OF[eventKey(e).at(-1)] === k);
    if (e) out.push([k, eventTime(e)]);
  }
  return out;
}

export function outcomeBase(evs: Row[], acct: Row[]): [string, string | null] {
  const a = anchorOf(evs);
  const t0 = a?.occurred_at ? ms(a.occurred_at) : ms(eventTime(evs[0]));
  const ref = reference(acct, t0);
  if (ref.meeting_14d) return ["meeting_14d", null];
  if (ref.replied_30d) return ["replied_30d", null];
  const sent = first(evs, isSent);
  if (!sent) return ["no_first_email", null];
  return ["emailed", iso(ms(eventTime(sent)) + REG.stall_after_h * HOUR)];
}
export const outcomeAt = (base: string, stallAt: string | null, now: string) =>
  base !== "emailed" ? base : now >= stallAt! ? "stalled_first_email" : "moving";

// ---- traces (workspace/traces.py)
const INPUTS: Record<string, string[]> = { llm: ["agent", "provider", "model", "prompt_id", "prompt_version", "inputs"],
  email: ["action", "subject"], crm: ["action"], meeting: ["action"], product: ["action"] };

export const traceId = async (key: CryptoKey, project: string, person: string | null) =>
  "tr_" + (await hmacHex(key, canonical([project, person]))).slice(0, 16);
/** traces.py rollup_id / span_id: a deal or account trace, and its span for an event that also sits on a lead trace. */
export const rollupId = async (key: CryptoKey, kind: string, k: string) => "tr_" + (await hmacHex(key, canonical(["rollup", kind, k]))).slice(0, 16);
const spanId = async (key: CryptoKey, tid: string, event: string) => "sp_" + (await hmacHex(key, canonical([tid, event]))).slice(0, 16);

const byTime = (a: Row, b: Row) => cmp(eventTime(a), eventTime(b)) || cmp(a.id, b.id);
export function byPerson(events: Row[]): [string, Row[]][] {
  const out = new Map<string, Row[]>();
  for (const e of events) if (e.person_key) (out.get(e.person_key) ?? out.set(e.person_key, []).get(e.person_key)!).push(e);
  return [...out.entries()].sort((a, b) => cmp(a[0], b[0])).map(([p, evs]) => [p, evs.sort(byTime)]);
}
export const looseProject = (e: Row): string => e.fields?.campaign || "unattributed";
export const traced = (e: Row) => e.source.system !== "playground"; // playground runs are listed under the playground

/** Python groups(): [(project, person|null, events by time)]. */
export function groupsOf(events: Row[]): [string, string | null, Row[]][] {
  const out: [string, string | null, Row[]][] = byPerson(events).map(([p, evs]) => [projectOf(evs), p, evs]);
  const loose = new Map<string, Row[]>();
  for (const e of events) if (!e.person_key && traced(e)) (loose.get(looseProject(e)) ?? loose.set(looseProject(e), []).get(looseProject(e))!).push(e);
  for (const [p, evs] of [...loose.entries()].sort((a, b) => cmp(a[0], b[0]))) out.push([p, null, evs.sort(byTime)]);
  return out;
}

export function projectOf(evs: Row[]): string {
  const tagged = [...evs].sort((a, b) => cmp(eventTime(a), eventTime(b))).filter((e) => e.fields.campaign);
  return tagged.length ? tagged[0].fields.campaign : "unattributed";
}

const durationS = (e: Row) => (e.event_name === "llm" ? e.fields.latency_ms / 1000 : e.fields.duration_s ?? 0);
const status = (e: Row) => (e.fields.status === "error" || e.fields.action === "no_show" ? "error" : "ok");

function span(e: Row, tid: string, parent: string) {
  const f = e.fields, keep = INPUTS[e.event_name] ?? [], isLlm = e.event_name === "llm", start = eventTime(e);
  const inputs: Row = {}, outputs: Row = {};
  for (const k of keep) inputs[k] = f[k];
  for (const k of Object.keys(f)) if (!keep.includes(k) && k !== "by") outputs[k] = f[k];
  return { id: e.id, trace_id: tid, parent_id: parent, name: isLlm ? `llm:${f.agent}` : eventKey(e).at(-1),
    run_type: isLlm ? "llm" : e.event_name, source: e.source.system,
    source_record: { system: e.source.system, ref: e.source.source_ref }, start,
    end: iso(ms(start) + durationS(e) * 1000), duration_s: durationS(e),
    time_from: e.occurred_at ? "occurred_at" : "observed_at", by: f.by ?? null, status: status(e),
    inputs, outputs, tokens: isLlm ? f.tokens_in + f.tokens_out : 0, cost_usd: isLlm ? f.cost_usd : 0 };
}

/** traces.py contact_name: the HubSpot contact's first and last name, for a lead with no badge scan. */
const contactName = (evs: Row[]) => {
  const p = evs.find((e) => e.source.system === "hubspot" && e.fields.action === "contact_created")?.raw.row.properties ?? {};
  return [p.firstname, p.lastname].filter(Boolean).join(" ") || null;
};
const stageRows = (path: [string, string][]) => path.map(([stage, at], i) => ({ stage, entered_at: at, left_at: path[i + 1]?.[1] ?? null,
  wait_s: path[i + 1] ? Math.max(0, (ms(path[i + 1][1]) - ms(at)) / 1000) : null })); // the open stage's wait is filled at read

/** One trace and its spans. evs sorted by time; order(id) = log position (aliases resolve in append order).
 *  acct: the events the outcome's reference window reads (the lead's account; a rollup's own events). */
export async function traceFor(key: CryptoKey, project: string, person: string | null, evs: Row[],
  order: (id: string) => number, acct: Row[], rollup?: { tid: string; kind: string }) {
  const tid = rollup?.tid ?? await traceId(key, project, person), kind = rollup?.kind ?? "lead";
  const alias = new Map<string, string>();
  for (const e of [...evs].sort((a, b) => order(a.id) - order(b.id))) for (const k of conn(e).keys(e)) if (!alias.has(k)) alias.set(k, e.id);
  const kids: Row[] = evs.map((e) => span(e, tid, conn(e).parents(e).map((k) => alias.get(k)).find((x) => x !== undefined) ?? tid));
  if (rollup) {
    const sid = new Map(await Promise.all(kids.map(async (s) => [s.id, await spanId(key, tid, s.id)] as [string, string])));
    for (const s of kids) Object.assign(s, { event_id: s.id, id: sid.get(s.id), parent_id: sid.get(s.parent_id) ?? tid });
  }
  const badge = evs.find((e) => e.event_name === "badge_scan")?.fields ?? {};
  const start = kids[0].start, end = kids.map((s) => s.end).reduce((a, b) => (b > a ? b : a));
  const st = kids.some((s) => s.status === "error") ? "error" : "ok";
  const root = { id: tid, trace_id: tid, parent_id: null, name: kind, run_type: "chain", source: null, source_record: null, start, end,
    duration_s: (ms(end) - ms(start)) / 1000, time_from: kids[0].time_from, by: null, status: st,
    inputs: { person, account: evs[0].account_key }, outputs: {}, tokens: 0, cost_usd: 0 };
  const path = stagesOf(evs);
  const stages = stageRows(path);
  const [base, stallAt] = outcomeBase(evs, acct);
  const trace: Row = { id: tid, kind, project, person, account: evs[0].account_key,
    name: person ? badge.person_name || contactName(evs) || person : "Unattributed events", company: badge.company ?? null,
    rating: badge.rating ?? null, start, end, span_count: kids.length + 1, error_count: kids.filter((s) => s.status === "error").length,
    llm_calls: kids.filter((s) => s.run_type === "llm").length, tokens: kids.reduce((a, s) => a + s.tokens, 0),
    cost_usd: pyRound(kids.reduce((a, s) => a + s.cost_usd, 0), 6), status: st, stages, current_stage: path.at(-1)![0],
    channel: channelOf(evs), deal: null };
  return { trace, spans: [root, ...kids] as Row[], base, stallAt: stallAt as string | null };
}

/** A stored trace body as of `now`: the open stage's wait and the time-dependent outcome. */
export function traceAt(t: Row, base: string, stallAt: string | null, now: string) {
  const stages = t.stages.map((s: Row) => s.left_at ? s : { ...s, wait_s: Math.max(0, (ms(now) - ms(s.entered_at)) / 1000) });
  return { ...t, stages, outcome: outcomeAt(base, stallAt, now) };
}

// ---- feedback and alerts (workspace/readout.py)
export const registryKind = (d: Row) => REG.evaluators.find((x) => x.name === d.decided_by.name)?.kind ?? (d.decided_by.kind === "model" ? "llm_judge" : "code");
export const inQueue = (d: Row) => d.layer === "eval" && d.decided_by.kind === "model" && (d.decided_by.name === "demo_covered_booth_pain" || !d.passed);
export const isAlert = (d: Row) => d.layer === "stall" && d.decided_by.name.startsWith("monitor:");
export const feedbackOf = (d: Row) => ({ id: d.id, evaluator: d.decided_by.name, version: d.decided_by.version, kind: registryKind(d),
  project: d.funnels[0], span_id: d.target_event, at: d.decided_at, passed: d.passed, rationale: d.rationale, judge: d.judge,
  in_queue: inQueue(d) });
export const labelOf = (o: Row) => ({ right: o.result.right, by: o.result.by, at: o.resolved_at, note: o.result.note });
export const alertOf = (d: Row) => ({ id: d.id, monitor: d.decided_by.name.replace(/^monitor:/, ""), version: d.decided_by.version,
  project: d.funnels[0], span_id: d.stall_event, fired_at: d.decided_at, reason: d.reason });
export const playgroundOf = (e: Row) => ({ id: e.id, at: e.occurred_at, prompt_id: e.fields.prompt_id, prompt_version: e.fields.prompt_version,
  byok: e.fields.byok, ran_on: { provider: e.fields.provider, model: e.fields.model }, inputs: e.fields.inputs,
  output: e.fields.output, status: e.fields.status, error: e.fields.error, latency_ms: e.fields.latency_ms });

// ---- experiment replay (workspace/experiment.py)
const day = (t: number) => iso(t).slice(0, 10);

/** people: the dataset project's leads [(person, events by time)]; acct(account) -> that account's events;
 *  graded: "person|evaluator" -> the latest eval decision id. */
export async function replay(key: CryptoKey, people: [string, Row[]][], acct: (a: string) => Row[], graded: Map<string, string>) {
  const scans = new Map<string, number>();
  for (const [, evs] of people) if (anchorOf(evs)!.event_name === "badge_scan") scans.set(evs[0].account_key, (scans.get(evs[0].account_key) ?? 0) + 1);
  const rows: Row[] = [];
  for (const [person, evs] of people) {
    const a = anchorOf(evs)!, sent = first(evs, isSent), t0 = ms(a.occurred_at);
    const base = sent ? ms(sent.occurred_at) : null, routed = (scans.get(evs[0].account_key) ?? 0) >= 2;
    const cands = [base, t0 + REG.change.within_h * HOUR].filter((x): x is number => x !== null);
    rows.push({ trace_id: await traceId(key, REG.dataset.project, person), anchor_id: a.id, person, account: evs[0].account_key,
      company: a.fields.company ?? null, scan_at: a.occurred_at, routed, base_at: base, base_by: sent ? sent.fields.by : null,
      cand_at: routed ? Math.min(...cands) : base, past_decision: graded.get(`${person}|followup_24h`) ?? null,
      ...reference(acct(evs[0].account_key), t0) });
  }
  // AE capacity = the most first emails the AE sent on one day in this dataset (measured, not assumed)
  const aeDays = new Map<string, number>();
  for (const r of rows) if (r.base_by === REG.change.route_to) aeDays.set(day(r.base_at), (aeDays.get(day(r.base_at)) ?? 0) + 1);
  const cap = Math.max(0, ...aeDays.values());
  const load = new Map<string, number>();
  const order = [...rows].sort((a, b) => Number(!a.routed) - Number(!b.routed) || (a.cand_at ?? FAR) - (b.cand_at ?? FAR));
  for (const r of order) {
    if (r.cand_at !== null && (r.routed || r.base_by === REG.change.route_to)) {
      const d = day(r.cand_at);
      load.set(d, (load.get(d) ?? 0) + 1);
      if (load.get(d)! > cap) r.cand_at += DAY; // shortcut (as in Python): overflow slips one day, no cascade
    }
  }
  for (const r of rows) {
    const t0 = ms(r.scan_at);
    for (const arm of ["base", "cand"]) {
      const at = r[`${arm}_at`];
      delete r[`${arm}_at`];
      const h = at === null ? null : pyRound((at - t0) / HOUR, 1);
      r[arm] = { first_touch_h: h, followup_24h: h !== null && h <= 24 };
    }
    r.flip = !r.base.followup_24h && r.cand.followup_24h ? "win" : r.base.followup_24h && !r.cand.followup_24h ? "loss" : null;
  }
  const n = rows.length, count = (p: (r: Row) => boolean) => rows.filter(p).length;
  const rate = (p: (r: Row) => boolean) => count((r) => p(r) && r.meeting_14d) / Math.max(1, count(p));
  const fast = (r: Row) => r.base.followup_24h, slow = (r: Row) => !r.base.followup_24h;
  const lift = rate(fast) - rate(slow);
  const wins = count((r) => r.flip === "win"), losses = count((r) => r.flip === "loss"), meetings = count((r) => r.meeting_14d);
  const summary = { leads: n, routed: count((r) => r.routed), ae_daily_capacity: cap,
    base_pass: count((r) => r.base.followup_24h), cand_pass: count((r) => r.cand.followup_24h), wins, losses,
    meetings_14d: meetings, meeting_rate_if_fast: pyRound(rate(fast), 3), meeting_rate_if_slow: pyRound(rate(slow), 3),
    est_meetings_14d: meetings + pyRound((wins - losses) * lift), effect_pts: 0 };
  summary.effect_pts = n ? pyRound((100 * (summary.cand_pass - summary.base_pass)) / n, 1) : 0;
  return { rows, summary };
}

export const experimentOf = (d: Row) => ({ id: d.id, dataset: REG.dataset.name, change: REG.change, decided_at: d.decided_at,
  metric: d.metric, predicted_effect_pts: d.predicted_effect_pts, predicted: d.predicted, flips: d.flips,
  resolution: d.resolution, limits: REG.experiment_limits });

// ---- nearest-rank quantiles (the design's quant(), b.js)
export function quantiles(v: number[]) {
  const s = [...v].sort((a, b) => a - b);
  const q = (p: number) => (s.length ? s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))] : null);
  return { n: s.length, p25: q(0.25), p50: q(0.5), p75: q(0.75), p90: q(0.9) };
}

// ---- deal and account traces (traces.py rollups, outcomes.py deal_path; briefs/deal-account-traces.md)
const FREE_MAIL = new Set(REG.free_mail as string[]);
const hub = (e: Row, action?: string) => e.source.system === "hubspot" && (action === undefined || e.fields.action === action);
const uniqByTime = (evs: Row[]) => [...new Map(evs.map((e) => [e.id, e])).values()].sort(byTime);

/** A lead's account trace key: its email domain, else (free-mail) its contact's HubSpot company, else null. */
export function accountKey(evs: Row[]): string | null {
  const k = evs[0].account_key;
  if (k && !FREE_MAIL.has(k)) return k;
  for (const e of evs) if (hub(e, "contact_created")) {
    const c = e.raw.row.associations?.companies?.results?.[0];
    if (c) return `hubspot-company:${c.id}`;
  }
  return null;
}

export function dealPath(own: Row[]): [string, string][] {
  let hist: [string, string][] = own.filter((e) => e.fields.action === "stage_changed" && e.raw.row.property === "dealstage")
    .map((e) => [e.fields.stage, eventTime(e)]);
  if (!hist.length) { const c = own.find((e) => e.fields.action === "deal_created")!; hist = [[c.raw.row.properties.dealstage || "unknown", eventTime(c)]]; }
  const out: [string, string][] = [];
  for (const [k, at] of [...hist].sort((a, b) => cmp(a[1], b[1]))) if (!out.length || out.at(-1)![0] !== k) out.push([k, at]);
  return out;
}
export const dealOutcome = (stage: string) => (stage === "closedwon" ? "won" : stage === "closedlost" ? "lost" : "open");

/** One deal trace. own: the deal's own events; people: each associated contact's events; contacts: contact id ->
 *  that contact's contact_created event (email, company). */
export async function dealTrace(key: CryptoKey, own: Row[], people: Map<string, Row[]>, contacts: Map<string, Row>, order: (id: string) => number) {
  own = [...own].sort(byTime);
  const r = own.find((e) => e.fields.action === "deal_created")!.raw.row, p = r.properties;
  const ids: string[] = (r.associations?.contacts?.results ?? []).map((x: Row) => x.id);
  const members = [...new Set(ids.map((i) => contacts.get(i)?.person_key).filter(Boolean))] as string[];
  const evs = uniqByTime([...own, ...members.flatMap((m) => people.get(m) ?? [])]);
  const t = await traceFor(key, projectOf(evs), null, evs, order, evs, { tid: await rollupId(key, "deal", r.id), kind: "deal" });
  const path = dealPath(own), stage = path.at(-1)![0], firstC = ids.length ? contacts.get(ids[0]) : undefined;
  Object.assign(t.trace, { name: p.dealname || "(no name)", company: firstC?.raw.row.properties.company ?? null, stages: stageRows(path),
    current_stage: stage, deal: { id: r.id, name: p.dealname ?? null, amount: p.amount ? Number(p.amount) : null, pipeline: p.pipeline ?? null,
      stage, closedate: hubTs(p.closedate) }, members: [...members].sort() });
  return { ...t, base: dealOutcome(stage), stallAt: null };
}

/** One account trace over its leads' events (people: person -> events by time). */
export async function accountTrace(key: CryptoKey, k: string, people: [string, Row[]][], order: (id: string) => number) {
  const evs = uniqByTime(people.flatMap(([, e]) => e));
  const t = await traceFor(key, projectOf(evs), null, evs, order, evs, { tid: await rollupId(key, "account", k), kind: "account" });
  const co = [...people].sort((a, b) => cmp(a[0], b[0])).map(([, e]) => e.find((x) => hub(x, "contact_created"))?.raw.row.properties.company)
    .find(Boolean) ?? null;
  Object.assign(t.trace, { name: co ?? k, company: co, account: k, members: people.map(([p]) => p).sort() });
  return t;
}

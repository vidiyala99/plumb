// Bring-your-own evaluators: the declarative spec (shape B $defs.evaluator_spec) and how it grades one span. Pure
// functions: the graders (grade.ts) and the write endpoints (evals.ts) share them, so a preview and the real run agree.
import { fmt1, ms } from "./canon";
import { eventTime, first, projectOf, stagesOf } from "./readmodel";
import { schemaErrors } from "./validate";

type Row = any;
export type Cond = { field: string; op: string; value: unknown };
export type Match = { event_name: string; where: Cond[] };
export type SpanSpec =
  | { kind: "rule"; scope?: undefined; applies_to: Match; mode: "all" | "any"; checks: Cond[] }
  | { kind: "llm_judge"; scope?: undefined; applies_to: Match; prompt: string; rubric: string };
export type TraceRule = { kind: "rule"; scope: "trace"; applies_to: { lead: Cond[] }; anchor: Match | null; target: Match;
  expect: "exists" | "not_exists"; order: "after" | "before" | null; within_h: number | null };
export type TraceJudge = { kind: "llm_judge"; scope: "trace"; applies_to: { lead: Cond[] }; prompt: string; rubric: string };
export type Spec = SpanSpec | TraceRule | TraceJudge;

const NUM_OPS = ["gt", "gte", "lt", "lte"], LEN_OPS = ["len_lte", "len_gte"];

/** Shape B's schema, then what the schema cannot say (value types per op). [] = valid. */
export function specErrors(spec: unknown): string[] {
  const errs = schemaErrors(spec as any, { $ref: "#/$defs/evaluator_spec" }).map((e) => e.replace(/^\$/, "spec"));
  if (errs.length) return errs;
  const s = spec as Spec;
  const conds = s.scope === "trace"
    ? [...s.applies_to.lead, ...(s.kind === "rule" ? [...(s.anchor?.where ?? []), ...s.target.where] : [])]
    : [...s.applies_to.where, ...(s.kind === "rule" ? s.checks : [])];
  if (s.scope === "trace" && s.kind === "rule") {
    if (!s.anchor && (s.order !== null || s.within_h !== null)) errs.push("spec: with no anchor, order and within_h must be null (the whole lead is the window)");
    if (s.anchor && s.order === null) errs.push("spec: an anchor needs order after or before");
  }
  for (const c of conds) {
    const v = c.value;
    if (c.op === "in" && !Array.isArray(v)) errs.push(`spec: ${c.field} ${c.op}: value must be a list`);
    if (NUM_OPS.includes(c.op) && typeof v !== "number") errs.push(`spec: ${c.field} ${c.op}: value must be a number`);
    if (LEN_OPS.includes(c.op) && !(Number.isInteger(v) && (v as number) >= 0)) errs.push(`spec: ${c.field} ${c.op}: value must be a whole number`);
    if (["contains", "not_contains"].includes(c.op) && (v === null || typeof v === "object")) errs.push(`spec: ${c.field} ${c.op}: value must be a string, number or boolean`);
  }
  return errs;
}

const pick = (e: Row, path: string) => path.split(".").reduce((v: any, k) => (v !== null && typeof v === "object" && !Array.isArray(v) ? v[k] : undefined), e);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const len = (v: unknown) => (typeof v === "string" ? [...v].length : Array.isArray(v) ? v.length : NaN);

export function test(e: Row, c: Cond): boolean {
  const v = pick(e, c.field), x = c.value as any;
  switch (c.op) {
    case "exists": return v !== undefined && v !== null;
    case "missing": return v === undefined || v === null;
    case "eq": return same(v, x);
    case "ne": return !same(v, x);
    case "in": return Array.isArray(x) && x.some((y) => same(y, v));
    case "contains": case "not_contains": {
      const has = typeof v === "string" ? v.toLowerCase().includes(String(x).toLowerCase()) : Array.isArray(v) && v.some((y) => same(y, x));
      return c.op === "contains" ? has : !has;
    }
    case "gt": return typeof v === "number" && v > x;
    case "gte": return typeof v === "number" && v >= x;
    case "lt": return typeof v === "number" && v < x;
    case "lte": return typeof v === "number" && v <= x;
    case "len_lte": return len(v) <= x;
    case "len_gte": return len(v) >= x;
  }
  return false;
}

/** Spans a span-scope spec grades: events of its type on a lead (graders only see leads), narrowed by `where`. */
export const applies = (s: Spec, e: Row) => s.scope !== "trace" && e.kind === "event" && !!e.person_key && e.event_name === s.applies_to.event_name
  && s.applies_to.where.every((c) => test(e, c));
const matches = (e: Row, m: Match) => e.event_name === m.event_name && m.where.every((c) => test(e, c));
const condText = (w: Cond) => `${w.field} ${w.op}${["exists", "missing"].includes(w.op) ? "" : " " + JSON.stringify(w.value)}`;

/** What a spec grades, in words (the evaluator list's `target`). */
export function specTarget(s: Spec) {
  if (s.scope !== "trace") return `${s.applies_to.event_name} span` + (s.applies_to.where.length ? ` where ${s.applies_to.where.map(condText).join(" and ")}` : "");
  return "lead" + (s.applies_to.lead.length ? ` where ${s.applies_to.lead.map(condText).join(" and ")}` : "");
}

// ---- trace scope: one lead's events together (workspace/evaluators.py lead_of / trace_check; the contract tests compare them)
/** The lead attributes applies_to.lead tests: rating, title, company (badge scan), project, stages reached. evs by time. */
export function leadOf(evs: Row[]) {
  const s = first(evs, (e) => e.event_name === "badge_scan"), f = s?.fields ?? {};
  return { lead: { rating: f.rating ?? null, title: f.title ?? null, company: f.company ?? null, project: projectOf(evs),
    stages: stagesOf(evs).map(([k]) => k) } };
}
export const leadApplies = (s: TraceRule | TraceJudge, evs: Row[]) => { const l = leadOf(evs); return s.applies_to.lead.every((c) => test(l, c)); };
const gfmt = (h: number) => String(Number(h.toPrecision(6))); // Python's f"{h:g}" for 0.01..8760

/** One lead under a trace-scope rule: null when it is not about this lead; else the result and `fire`, when it is known
 *  (the first hit, else the window's close: a result whose window is still open waits for the cron). evs by time. */
export function traceCheck(s: TraceRule, evs: Row[]) {
  if (!leadApplies(s, evs)) return null;
  const t = (e: Row) => ms(eventTime(e)), H = 3600e3, h = s.within_h;
  const a = s.anchor ? first(evs, (e) => matches(e, s.anchor!)) : null;
  if (s.anchor && !a) return null;
  const last = Math.max(...evs.map((e) => ms(e.observed_at)));
  let lo: number | null = null, hi: number | null = null, close = last, where = "on this lead";
  if (a && s.order === "after") { lo = t(a); hi = h !== null ? t(a) + h * H : null; close = hi ?? last; where = h !== null ? `within ${gfmt(h)} h after` : "after it"; }
  else if (a) { lo = h !== null ? t(a) - h * H : null; hi = t(a); close = t(a); where = h !== null ? `within ${gfmt(h)} h before` : "before it"; }
  const found = first(evs, (e) => e !== a && matches(e, s.target) && (lo === null || lo <= t(e)) && (hi === null || t(e) <= hi));
  const target = a ?? evs[0];
  const seen = found ? `yes, ${found.event_name} ${eventTime(found)}` + (a ? ` (${fmt1(Math.abs(t(found) - t(a)) / H)} h from it)` : "") : "none";
  return { target, evidence: found ? [target, found] : [target], passed: !!found === (s.expect === "exists"),
    fire: found ? ms(found.observed_at) : close,
    rationale: `${a ? `${a.event_name} ${eventTime(a)}; ` : ""}${s.target.event_name} ${where}: ${seen}. Expected ${s.expect === "exists" ? "one" : "none"}.` };
}

/** What a trace-scope LLM judge reads: the lead, then its events in time order (kind, time, scalar fields, long text cut). */
export const timeline = (evs: Row[]) => ({ lead: leadOf(evs).lead, events: evs.map((e) => ({ at: eventTime(e), event: e.event_name,
  ...Object.fromEntries(Object.entries(e.fields).filter(([, v]) => v !== null && typeof v !== "object")
    .map(([k, v]) => [k, typeof v === "string" ? v.slice(0, 300) : v])) })) });

const show = (v: unknown) => (v === undefined ? "nothing" : JSON.stringify(v).slice(0, 80));
export function ruleResult(s: Extract<SpanSpec, { kind: "rule" }>, e: Row) {
  const res = s.checks.map((c) => ({ c, ok: test(e, c) }));
  const passed = s.mode === "all" ? res.every((r) => r.ok) : res.some((r) => r.ok);
  const failed = res.filter((r) => !r.ok);
  const rationale = passed ? `${s.mode === "all" ? "All" : "At least one of"} ${res.length} check(s) hold.`
    : failed.map(({ c }) => `${c.field} ${c.op}${["exists", "missing"].includes(c.op) ? "" : " " + JSON.stringify(c.value)}: no (got ${show(pick(e, c.field))})`).join("; ");
  return { passed, rationale };
}

/** The text a judge reads first: the span's output or message text. */
export const textOf = (f: Row) => String(f.output ?? f.text ?? JSON.stringify(f));

/** The deterministic stand-in judge (tests, no key): every "quoted phrase" in the rubric must appear in the span text. */
export function stubJudge(s: Extract<Spec, { kind: "llm_judge" }>, fields: Row) {
  const phrases = [...s.rubric.matchAll(/"([^"]{1,200})"/g)].map((m) => m[1]);
  const text = textOf(fields).toLowerCase(), missing = phrases.filter((p) => !text.includes(p.toLowerCase()));
  return { passed: !missing.length, rationale: !phrases.length ? "Stub judge: the rubric quotes no phrase to look for."
    : missing.length ? `Missing: ${missing.map((p) => `"${p}"`).join(", ")}.` : `Names ${phrases.map((p) => `"${p}"`).join(", ")}.` };
}

export type Doc = { name: string; text: string };
const docsBlock = (docs: Doc[]) => (docs.length ? "Workspace context (her own documents):\n" + docs.map((d) => `## ${d.name}\n${d.text}`).join("\n\n") + "\n\n" : "");

/** The live judge prompt: her context docs, her requirement and rubric, the span (or, scope trace, the lead's timeline). */
export const judgePrompt = (s: Extract<Spec, { kind: "llm_judge" }>, fields: Row, docs: Doc[]) =>
  `You grade ${s.scope === "trace" ? "one lead's whole timeline in" : "one step of"} a sales and GTM workflow.\n\n${docsBlock(docs)}Requirement: ${s.prompt}\nRubric: ${s.rubric}\n\n` +
  `${s.scope === "trace" ? "The lead and its events in time order" : "The step"} (JSON):\n${JSON.stringify(fields, null, 1)}\n\nAnswer with only JSON: {"passed": true or false, "rationale": "<one sentence>"}`;

const TEXT_FIELD: Record<string, string> = { llm: "fields.output", email: "fields.text", booth_note: "fields.text", demo: "fields.text",
  support_chat: "fields.text" };
export const guessEvent = (requirement: string) =>
  /\b(email|reply|follow-?up)\b/i.test(requirement) ? "email" : /\b(call|demo)\b/i.test(requirement) ? "call" : "llm";

/** The stand-in drafter: quoted phrases become `contains` checks on the span text; otherwise an LLM judge of her words. */
export function draftStub(requirement: string, eventName: string): Spec {
  const phrases = [...requirement.matchAll(/"([^"]{1,200})"/g)].map((m) => m[1]);
  const applies_to = { event_name: eventName, where: [] };
  return phrases.length && TEXT_FIELD[eventName]
    ? { kind: "rule", applies_to, mode: "all", checks: phrases.map((p) => ({ field: TEXT_FIELD[eventName], op: "contains", value: p })) }
    : { kind: "llm_judge", applies_to, prompt: requirement, rubric: requirement };
}

// ---- drafter grounding: the workspace's real data shape, read from its log
/** Values seen for one field: all of them when `more` is false (so a value outside them matches nothing), else examples. */
export type Seen = { values: unknown[]; more: boolean; list?: boolean };
export type WsSchema = { events: Record<string, { count: number; fields: Record<string, Seen> }>; lead: Record<string, Seen> };
const KEEP = 12;
function see(into: Record<string, Seen>, path: string, v: unknown, depth = 0) {
  if (v === null || v === undefined) return;
  if (typeof v === "object" && !Array.isArray(v)) {
    if (depth < 2) for (const [k, x] of Object.entries(v)) if (/^[a-z_][a-z0-9_]{0,40}$/.test(k)) see(into, `${path}.${k}`, x, depth + 1);
    return;
  }
  const f = (into[path] ??= { values: [], more: false });
  if (Array.isArray(v)) { f.list = true; f.more = true; return; }
  if (f.values.some((y) => same(y, v))) return;
  if (f.values.length < KEEP) f.values.push(v); else f.more = true;
}
/** byEvent: [event_name, count of events, a sample of them]; leadRows: [rating, project, title, company] per lead. */
export function schemaOf(byEvent: [string, number, Row[]][], leadRows: unknown[][], stages: string[]): WsSchema {
  const events: WsSchema["events"] = {};
  for (const [name, count, rows] of byEvent) {
    const fields: Record<string, Seen> = {};
    for (const e of rows) { see(fields, "source.system", e.source?.system); for (const [k, v] of Object.entries(e.fields ?? {})) see(fields, `fields.${k}`, v); }
    events[name] = { count, fields };
  }
  const lead: Record<string, Seen> = { "lead.stages": { values: stages, more: false, list: true } };
  for (const r of leadRows) ["lead.rating", "lead.project", "lead.title", "lead.company"].forEach((k, i) => see(lead, k, r[i]));
  return { events, lead };
}

/** Where a spec leaves the workspace's real data: unknown event kinds, fields, or values a complete list does not have. */
export function groundErrors(spec: Spec, ws: WsSchema): string[] {
  const errs: string[] = [];
  const valueCheck = (where: string, f: Seen, c: Cond) => {
    if (f.more || !(["eq", "in"].includes(c.op) || (c.op === "contains" && f.list))) return; // only a complete list can rule a value out
    const vals = c.op === "in" && Array.isArray(c.value) ? c.value : [c.value];
    const bad = vals.filter((v) => !f.values.some((y) => same(y, v)));
    if (bad.length) errs.push(`${where} ${c.field} ${c.op} ${JSON.stringify(c.value)}: never seen ${bad.map((v) => JSON.stringify(v)).join(", ")} (values: ${f.values.map((v) => JSON.stringify(v)).join(", ")})`);
  };
  const check = (m: Match, extra: Cond[] = []) => {
    const ev = ws.events[m.event_name];
    if (!ev) { errs.push(`event ${m.event_name}: none in this workspace (kinds: ${Object.keys(ws.events).join(", ")})`); return; }
    for (const c of [...m.where, ...extra]) {
      if (c.field === "event_name") continue;
      const f = ev.fields[c.field];
      if (!f) errs.push(`${m.event_name} ${c.field}: no such field (fields: ${Object.keys(ev.fields).join(", ")})`);
      else valueCheck(m.event_name, f, c);
    }
  };
  if (spec.scope === "trace") {
    for (const c of spec.applies_to.lead) valueCheck("lead", ws.lead[c.field] ?? { values: [], more: true }, c);
    if (spec.kind === "rule") { if (spec.anchor) check(spec.anchor); check(spec.target); }
  } else check(spec.applies_to, spec.kind === "rule" ? spec.checks : []);
  return errs;
}

const STOP = new Set(["a", "an", "the", "and", "or", "of", "to", "in", "on", "at", "by", "for", "from", "with", "is", "are", "be", "it",
  "its", "our", "we", "us", "their", "this", "that", "as"]);
const words = (t: string) => new Set((t.toLowerCase().match(/[a-z0-9][a-z0-9:'-]+/g) ?? []).filter((w) => !STOP.has(w)));
/** A value the spec took from her documents must answer something her requirement says: the doc sentence that holds it
 *  shares a word with the requirement (her "AE" -> "Our AE is Dana ..."). Else the drafter narrowed what she did not ask. */
export function provenanceErrors(spec: Spec, requirement: string, docs: Doc[]): string[] {
  const conds = spec.scope === "trace" ? [...spec.applies_to.lead, ...(spec.kind === "rule" ? [...(spec.anchor?.where ?? []), ...spec.target.where] : [])]
    : [...spec.applies_to.where, ...(spec.kind === "rule" ? spec.checks : [])];
  const said = words(requirement), errs: string[] = [];
  const sentences = docs.flatMap((d) => d.text.split(/(?<=[.!?])\s+/));
  for (const c of conds) for (const v of (Array.isArray(c.value) ? c.value : [c.value])) {
    if (typeof v !== "string" || v.length < 3 || requirement.toLowerCase().includes(v.toLowerCase())) continue;
    const from = sentences.filter((s) => s.toLowerCase().includes(v.toLowerCase()));
    if (from.length && !from.some((s) => [...words(s)].some((w) => said.has(w)))) {
      errs.push(`${c.field} ${c.op} ${JSON.stringify(v)}: taken from her documents ("${from[0].slice(0, 100)}") but her requirement does not ask for it; drop it unless her words name it`);
    }
  }
  return errs;
}

const shown = (f: Seen) => f.list && f.more ? "a list" : f.values.map((v) => JSON.stringify(typeof v === "string" && v.length > 60 ? v.slice(0, 57) + "..." : v)).join(" | ") + (f.more ? " | ..." : "");
const schemaBlock = (ws: WsSchema) => "This workspace's data. Event kinds, with their fields and the values seen (a list without \"...\" is every value):\n" +
  Object.entries(ws.events).map(([n, e]) => `- ${n} (${e.count} events)\n` + Object.entries(e.fields).map(([k, f]) => `    ${k}: ${shown(f)}`).join("\n")).join("\n") +
  "\nLead attributes (for applies_to.lead):\n" + Object.entries(ws.lead).map(([k, f]) => `    ${k}: ${shown(f)}${k === "lead.stages" ? " (stages the lead reached; test with contains)" : ""}`).join("\n") + "\n\n";

export const GRAMMAR = `Spec grammar (JSON). Two scopes.
1. Lead scope ("scope":"trace"): one result per lead, over all of that lead's events in time order. Use it whenever the requirement is about timing, order, or whether something happens on a lead ("every Hot lead gets X within N hours", "no X before Y", "every lead that did X also did Y").
  {"kind":"rule","scope":"trace","applies_to":{"lead":[LEADCOND...]},"anchor":MATCH or null,"target":MATCH,"expect":"exists"|"not_exists","order":"after"|"before"|null,"within_h":HOURS or null}
  - applies_to.lead picks the leads (all tests hold). [] = every lead.
  - anchor: the lead's FIRST event matching it starts the clock; a lead with no such event is not graded. null = the whole lead, and then order and within_h are null.
  - order "after": the target must happen from the anchor to within_h hours after it (null = any time after). "before": at or before the anchor (within_h hours before it, or null = any time before).
  - expect "exists": passes if a matching target is in that window; "not_exists": passes if none is.
  - MATCH is {"event_name":E,"where":[COND...]}. LEADCOND is {"field":"lead.rating"|"lead.title"|"lead.company"|"lead.project"|"lead.stages","op":"eq|ne|in|contains|not_contains|exists|missing","value":...}.
  {"kind":"llm_judge","scope":"trace","applies_to":{"lead":[LEADCOND...]},"prompt":"...","rubric":"..."}: a model reads the lead's timeline. Only for judging the quality of what was written or said across a lead.
2. Event scope (no "scope" key): one result per event.
  {"kind":"rule","applies_to":MATCH,"mode":"all"|"any","checks":[COND...]}, or {"kind":"llm_judge","applies_to":MATCH,"prompt":"...","rubric":"..."} to judge the quality of one event's text.
COND is {"field":"event_name"|"source.system"|"fields.<name>[.<name>]","op":"eq|ne|in|contains|not_contains|gt|gte|lt|lte|exists|missing|len_lte|len_gte","value":...}.
Examples (shape only; use this workspace's real kinds, fields and values):
- "Every Hot lead gets a meeting booked within 14 days of the badge scan" -> {"kind":"rule","scope":"trace","applies_to":{"lead":[{"field":"lead.rating","op":"eq","value":"Hot"}]},"anchor":{"event_name":"badge_scan","where":[]},"target":{"event_name":"meeting","where":[{"field":"fields.action","op":"eq","value":"booked"}]},"expect":"exists","order":"after","within_h":336}
- "No inbound lead gets a call" -> {"kind":"rule","scope":"trace","applies_to":{"lead":[{"field":"lead.project","op":"eq","value":"inbound-selfserve"}]},"anchor":null,"target":{"event_name":"call","where":[]},"expect":"not_exists","order":null,"within_h":null}
- "A deal is only created after a meeting" -> {"kind":"rule","scope":"trace","applies_to":{"lead":[]},"anchor":{"event_name":"crm","where":[{"field":"fields.action","op":"eq","value":"deal_created"}]},"target":{"event_name":"meeting","where":[{"field":"fields.action","op":"eq","value":"booked"}]},"expect":"exists","order":"before","within_h":null}
- "Research summaries never invent numbers" -> {"kind":"llm_judge","applies_to":{"event_name":"llm","where":[{"field":"fields.agent","op":"eq","value":"research-agent"}]},"prompt":"...","rubric":"..."}
Rules: use only the event kinds, fields and values listed above, spelled exactly. Add a test only for what her words say: never narrow by sender, status or anything else she did not name (her documents explain her words; they are not extra conditions). For "X happens before Y", "X first" or "Y only after X", the anchor is Y (the later event) and the target is X with order "before". Prefer a rule; use llm_judge only when the requirement is about the quality of content. Work out who or what her words name (a role, a team, a segment) from her documents. If this grammar cannot express the requirement (counting events, comparing two durations, sums or averages), answer {"unsupported": "<one sentence: what the grammar cannot say>"} instead of a spec that checks something else.
Answer with only the JSON.`;

/** The live drafter's prompt: her docs, her requirement, her labelled examples, the workspace's data shape, the grammar. */
export const draftPrompt = (requirement: string, examples: { expected: string; fields: Row; event_name: string }[], docs: Doc[], ws: WsSchema) =>
  `Turn a sales team's requirement into an evaluator spec.\n\n${docsBlock(docs)}Requirement: ${requirement}\n\n` +
  (examples.length ? "Labelled examples:\n" + examples.slice(0, 20).map((x) => `- ${x.expected.toUpperCase()} (${x.event_name}): ${JSON.stringify(x.fields).slice(0, 600)}`).join("\n") + "\n\n" : "") +
  schemaBlock(ws) + GRAMMAR;

/** The one repair round: the same prompt, the answer, and what is wrong with it. */
export const repairPrompt = (prompt: string, answer: unknown, errs: string[]) =>
  `${prompt}\n\nYour previous answer:\n${JSON.stringify(answer)}\nIt has these problems:\n${errs.map((e) => "- " + e).join("\n")}\n` +
  `Fix them using only the kinds, fields and values listed above (or answer {"unsupported": "..."}). Answer with only the JSON.`;

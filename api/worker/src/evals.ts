// Bring-your-own evals (owner 12:43): her context docs, her labelled use cases, and evaluators she writes, drafts from
// a requirement, previews on past spans and approves. Approval appends a versioned layer "evaluator" decision; the
// graders (grade.ts) read the latest version from the log, so a preview and the real run grade with the same code.
import REG from "./registry.json";
import { canonical, finish, ms, Obj, ruleId, sha } from "./canon";
import { answerJson, complete, contextDocs, customSpecs, judgeCustom, judgeKey } from "./grade";
import { applies, draftPrompt, draftStub, groundErrors, guessEvent, leadApplies, provenanceErrors, repairPrompt, ruleResult, schemaOf, Spec, specErrors,
  timeline, traceCheck, WsSchema } from "./dsl";
import { byPerson } from "./readmodel";
import { append, Ctx, loadSettings, Problem } from "./store";

type Row = any;
const bad = (detail: string) => new Problem(400, "Bad request", detail);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const text = (v: unknown, max: number) => typeof v === "string" && v.trim().length > 0 && v.length <= max;
function only(o: Row, allowed: string[], where = "") {
  if (!o || typeof o !== "object" || Array.isArray(o)) throw bad(`${where || "body"} must be an object`);
  const extra = Object.keys(o).filter((k) => !allowed.includes(k));
  if (extra.length) throw bad(`unexpected field(s)${where ? " in " + where : ""}: ${extra.join(", ")}`);
}
const DATASET = /^[a-z0-9][a-z0-9_-]{0,62}$/, EVAL_NAME = /^[a-z][a-z0-9_]{2,40}$/;
const EVENTS = ["badge_scan", "booth_note", "demo", "email", "page_view", "product", "support_chat", "meeting", "identity", "crm", "call", "llm"];
const BUILTIN = new Set([...REG.evaluators.map((e) => e.name), ...REG.monitors.map((m) => m.name)]);

// ---- context docs: what judges read instead of asking her to restate it
const DOCS_MAX = 20, DOC_MAX = 20_000, DOCS_TOTAL = 100_000;
export async function getDocs(c: Ctx) {
  return { docs: (await c.db.prepare("SELECT name, text, updated_at FROM context_docs WHERE ws = ? ORDER BY name").bind(c.ws).all()).results };
}
export async function putDocs(o: Row, c: Ctx) {
  only(o, ["docs"]);
  if (!Array.isArray(o.docs) || o.docs.length > DOCS_MAX) throw bad(`docs must be a list of at most ${DOCS_MAX}`);
  for (const [i, d] of o.docs.entries()) {
    only(d, ["name", "text"], `docs[${i}]`);
    if (!text(d.name, 100)) throw bad(`docs[${i}].name must be a non-empty string of at most 100 characters`);
    if (!text(d.text, DOC_MAX)) throw bad(`docs[${i}].text must be a non-empty string of at most ${DOC_MAX} characters`);
  }
  if (new Set(o.docs.map((d: Row) => d.name)).size !== o.docs.length) throw bad("doc names must be unique");
  if (o.docs.reduce((n: number, d: Row) => n + d.text.length, 0) > DOCS_TOTAL) throw bad(`docs total at most ${DOCS_TOTAL} characters`);
  const now = c.now();
  await c.db.batch([c.db.prepare("DELETE FROM context_docs WHERE ws = ?").bind(c.ws),
    ...o.docs.map((d: Row) => c.db.prepare("INSERT INTO context_docs (ws, name, text, updated_at) VALUES (?, ?, ?, ?)").bind(c.ws, d.name, d.text, now))]);
  return getDocs(c);
}

// ---- labelled use cases: spans she marks pass or fail
const EXAMPLES_MAX = 500;
const datasetRow = async (c: Ctx, name: string) => {
  const r = await c.db.prepare("SELECT body FROM eval_datasets WHERE ws = ? AND name = ?").bind(c.ws, name).first<{ body: string }>();
  return r ? JSON.parse(r.body) : null;
};
async function loadDataset(c: Ctx, name: string) {
  const d = await datasetRow(c, name);
  if (!d) throw new Problem(404, "Not found", `eval dataset ${name} does not exist`);
  return d;
}
/** The dataset as stored, each example with its trace and lead, so a list of use cases needs no span call per row. */
export async function getDataset(c: Ctx, name: string) {
  const d = await loadDataset(c, name), where = await placeSpans(c, d.examples.map((x: Row) => x.span_id));
  return { ...d, examples: d.examples.map((x: Row) => ({ ...x, ...(where.get(x.span_id) ?? { trace_id: null, lead: null }) })) };
}
/** span id -> {trace_id, lead {name, company, project}} from the read model. */
async function placeSpans(c: Ctx, ids: string[]) {
  const out = new Map<string, { trace_id: string; lead: Row }>();
  for (let i = 0; i < ids.length; i += 80) {
    const chunk = ids.slice(i, i + 80);
    for (const r of (await c.db.prepare(`SELECT s.id, s.trace_id, t.name, json_extract(t.body, '$.company') AS company, t.project FROM rm_spans s
      LEFT JOIN rm_traces t ON t.ws = s.ws AND t.id = s.trace_id WHERE s.ws = ? AND s.id IN (${chunk.map(() => "?").join(",")})`).bind(c.ws, ...chunk)
      .all<Row>()).results) out.set(r.id, { trace_id: r.trace_id, lead: r.name == null ? null : { name: r.name, company: r.company ?? null, project: r.project } });
  }
  return out;
}
export async function listDatasets(c: Ctx) {
  return (await c.db.prepare("SELECT body FROM eval_datasets WHERE ws = ? ORDER BY name").bind(c.ws).all<{ body: string }>()).results
    .map((r) => { const d = JSON.parse(r.body); return { name: d.name, description: d.description, example_count: d.examples.length, updated_at: d.updated_at }; });
}
export async function putDataset(o: Row, c: Ctx, name: string) {
  if (!DATASET.test(name)) throw bad("dataset name: 1-63 of a-z 0-9 _ - (starting with a letter or digit)");
  only(o, ["description", "examples"]);
  const description = o.description ?? null;
  if (description !== null && !text(description, 2000)) throw bad("description must be a non-empty string or null");
  if (!Array.isArray(o.examples) || o.examples.length > EXAMPLES_MAX) throw bad(`examples must be a list of at most ${EXAMPLES_MAX}`);
  for (const [i, x] of o.examples.entries()) {
    only(x, ["span_id", "expected", "note"], `examples[${i}]`);
    if (typeof x.span_id !== "string" || !/^ev_[0-9a-f]{20}$/.test(x.span_id)) throw bad(`examples[${i}].span_id must be a span id (ev_ + 20 hex)`);
    if (!["pass", "fail"].includes(x.expected)) throw bad(`examples[${i}].expected must be pass or fail`);
    if ((x.note ?? null) !== null && !text(x.note, 2000)) throw bad(`examples[${i}].note must be a string or null`);
  }
  const ids: string[] = [...new Set<string>(o.examples.map((x: Row) => x.span_id))];
  if (ids.length !== o.examples.length) throw bad("each span may appear once");
  const known = new Set<string>();
  for (let i = 0; i < ids.length; i += 80) {
    const chunk = ids.slice(i, i + 80);
    for (const r of (await c.db.prepare(`SELECT id FROM rm_spans WHERE ws = ? AND id IN (${chunk.map(() => "?").join(",")})`).bind(c.ws, ...chunk)
      .all<{ id: string }>()).results) known.add(r.id);
  }
  const missing = ids.filter((x) => !known.has(x));
  if (missing.length) throw new Problem(422, "Unknown spans", `no span ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? " ..." : ""} in this workspace`);
  const body = { name, description, examples: o.examples.map((x: Row) => ({ span_id: x.span_id, expected: x.expected, note: x.note ?? null })), updated_at: c.now() };
  await c.db.prepare("INSERT INTO eval_datasets (ws, name, body) VALUES (?, ?, ?) ON CONFLICT (ws, name) DO UPDATE SET body = excluded.body")
    .bind(c.ws, name, JSON.stringify(body)).run();
  return body;
}

// ---- shared: the spans a spec grades, graded the way the Worker's graders grade them
const corrected = "NOT EXISTS (SELECT 1 FROM log c WHERE c.ws = l.ws AND c.kind = 'correction' AND c.ref = l.id)";
async function events(c: Ctx, ids: string[]): Promise<Map<string, Row>> {
  const out = new Map<string, Row>();
  for (let i = 0; i < ids.length; i += 80) {
    const chunk = ids.slice(i, i + 80);
    for (const r of (await c.db.prepare(`SELECT body FROM log l WHERE ws = ? AND kind = 'event' AND ${corrected} AND id IN (${chunk.map(() => "?").join(",")})`)
      .bind(c.ws, ...chunk).all<{ body: string }>()).results) { const e = JSON.parse(r.body); out.set(e.id, e); }
  }
  return out;
}
function parseSpec(v: unknown): Spec {
  const errs = specErrors(v);
  if (errs.length) throw new Problem(422, "Invalid evaluator spec", `${errs.length} problem(s) in spec`, { errors: errs.slice(0, 50), error_count: errs.length });
  return v as Spec;
}

// ---- POST evaluators/drafts: her requirement in plain words -> a spec. Nothing is stored.
export async function draft(o: Row, c: Ctx) {
  only(o, ["requirement", "event_name", "dataset"]);
  if (!text(o.requirement, 2000)) throw bad("requirement must be a non-empty string of at most 2000 characters");
  if (o.event_name != null && !EVENTS.includes(o.event_name)) throw bad(`event_name must be one of: ${EVENTS.join(", ")}`);
  if (o.dataset != null && (typeof o.dataset !== "string" || !DATASET.test(o.dataset))) throw bad("dataset must be a dataset name");
  const event = o.event_name ?? guessEvent(o.requirement);
  const s = await loadSettings(c.db, c.ws), cfg = s.judge;
  const key = cfg && cfg.provider !== "stub" ? await judgeKey(c.env, c.ws) : null;
  if (!cfg || cfg.provider === "stub" || !key) {
    const spec = draftStub(o.requirement, event);
    return { requirement: o.requirement, spec, drafted_by: { provider: "stub", model: "stub-rules-v1" },
      note: !cfg || cfg.provider === "stub" ? "Drafted by the stand-in (no live judge in settings). Nothing is stored: preview it, then approve."
        : "Drafted by the stand-in (the workspace judge key JUDGE_KEY_<WS> is not set). Nothing is stored: preview it, then approve." };
  }
  const ds = o.dataset ? await loadDataset(c, o.dataset) : null;
  const evs = ds ? await events(c, ds.examples.map((x: Row) => x.span_id)) : new Map();
  const examples = (ds?.examples ?? []).filter((x: Row) => evs.has(x.span_id))
    .map((x: Row) => ({ expected: x.expected, event_name: evs.get(x.span_id).event_name, fields: evs.get(x.span_id).fields }));
  const ws = await workspaceSchema(c);
  const docs = await contextDocs(c.db, c.ws), prompt = draftPrompt(o.requirement, examples, docs, ws);
  const ask = async (p: string) => {
    const out = await complete(cfg.provider, cfg.model, cfg.base_url, key, p);
    if (out.error) throw new Problem(502, "Drafter failed", out.error);
    try { return answerJson(out.text!); } catch { throw new Problem(502, "Drafter failed", "the drafter's answer was not JSON"); }
  };
  // shape first, then her data: a spec over fields or values her log does not have would grade nothing
  const unsupported = (a: Row) => a && typeof a === "object" && !Array.isArray(a) && Object.keys(a).length === 1 && typeof a.unsupported === "string";
  const problems = (a: Row) => { const e = specErrors(a); return { shape: e, ground: e.length ? [] : [...groundErrors(a, ws), ...provenanceErrors(a, o.requirement, docs)] }; };
  let spec = await ask(prompt), p = unsupported(spec) ? null : problems(spec), repairs = 0;
  if (p && (p.shape.length || p.ground.length)) { // one repair round
    spec = await ask(repairPrompt(prompt, spec, [...p.shape, ...p.ground].slice(0, 30)));
    p = unsupported(spec) ? null : problems(spec);
    repairs = 1;
  }
  if (!p) throw new Problem(422, "Not expressible", `the evaluator grammar cannot express this requirement: ${String(spec.unsupported).slice(0, 500)}`,
    { errors: [String(spec.unsupported).slice(0, 500)], error_count: 1 });
  if (p.shape.length) throw new Problem(502, "Drafter failed", "the drafter's answer is not a valid spec; try again or write the spec", { errors: p.shape.slice(0, 50), error_count: p.shape.length });
  if (p.ground.length) throw new Problem(422, "Draft not grounded", `after one repair round the draft still has ${p.ground.length} condition(s) outside her data or her words`,
    { errors: p.ground.slice(0, 50), error_count: p.ground.length });
  return { requirement: o.requirement, spec, drafted_by: { provider: cfg.provider, model: cfg.model }, repairs,
    note: "Nothing is stored: preview it, then approve." };
}

/** The workspace's real data shape for the drafter: event kinds, fields and values from its log, and lead attributes.
 *  shortcut: reads the newest 1000 events per kind; past that a kind's value lists count as incomplete (no value check). */
async function workspaceSchema(c: Ctx): Promise<WsSchema> {
  const SAMPLE = 1000;
  const kinds = (await c.db.prepare(`SELECT json_extract(body, '$.event_name') AS n, count(*) AS k FROM log l WHERE ws = ? AND kind = 'event'
    AND person_key IS NOT NULL AND ${corrected} GROUP BY n ORDER BY n`).bind(c.ws).all<{ n: string; k: number }>()).results;
  const byEvent: [string, number, Row[]][] = [];
  for (const { n, k } of kinds) {
    byEvent.push([n, k, (await c.db.prepare(`SELECT body FROM log l WHERE ws = ? AND kind = 'event' AND person_key IS NOT NULL
      AND json_extract(body, '$.event_name') = ? AND ${corrected} ORDER BY seq DESC LIMIT ${SAMPLE}`).bind(c.ws, n).all<{ body: string }>()).results.map((r) => JSON.parse(r.body))]);
  }
  const leads = (await c.db.prepare("SELECT rating, project, json_extract(body, '$.company') AS company FROM rm_traces WHERE ws = ? AND person IS NOT NULL")
    .bind(c.ws).all<Row>()).results.map((r) => [r.rating, r.project, null, r.company]);
  const titles = (byEvent.find(([n]) => n === "badge_scan")?.[2] ?? []).map((e) => [null, null, e.fields?.title ?? null, null]);
  const ws = schemaOf(byEvent, [...leads, ...titles], REG.stages);
  for (const [n, k] of byEvent) if (k > SAMPLE) for (const f of Object.values(ws.events[n].fields)) f.more = true;
  return ws;
}

// ---- what a spec grades, the way the graders grade it: spans (span scope) or leads (trace scope)
type Graded = { passed: boolean; rationale: string; judge: Row } | null;
type Item = { target: Row; person: string; grade: () => Promise<Graded> };
const LAG = REG.lag_s * 1000;
async function candidates(c: Ctx, spec: Spec, judgeOne: (inputs: Row) => Promise<Graded>) {
  const items: Item[] = [];
  let pending = 0;
  if (spec.scope === "trace") {
    const rows = (await c.db.prepare(`SELECT body FROM log l WHERE ws = ? AND kind = 'event' AND person_key IS NOT NULL AND ${corrected}`)
      .bind(c.ws).all<{ body: string }>()).results.map((r) => JSON.parse(r.body));
    const now = ms(c.now());
    for (const [person, evs] of byPerson(rows)) {
      if (spec.kind === "rule") {
        const r = traceCheck(spec, evs);
        if (!r) continue;
        // the graders write a result only once it is known (window closed or decided) and its evidence is in: so does this
        if (Math.max(r.fire, ...r.evidence.map((e) => ms(e.observed_at))) + LAG > now) { pending++; continue; }
        items.push({ target: r.target, person, grade: async () => ({ passed: r.passed, rationale: r.rationale, judge: null }) });
      } else if (leadApplies(spec, evs)) items.push({ target: evs[0], person, grade: () => judgeOne(timeline(evs)) });
    }
    return { items, pending };
  }
  // events of this type on a lead, not corrected, narrowed by `where` (newest first)
  const all = (await c.db.prepare(`SELECT body FROM log l WHERE ws = ? AND kind = 'event' AND person_key IS NOT NULL
    AND json_extract(body, '$.event_name') = ? AND ${corrected} ORDER BY seq DESC`).bind(c.ws, spec.applies_to.event_name).all<{ body: string }>())
    .results.map((r) => JSON.parse(r.body)).filter((e) => applies(spec, e));
  for (const e of all) items.push({ target: e, person: e.person_key,
    grade: async () => (spec.kind === "rule" ? { ...ruleResult(spec, e), judge: null } : judgeOne(e.fields)) });
  return { items, pending };
}

const NOTHING = "This spec matches nothing in this workspace, so approving it would grade nothing. Check its event kinds, fields and values against the workspace (a live draft lists them), or approve with force.";

// ---- POST evaluators/preview: a dry run over past spans or leads, plus agreement with a labelled dataset. Appends nothing.
export async function preview(o: Row, c: Ctx) {
  only(o, ["spec", "name", "dataset", "limit"]);
  const spec = parseSpec(o.spec);
  if (o.name != null && (typeof o.name !== "string" || !EVAL_NAME.test(o.name))) throw bad("name must match ^[a-z][a-z0-9_]{2,40}$");
  if (o.dataset != null && (typeof o.dataset !== "string" || !DATASET.test(o.dataset))) throw bad("dataset must be a dataset name");
  const limit = o.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw bad("limit must be an integer from 1 to 500");
  const s = await loadSettings(c.db, c.ws);
  if (spec.kind === "llm_judge" && !s.judge) throw new Problem(422, "No judge configured", "set settings.judge (provider stub for a free dry run) before previewing an LLM judge");
  const ds = o.dataset ? await loadDataset(c, o.dataset) : null;
  const docs = spec.kind === "llm_judge" && s.judge!.provider !== "stub" ? await contextDocs(c.db, c.ws) : [];
  const who = { name: o.name ?? "draft", version: "draft", spec };
  // a provider failure (connection drop, HTTP error) gets one retry: a preview has no next tick to try again at
  const judgeOne = async (inputs: Row) => {
    let j = await judgeCustom(c, s, who, inputs, docs);
    if (j === "retry") j = await judgeCustom(c, s, who, inputs, docs);
    return j && j !== "retry" ? { passed: j.passed, rationale: j.rationale, judge: j.meta } : null;
  };
  const { items, pending } = await candidates(c, spec, judgeOne);
  const results: Row[] = [], done = new Map<Item, Graded>();
  let judge: Row = null, unjudged = 0;
  const run = async (it: Item) => {
    if (!done.has(it)) done.set(it, await it.grade());
    const g = done.get(it)!;
    if (!g) unjudged++; else if (g.judge) judge ??= g.judge;
    return g;
  };
  for (const it of items.slice(0, limit)) {
    const g = await run(it);
    if (g) results.push({ span_id: it.target.id, passed: g.passed, rationale: g.rationale });
  }
  let agreement: Row = null;
  const place = await placeSpans(c, [...results.map((r) => r.span_id), ...(ds?.examples ?? []).map((x: Row) => x.span_id)]);
  if (ds) {
    const evs = await events(c, ds.examples.map((x: Row) => x.span_id));
    const bySpan = new Map(items.map((it) => [it.target.id, it])), byLead = new Map(items.map((it) => [it.person, it]));
    const rows: Row[] = [], notApplicable: string[] = [];
    for (const x of ds.examples) {
      const e = evs.get(x.span_id);
      // span scope: the example is the span graded; trace scope: the example's lead is
      const it = !e || !e.person_key ? undefined : spec.scope === "trace" ? byLead.get(e.person_key) : bySpan.get(x.span_id);
      if (!it) { notApplicable.push(x.span_id); continue; }
      const g = await run(it);
      if (!g) continue;
      rows.push({ span_id: x.span_id, trace_id: place.get(x.span_id)?.trace_id ?? null, expected: x.expected, got: g.passed ? "pass" : "fail", rationale: g.rationale, note: x.note });
    }
    const agreed = rows.filter((r) => r.expected === r.got).length;
    agreement = { dataset: ds.name, examples: ds.examples.length, graded: rows.length, agreed,
      rate: rows.length ? Math.round((agreed / rows.length) * 1000) / 1000 : null,
      disagreements: rows.filter((r) => r.expected !== r.got).map((r) => ({ ...r, lead: place.get(r.span_id)?.lead ?? null })), not_applicable: notApplicable };
  }
  const passed = results.filter((r) => r.passed).length, matched = items.length + pending;
  return { spec, unit: spec.scope === "trace" ? "lead" : "span", matched, pending, graded: results.length, passed, failed: results.length - passed, unjudged,
    truncated: items.length > limit, judge, warning: matched ? null : NOTHING,
    results: results.map((r) => ({ ...r, trace_id: place.get(r.span_id)?.trace_id ?? null, lead: place.get(r.span_id)?.lead ?? null })), agreement };
}


// ---- POST evaluators: approve a spec as the next version of her evaluator; queue the backfill over every lead
export async function approve(o: Row, c: Ctx, key: string) {
  only(o, ["name", "spec", "description", "requirement", "by", "dataset", "force"]);
  if (typeof o.name !== "string" || !EVAL_NAME.test(o.name)) throw bad("name must match ^[a-z][a-z0-9_]{2,40}$");
  if (BUILTIN.has(o.name)) throw new Problem(409, "Name taken", `${o.name} is a built-in evaluator or monitor; pick another name`);
  const spec = parseSpec(o.spec);
  if (!text(o.description, 500)) throw bad("description must be a non-empty string of at most 500 characters");
  if (!text(o.by, 200)) throw bad("by must be a non-empty string");
  const requirement = o.requirement ?? null;
  if (requirement !== null && !text(requirement, 2000)) throw bad("requirement must be a non-empty string or null");
  if (o.dataset != null && (typeof o.dataset !== "string" || !DATASET.test(o.dataset))) throw bad("dataset must be a dataset name");
  if (o.force != null && typeof o.force !== "boolean") throw bad("force must be true or false");
  const ds = o.dataset ? await loadDataset(c, o.dataset) : null;
  const { items, pending } = await candidates(c, spec, async () => null); // counts only: nothing is graded here
  if (!o.force && items.length + pending === 0) throw new Problem(409, "Matches nothing", NOTHING);
  const evidence = ds ? [...(await events(c, ds.examples.map((x: Row) => x.span_id))).keys()].sort() : [];
  const reqHash = await sha(canonical({ ...o, requirement, dataset: o.dataset ?? null, force: o.force ?? null }));
  const grading = (await loadSettings(c.db, c.ws)).grading === "on";
  let made: Row = null;
  const r = await append(c, async (last) => {
    const prior = (await customSpecs(c.db, c.ws)).get(o.name);  // read inside build: a racing approval makes this one the next version
    if (prior && canonical(prior.spec as unknown as Obj) === canonical(spec as unknown as Obj)) {
      throw new Problem(409, "Unchanged", `${o.name} v${prior.version} already has this spec`);
    }
    const version = String(prior ? +prior.version + 1 : 1);
    const now = c.now(), at = last && last > now ? last : now; // stamped: never before the newest stored row
    const row: Obj = { v: "b1", kind: "decision", observed_at: at, layer: "evaluator", funnels: ["all"], decided_at: at,
      decided_by: { kind: "person", name: o.by, version }, evidence,
      input_snapshot: { id: "snap_" + (await sha([...evidence, at])).slice(0, 16), as_of: at, event_count: evidence.length },
      resolution: { rule_id: await ruleId(REG.review_rule as unknown as Obj), horizon_at: null, rule: REG.review_rule as unknown as Obj },
      name: o.name, version, spec: spec as unknown as Obj, requirement, description: o.description };
    made = await finish(row, "dc_" + (await sha(["evaluator", o.name, version, canonical(spec as unknown as Obj)])).slice(0, 20));
    return [made];
  }, { idem: { scope: "evaluator", key, reqHash, result: () => JSON.stringify({ name: made.name, version: made.version, decision_id: made.id }) },
    // grade every lead with the new version, in the same transaction as the approval
    // (and record the version as backfilled, so the cron does not queue it again; with grading off the cron backfills it later)
    also: (db) => grading ? [db.prepare(`INSERT INTO grade_pending (ws, person, seq) SELECT ws, person, (SELECT max(seq) FROM log WHERE ws = ?)
      FROM rm_traces WHERE ws = ? AND person IS NOT NULL ON CONFLICT (ws, person) DO UPDATE SET seq = excluded.seq`).bind(c.ws, c.ws),
      db.prepare(`INSERT INTO ws_versions (ws, evaluator, version) VALUES (?, ?, ?) ON CONFLICT (ws, evaluator) DO UPDATE SET version = excluded.version`)
        .bind(c.ws, "custom:" + made.name, made.version)] : [] });
  if (r.replay) return { created: false, ...JSON.parse(r.replay), backfill_queued: false };
  if (grading && c.env.GRADE_QUEUE) await c.env.GRADE_QUEUE.send({ ws: c.ws });
  return { created: true, name: made.name, version: made.version, decision_id: made.id, backfill_queued: grading };
}

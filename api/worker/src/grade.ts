// Graders and monitors in the Worker (owner 12:26): a port of backend/workspace/{evaluators,monitors,providers}.py.
// The Python engine stays the referee: the contract tests run both over the same events and compare every result.
//
// Each evaluator and monitor yields intents (target span, evidence, fire time, and for LLM judges the judge inputs).
// An intent becomes a decision row only when its decision time is due (<= asOf), it is not stored yet (the id is
// sha(layer, name, version, target), so a retry adds nothing), it is sampled in, and today's cap has room. A due-later
// intent sets a timer the 15-minute cron picks up. The judge runs only for intents that will be appended.
import REG from "./registry.json";
import { finish, fmt1, iso, ms, Obj, pyDumps, ruleId, sha } from "./canon";
import { anchorOf, byPerson, eventKey, first, isSent, projectOf } from "./readmodel";
import { append, Ctx, DEFAULT_CAP, loadSettings, Settings } from "./store";
import { applies, Doc, judgePrompt, leadApplies, ruleResult, Spec, stubJudge, timeline, traceCheck } from "./dsl";

type Row = any;
const HOUR = 3600e3, LAG = REG.lag_s * 1000, CONNECTED = ms(REG.connected);
const version = (env: Ctx["env"], name: string) => {
  const o = env.EVALUATOR_VERSIONS ? JSON.parse(env.EVALUATOR_VERSIONS) : {};
  return String(o[name] ?? (REG.evaluators.find((e) => e.name === name) ?? REG.monitors.find((m) => m.name === name))!.version);
};

type Intent = { layer: "eval" | "stall"; name: string; evs: Row[]; evidence: Row[]; target: Row; fire: number; rule: Row;
  extra: (j?: Judged) => Obj | null; judge?: { name: string; inputs: Row; custom?: Custom }; version?: string };
type Judged = { passed: boolean; rationale: string; meta: Row };

// ---- evaluators (workspace/evaluators.py)
function* evaluators(evs: Row[]): Generator<Intent> {
  const ev = (name: string, evidence: Row[], target: Row, fire: number, extra: (j?: Judged) => Obj | null, judge?: Intent["judge"]): Intent =>
    ({ layer: "eval", name, evs, evidence, target, fire, rule: REG.review_rule, extra, judge });
  // followup_24h
  const a = anchorOf(evs);
  if (a?.occurred_at) {
    const t0 = ms(a.occurred_at), deadline = t0 + 24 * HOUR;
    const sent = first(evs, (e) => isSent(e) && e.occurred_at && ms(e.occurred_at) >= t0);
    const what = a.event_name === "badge_scan" ? "badge scan" : "demo request";
    if (sent && ms(sent.occurred_at) <= deadline) {
      const h = (ms(sent.occurred_at) - t0) / HOUR;
      yield ev("followup_24h", [a, sent], sent, ms(sent.observed_at), () => ({ target_event: sent.id, passed: true, judge: null,
        rationale: `${what} ${a.occurred_at}; first email ${sent.occurred_at} by ${sent.fields.by}, ${fmt1(h)} h (limit 24 h).` }));
    } else {
      yield ev("followup_24h", [a], a, deadline, () => ({ target_event: a.id, passed: false, judge: null,
        rationale: `${what} ${a.occurred_at}; no email by ${iso(deadline)} (limit 24 h).` }));
    }
  }
  // reply_answered
  for (const r of evs) {
    if (r.event_name !== "email" || !["replied", "received"].includes(r.fields.action) || !r.fields.text.includes("?") || !r.occurred_at) continue;
    const topic = REG.topics.find((t) => r.fields.text.toLowerCase().includes(t));
    const ans = first(evs, (e) => isSent(e) && e.occurred_at && e.occurred_at > r.occurred_at);
    if (topic && ans) {
      const ok = ans.fields.text.toLowerCase().includes(topic);
      const q = r.fields.text.split(". ").find((s: string) => s.includes("?")).trim();
      yield ev("reply_answered", [r, ans], ans, ms(ans.observed_at), () => ({ target_event: ans.id, passed: ok, judge: null,
        rationale: `Asked: "${q}" Answer ${ok ? "names" : "does not name"} "${topic}".` }));
    }
  }
  // LLM judges
  const judged = (j?: Judged) => (j ? { passed: j.passed, rationale: j.rationale, judge: j.meta } : null);
  const note = first(evs, (e) => e.event_name === "booth_note");
  for (const call of evs.filter((e) => e.event_name === "call")) {
    if (!note) break;
    const ours = call.fields.by, ex = call.fields.excerpts;
    const inputs = { booth_note: note.fields.text,
      rep_lines: ex.filter((x: Row) => x.speaker === ours).map((x: Row) => ({ at_s: x.at_s, text: x.text })),
      prospect_lines: ex.filter((x: Row) => x.speaker !== ours).map((x: Row) => ({ at_s: x.at_s, text: x.text })) };
    yield ev("demo_covered_booth_pain", [note, call], call, ms(call.observed_at), (j) => j ? { target_event: call.id, ...judged(j)! } : null,
      { name: "demo_covered_booth_pain", inputs });
  }
  const llmSpans = (agent: string) => evs.filter((e) => e.event_name === "llm" && e.fields.agent === agent && e.fields.status === "ok");
  for (const c of llmSpans("research-agent")) {
    yield ev("grounded_in_inputs", [c], c, ms(c.observed_at), (j) => j ? { target_event: c.id, ...judged(j)! } : null,
      { name: "grounded_in_inputs", inputs: { inputs: c.fields.inputs, output: c.fields.output } });
  }
  for (const c of llmSpans("ai-sdr")) {
    yield ev("persona_match", [c], c, ms(c.observed_at), (j) => j ? { target_event: c.id, ...judged(j)! } : null,
      { name: "persona_match", inputs: { title: c.fields.inputs.title, draft: c.fields.output } });
  }
}

// ---- her evaluators: the latest approved spec per name, from the log (layer "evaluator" decisions)
export type Custom = { name: string; version: string; spec: Spec; requirement: string | null; description: string; by: string;
  at: string; id: string };
export async function customSpecs(db: D1Database, ws: string): Promise<Map<string, Custom>> {
  const rows = (await db.prepare(`SELECT body FROM log l WHERE ws = ? AND kind = 'decision' AND layer = 'evaluator'
    AND NOT EXISTS (SELECT 1 FROM log c WHERE c.ws = l.ws AND c.kind = 'correction' AND c.ref = l.id) ORDER BY seq`).bind(ws)
    .all<{ body: string }>()).results.map((r) => JSON.parse(r.body));
  const out = new Map<string, Custom>();
  for (const d of rows) out.set(d.name, { name: d.name, version: d.version, spec: d.spec, requirement: d.requirement,
    description: d.description, by: d.decided_by.name, at: d.decided_at, id: d.id });
  return out;
}
export async function contextDocs(db: D1Database, ws: string): Promise<Doc[]> {
  return (await db.prepare("SELECT name, text FROM context_docs WHERE ws = ? ORDER BY name").bind(ws).all<Doc>()).results;
}

function* customs(evs: Row[], specs: Custom[]): Generator<Intent> {
  for (const c of specs) {
    const s = c.spec;
    if (s.scope !== "trace") continue;
    const base = { layer: "eval" as const, name: c.name, version: c.version, evs, rule: REG.review_rule };
    if (s.kind === "rule") { // one result per lead, on its anchor (or first event), once the window has closed or a hit decides it
      const r = traceCheck(s, evs);
      if (r) yield { ...base, evidence: r.evidence, target: r.target, fire: r.fire,
        extra: () => ({ target_event: r.target.id, passed: r.passed, rationale: r.rationale, judge: null }) };
    } else if (leadApplies(s, evs)) {
      // shortcut: judged once, on the lead's events as of its newest one; later events do not re-judge it (results are immutable)
      yield { ...base, evidence: [evs[0]], target: evs[0], fire: Math.max(...evs.map((e) => ms(e.observed_at))),
        extra: (j) => (j ? { target_event: evs[0].id, passed: j.passed, rationale: j.rationale, judge: j.meta } : null),
        judge: { name: c.name, inputs: timeline(evs), custom: c } };
    }
  }
  for (const c of specs) for (const e of evs) {
    const s = c.spec;
    if (s.scope === "trace" || !applies(s, e)) continue;
    yield { layer: "eval", name: c.name, version: c.version, evs, evidence: [e], target: e, fire: ms(e.observed_at), rule: REG.review_rule,
      extra: s.kind === "rule" ? () => ({ target_event: e.id, ...ruleResult(s, e), judge: null })
        : (j) => (j ? { target_event: e.id, passed: j.passed, rationale: j.rationale, judge: j.meta } : null),
      judge: s.kind === "llm_judge" ? { name: c.name, inputs: e.fields, custom: c } : undefined };
  }
}

// ---- monitors (workspace/monitors.py)
function* monitors(evs: Row[]): Generator<Intent> {
  const quiet = (after: Row, hours: number, pred: (e: Row) => boolean): [boolean, number] => {
    const t0 = ms(after.occurred_at), t1 = t0 + hours * HOUR;
    return [!evs.some((e) => e.occurred_at && pred(e) && t0 < ms(e.occurred_at) && ms(e.occurred_at) <= t1), t1];
  };
  const alert = (name: string, evidence: Row[], stall: Row, fire: number, reason: string): Intent | null =>
    fire < CONNECTED ? null : { layer: "stall", name, evs, evidence, target: stall, fire, rule: REG.stall_rule,
      extra: () => ({ stall_event: stall.id, reason }) };
  const scan = first(evs, (e) => e.event_name === "badge_scan"), sent = first(evs, isSent);
  const out: (Intent | null)[] = [];
  if (scan && sent?.occurred_at && scan.fields.rating === "Hot") {
    const [q, t1] = quiet(sent, 48, (e) => e.event_name === "email" && ["replied", "received"].includes(e.fields.action));
    if (q) out.push(alert("hot_no_reply_48h", [scan, sent], sent, t1,
      `Rated Hot at the booth; emailed ${sent.occurred_at}; no reply by ${iso(t1).slice(0, 16).replace("T", " ")} UTC.`));
  }
  for (const t of evs.filter((e) => e.event_name === "product" && e.fields.action === "trial_started" && e.occurred_at)) {
    const [q, t1] = quiet(t, 72, isSent);
    if (q) out.push(alert("trial_no_touch_72h", [t], t, t1, `Trial started ${t.occurred_at}; no email from us in 72 h.`));
  }
  for (const n of evs.filter((e) => e.event_name === "meeting" && e.fields.action === "no_show" && e.occurred_at)) {
    const [q, t1] = quiet(n, 24, (e) => e.event_name === "meeting" && e.fields.action === "booked");
    if (q) out.push(alert("no_show_not_rebooked_24h", [n], n, t1, `No-show on ${n.occurred_at}; nothing rebooked in 24 h.`));
  }
  for (const x of out) if (x) yield x;
}

// ---- the decision row (evaluators.decision)
const decisionAt = (i: Intent) => Math.max(i.fire, ...i.evidence.map((e) => ms(e.observed_at))) + LAG;
const versionOf = (env: Ctx["env"], i: Intent) => i.version ?? version(env, i.name);
async function decisionId(env: Ctx["env"], i: Intent) {
  const name = i.layer === "stall" ? "monitor:" + i.name : i.name;
  return "dc_" + (await sha([i.layer, name, versionOf(env, i), i.target.id])).slice(0, 20);
}
async function decisionRow(env: Ctx["env"], i: Intent, extra: Obj, observed: string): Promise<Obj> {
  const at = iso(decisionAt(i)), badge = first(i.evs, (e) => e.event_name === "badge_scan");
  const name = i.layer === "stall" ? "monitor:" + i.name : i.name;
  const kind = i.layer === "eval" && extra.judge ? "model" : "rule";
  const row: Obj = { v: "b1", kind: "decision", observed_at: observed, layer: i.layer, funnels: [projectOf(i.evs)], decided_at: at,
    decided_by: { kind, name, version: versionOf(env, i) }, evidence: i.evidence.map((e) => e.id),
    input_snapshot: { id: "snap_" + (await sha([...i.evidence.map((e) => e.id), at])).slice(0, 16), as_of: at, event_count: i.evidence.length },
    resolution: { rule_id: await ruleId(i.rule), horizon_at: null, rule: i.rule },
    subject: { account_ref: i.evs[0].account_key, account_name: badge ? badge.fields.company : null, people: [i.evs[0].person_key] }, ...extra };
  return finish(row, await decisionId(env, i));
}

// ---- judges: the stub (providers.Stub) or her provider on her key
const WORD = "[\\p{L}\\p{N}_]";
const TOKEN = new RegExp(`(?<!${WORD})(?:[A-Z][A-Za-z0-9-]*|\\d[\\d,]*)(?:(?<=${WORD})(?!${WORD})|(?<!${WORD})(?=${WORD}))`, "gu");
export const STUB: Record<string, (i: Row) => { passed: boolean; rationale: string }> = {
  demo_covered_booth_pain(i) {
    const words = REG.pain_words.filter((w) => i.booth_note.toLowerCase().includes(w));
    const hit = i.rep_lines.find((l: Row) => words.some((w) => l.text.toLowerCase().includes(w)));
    const said = hit ? `rep at ${Math.floor(hit.at_s / 60)}:${String(hit.at_s % 60).padStart(2, "0")}: "${hit.text}"` : "no rep line names it";
    return { passed: !!hit, rationale: `Booth note: "${i.booth_note}". Pain word(s) ${words.join(", ") || "none"}; ${said}.` };
  },
  grounded_in_inputs(i) {
    const source = pyDumps(i.inputs);
    const missing = [...String(i.output).matchAll(TOKEN)].map((m) => m[0]).filter((t) => !source.includes(t));
    return { passed: !missing.length, rationale: missing.length ? `Not in the inputs: ${missing.join(", ")}. Output: "${i.output}"`
      : "Every name and number in the summary appears in the inputs." };
  },
  persona_match(i) {
    const leader = REG.leader_words.some((w) => i.title.includes(w));
    const pitched = i.draft.includes("your org") ? "team-level" : i.draft.includes("your own workflow") ? "workflow" : "unclear";
    const want = leader ? "team-level" : "workflow";
    return { passed: pitched === want, rationale: `Title "${i.title}" calls for a ${want} pitch; the draft makes a ${pitched} pitch.` };
  },
};

/** Call her provider with her key. The key lives only in this function's arguments: never logged, never stored. */
export async function complete(provider: string, model: string, baseUrl: string | null, key: string, prompt: string) {
  const signal = AbortSignal.timeout(60_000);
  let res: Response;
  try {
    res = provider === "anthropic"
      ? await fetch("https://api.anthropic.com/v1/messages", { method: "POST", signal, headers: { "content-type": "application/json",
        "x-api-key": key, "anthropic-version": "2023-06-01" }, body: JSON.stringify({ model, max_tokens: 1024, messages: [{ role: "user", content: prompt }] }) })
      : await fetch(`${baseUrl ?? "https://api.openai.com/v1"}/chat/completions`, { method: "POST", signal,
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }] }) });
  } catch { return { text: null, error: "provider unreachable or timed out" }; }
  if (!res.ok) return { text: null, error: `provider returned HTTP ${res.status}` }; // no body: it is the provider's text, not ours
  try {
    const out: any = await res.json();
    const text = provider === "anthropic" ? out.content.map((b: any) => b.text ?? "").join("") : out.choices[0].message.content;
    if (typeof text !== "string" || !text) throw new Error();
    return { text, error: null };
  } catch { return { text: null, error: "provider answer had no text" }; }
}

/** The workspace's background judge key: a Worker secret JUDGE_KEY_<WS>, or a Secrets Store binding of that name. */
export async function judgeKey(env: Ctx["env"], ws: string): Promise<string | null> {
  const b: any = env["JUDGE_KEY_" + ws.toUpperCase().replace(/-/g, "_")];
  return typeof b === "string" ? b : b?.get ? await b.get() : null;
}

/** A model's JSON answer, tolerating a code fence or a sentence around it. */
export function answerJson(text: string): any {
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  return JSON.parse(a >= 0 && b > a ? text.slice(a, b + 1) : text);
}

/** Her LLM judge on one span: the stub, or her provider with her context docs. null = not run (no key, bad answer);
 *  "retry" = the provider failed (unreachable, HTTP error), worth another try at the next tick. */
export async function judgeCustom(ctx: Ctx, s: Settings, c: { name: string; version: string; spec: Spec }, fields: Row, docs: Doc[]): Promise<Judged | null | "retry"> {
  if (c.spec.kind !== "llm_judge" || !s.judge) return null;
  const cfg = s.judge, stub = cfg.provider === "stub";
  const meta = { provider: stub ? "stub" : cfg.provider, model: stub ? "stub-rules-v1" : cfg.model, prompt_id: "custom:" + c.name, prompt_version: c.version };
  if (stub) return { ...stubJudge(c.spec, fields), meta };
  const key = await judgeKey(ctx.env, ctx.ws);
  if (!key) return null;
  const out = await complete(cfg.provider, cfg.model, cfg.base_url, key, judgePrompt(c.spec, fields, docs));
  if (out.error) { console.error(`judge ${c.name}: ${out.error}`); return "retry"; }
  try {
    const v = answerJson(out.text!);
    if (typeof v.passed !== "boolean" || typeof v.rationale !== "string" || !v.rationale) throw new Error();
    return { passed: v.passed, rationale: v.rationale, meta };
  } catch { console.error(`judge ${c.name}: answer was not {"passed", "rationale"}`); return null; }
}

async function runJudge(ctx: Ctx, s: Settings, name: string, inputs: Row): Promise<Judged | null | "retry"> {
  const j = (REG.judges as Record<string, { prompt_id: string; version: string; template: string }>)[name];
  const cfg = s.judge!;
  const meta = { provider: cfg.provider === "stub" ? "stub" : cfg.provider, model: cfg.provider === "stub" ? "stub-rules-v1" : cfg.model,
    prompt_id: j.prompt_id, prompt_version: j.version };
  if (cfg.provider === "stub") return { ...STUB[name](inputs), meta };
  const key = await judgeKey(ctx.env, ctx.ws);
  if (!key) return null;
  const prompt = j.template.replace("{inputs}", JSON.stringify(inputs, null, 1)).replace(/\{\{/g, "{").replace(/\}\}/g, "}");
  const out = await complete(cfg.provider, cfg.model, cfg.base_url, key, prompt);
  if (out.error) { console.error(`judge ${name}: ${out.error}`); return "retry"; }
  try {
    const v = JSON.parse(out.text!.trim());
    if (typeof v.passed !== "boolean" || typeof v.rationale !== "string" || !v.rationale) throw new Error();
    return { passed: v.passed, rationale: v.rationale, meta };
  } catch { console.error(`judge ${name}: answer was not {"passed", "rationale"}`); return null; } // no silent pass
}

// ---- one grading run over some leads
const unit = async (ws: string, name: string, target: string) => parseInt((await sha([ws, name, target])).slice(0, 8), 16) / 2 ** 32;
const nextDay = (now: string) => iso(Date.UTC(+now.slice(0, 4), +now.slice(5, 7) - 1, +now.slice(8, 10) + 1));

export async function gradePersons(ctx: Ctx, persons: string[], asOf: string) {
  const { db, ws, env } = ctx;
  const s = await loadSettings(db, ws);
  if (s.grading !== "on" || !persons.length) return { appended: 0 };
  const corrected = new Set((await db.prepare("SELECT ref FROM log WHERE ws = ? AND kind = 'correction'").bind(ws).all<{ ref: string }>()).results.map((r) => r.ref));
  const rows: Row[] = [];
  for (let i = 0; i < persons.length; i += 80) {
    const c = persons.slice(i, i + 80);
    rows.push(...(await db.prepare(`SELECT body FROM log WHERE ws = ? AND kind = 'event' AND person_key IN (${c.map(() => "?").join(",")})`)
      .bind(ws, ...c).all<{ body: string }>()).results.map((r) => JSON.parse(r.body)).filter((e) => !corrected.has(e.id)));
  }
  const now = ctx.now(), today = now.slice(0, 10), asOfMs = ms(asOf);
  const used = new Map<string, number>();
  for (const r of (await db.prepare("SELECT evaluator, n FROM usage WHERE ws = ? AND day = ?").bind(ws, today).all<{ evaluator: string; n: number }>()).results) used.set(r.evaluator, r.n);
  const added = new Map<string, number>();
  const out: { at: number; tree: (observed: string) => Promise<Obj> }[] = [];
  const timers = new Map<string, number>();
  const specs = [...(await customSpecs(db, ws)).values()];
  let docs: Doc[] | null = null; // loaded once, only if a live custom judge runs
  for (const [person, evs] of byPerson(rows)) {
    const intents = [...evaluators(evs), ...customs(evs, specs), ...monitors(evs)];
    const ids = await Promise.all(intents.map((x) => decisionId(env, x)));
    const stored = new Set((await db.prepare(`SELECT id FROM log WHERE ws = ? AND id IN (${ids.map(() => "?").join(",") || "''"})`)
      .bind(ws, ...ids).all<{ id: string }>()).results.map((r) => r.id));
    for (const [n, x] of intents.entries()) {
      if (stored.has(ids[n])) continue;
      const at = decisionAt(x);
      if (at > asOfMs) { timers.set(person, Math.min(timers.get(person) ?? Infinity, at)); continue; }
      let judged: Judged | undefined;
      if (x.layer === "eval") {
        const cfg = s.evaluators[x.name] ?? { sample_rate: 1, daily_cap: x.judge ? DEFAULT_CAP : null };
        if ((await unit(ws, x.name, x.target.id)) >= cfg.sample_rate) continue; // sampled out, for good
        if (cfg.daily_cap !== null && (used.get(x.name) ?? 0) + (added.get(x.name) ?? 0) >= cfg.daily_cap) {
          timers.set(person, Math.min(timers.get(person) ?? Infinity, ms(nextDay(now)))); continue;
        }
        if (x.judge) {
          if (!s.judge) continue; // no judge configured: LLM judges do not run
          const c = x.judge.custom;
          if (c && s.judge.provider !== "stub" && !docs) docs = await contextDocs(db, ws);
          const j = c ? await judgeCustom(ctx, s, c, x.judge.inputs, docs ?? []) : await runJudge(ctx, s, x.judge.name, x.judge.inputs);
          // a provider failure is retried at the next tick; a missing key or a malformed answer is not (no paid call loop)
          if (j === "retry") timers.set(person, Math.min(timers.get(person) ?? Infinity, ms(now)));
          if (!j || j === "retry") continue;
          judged = j;
        }
        added.set(x.name, (added.get(x.name) ?? 0) + 1);
      }
      const extra = x.extra(judged)!;
      out.push({ at, tree: (observed) => decisionRow(env, x, extra, observed) });
    }
  }
  out.sort((a, b) => a.at - b.at);
  let appended = 0;
  if (out.length) {
    const r = await append(ctx, async (last) => {
      let floor = last ?? "";
      const trees: Obj[] = [];
      for (const o of out) {
        const observed = iso(o.at) > floor ? iso(o.at) : floor; // stamped: never before the newest stored row
        floor = observed;
        trees.push(await o.tree(observed));
      }
      return trees;
    }, { server: true, usage: added, usageDay: today });
    appended = r.added;
  }
  const st: D1PreparedStatement[] = [];
  for (const p of new Set(byPerson(rows).map(([p]) => p))) {
    st.push(timers.has(p)
      ? db.prepare("INSERT INTO timers (ws, person, due_at) VALUES (?, ?, ?) ON CONFLICT (ws, person) DO UPDATE SET due_at = excluded.due_at").bind(ws, p, iso(timers.get(p)!))
      : db.prepare("DELETE FROM timers WHERE ws = ? AND person = ?").bind(ws, p));
  }
  if (st.length) await db.batch(st);
  return { appended };
}

/** Drain the work list: leads with new events, graded as of the log's watermark (every row observed before the newest
 *  stored one is already stored, because appends are in time order), capped by the clock. */
export async function drain(ctx: Ctx, budgetMs = 20_000) {
  const { db, ws } = ctx, t = Date.now();
  let appended = 0;
  for (;;) {
    const work = (await db.prepare("SELECT person, seq FROM grade_pending WHERE ws = ? ORDER BY person LIMIT 40").bind(ws).all<{ person: string; seq: number }>()).results;
    if (!work.length) return { appended, more: false };
    const w = (await db.prepare("SELECT max(observed_at) AS w FROM log WHERE ws = ?").bind(ws).first<{ w: string }>())!.w;
    const now = ctx.now(), asOf = iso(Math.min(ms(now), ms(w) - 1000));
    appended += (await gradePersons(ctx, work.map((x) => x.person), asOf)).appended;
    await db.batch(work.map((x) => db.prepare("DELETE FROM grade_pending WHERE ws = ? AND person = ? AND seq <= ?").bind(ws, x.person, x.seq)));
    if (Date.now() - t > budgetMs) return { appended, more: true };
  }
}

/** The 15-minute tick: queue a backfill for any evaluator whose version changed, grade leads whose results came due
 *  (as of the clock: time-based checks need one), then drain the work list. */
export async function tick(ctx: Ctx) {
  const { db, ws, env } = ctx;
  if ((await loadSettings(db, ws)).grading !== "on") return { backfill: [], due: 0, appended: 0 };
  const seen = new Map((await db.prepare("SELECT evaluator, version FROM ws_versions WHERE ws = ?").bind(ws).all<{ evaluator: string; version: string }>())
    .results.map((r) => [r.evaluator, r.version]));
  const want = new Map(REG.evaluators.map((e) => [e.name, version(env, e.name)]));
  const changed = [...want].filter(([n, v]) => seen.get(n) !== v).map(([n]) => n);
  // first tick only records built-in versions: grading at ingest already covered them
  const backfill = REG.evaluators.some((e) => seen.has(e.name)) ? changed : [];
  // her evaluators: a version approved while grading was off (or never backfilled) is backfilled here, once
  for (const c of (await customSpecs(db, ws)).values()) {
    if (seen.get("custom:" + c.name) === c.version) continue;
    want.set("custom:" + c.name, c.version);
    changed.push("custom:" + c.name);
    backfill.push("custom:" + c.name);
  }
  const st: D1PreparedStatement[] = changed.map((n) => db.prepare(`INSERT INTO ws_versions (ws, evaluator, version) VALUES (?, ?, ?)
    ON CONFLICT (ws, evaluator) DO UPDATE SET version = excluded.version`).bind(ws, n, want.get(n)!));
  if (backfill.length) st.push(db.prepare(`INSERT INTO grade_pending (ws, person, seq) SELECT ws, person, (SELECT max(seq) FROM log WHERE ws = ?)
    FROM rm_traces WHERE ws = ? AND person IS NOT NULL ON CONFLICT (ws, person) DO UPDATE SET seq = excluded.seq`).bind(ws, ws));
  if (st.length) await db.batch(st);
  const now = ctx.now();
  const due = (await db.prepare("SELECT person FROM timers WHERE ws = ? AND due_at <= ?").bind(ws, now).all<{ person: string }>()).results.map((r) => r.person);
  let appended = 0;
  for (let i = 0; i < due.length; i += 40) appended += (await gradePersons(ctx, due.slice(i, i + 40), now)).appended;
  const d = await drain(ctx);
  if (d.more && env.GRADE_QUEUE) await env.GRADE_QUEUE.send({ ws });
  return { backfill, due: due.length, appended: appended + d.appended };
}
export { eventKey };

// Loop 1, the self-calibrating check (briefs/judge-calibration-loop.md): a port of backend/workspace/calibrate.py, which
// stays the referee (the contract tests compare both on the sample). Trigger, split, agreement and the gate are pure;
// the draft and the draft's verdicts are model calls at temperature 0, recorded by sha(provider, model, 0, prompt) in
// llm_calls, so a rerun replays them. One run appends one `calibration` decision per attempt (id = check, version, her
// labels): a rerun on the same labels adds nothing, a run killed before the append resumes from the recorded calls, and
// a promoted row IS the next version (the graders read it via grade.ts calibrated()), so nothing half-written is live.
import REG from "./registry.json";
import { finish, iso, Obj, ruleId, sha } from "./canon";
import { answerJson, builtinPrompt, calibrated, complete, evaluators, history, judgeKey, STUB, stubDraft } from "./grade";
import { byPerson, cmp } from "./readmodel";
import { append, Ctx, loadSettings } from "./store";

type Row = any;
const C = REG.calibration;
export type Lab = { span_id: string; expected: boolean; passed: boolean; rationale: string };
type Fb = { id: string; version: string; span_id: string; passed: boolean; rationale: string; label: { right: boolean; at: string } | null };

/** calibrate.labelled: her labels carried to `version`, one per step she labelled that it graded, by step id. */
export function labelled(fb: Fb[], version: string): Lab[] {
  const want = new Map<string, [string, string, boolean]>();
  for (const f of fb) {
    if (!f.label) continue;
    const w = want.get(f.span_id);
    if (!w || cmp(f.label.at, w[0]) > 0 || (f.label.at === w[0] && cmp(f.id, w[1]) > 0)) want.set(f.span_id, [f.label.at, f.id, f.passed === f.label.right]);
  }
  const cur = new Map(fb.filter((f) => f.version === version).map((f) => [f.span_id, f]));
  return [...want.keys()].sort(cmp).filter((s) => cur.has(s))
    .map((s) => ({ span_id: s, expected: want.get(s)![2], passed: cur.get(s)!.passed, rationale: cur.get(s)!.rationale }));
}
export const agreed = (rows: Lab[]) => rows.filter((r) => r.passed === r.expected).length;
const trigger = (rows: Lab[]) => rows.length >= C.min_labels && 100 * agreed(rows) < C.trust_pct * rows.length;
const heldOut = async (span: string) => parseInt((await sha([C.seed, span])).slice(0, 8), 16) * 100 < C.held_out_pct * 2 ** 32;

type Scored = { span_id: string; expected: boolean; before: boolean; after: boolean; call: string };
function gate(rows: Scored[]): [boolean, string] {
  const n = rows.length, before = rows.filter((r) => r.before === r.expected).length, after = rows.filter((r) => r.after === r.expected).length;
  const broke = rows.filter((r) => r.before === r.expected && r.after !== r.expected).length;
  if (n < C.min_held_out) return [false, `Only ${n} of her labels were held out; judging a change needs ${C.min_held_out}.`];
  if (broke) return [false, `It got ${broke} held-out ${broke === 1 ? "label" : "labels"} wrong that the current version gets right.`];
  if (100 * (after - before) < C.gain_pts * n) return [false, `It agreed on ${after} of ${n} held-out labels, against ${before} now; a change needs ${C.gain_pts} points more.`];
  return [true, `It agreed on ${after} of ${n} held-out labels, up from ${before}, and got none wrong that the current version gets right.`];
}
const change = (old: string, neu: string) => (neu.startsWith(old) ? neu.slice(old.length).trim() : "Rewrote the instructions.");
const instructionsOf = (name: string) => {
  const t = (REG.judges as Record<string, { template: string }>)[name].template;
  return t.endsWith(REG.judge_answer) ? t.slice(0, -REG.judge_answer.length) : t;
};

/** Every check's feedback rows on steps she labelled, by check (rm_feedback). */
export async function labelledFeedback(c: Ctx): Promise<Map<string, Fb[]>> {
  const rows = (await c.db.prepare(`SELECT f.evaluator, f.body, f.label FROM rm_feedback f WHERE f.ws = ? AND EXISTS (SELECT 1 FROM rm_feedback g
    WHERE g.ws = f.ws AND g.evaluator = f.evaluator AND g.span_id = f.span_id AND g.label IS NOT NULL)`).bind(c.ws)
    .all<{ evaluator: string; body: string; label: string | null }>()).results;
  const out = new Map<string, Fb[]>();
  for (const r of rows) (out.get(r.evaluator) ?? out.set(r.evaluator, []).get(r.evaluator)!).push({ ...JSON.parse(r.body), label: r.label ? JSON.parse(r.label) : null });
  return out;
}

/** calibrate.summary: the latest attempt as GET /evaluators shows it. */
export function summary(d: Row) {
  const h = d.held_out;
  return { id: d.id, at: d.decided_at, from_version: d.from_version, version: d.version, promoted: d.promoted, reason: d.reason,
    change: d.candidate.change, model: d.candidate.model, labels: d.labels.n, tune: d.split.tune.length, held_out: h.n, before: h.before,
    after: h.after, changed: h.steps.filter((s: Row) => s.before !== s.after).map((s: Row) => ({ span_id: s.span_id, right: s.after === s.expected })) };
}
export async function latestAttempts(c: Ctx): Promise<Map<string, Row>> {
  const rows = (await c.db.prepare(`SELECT body FROM log l WHERE ws = ? AND kind = 'decision' AND layer = 'calibration'
    AND NOT EXISTS (SELECT 1 FROM log x WHERE x.ws = l.ws AND x.kind = 'correction' AND x.ref = l.id) ORDER BY decided_at, id`).bind(c.ws)
    .all<{ body: string }>()).results.map((r) => JSON.parse(r.body));
  return new Map(rows.map((d) => [d.name, d]));
}

/** calibrate.run: calibrate every LLM judge that needs it, as of now. Returns the rows appended. */
export async function calibrate(c: Ctx): Promise<Row[]> {
  const { db, ws } = c, s = await loadSettings(db, ws);
  const cfg = s.judge;
  if (!cfg) return []; // no judge configured: no model to draft or grade with
  const stub = cfg.provider === "stub";
  const key = stub ? null : await judgeKey(c.env, ws);
  if (!stub && !key) return [];
  const prov = stub ? "stub" : cfg.provider, model = stub ? "stub-rules-v1" : cfg.model;
  const cal = await calibrated(db, ws), fb = await labelledFeedback(c);
  const done = new Set((await db.prepare("SELECT id FROM log WHERE ws = ? AND kind = 'decision' AND layer = 'calibration'").bind(ws).all<{ id: string }>())
    .results.map((r) => r.id));
  // one model call at temperature 0, recorded by hash; a recorded call is replayed, never re-run
  const call = async (prompt: string, offline: () => string): Promise<[string, string | null]> => {
    const h = await sha([prov, model, 0, prompt]);
    const got = await db.prepare("SELECT output FROM llm_calls WHERE ws = ? AND hash = ?").bind(ws, h).first<{ output: string }>();
    if (got) return [h, got.output];
    let text: string;
    if (stub) text = offline();
    else {
      const out = await complete(cfg.provider, cfg.model, cfg.base_url, key!, prompt, 0);
      if (out.error || !out.text) { console.error(`calibration: ${out.error}`); return [h, null]; }
      text = out.text;
    }
    await db.prepare("INSERT OR IGNORE INTO llm_calls (ws, hash, model, output, at) VALUES (?, ?, ?, ?, ?)").bind(ws, h, `${prov}/${model}`, text, c.now()).run();
    return [h, text];
  };
  const made: Row[] = [];
  for (const name of Object.keys(REG.judges)) {
    const hist = history(name, cal), ver = hist.at(-1)![0];
    const rows = labelled(fb.get(name) ?? [], ver);
    const rid = "dc_" + (await sha(["calibration", name, ver, rows.map((r) => [r.span_id, r.expected])])).slice(0, 20);
    if (!trigger(rows) || done.has(rid)) continue;
    const ins = hist.at(-1)![2] ?? instructionsOf(name);
    // the judge's inputs on each labelled step, from the step's lead (the same intents the graders run)
    const spans = rows.map((r) => r.span_id);
    const people = [...new Set((await db.prepare(`SELECT person_key FROM log WHERE ws = ? AND id IN (${spans.map(() => "?").join(",")})`)
      .bind(ws, ...spans).all<{ person_key: string }>()).results.map((r) => r.person_key))];
    const corrected = new Set((await db.prepare("SELECT ref FROM log WHERE ws = ? AND kind = 'correction'").bind(ws).all<{ ref: string }>()).results.map((r) => r.ref));
    const evs: Row[] = [];
    for (let i = 0; i < people.length; i += 80) {
      const p = people.slice(i, i + 80);
      evs.push(...(await db.prepare(`SELECT body FROM log WHERE ws = ? AND kind = 'event' AND person_key IN (${p.map(() => "?").join(",")})`)
        .bind(ws, ...p).all<{ body: string }>()).results.map((r) => JSON.parse(r.body)).filter((e) => !corrected.has(e.id)));
    }
    const inputs = new Map<string, Row>();
    for (const [, mine] of byPerson(evs)) for (const x of evaluators(mine)) if (x.name === name && x.judge) inputs.set(x.target.id, x.judge.inputs);
    const tune: Lab[] = [], held: Lab[] = [];
    for (const r of rows) ((await heldOut(r.span_id)) ? held : tune).push(r);
    const verdict = (b: boolean) => (b ? "pass" : "fail");
    const examples = tune.filter((r) => r.passed !== r.expected).slice(0, C.max_examples)
      .map((r) => ({ inputs: inputs.get(r.span_id), judge_said: verdict(r.passed), judge_why: r.rationale, she_says: verdict(r.expected) }));
    const prompt = REG.calibrate_prompt.replaceAll("{examples}", () => JSON.stringify(examples, null, 1)).replaceAll("{instructions}", () => ins);
    const [h, text] = await call(prompt, () => stubDraft({ name, instructions: ins, examples }));
    if (text === null) continue; // the provider failed: the next tick tries again (recorded calls are kept)
    const draft = text.trim();
    const neu = String(Math.max(...hist.map((x) => +x[0])) + 1);
    const same = hist.find((x) => (x[2] ?? instructionsOf(name)) === draft)?.[0] ?? null;
    const scored: Scored[] = [];
    let ok = false, reason: string;
    if (same === null) {
      let failed = false;
      for (const r of held) {
        const { prompt: p } = builtinPrompt(name, inputs.get(r.span_id), draft, neu);
        const [ch, t] = await call(p, () => JSON.stringify(STUB[name](inputs.get(r.span_id), p)));
        let got: Row = null;
        try { got = t === null ? null : answerJson(t); } catch { got = null; }
        if (!got || typeof got.passed !== "boolean" || !got.rationale) { failed = true; break; } // no silent verdict
        scored.push({ span_id: r.span_id, expected: r.expected, before: r.passed, after: got.passed, call: ch });
      }
      if (failed) continue;
      [ok, reason] = gate(scored);
    } else reason = same === ver ? `The draft is version ${same}'s instructions; nothing to change.` : `The draft is version ${same}'s instructions again.`;
    const ev = [...spans].sort(cmp);
    const row = async (at: string, observed: string): Promise<Obj> => finish({ v: "b1", kind: "decision", observed_at: observed, layer: "calibration",
      funnels: ["all"], decided_at: at, decided_by: C.loop, evidence: ev,
      input_snapshot: { id: "snap_" + (await sha([...ev, at])).slice(0, 16), as_of: at, event_count: ev.length },
      resolution: { rule_id: await ruleId(REG.review_rule as unknown as Obj), horizon_at: null, rule: REG.review_rule as unknown as Obj },
      name, from_version: ver, version: ok ? neu : null, promoted: ok, reason,
      labels: { n: rows.length, agreed: agreed(rows) },
      split: { seed: C.seed, held_out_pct: C.held_out_pct, tune: tune.map((r) => r.span_id), held_out: held.map((r) => r.span_id) },
      candidate: { hash: (await sha([draft])).slice(0, 16), instructions: draft, change: change(ins, draft), model: { provider: prov, model, temperature: 0 }, call: h },
      held_out: { n: held.length, before: held.filter((r) => r.passed === r.expected).length,
        after: scored.length ? scored.filter((r) => r.after === r.expected).length : null, steps: scored } } as unknown as Obj, rid);
    const r = await append(c, async (last) => {
      const now = c.now();
      return [await row(now, last && last > now ? last : now)];
    }, { server: true });
    made.push(...r.rows);
  }
  return made;
}

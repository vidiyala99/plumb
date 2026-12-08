// GET /experiments (+ /{id}, /{id}/rows) and the `outcome` on GET /evaluators: a port of backend/workspace/experiments.py.
// Computed per request from the log, like /channels; the contract tests check both equal the Python readout.
import REG from "./registry.json";
import { ms, pyRound } from "./canon";
import { dollars, load, r4, R, significance, z } from "./channels";
import { cmp, dealKey, eventTime } from "./readmodel";
import type { Ctx } from "./store";

type Row = any;
const DAY = 86400e3, X = REG.experiments as Row[], FREE_MAIL = new Set(REG.free_mail as string[]);
const OUTCOME_DAYS = REG.experiment_rules.outcome_days, DEAL_DAYS = REG.experiment_rules.deal_days;

/** experiments.py erfc (Numerical Recipes erfcc), same operations in the same order, so both give the same bits. */
function erfc(x: number) {
  const zz = Math.abs(x), t = 1 / (1 + 0.5 * zz);
  const r = t * Math.exp(-zz * zz - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (
    0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? r : 2 - r;
}
export const pValue = (zz: number) => pyRound(erfc(Math.abs(zz) / Math.sqrt(2)), 4);

const arm = (rows: Row[]) => {
  const n = rows.length, k = rows.filter((r) => r.meeting).length;
  return { n, meetings: k, rate: n ? r4(k / n) : null };
};
const keyOf = (e: Row) => (e.account_key && !FREE_MAIL.has(e.account_key) ? "a:" + e.account_key : "p:" + e.person_key);
function index(events: Row[]) {
  const by = new Map<string, Row[]>();
  const put = (k: string, e: Row) => (by.get(k) ?? by.set(k, []).get(k)!).push(e);
  for (const e of events) if (["meeting", "crm", "email"].includes(e.event_name)) {
    const k = keyOf(e);
    put(k, e);
    if (k.startsWith("a:") && e.person_key) put("p:" + e.person_key, e); // a person's own events, for "did we email them"
  }
  return by;
}
const hit = (evs: Row[], t0: number, days: number, pred: (e: Row) => boolean) =>
  evs.some((e) => t0 <= ms(eventTime(e)) && ms(eventTime(e)) <= t0 + days * DAY && pred(e));
const booked = (e: Row) => e.event_name === "meeting" && e.fields.action === "booked";

/** Every event the experiments and evaluator outcomes read, the lead traces, the deals and the built channels. */
async function inputs(c: Ctx) {
  const { now, leads, deals, out } = await load(c);
  const events = (await c.db.prepare(`SELECT body FROM log WHERE ws = ? AND kind = 'event'
    AND json_extract(body, '$.event_name') IN ('meeting', 'crm', 'email', 'product', 'signal') ORDER BY seq`).bind(c.ws).all<{ body: string }>())
    .results.map((r) => JSON.parse(r.body));
  return { now, events, leads, deals, ch: out };
}

/** experiments.py learned(): what the replay says in words, from its own numbers (null while it runs). */
function learned(status: string, x: Row, acted: Row, ignored: Row, zz: number, p: number) {
  if (status === "running") return null;
  const arms = `Written to within ${x.act_days} days: ${acted.meetings} of ${acted.n} met. Not written to: ${ignored.meetings} of ${ignored.n} met`;
  const tail = `(z ${zz}, p ${p}).`;
  if (status === "worked") return `${arms}. Writing in time booked more meetings, past the noise ${tail}`;
  return (acted.rate ?? 0) > (ignored.rate ?? 0) ? `${arms}. Writing in time looked better, but not past the noise once every window closed ${tail}`
    : `${arms}. Writing in time booked no more meetings once every window closed ${tail}`;
}

export function build(events: Row[], leads: Row[], ch: Row, now: string) {
  const by = index(events), traceOf = new Map(leads.map((t) => [t.person, t.id]));
  const perMeeting: Record<string, number> = Object.fromEntries(ch.channels.map((x: Row) => [x.channel, x.outcome.meetings ? x.outcome.pipeline_usd / x.outcome.meetings : 0]));
  const ranked = new Set(ch.fixes.map((f: Row) => f.id));
  const sorted = [...events].sort((a, b) => cmp(eventTime(a), eventTime(b)) || cmp(a.id, b.id));
  return X.map((x) => {
    const first = new Map<string, Row>(), tr = x.trigger;
    for (const e of sorted) {
      const k = x.unit === "person" ? e.person_key : e.account_key;
      if (e.event_name === tr.event_name && e.fields[tr.field] === tr.value && k && !first.has(k) && (!x.until || eventTime(e) < x.until)) first.set(k, e);
    }
    const rows = [...first.entries()].sort((a, b) => cmp(a[0], b[0])).map(([p, a]) => {
      const t0 = ms(eventTime(a)), open = t0 + OUTCOME_DAYS * DAY > ms(now);
      const acted = hit(by.get(x.unit === "person" ? "p:" + p : keyOf(a)) ?? [], t0, x.act_days, (e) => e.event_name === "email" && e.fields.action === "sent");
      return { trace_id: traceOf.get(a.person_key) ?? null, person: a.person_key, account: a.account_key, at: eventTime(a),
        arm: open ? "open" : acted ? "acted" : "ignored", meeting: open ? null : hit(by.get(keyOf(a)) ?? [], t0, OUTCOME_DAYS, booked) };
    });
    const acted = arm(rows.filter((r) => r.arm === "acted")), ignored = arm(rows.filter((r) => r.arm === "ignored"));
    const zz = z(acted.meetings, acted.n, ignored.meetings, ignored.n), sig = significance(zz, acted.n);
    const lift = Math.max(0, (acted.rate ?? 0) - (ignored.rate ?? 0));
    const worked = acted.meetings >= R.min_converted && zz >= R.z, nOpen = rows.filter((r) => r.arm === "open").length;
    if (!worked) sig.needed = lift && acted.meetings ? Math.max(sig.needed ?? 0, Math.ceil((R.min_converted * acted.n) / acted.meetings)) : null;
    const added = pyRound(ignored.n * lift, 2), per = pyRound(perMeeting[x.channel] ?? 0, 2);
    const status = worked ? "worked" : nOpen ? "running" : "did_not";
    return { id: x.id, name: x.name, hypothesis: x.hypothesis, rule: x.rule, cohort: x.cohort, metric: x.metric, method: "replay",
      channel: x.channel, incident: x.incident, fix: ranked.has(x.fix) ? x.fix : null,
      summary: { leads: rows.length, open: nOpen, acted, ignored, lift: r4(lift), z: r4(zz, 2), p_value: pValue(zz), significance: sig,
        meetings_added: worked ? added : null, usd_per_meeting: per, pipeline_usd_delta: worked ? dollars(added, per) : null },
      result: { status, decided_by: `>= ${R.min_converted} acted-on leads met and z >= ${R.z}`, learned: learned(status, x, acted, ignored, r4(zz, 2)!, pValue(zz)) },
      limits: REG.experiment_limits, row_count: rows.length, rows };
  });
}

export async function experiments(c: Ctx) {
  const { now, events, leads, ch } = await inputs(c);
  return build(events, leads, ch, now);
}

/** evaluator name -> did a meeting follow the step it graded (pass side vs fail side), current version only. */
export async function evaluatorOutcomes(c: Ctx, versions: { name: string; version: string }[]) {
  const { now, events, deals } = await inputs(c);
  const fb = (await c.db.prepare(`SELECT f.evaluator, f.version, f.passed, l.body FROM rm_feedback f JOIN log l ON l.ws = f.ws AND l.id = f.span_id
    WHERE f.ws = ? AND l.kind = 'event'`).bind(c.ws).all<{ evaluator: string; version: string; passed: number; body: string }>()).results;
  const by = index(events), amount = new Map(deals.map((t) => [t.deal.id, t.deal.amount ?? 0]));
  const out: Record<string, Row> = {};
  for (const { name, version } of versions) { // an old version graded the same steps again
    const rows: Record<string, Row[]> = { 1: [], 0: [] };
    for (const f of fb) {
      if (f.evaluator !== name || f.version !== version) continue;
      const e = JSON.parse(f.body), t0 = ms(eventTime(e));
      if (t0 + OUTCOME_DAYS * DAY > ms(now)) continue;
      const mine = by.get(keyOf(e)) ?? [];
      const usd = mine.filter((d) => d.event_name === "crm" && d.fields.action === "deal_created" && t0 <= ms(eventTime(d)) && ms(eventTime(d)) <= t0 + DEAL_DAYS * DAY)
        .reduce((s, d) => s + (amount.get(dealKey(d)) ?? 0), 0);
      rows[f.passed].push({ meeting: hit(mine, t0, OUTCOME_DAYS, booked), usd });
    }
    const p = arm(rows[1]), q = arm(rows[0]), zz = z(p.meetings, p.n, q.meetings, q.n), sig = significance(zz, p.n);
    const per = (xs: Row[]) => (xs.length ? (xs.reduce((s, r) => s + r.usd, 0) / xs.length) * 100 : 0);
    out[name] = { pass: p, fail: q, z: r4(zz, 2), p_value: pValue(zz), significance: sig,
      pipeline_usd_per_100: sig.significant ? pyRound(per(rows[1]) - per(rows[0]), 2) : null };
  }
  return out;
}

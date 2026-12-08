// The one write path. append() checks rows against shape B, then stores them and the read-model rows they change in a
// single D1 batch (one transaction) that starts with a guard: if any other append landed after this one read the
// log, the batch aborts as a whole and is re-checked against the new state. So check + insert are atomic, a duplicate
// id or Idempotency-Key race ends as a replay or a 409 (never a 500), and the read model never sees half an append.
import REG from "./registry.json";
import { canonical, J } from "./canon";
import { check, Known } from "./validate";
import {
  accountKey, accountTrace, alertOf, byPerson, dealKey, dealTrace, feedbackOf, groupsOf, isAlert, labelOf, looseProject,
  playgroundOf, projectOf, rollupId, traceFor, traced,
} from "./readmodel";

type Row = any;
export interface Env {
  DB: D1Database;
  GRADE_QUEUE?: Queue<{ ws: string; hubspot?: unknown }>; // hubspot: a connector job (hubspot.ts), else a grading nudge
  WORKSPACES?: string; PUBLIC_WORKSPACES?: string; SAMPLE_WORKSPACES?: string; ALLOWED_ORIGINS?: string; CLOCK?: string; DEV_INSECURE_HOSTS?: string; EVALUATOR_VERSIONS?: string;
  [k: string]: unknown;
}
export type Ctx = { env: Env; db: D1Database; ws: string; key: CryptoKey; now: () => string };

export class Problem extends Error {
  constructor(public status: number, public title: string, public detail: string, public extra: Record<string, unknown> = {}) { super(detail); }
}

// ---- settings (never a key)
export type Settings = {
  grading: "on" | "off";
  judge: null | { provider: string; model: string; base_url: string | null };
  allowed_hosts: string[];
  evaluators: Record<string, { sample_rate: number; daily_cap: number | null }>;
};
export const DEFAULT_CAP = 500; // LLM-judge runs per evaluator per day unless she sets another
export function defaults(): Settings {
  return { grading: "on", judge: null, allowed_hosts: [],
    evaluators: Object.fromEntries(REG.evaluators.map((e) => [e.name, { sample_rate: 1, daily_cap: e.kind === "llm_judge" ? DEFAULT_CAP : null }])) };
}
export async function loadSettings(db: D1Database, ws: string): Promise<Settings> {
  const r = await db.prepare("SELECT body FROM settings WHERE ws = ?").bind(ws).first<{ body: string }>();
  const s = r ? JSON.parse(r.body) as Settings : defaults();
  s.evaluators = { ...defaults().evaluators, ...s.evaluators };
  return s;
}

// ---- small query helpers
const IN = (n: number) => Array(n).fill("?").join(",");
async function chunked<T>(xs: string[], f: (chunk: string[]) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < xs.length; i += 80) out.push(...(await f(xs.slice(i, i + 80))));
  return out;
}
const bodies = (r: D1Result<{ body: string }>) => r.results.map((x) => JSON.parse(x.body));

export async function lookup(db: D1Database, ws: string, ids: string[]) {
  const out = new Map<string, Known>();
  for (const k of await chunked(ids, async (c) => (await db.prepare(`SELECT id, kind, observed_at, content_hash, decided_at, rule_id,
      rule_kind FROM log WHERE ws = ? AND id IN (${IN(c.length)})`).bind(ws, ...c).all<Known>()).results)) out.set(k.id, k);
  return out;
}

export type AppendOpts = {
  idem?: { scope: string; key: string; reqHash: string; result: (r: AppendResult) => string };
  server?: boolean;                // rows we build: a rule violation is our bug, not a 422
  usage?: Map<string, number>;     // evaluator -> results added (LLM-judge daily cap)
  usageDay?: string;
  also?: (db: D1Database) => D1PreparedStatement[]; // more statements for the same transaction (an approval's backfill)
};
export type AppendResult = { added: number; duplicates: number; rows: Row[]; replay?: string };

/** build(last) returns the rows to append; server rows use `last` (the newest stored observed_at) as their stamp floor,
 *  so the time-order rule can never reject them. */
export async function append(ctx: Ctx, build: (last: string | null) => Promise<J[]>, opts: AppendOpts = {}): Promise<AppendResult> {
  const { db, ws } = ctx;
  for (let attempt = 0; attempt < 6; attempt++) {
    const head = (await db.prepare("SELECT coalesce(max(seq), 0) AS seq FROM log WHERE ws = ?").bind(ws).first<{ seq: number }>())!.seq;
    const last = (await db.prepare("SELECT max(observed_at) AS last FROM log WHERE ws = ?").bind(ws).first<{ last: string | null }>())!.last;
    if (opts.idem) {
      const prior = await db.prepare("SELECT req_hash, result FROM idem WHERE ws = ? AND scope = ? AND key = ?")
        .bind(ws, opts.idem.scope, opts.idem.key).first<{ req_hash: string; result: string }>();
      if (prior) {
        if (prior.req_hash !== opts.idem.reqHash) throw new Problem(409, "Idempotency key reused", "this Idempotency-Key was used with a different request");
        return { added: 0, duplicates: 0, rows: [], replay: prior.result };
      }
    }
    const trees = await build(last);
    const { ok, errors } = await check(trees, (ids) => lookup(db, ws, ids), last);
    if (errors.length) {
      if (opts.server) throw new Error(`server rows rejected: ${errors.slice(0, 3).join("; ")}`);
      throw new Problem(422, "Rows rejected", `${errors.length} rule violation(s); nothing was appended`,
        { errors: errors.slice(0, 50), error_count: errors.length });
    }
    const added = ok.filter((c) => c.status === "added");
    const result: AppendResult = { added: added.length, duplicates: ok.length - added.length, rows: added.map((c) => c.row) };
    if (!added.length && !opts.idem) return result;
    const s: D1PreparedStatement[] = [db.prepare("INSERT INTO guard (ws) SELECT ? WHERE (SELECT coalesce(max(seq), 0) FROM log WHERE ws = ?) != ?").bind(ws, ws, head)];
    for (const { row, tree } of added) {
      const dec = row.kind === "decision";
      const ref = dec ? row.target_event ?? row.stall_event ?? null : row.kind === "correction" ? row.target_id : row.decision_id ?? null;
      s.push(db.prepare(`INSERT INTO log (ws, id, kind, observed_at, occurred_at, person_key, account_key, content_hash, decided_at,
        rule_id, rule_kind, layer, ref, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(ws, row.id, row.kind,
        row.observed_at, row.kind === "event" ? row.occurred_at : null, row.kind === "event" ? row.person_key : null,
        row.kind === "event" ? row.account_key : null, row.content_hash, dec ? row.decided_at : null,
        dec ? row.resolution.rule_id : null, dec ? row.resolution.rule.kind : null, dec ? row.layer : null, ref, canonical(tree)));
    }
    s.push(...(await delta(ctx, added.map((c) => c.row))));
    const people = [...new Set(added.filter((c) => c.row.kind === "event" && c.row.person_key).map((c) => c.row.person_key as string))];
    const grading = people.length && (await loadSettings(db, ws)).grading === "on";
    if (grading) for (const p of people) s.push(db.prepare(`INSERT INTO grade_pending (ws, person, seq) VALUES (?, ?, (SELECT max(seq) FROM log WHERE ws = ?))
      ON CONFLICT (ws, person) DO UPDATE SET seq = excluded.seq`).bind(ws, p, ws));
    for (const [ev, n] of opts.usage ?? []) if (n) s.push(db.prepare(`INSERT INTO usage (ws, evaluator, day, n) VALUES (?, ?, ?, ?)
      ON CONFLICT (ws, evaluator, day) DO UPDATE SET n = n + excluded.n`).bind(ws, ev, opts.usageDay!, n));
    s.push(...(opts.also?.(db) ?? []));
    if (opts.idem) s.push(db.prepare("INSERT INTO idem (ws, scope, key, req_hash, result) VALUES (?, ?, ?, ?, ?)")
      .bind(ws, opts.idem.scope, opts.idem.key, opts.idem.reqHash, opts.idem.result(result)));
    try {
      await db.batch(s);
    } catch (e) {
      if (/stale_append|UNIQUE constraint failed|appended_in_time_order/.test(String((e as Error).message))) continue;
      throw e;
    }
    if (grading && ctx.env.GRADE_QUEUE) await ctx.env.GRADE_QUEUE.send({ ws });
    return result;
  }
  throw new Problem(409, "Conflict", "the log kept changing during this append; send it again");
}

// ---- the incremental read model: only what this append's rows change
async function delta(ctx: Ctx, added: Row[]): Promise<D1PreparedStatement[]> {
  const { db, ws } = ctx;
  const s: D1PreparedStatement[] = [];
  const of = (k: string) => added.filter((r) => r.kind === k);
  const evs = of("event"), decs = of("decision"), outs = of("outcome"), cors = of("correction");
  const batchEv = new Map(evs.map((e, i) => [e.id, i]));
  const corrected = new Set<string>(cors.map((c) => c.target_id));
  if (cors.length || evs.length || outs.length) {
    for (const r of (await db.prepare("SELECT ref FROM log WHERE ws = ? AND kind = 'correction'").bind(ws).all<{ ref: string }>()).results) corrected.add(r.ref);
  }
  const live = (r: Row) => !corrected.has(r.id) && !corrected.has(r.decision_id);
  const persons = new Set<string>(), accounts = new Set<string>();
  let loose = false;
  const relabel = new Set<string>(outs.filter((o) => o.result?.kind === "review").map((o) => o.decision_id));
  for (const e of evs) { if (e.person_key) persons.add(e.person_key); else if (traced(e)) loose = true; if (e.account_key) accounts.add(e.account_key); }
  const targets = cors.length ? await chunked(cors.map((c) => c.target_id), async (c) =>
    bodies(await db.prepare(`SELECT body FROM log WHERE ws = ? AND id IN (${IN(c.length)})`).bind(ws, ...c).all<{ body: string }>())) : [];
  targets.push(...added.filter((r) => corrected.has(r.id)));
  for (const t of targets) {
    if (t.kind === "event") {
      if (t.person_key) persons.add(t.person_key); else if (traced(t)) loose = true;
      if (t.account_key) accounts.add(t.account_key);
      if (!traced(t)) s.push(db.prepare("DELETE FROM rm_items WHERE ws = ? AND collection = 'playground' AND id = ?").bind(ws, t.id));
    } else if (t.kind === "decision") {
      s.push(db.prepare("DELETE FROM rm_feedback WHERE ws = ? AND id = ?").bind(ws, t.id), db.prepare("DELETE FROM rm_alerts WHERE ws = ? AND id = ?").bind(ws, t.id));
    } else if (t.kind === "outcome") relabel.add(t.decision_id);
  }
  // a new meeting or reply on an account changes the outcome of every lead on it
  for (const p of await chunked([...accounts], async (c) => (await db.prepare(`SELECT DISTINCT person FROM rm_traces WHERE ws = ?
      AND person IS NOT NULL AND account IN (${IN(c.length)})`).bind(ws, ...c).all<{ person: string }>()).results.map((r) => r.person))) persons.add(p);

  // event loading: stored (in seq order) then this batch's, corrections applied
  const order = new Map<string, number>();
  const loadEvents = async (where: string, keys: string[]) => {
    const rows = await chunked(keys, async (c) => (await db.prepare(`SELECT seq, body FROM log WHERE ws = ? AND kind = 'event' AND ${where} IN (${IN(c.length)})`)
      .bind(ws, ...c).all<{ seq: number; body: string }>()).results);
    const out = rows.map((r) => { const e = JSON.parse(r.body); order.set(e.id, r.seq); return e; });
    return out;
  };
  const withBatch = (stored: Row[], pred: (e: Row) => boolean) => {
    const seen = new Set(stored.map((e) => e.id));
    for (const e of evs) if (pred(e) && !seen.has(e.id)) { order.set(e.id, 1e15 + batchEv.get(e.id)!); stored.push(e); }
    return stored.filter(live);
  };
  const ord = (id: string) => order.get(id) ?? 0;

  if (persons.size) {
    const P = [...persons];
    const pe = withBatch(await loadEvents("person_key", P), (e) => persons.has(e.person_key));
    const people = byPerson(pe);
    const accts = [...new Set(people.map(([, e]) => e[0].account_key).filter(Boolean))] as string[];
    const ae = withBatch(await loadEvents("account_key", accts), (e) => accts.includes(e.account_key));
    const onAccount = new Map<string, Row[]>();
    for (const e of ae) (onAccount.get(e.account_key) ?? onAccount.set(e.account_key, []).get(e.account_key)!).push(e);
    const old = await chunked(P, async (c) => (await db.prepare(`SELECT id, project FROM rm_traces WHERE ws = ? AND person IN (${IN(c.length)})`)
      .bind(ws, ...c).all<{ id: string; project: string }>()).results);
    const built: Built[] = [];
    for (const [person, pevs] of people) built.push(await traceFor(ctx.key, projectOf(pevs), person, pevs, ord, onAccount.get(pevs[0].account_key) ?? []));
    s.push(...(await writeTraces(ctx, built, old.map((o) => o.id))));
    for (const c of chunk(P)) for (const t of ["rm_feedback", "rm_alerts"]) {
      s.push(db.prepare(`UPDATE ${t} SET trace_id = (SELECT trace_id FROM rm_spans s WHERE s.ws = ${t}.ws AND s.id = ${t}.span_id)
        WHERE ws = ? AND person IN (${IN(c.length)})`).bind(ws, ...c));
    }
  }
  if (loose) {
    const stored = (await db.prepare("SELECT seq, body FROM log WHERE ws = ? AND kind = 'event' AND person_key IS NULL").bind(ws)
      .all<{ seq: number; body: string }>()).results.map((r) => { const e = JSON.parse(r.body); order.set(e.id, r.seq); return e; });
    const le = withBatch(stored, (e) => !e.person_key).filter(traced);
    const old = (await db.prepare("SELECT id FROM rm_traces WHERE ws = ? AND person IS NULL AND kind = 'lead'").bind(ws).all<{ id: string }>()).results.map((r) => r.id);
    const built: Built[] = [];
    for (const [project, , g] of groupsOf(le)) built.push(await traceFor(ctx.key, project, null, g, ord, []));
    s.push(...(await writeTraces(ctx, built, old)));
    void looseProject;
  }
  // deal and account traces (readmodel.ts dealTrace / accountTrace): rebuilt when one of their people or their deal changes
  const dealsIn = new Set(evs.map(dealKey).filter((k): k is string => k !== null).map(String));
  // a contact that lands after its deal: that deal's trace was built with no members, so rebuild it now
  const cids = evs.filter((e) => e.source.system === "hubspot" && e.event_name === "crm" && e.fields.action === "contact_created").map((e) => String(e.raw.row.id));
  for (const c of chunk(cids)) for (const r of (await db.prepare(`SELECT DISTINCT json_extract(l.body, '$.raw.row.id') AS id FROM log l,
    json_each(l.body, '$.raw.row.associations.contacts.results') j WHERE l.ws = ? AND l.kind = 'event' AND json_extract(l.body, '$.source.system') = 'hubspot'
    AND json_extract(l.body, '$.fields.action') = 'deal_created' AND CAST(json_extract(j.value, '$.id') AS TEXT) IN (${IN(c.length)})`)
    .bind(ws, ...c).all<{ id: string | number }>()).results) dealsIn.add(String(r.id));
  // people whose activity a deal trace shows changed: a new non-deal row, or a corrected row (a deal row of theirs
  // rebuilds only its own deal, through dealsIn)
  const active = new Set<string>([...evs, ...targets].filter((e) => e.kind === "event" && e.person_key && (dealKey(e) === null || corrected.has(e.id)))
    .map((e) => e.person_key as string));
  if (persons.size || dealsIn.size) s.push(...(await rollups(ctx, [...persons], dealsIn, evs, live, order, batchEv, active)));
  // playground runs: listed, with the lead they ran on (the HubSpot contact the run links to)
  for (const e of evs.filter((e) => e.source.system === "playground")) {
    const cid = e.raw.row.links?.hubspot_contact_id;
    const inBatch = evs.find((x) => x.event_name === "crm" && x.fields.action === "contact_created" && x.raw.row.id === cid);
    const person = inBatch?.person_key ?? (cid == null ? null : (await db.prepare(`SELECT person_key FROM log WHERE ws = ? AND kind = 'event'
      AND json_extract(body, '$.raw.row.id') = ? AND json_extract(body, '$.event_name') = 'crm'
      AND json_extract(body, '$.fields.action') = 'contact_created' ORDER BY seq LIMIT 1`).bind(ws, cid).first<{ person_key: string }>())?.person_key ?? null);
    s.push(db.prepare(`INSERT INTO rm_items (ws, collection, id, ord, tag, body) VALUES (?, 'playground', ?, (SELECT seq FROM log WHERE ws = ? AND id = ?), ?, ?)`)
      .bind(ws, e.id, ws, e.id, person, JSON.stringify(playgroundOf(e))));
  }
  // evaluator results and alerts; trace_id resolves through the span (rm_spans rows above are already in this batch)
  for (const d of decs) {
    const person = d.subject?.people?.[0] ?? null;
    if (d.layer === "eval") {
      const f = feedbackOf(d);
      s.push(db.prepare(`INSERT INTO rm_feedback (ws, id, seq, evaluator, version, project, person, trace_id, span_id, at, passed, label, in_queue, body)
        VALUES (?, ?, (SELECT seq FROM log WHERE ws = ? AND id = ?), ?, ?, ?, ?, (SELECT trace_id FROM rm_spans WHERE ws = ? AND id = ?), ?, ?, ?, NULL, ?, ?)`)
        .bind(ws, d.id, ws, d.id, f.evaluator, f.version, f.project, person, ws, f.span_id, f.span_id, f.at, +f.passed, +f.in_queue, JSON.stringify(f)));
    } else if (isAlert(d)) {
      const a = alertOf(d);
      s.push(db.prepare(`INSERT INTO rm_alerts (ws, id, seq, monitor, project, person, trace_id, span_id, fired_at, body)
        VALUES (?, ?, (SELECT seq FROM log WHERE ws = ? AND id = ?), ?, ?, ?, (SELECT trace_id FROM rm_spans WHERE ws = ? AND id = ?), ?, ?, ?)`)
        .bind(ws, d.id, ws, d.id, a.monitor, a.project, person, ws, a.span_id, a.span_id, a.fired_at, JSON.stringify(a)));
    }
  }
  // labels: the latest review outcome on the result that is not corrected
  for (const id of relabel) {
    const stored = bodies(await db.prepare("SELECT body FROM log WHERE ws = ? AND kind = 'outcome' AND ref = ? ORDER BY seq").bind(ws, id).all<{ body: string }>());
    const all = [...stored, ...outs.filter((o) => o.decision_id === id && !stored.some((x) => x.id === o.id))].filter((o) => live(o) && o.result.kind === "review");
    s.push(db.prepare("UPDATE rm_feedback SET label = ? WHERE ws = ? AND id = ?").bind(all.length ? JSON.stringify(labelOf(all.at(-1))) : null, ws, id));
  }
  return s;
}

/** Rebuild the deal and account traces that contain a changed person, or whose deal changed. */
async function rollups(ctx: Ctx, P: string[], deals: Set<string>, batch: Row[], live: (r: Row) => boolean, order: Map<string, number>,
  batchEv: Map<string, number>, active: Set<string>) {
  const { db, ws, key } = ctx, s: D1PreparedStatement[] = [];
  const ord = (id: string) => order.get(id) ?? 0;
  const keep = (stored: { seq: number; body: string }[], pred: (e: Row) => boolean) => {
    const out = new Map<string, Row>();
    for (const r of stored) { const e = JSON.parse(r.body); order.set(e.id, r.seq); out.set(e.id, e); }
    for (const e of batch) if (pred(e) && !out.has(e.id)) { order.set(e.id, 1e15 + batchEv.get(e.id)!); out.set(e.id, e); }
    return [...out.values()].filter(live);
  };
  const people = new Map<string, Row[]>();
  const loadPeople = async (ps: string[]) => {
    const need = ps.filter((p) => !people.has(p));
    const got = keep(await chunked(need, async (c) => (await db.prepare(`SELECT seq, body FROM log WHERE ws = ? AND kind = 'event'
      AND person_key IN (${IN(c.length)})`).bind(ws, ...c).all<{ seq: number; body: string }>()).results), (e) => need.includes(e.person_key));
    for (const p of need) people.set(p, []);
    for (const [p, evs] of byPerson(got)) people.set(p, evs);
  };
  const SR = "json_extract(body, '$.source.source_ref')";
  const byRef = async (refs: string[]) => keep(await chunked(refs, async (c) => (await db.prepare(`SELECT seq, body FROM log WHERE ws = ?
    AND kind = 'event' AND ${SR} IN (${IN(c.length)})`).bind(ws, ...c).all<{ seq: number; body: string }>()).results),
    (e) => refs.includes(e.source.source_ref));

  // stored rollups holding a changed person
  const hit = P.length ? await chunked(P, async (c) => (await db.prepare(`SELECT DISTINCT t.id, t.kind, t.account, m.value AS person,
    json_extract(t.body, '$.deal.id') AS deal FROM rm_traces t, json_each(t.members) m WHERE t.ws = ? AND t.kind <> 'lead'
    AND m.value IN (${IN(c.length)})`).bind(ws, ...c).all<{ id: string; kind: string; account: string; person: string; deal: string }>()).results) : [];
  // a deal trace shows its people's activity, never their other deals: a sibling deal's row leaves it as it is
  for (const h of hit) if (h.kind === "deal" && active.has(h.person)) deals.add(String(h.deal));
  await loadPeople(P);
  const keyOf = new Map(P.map((p) => [p, people.get(p)!.length ? accountKey(people.get(p)!) : null]));
  const keys = new Set([...hit.filter((h) => h.kind === "account").map((h) => h.account), ...[...keyOf.values()].filter(Boolean)] as string[]);
  const tids: string[] = [], built: Built[] = [];
  for (const k of keys) {
    const tid = await rollupId(key, "account", k);
    tids.push(tid);
    const row = await db.prepare("SELECT members FROM rm_traces WHERE ws = ? AND id = ?").bind(ws, tid).first<{ members: string }>();
    const members = new Set<string>(row ? JSON.parse(row.members) : []);
    for (const p of P) if (keyOf.get(p) === k) members.add(p); else members.delete(p);
    await loadPeople([...members]);
    const ps = [...members].sort().map((p) => [p, people.get(p)!] as [string, Row[]]).filter(([, e]) => e.length);
    if (ps.length) built.push(await accountTrace(key, k, ps, ord));
  }
  for (const d of deals) {
    tids.push(await rollupId(key, "deal", d));
    const sep = d.indexOf(":"); // a HubSpot deal id is numeric; any other CRM's deal key is <system>:<deal id>
    let own: Row[];
    if (sep < 0) {
      const created = await byRef([`hubspot:deal:${d}`]);
      const lo = `hubspot:deal:${d}:`;
      own = created.length ? [...created, ...keep((await db.prepare(`SELECT seq, body FROM log WHERE ws = ? AND kind = 'event'
        AND ${SR} > ? AND ${SR} < ?`).bind(ws, lo, `hubspot:deal:${d};`).all<{ seq: number; body: string }>()).results,
        (e) => e.source.source_ref.startsWith(lo))] : [];
    } else {
      const id = d.slice(sep + 1);
      own = keep((await db.prepare(`SELECT seq, body FROM log WHERE ws = ? AND kind = 'event' AND (json_extract(body, '$.fields.deal') = ?
        OR ${SR} = ?)`).bind(ws, id, id).all<{ seq: number; body: string }>()).results, (e) => dealKey(e) === d).filter((e) => dealKey(e) === d);
    }
    if (!own.some((e) => e.fields.action === "deal_created")) continue; // its changes wait for the created row
    const c = own.find((e) => e.fields.action === "deal_created")!;
    const ids: string[] = sep < 0 ? (c.raw.row.associations?.contacts?.results ?? []).map((x: Row) => String(x.id)) : [];
    const contacts = new Map((await byRef(ids.map((i) => `hubspot:contact:${i}`))).map((e) => [String(e.raw.row.id), e]));
    await loadPeople(sep < 0 ? [...contacts.values()].map((e) => e.person_key).filter(Boolean) : [...new Set(own.map((e) => e.person_key).filter(Boolean))]);
    built.push(await dealTrace(key, d, own, people, contacts, ord));
  }
  return [...s, ...(await writeTraces(ctx, built, tids))];
}

const chunk = (xs: string[], n = 80) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

type Built = Awaited<ReturnType<typeof traceFor>>;

/** cyrb53: a 53-bit string hash, enough to tell a span that changed from one that did not. */
function hash53(str: string) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) { const ch = str.charCodeAt(i); h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** Store rebuilt traces. A trace is rebuilt from all of its events, but only the spans that changed are written (a
 *  span keeps its row while its position and body hash, h, are the same), so an append writes about as many span rows
 *  as it adds, not the whole trace again (briefs/real-data-tryout.md Scale 6). old: trace ids that held the rebuilt
 *  people or rollups before; the ones not rebuilt are gone. Order in the batch: every delete, then every write. */
async function writeTraces(ctx: Ctx, built: Built[], old: string[]) {
  const { db, ws } = ctx, del: D1PreparedStatement[] = [], put: D1PreparedStatement[] = [];
  const ids = new Set(built.map((t) => t.trace.id)), gone = [...new Set(old)].filter((id) => !ids.has(id));
  for (const c of chunk(gone)) del.push(db.prepare(`DELETE FROM rm_spans WHERE ws = ? AND trace_id IN (${IN(c.length)})`).bind(ws, ...c),
    db.prepare(`DELETE FROM rm_traces WHERE ws = ? AND id IN (${IN(c.length)})`).bind(ws, ...c));
  const stored = new Map<string, { trace_id: string; h: string | null }>();
  for (const c of chunk([...ids])) for (const r of (await db.prepare(`SELECT id, trace_id, h FROM rm_spans WHERE ws = ? AND trace_id IN (${IN(c.length)})`)
    .bind(ws, ...c).all<{ id: string; trace_id: string; h: string | null }>()).results) stored.set(r.id, r);
  const keep = new Set<string>();
  for (const t of built) {
    const x = t.trace;
    put.push(db.prepare(`INSERT OR REPLACE INTO rm_traces (ws, id, person, project, account, rating, start, end_at, name, cost_usd, tokens, span_count,
      error_count, llm_calls, current_stage, outcome_base, stall_at, search, channel, kind, members, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(ws, x.id, x.person, x.project, x.account, x.rating, x.start, x.end, x.name, x.cost_usd, x.tokens, x.span_count, x.error_count,
        x.llm_calls, x.current_stage, t.base, t.stallAt, [x.name, x.person, x.company, x.account].filter(Boolean).join(" ").toLowerCase(),
        x.channel?.source ?? null, x.kind, x.members ? JSON.stringify(x.members) : null, JSON.stringify(x)));
    t.spans.forEach((sp, n) => {
      const body = JSON.stringify(sp), eventId = sp.event_id ?? (sp.parent_id === null ? null : sp.id), h = hash53(`${n}|${eventId}|${body}`);
      keep.add(sp.id);
      if (stored.get(sp.id)?.h !== h) put.push(db.prepare("INSERT OR REPLACE INTO rm_spans (ws, id, trace_id, ord, event_id, body, h) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .bind(ws, sp.id, sp.trace_id, n, eventId, body, h));
    });
  }
  for (const id of stored.keys()) if (!keep.has(id)) del.push(db.prepare("DELETE FROM rm_spans WHERE ws = ? AND id = ?").bind(ws, id));
  return [...del, ...put];
}

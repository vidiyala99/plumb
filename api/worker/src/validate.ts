// Ingest boundary: backend/shape_b/schema.json per row (a port of common/jsonschema_lite.py), then the cross-row
// rules of shape_b/validate.py checked against what the store already holds plus the rows earlier in the batch.
import SCHEMA from "../../../backend/shape_b/schema.json";
import { contentHash, eventId, J, Num, Obj, plain, ruleId } from "./canon";

const KNOWN = new Set(["$schema", "$id", "$defs", "$ref", "$comment", "title", "description", "type", "required",
  "properties", "additionalProperties", "enum", "const", "pattern", "minimum", "maximum", "minLength", "items",
  "minItems", "oneOf", "anyOf", "allOf", "if", "then", "format"]);
const FORMATS: Record<string, RegExp> = { "date-time": /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, date: /^\d{4}-\d{2}-\d{2}$/ };
const RX = new Map<string, RegExp>();
const rx = (p: string) => RX.get(p) ?? RX.set(p, new RegExp(p)).get(p)!;

function isObj(v: J): v is Obj { return !!v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Num); }
function isNum(v: J): boolean { return v instanceof Num || typeof v === "number"; }
function isType(v: J, t: string): boolean {
  switch (t) {
    case "integer": return v instanceof Num ? v.isInt : typeof v === "number" && Number.isInteger(v);
    case "number": return isNum(v);
    case "string": return typeof v === "string";
    case "boolean": return typeof v === "boolean";
    case "null": return v === null;
    case "array": return Array.isArray(v);
    case "object": return isObj(v);
  }
  throw new Error(`unknown type ${t}`);
}
const same = (a: J, b: J) => JSON.stringify(plain(a)) === JSON.stringify(plain(b));

export function schemaErrors(v: J, schema: any = { $ref: "#/$defs/row" }, root: any = SCHEMA, path = "$"): string[] {
  for (const k of Object.keys(schema)) if (!KNOWN.has(k)) throw new Error(`schema keyword not supported: ${k} at ${path}`);
  if (schema.$ref) {
    let node = root;
    for (const part of String(schema.$ref).replace(/^#\//, "").split("/")) node = node[part];
    return schemaErrors(v, node, root, path);
  }
  const errs: string[] = [];
  if (schema.type) {
    const types: string[] = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => isType(v, t))) return [`${path}: expected ${types.join("/")}`];
  }
  if ("const" in schema && !same(v, schema.const)) errs.push(`${path}: must be ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.some((e: J) => same(v, e))) errs.push(`${path}: ${JSON.stringify(plain(v))} not in enum`);
  if (typeof v === "string") {
    if (schema.pattern && !rx(schema.pattern).test(v)) errs.push(`${path}: does not match ${schema.pattern}`);
    if (schema.minLength !== undefined && [...v].length < schema.minLength) errs.push(`${path}: shorter than ${schema.minLength}`);
    if (schema.format && !FORMATS[schema.format].test(v)) errs.push(`${path}: not a ${schema.format}`);
  }
  if (isNum(v)) {
    const n = v instanceof Num ? v.value : (v as number);
    if (schema.minimum !== undefined && n < schema.minimum) errs.push(`${path}: below ${schema.minimum}`);
    if (schema.maximum !== undefined && n > schema.maximum) errs.push(`${path}: above ${schema.maximum}`);
  }
  if (isObj(v)) {
    for (const k of schema.required ?? []) if (!(k in v)) errs.push(`${path}: missing ${k}`);
    const props = schema.properties ?? {};
    for (const k of Object.keys(v)) {
      if (Object.prototype.hasOwnProperty.call(props, k)) errs.push(...schemaErrors(v[k], props[k], root, `${path}.${k}`));
      else if (schema.additionalProperties === false) errs.push(`${path}: unexpected field ${k}`);
      else if (isObj(schema.additionalProperties)) errs.push(...schemaErrors(v[k], schema.additionalProperties, root, `${path}.${k}`));
    }
  }
  if (Array.isArray(v)) {
    if (schema.minItems !== undefined && v.length < schema.minItems) errs.push(`${path}: fewer than ${schema.minItems} items`);
    if (schema.items) v.forEach((x, i) => errs.push(...schemaErrors(x, schema.items, root, `${path}[${i}]`)));
  }
  for (const sub of schema.allOf ?? []) errs.push(...schemaErrors(v, sub, root, path));
  if (schema.if && schemaErrors(v, schema.if, root, path).length === 0) errs.push(...schemaErrors(v, schema.then ?? {}, root, path));
  if (schema.anyOf) {
    const res = schema.anyOf.map((s: any) => schemaErrors(v, s, root, path));
    if (res.every((r: string[]) => r.length)) errs.push(`${path}: matches none of anyOf (${shortest(res)[0]})`);
  }
  if (schema.oneOf) {
    const res: string[][] = schema.oneOf.map((s: any) => schemaErrors(v, s, root, path));
    const ok = res.filter((r) => !r.length).length;
    if (ok !== 1) errs.push(...(ok ? [`${path}: matches ${ok} of oneOf`] : shortest(res)));
  }
  return errs;
}
const shortest = (res: string[][]) => res.reduce((a, b) => (b.length < a.length ? b : a));

/** What the cross-row rules need to know about a stored row. */
export type Known = { id: string; kind: string; observed_at: string; content_hash: string;
  decided_at: string | null; rule_id: string | null; rule_kind: string | null };

export function known(r: any): Known {
  const dec = r.kind === "decision";
  return { id: r.id, kind: r.kind, observed_at: r.observed_at, content_hash: r.content_hash,
    decided_at: dec ? r.decided_at : null, rule_id: dec ? r.resolution.rule_id : null,
    rule_kind: dec ? r.resolution.rule.kind : null };
}

export function eventRefs(r: any): string[] {
  const out: string[] = [...(r.evidence ?? [])];
  for (const m of r.members ?? []) out.push(m.cause_event);
  for (const k of ["stall_event", "target_event"]) if (r[k]) out.push(r[k]);
  if (r.cooling?.anchor_event) out.push(r.cooling.anchor_event);
  out.push(...(r.result?.evidence ?? []));
  return out;
}

export function allRefs(r: any): string[] {
  const out = eventRefs(r);
  for (const k of ["decision_id", "target_id", "replacement_id"]) if (r[k]) out.push(r[k]);
  for (const f of r.flips ?? []) if (f.past_decision) out.push(f.past_decision);
  return out;
}

export type Checked = { row: any; tree: Obj; status: "added" | "duplicate" };

/**
 * Check a batch in order. lookup(ids) returns the stored rows among ids; last = the newest stored observed_at.
 * Returns per-row status, or the errors (rule-prefixed like validate.py) that reject the whole batch.
 */
export async function check(trees: J[], lookup: (ids: string[]) => Promise<Map<string, Known>>,
  last: string | null): Promise<{ ok: Checked[]; errors: string[] }> {
  const errors: string[] = [], ok: Checked[] = [];
  const rows = trees.map((t) => (isObj(t) ? plain(t) : null));
  const ids = new Set<string>();
  rows.forEach((r) => { if (r) { if (typeof r.id === "string") ids.add(r.id); allRefs(safe(r)).forEach((x) => ids.add(x)); } });
  const stored = await lookup([...ids]);
  const batch = new Map<string, Known>();
  const get = (id: string) => batch.get(id) ?? stored.get(id);
  for (let n = 0; n < trees.length; n++) {
    const tree = trees[n], r = rows[n], at = `rows[${n}]`;
    if (!r) { errors.push(`schema: ${at}: expected object`); continue; }
    const errs = schemaErrors(tree).map((e) => `schema: ${at} ${r.id}: ${e}`);
    if (errs.length) { errors.push(...errs); continue; }
    if (r.content_hash !== (await contentHash(tree as Obj))) { errors.push(`hash_matches: ${r.id}: content_hash does not match the row`); continue; }
    const prior = get(r.id);
    if (prior) {
      if (prior.content_hash === r.content_hash) { ok.push({ row: r, tree: tree as Obj, status: "duplicate" }); continue; }
      errors.push(`no_edit: ${r.id}: a different row is already stored under this id`); continue;
    }
    if (r.kind === "event" && r.id !== (await eventId(r))) { errors.push(`id_from_natural_key: ${r.id}: event id must be ${await eventId(r)}`); continue; }
    if (last && r.observed_at < last) errors.push(`appended_in_time_order: ${r.id}: observed_at ${r.observed_at} is before the newest stored row (${last})`);
    for (const ref of allRefs(r)) if (!get(ref)) errors.push(`refs_point_backwards: ${r.id}: points at ${ref}, which is not above it`);
    for (const e of eventRefs(r)) { const k = get(e); if (k && k.kind !== "event") errors.push(`evidence_exists: ${r.id}: ${e} is not an event`); }
    if (r.kind === "action" || r.kind === "outcome") {
      const d = get(r.decision_id);
      if (d && d.kind !== "decision") errors.push(`parent_exists: ${r.id}: ${r.decision_id} is not a decision`);
      if (r.kind === "outcome" && d?.kind === "decision") {
        if (r.resolved_at < d.decided_at!) errors.push(`outcome_after_decision: ${r.id}: resolved ${r.resolved_at} before the decision`);
        if (r.rule_id !== d.rule_id) errors.push(`outcome_rule_matches: ${r.id}: resolved under ${r.rule_id}, decision registered ${d.rule_id}`);
        if (r.result.kind !== d.rule_kind) errors.push(`outcome_kind_matches_rule: ${r.id}: ${r.result.kind} result on a ${d.rule_kind} rule`);
      }
    }
    if (r.kind === "decision") {
      for (const e of r.evidence) { const k = get(e); if (k && k.observed_at > r.decided_at) errors.push(`evidence_known_at_decision: ${r.id}: cites ${e} observed after the decision`); }
      if (r.resolution.rule_id !== (await ruleId((tree as any).resolution.rule))) errors.push(`rule_id_matches_body: ${r.id}: rule_id is not the hash of its rule`);
    }
    batch.set(r.id, known(r));
    last = r.observed_at;
    ok.push({ row: r, tree: tree as Obj, status: "added" });
  }
  return { ok, errors };
}

function safe(r: any): any {
  try { allRefs(r); return r; } catch { return {}; }
}

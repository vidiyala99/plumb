// Her HubSpot portal, read-only (rules: api/HUBSPOT.md). OAuth install -> backfill (queue, one page per message) ->
// webhooks (signature v3, queued re-reads). Every record goes through mapRecords(), the port of
// backend/workspace/connectors/hubspot.py; the contract tests check both give the same rows for the same records.
import { eventId, finish, hubTs, iso, J, Obj, sha } from "./canon";
import { append, Ctx, Env, Problem } from "./store";

type Rec = any;
export type Kind = "email" | "meeting" | "call";
export type HubJob = { kind: "backfill" } | { kind: "objects"; objects: Partial<Record<ObjType, string[]>> };
type ObjType = "contacts" | "deals" | "emails" | "meetings" | "calls";

// ---- the mapping (pure; mirrors connectors/hubspot.py line for line)
const EMAIL_RX = /^[^@\s]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/; // shape B's person_key pattern
const DIRECTION: Record<string, string> = { EMAIL: "sent", INCOMING_EMAIL: "replied", FORWARDED_EMAIL: "forwarded" };
// the contact's original traffic source and drill-downs (the trace's channel: readmodel.ts channelOf)
const CONTACT_PROPS = ["email", "firstname", "lastname", "jobtitle", "company", "lead_campaign", "hs_analytics_source",
  "hs_analytics_source_data_1", "hs_analytics_source_data_2", "hs_latest_source"];

export const ts = hubTs;
export const person = (email: unknown): string | null => {
  const e = String(email ?? "").trim().toLowerCase();
  return EMAIL_RX.test(e) ? e : null;
};
const who = (p: Rec) => {
  const name = [p.firstname, p.lastname].filter(Boolean).join(" ") || p.email || "(no name)";
  const role = [p.jobtitle, p.company].filter(Boolean).join(" at ");
  return role ? `${name}, ${role}` : name;
};
const amount = (a: unknown) => {
  const n = Math.trunc(Number(a));
  return a === null || a === undefined || a === "" || !Number.isFinite(n) ? "" : ` ($${n.toLocaleString("en-US")})`;
};
/** connectors/hubspot.py team_of: the owner's primary team, else the first; null when on none. */
export const teamOf = (o: Rec): string | null => { const ts: Rec[] = o?.teams ?? []; return (ts.find((t) => t.primary) ?? ts[0])?.name ?? null; };
const firstContact = (r: Rec): string | null => r.associations?.contacts?.results?.[0]?.id ?? null;
const pick = (p: Rec, ks: string[]) => Object.fromEntries(ks.map((k) => [k, p[k] ?? null]));

async function event(name: string, fields: Obj, o: { source_ref: string; unit: string; raw_row: Obj; occurred: string | null;
  observed: string; person: string | null; caveats?: string[] }): Promise<Obj> {
  const row: Obj = { v: "b1", kind: "event", mapping_version: "m1", event_name: name,
    account_key: o.person ? o.person.split("@")[1] : null, person_key: o.person,
    source: { system: "hubspot", source_ref: o.source_ref, account_ref: null, origin: "history", snapshot_as_of: null },
    occurred_at: o.occurred, occurred_at_precision: o.occurred ? "exact" : "none", observed_at: o.observed,
    raw: { row: o.raw_row, row_hash: "sha256:" + (await sha(o.raw_row)), unit: o.unit }, caveats: o.caveats ?? [], fields };
  return finish(row, await eventId(row));
}

function change(obj: string, rec: Rec, prop: string, e: Rec, p: string | null, by: string | null, observed: string) {
  return event("crm", { action: "stage_changed", text: `${prop} -> ${e.value}`, stage: e.value, by, campaign: null },
    { source_ref: `hubspot:${obj}:${rec.id}:${prop}:${e.timestamp}:${e.value}`, unit: "state",
      raw_row: { object: obj, id: rec.id, property: prop, entry: e }, occurred: ts(e.timestamp), observed, person: p });
}
const history = (obj: string, rec: Rec, p: string | null, by: string | null, observed: string) =>
  Object.entries(rec.propertiesWithHistory ?? {}).flatMap(([prop, es]) => (es as Rec[]).map((e) => change(obj, rec, prop, e, p, by, observed)));

/** companies: company id -> record when the install may read companies; the first associated one's industry is the
 *  lead's vertical. shortcut: read with the contact, so a later industry edit reaches only contacts read after it. */
async function contactRows(c: Rec, owners: Map<string, Rec>, observed: string, companies: Map<string, Rec>) {
  const p = c.properties, who_ = person(p.email), owner = owners.get(p.hubspot_owner_id), by = owner?.email ?? null;
  const co = (c.associations?.companies?.results ?? []).map((x: Rec) => companies.get(x.id)).find(Boolean);
  const base = { object: "contact", id: c.id, createdAt: c.createdAt, properties: pick(p, CONTACT_PROPS),
    ...(c.associations?.companies ? { associations: { companies: c.associations.companies } } : {}),
    owner_team: teamOf(owner), ...(co ? { industry: co.properties?.industry ?? null } : {}) };
  return Promise.all([event("crm", { action: "contact_created", text: who(p), stage: null, by, campaign: p.lead_campaign ?? null },
    { source_ref: `hubspot:contact:${c.id}`, unit: "contact", raw_row: base, occurred: ts(c.createdAt), observed, person: who_ }),
  ...history("contact", c, who_, by, observed)]);
}

async function dealRows(d: Rec, owners: Map<string, Rec>, emailOf: Map<string, string | null>, observed: string) {
  const p = d.properties, who_ = emailOf.get(firstContact(d) as string) ?? null, owner = owners.get(p.hubspot_owner_id), by = owner?.email ?? null;
  const base = { object: "deal", id: d.id, createdAt: d.createdAt, associations: d.associations ?? {},
    properties: pick(p, ["dealname", "amount", "pipeline", "dealstage", "closedate", "closed_lost_reason"]), owner_team: teamOf(owner) };
  return Promise.all([event("crm", { action: "deal_created", text: `${p.dealname || "(no name)"}${amount(p.amount)}`, stage: null, by, campaign: null },
    { source_ref: `hubspot:deal:${d.id}`, unit: "state", raw_row: base, occurred: ts(d.createdAt), observed, person: who_ }),
  ...history("deal", d, who_, by, observed)]);
}

/** hs_email_html as plain text when HubSpot has no hs_email_text: tags out, a few entities decoded, spaces collapsed.
 *  shortcut: not an HTML parser (no numeric entities beyond &#39;); enough for a span's preview text. */
const ENTITY: Record<string, string> = { "&nbsp;": " ", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&amp;": "&" };
export const htmlText = (h: unknown) => String(h ?? "").replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ").replace(/<[^>]*>/g, " ")
  .replace(/&(nbsp|lt|gt|quot|#39|amp);/g, (m) => ENTITY[m]).replace(/\s+/g, " ").trim();
async function engagementRow(kind: Kind, r: Rec, owners: Map<string, Rec>, emailOf: Map<string, string | null>, observed: string) {
  const p = r.properties, by = owners.get(p.hubspot_owner_id)?.email ?? null;
  // a meeting's hs_timestamp is its start (often in the future): the booking happened when the record was created
  const o = { source_ref: `hubspot:${kind}:${r.id}`, occurred: ts(kind === "meeting" ? r.createdAt : p.hs_timestamp || r.createdAt), observed,
    raw_row: { object: kind, id: r.id, createdAt: r.createdAt, associations: r.associations ?? {}, properties: p },
    person: emailOf.get(firstContact(r) as string) ?? null };
  if (kind === "email") return event("email", { action: DIRECTION[p.hs_email_direction] ?? "received", subject: p.hs_email_subject ?? null,
    text: p.hs_email_text || htmlText(p.hs_email_html) || "(no text)", by }, { ...o, unit: "message" });
  if (kind === "meeting") return event("meeting", { action: String(p.hs_meeting_outcome ?? "").toUpperCase() === "CANCELED" ? "canceled" : "booked",
    text: (p.hs_meeting_title || "Meeting") + (p.hs_meeting_start_time ? `, starts ${p.hs_meeting_start_time}` : ""), by, campaign: null }, { ...o, unit: "meeting" });
  if (!p.hs_call_body) return null;
  return event("call", { text: p.hs_call_title || "Call", duration_s: Math.floor(Math.trunc(Number(p.hs_call_duration || 0)) / 1000), by,
    excerpts: [{ at_s: 0, speaker: "notes", text: p.hs_call_body }] }, { ...o, unit: "activity", caveats: ["call notes, not a transcript"] });
}

/** Raw HubSpot API records -> event rows, all stamped `observed`. emailOf: contact id -> person, for contacts not in this batch. */
export async function mapRecords(owners: Rec[], contacts: Rec[], deals: Rec[], engagements: [Kind, Rec][], observed: string,
  knownEmails: Map<string, string | null> = new Map(), companies: Rec[] = []): Promise<Obj[]> {
  const own = new Map<string, Rec>(owners.map((o) => [o.id, o]));
  const cos = new Map<string, Rec>(companies.map((x) => [x.id, x]));
  const emailOf = new Map(knownEmails);
  for (const c of contacts) emailOf.set(c.id, person(c.properties.email));
  const out: Obj[] = [];
  for (const c of contacts) out.push(...(await contactRows(c, own, observed, cos)));
  for (const d of deals) out.push(...(await dealRows(d, own, emailOf, observed)));
  for (const [k, r] of engagements) { const x = await engagementRow(k, r, own, emailOf, observed); if (x) out.push(x); }
  return out;
}

// ---- configuration and the API client
const OBJ: Record<ObjType, { props: string[]; history: string[]; kind?: Kind; scope: string }> = {
  contacts: { props: [...CONTACT_PROPS, "hubspot_owner_id", "lifecyclestage"], history: ["lifecyclestage", "hs_lead_status"], scope: "crm.objects.contacts.read" },
  deals: { props: ["dealname", "amount", "pipeline", "dealstage", "closedate", "closed_lost_reason", "hubspot_owner_id"], history: ["dealstage"], scope: "crm.objects.deals.read" },
  emails: { props: ["hs_timestamp", "hs_email_direction", "hs_email_subject", "hs_email_text", "hs_email_html", "hs_email_headers", "hubspot_owner_id"], history: [], kind: "email", scope: "sales-email-read" },
  meetings: { props: ["hs_timestamp", "hs_meeting_title", "hs_meeting_start_time", "hs_meeting_outcome", "hubspot_owner_id"], history: [], kind: "meeting", scope: "crm.objects.contacts.read" },
  calls: { props: ["hs_timestamp", "hs_call_title", "hs_call_body", "hs_call_duration", "hs_call_direction", "hubspot_owner_id"], history: [], kind: "call", scope: "crm.objects.contacts.read" },
};
const PHASES = Object.keys(OBJ) as ObjType[];
export const SCOPES = ["oauth", "crm.objects.contacts.read", "crm.objects.deals.read", "crm.objects.owners.read", "sales-email-read"];
const PAGE = 50; // the list limit drops by an unstated amount with propertiesWithHistory (HUBSPOT.md 3)

/** HUBSPOT_API_BASE: tests only (a local mock), and only over a DEV_INSECURE_HOSTS host; else HubSpot's own hosts. */
function hosts(env: Env) {
  const base = typeof env.HUBSPOT_API_BASE === "string" && env.HUBSPOT_API_BASE ? env.HUBSPOT_API_BASE.replace(/\/+$/, "") : null;
  if (base) {
    const u = new URL(base), dev = String(env.DEV_INSECURE_HOSTS ?? "").split(",").map((x) => x.trim());
    if (!dev.includes(u.hostname)) throw new Problem(500, "Misconfigured deployment", "HUBSPOT_API_BASE is a test setting; remove it");
  }
  return { api: base ?? "https://api.hubapi.com", oauth: base ?? "https://api.hubspot.com" };
}
function config(env: Env) {
  const id = env.HUBSPOT_CLIENT_ID, secret = env.HUBSPOT_CLIENT_SECRET, redirect = env.HUBSPOT_REDIRECT_URI;
  if (typeof id !== "string" || !id || typeof secret !== "string" || !secret || typeof redirect !== "string" || !redirect) {
    throw new Problem(501, "HubSpot not configured", "set HUBSPOT_CLIENT_ID, HUBSPOT_CLIENT_SECRET and HUBSPOT_REDIRECT_URI on the Worker (api/HUBSPOT.md 7)");
  }
  return { id, secret, redirect, ...hosts(env) };
}
/** The key a token-mode install's token is sealed under: the workspace's own trace key secret (no OAuth app needed). */
const wsSecret = (c: Ctx) => String(c.env["TRACE_KEY_" + c.ws.toUpperCase().replace(/-/g, "_")]);

const enc = new TextEncoder();
const b64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b)));
const b64url = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = (s: string) => atob(s.replace(/-/g, "+").replace(/_/g, "/"));
async function hmac(secret: string, text: string) {
  const k = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(text));
}
function sameText(a: string, b: string) { // constant time over equal lengths
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function tokenKey(secret: string) {
  const raw = await crypto.subtle.digest("SHA-256", enc.encode("hubspot-tokens|" + secret));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function seal(secret: string, v: { access: string; refresh: string }) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await tokenKey(secret), enc.encode(JSON.stringify(v))));
  return b64(new Uint8Array([...iv, ...ct]));
}
async function unseal(secret: string, s: string): Promise<{ access: string; refresh: string }> {
  const all = Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.slice(0, 12) }, await tokenKey(secret), all.slice(12));
  return JSON.parse(new TextDecoder().decode(pt));
}

type Install = { ws: string; portal_id: string; scopes: string; tokens: string; expires_at: string; status: string; backfill: string; mode: string };
type Backfill = { phase: ObjType | "done"; after: string | null; rows_added: number; pages: number; skipped: string[]; started_at: string;
  finished_at: string | null; errors: string[] };
const freshBackfill = (now: string): Backfill => ({ phase: "contacts", after: null, rows_added: 0, pages: 0, skipped: [], started_at: now, finished_at: null, errors: [] });

async function tokenCall(env: Env, form: Record<string, string>) {
  const cfg = config(env);
  const r = await fetch(`${cfg.oauth}/oauth/v3/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...form, client_id: cfg.id, client_secret: cfg.secret }) });
  const out = await r.json().catch(() => ({})) as Rec;
  if (!r.ok || typeof out.access_token !== "string") return { ok: false as const, status: r.status, error: String(out.error ?? out.status ?? r.status) };
  return { ok: true as const, out };
}
const addSeconds = (now: string, s: number) => iso(Date.parse(now) + s * 1000);

/** A HubSpot API client for one install. OAuth: refreshes the access token before it runs out (and once on a 401).
 *  Token mode (a private app's access token): never expires; a 401 means she revoked it. */
async function client(c: Ctx, inst: Install) {
  const token = inst.mode === "token", cfg = token ? { secret: wsSecret(c), ...hosts(c.env) } : config(c.env);
  let tok = await unseal(cfg.secret, inst.tokens), expires = inst.expires_at;
  const refresh = async () => {
    if (token) {
      await c.db.prepare("UPDATE hubspot_installs SET status = 'revoked' WHERE ws = ?").bind(c.ws).run();
      throw new Problem(409, "HubSpot access revoked", "HubSpot refused the private app token; connect a new one");
    }
    const r = await tokenCall(c.env, { grant_type: "refresh_token", refresh_token: tok.refresh });
    if (!r.ok) {
      if (r.status === 400 || r.status === 401) { // invalid_grant: she uninstalled or revoked; stop until she reinstalls
        await c.db.prepare("UPDATE hubspot_installs SET status = 'revoked' WHERE ws = ?").bind(c.ws).run();
        throw new Problem(409, "HubSpot access revoked", "the refresh token was refused; install the app again");
      }
      throw new Error(`hubspot token refresh failed: ${r.status}`);
    }
    tok = { access: r.out.access_token, refresh: r.out.refresh_token ?? tok.refresh };
    expires = addSeconds(c.now(), Number(r.out.expires_in ?? 1800));
    await c.db.prepare("UPDATE hubspot_installs SET tokens = ?, expires_at = ? WHERE ws = ?").bind(await seal(cfg.secret, tok), expires, c.ws).run();
  };
  const companies = (JSON.parse(inst.scopes) as string[]).includes("crm.objects.companies.read");
  return Object.assign(async function get(path: string, post?: Rec): Promise<{ status: number; body: Rec }> {
    if (!token && Date.parse(expires) - Date.parse(c.now()) < 300e3) await refresh();
    for (let tries = 0; ; tries++) {
      const r = await fetch(cfg.api + path, post ? { method: "POST", headers: { authorization: `Bearer ${tok.access}`, "content-type": "application/json" },
        body: JSON.stringify(post) } : { headers: { authorization: `Bearer ${tok.access}` } });
      if (r.status === 401 && tries === 0) { await refresh(); continue; }
      if (r.status === 429 || r.status >= 500) throw new Error(`hubspot ${r.status} on ${path.split("?")[0]}`); // the queue retries the step
      return { status: r.status, body: await r.json().catch(() => null) };
    }
  }, { companies });
}
type Get = Awaited<ReturnType<typeof client>>;

/** companies: the install may read companies, so a contact's company association comes along (a free-mail lead's
 *  account; readmodel.ts accountKey). Asked only then: an association to an unreadable object type is refused. */
const query = (o: ObjType, companies = false) => {
  const q = new URLSearchParams({ properties: OBJ[o].props.join(",") });
  if (OBJ[o].history.length) q.set("propertiesWithHistory", OBJ[o].history.join(","));
  if (o !== "contacts") q.set("associations", "contacts");
  else if (companies) q.set("associations", "companies");
  return q;
};
async function owners(get: Get) {
  const all: Rec[] = [];
  for (let after: string | null = null, n = 0; n < 50; n++) {
    const r: { status: number; body: Rec } = await get(`/crm/v3/owners?limit=100${after ? "&after=" + encodeURIComponent(after) : ""}`);
    if (r.status !== 200) return all; // no owners scope: `by` stays null
    all.push(...r.body.results);
    after = r.body.paging?.next?.after ?? null;
    if (!after) break;
  }
  return all;
}

/** Fetch the records, fill in contact emails (from the log, else from HubSpot), map, drop what is stored, append. */
async function ingestRecords(c: Ctx, get: Get, recs: Partial<Record<ObjType, Rec[]>>) {
  const contacts = [...(recs.contacts ?? [])];
  const linked = [...new Set([...(recs.deals ?? []), ...PHASES.filter((o) => OBJ[o].kind).flatMap((o) => recs[o] ?? [])]
    .map(firstContact).filter((x): x is string => !!x))].filter((id) => !contacts.some((x) => x.id === id));
  const known = new Map<string, string | null>();
  for (const id of linked) {
    const r = await c.db.prepare(`SELECT person_key FROM log WHERE ws = ? AND kind = 'event' AND json_extract(body, '$.source.source_ref') = ?`)
      .bind(c.ws, `hubspot:contact:${id}`).first<{ person_key: string | null }>();
    if (r) { known.set(id, r.person_key); continue; }
    const one = await get(`/crm/v3/objects/contacts/${encodeURIComponent(id)}?${query("contacts", get.companies)}`);
    if (one.status === 200) contacts.push(one.body);
  }
  const ownerList = await owners(get);
  // the contacts' companies (industry = vertical), when the install may read companies: one batch read (a POST that
  // only reads) per 100, so a page of contacts costs one subrequest, not one each
  const companies: Rec[] = [];
  const coIds = [...new Set(contacts.flatMap((x) => (x.associations?.companies?.results ?? []).slice(0, 1).map((r: Rec) => String(r.id))))];
  if (get.companies) for (let i = 0; i < coIds.length; i += 100) {
    const r = await get("/crm/v3/objects/companies/batch/read", { properties: ["name", "domain", "industry"], inputs: coIds.slice(i, i + 100).map((id) => ({ id })) });
    if (r.status === 200) companies.push(...(r.body.results ?? []));
  }
  const eng = PHASES.filter((o) => OBJ[o].kind).flatMap((o) => (recs[o] ?? []).map((r) => [OBJ[o].kind!, r] as [Kind, Rec]));
  let added = 0;
  try {
    const res = await append(c, async (last) => {
      const now = c.now(), stamp = last && last > now ? last : now; // never before the newest stored row
      const rows = await mapRecords(ownerList, contacts, recs.deals ?? [], eng, stamp, known, companies);
      const refs = [...new Set(rows.map((r) => (r.source as Obj).source_ref as string))];
      const stored = new Set<string>();
      for (let i = 0; i < refs.length; i += 80) {
        const part = refs.slice(i, i + 80);
        const got = await c.db.prepare(`SELECT json_extract(body, '$.source.source_ref') AS r FROM log WHERE ws = ? AND kind = 'event'
          AND json_extract(body, '$.source.source_ref') IN (${part.map(() => "?").join(",")})`).bind(c.ws, ...part).all<{ r: string }>();
        for (const x of got.results) stored.add(x.r);
      }
      return rows.filter((r) => { const ref = (r.source as Obj).source_ref as string; if (stored.has(ref)) return false; stored.add(ref); return true; }) as J[];
    });
    added = res.added;
  } catch (e) {
    if (e instanceof Problem && e.status === 422) return { added: 0, error: `${e.detail}: ${JSON.stringify((e.extra.errors as string[] ?? []).slice(0, 3))}` };
    throw e;
  }
  return { added, error: null };
}

// ---- backfill: one page per queue message; progress lives in D1, so a lost or repeated message is harmless
const load = (c: Ctx) => c.db.prepare("SELECT * FROM hubspot_installs WHERE ws = ?").bind(c.ws).first<Install>();
const saveBackfill = (c: Ctx, b: Backfill) => c.db.prepare("UPDATE hubspot_installs SET backfill = ? WHERE ws = ?").bind(JSON.stringify(b), c.ws).run();

export async function step(c: Ctx, job: HubJob): Promise<boolean> {
  const inst = await load(c);
  if (!inst || inst.status !== "active") return false;
  const get = await client(c, inst);
  if (job.kind === "objects") {
    const recs: Partial<Record<ObjType, Rec[]>> = {};
    for (const [o, ids] of Object.entries(job.objects) as [ObjType, string[]][]) {
      for (const id of ids) {
        const r = await get(`/crm/v3/objects/${o}/${encodeURIComponent(id)}?${query(o, get.companies)}`);
        if (r.status === 200) (recs[o] ??= []).push(r.body); // 404: deleted since the event; nothing to read
      }
    }
    await ingestRecords(c, get, recs);
    return false;
  }
  const b: Backfill = JSON.parse(inst.backfill);
  if (b.phase === "done") return false;
  const granted: string[] = JSON.parse(inst.scopes);
  if (!granted.includes(OBJ[b.phase].scope)) {
    b.skipped.push(`${b.phase}: scope ${OBJ[b.phase].scope} not granted`);
    return next(c, b);
  }
  const q = query(b.phase, get.companies);
  q.set("limit", String(PAGE));
  if (b.after) q.set("after", b.after);
  const r = await get(`/crm/v3/objects/${b.phase}?${q}`);
  if (r.status === 403) { b.skipped.push(`${b.phase}: HubSpot answered 403`); return next(c, b); }
  if (r.status !== 200) { b.errors.push(`${b.phase}: HubSpot answered ${r.status}`); return next(c, b); }
  const out = await ingestRecords(c, get, { [b.phase]: r.body.results });
  b.rows_added += out.added; b.pages++;
  if (out.error) b.errors.push(`${b.phase}: ${out.error}`.slice(0, 500));
  b.after = r.body.paging?.next?.after ?? null;
  if (b.after) { await saveBackfill(c, b); return true; }
  return next(c, b);
}
async function next(c: Ctx, b: Backfill) {
  const i = PHASES.indexOf(b.phase as ObjType);
  b.phase = i + 1 < PHASES.length ? PHASES[i + 1] : "done";
  b.after = null;
  if (b.phase === "done") b.finished_at = c.now();
  await saveBackfill(c, b);
  return b.phase !== "done";
}

/** Run a job: through the queue when there is one, else inline (until done). */
export async function run(env: Env, c: Ctx, job: HubJob) {
  if (env.GRADE_QUEUE) return env.GRADE_QUEUE.send({ ws: c.ws, hubspot: job });
  while (await step(c, job));
}

// ---- routes
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const origins = (env: Env) => String(env.ALLOWED_ORIGINS ?? "").split(",").map((x) => x.trim()).filter(Boolean);

export async function status(c: Ctx) {
  const i = await load(c);
  if (!i) return json({ connected: false, status: null, mode: null, portal_id: null, scopes: [], installed_at: null, last_webhook_at: null, backfill: null });
  const r = await c.db.prepare("SELECT installed_at, last_webhook_at FROM hubspot_installs WHERE ws = ?").bind(c.ws).first<Rec>();
  return json({ connected: i.status === "active", status: i.status, mode: i.mode, portal_id: i.portal_id, scopes: JSON.parse(i.scopes),
    installed_at: r.installed_at, last_webhook_at: r.last_webhook_at, backfill: JSON.parse(i.backfill) });
}

export async function install(c: Ctx, body: Rec) {
  const cfg = config(c.env);
  const returnTo = body.return_to ?? null;
  if (returnTo !== null) {
    if (typeof returnTo !== "string" || returnTo.length > 500) throw new Problem(400, "Bad request", "return_to must be a URL string");
    let u: URL;
    try { u = new URL(returnTo); } catch { throw new Problem(400, "Bad request", "return_to is not a URL"); }
    if (!origins(c.env).includes(u.origin)) throw new Problem(400, "Bad request", "return_to must be on an allowed origin (ALLOWED_ORIGINS)");
  }
  const exp = Date.now() + 10 * 60e3;
  const payload = b64url(JSON.stringify({ ws: c.ws, return_to: returnTo, exp, n: crypto.randomUUID() }));
  const state = payload + "." + b64url(String.fromCharCode(...new Uint8Array(await hmac(cfg.secret, payload))));
  const q = new URLSearchParams({ client_id: cfg.id, redirect_uri: cfg.redirect, scope: SCOPES.join(" "), state });
  return json({ authorize_url: `https://app.hubspot.com/oauth/authorize?${q}`, scopes: SCOPES, redirect_uri: cfg.redirect,
    state_expires_at: iso(Math.floor(exp / 1000) * 1000) });
}

async function readState(env: Env, state: string | null) {
  const cfg = config(env);
  const [payload, sig] = (state ?? "").split(".");
  if (!payload || !sig) return null;
  const want = b64url(String.fromCharCode(...new Uint8Array(await hmac(cfg.secret, payload))));
  if (!sameText(want, sig)) return null;
  try {
    const s = JSON.parse(unb64url(payload));
    return typeof s.ws === "string" && typeof s.exp === "number" && s.exp > Date.now() ? s as { ws: string; return_to: string | null } : null;
  } catch { return null; }
}

const fail = (status: number, title: string, detail: string): never => { throw new Problem(status, title, detail); };

/** The browser lands here from HubSpot's consent screen. The signed state is the only proof of who asked. */
export async function callback(url: URL, env: Env, ctxFor: (ws: string) => Promise<Ctx>) {
  const st = await readState(env, url.searchParams.get("state"));
  if (!st) throw new Problem(400, "Bad request", "state is missing, forged or expired; start the install again");
  const back = (outcome: string, extra: Record<string, string> = {}) => {
    if (!st.return_to) return null;
    const u = new URL(st.return_to);
    u.searchParams.set("hubspot", outcome);
    for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, v);
    return new Response(null, { status: 302, headers: { location: u.toString() } });
  };
  const err = url.searchParams.get("error"), code = url.searchParams.get("code");
  if (err || !code) {
    return back("error", { reason: (err ?? "no_code").slice(0, 100) }) ?? fail(400, "HubSpot did not connect", `HubSpot sent ${err ?? "no code"}`);
  }
  const c = await ctxFor(st.ws);
  const cfg = config(env);
  const t = await tokenCall(env, { grant_type: "authorization_code", code, redirect_uri: cfg.redirect });
  if (!t.ok) return back("error", { reason: "token_exchange" }) ?? fail(502, "HubSpot token exchange failed", `HubSpot answered ${t.status}`);
  const portal = String(t.out.hub_id ?? "");
  if (!/^\d+$/.test(portal)) return back("error", { reason: "no_hub_id" }) ?? fail(502, "HubSpot token exchange failed", "the token reply had no hub_id");
  const now = c.now(), scopes = Array.isArray(t.out.scopes) ? t.out.scopes : SCOPES;
  const other = await c.db.prepare("SELECT ws FROM hubspot_installs WHERE portal_id = ? AND ws != ?").bind(portal, c.ws).first<{ ws: string }>();
  if (other) return back("error", { reason: "portal_in_use" }) ?? fail(409, "Portal in use", "this HubSpot portal is connected to another workspace");
  await c.db.prepare(`INSERT INTO hubspot_installs (ws, portal_id, scopes, tokens, expires_at, installed_at, status, backfill) VALUES (?, ?, ?, ?, ?, ?, 'active', ?)
    ON CONFLICT (ws) DO UPDATE SET portal_id = excluded.portal_id, scopes = excluded.scopes, tokens = excluded.tokens, expires_at = excluded.expires_at,
    installed_at = excluded.installed_at, status = 'active', backfill = excluded.backfill, mode = 'oauth'`)
    .bind(c.ws, portal, JSON.stringify(scopes), await seal(cfg.secret, { access: t.out.access_token, refresh: t.out.refresh_token }),
      addSeconds(now, Number(t.out.expires_in ?? 1800)), now, JSON.stringify(freshBackfill(now))).run();
  await run(env, c, { kind: "backfill" });
  return back("connected", { portal_id: portal }) ?? json({ connected: true, portal_id: portal, ws: c.ws, backfill: "started" });
}

/** Self-hosted connect: she makes a private app in her own portal (read scopes) and pastes its access token. HubSpot
 *  says which portal and scopes the token has (access-token-info, api/HUBSPOT.md 2b); then the same backfill runs. */
export async function connectToken(c: Ctx, token: string) {
  const api = hosts(c.env).api;
  const call = async (path: string, init?: RequestInit) => {
    const r = await fetch(api + path, init);
    if (r.status === 429 || r.status >= 500) fail(502, "HubSpot unavailable", `HubSpot answered ${r.status}; try again`);
    return { ok: r.ok, body: await r.json().catch(() => ({})) as Rec };
  };
  // a private app token: HubSpot reports its portal and scopes. A service key: only the portal (account-info), so its
  // scopes are taken as ours and a phase HubSpot refuses (403) is skipped and listed in the backfill.
  const info = await call("/oauth/v2/private-apps/get/access-token-info", { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ tokenKey: token }) });
  const acct = info.ok && info.body.hubId ? null : await call("/account-info/v3/details", { headers: { authorization: `Bearer ${token}` } });
  const portal = String(acct ? acct.ok ? acct.body.portalId ?? "" : "" : info.body.hubId);
  if (!/^\d+$/.test(portal)) fail(400, "Token refused", "HubSpot does not know this service key or private app token");
  const scopes: string[] = acct ? SCOPES.filter((x) => x !== "oauth") : Array.isArray(info.body.scopes) ? info.body.scopes.map(String) : [];
  const writes = scopes.filter((x) => /\.write$|^crm\.import$|\.delete$/.test(x));
  if (writes.length) fail(400, "Token can write", `use a read-only private app; this token also has ${writes.join(", ")}`);
  const other = await c.db.prepare("SELECT ws FROM hubspot_installs WHERE portal_id = ? AND ws != ?").bind(portal, c.ws).first<{ ws: string }>();
  if (other) fail(409, "Portal in use", "this HubSpot portal is connected to another workspace");
  const now = c.now();
  await c.db.prepare(`INSERT INTO hubspot_installs (ws, portal_id, scopes, tokens, expires_at, installed_at, status, backfill, mode) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, 'token')
    ON CONFLICT (ws) DO UPDATE SET portal_id = excluded.portal_id, scopes = excluded.scopes, tokens = excluded.tokens, expires_at = excluded.expires_at,
    installed_at = excluded.installed_at, status = 'active', backfill = excluded.backfill, mode = 'token'`)
    .bind(c.ws, portal, JSON.stringify(scopes), await seal(wsSecret(c), { access: token, refresh: "" }), "9999-12-31T00:00:00Z", now,
      JSON.stringify(freshBackfill(now))).run();
  await run(c.env, c, { kind: "backfill" });
  return json({ connected: true, mode: "token", portal_id: portal, scopes, ws: c.ws, backfill: "started" });
}

export async function restartBackfill(c: Ctx) {
  const i = await load(c);
  if (!i || i.status !== "active") throw new Problem(409, "Not connected", "connect HubSpot first: POST .../connectors/hubspot/token with a read-only private app token or service key (self-hosted), or .../install for the OAuth app");
  const b = freshBackfill(c.now());
  await saveBackfill(c, b);
  await run(c.env, c, { kind: "backfill" });
  return json({ backfill: b }, 202);
}

const DECODE: Record<string, string> = { "%3A": ":", "%2F": "/", "%3F": "?", "%40": "@", "%21": "!", "%24": "$", "%27": "'", "%28": "(",
  "%29": ")", "%2A": "*", "%2C": ",", "%3B": ";" };
/** X-HubSpot-Signature-v3 (HUBSPOT.md 5): base64 HMAC-SHA256(secret, method + uri + body + timestamp), 5-minute window. */
export async function signatureOk(secret: string, method: string, uri: string, body: string, sig: string | null, stamp: string | null, nowMs = Date.now()) {
  if (!sig || !stamp || !/^\d{10,16}$/.test(stamp) || Math.abs(nowMs - Number(stamp)) > 300e3) return false;
  const u = uri.split("#")[0], q = u.indexOf("?");
  const decoded = q < 0 ? u : u.slice(0, q + 1) + u.slice(q + 1).replace(/%(3A|2F|3F|40|21|24|27|28|29|2A|2C|3B)/gi, (m) => DECODE[m.toUpperCase()]);
  return sameText(b64(await hmac(secret, method + decoded + body + stamp)), sig);
}

const TYPE_OF: Record<string, ObjType> = { contact: "contacts", deal: "deals", "0-1": "contacts", "0-3": "deals", "0-49": "emails", "0-47": "meetings", "0-48": "calls" };
export async function webhook(req: Request, env: Env, ctxFor: (ws: string) => Promise<Ctx>) {
  const cfg = config(env);
  const text = await req.text();
  if (text.length > 1024 * 1024) throw new Problem(413, "Payload too large", "body over 1 MiB");
  const uri = typeof env.HUBSPOT_WEBHOOK_URL === "string" && env.HUBSPOT_WEBHOOK_URL ? env.HUBSPOT_WEBHOOK_URL : req.url;
  if (!(await signatureOk(cfg.secret, req.method, uri, text, req.headers.get("x-hubspot-signature-v3"), req.headers.get("x-hubspot-request-timestamp")))) {
    throw new Problem(401, "Unauthorized", "X-HubSpot-Signature-v3 is missing, wrong or outside the 5-minute window");
  }
  let events: Rec[];
  try { events = JSON.parse(text); } catch { throw new Problem(400, "Bad request", "body must be a JSON array of events"); }
  if (!Array.isArray(events)) throw new Problem(400, "Bad request", "body must be a JSON array of events");
  const byPortal = new Map<string, Partial<Record<ObjType, Set<string>>>>();
  for (const e of events) {
    if (!e || typeof e !== "object") continue;
    const type = String(e.subscriptionType ?? e.eventType ?? ""), prefix = type.split(".")[0];
    const o = TYPE_OF[prefix === "object" ? String(e.objectTypeId ?? "") : prefix];
    if (!o || e.objectId == null || e.portalId == null || /deletion|privacyDeletion/.test(type)) continue; // shortcut: deletes and merges are not mapped yet
    const p = byPortal.get(String(e.portalId)) ?? byPortal.set(String(e.portalId), {}).get(String(e.portalId))!;
    (p[o] ??= new Set()).add(String(e.objectId));
  }
  for (const [portal, objs] of byPortal) {
    const ws = (await env.DB.prepare("SELECT ws FROM hubspot_installs WHERE portal_id = ? AND status = 'active'").bind(portal).first<{ ws: string }>())?.ws;
    if (!ws) continue; // not installed here: answer 2xx anyway, or HubSpot retries for a day
    const c = await ctxFor(ws);
    await c.db.prepare("UPDATE hubspot_installs SET last_webhook_at = ? WHERE ws = ?").bind(c.now(), ws).run();
    const objects = Object.fromEntries(Object.entries(objs).map(([k, v]) => [k, [...v!]]));
    await run(env, c, { kind: "objects", objects });
  }
  return new Response(null, { status: 204 });
}

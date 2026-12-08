// Draft events (owner 18:14, the agent bridge): a founder's own agent reads her CRM through the connector she already
// has and sends rows through POST /ingest (MCP ingest_rows). A model cannot compute sha256, so a row with no `kind` is a
// draft: the server fills id, hashes and stamps the way the HubSpot connector does, then the row goes through the same
// append() checks as every other row.
import { eventId, finish, J, Obj, sha } from "./canon";

const KEYS = ["event_name", "system", "source_ref", "person_key", "account_key", "occurred_at", "unit", "fields", "caveats"];
const REQUIRED = ["event_name", "source_ref", "fields"];

export const isDraft = (r: J): r is Obj => !!r && typeof r === "object" && !Array.isArray(r) && !("kind" in r) && Object.getPrototypeOf(r) === Object.prototype;

/** Shape errors schema checks cannot name on the completed row (a field it would never carry). */
export function draftErrors(r: Obj, n: number): string[] {
  const extra = Object.keys(r).filter((k) => !KEYS.includes(k)), missing = REQUIRED.filter((k) => !(k in r));
  return [...extra.map((k) => `draft: rows[${n}]: unexpected field ${k} (allowed: ${KEYS.join(", ")})`),
    ...missing.map((k) => `draft: rows[${n}]: missing ${k}`)];
}

/** The shape B event a draft stands for. The id hangs on the draft as sent, so the same draft always gets the same id. */
export async function completeDraft(d: Obj, observed: string): Promise<Obj> {
  const person = typeof d.person_key === "string" ? d.person_key.trim().toLowerCase() : null;
  const occurred = d.occurred_at ?? null;
  const row: Obj = { v: "b1", kind: "event", mapping_version: "m1", event_name: d.event_name,
    account_key: d.account_key ?? (person?.split("@")[1] ?? null), person_key: person,
    source: { system: d.system ?? "agent", source_ref: d.source_ref, account_ref: null, origin: "history", snapshot_as_of: null },
    occurred_at: occurred, occurred_at_precision: occurred ? "exact" : "none", observed_at: observed,
    raw: { row: d, row_hash: "sha256:" + (await sha(d)), unit: d.unit ?? "activity" }, caveats: d.caveats ?? [], fields: d.fields };
  return finish(row, await eventId(row));
}

// GET /ingest/schema and the MCP tool ingest_schema: enough for a model to map CRM records with no other docs.
const lead = { person_key: "jane@acme.io", system: "attio" };
export const INGEST_SCHEMA = {
  how: "POST rows to /ingest (MCP: ingest_rows), at most 1000 per call, oldest first. Send drafts: the server fills ids, hashes " +
    "and times. All or nothing: a rejected batch lists each bad row as rows[<index>] with the rule; fix those and send the batch " +
    "again. The same draft twice is a duplicate (adds nothing), so a retry or a re-run is safe.",
  draft: {
    event_name: "crm | email | meeting | call | page_view | product | demo | booth_note | support_chat | badge_scan | identity | llm | " +
      "send_stats | signal",
    source_ref: "Your CRM's own id for this record or activity, unique per event (e.g. attio:deal:42:stage:2026-12-03). Never an email.",
    system: "Optional. The CRM's name (attio, salesforce, pipedrive...). Default agent.",
    person_key: "The lead's email, or null when the record has no person.",
    account_key: "Optional. The company domain (acme.io). Default: the email's domain.",
    occurred_at: "When it happened in the CRM, YYYY-MM-DDTHH:MM:SSZ (UTC), or null when the CRM has no time.",
    unit: "Optional. contact | state | message | meeting | activity | view | chat | note | scan | aggregate | signal. Default activity.",
    fields: "Depends on event_name; see the examples. crm: {action: contact_created | deal_created | stage_changed, text, stage, by, " +
      "campaign, and optional: channel, deal, amount, currency, close_date, owner_team, lost_reason}. channel (on contact_created) = the funnel " +
      "the lead came through: email_marketing | outbound | events | paid | inbound | unattributed; a lead with none is unattributed. A deal: " +
      "deal_created with deal = your CRM's deal id, amount (a number), currency (ISO code, e.g. USD), stage, close_date, by = its owner, " +
      "owner_team = the owner's team, person_key = its main contact; each later stage move is a stage_changed row with the same deal and " +
      "the new stage (closedwon / won and closedlost / lost close it; lost_reason on the lost one). A lead's own stage: stage_changed " +
      "with no deal; salesqualifiedlead, opportunity, customer or evangelist counts as qualified, unqualified as marked unqualified. " +
      "owner_team on contact_created = the lead owner's team (Plumb splits leads by it). Deals count in pipeline $ and won $ " +
      "under their contact's channel. email: {action: sent | replied | opened | forwarded | received, subject, text, by}. meeting: {action, text, by?, campaign?}. " +
      "call: {text, duration_s, by, excerpts: [{at_s, speaker, text}]}. by = the rep's name or null; campaign = the lead source or null. " +
      "send_stats (one tool's counts for one campaign and day; person_key and account_key null; unit aggregate): {channel: email_marketing | " +
      "outbound | events | paid | inbound, tool, campaign, day: YYYY-MM-DD, and any of sent, delivered, bounced, opened, clicked, replied, positive, " +
      "spam, unsub, impressions, visitors, signups, activated (integers), spend_usd}. Inbox placement is not a field: no ESP API reports it. " +
      "signal (an account signal; account_key = the company domain, person_key optional; unit signal): {signal_type: lower_snake (intent_surge, " +
      "job_change, pricing_page_visit...), source_tool, detail}.",
    caveats: "Optional. Strings that say what the row cannot be trusted for (e.g. \"call notes, not a transcript\").",
  },
  examples: [
    { name: "lead created", row: { event_name: "crm", ...lead, source_ref: "attio:person:9f2", unit: "contact", occurred_at: "2026-12-01T15:04:00Z",
      fields: { action: "contact_created", text: "Jane Park, VP Sales at Acme", stage: null, by: "Sam Lee", campaign: "Q4 outbound", channel: "outbound" } } },
    { name: "email sent", row: { event_name: "email", ...lead, source_ref: "attio:email:5512", unit: "message", occurred_at: "2026-12-02T09:10:00Z",
      fields: { action: "sent", subject: "Acme's Q1 pipeline", text: "Hi Jane, saw Acme is hiring three AEs...", by: "Sam Lee" } } },
    { name: "email replied", row: { event_name: "email", ...lead, source_ref: "attio:email:5530", unit: "message", occurred_at: "2026-12-03T16:42:00Z",
      fields: { action: "replied", subject: "Re: Acme's Q1 pipeline", text: "Thursday works, send a time.", by: null } } },
    { name: "meeting booked", row: { event_name: "meeting", ...lead, source_ref: "attio:meeting:771", unit: "meeting", occurred_at: "2026-12-03T17:05:00Z",
      fields: { action: "booked", text: "Intro call, starts 2026-12-05T18:00:00Z", by: "Sam Lee", campaign: null } } },
    { name: "stage change", row: { event_name: "crm", ...lead, source_ref: "attio:person:9f2:stage:2026-12-05T19:00:00Z", unit: "state", occurred_at: "2026-12-05T19:00:00Z",
      fields: { action: "stage_changed", text: "stage -> opportunity", stage: "opportunity", by: "Sam Lee", campaign: null } } },
    { name: "deal", row: { event_name: "crm", ...lead, source_ref: "attio:deal:42", unit: "state", occurred_at: "2026-12-05T19:02:00Z",
      fields: { action: "deal_created", text: "Acme pilot", stage: "proposal", by: "Sam Lee", campaign: null, deal: "42", amount: 12000,
        currency: "USD", close_date: "2026-12-06T16:00:00Z", owner_team: "AE West" } } },
    { name: "deal won", row: { event_name: "crm", ...lead, source_ref: "attio:deal:42:stage:2026-12-06T16:00:00Z", unit: "state", occurred_at: "2026-12-06T16:00:00Z",
      fields: { action: "stage_changed", text: "stage -> closedwon", stage: "closedwon", by: "Sam Lee", campaign: null, deal: "42" } } },
    { name: "send stats (aggregate)", row: { event_name: "send_stats", system: "apollo", source_ref: "apollo:stats:q4-platform-leaders:2026-12-02",
      person_key: null, account_key: null, unit: "aggregate", occurred_at: "2026-12-02T23:59:00Z",
      fields: { channel: "outbound", tool: "apollo", campaign: "q4-platform-leaders", day: "2026-12-02", sent: 190, delivered: 172, bounced: 18, replied: 4, positive: 2, unsub: 1 } } },
    { name: "signal", row: { event_name: "signal", system: "sales-navigator", source_ref: "salesnav:alert:88231", person_key: null, account_key: "acme.io",
      unit: "signal", occurred_at: "2026-12-01T14:00:00Z", fields: { signal_type: "job_change", source_tool: "sales-navigator", detail: "new VP Engineering" } } },
  ],
  limits: { rows_per_call: 1000, body_bytes: 8 * 1024 * 1024 },
};

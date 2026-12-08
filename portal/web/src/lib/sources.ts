// The Sources page's domain: which tools she can connect, how (truthfully), and how much of her pipeline the
// connected ones cover. Pure, so sources.test.ts can run it under node. Rows, last sync and channel shares come from
// the Model (GET /channels, or the fixture); how a tool connects comes only from TOOLS below, never from the Model,
// because Plumb has exactly one native connector (HubSpot, a read-only key). Everything else goes through her agent.
import type { Model, Source } from "./money.ts";

export type How = "key" | "agent";
export type Tool = {
  key: string; name: string; how: How;
  reads: string;                 // what Plumb reads from it, lower case: it follows "Reads" / "read my"
  turnsOn: string;               // what appears in Plumb once rows arrive
  match: RegExp;                 // which Model source names this tile owns
  ask?: string;                  // the bridge prompt's first sentence, when the default does not fit
};

export const TOOLS: Tool[] = [
  { key: "hubspot", name: "HubSpot", how: "key", reads: "contacts, deals, owners, stage changes and sales email",
    turnsOn: "Deal stages and pipeline $ for every channel, the email marketing funnel, site-form leads", match: /^hubspot/i },
  { key: "apollo", name: "Apollo", how: "agent", reads: "sequences, steps, replies and intent topics",
    turnsOn: "The outbound funnel and intent signals", match: /apollo/i },
  { key: "salesnav", name: "Sales Navigator", how: "agent", reads: "job-change and account alerts",
    turnsOn: "Job-change signals, and which ones nobody acted on", match: /sales ?nav/i },
  { key: "gads", name: "Google Ads", how: "agent", reads: "spend, clicks and form leads per campaign",
    turnsOn: "The paid funnel with spend, so cost per meeting", match: /google ads/i },
  { key: "crm", name: "Salesforce, Attio or any CRM", how: "agent",
    ask: "Using my <CRM> connector, read my contacts, deals and activities (emails, meetings, calls, stage changes) since <YYYY-MM-DD>.",
    reads: "contacts, deals, activities and stage changes",
    turnsOn: "Deal stages, pipeline $ and won $ for every channel", match: /salesforce|attio|pipedrive|close\.com/i },
  { key: "csv", name: "A CSV file", how: "agent",
    ask: "Read the CSV file at <path>; each line is one record.",
    reads: "any export: badge scans, a webinar list, an old CRM dump",
    turnsOn: "Whatever the rows describe: event leads, a backfill of past deals", match: /badge|scan|csv|luma/i },
];

const live = (s: Source) => s.status !== "not_connected";

/** Pipeline $ carried by channels, split by whether a connected source feeds it. A channel fed by several tools
 *  counts each tool's share (Source.channels[].share); shares a channel's sources do not claim count as not covered. */
export function coverage(m: Model) {
  let covered = 0;
  const byChannel = m.channels.map((c) => {
    const share = Math.min(1, m.sources.filter(live).flatMap((s) => s.channels).filter((x) => x.channel === c.key).reduce((n, x) => n + x.share, 0));
    covered += share * c.pipeline;
    return { key: c.key, label: c.label, pipeline: c.pipeline, covered: share * c.pipeline };
  });
  const total = m.channels.reduce((n, c) => n + c.pipeline, 0);
  return { total, covered, missing: total - covered, byChannel };
}

/** What the page leads with: coverage once any channel carries pipeline $; else the rows already in (her own rows
 *  count before any deal has an amount, so a CSV or agent load never reads as "nothing yet"); else nothing yet. */
export const lead = (m: Model, rows: number): "coverage" | "rows" | "none" =>
  m.channels.some((c) => c.pipeline > 0) ? "coverage" : rows > 0 ? "rows" : "none";

/** The Model's sources each tile owns (by name); the rest are listed as "also sending rows". */
export function assign(m: Model) {
  const own = new Map<string, Source[]>(TOOLS.map((t) => [t.key, []]));
  const other: Source[] = [];
  for (const s of m.sources) {
    const t = TOOLS.find((t) => t.match.test(s.tool));
    if (t) own.get(t.key)!.push(s); else other.push(s);
  }
  return { own, other };
}

const root = (base: string) => base.replace(/\/+$/, "");
export const mcpCmd = (s: { base: string; ws: string }) => `claude mcp add --transport http plumb ${root(s.base)}/v1/workspaces/${s.ws}/mcp \\\n  --header "Authorization: Bearer <workspace token>"`;
// briefs/agent-bridge.md finish line 3: one prompt, her own connector reads, Plumb's ingest_schema + ingest_rows write.
export const askOf = (t: Tool) => t.ask ?? `Using my ${t.name} connector, read my ${t.reads} since <YYYY-MM-DD>.`;
export const bridgePrompt = (s: { base: string; ws: string }, ask: string) => `${ask} Call plumb's ingest_schema, map each record to its draft rows, and send them with plumb's ingest_rows in batches of up to 1000, oldest first. If a batch is rejected, fix the rows it names and send it again; sending the same rows twice adds nothing. For more than about 2,000 records, write and run a script that POSTs the same draft rows as {"rows": [...]} to ${root(s.base)}/v1/workspaces/${s.ws}/ingest with the header "Authorization: Bearer $PLUMB_TOKEN" instead.`;

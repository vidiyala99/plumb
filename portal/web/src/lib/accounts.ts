// The Accounts page's rules (briefs/HANDOFF.md "Owner note 22:48", page-audit-2026-12-07.md "Accounts"): URL filters ->
// GET /accounts and /traces params plus removable chips, the demo answer's filtering when the API has no /accounts,
// and the headline totals. Pure: no DOM, no fetch, so accounts.test.ts runs it under plain node.

// api/openapi.yaml Account
export type Person = { id: string; name: string; funnel: string; source_tool: string | null; current_stage: string; start: string };
export type Incident = { id: string; title: string; usd_at_stake: number };
export type Account = {
  id: string; account: string; name: string; people: Person[]; people_total: number; channels: string[]; source_tools: string[];
  furthest_stage: string; team: string | null; vertical: string | null; deals: number; pipeline_usd: number; won_usd: number;
  deal_outcome: "won" | "open" | "lost" | null; lost_reason: string | null; incident: Incident | null; last_touch: string;
};

// URL key -> chip label. These are the API's own params (the Overview, Incidents and Opportunities drills carry them,
// lib/money.ts tracesHref), plus two URL spellings: `at` is the current stage (API `stage`) and `late` is "stuck" (API
// alert=any, a check fired on the lead).
export const FILTERS: Record<string, string> = {
  channel: "Channel", source_tool: "Tool", team: "Team", vertical: "Vertical", funnel_stage: "Funnel step", signal_type: "Signal",
  warning: "Warning", start_after: "Entered after", project: "Event", at: "Now at", late: "Stuck", q: "Search", deals: "Deals", outcome: "Leads", qualified: "CRM", evaluator_failing: "Failing check",
};
export type Chip = { key: string; label: string };

/** URL params -> the API params and one removable chip per active filter. name(key, value) words a value. */
export function filtersOf(p: URLSearchParams, name: (key: string, value: string) => string = (_, v) => v) {
  const api: Record<string, string> = {}, chips: Chip[] = [];
  for (const k of Object.keys(FILTERS)) {
    const v = p.get(k);
    if (!v) continue;
    if (k === "at") api.stage = v; else if (k === "late") api.alert = "any"; else if (k !== "deals") api[k] = v; // deals: the page filters by deal_outcome itself
    chips.push({ key: k, label: k === "late" ? FILTERS.late : `${FILTERS[k]}: ${name(k, v)}` });
  }
  return { api, chips };
}

// The demo answer can apply the filters its rows carry; the rest are named so the page says they were not applied.
const LEAD: Record<string, (x: Person, v: string) => boolean> = {
  channel: (x, v) => x.funnel === v, source_tool: (x, v) => x.source_tool === v, stage: (x, v) => v.split(",").includes(x.current_stage),
};
const ACCOUNT: Record<string, (a: Account, v: string) => boolean> = { team: (a, v) => a.team === v, vertical: (a, v) => a.vertical === v };

/** GET /accounts semantics on the saved rows: an account stays when one of its leads passes the lead filters (and the
 *  account passes its own); its nested people are the leads that passed; every other field is the whole account's. */
export function filterSample(items: Account[], api: Record<string, string>) {
  const skipped = Object.keys(api).filter((k) => !(k in LEAD) && !(k in ACCOUNT) && k !== "q");
  const q = api.q?.toLowerCase();
  const out: Account[] = [];
  for (const a of items) {
    if (!Object.entries(ACCOUNT).every(([k, f]) => !api[k] || f(a, api[k]))) continue;
    const hitAccount = !!q && (a.name.toLowerCase().includes(q) || a.account.includes(q));
    const people = a.people.filter((x) => Object.entries(LEAD).every(([k, f]) => !api[k] || f(x, api[k])) && (!q || hitAccount || x.name.toLowerCase().includes(q)));
    if (people.length) out.push({ ...a, people });
  }
  return { items: out, skipped };
}

/** The headline and the one visual: accounts with pipeline, its $, how it stands, and the open incidents behind it. */
export function summary(items: Account[]) {
  const incidents = new Map<string, Incident & { accounts: number }>();
  for (const a of items) if (a.incident) {
    const i = incidents.get(a.incident.id);
    incidents.set(a.incident.id, { ...a.incident, accounts: (i?.accounts ?? 0) + 1 });
  }
  const split = (o: Account["deal_outcome"]) => {
    const xs = items.filter((a) => a.deal_outcome === o);
    return { usd: xs.reduce((s, a) => s + a.pipeline_usd, 0), accounts: xs.length };
  };
  const inc = [...incidents.values()].sort((x, y) => y.usd_at_stake - x.usd_at_stake || x.id.localeCompare(y.id));
  return {
    accounts: items.length, withPipeline: items.filter((a) => a.pipeline_usd > 0).length,
    pipeline: items.reduce((s, a) => s + a.pipeline_usd, 0), won: items.reduce((s, a) => s + a.won_usd, 0),
    byOutcome: { won: split("won"), open: split("open"), lost: split("lost") },
    incidents: inc, atStake: inc.reduce((s, i) => s + i.usd_at_stake, 0),
  };
}

/** The account a trace belongs to: the account trace itself, a lead nested in it, or the same email domain. */
export const accountOf = (items: Account[], t: { id: string; account?: string | null }) =>
  items.find((a) => a.id === t.id) || items.find((a) => a.people.some((x) => x.id === t.id)) || (t.account ? items.find((a) => a.account === t.account) : undefined) || null;

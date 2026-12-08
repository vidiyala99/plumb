// GET /accounts: the Traces page's default unit, one row per account trace with its leads nested. A port of
// backend/workspace/accounts.py; the contract tests check it equals the Python readout and that every /traces filter
// keeps exactly the accounts of the leads it keeps.
import REG from "./registry.json";
import { cmp } from "./readmodel";
import { incidents } from "./incidents";
import { pyRound } from "./canon";
import type { Ctx } from "./store";

type Row = any;
const NO_REASON = "No reason given";
const LIVE = ["open", "acknowledged", "regressed"]; // an incident that is not resolved
const STAGES = REG.stages as string[];
export const SORTS = ["-pipeline_usd", "pipeline_usd", "-last_touch", "last_touch", "name", "-name"] as const;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

const person = (t: Row) => ({ id: t.id, name: t.name, funnel: t.funnel, source_tool: t.source_tool, current_stage: t.current_stage, start: t.start });

function row(a: Row, members: Row[], shown: Row[], deals: Row[], incs: Row[]) {
  const ids = new Set(members.map((t) => t.id));
  const won = deals.filter((d) => d.outcome === "won"), lost = deals.filter((d) => d.outcome === "lost");
  const outcome = won.length ? "won" : lost.length < deals.length ? "open" : deals.length ? "lost" : null;
  const reasons = new Map<string, number>();
  for (const d of lost) reasons.set(d.deal.lost_reason || NO_REASON, (reasons.get(d.deal.lost_reason || NO_REASON) ?? 0) + 1);
  const top = [...reasons.entries()].sort((x, y) => y[1] - x[1] || cmp(x[0], y[0]))[0]?.[0] ?? null;
  const inc = incs.find((i) => LIVE.includes(i.status) && i.leads.some((x: Row) => ids.has(x.id)));
  return { id: a.id, account: a.account, name: a.name,
    people: [...shown].sort((x, y) => cmp(x.start, y.start) || cmp(x.id, y.id)).map(person), people_total: members.length,
    channels: [...new Set(members.map((t) => t.funnel as string))].sort(cmp),
    source_tools: [...new Set(members.map((t) => t.source_tool as string).filter(Boolean))].sort(cmp),
    furthest_stage: members.map((t) => t.current_stage as string).reduce((x, y) => (STAGES.indexOf(y) > STAGES.indexOf(x) ? y : x)),
    team: a.team, vertical: a.vertical, deals: deals.length,
    pipeline_usd: pyRound(sum(deals.map((d) => d.deal.amount ?? 0)), 2), won_usd: pyRound(sum(won.map((d) => d.deal.amount ?? 0)), 2),
    deal_outcome: outcome, lost_reason: outcome === "lost" ? top : null,
    incident: inc ? { id: inc.id, title: inc.title, usd_at_stake: inc.usd_at_stake } : null, last_touch: a.end };
}

/** keep: the lead trace ids the /traces filters kept. Sorted by `sort`, ties by id; the default (-pipeline_usd) breaks
 *  ties by the latest touch first, as accounts.py order() does. */
export async function accounts(c: Ctx, keep: Set<string>, sort: (typeof SORTS)[number]) {
  // shortcut: reads every lead, account and deal trace of the workspace per request, as /channels does; cache in
  // rm_items when a workspace outgrows a request
  const tr = (await c.db.prepare("SELECT body, outcome_base FROM rm_traces WHERE ws = ? AND (kind IN ('deal', 'account') OR (kind = 'lead' AND person IS NOT NULL))")
    .bind(c.ws).all<{ body: string; outcome_base: string }>()).results.map((r) => ({ ...JSON.parse(r.body), outcome: r.outcome_base }));
  const leads = new Map(tr.filter((t) => t.kind === "lead").map((t) => [t.person as string, t]));
  const deals = tr.filter((t) => t.kind === "deal"), incs = await incidents(c);
  const out: Row[] = [];
  for (const a of tr.filter((t) => t.kind === "account").sort((x, y) => cmp(x.id, y.id))) {
    const members = (a.members as string[]).map((p) => leads.get(p)).filter(Boolean) as Row[];
    const shown = members.filter((t) => keep.has(t.id));
    if (!shown.length) continue;
    const on = new Set(a.members as string[]);
    out.push(row(a, members, shown, deals.filter((d) => (d.members as string[]).some((p) => on.has(p))), incs));
  }
  const key = sort.replace("-", "") as "pipeline_usd" | "last_touch" | "name", desc = sort.startsWith("-");
  return out.sort((x, y) => {
    const k = typeof x[key] === "number" ? x[key] - y[key] : cmp(x[key], y[key]);
    return (desc ? -k : k) || (sort === "-pipeline_usd" ? cmp(y.last_touch, x.last_touch) : 0) || cmp(x.id, y.id);
  });
}

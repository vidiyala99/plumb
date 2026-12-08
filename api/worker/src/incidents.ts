// GET /incidents, GET /incidents/{id}, POST /incidents/{id}/status (briefs/incidents.md): one leak worth acting on,
// grouped by cause. A port of backend/workspace/incidents.py; the contract tests check it equals the Python readout.
import REG from "./registry.json";
import { cmp } from "./readmodel";
import { dollars, FUNNELS, load, R, r4, RATES, signals } from "./channels";
import { completeDraft } from "./ingest";
import { append, type Ctx } from "./store";

type Row = any;
const ACTIONS = REG.incident_actions as Record<string, string[]>;
export const SET_STATUSES = ["open", "acknowledged", "resolved"] as const;
export const STATUSES = [...SET_STATUSES, "regressed"] as const;
export const INCIDENT_ID = /^[a-z_]+:[a-z0-9_]+$/;

const fill = (s: string, v: Record<string, string | number>) => s.replace(/\{(\w+)\}/g, (_, k) => String(v[k]));
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
function most(xs: (string | null | undefined)[]): string | null {
  const m = new Map<string, number>();
  for (const x of xs) if (x) m.set(x, (m.get(x) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]))[0]?.[0] ?? null;
}
const perDay = (times: string[]) => {
  const m = new Map<string, number>();
  for (const t of times) m.set(t.slice(0, 10), (m.get(t.slice(0, 10)) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => cmp(a[0], b[0])).map(([day, n]) => ({ day, value: n, n }));
};
const lead = (t: Row) => ({ id: t.id, name: t.name, company: t.company, team: t.team, funnel: t.funnel, current_stage: t.current_stage, start: t.start });

export async function incidents(c: Ctx) {
  const { events, leads, deals, out } = await load(c);
  const alerts = (await c.db.prepare("SELECT monitor, trace_id, fired_at FROM rm_alerts WHERE ws = ?").bind(c.ws)
    .all<{ monitor: string; trace_id: string | null; fired_at: string }>()).results;
  return build(events, leads, deals, alerts, REG.monitors as Row[], out);
}

export function build(events: Row[], leads: Row[], deals: Row[], alerts: Row[], monitors: Row[], ch: Row): Row[] {
  const byId = new Map(leads.map((t) => [t.id, t]));
  const stats = events.filter((e) => e.event_name === "send_stats");
  const [week0, today] = ch.window.week, base0 = ch.window.baseline[0];
  const perLead: Record<string, number> = Object.fromEntries(ch.channels.map((x: Row) => [x.channel, x.outcome.leads ? x.outcome.pipeline_usd / x.outcome.leads : 0]));
  const out: Row[] = [];

  for (const w of ch.warnings) {
    const [num, den, worse] = RATES[w.metric];
    const rows = stats.filter((e) => e.fields.channel === w.channel && base0 <= e.fields.day && e.fields.day < today);
    const days = [...new Set(rows.map((e) => e.fields.day as string))].sort(cmp);
    const series: Row[] = [];
    for (const d of days) {
      const k = sum(rows.filter((e) => e.fields.day === d).map((e) => e.fields[num] ?? 0)), n = sum(rows.filter((e) => e.fields.day === d).map((e) => e.fields[den] ?? 0));
      if (n) series.push({ day: d, value: r4(k / n), n });
    }
    const bad = series.filter((x) => x.day >= week0 && (worse === "up" ? (x.value - w.base) / w.base >= R.drop : (w.base - x.value) / w.base >= R.drop)).map((x) => x.day);
    const ts = leads.filter((t) => t.funnel === w.channel && week0 <= t.start.slice(0, 10) && t.start.slice(0, 10) < today);
    const recent = rows.filter((e) => e.fields.day >= week0);
    const tools = [...new Set(recent.map((e) => e.fields.tool as string))].sort(cmp), camps = [...new Set(recent.map((e) => e.fields.campaign as string))].sort(cmp);
    const v = { campaign: camps[0] ?? "the campaign", tool: tools[0] ?? "the tool", first_day: bad[0] ?? week0, n: ts.length };
    out.push({ id: w.id, kind: "warning", channel: w.channel, source_tool: tools[0] ?? null,
      title: `${FUNNELS[w.channel].label}: ${w.metric.replace(/_/g, " ")} ${worse === "up" ? "up" : "down"}`,
      cause: { metric: w.metric, now: w.now, base: w.base, n_now: w.n_now, n_base: w.n_base, change_pct: w.change_pct, monitor: null, signal_type: null },
      first_seen: (bad[0] ?? week0) + "T00:00:00Z", last_seen: (bad[bad.length - 1] ?? week0) + "T23:59:59Z",
      usd_at_stake: w.usd_at_stake, units: w.units_lost, unit: w.unit, usd_per_unit: w.usd_per_unit, leads: ts,
      accounts: new Set(ts.filter((t) => t.account).map((t) => t.account)).size,
      actions: (ACTIONS[w.metric] ?? [w.fix]).map((a) => fill(a, v)), series });
  }

  const ignored: Row[] = [];
  for (const s of signals(events, deals, ignored)) {
    if (s.status !== "ranked") continue;
    const evs = ignored.filter((e) => e.fields.signal_type === s.signal_type), accts = new Set(evs.map((e) => e.account_key));
    const times = evs.map((e) => e.occurred_at as string).sort(cmp), st = s.signal_type.replace(/_/g, " ");
    out.push({ id: "signal:" + s.signal_type, kind: "signal", channel: null, source_tool: s.tools[0],
      title: `${st[0].toUpperCase()}${st.slice(1)} signals left unworked`,
      cause: { metric: "act_rate", now: s.act_rate, base: null, n_now: s.fired, n_base: null, change_pct: null, monitor: null, signal_type: s.signal_type },
      first_seen: times[0], last_seen: times[times.length - 1], usd_at_stake: s.usd_at_stake, units: s.lift_basis.pipeline_conversions, unit: "pipeline conversion",
      usd_per_unit: s.lift_basis.usd_per_conversion, leads: leads.filter((t) => accts.has(t.account)), accounts: accts.size,
      actions: [`Route the ${accts.size} unworked accounts to an AE today`,
        `Email each new ${st} account within ${R.signal_act_days} days (a sequence trigger on ${s.tools[0]})`], series: perDay(times) });
  }

  for (const m of monitors) {
    const fired = alerts.filter((a) => a.monitor === m.name);
    if (!fired.length) continue;
    const ts = [...new Set(fired.map((a) => a.trace_id))].sort(cmp).map((i) => byId.get(i)).filter(Boolean) as Row[];
    const times = fired.map((a) => a.fired_at as string).sort(cmp), channel = most(ts.map((t) => t.funnel));
    const per = r4(perLead[channel ?? ""] ?? 0, 2)!; // shortcut: priced at the main channel's pipeline $ per lead, even for leads from others
    out.push({ id: "monitor:" + m.name, kind: "monitor", channel, source_tool: null, title: m.description,
      cause: { metric: "fired", now: fired.length, base: null, n_now: fired.length, n_base: null, change_pct: null, monitor: m.name, signal_type: null },
      first_seen: times[0], last_seen: times[times.length - 1], usd_at_stake: dollars(ts.length, per), units: ts.length, unit: "flagged lead",
      usd_per_unit: per, leads: ts, accounts: new Set(ts.filter((t) => t.account).map((t) => t.account)).size,
      actions: [`Work the ${ts.length} flagged leads today`, "Give the rule an owner so each alert is routed to a person"], series: perDay(times) });
  }

  const history = new Map<string, Row[]>();
  for (const e of events) if (e.event_name === "incident_status") {
    const h = history.get(e.fields.incident) ?? history.set(e.fields.incident, []).get(e.fields.incident)!;
    h.push({ status: e.fields.status, at: e.occurred_at, by: e.fields.by, note: e.fields.note });
  }
  for (const i of out) {
    const h = [...(history.get(i.id) ?? [])].sort((a, b) => cmp(a.at, b.at)), last = h[h.length - 1];
    // resolved, then the cause was seen again: regressed
    i.status = last?.status === "resolved" ? (i.last_seen > last.at ? "regressed" : "resolved") : last?.status ?? "open";
    i.history = h;
    i.owner_team = most(i.leads.map((t: Row) => t.team));
    i.leads = [...i.leads].sort((a: Row, b: Row) => cmp(a.id, b.id)).map(lead);
    i.lead_count = i.leads.length;
    i.experiment = (REG.experiments as Row[]).find((x) => x.incident === i.id)?.id ?? null;
  }
  return out.sort((a, b) => Number(a.status === "resolved") - Number(b.status === "resolved") || b.usd_at_stake - a.usd_at_stake || cmp(a.id, b.id));
}

/** The list row: the detail without its leads, series and history. */
export const summary = ({ leads: _l, series: _s, history: _h, ...rest }: Row) => rest;

type Q = { many<T extends string>(k: string, allowed: readonly T[] | RegExp): T[]; done(): void };
const KEY = /^[A-Za-z0-9][A-Za-z0-9 _.&-]{0,59}$/;
const pick = (vs: string[], v: string | null) => !vs.length || vs.includes(v ?? "unknown");
/** GET /incidents: channel (a funnel; "unknown" = signal incidents, which have none), source_tool, team (the owner
 *  team), status. Each a list; values OR, filters AND. */
export async function list(c: Ctx, a: Q, funnels: readonly string[]) {
  const ch = a.many("channel", [...funnels, "unknown"]), tool = a.many("source_tool", KEY), team = a.many("team", KEY), st = a.many("status", STATUSES);
  a.done();
  return { items: (await incidents(c)).filter((i) => pick(ch, i.channel) && pick(tool, i.source_tool) && pick(team, i.owner_team) && pick(st, i.status)).map(summary) };
}

export async function one(c: Ctx, id: string) {
  return INCIDENT_ID.test(id) ? (await incidents(c)).find((i) => i.id === id) ?? null : null;
}

/** POST /incidents/{id}/status {status, by, note}: appends an incident_status event (the log is the only state). */
export async function setStatus(c: Ctx, id: string, o: Row, bad: (d: string) => Error) {
  if (!(SET_STATUSES as readonly string[]).includes(o.status)) throw bad(`status must be one of: ${SET_STATUSES.join(", ")} (regressed is derived)`);
  if (typeof o.by !== "string" || !o.by.trim() || o.by.length > 200) throw bad("by must be a non-empty string");
  const note = o.note ?? null;
  if (note !== null && (typeof note !== "string" || note.length > 2000)) throw bad("note must be a string or null");
  if (!(await one(c, id))) return null;
  const at = c.now();
  await append(c, async (last) => [await completeDraft({ event_name: "incident_status", system: "plumb", source_ref: `plumb:incident:${id}:${crypto.randomUUID()}`,
    person_key: null, account_key: null, occurred_at: at, unit: "state", fields: { incident: id, status: o.status, by: o.by.trim(), note } },
  last && last > at ? last : at)]);
  return one(c, id);
}

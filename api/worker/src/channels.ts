// GET /channels: the channel funnels, the week's early warnings, signal yield and fixes ranked by pipeline $
// (briefs/channel-funnels.md). A port of backend/workspace/channels.py; every table and threshold comes from
// registry.json, and the contract tests check this equals the Python readout of the same log.
import REG from "./registry.json";
import { iso, ms, pyRound } from "./canon";
import { cmp, dealKey, eventTime } from "./readmodel";
import type { Ctx } from "./store";

type Row = any;
const DAY = 86400e3;
export const R = REG.channel_rules, RATES = REG.channel_rates as unknown as Record<string, [string, string, string, string, string]>;
export const FUNNELS = REG.funnels as unknown as Record<string, { label: string; tools: string[]; stages: [string, string, string][] }>;
const NO_REASON = "No reason given";
// channels.py: one deal over half a channel's pipeline $ (of 3+ priced deals) is flagged; a null leak always says why
const OUTLIER_SHARE = 0.5, OUTLIER_MIN_DEALS = 3;
const TOO_EARLY = "Too early to call: no week of entries is old enough (each step's usual lag) to compare with the weeks before it yet";
const NO_DATA = "No leads or tool counts in this channel yet";
const STALE = (day: string | null) => `Nothing recent to compare: the newest entry is from ${day}, before the weeks the leak compares`;

const rate = (k: number, n: number) => (n ? k / n : null);
export const r4 = (x: number | null, n = 4) => (x === null ? null : pyRound(x, n));
/** channels.py dollars: units x $ per unit, both rounded first and both returned, so the reader can redo the sum. */
export const dollars = (units: number, per: number) => pyRound(pyRound(units, 2) * pyRound(per, 2), 2);
const RELIABILITY: Record<string, string> = { opened: "inflated (Apple MPP)" }; // Apple Mail privacy protection pre-fetches images
const CURRENT: Record<string, string> = { lead: "entered", email: "email", reply: "reply", meeting: "meeting" };
const reached = (t: Row, stage: string) => t.stages.some((s: Row) => s.stage === stage || (stage === "meeting" && s.stage === "deal"));
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const amt = (xs: Row[]) => pyRound(sum(xs.map((t) => t.deal.amount ?? 0)), 2);
export function z(k1: number, n1: number, k0: number, n0: number) {
  if (!n1 || !n0) return 0;
  const p = (k1 + k0) / (n1 + n0), se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n0));
  return se === 0 ? 0 : (k1 / n1 - k0 / n0) / se;
}
const reasonOf = (t: Row) => t.deal.lost_reason || NO_REASON;
const byCount = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]));
const count = (xs: string[]) => { const m = new Map<string, number>(); for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1); return m; };

export async function channels(c: Ctx) {
  return (await load(c)).out;
}

/** What /channels and /incidents read: the workspace's lead and deal traces, the funnel events, and the built channels. */
export async function load(c: Ctx) {
  const now = c.now();
  // shortcut: reads every lead/deal trace and every funnel-relevant event of the workspace per request; cache in
  // rm_items when a workspace's log outgrows a request
  const tr = (await c.db.prepare("SELECT body, outcome_base FROM rm_traces WHERE ws = ? AND (kind = 'deal' OR (kind = 'lead' AND person IS NOT NULL))")
    .bind(c.ws).all<{ body: string; outcome_base: string }>()).results.map((r) => ({ ...JSON.parse(r.body), outcome: r.outcome_base }));
  const events = (await c.db.prepare(`SELECT body FROM log WHERE ws = ? AND kind = 'event'
    AND json_extract(body, '$.event_name') IN ('send_stats', 'signal', 'email', 'meeting', 'crm', 'incident_status') ORDER BY seq`).bind(c.ws).all<{ body: string }>())
    .results.map((r) => JSON.parse(r.body));
  const leads = tr.filter((t) => t.kind === "lead"), deals = tr.filter((t) => t.kind === "deal");
  return { now, events, leads, deals, out: build(events, leads, deals, now) };
}

export const significance = (zz: number, n: number): { z: number | null; n: number; needed: number | null; significant: boolean } => ({ z: r4(zz, 2), n, needed: zz ? Math.ceil(n * (R.z / Math.abs(zz)) ** 2) : null, significant: Math.abs(zz) >= R.z });

/** channels.py _entered: when a lead entered a funnel stage (lead = its start; meeting also counts a deal), ms or null. */
function entered(t: Row, key: string): number | null {
  if (key === "lead") return ms(t.start);
  const ts = t.stages.filter((s: Row) => s.stage === key || (key === "meeting" && s.stage === "deal")).map((s: Row) => ms(s.entered_at));
  return ts.length ? Math.min(...ts) : null;
}
/** channels.py _lag_days: median days from a to b over every lead that made it, rounded up; at least 1. */
function lagDays(ls: Row[], a: string, b: string) {
  const lags: number[] = [];
  for (const t of ls) { const ta = entered(t, a), tb = entered(t, b); if (ta !== null && tb !== null && tb >= ta) lags.push((tb - ta) / DAY); }
  if (!lags.length) return R.week_days;
  lags.sort((x, y) => x - y);
  const m = Math.floor(lags.length / 2), mid = lags.length % 2 ? lags[m] : (lags[m - 1] + lags[m]) / 2;
  return Math.max(1, Math.ceil(mid));
}

/** channels.py _leak: the count step that cost the most this week vs its own 4 weeks before (lead steps: the newest
 *  matured week, entered in [now - lag - 7d, now - lag)), with a drill action; null when no step can be compared. */
function leakOf(ch: string, counts: Row[], ls: Row[], stages: Row[], agg: (ch: string, m: string, lo?: string, hi?: string) => number,
  week0: string, today: string, base0: string, now: number): Row | null {
  const total: Record<string, number> = Object.fromEntries(stages.map((s) => [s.key, s.value]));
  const meetings = total.meeting ?? 0, pipe = total.pipeline ?? 0, perMeeting = meetings ? pipe / meetings : 0;
  const n = (s: Row, lo: string, hi: string) => {
    if (s.kind === "agg") return agg(ch, s.key, lo, hi);
    const xs = ls.filter((t) => lo <= t.start.slice(0, 10) && t.start.slice(0, 10) < hi);
    return s.kind === "leads" ? xs.length : xs.filter((t) => reached(t, s.key)).length;
  };
  const cohort = (a: string, b: string, days: number, lo: string, hi: string): [number, number] => {
    const span = days * DAY;
    const xs = ls.map((t) => [t, entered(t, a)] as [Row, number | null])
      .filter(([, ta]) => ta !== null && lo <= iso(ta).slice(0, 10) && iso(ta).slice(0, 10) < hi && ta + span <= now) as [Row, number][];
    return [xs.length, xs.filter(([t, ta]) => { const tb = entered(t, b); return tb !== null && tb <= ta + span; }).length];
  };
  let best: { key: number[]; row: Row; from: Row } | null = null;
  for (let i = 1; i < counts.length; i++) {
    const a = counts[i - 1], b = counts[i];
    let aw: number, bw: number, ab: number, bb: number, days: number | null = null, win: Row;
    if (a.kind === "agg") {
      win = { week: [week0, today], baseline: [base0 || null, week0] };
      [aw, bw, ab, bb] = [n(a, week0, today), n(b, week0, today), n(a, base0, week0), n(b, base0, week0)];
    } else {
      days = lagDays(ls, a.key, b.key);
      const ago = (d: number) => iso(now - d * DAY).slice(0, 10);
      const w0 = ago(days + R.week_days), w1 = ago(days), b0 = base0 ? ago(days + R.week_days + R.base_days) : "";
      win = { week: [w0, w1], baseline: [b0 || null, w0] };
      [aw, bw] = cohort(a.key, b.key, days, w0, w1); [ab, bb] = cohort(a.key, b.key, days, b0, w0);
    }
    if (!aw || !ab) continue;
    const baseConv = bb / ab, missing = Math.max(0, baseConv * aw - bw);
    const mPer = b.key === "meeting" ? 1 : total[b.key] ? meetings / total[b.key] : 0;
    const cv = pyRound(missing, 2), mp = pyRound(mPer, 4), upm = pyRound(perMeeting, 2);
    const cost = { conversions: cv, meetings_per_conversion: mp, meetings: pyRound(cv * mp, 2), usd_per_meeting: upm, pipeline_usd: pyRound(cv * mp * upm, 2) };
    const row = { from: a.key, to: b.key, conv: r4(bw / aw), base_conv: r4(baseConv), baseline_from: base0 || null, cohort_days: days, n: aw, window: win,
      expected: pyRound(baseConv * aw, 1), actual: bw, cost, significance: significance(z(bw, aw, bb, ab), aw) };
    const key = [cost.pipeline_usd, cost.conversions, -(bw / aw)];
    const j = best ? key.findIndex((v, i) => v !== best!.key[i]) : -1; // Python tuple compare: the first difference decides
    if (!best || (j >= 0 && key[j] > best.key[j])) best = { key, row, from: a };
  }
  // an event that ran once has nothing in those 4 weeks: compare with everything before the week
  if (!best) return base0 ? leakOf(ch, counts, ls, stages, agg, week0, today, "", now) : null;
  const { row, from: a } = best;
  // same gate as warnings and signals: a leak ranks and carries $ only when the step fell (never a rise) past the noise
  const sg = row.significance;
  if (sg.z === null || sg.z >= 0) { sg.significant = false; sg.needed = null; }
  const status = sg.significant && row.cost.pipeline_usd > 0 ? "ranked" : "watching";
  if (status === "watching") (row.cost as Row).pipeline_usd = null;
  let drill: Row;
  if (a.kind === "agg") {
    const k = ls.filter((t) => week0 <= t.start.slice(0, 10)).length; // = the drill's start_after filter
    drill = { kind: "drill", text: `Open the ${k} leads this channel brought in this week`, params: { channel: ch, start_after: week0 + "T00:00:00Z" }, n: k };
  } else {
    const k = ls.filter((t) => t.current_stage === CURRENT[a.key]).length;
    drill = { kind: "drill", text: `Open the ${k} leads stuck at ${a.label}`, params: { channel: ch, stage: CURRENT[a.key] }, n: k };
  }
  const fix = Object.values(RATES).find(([num, den]) => num === row.to && den === row.from)?.[4];
  return { ...row, status, actions: [drill, ...(fix ? [{ kind: "fix", text: fix, params: null, n: null }] : [])] };
}

export function build(events: Row[], leads: Row[], deals: Row[], now: string) {
  const t = ms(now), today = now.slice(0, 10);
  const week0 = iso(t - R.week_days * DAY).slice(0, 10), base0 = iso(t - (R.week_days + R.base_days) * DAY).slice(0, 10);
  const stats = events.filter((e) => e.event_name === "send_stats");
  const agg = (ch: string, metric: string, lo?: string, hi?: string) => sum(stats.filter((e) => e.fields.channel === ch
    && (lo === undefined || e.fields.day >= lo) && (hi === undefined || e.fields.day < hi)).map((e) => e.fields[metric] ?? 0));

  const channels: Row[] = [], warnings: Row[] = [];
  for (const [ch, spec] of Object.entries(FUNNELS)) {
    const ls = leads.filter((x) => x.funnel === ch), ds = deals.filter((x) => x.funnel === ch);
    const won = ds.filter((x) => x.outcome === "won"), lost = ds.filter((x) => x.outcome === "lost");
    const stages: Row[] = spec.stages.map(([key, label, kind]) => ({ key, label, kind,
      value: kind === "agg" ? (key === "spend_usd" ? pyRound(agg(ch, key), 2) : agg(ch, key)) : kind === "leads" ? ls.length
        : kind === "reached" ? ls.filter((x) => reached(x, key)).length : kind === "pipeline_usd" ? amt(ds) : amt(won),
      reliability: RELIABILITY[key] ?? null }));
    const counts = stages.filter((s) => s.kind === "leads" || s.kind === "reached" || (s.kind === "agg" && s.key !== "spend_usd"));
    counts.slice(1).forEach((b, i) => { b.conv = r4(rate(b.value, counts[i].value)); });
    const leak = leakOf(ch, counts, ls, stages, agg, week0, today, base0, t), watch: Row[] = [];
    const days = [...ls.map((x) => x.start.slice(0, 10)), ...stats.filter((e) => e.fields.channel === ch).map((e) => e.fields.day)];
    const newest = days.length ? days.reduce((a, b) => (b > a ? b : a)) : null;
    const leakNote = leak ? null : !counts.some((s) => s.value) ? NO_DATA : newest && newest >= base0 ? TOO_EARLY : STALE(newest);
    const meetings = ls.filter((x) => reached(x, "meeting")).length, spend = pyRound(agg(ch, "spend_usd"), 2), pipe = amt(ds);
    const sent = agg(ch, "sent");
    channels.push({ channel: ch, label: spec.label, tools: spec.tools, stages,
      leak, leak_note: leakNote, watch, outliers: outliers(ds, pipe),
      outcome: { leads: ls.length, meetings, deals: ds.length, won: won.length, lost: lost.length, pipeline_usd: pipe, won_usd: amt(won),
        currencies: [...new Set(ds.map((x) => x.deal.currency).filter(Boolean))].sort(cmp),
        spend_usd: spend ? spend : null, cost_per_meeting: spend && meetings ? pyRound(spend / meetings, 2) : null,
        cost_per_pipeline_usd: spend && pipe ? pyRound(spend / pipe, 4) : null, small_sample: ls.length < R.small },
      health: sent ? { sent, bounced: agg(ch, "bounced"), spam: agg(ch, "spam"), unsub: agg(ch, "unsub"),
        bounce_rate: r4(rate(agg(ch, "bounced"), sent)), spam_rate: r4(rate(agg(ch, "spam"), sent), 5), unsub_rate: r4(rate(agg(ch, "unsub"), sent)),
        inbox_placement: null, inbox_placement_note: "needs a seed test: no ESP or sequencer API reports inbox vs spam folder" } : null,
      lost_reasons: byCount(count(lost.map(reasonOf))).map(([reason, n]) => ({ reason, n, usd: amt(lost.filter((x) => reasonOf(x) === reason)) })),
      splits: { team: splits(ls, ds, "team"), vertical: splits(ls, ds, "vertical") },
      has_tool_data: stats.some((e) => e.fields.channel === ch) });
    for (const [name, [num, den, worse, stage, fix]] of Object.entries(RATES)) {
      const k1 = agg(ch, num, week0, today), n1 = agg(ch, den, week0, today), k0 = agg(ch, num, base0, week0), n0 = agg(ch, den, base0, week0);
      if (!n1 || !n0 || !(k0 + k1)) continue;
      const v1 = k1 / n1, v0 = k0 / n0, change = v0 ? (v1 - v0) / v0 : Infinity, zz = z(k1, n1, k0, n0);
      if (!(worse === "up" ? change >= R.drop : change <= -R.drop)) continue;
      const sig = significance(zz, n1);
      if (!sig.significant || (worse === "up" ? zz < 0 : zz > 0)) { // past the threshold, not past the noise: watch it
        watch.push({ metric: name, now: r4(v1), base: r4(v0), n_now: n1, n_base: n0, change_pct: change === Infinity ? null : r4(100 * change, 1), significance: sig });
        continue;
      }
      const total = agg(ch, stage), per = pyRound(total ? pipe / total : 0, 2), lostUnits = pyRound(Math.abs(v1 - v0) * n1, 2);
      warnings.push({ id: `${ch}:${name}`, channel: ch, metric: name, now: r4(v1), base: r4(v0), n_now: n1, n_base: n0,
        change_pct: change === Infinity ? null : r4(100 * change, 1), z: r4(zz, 2), significance: sig, units_lost: lostUnits, unit: stage,
        usd_per_unit: per, usd_at_stake: dollars(lostUnits, per), fix, window: { week: [week0, today], baseline: [base0, week0] } });
    }
  }

  const sigs = signals(events, deals);
  const fixes: Row[] = warnings.map((w) => ({ id: "warn:" + w.id, kind: "warning", channel: w.channel, title: w.fix, usd_at_stake: w.usd_at_stake,
    units: w.units_lost, unit: w.unit, usd_per_unit: w.usd_per_unit, n: w.n_now, basis: { warning: w.id, units_lost: w.units_lost, unit: w.unit, usd_per_unit: w.usd_per_unit }, experiment: null }));
  for (const s of sigs) if (s.status === "ranked") fixes.push({ id: "signal:" + s.signal_type, kind: "signal", channel: null,
    title: `Act on every ${s.signal_type.replace(/_/g, " ")} within ${R.signal_act_days} days`, usd_at_stake: s.usd_at_stake,
    units: s.lift_basis.pipeline_conversions, unit: "pipeline conversion", usd_per_unit: s.lift_basis.usd_per_conversion, n: s.ignored,
    basis: { signal_type: s.signal_type, ...s.lift_basis, act_days: R.signal_act_days },
    experiment: null });
  // no speed-to-first-email fix: the owner ruled it out (2026-12-07, "sending emails early almost makes no diff")
  fixes.sort((a, b) => b.usd_at_stake - a.usd_at_stake || cmp(a.id, b.id));
  // the experiment that tests the fix (registry experiments[].fix); readout.py sets the same
  fixes.forEach((f, i) => { f.rank = i + 1; f.experiment = (REG.experiments as Row[]).find((x) => x.fix === f.id)?.id ?? null; });
  return { as_of: now, window: { week: [week0, today], baseline: [base0, week0] }, channels,
    warnings: warnings.sort((a, b) => b.usd_at_stake - a.usd_at_stake || cmp(a.id, b.id)), signals: sigs, fixes };
}

/** channels.py _outliers: deals over OUTLIER_SHARE of the channel's pipeline $, so a reader sees what it rests on. */
function outliers(ds: Row[], pipe: number) {
  const priced = ds.filter((x) => x.deal.amount);
  if (priced.length < OUTLIER_MIN_DEALS || !pipe) return [];
  return priced.filter((x) => x.deal.amount > OUTLIER_SHARE * pipe)
    .map((x) => ({ deal_id: x.deal.id, trace_id: x.id, amount: x.deal.amount, currency: x.deal.currency ?? null, share: r4(x.deal.amount / pipe) }))
    .sort((a, b) => b.amount - a.amount || cmp(a.deal_id, b.deal_id));
}

function splits(ls: Row[], ds: Row[], split: string) {
  const keys = [...new Set([...ls, ...ds].map((x) => x[split] ?? null))]
    .sort((a, b) => Number(a === null) - Number(b === null) || cmp(a ?? "", b ?? ""));
  return keys.map((k) => {
    const a = ls.filter((x) => (x[split] ?? null) === k), d = ds.filter((x) => (x[split] ?? null) === k), lost = d.filter((x) => x.outcome === "lost");
    const top = byCount(count(lost.map(reasonOf)));
    return { key: k, leads: a.length, meetings: a.filter((x) => reached(x, "meeting")).length, deals: d.length,
      won: d.filter((x) => x.outcome === "won").length, lost: lost.length, pipeline_usd: amt(d), won_usd: amt(d.filter((x) => x.outcome === "won")),
      top_lost_reason: top[0]?.[0] ?? null, small_sample: a.length < R.small };
  });
}

export function signals(events: Row[], deals: Row[], ignored?: Row[]) {
  const byAcct = new Map<string, Row[]>();
  for (const e of events) if (e.account_key && (e.event_name === "email" || e.event_name === "meeting")) (byAcct.get(e.account_key) ?? byAcct.set(e.account_key, []).get(e.account_key)!).push(e);
  const dealOf = new Map(deals.map((d) => [d.deal.id, d]));
  const created = events.filter((e) => e.event_name === "crm" && e.fields.action === "deal_created")
    .map((e) => ({ a: e.account_key, at: ms(eventTime(e)), d: dealOf.get(dealKey(e)) }));
  const hit = (k: string, t0: number, days: number, pred: (e: Row) => boolean) =>
    (byAcct.get(k) ?? []).some((e) => t0 <= ms(eventTime(e)) && ms(eventTime(e)) <= t0 + days * DAY && pred(e));
  const rows = new Map<string, Row>();
  for (const s of events.filter((e) => e.event_name === "signal")) {
    const k = s.account_key, t0 = ms(eventTime(s)), f = s.fields;
    const r = rows.get(f.signal_type) ?? rows.set(f.signal_type, { signal_type: f.signal_type, tools: new Set<string>(), fired: 0, acted: 0, replied: 0,
      meetings: 0, pipeline_usd: 0, won_usd: 0, acted_conv: 0, ignored_conv: 0, conv: 0, cold_acted: 0, cold_ignored: 0, warm: 0 }).get(f.signal_type)!;
    r.tools.add(f.source_tool);
    r.fired++;
    const acted = hit(k, t0, R.signal_act_days, (e) => e.event_name === "email" && e.fields.action === "sent");
    r.acted += +acted;
    if (!acted && ignored) ignored.push(s);
    r.replied += +hit(k, t0, R.signal_outcome_days, (e) => e.event_name === "email" && e.fields.action === "replied");
    r.meetings += +hit(k, t0, R.signal_outcome_days, (e) => e.event_name === "meeting" && e.fields.action === "booked");
    const ds = created.filter((x) => x.d && x.a === k && t0 <= x.at && x.at <= t0 + R.signal_deal_days * DAY).map((x) => x.d);
    const usd = sum(ds.map((d) => d.deal.amount ?? 0));
    r.pipeline_usd += usd;
    r.won_usd += sum(ds.filter((d) => d.outcome === "won").map((d) => d.deal.amount ?? 0));
    r.conv += +(ds.length > 0);
    // the lift compares cold accounts only: on an account already in talks the email and the deal would have come anyway
    if ((byAcct.get(k) ?? []).some((e) => t0 - R.signal_outcome_days * DAY <= ms(eventTime(e)) && ms(eventTime(e)) < t0)) { r.warm++; continue; }
    if (acted) { r.cold_acted++; r.acted_conv += +(ds.length > 0); } else { r.cold_ignored++; r.ignored_conv += +(ds.length > 0); }
  }
  return [...rows.values()].map((r) => {
    // incremental lift, not $ per acted: the acted ones were picked because they looked promising
    const ignored = r.fired - r.acted, ra = r.cold_acted ? r.acted_conv / r.cold_acted : 0, rb = r.cold_ignored ? r.ignored_conv / r.cold_ignored : 0;
    const per = r.conv ? r.pipeline_usd / r.conv : 0, units = pyRound(r.cold_ignored * Math.max(0, ra - rb), 2);
    // the same gate as a warning: a lift that is not past the noise prices nothing ("watching: n, needed")
    const sig = significance(z(r.acted_conv, r.cold_acted, r.ignored_conv, r.cold_ignored), r.cold_acted);
    const ranked = r.acted_conv >= R.min_converted && sig.significant && ra > rb;
    // needed: the acted-on n at which both would hold at today's rates (null: nothing converted yet)
    if (!ranked) sig.needed = ra > rb && r.acted_conv ? Math.max(sig.needed ?? 0, Math.ceil((R.min_converted * r.cold_acted) / r.acted_conv)) : null;
    return { signal_type: r.signal_type, tools: [...r.tools].sort(), fired: r.fired, acted: r.acted, act_rate: r4(r.acted / r.fired),
      replied: r.replied, meetings: r.meetings, pipeline_usd: pyRound(r.pipeline_usd, 2), won_usd: pyRound(r.won_usd, 2),
      usd_per_100: pyRound((100 * r.pipeline_usd) / r.fired, 2), ignored,
      lift_basis: { warm_excluded: r.warm, acted: r.cold_acted, acted_converted: r.acted_conv, ignored: r.cold_ignored, ignored_converted: r.ignored_conv,
        rate_acted: r4(ra), rate_ignored: r4(rb), lift: r4(Math.max(0, ra - rb)), pipeline_conversions: units, usd_per_conversion: pyRound(per, 2) },
      significance: sig, status: ranked ? "ranked" : "watching", usd_at_stake: ranked ? dollars(units, per) : null,
      small_sample: r.cold_acted < R.min_acted || r.cold_ignored < R.min_acted };
  }).sort((a, b) => b.usd_per_100 - a.usd_per_100 || cmp(a.signal_type, b.signal_type));
}


// ---- the Traces filters that make every number on /channels clickable (index.ts traceFilter)
export const FUNNEL_NAMES = Object.keys(FUNNELS);
const FUNNEL_STAGES = ["lead", "email", "reply", "meeting", "deal"] as const;
type Q = { many<T extends string>(k: string, allowed: readonly T[] | RegExp): T[] };
const KEY = /^[A-Za-z0-9][A-Za-z0-9 _.&-]{0,59}$/;
/** channel=<funnel> (the trace's funnel), funnel_stage (reached that lead stage; meeting counts a deal), team, vertical
 *  ("unknown" = none), source_tool, signal_type (the trace's account fired one), warning=<channel>:<metric> (that
 *  funnel's traces started in the warning's week). Each is a list; values OR, filters AND. */
export function segmentFilters(a: Q, w: string[], p: unknown[], now: string, funnels: string[], bad: (d: string) => Error, ws: string) {
  const list = (col: string, vs: string[]) => {
    if (!vs.length) return;
    const known = vs.filter((v) => v !== "unknown");
    const or = [...(known.length ? [`json_extract(t.body, '$.${col}') IN (${known.map(() => "?").join(",")})`] : []),
      ...(vs.includes("unknown") ? [`json_extract(t.body, '$.${col}') IS NULL`] : [])];
    w.push(`(${or.join(" OR ")})`); p.push(...known);
  };
  list("funnel", funnels);
  list("team", a.many("team", KEY));
  list("vertical", a.many("vertical", KEY));
  list("source_tool", a.many("source_tool", KEY));
  const st = a.many("funnel_stage", FUNNEL_STAGES);
  for (const s of st) if (s !== "lead") {
    w.push(`EXISTS (SELECT 1 FROM json_each(t.body, '$.stages') j WHERE json_extract(j.value, '$.stage') IN (${s === "meeting" ? "?, 'deal'" : "?"}))`);
    p.push(s);
  }
  const sig = a.many("signal_type", /^[a-z][a-z0-9_]{0,40}$/);
  if (sig.length) {
    // Uncorrelated (l.ws bound, not t.ws) so SQLite runs it once instead of once per trace; index log_ws_signal (0007).
    w.push(`t.account IN (SELECT l.account_key FROM log l WHERE l.ws = ? AND l.kind = 'event' AND json_extract(l.body, '$.event_name') = 'signal'
      AND json_extract(l.body, '$.fields.signal_type') IN (${sig.map(() => "?").join(",")}))`);
    p.push(ws, ...sig);
  }
  const warn = a.many("warning", /^[a-z_]+:[a-z_]+$/);
  if (warn.length) {
    const week0 = iso(ms(now) - R.week_days * DAY).slice(0, 10);
    const or: string[] = [];
    for (const x of warn) {
      const [ch, metric] = x.split(":");
      if (!FUNNEL_NAMES.includes(ch) || !(metric in RATES)) throw bad(`query parameter warning: ${JSON.stringify(x)} is not <channel>:<metric>`);
      or.push("(json_extract(t.body, '$.funnel') = ? AND t.start >= ? AND t.start < ?)");
      p.push(ch, week0 + "T00:00:00Z", now.slice(0, 10) + "T00:00:00Z");
    }
    w.push(`(${or.join(" OR ")})`);
  }
}

/** GET /channels/{channel}/sends: the send_stats rows behind a channel's tool stages (kind agg), by tool and campaign,
 *  each with its days. The tools report these as daily counts per campaign, not per email, so this is the finest
 *  breakdown there is; every total equals the stage value /channels shows. Null for an unknown channel. */
const SEND_EXTRA: Record<string, string> = { bounced: "Bounced", unsub: "Unsubscribed", spam: "Spam complaints", impressions: "Impressions" };
const HEALTH: Record<string, true> = { bounced: true, unsub: true, spam: true };
export async function sends(c: Ctx, ch: string) {
  const spec = FUNNELS[ch];
  if (!spec) return null;
  const rows = (await c.db.prepare(`SELECT body FROM log WHERE ws = ? AND kind = 'event' AND json_extract(body, '$.event_name') = 'send_stats'
    AND json_extract(body, '$.fields.channel') = ? ORDER BY seq`).bind(c.ws, ch).all<{ body: string }>()).results.map((r) => JSON.parse(r.body).fields as Row);
  // the funnel's own steps first, then any other count the tool sent (list health: bounced, unsub, spam; impressions)
  const metrics = spec.stages.filter(([, , kind]) => kind === "agg").map(([key, label]) => ({ key, label, health: false }));
  const extra = [...new Set(rows.flatMap((f) => Object.keys(f).filter((k) => typeof f[k] === "number" && !metrics.some((m) => m.key === k))))].sort();
  metrics.push(...extra.map((key) => ({ key, label: SEND_EXTRA[key] ?? key.replace(/_/g, " ").replace(/^./, (x) => x.toUpperCase()), health: key in HEALTH })));
  const pick = (f: Row) => Object.fromEntries(metrics.map((m) => [m.key, f[m.key] ?? 0]));
  const add = (a: Row, f: Row) => { for (const m of metrics) a[m.key] = m.key === "spend_usd" ? pyRound(a[m.key] + (f[m.key] ?? 0), 2) : a[m.key] + (f[m.key] ?? 0); };
  const zero = () => Object.fromEntries(metrics.map((m) => [m.key, 0]));
  const totals: Row = zero(), groups = new Map<string, Row>();
  for (const f of rows) {
    add(totals, f);
    const k = `${f.tool}\u0000${f.campaign}`;
    const g = groups.get(k) ?? groups.set(k, { tool: f.tool ?? null, campaign: f.campaign ?? null, ...zero(), days: [] }).get(k)!;
    add(g, f);
    g.days.push({ day: f.day, ...pick(f) });
  }
  const first = metrics[0]?.key;
  const campaigns = [...groups.values()].map((g) => ({ ...g, days: g.days.sort((a: Row, b: Row) => (a.day < b.day ? 1 : -1)) }))
    .sort((a, b) => (first ? b[first] - a[first] : 0) || String(a.campaign).localeCompare(String(b.campaign)));
  return { channel: ch, label: spec.label, metrics, totals, rows: rows.length, campaigns };
}

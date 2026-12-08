// A lead step's breakdown (pages/Sends.tsx, ?step=<lead step>): built from the leads that reached the step, using the
// time each lead entered each stage (GET /traces items[].stages). The funnel's first step is the trace stage "entered".
export type StageRow = { stage: string; entered_at: string | null; left_at: string | null };
export type Lead = { stages: StageRow[]; deal: unknown; project: string | null; team: string | null; source_tool: string | null };
export type Split = { key: string; n: number; on: number };
export const SPLITS = ["project", "team", "source_tool"] as const;

const median = (xs: number[]) => {
  const v = [...xs].sort((a, b) => a - b), h = v.length >> 1;
  return v.length ? (v.length % 2 ? v[h] : (v[h - 1] + v[h]) / 2) : null;
};
const traceStage = (k: string) => (k === "lead" ? "entered" : k);
export const reached = (t: Lead, k: string | null) => !!k && (t.stages.some((s) => s.stage === traceStage(k)) || (k === "meeting" && !!t.deal));

export function stepBreakdown(ls: Lead[], key: string, prev: string | null, next: string | null) {
  const st = traceStage(key), day = new Map<string, number>(), waits: number[] = [];
  let waiting = 0, on = 0;
  const splits = Object.fromEntries(SPLITS.map((k) => [k, new Map<string, Split>()])) as Record<(typeof SPLITS)[number], Map<string, Split>>;
  for (const t of ls) {
    const here = t.stages.find((s) => s.stage === st), before = prev ? t.stages.find((s) => s.stage === traceStage(prev)) : null;
    if (here?.entered_at) day.set(here.entered_at.slice(0, 10), (day.get(here.entered_at.slice(0, 10)) ?? 0) + 1);
    if (here?.entered_at && before?.entered_at) waits.push((Date.parse(here.entered_at) - Date.parse(before.entered_at)) / 1000);
    if (here && !here.left_at && t.stages.at(-1) === here) waiting++; // still sitting at this step
    const went = reached(t, next);
    if (went) on++;
    for (const k of SPLITS) {
      const v = t[k] ?? "unknown", m = splits[k], r = m.get(v) ?? m.set(v, { key: v, n: 0, on: 0 }).get(v)!;
      r.n++; if (went) r.on++;
    }
  }
  return {
    perDay: [...day.entries()].sort(([a], [b]) => (a < b ? -1 : 1)), medianWaitS: median(waits), waiting, wentOn: on,
    // only splits with 2+ groups say anything; biggest group first
    splits: SPLITS.map((k) => [k, [...splits[k].values()].sort((a, b) => b.n - a.n || (a.key < b.key ? -1 : 1))] as const).filter(([, rs]) => rs.length > 1),
  };
}

/** What closing a gap is worth: moving `units` (e.g. leads or opens) from `rate` to `best` adds (best - rate) * base units;
 *  each unit becomes meetings at the channel's current rate after this step (meetingsPerUnit), each meeting the channel's
 *  pipeline per meeting. An estimate: it assumes the later steps keep converting as they do now. */
export function lever(rate: number, best: number, base: number, meetingsPerUnit: number, usdPerMeeting: number) {
  const units = Math.max(0, (best - rate) * base), meetings = units * meetingsPerUnit;
  return { units: Math.round(units), meetings: Math.round(meetings * 10) / 10, usd: Math.round(meetings * usdPerMeeting) };
}

/** The best and worst groups by rate among groups big enough to mean something (n >= min). */
export function extremes<T extends { n: number; on: number }>(rows: T[], min = 5) {
  const ok = rows.filter((r) => r.n >= min).map((r) => ({ ...r, rate: r.on / r.n })).sort((a, b) => b.rate - a.rate);
  return ok.length > 1 ? { best: ok[0], worst: ok[ok.length - 1] } : null;
}

/** Day counts as a continuous series: zero days filled in; past 21 days, summed by week (Monday start, labelled by
 *  its Monday) so a sparse two months does not read as a dense daily line. */
export function series(perDay: [string, number][]): { d: string; v: number; week: boolean }[] {
  if (!perDay.length) return [];
  const DAY = 86400000, t0 = Date.parse(perDay[0][0] + "T00:00:00Z"), t1 = Date.parse(perDay[perDay.length - 1][0] + "T00:00:00Z");
  const m = new Map(perDay), week = (t1 - t0) / DAY > 21, out = new Map<string, number>();
  for (let t = t0; t <= t1; t += DAY) {
    const d = new Date(t), key = week ? new Date(t - ((d.getUTCDay() + 6) % 7) * DAY).toISOString().slice(0, 10) : d.toISOString().slice(0, 10);
    out.set(key, (out.get(key) ?? 0) + (m.get(d.toISOString().slice(0, 10)) ?? 0));
  }
  return [...out].map(([d, v]) => ({ d, v, week }));
}

export type Pt = { d: string; v: number };
/** The one growth finding on a series (days, weeks or groups): the point furthest from `usual` in the bad direction,
 *  with how many points it was ranked against. It is always the extreme, so its rank is "lowest (highest) of `of`".
 *  Null when no point is on the bad side of usual. */
export function finding(pts: Pt[], usual: number, higherIsBetter = true) {
  if (pts.length < 2) return null;
  const bad = (p: Pt) => (higherIsBetter ? usual - p.v : p.v - usual), w = pts.reduce((a, x) => (bad(x) > bad(a) ? x : a));
  return bad(w) > 0 ? { ...w, of: pts.length, latest: w === pts[pts.length - 1] } : null;
}

/** The step to open when none is asked for: the one whose lever is worth the most pipeline. Null when no lever is worth anything. */
export function biggest<T extends { usd: number }>(xs: T[]) {
  return xs.filter((x) => x.usd > 0).reduce<T | null>((a, x) => (!a || x.usd > a.usd ? x : a), null);
}

/** Send cadence from the days something happened (sends, or leads arriving): the last day, days since, the usual gap
 *  (median of the gaps between days) and the next day expected at that gap. `today` is YYYY-MM-DD. */
export function cadence(days: string[], today: string) {
  const DAY = 86400000, ts = [...new Set(days)].sort().map((d) => Date.parse(d + "T00:00:00Z"));
  if (!ts.length) return null;
  const last = ts[ts.length - 1], every = median(ts.slice(1).map((t, i) => Math.round((t - ts[i]) / DAY)));
  const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
  return { last: iso(last), ago: Math.round((Date.parse(today + "T00:00:00Z") - last) / DAY), every, next: every ? iso(last + every * DAY) : null };
}

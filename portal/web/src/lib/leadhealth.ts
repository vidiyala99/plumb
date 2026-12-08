// Which checks fail more often on dead leads than on leads that replied (components/LeadHealth.tsx "Why").
export type T = { failing_evaluators: string[] };
const rates = (ts: T[]) => { const m: Record<string, number> = {}; for (const t of ts) for (const e of new Set(t.failing_evaluators)) m[e] = (m[e] ?? 0) + 1; return m; };
const pct = (a: number, n: number) => Math.round((100 * a) / n);

/** Top 2 checks by gap (dead % minus replied %), only at 3+ dead leads and a 10-point gap, so noise is not shown as a cause. */
export function topChecks(dead: T[], ok: T[]) {
  if (!dead.length) return [];
  const ra = rates(dead), rb = rates(ok);
  return Object.keys(ra).map((e) => ({ e, a: pct(ra[e], dead.length), b: ok.length ? pct(rb[e] ?? 0, ok.length) : 0, k: ra[e] }))
    .filter((x) => x.k >= 3 && x.a - x.b >= 10).sort((x, y) => (y.a - y.b) - (x.a - x.b) || y.k - x.k).slice(0, 2);
}

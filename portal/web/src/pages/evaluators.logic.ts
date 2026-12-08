// Pure rules behind Evaluators and Experiments (no DOM, so evaluators.test.ts runs them under node).
// Run: node portal/web/src/pages/evaluators.test.ts
const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

// Trust is measured once she has labelled this many of a grader's verdicts; below 80% agreement it needs recalibrating.
export const TRUST_N = 5, TRUST_OK = 0.8;
export type Act = { label: string; to: string; why: string; urgent?: boolean };
// One action per grader, in the order the owner listed them (22:50): recalibrate, then check, then fix the step.
// "Retire" (predicts nothing) and "run an experiment" need data the API lacks (api-gaps-evals.md), so they are not offered.
export function nextAction(e: any, pending: number): Act {
  const q = `name=${encodeURIComponent(e.name)}`;
  if (e.labelled >= TRUST_N && e.agreement < TRUST_OK) {
    const wrong = e.labelled - e.agreed;
    return { label: `See ${wrong} wrong`, to: `?${q}&wrong=true#results`, why: `Wrong on ${wrong} of your ${e.labelled} labels: fix it before you trust it`, urgent: true };
  }
  if (pending) return { label: `Review ${pending} results`, to: `?review=${encodeURIComponent(e.name)}`, why: e.labelled ? `${e.labelled} labelled so far` : "Not checked against you yet" };
  const cur = e.versions.find((v: any) => v.version === e.version) || e, fails = cur.runs - cur.passed;
  if (fails) return { label: `See ${fails} failures`, to: `?${q}&passed=false#results`, why: "The steps it failed, one click from each account" };
  return { label: "Open", to: `?${q}`, why: "Nothing waiting" };
}

// One experiment as the page draws it, from either GET /experiments shape. The data lane's (backend/workspace/
// experiments.py) compares leads we acted on in time ("with") against those we did not ("without"), with a measured
// result. shortcut: the older rule-replay shape (change, est_meetings_14d) maps onto the same view; delete that branch
// once the data lane's endpoint is the only one deployed.
export type Arm = { n: number; meetings: number };
export type Status = "worked" | "did_not" | "running" | "pending";
export type Xp = { id: string; title: string; rule: string; status: Status; note: string; without: Arm | null; with: Arm | null; est: boolean;
  meetings: number | null; usd: number | null; leads: number; at: string | null };
const STATUS: Record<string, Status> = { worked: "worked", did_not: "did_not", running: "running" };
export function xpView(x: any, now: Date): Xp {
  const s = x.summary || {};
  if (s.acted) {
    const status = STATUS[x.result?.status] || "pending";
    return { id: x.id, title: x.name, rule: x.rule, status, without: s.ignored, with: s.acted, est: false,
      note: status === "running" ? `${s.open} leads still inside their 14-day window` : status === "worked" ? "measured on past leads" : status === "did_not" ? "no lift once every window closed" : "",
      meetings: s.meetings_added ?? null, usd: s.pipeline_usd_delta ?? null, leads: s.leads, at: x.decided_at ?? null };
  }
  const due = x.resolution?.horizon_at, run = !!due && new Date(due) > now, est = s.est_meetings_14d != null;
  return { id: x.id, title: x.change?.name || x.id, rule: x.change?.rule || "", status: run ? "running" : "pending",
    note: run ? `live result due ${day(due)}` : due ? `window closed ${day(due)}; the result is not in yet` : "result not in yet",
    without: est ? { n: s.leads, meetings: s.meetings_14d } : null, with: est ? { n: s.leads, meetings: s.est_meetings_14d } : null, est,
    meetings: est ? s.est_meetings_14d - s.meetings_14d : null, usd: null, leads: s.leads, at: x.decided_at ?? null };
}

// Loop 1 (briefs/judge-calibration-loop.md): the check's latest calibration from GET /evaluators, in her words. The
// headline line counts the labels it learned from and the held-out agreement before -> after; the gate's numbers and the
// reason live behind details. Numbers come from the stored attempt, never a live call.
export type Learned = { line: string; promoted: boolean; change: string; gate: string; reason: string; fixed: number };
const p = (k: number, n: number) => `${Math.round((100 * k) / n)}%`;
export function learned(c: any): Learned | null {
  if (!c) return null;
  const n = c.held_out, after = c.after ?? c.before, fixed = c.changed.filter((x: any) => x.right).length;
  const gate = n ? `Checked on ${n} of your labels it did not learn from: it agreed on ${c.before} before and ${after} after.` : "None of your labels were held back to check it.";
  return c.promoted
    ? { line: `Learned from ${c.tune} of your labels: ${p(c.before, n)} → ${p(after, n)} agree`, promoted: true, change: c.change, gate, reason: c.reason, fixed }
    : { line: "Tried a fix from your labels; kept the current one", promoted: false, change: c.change, gate, reason: c.reason, fixed };
}

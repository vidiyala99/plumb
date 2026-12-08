// Incidents: what broke in the funnel, Sentry-issues style (briefs/incidents.md, briefs/ia-v2.md). One row per cause:
// the cause with now vs usual, $ at stake (units x usd_per_unit, both shown on hover and in the sheet), channel and
// tool, owner from her CRM ("Unassigned" when there is none), status, first/last seen, trend, the first action. A row
// opens the side sheet (?peek=incident:<id>, URL-addressable, Back closes it). Replaces /monitors.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useReducedMotion } from "motion/react";
import { get, send, settings } from "../lib/api.js";
import { nm, withParams, dayLabel } from "../lib/ui.js";
import { fmtUsd, fmtNum, fmtPct } from "../lib/money";
import { useLoad, Problem, Skel, Time } from "../shell";
import "../incidents.css";

// ---------- data (api/openapi.yaml IncidentSummary / Incident) ----------
export type Status = "open" | "acknowledged" | "resolved" | "regressed";
export type Inc = {
  id: string; kind: "warning" | "signal" | "monitor"; channel: string | null; source_tool: string | null; title: string;
  cause: { metric: string; now: number; base: number | null; n_now: number; n_base: number | null; change_pct: number | null; monitor: string | null; signal_type: string | null };
  first_seen: string; last_seen: string; usd_at_stake: number; units: number; unit: string; usd_per_unit: number; accounts: number;
  actions: string[]; status: Status; owner_team: string | null; lead_count: number; experiment: string | null;
};
type Lead = { id: string; name: string | null; company: string | null; team: string | null; funnel: string; current_stage: string; start: string };
type Detail = Inc & { leads: Lead[]; series: { day: string; value: number; n: number }[]; history: { status: string; at: string; by: string; note: string | null }[] };

const CHANNEL: Record<string, string> = { email_marketing: "Email marketing", outbound: "Outbound sequences", events: "Events", paid: "Paid", inbound: "Inbound and product" };
const TOOL: Record<string, string> = { "hubspot-web": "HubSpot (site)", "hubspot-marketing": "HubSpot (email)", "sales-navigator": "Sales Navigator", bombora: "Bombora", apollo: "Apollo", "google-ads": "Google Ads", plausible: "Plausible" };
const METRIC: Record<string, string> = { open_rate: "open rate", bounce_rate: "bounce rate", ctr: "click-through rate", spam_rate: "spam rate", unsub_rate: "unsubscribe rate", positive_rate: "positive reply rate", signup_rate: "signup rate", reply_rate: "reply rate", act_rate: "acted-on rate" };
const SIGNAL: Record<string, string> = { pricing_page_visit: "Pricing page visit", email_click: "Email click", job_change: "Job change", intent_surge: "Intent surge", hiring_devex: "Hiring for DevEx", product_signup: "Product signup" };
export const STATUS: Record<Status, string> = { open: "Open", acknowledged: "Acknowledged", resolved: "Resolved", regressed: "Regressed" };
export const channelName = (c: string | null) => (c ? CHANNEL[c] || c : null);
export const toolName = (t: string | null) => (t ? TOOL[t] || t : null);
const owner = (i: Inc) => i.owner_team || "Unassigned";
const plural = (n: number, w: string) => `${fmtNum(n)} ${w}${n === 1 ? "" : "s"}`;

// The cause in one sentence, now vs usual where the cause has a usual rate.
export function causeLine(i: Inc): string {
  const c = i.cause;
  if (i.kind === "warning" && c.base != null) {
    const up = c.now > c.base;
    return `${channelName(i.channel)} ${METRIC[c.metric] || c.metric.replace(/_/g, " ")} ${up ? "rose" : "fell"} to ${fmtPct(c.now)}, usually ${fmtPct(c.base)} (${fmtNum(c.n_now)} this week).`;
  }
  if (i.kind === "signal") return `${SIGNAL[c.signal_type!] || c.signal_type} signals: ${fmtPct(c.now)} acted on within 7 days, ${plural(i.accounts, "account")} left unworked (of ${fmtNum(c.n_now)}).`;
  return `${nm("monitor", c.monitor!)}: fired on ${plural(c.n_now, "lead")}.`;
}
// Every $ is units x usd_per_unit; the full-precision inputs ride on hover and in the sheet.
export const moneyMath = (units: number, unit: string, per: number, usd: number) =>
  `${fmtNum(units)} ${unit}${units === 1 || /(s|ed)$/.test(unit) ? "" : "s"} × ${fmtUsd(per)} each = ${fmtUsd(usd)} (${units.toLocaleString("en-US")} × $${per.toLocaleString("en-US")})`;

export const Chip = ({ s }: { s: Status }) => <span className={"inc-st " + s}>{STATUS[s]}</span>;
const fmtValue = (v: number, base: number | null) => (base != null ? fmtPct(v) : fmtNum(v));

// ---------- a small trend: the cause by day, with the usual rate as a hairline ----------
function Spark({ d, base, w = 112, h = 30 }: { d: Detail["series"]; base: number | null; w?: number; h?: number }) {
  if (d.length < 2) return <span className="inc-spark none">{d.length ? "1 day" : "no series"}</span>;
  const vs = d.map((x) => x.value), max = Math.max(...vs, base ?? 0) || 1, min = Math.min(0, ...vs);
  const X = (k: number) => 2 + (k / (d.length - 1)) * (w - 6), Y = (v: number) => h - 3 - ((v - min) / (max - min)) * (h - 6);
  const last = d[d.length - 1];
  return (
    <svg className="inc-spark" width={w} height={h} viewBox={`0 0 ${w} ${h}`} role="img"
      aria-label={`By day, ${dayLabel(d[0].day)} to ${dayLabel(last.day)}: ${fmtValue(d[0].value, base)} to ${fmtValue(last.value, base)}${base != null ? `, usually ${fmtPct(base)}` : ""}`}>
      {base != null && <line className="base" x1="0" x2={w} y1={Y(base)} y2={Y(base)} />}
      <polyline points={d.map((x, k) => `${X(k)},${Y(x.value)}`).join(" ")} />
      <circle cx={X(d.length - 1)} cy={Y(last.value)} r="3" />
    </svg>
  );
}

// ---------- the side sheet, shared with Opportunities: ?peek=<kind>:<id>, Esc / Back close, arrows move ----------
export function usePeek(kind: string, ids: string[]) {
  const loc = useLocation(), nav = useNavigate();
  const raw = new URLSearchParams(loc.search).get("peek");
  const valid = raw?.startsWith(kind + ":") && ids.includes(raw.slice(kind.length + 1)) ? raw.slice(kind.length + 1) : null;
  const close = () => ((loc.state as any)?.peek ? nav(-1) : nav(withParams({ peek: null }), { replace: true }));
  const go = (id: string) => nav(withParams({ peek: `${kind}:${id}` }), { replace: true, state: { peek: true } });
  // Stays mounted for its 160 ms exit after ?peek drops; reopening mid-exit cancels it.
  const reduce = useReducedMotion(), [open, setOpen] = useState<string | null>(valid), [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (valid) { setOpen(valid); setLeaving(false); return; }
    if (!open) return;
    setLeaving(true);
    const t = setTimeout(() => { setOpen(null); setLeaving(false); }, reduce ? 0 : 170);
    return () => clearTimeout(t);
  }, [valid]); // eslint-disable-line react-hooks/exhaustive-deps
  const last = useRef<string | null>(null); // focus returns to the row the sheet came from
  useEffect(() => {
    if (!valid && last.current) { const id = `${kind}:${last.current}`; requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-peek="${CSS.escape(id)}"]`)?.focus()); }
    last.current = valid;
  }, [valid]); // eslint-disable-line react-hooks/exhaustive-deps
  return { open, leaving, close, go, ids };
}
export const PeekLink = ({ id, className, children, label }: { id: string; className?: string; children: ReactNode; label?: string }) => {
  const on = new URLSearchParams(useLocation().search).get("peek") === id;
  return <Link to={withParams({ peek: id })} state={{ peek: true }} data-peek={id} aria-label={label} className={(className || "") + (on ? " on" : "")} aria-current={on ? "true" : undefined}>{children}</Link>;
};
export function Sheet({ p, noun, children }: { p: ReturnType<typeof usePeek>; noun: string; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null), i = p.ids.indexOf(p.open!);
  useEffect(() => { ref.current?.querySelector<HTMLElement>(".inc-x")?.focus(); }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); p.close(); return; }
      if (e.key === "ArrowDown" && i < p.ids.length - 1) { e.preventDefault(); p.go(p.ids[i + 1]); }
      if (e.key === "ArrowUp" && i > 0) { e.preventDefault(); p.go(p.ids[i - 1]); }
      if (e.key === "Tab" && ref.current) { // focus stays in the sheet while it is open
        const f = [...ref.current.querySelectorAll<HTMLElement>("a[href],button:not([disabled]),summary")];
        if (!f.length) return;
        if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); }
        else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
      }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [p.open, i]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <>
      <div className={"inc-scrim" + (p.leaving ? " out" : "")} onClick={p.close} />
      <aside ref={ref} className={"inc-sheet" + (p.leaving ? " out" : "")} role="dialog" aria-modal="true" aria-labelledby="inc-sh-t">
        <div className="inc-sh-bar">
          <span className="note">{noun} {i + 1} of {p.ids.length}, arrow keys move</span>
          <span className="nav">
            <button type="button" className="btn sm" disabled={i <= 0} onClick={() => p.go(p.ids[i - 1])} aria-label={`Previous ${noun.toLowerCase()}`}>Prev</button>
            <button type="button" className="btn sm" disabled={i >= p.ids.length - 1} onClick={() => p.go(p.ids[i + 1])} aria-label={`Next ${noun.toLowerCase()}`}>Next</button>
            <button type="button" className="btn sm inc-x" onClick={p.close}>Close</button>
          </span>
        </div>
        <div className="inc-sh-body" key={p.open}>{children}</div>
      </aside>
    </>
  );
}

// ---------- the cause series (sheet): one line, the usual rate as a labelled hairline, hover per day ----------
function Series({ d, base, kind }: { d: Detail["series"]; base: number | null; kind: Inc["kind"] }) {
  const [hot, setHot] = useState<number | null>(null);
  if (!d.length) return <p className="note">No daily series for this cause.</p>;
  const W = 440, H = 132, L = 40, R = 8, T = 12, B = 22, span = W - L - R, step = span / Math.max(1, d.length - 1);
  const top = Math.max(...d.map((x) => x.value), base ?? 0), max = top * 1.1 || 1;
  const X = (k: number) => L + (d.length === 1 ? span / 2 : k * step), Y = (v: number) => T + (1 - v / max) * (H - T - B);
  const f = (v: number) => fmtValue(v, base), h = hot != null ? d[hot] : null;
  return (
    <figure className="inc-series">
      <figcaption className="note">{kind === "warning" ? "Rate by day" : kind === "signal" ? "Signals fired by day" : "Leads flagged by day"}{base != null ? `, usual ${fmtPct(base)} (the 4 weeks before)` : ""}</figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${d.length} days, ${f(d[0].value)} on ${dayLabel(d[0].day)} to ${f(d[d.length - 1].value)} on ${dayLabel(d[d.length - 1].day)}`}
        onMouseLeave={() => setHot(null)}>
        <line className="axis" x1={L} x2={W - R} y1={H - B} y2={H - B} />
        <text className="ax" x={L - 6} y={Y(top) + 4} textAnchor="end">{f(top)}</text>
        <text className="ax" x={L - 6} y={H - B + 4} textAnchor="end">0</text>
        {base != null && <><line className="base" x1={L} x2={W - R} y1={Y(base)} y2={Y(base)} /><text className="ax" x={W - R} y={Y(base) - 5} textAnchor="end">usual {fmtPct(base)}</text></>}
        <polyline points={d.map((x, k) => `${X(k)},${Y(x.value)}`).join(" ")} />
        {hot != null && <line className="cross" x1={X(hot)} x2={X(hot)} y1={T} y2={H - B} />}
        {d.map((x, k) => <g key={x.day} onMouseEnter={() => setHot(k)}>
          <rect className="hit" x={X(k) - step / 2} y={T} width={step} height={H - T - B} />
          {(k === hot || k === d.length - 1) && <circle cx={X(k)} cy={Y(x.value)} r="4" />}
        </g>)}
        <text className="ax" x={L} y={H - 4}>{dayLabel(d[0].day)}</text>
        <text className="ax" x={W - R} y={H - 4} textAnchor="end">{dayLabel(d[d.length - 1].day)}</text>
      </svg>
      <p className="inc-tip" aria-live="polite">{h ? <>{dayLabel(h.day)}: <b>{f(h.value)}</b>{base != null ? ` of ${fmtNum(h.n)}` : ""}</> : "Hover a day for its value."}</p>
      <details className="inc-tbl"><summary>Show as a table</summary>
        <table><thead><tr><th>Day</th><th>{base != null ? "Rate" : "Count"}</th>{base != null && <th>n</th>}</tr></thead>
          <tbody>{d.map((x) => <tr key={x.day}><td>{dayLabel(x.day)}</td><td>{f(x.value)}</td>{base != null && <td>{fmtNum(x.n)}</td>}</tr>)}</tbody></table>
      </details>
    </figure>
  );
}

// ---------- the incident sheet ----------
function IncidentBody({ id, onChanged }: { id: string; onChanged: () => void }) {
  const { data: d, error, setData } = useLoad(() => get(`/incidents/${encodeURIComponent(id)}`) as Promise<Detail>, [id]);
  const [busy, setBusy] = useState<string | null>(null), [err, setErr] = useState<string | null>(null), [all, setAll] = useState(false);
  if (error && !d) return <Problem error={error} />;
  if (!d) return <Skel />;
  const token = !!settings().token;
  const set = async (status: "acknowledged" | "resolved" | "open") => {
    setBusy(status); setErr(null);
    try { const r = await send("POST", `/incidents/${encodeURIComponent(id)}/status`, { status, by: settings().by || "portal", note: null }); setData(r.data as Detail); onChanged(); }
    catch (e: any) { setErr(`The status did not save: ${e?.detail || e?.message || "no answer from the API"}. Try again.`); }
    finally { setBusy(null); }
  };
  const leads = all ? d.leads : d.leads.slice(0, 8), live = d.status !== "resolved";
  return (
    <>
      <header className="inc-sh-h">
        <Chip s={d.status} />
        <h2 id="inc-sh-t">{causeLine(d)}</h2>
        <p className="inc-sh-usd"><b>{fmtUsd(d.usd_at_stake)}</b> pipeline at stake</p>
        <p className="note">{moneyMath(d.units, d.unit, d.usd_per_unit, d.usd_at_stake)}</p>
      </header>
      <dl className="inc-kv">
        <div><dt>Channel</dt><dd>{[channelName(d.channel) || "Signals", toolName(d.source_tool)].filter(Boolean).join(", ")}</dd></div>
        <div><dt>Owner</dt><dd>{owner(d)}{!d.owner_team && <span className="note"> (no owner in the CRM)</span>}</dd></div>
        <div><dt>First seen</dt><dd><Time iso={d.first_seen} /></dd></div>
        <div><dt>Last seen</dt><dd><Time iso={d.last_seen} /></dd></div>
        <div><dt>Affected</dt><dd>{plural(d.lead_count, "lead")}, {plural(d.accounts, "account")}</dd></div>
      </dl>
      <section>
        <h3>Do this, in order</h3>
        <ol className="inc-acts">{d.actions.map((a) => <li key={a}>{a}</li>)}</ol>
        <div className="inc-btns">
          {d.status !== "acknowledged" && live && <button type="button" className="btn" disabled={!token || !!busy} onClick={() => set("acknowledged")}>{busy === "acknowledged" ? "Saving…" : "Acknowledge"}</button>}
          {live ? <button type="button" className="btn primary" disabled={!token || !!busy} onClick={() => set("resolved")}>{busy === "resolved" ? "Saving…" : "Resolve"}</button>
            : <button type="button" className="btn" disabled={!token || !!busy} onClick={() => set("open")}>{busy === "open" ? "Saving…" : "Reopen"}</button>}
          {!token && <span className="note">Read-only demo. <Link to="/signin">Sign in</Link> to change status.</span>}
        </div>
        {err && <p className="inc-err" role="alert">{err}</p>}
        <p className="note">{d.experiment ? <Link to={`/experiments?id=${encodeURIComponent(d.experiment)}`}>Test this fix in Experiments</Link> : "No test on this fix yet."}</p>
      </section>
      <section><h3>The cause</h3><Series d={d.series} base={d.cause.base} kind={d.kind} /></section>
      <section>
        <h3>Affected leads <span className="note">{fmtNum(d.leads.length)}</span></h3>
        {d.leads.length ? <ul className="inc-leads">{leads.map((l) => (
          <li key={l.id}><Link to={`/traces/${encodeURIComponent(l.id)}`}>
            <span className="nm">{l.name || l.id}</span>
            <span className="note">{[l.company, channelName(l.funnel), nm("stage", l.current_stage === "lead" ? "entered" : l.current_stage), l.team || "Unassigned"].filter(Boolean).join(", ")}</span>
            <span className="note"><Time iso={l.start} /></span>
          </Link></li>))}</ul> : <p className="note">No lead-level rows: a tool count has no per-lead trace.</p>}
        {d.leads.length > 8 && <button type="button" className="btn sm" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${fmtNum(d.leads.length)}`}</button>}
      </section>
      <section>
        <h3>Status history</h3>
        <ol className="inc-hist">
          <li><span>Opened</span><span className="note"><Time iso={d.first_seen} />, when the cause was first seen</span></li>
          {d.history.map((h) => <li key={h.at + h.status}><span>{STATUS[h.status as Status] || h.status}</span><span className="note"><Time iso={h.at} /> by {h.by}{h.note ? `: ${h.note}` : ""}</span></li>)}
          {d.status === "regressed" && <li className="reg"><span>Regressed</span><span className="note">the cause was seen again, last <Time iso={d.last_seen} /></span></li>}
        </ol>
      </section>
    </>
  );
}

// ---------- the page ----------
const VIEWS: [string, string, (s: Status) => boolean][] = [
  ["unresolved", "Unresolved", (s) => s !== "resolved"], ["open", "Open", (s) => s === "open"], ["regressed", "Regressed", (s) => s === "regressed"],
  ["acknowledged", "Acknowledged", (s) => s === "acknowledged"], ["resolved", "Resolved", (s) => s === "resolved"], ["all", "All", () => true],
];

async function load() {
  const list = ((await get("/incidents")) as { items: Inc[] }).items;
  // shortcut: one detail call per incident for the row trend (GET /incidents has no series); fine at <= 20 incidents, add the series to the summary past that.
  const det = await Promise.allSettled(list.map((i) => get(`/incidents/${encodeURIComponent(i.id)}`) as Promise<Detail>));
  return list.map((i, k) => ({ ...i, series: det[k].status === "fulfilled" ? (det[k] as PromiseFulfilledResult<Detail>).value.series : null }));
}

export default function Incidents() {
  useEffect(() => { document.title = "Incidents, Plumb"; }, []);
  const [rev, setRev] = useState(0);
  const { data, error } = useLoad(load, [rev]);
  const p = new URLSearchParams(useLocation().search);
  const view = VIEWS.find((v) => v[0] === p.get("status")) || VIEWS[0], ch = p.get("channel"), ow = p.get("owner");
  // shortcut: filters run client-side over one GET /incidents (unpaged, a handful per workspace); pass status/channel/team to the API if it grows.
  const rows = (data || []).filter((i) => view[2](i.status) && (!ch || (i.channel || "none") === ch) && (!ow || owner(i) === ow));
  // A shared link may peek an incident the filters hide; it still opens, after the visible ones in Prev/Next order.
  const peek = usePeek("incident", [...rows, ...(data || []).filter((i) => !rows.includes(i))].map((i) => i.id));
  if (error && !data) return <Problem error={error} />;
  if (!data) return <Skel />;
  const live = data.filter((i) => i.status !== "resolved"), top = live[0];
  const chans = [...new Set(data.map((i) => i.channel || "none"))], owners = [...new Set(data.map(owner))].sort();
  const count = (f: (s: Status) => boolean) => data.filter((i) => f(i.status)).length;
  const Filter = ({ k, v, label, n }: { k: string; v: string | null; label: string; n?: number }) => (
    <Link className="chip" to={withParams({ [k]: v, peek: null })} aria-current={(p.get(k) || null) === v ? "true" : undefined}>
      {label}{n != null && <span className="n">{n}</span>}</Link>
  );
  return (
    <div className="inc">
      <div className="head"><div>
        <h1>Incidents</h1>
        <p className="sub inc-lede">{top
          ? <>{plural(live.length, "unresolved incident")} put <b>{fmtUsd(live.reduce((n, i) => n + i.usd_at_stake, 0))}</b> pipeline at stake. Start with <PeekLink id={`incident:${top.id}`}>{top.title.replace(/\.$/, "")}</PeekLink> ({fmtUsd(top.usd_at_stake)}, {owner(top)}).</>
          : "Nothing is broken right now: every incident is resolved."}</p>
      </div><Link className="btn" to="/opportunities">Chronic leaks: Opportunities</Link></div>

      <div className="inc-filters" role="group" aria-label="Filter incidents">
        <div className="filters" role="group" aria-label="Status">{VIEWS.map(([k, label, f]) => <Filter key={k} k="status" v={k === "unresolved" ? null : k} label={label} n={count(f)} />)}</div>
        <div className="filters" role="group" aria-label="Channel"><Filter k="channel" v={null} label="Every channel" />{chans.map((c) => <Filter key={c} k="channel" v={c} label={c === "none" ? "Signals" : channelName(c)!} />)}</div>
        <div className="filters" role="group" aria-label="Owner"><Filter k="owner" v={null} label="Every owner" />{owners.map((o) => <Filter key={o} k="owner" v={o} label={o} />)}</div>
      </div>

      <section className="sheet inc-list" aria-label="Incidents">
        {rows.length ? <ol>{rows.map((i) => (
          <li key={i.id}>
            <PeekLink id={`incident:${i.id}`} className={"inc-row " + i.status} label={`${STATUS[i.status]}, ${owner(i)}: ${causeLine(i)} ${fmtUsd(i.usd_at_stake)} at stake. Open details`}>
              <span className="inc-main">
                <span className="inc-cause">{causeLine(i)}</span>
                <span className="inc-meta">{[channelName(i.channel) || "Signals", toolName(i.source_tool)].filter(Boolean).join(", ")}
                  <span className="sep">first seen <Time iso={i.first_seen} />, last seen <Time iso={i.last_seen} /></span></span>
                <span className="inc-do"><span className="k">Next</span>{i.actions[0]}</span>
              </span>
              <span className="inc-trend">{i.series ? <Spark d={i.series} base={i.cause.base} /> : <span className="inc-spark none">no series</span>}</span>
              <span className="inc-usd" title={moneyMath(i.units, i.unit, i.usd_per_unit, i.usd_at_stake)}><b>{fmtUsd(i.usd_at_stake)}</b><span className="note">at stake</span></span>
              <span className={"inc-owner" + (i.owner_team ? "" : " none")}>{owner(i)}</span>
              <span className="inc-stc"><Chip s={i.status} /></span>
            </PeekLink>
          </li>))}</ol>
          : <p className="empty inc-empty">No incidents match these filters. <Link to="/incidents">Clear the filters</Link>.</p>}
      </section>
      {peek.open && <Sheet p={peek} noun="Incident"><IncidentBody id={peek.open} onChanged={() => setRev((r) => r + 1)} /></Sheet>}
    </div>
  );
}

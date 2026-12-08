// Trace view: one lead's (or account's, or deal's) journey. Header (the account's open incident and $ first, then
// stats, grade chips, alerts), this lead over its project's cohort lane, then
// the 30/70 split: span tree in time order (gap bars, grade and alert marks) and the selected span's detail.
// Deep links: /traces/<id>?observation=<span>&tab=preview|metadata|grades. Port of app/js/trace.js.
import { useEffect, useRef, type ReactNode } from "react";
import { Link, Navigate, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { motion } from "motion/react";
import { api, getAll } from "../lib/api.js";
import { nm, prose, exact, dur, secs, money, withParams, pager, grade, REJECTED } from "../lib/ui.js";
import { fmtUsd } from "../lib/money";
import { accountOf } from "../lib/accounts.ts";
import { allAccounts } from "../lib/accounts.load.ts";
import { lead, lanes, quant } from "../lib/charts.js";
import { Chart, Html, Limits, Problem, Skel, Time, useLoad } from "../shell";
import { EASE, Stagger, StaggerItem } from "../motion";
import { DsAdd } from "../components/DsAdd";
import { GrowthHead } from "../components/GrowthHead";
import { toolName } from "./Incidents";
import { traceGrowth } from "../lib/growth";
import "../accounts.css";

const TABS = [["preview", "Preview"], ["metadata", "Metadata"], ["grades", "Grades"]];
type Span = any;
// a source tool's plain name: the trace names (segment -> Product), else the incident names (google-ads -> Google Ads)
const srcName = (s: string | null) => (!s ? undefined : nm("source", s) !== s ? nm("source", s) : toolName(s) ?? s);

function flatten(root: Span) {
  const out: Span[] = [];
  // The rejected first-email-speed grader (ui.js REJECTED) never shows, even where an older API still returns it.
  const walk = (n: Span, d: number) => { out.push({ ...n, depth: d, feedback: n.feedback.filter((f: any) => !REJECTED.has(f.evaluator)) }); n.children.forEach((c: Span) => walk(c, d + 1)); };
  root.children.forEach((c: Span) => walk(c, 0));
  return out;
}

// Plain words for the step's source: a model call reads "AI step" (no internal "LLM" on the first screen).
const src = (s: Span) => (s.run_type === "llm" ? "AI step" : nm("source", s.source));
const None = () => <span className="note">none</span>;
const Val = ({ x }: { x: unknown }) => x && typeof x === "object" ? <pre>{JSON.stringify(x, null, 2)}</pre> : x == null ? <None /> : <span className="pre">{String(x)}</span>;
const Kv = ({ o }: { o: Record<string, unknown> }) => { const e = Object.entries(o); return e.length ? <dl className="kv">{e.map(([k, x]) => <Pair key={k} k={k}><Val x={x} /></Pair>)}</dl> : <p className="note">Empty</p>; };
const Pair = ({ k, children }: { k: string; children: ReactNode }) => <><dt>{k}</dt><dd>{children}</dd></>;

function Preview({ s }: { s: Span }) {
  const o = s.outputs, i = s.inputs;
  if (s.run_type === "llm") return <><h4>Input</h4><Kv o={i} /><h4>Output</h4>{o.status === "error" && <p className="errline">Error: {o.error}</p>}{o.output != null && <pre>{o.output}</pre>}
    <dl className="kv"><Pair k="tokens_in">{o.tokens_in}</Pair><Pair k="tokens_out">{o.tokens_out}</Pair><Pair k="latency">{secs(o.latency_ms / 1000)}</Pair><Pair k="cost_usd">{money(o.cost_usd)}</Pair>{o.byok && <Pair k="byok">{o.byok.provider} {o.byok.model}</Pair>}</dl></>;
  if (s.run_type === "call") return <><h4>Call</h4><p>{o.text}</p><p className="note">{secs(o.duration_s)} long</p><h4>Excerpts</h4><dl className="kv">{o.excerpts.map((x: any, n: number) => <Pair key={n} k={`${secs(x.at_s)} ${x.speaker}`}>{x.text}</Pair>)}</dl></>;
  return <>{Object.keys(i).length > 0 && <><h4>Input</h4><Kv o={i} /></>}<h4>Output</h4><Kv o={o} /></>;
}
function Metadata({ s }: { s: Span }) {
  const rows: [string, unknown][] = [["id", s.id], ["parent_id", s.parent_id], ["trace_id", s.trace_id], ["run_type", s.run_type], ["source", s.source], ["by", s.by], ["status", s.status],
    ["start", `${s.start} (${exact(s.start)})`], ["end", s.end], ["duration", secs(s.duration_s)], ["time_from", s.time_from === "observed_at" ? "observed_at: the source gave no time, start is when we saw it" : "occurred_at"],
    ["source_record", s.source_record ? `${s.source_record.system} ${s.source_record.ref}` : null], ["tokens", s.tokens], ["cost_usd", money(s.cost_usd)]];
  return <dl className="kv">{rows.map(([k, v]) => <Pair key={k} k={k}>{v == null ? <None /> : String(v)}</Pair>)}</dl>;
}
function Grades({ s }: { s: Span }) {
  if (!s.feedback.length && !s.alerts.length) return <p className="note">No evaluator graded this span and no monitor fired on it. Evaluators grade the step they target; see Evaluators for which steps those are.</p>;
  return <>{s.feedback.length > 0 && <table className="list"><thead><tr><th scope="col">Evaluator</th><th scope="col">Result</th><th scope="col">Why</th><th scope="col">Graded by</th><th scope="col">Your label</th><th scope="col">When</th></tr></thead><tbody>{s.feedback.map((f: any, n: number) => <tr key={n}>
    <td><Link to={`/evaluators?name=${encodeURIComponent(f.evaluator)}`}>{nm("evaluator", f.evaluator)}</Link> <span className="mono">v{f.version}</span></td><td><Html as="span" html={grade(f)} /></td><td>{f.rationale}</td>
    <td>{f.judge ? <span className="mono">{f.judge.provider} {f.judge.model}, {f.judge.prompt_id} {f.judge.prompt_version}</span> : "Code check"}</td>
    <td>{f.label ? <>{f.label.right ? "Right" : "Wrong"} <span className="note">by {f.label.by}</span></> : f.in_queue ? <Link to="/annotation">In the queue</Link> : <span className="note">None</span>}</td><td><Time iso={f.at} /></td></tr>)}</tbody></table>}
    {s.alerts.map((a: any, n: number) => <p key={n} className="alert">{nm("monitor", a.monitor)} fired <Time iso={a.fired_at} />: <Html as="span" html={prose(a.reason)} /> <span className="mono">{a.monitor} v{a.version}</span></p>)}</>;
}
function Detail({ s, tab, pick }: { s: Span; tab: string; pick: (patch: Record<string, string | null>) => void }) {
  const i = s.inputs, model = s.run_type === "llm" ? `${i.provider} ${i.model}, prompt ${i.prompt_id} ${i.prompt_version}` : "";
  return <>
    <h3>{nm("span", s.name)}{s.status === "error" && <> <span className="flag">Error</span></>}</h3>
    <div className="meta"><Time iso={s.start} /><span>{src(s) || "No source"}{s.source_record && <> record <span className="mono srcref" title={`The record this span came from in ${s.source_record.system}`}>{s.source_record.ref}</span></>}</span>{s.by && <span>by {s.by.split("@")[0]}</span>}{s.duration_s ? <span><b>{secs(s.duration_s)}</b></span> : null}{s.tokens ? <span><b>{s.tokens}</b> tokens</span> : null}{s.cost_usd ? <span><b>{money(s.cost_usd)}</b></span> : null}{model && <span>{model}</span>}</div>
    {s.feedback.length > 0 && <Html className="grades" html={s.feedback.map(grade).join("")} />}
    <div className="tabs" role="tablist">{TABS.map(([k, l]) => <a key={k} role="tab" href={withParams({ tab: k === "preview" ? null : k })} aria-selected={k === tab} data-tab={k}
      onClick={(e) => { if (e.metaKey || e.ctrlKey) return; e.preventDefault(); pick({ tab: k === "preview" ? null : k }); }}>{l}{k === "grades" ? " " + (s.feedback.length + s.alerts.length) : ""}</a>)}</div>
    <div role="tabpanel">{tab === "metadata" ? <Metadata s={s} /> : tab === "grades" ? <Grades s={s} /> : <Preview s={s} />}</div>
    {s.run_type === "llm" && s.trace_id && <p><Link className="btn" to={`/playground?trace=${encodeURIComponent(s.trace_id)}`}>Re-run this lead in the Playground</Link></p>}
    <DsAdd key={s.id} spanId={s.id} />
  </>;
}

export default function Trace() {
  const { id } = useParams();
  const [p] = useSearchParams();
  const navigate = useNavigate();
  const kbd = useRef(false), box = useRef<HTMLElement>(null);
  useEffect(() => { document.title = "Trace, Plumb"; }, []);
  const d = useLoad(async () => {
    const r = await api.trace(id!);
    // peers: the leads from this lead's source tool, which the growth head compares it with (an unknown source has none)
    const [cohort, acc, peers] = await Promise.all([getAll("/traces", { project: r.trace.project }).then((x: any[]) => x.map(lead)), allAccounts().catch(() => null),
      r.trace.source_tool ? getAll("/traces", { source_tool: r.trace.source_tool }).catch(() => []) : Promise.resolve([])]);
    const spans = flatten(r.root);
    const byTime = [...spans].sort((a, b) => a.start.localeCompare(b.start));
    const gapH: Record<string, number> = Object.fromEntries(byTime.map((s, n) => [s.id, n ? (+new Date(s.start) - +new Date(byTime[n - 1].start)) / 36e5 : 0]));
    return { r, cohort, spans, gapH, maxGap: Math.max(...Object.values(gapH), 1 / 60), acct: acc && accountOf(acc.items, r.trace), demo: acc?.from === "sample", peers };
  }, [id]);
  // On first draw, scroll the span list so the selected span is in view.
  useEffect(() => {
    const on = box.current?.querySelector<HTMLElement>('.stop[aria-current="true"]'), b = box.current;
    if (on && b && on.offsetTop + on.offsetHeight > b.clientHeight) b.scrollTop = on.offsetTop - b.clientHeight / 2;
  }, [!!d.data]);
  if (!id) return <Navigate to="/traces" replace />;
  if (d.error) return <Problem error={d.error} />;
  if (!d.data) return <Skel />;
  const { r, cohort, spans, gapH, maxGap, acct, demo, peers } = d.data, t = r.trace, me = lead(t);
  const sel = spans.find((s) => s.id === p.get("observation")) || spans.find((s) => s.run_type === "llm") || spans[0];
  const tab = TABS.some(([k]) => k === p.get("tab")) ? p.get("tab")! : "preview";
  const title = spans.find((s) => s.run_type === "badge_scan")?.outputs?.title;
  const alerts = spans.flatMap((s) => s.alerts);
  const byEv: Record<string, boolean[]> = {};
  for (const f of spans.flatMap((s) => s.feedback)) (byEv[f.evaluator] ||= []).push(f.passed);
  const median = (k: string) => quant(cohort.map((x: any) => x.stages[k]).filter((v: any) => v != null), 0.5);
  // the head's yardstick when no 5 leads from the same source moved on: the project's median time to the next milestone
  const ms: "reply" | "meeting" = me.stages.reply == null ? "reply" : "meeting", typ = median(ms);

  // Spans paginate in the URL like every list (10 a page); a page that does not hold the selected span still links to it.
  const per = Math.min(100, +(p.get("srows") || 0) || 10), pages = Math.max(1, Math.ceil(spans.length / per));
  const cur = p.get("spage") ? Math.min(pages, Math.max(1, +p.get("spage")!)) : Math.floor(spans.indexOf(sel) / per) + 1;
  const slice = spans.slice((cur - 1) * per, cur * per);
  // Selecting a span or tab rewrites the URL in place (deep link, no history entry) and redraws the detail pane.
  const pick = (patch: Record<string, string | null>, key = false) => { kbd.current = key; navigate(withParams(patch), { replace: true, preventScrollReset: true }); };
  // Arrow keys move through the list, like the Langfuse and LangSmith trees; no animation on keyboard moves.
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const a = (e.target as Element).closest(".stop"), n = (e.key === "ArrowDown" ? a?.nextElementSibling : a?.previousElementSibling) as HTMLElement | null;
    if (!n) return;
    e.preventDefault(); n.focus(); pick({ observation: n.dataset.id! }, true);
  };

  return (
    <Stagger>
      <StaggerItem className="crumbs"><Link to="/traces">Accounts</Link>{acct && acct.id !== t.id && <> / <Link to={demo ? `/traces?q=${encodeURIComponent(acct.account)}` : `/traces/${encodeURIComponent(acct.id)}`}>{acct.name}</Link></>} / {t.name}</StaggerItem>
      {/* the headline is why this lead stalled; the lead's name moves into the line under it (and stays in the crumbs) */}
      <StaggerItem className="head"><div><GrowthHead title={t.name} of={(ch) => traceGrowth(ch, t, peers, { src: srcName(t.source_tool), stage: (k) => nm("stage", k), typical: typ == null ? undefined : { stage: ms, hours: typ } })}>
        <p className="sub"><b>{t.name}</b>, {title ? title + " at " : ""}{t.company || "No company"}{t.rating ? ", rated " + t.rating + " at the booth" : ""}</p>
        {/* The outcome first: the account's open incident and its $ (briefs/HANDOFF.md 22:48 item 4). */}
        <p className="tr-stake">{t.deal
          ? <>This deal: <b>{t.deal.amount != null ? fmtUsd(t.deal.amount) : "no amount"}</b>, {t.outcome === "won" ? "won" : t.outcome === "lost" ? `lost: ${t.deal.lost_reason || "no reason given"}` : "open"}.{" "}</>
          : acct && <>{acct.name}: <b>{acct.deals ? fmtUsd(acct.pipeline_usd) : "no deal yet"}</b>{acct.deals ? " pipeline" : ""}{acct.deal_outcome === "lost" ? `, lost: ${acct.lost_reason}` : acct.deal_outcome === "won" ? `, ${fmtUsd(acct.won_usd)} won` : ""}.{" "}</>}
          {acct ? (acct.incident ? <>Part of <Link to={`/traces?peek=incident:${encodeURIComponent(acct.incident.id)}`}>{acct.incident.title.replace(/\.$/, "")}</Link>, <b className="late">{fmtUsd(acct.incident.usd_at_stake)}</b> at stake.</> : "In no open incident.")
            : !t.deal && "No account on file for this lead."}
          {acct && demo && <span className="note"> Account from demo data.</span>}</p></GrowthHead>
        <details className="tr-run"><summary>Run details</summary><div className="meta">Entered <Time iso={t.start} /><span><b>{spans.length}</b> spans</span><span><b>{t.llm_calls}</b> LLM calls</span><span><b>{t.tokens}</b> tokens</span><span><b>{money(t.cost_usd)}</b></span>{t.error_count ? <span className="err"><b>{t.error_count}</b> errors</span> : null}<span>Outcome: <b>{nm("outcome", t.outcome)}</b></span> <span className="mono">{t.id}</span></div></details></div></StaggerItem>
      <StaggerItem>
        <div className="grades">{Object.keys(byEv).length ? Object.entries(byEv).map(([e, v]) => <span key={e} className={"grade" + (v.every(Boolean) ? "" : " bad")}>{nm("evaluator", e)}: {v.filter(Boolean).length}/{v.length}</span>) : <span className="note">No grades on this lead yet</span>}</div>
        {alerts.map((a: any, n: number) => <div key={n} className="alert"><a href={withParams({ observation: a.span_id })} onClick={(e) => { e.preventDefault(); pick({ observation: a.span_id }); }}>{nm("monitor", a.monitor)}</a> fired <Time iso={a.fired_at} /> <span className="mono">{a.monitor} v{a.version}</span></div>)}
        {r.truncated && <p className="alert">This trace has more than 1000 spans; the rest are cut.</p>}
      </StaggerItem>
      <StaggerItem as="section" className="sheet tt-sec" aria-labelledby="h-me"><h2 id="h-me">{t.name} against the {cohort.length} leads of {nm("project", t.project)}</h2>
        <Chart draw={(W) => lanes([["all", "All " + nm("project", t.project), cohort]], { me, W } as any)} />
        <p className="note">Red: this lead, flat where it waits. Bold line: a typical lead of the project, each leg at its median time. Band: each leg's middle half.</p>
        <div className="meta">{["reply", "meeting"].map((k) => { const m = median(k), mine = me.stages[k];
          return m == null ? null : <span key={k}>{nm("stage", k)}: <b className={mine != null && mine > m ? "hrs late" : ""}>{mine == null ? "not yet" : dur(mine)}</b> vs project median {dur(m)}</span>; })}</div></StaggerItem>
      <StaggerItem className="split">
        <nav className="tt2" aria-label="Spans in time order" ref={box}><div className="tb"><span>Time</span><span>{spans.length} spans</span><span>Wait</span></div>
          <div className="stops" onKeyDown={onKey}>{slice.map((s) => { const g = gapH[s.id], bad = s.feedback.filter((f: any) => !f.passed);
            return <a key={s.id} className="stop" href={withParams({ observation: s.id })} data-id={s.id} aria-current={s.id === sel.id} style={{ "--d": s.depth } as React.CSSProperties}
              onClick={(e) => { if (e.metaKey || e.ctrlKey) return; e.preventDefault(); e.currentTarget.focus(); pick({ observation: s.id }); }}>
              <time className="clock" dateTime={s.start} title={exact(s.start)}>{s.start.slice(11, 16)}<br />{new Date(s.start).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}</time>
              <span className="nmw"><span className="nm">{nm("span", s.name)}</span><span className="src">{src(s) || s.run_type}{s.run_type === "llm" ? ", " + secs(s.duration_s) : ""}{s.cost_usd ? ", " + money(s.cost_usd) : ""}{s.status === "error" && <>, <b className="err">error</b></>}{bad.length ? <>, <b className="err">{bad.length} failed</b></> : s.feedback.length ? `, ${s.feedback.length} passed` : ""}{s.alerts.length > 0 && <>, <b className="err">alert</b></>}</span></span>
              <span className={"gap" + (g > 24 ? " late" : "")}>{g < 0.02 ? "same time" : "+" + dur(g)}<i style={{ width: Math.max(2, (g / maxGap) * 64) + "px" }}></i></span></a>; })}</div>
          {(pages > 1 || spans.length > 10) && <Html html={pager({ page: cur, page_size: per, total: spans.length, total_pages: pages }, { prefix: "s", options: [10, 50, 100] })} />}</nav>
        <section className="detail" aria-live="polite">
          {/* A clicked span or tab fades in (150 ms); arrow-key moves swap at once. */}
          <motion.div key={sel.id + tab} initial={kbd.current ? false : { opacity: 0 }} animate={{ opacity: 1, transition: { duration: 0.15, ease: EASE } }}>
            <Detail s={sel} tab={tab} pick={pick} />
          </motion.div>
        </section>
      </StaggerItem>
      <Limits />
    </Stagger>
  );
}

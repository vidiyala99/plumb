// Overview: the whole loop on one screen (briefs/overview-first-page.md, briefs/channel-funnels.md, world B in
// briefs/app-world.md). The one action by $, then money flowing from each tool into each channel, signals and early
// warnings, agents testing fixes, what the system learned. Every $ comes from one Model (lib/money.ts, read through
// lib/model.ts: GET /channels, the fixture if it does not answer), so one problem shows one figure everywhere.
// Leads, experiments, playground, evaluators and annotation are live API. Every item peeks into one side sheet
// (?peek=kind:key, Back closes it).
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useReducedMotion } from "motion/react";
import { api } from "../lib/api.js";
import { evName, pct, withParams } from "../lib/ui.js";
import { fmtNum, fmtPct, fmtUsd as usd, issueMath, type Channel, type Drill, type Model, type Source } from "../lib/money.ts";
import { xpView } from "./evaluators.logic.ts";
import { loadModel } from "../lib/model.ts";
import { useLoad, Problem, Skel, Time } from "../shell";
import "../overview.css";

async function load() {
  const [m, exps, evs, queues, runs] = await Promise.all([loadModel(), api.experiments({ page_size: 100 }), api.evaluators({ page_size: 100 }), api.queues(), api.playgroundRuns()]);
  return { m, exps: exps.items, evs: evs.items, queue: queues.items[0], runs: runs.items };
}
type D = Awaited<ReturnType<typeof load>>;

const SETTINGS: Record<Source["status"], string> = { connected: "/sources#hubspot", via_agent: "/sources#crm", not_connected: "/sources#hubspot" };
const HOW: Record<Source["status"], string> = { connected: "Connected", via_agent: "Via your agent", not_connected: "Not connected" };
const STATUS: Record<Channel["status"], string> = { nodata: "No data yet", leaking: "Leaking", warning: "At risk", watch: "Watch", healthy: "Healthy" };
const order = (m: Model): Record<string, string[]> => ({ source: m.sources.map((s) => s.key), channel: m.channels.map((c) => c.key), signal: m.signals.map((s) => s.key), warning: m.warnings.map((w) => w.id) });
// A channel's one action: its top issue, else its leak's drill, else its leads.
const channelAction = (c: Channel) => c.status === "nodata" ? { label: "Connect", href: "/sources" } : c.issue ? { label: c.issue.title, href: c.issue.drill.href }
  : c.leak ? { label: c.leak.drill.label, href: c.leak.drill.href } : { label: `Open the ${c.label} leads`, href: c.drill.href };

// ---------- small pieces ----------
const PeekLink = ({ id, className, children, label }: { id: string; className?: string; children: ReactNode; label?: string }) => {
  const on = new URLSearchParams(useLocation().search).get("peek") === id;
  return <Link to={withParams({ peek: id })} state={{ peek: true }} data-peek={id} aria-label={label} className={(className || "") + (on ? " ov-on" : "")} aria-current={on ? "true" : undefined}>{children}</Link>;
};

// One row for every list on the page (signals, warnings, experiments, to-dos, graders): title and a metadata line on
// the left, one value on the right, an optional bar or action. Hover, focus and the stacked phone layout live in CSS.
function Row({ to, peek, title, meta, value, tone, bar, cta }: { to?: string; peek?: string; title: ReactNode; meta?: ReactNode; value?: ReactNode; tone?: "late" | "up"; bar?: { w: number; hot?: boolean }; cta?: string }) {
  const body = (
    <>
      <span className="r-main"><span className="r-t">{title}</span>{meta && <span className="r-m">{meta}</span>}</span>
      {bar && <span className={"r-bar" + (bar.hot ? " hot" : "")} aria-hidden="true"><i style={{ ["--w" as string]: `${Math.max(2, bar.w * 100)}%` }} /></span>}
      {value != null && <span className={"r-v" + (tone ? " " + tone : "")}>{value}</span>}
      {cta && <span className="r-go">{cta}</span>}
    </>
  );
  return <li>{peek ? <PeekLink id={peek} className="lrow">{body}</PeekLink> : <Link className="lrow" to={to!}>{body}</Link>}</li>;
}

// Adds .in once the block scrolls into view: the block rises in and its bars and ribbons draw then, once.
function Reveal({ className, children, ...rest }: { className: string; children: ReactNode; "aria-labelledby"?: string; "aria-label"?: string }) {
  const ref = useRef<HTMLElement>(null), reduce = useReducedMotion();
  useEffect(() => {
    const el = ref.current!;
    if (reduce || !("IntersectionObserver" in window)) { el.classList.add("in"); return; }
    const io = new IntersectionObserver(([e]) => { if (e.isIntersecting) { el.classList.add("in"); io.disconnect(); } }, { rootMargin: "0px 0px -8% 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, [reduce]);
  return <section ref={ref} className={className + " ov-rv"} {...rest}>{children}</section>;
}

// Stage bars: height is the share kept from the step before (the first is 100%), so the leak is the short red bar.
// Below 600px the same list renders as rows (stage, count, a horizontal bar, the %) so the red step is never off-screen.
function Strip({ c }: { c: Channel }) {
  return (
    <ol className="ov-strip" aria-label={`${c.label} funnel, share kept from the step before`}>
      {c.stages.map((s, i) => {
        const prev = c.stages[i - 1], r = prev ? s.conv ?? 0 : 1, leak = !!(prev && c.leak && prev.label === c.leak.from && s.label === c.leak.to && c.status === "leaking");
        return (
          <li key={s.key}>
            <Link to={leak ? c.leak!.drill.href : c.drill.href} className={"ov-bar" + (leak ? " leak" : "") + (s.caveat ? " soft" : "")}
              style={{ ["--d" as string]: `${i * 35}ms`, ["--r" as string]: `${Math.max(4, r * 100)}%` }}
              aria-label={`${s.label}${s.caveat ? ` (${s.caveat})` : ""} ${fmtNum(s.n)}${prev && s.conv != null ? `, ${Math.round(r * 100)}% of ${prev.label}` : ""}${leak ? ", worst leak" : ""}. Open leads`}>
              <span className="cv">{prev && s.conv != null ? (r < 0.01 ? "<1%" : Math.round(r * 100) + "%") : ""}</span>
              <span className="col"><i /></span>
              <b>{fmtNum(s.n)}</b><span className="sn" title={s.caveat || undefined}>{s.label}{s.caveat ? "*" : ""}</span>
            </Link>
          </li>
        );
      })}
    </ol>
  );
}

function Sentence({ c }: { c: Channel }) {
  const l = c.leak;
  if (c.status === "nodata") return <>No rows from {c.tools.join(", ")} yet.</>;
  if (!l) return <>No funnel step to compare yet.</>;
  if (c.status === "healthy" || c.status === "warning" && !l.significant && l.rate >= l.base * 0.95) return <>Funnel on its usual rate: {l.from} to {l.to} at {fmtPct(l.rate)}, usually {fmtPct(l.base)} (4-week baseline).</>;
  if (!l.significant) return <>{l.from} to {l.to} at {fmtPct(l.rate)}, usually {fmtPct(l.base)}. {l.note}.</>;
  return <><span className="late">{l.from} to {l.to} dropped to {fmtPct(l.rate)}</span> (usually {fmtPct(l.base)}, 4-week): about {fmtNum(l.meetings)} meetings.</>;
}

// ---------- blocks ----------
function DoNow({ m }: { m: Model }) {
  const a = m.issues[0], next = m.issues.slice(1, 4).filter((x) => x.usd > 0);
  if (!a) return null;
  const ch = m.channels.find((c) => c.key === a.channel);
  return (
    <section className="ov-now" aria-labelledby="ov-h-now">
      <div className="lead">
        <h2 id="ov-h-now" className="ov-h">Do this now</h2>
        <p className="act">{a.title}</p>
        <p className="why"><b className="late">{usd(a.usd)} pipeline at stake</b>{ch ? <> in {ch.label}</> : null}: {a.behind}.{a.behind.includes("×") ? null : <> <span className="mu">{issueMath(a)}.</span></>}</p>
        <div className="btns">
          <Link className="btn primary" to={a.drill.href}>Open the leads</Link>
          {a.replay && <Link className="btn" to={`/experiments?id=${a.replay}`}>See the test</Link>}
        </div>
      </div>
      {next.length > 0 && <div className="ov-then">
        <h3 className="ov-sh">Next up</h3>
        <ol aria-label="Next by dollars">{next.map((x) => (
          <li key={x.id}><Link to={x.drill.href}><span>{x.title}</span><b>{usd(x.usd)}</b></Link></li>
        ))}</ol>
      </div>}
    </section>
  );
}

function ChannelCard({ c, worst, hot, setHot }: { c: Channel; worst: boolean; hot: string | null; setHot: (k: string | null) => void }) {
  const act = channelAction(c);
  return (
    <article className={"ov-card " + c.status + (hot === c.key ? " hot" : "") + (worst ? " ov-top" : "")} data-node={`channel:${c.key}`}
      onMouseEnter={() => setHot(c.key)} onMouseLeave={() => setHot(null)} onFocus={() => setHot(c.key)} onBlur={() => setHot(null)}>
      <header>
        <PeekLink id={`channel:${c.key}`} className="ov-cname">{c.label}</PeekLink>
        <span className={"ov-chip " + c.status}>{STATUS[c.status]}</span>
        <span className="from">from {c.tools.join(", ")}</span>
      </header>
      {c.status !== "nodata" && <><p className={"ov-stl" + (c.issue ? " late" : "")}>{c.statusLine}</p><Strip c={c} /></>}
      <PeekLink id={`channel:${c.key}`} className="ov-anchor" label={`${c.label}: ${usd(c.pipeline)} pipeline. Open summary`}>
        <span className="big">{usd(c.pipeline)}</span>
        <span className="lbl">total pipeline</span>
        <span className="sub2">{usd(c.won)} won, {fmtNum(c.meetings)} meetings{c.spend ? <>, {usd(c.spend)} spend{c.meetings ? `, ${usd(c.spend / c.meetings)} per meeting` : ""}</> : null}</span>
      </PeekLink>
      <footer>
        <p className="read"><Sentence c={c} />{c.issue && c.issue.id.startsWith("warn") ? <> {c.issue.behind}.</> : null}</p>
        <Link className={"ov-act" + (worst ? "" : " quiet")} to={act.href}>{act.label}{c.issue ? <b>{usd(c.issue.usd)}</b> : null}</Link>
      </footer>
    </article>
  );
}

function Sources({ m }: { m: Model }) {
  return (
    <div className="ov-tiles">
      {m.sources.map((s) => (
        <PeekLink key={s.key} id={`source:${s.key}`} className={"ov-tile " + s.status}>
          <span data-node={`source:${s.key}`} className="ov-node" aria-hidden="true" />
          <b className="nm">{s.tool}</b>
          <span className="fd">{s.feeds}</span>
          <span className="ov-st"><i className={"ov-sdot " + s.status} aria-hidden="true" />{HOW[s.status]}
            {s.status === "not_connected" ? <span className="ov-connect">Connect</span> : s.rows != null ? <span className="rw"><b>{fmtNum(s.rows)}</b> rows</span> : null}</span>
        </PeekLink>
      ))}
    </div>
  );
}

// The signature move: money flows from each tool into each channel. Ribbons are drawn between the measured tile and
// card positions, width by the dollars that source carries into that channel; hovering a card or tile lights its path.
function Flow({ m }: { m: Model }) {
  const [hot, setHot] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null), [paths, setPaths] = useState<{ id: string; d: string; w: number; s: string; c: string }[]>([]);
  useLayoutEffect(() => {
    const el = box.current!;
    const calc = () => {
      if (getComputedStyle(el).getPropertyValue("--flow").trim() === "off") return setPaths([]);
      const b = el.getBoundingClientRect(), max = Math.max(1, ...m.channels.map((c) => c.pipeline)), into: Record<string, number> = {}, out: typeof paths = [];
      for (const s of m.sources) for (const x of s.channels) {
        const a = el.querySelector(`[data-node="source:${s.key}"]`)?.parentElement?.getBoundingClientRect(), z = el.querySelector(`[data-node="channel:${x.channel}"]`)?.getBoundingClientRect();
        if (!a || !z) continue;
        const k = (into[x.channel] = (into[x.channel] || 0) + 1) - 1, c = m.channels.find((y) => y.key === x.channel)!;
        const x1 = a.right - b.left, y1 = a.top + a.height / 2 - b.top, x2 = z.left - b.left, y2 = z.top + 34 + k * 10 - b.top, mid = (x1 + x2) / 2;
        out.push({ id: `${s.key}-${x.channel}`, s: s.key, c: x.channel, w: 1.5 + (12 * x.share * c.pipeline) / max, d: `M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}` });
      }
      setPaths(out);
    };
    calc();
    const ro = new ResizeObserver(calc); ro.observe(el);
    return () => ro.disconnect();
  }, [m]);
  const lit = (p: { s: string; c: string }) => hot && (hot === p.c || hot === "src:" + p.s);
  const worst = m.channels.filter((c) => c.issue).sort((a, b) => b.issue!.usd - a.issue!.usd)[0]?.key;
  return (
    <Reveal className="ov-flow" aria-label="Sources and channels">
      <div className="ov-flow-in" ref={box}>
        <div className="ov-flow-src" onMouseOver={(e) => { const k = (e.target as HTMLElement).closest("[data-peek]")?.getAttribute("data-peek"); setHot(k?.startsWith("source:") ? "src:" + k.slice(7) : null); }} onMouseLeave={() => setHot(null)}>
          <h2 className="ov-h">Sources</h2>
          <Sources m={m} />
        </div>
        <svg className={"ov-ribbons" + (hot ? " dim" : "")} aria-hidden="true">
          {paths.map((p, i) => <path key={p.id} d={p.d} pathLength={1} className={lit(p) ? "lit" : ""} style={{ strokeWidth: p.w, ["--d" as string]: `${200 + i * 50}ms` }} />)}
        </svg>
        <div className="ov-flow-ch">
          <h2 className="ov-h">Channels<span className="tot">{usd(m.total.pipeline)} pipeline, {usd(m.total.won)} won</span></h2>
          {[...m.channels].sort((a, b) => (b.issue?.usd ?? 0) - (a.issue?.usd ?? 0)).map((c) => <ChannelCard key={c.key} c={c} worst={c.key === worst} hot={hot} setHot={setHot} />)}
        </div>
      </div>
    </Reveal>
  );
}

function LeadList({ t, n = 5 }: { t: Drill; n?: number }) {
  const { data, error } = useLoad(() => api.traces({ page_size: n, sort: "-start", ...t.api }), [t.href]);
  if (error) return <p className="note">Leads did not load: {String((error as Error).message)}</p>;
  if (!data) return <p className="note">Loading leads</p>;
  return (
    <>
      <ul className="ov-leads">{data.items.map((x: any) => (
        <li key={x.id}><Link to={`/traces/${encodeURIComponent(x.id)}?project=${encodeURIComponent(x.project || t.api.project || "")}`}><b>{x.name}</b><span>{x.company}</span></Link></li>
      ))}</ul>
      {!data.items.length && <p className="note">No leads match yet.</p>}
      <Link className="btn" to={t.href}>Open all {data.total} leads</Link>
    </>
  );
}

// HANDOFF 22:47 decision 1: a signal without enough evidence shows no $, only how far it is from being called.
const watching = (s: Model["signals"][number]) => s.needed === null ? `not enough evidence yet: ${fmtNum(s.n)} acted on, no lift so far`
  : `not enough evidence yet: ${fmtNum(s.n)} acted on, needs ${fmtNum(s.needed)}`;

function Signals({ m }: { m: Model }) {
  const max = Math.max(1, ...m.signals.map((s) => s.usd ?? 0));
  return (
    <Reveal className="ov-blk ov-c7" aria-labelledby="ov-h-sig">
      <h2 id="ov-h-sig" className="ov-h">Signals nobody acted on</h2>
      <ul className="lrows">{m.signals.map((s) => (
        <Row key={s.key} peek={`signal:${s.key}`} title={<>{s.label} <span className="mu">{s.tool}</span></>}
          meta={<>{fmtNum(s.untouched)} untouched{s.usd === null ? <>, {watching(s)}</> : <>, {fmtNum(s.units)} deals × {usd(s.usdPerUnit)}</>}</>}
          bar={{ w: (s.usd ?? 0) / max, hot: s.hot }} value={s.usd === null ? "Watching" : usd(s.usd)} tone={s.hot ? "late" : undefined} />
      ))}</ul>
    </Reveal>
  );
}

function Warnings({ m }: { m: Model }) {
  return (
    <Reveal className="ov-blk ov-c5" aria-labelledby="ov-h-warn">
      <h2 id="ov-h-warn" className="ov-h">Catch before it breaks</h2>
      {m.warnings.length ? <ul className="lrows">{m.warnings.map((w) => (
        <Row key={w.id} peek={`warning:${w.id}`} title={<><i className="ov-pulse" aria-hidden="true" />{w.title}</>}
          meta={<>{m.channels.find((c) => c.key === w.channel)?.label}: <b className="late">{fmtPct(w.now)}</b> vs {fmtPct(w.base)} usual, {fmtNum(w.n)} this week{w.firstSeen && <>, first seen <Time iso={w.firstSeen} /></>}</>}
          value={w.usd ? usd(w.usd) : "no $ yet"} tone={w.usd ? "late" : undefined} />
      ))}</ul> : <p className="empty">No metric has moved past its 4-week baseline.</p>}
    </Reveal>
  );
}

function Agents({ d }: { d: D }) {
  const pv = [...new Set(d.runs.map((r: any) => `${r.prompt_id} ${r.prompt_version}`))];
  return (
    <Reveal className="ov-blk ov-c7" aria-labelledby="ov-h-ag">
      <h2 id="ov-h-ag" className="ov-h">Agents experimenting</h2>
      <ul className="lrows">
        {d.exps.map((e: any) => xpView(e, new Date())).map((x) => (
          <Row key={x.id} to={`/experiments?id=${x.id}`} title={x.title}
            meta={x.with && x.without ? <>{fmtNum(x.with.meetings)} of {fmtNum(x.with.n)} booked when followed up, {fmtNum(x.without.meetings)} of {fmtNum(x.without.n)} when not</> : x.note}
            value={x.meetings != null ? `${x.meetings > 0 ? "+" : ""}${Math.round(x.meetings)} meetings` : x.status === "running" ? "Running" : "No lift"} tone={x.meetings && x.meetings > 0 ? "up" : undefined} />
        ))}
        {d.runs.length > 0 && <Row to="/playground" title={`Playground: ${pv.join(" vs ")}`} meta="Outputs side by side on the same lead" value={`${d.runs.length} runs`} />}
      </ul>
    </Reveal>
  );
}

function Learned({ d }: { d: D }) {
  const graders = [...d.evs].sort((a: any, b: any) => +b.version - +a.version || a.pass_rate - b.pass_rate);
  const off = d.evs.filter((e: any) => e.labelled > 0 && e.agreement < 0.7);
  const asks = off.length + (d.queue?.pending > 0 ? 1 : 0);
  return (
    <Reveal className="ov-blk ov-c5" aria-labelledby="ov-h-ln">
      <h2 id="ov-h-ln" className="ov-h">Self-improving</h2>
      {asks > 0 && <><h3 className="ov-sh">Needs you</h3>
        <ul className="lrows">
          {off.map((e: any) => <Row key={e.name} to="/annotation" title={<>Your labels disagree with "{evName(e)}"</>} meta={`${e.labelled - e.agreed} of ${e.labelled} labels`} cta="Recalibrate" />)}
          {d.queue?.pending > 0 && <Row to="/annotation" title={`${d.queue.pending} traces waiting for your review`} cta="Review" />}
        </ul></>}
      <h3 className="ov-sh">Graders</h3>
      <ul className="lrows">
        {graders.map((e: any) => <Row key={e.name} to={`/evaluators?name=${e.name}`} title={evName(e)} meta={`v${e.version}, ${e.passed} of ${e.runs} pass`} bar={{ w: e.pass_rate }} value={pct(e.pass_rate)} />)}
      </ul>
    </Reveal>
  );
}

// ---------- the peek: one side sheet for every item ----------
function PeekBody({ m, kind, k }: { m: Model; kind: string; k: string }) {
  if (kind === "source") {
    const s = m.sources.find((x) => x.key === k)!;
    return (
      <>
        <header className="ov-pk-h"><h2 id="ov-pk-t">{s.tool}</h2><span className="ov-st"><i className={"ov-sdot " + s.status} aria-hidden="true" />{HOW[s.status]}{s.lastSync && <>, synced <Time iso={s.lastSync} /></>}</span></header>
        {s.status === "not_connected" ? <section><p>Not connected. It would add: {s.feeds.toLowerCase()}.</p></section> : <>
          <section><h3>What it feeds</h3>{s.rows != null && <p className="ov-kv"><b>{fmtNum(s.rows)}</b> rows</p>}
            <ul className="ov-kvs">{s.channels.map((x) => { const c = m.channels.find((y) => y.key === x.channel)!; return <li key={x.channel}><span>{c.label}</span><b>{usd(x.share * c.pipeline)}</b><span>{Math.round(x.share * 100)}% of its rows</span></li>; })}</ul></section>
          <section><h3>Top leads</h3><LeadList t={s.drill} /></section>
        </>}
        <footer className="ov-pk-f"><Link className="btn" to={SETTINGS[s.status]}>{s.status === "not_connected" ? "Connect in Settings" : "Connector settings"}</Link></footer>
      </>
    );
  }
  if (kind === "channel") {
    const c = m.channels.find((x) => x.key === k)!, ws = m.warnings.filter((x) => x.channel === k), act = channelAction(c);
    return (
      <>
        <header className="ov-pk-h"><h2 id="ov-pk-t">{c.label}</h2><span className="ov-st"><span className={"ov-chip " + c.status}>{STATUS[c.status]}</span> from {c.tools.join(", ")}</span></header>
        <section><p className="ov-kv"><b className="ov-xl">{usd(c.pipeline)}</b> pipeline</p>
          <p>{usd(c.won)} won, {fmtNum(c.meetings)} meetings{c.spend ? `, ${usd(c.spend)} spend${c.meetings ? `, ${usd(c.spend / c.meetings)} per meeting` : ""}` : ""}</p></section>
        {c.status !== "nodata" && <section><h3>Funnel</h3><Strip c={c} /></section>}
        <section><h3>{c.status === "healthy" ? "Health" : "Where it leaks"}</h3><p><Sentence c={c} /></p>
          {c.issue && <p><b className="late">{usd(c.issue.usd)}</b> at stake: {issueMath(c.issue)}.</p>}
          {ws.map((w) => <p key={w.id}><i className="ov-pulse" aria-hidden="true" />{w.title}: {fmtPct(w.now)} vs {fmtPct(w.base)} usual.</p>)}
          <Link className="ov-act" to={act.href}>{act.label}</Link></section>
        <section><h3>Top leads</h3><LeadList t={c.drill} /></section>
      </>
    );
  }
  if (kind === "signal") {
    const s = m.signals.find((x) => x.key === k)!;
    return (
      <>
        <header className="ov-pk-h"><h2 id="ov-pk-t">{s.label}</h2><span className="ov-st">from {s.tool}</span></header>
        <section>{s.usd === null ? <p className="ov-kv"><b className="ov-xl">Watching</b> {watching(s)}</p>
          : <><p className="ov-kv"><b className="ov-xl">{usd(s.usd)}</b> pipeline at stake</p>
            <p>{fmtNum(s.units)} deals that acting on these signals would add × {usd(s.usdPerUnit)} pipeline per deal.</p></>}
          <ul className="ov-kvs">{([["Fired", s.fired], ["Acted on", s.acted], ["Untouched", s.untouched]] as [string, number][]).map(([l, n]) => <li key={l}><span>{l}</span><b>{fmtNum(n)}</b><span>{l === "Fired" ? "" : pct(n / s.fired)}</span></li>)}</ul></section>
        <section><h3>Leads with this signal</h3><LeadList t={s.drill} /></section>
      </>
    );
  }
  const w = m.warnings.find((x) => x.id === k)!, issue = m.issues.find((i) => i.id === w.issueId);
  return (
    <>
      <header className="ov-pk-h"><h2 id="ov-pk-t"><i className="ov-pulse" aria-hidden="true" />{w.title}</h2><span className="ov-st">{m.channels.find((c) => c.key === w.channel)?.label}{w.firstSeen && <>, first seen <Time iso={w.firstSeen} /></>}</span></header>
      <section><p className="ov-kv"><b className="ov-xl late">{fmtPct(w.now)}</b> vs {fmtPct(w.base)} usual, {fmtNum(w.n)} this week</p>
        {issue ? <p><b>{usd(issue.usd)}</b> pipeline at stake: {issueMath(issue)}. The fix: {issue.title}.</p> : <p>No $ measured for this metric yet.</p>}</section>
      <section><h3>Leads behind it</h3><LeadList t={w.drill} /></section>
    </>
  );
}

function Peek({ m, id, leaving, close, go }: { m: Model; id: string; leaving: boolean; close: () => void; go: (id: string) => void }) {
  const [kind, k] = id.split(/:(.*)/s), ref = useRef<HTMLElement>(null), list = order(m)[kind] || [], i = list.indexOf(k);
  useEffect(() => { ref.current?.querySelector<HTMLElement>(".ov-pk-x")?.focus(); }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); close(); return; }
      if ((e.key === "ArrowDown" || e.key === "ArrowRight") && i < list.length - 1) { e.preventDefault(); go(`${kind}:${list[i + 1]}`); }
      if ((e.key === "ArrowUp" || e.key === "ArrowLeft") && i > 0) { e.preventDefault(); go(`${kind}:${list[i - 1]}`); }
      if (e.key === "Tab" && ref.current) { // focus stays in the sheet while it is open
        const f = [...ref.current.querySelectorAll<HTMLElement>("a[href],button:not([disabled])")];
        if (!f.length) return;
        if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); }
        else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
      }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <>
      <div className={"ov-scrim" + (leaving ? " out" : "")} onClick={close} />
      <aside ref={ref} className={"ov-peek" + (leaving ? " out" : "")} role="dialog" aria-modal="true" aria-labelledby="ov-pk-t">
        <div className="ov-pk-bar">
          <span className="note">{kind[0].toUpperCase() + kind.slice(1)} {i + 1} of {list.length}, arrow keys move</span>
          <span className="nav">
            <button type="button" className="btn sm" disabled={i <= 0} onClick={() => go(`${kind}:${list[i - 1]}`)} aria-label="Previous">Prev</button>
            <button type="button" className="btn sm" disabled={i >= list.length - 1} onClick={() => go(`${kind}:${list[i + 1]}`)} aria-label="Next">Next</button>
            <button type="button" className="btn sm ov-pk-x" onClick={close}>Close</button>
          </span>
        </div>
        <div className="ov-pk-body" key={id}><PeekBody m={m} kind={kind} k={k} /></div>
      </aside>
    </>
  );
}

export default function Overview() {
  useEffect(() => { document.title = "Overview, Plumb"; }, []);
  const { data, error } = useLoad(load, []);
  const loc = useLocation(), nav = useNavigate(), p = new URLSearchParams(loc.search);
  const peek = p.get("peek"), [pk, pkey] = (peek || "").split(/:(.*)/s);
  const valid = data && peek && order(data.m)[pk]?.includes(pkey) ? peek : null;
  // Back closes the sheet when it was opened here; a shared link with ?peek= closes by dropping the param.
  const close = () => (loc.state as any)?.peek ? nav(-1) : nav(withParams({ peek: null }), { replace: true });
  const go = (id: string) => nav(withParams({ peek: id }), { replace: true, state: { peek: true } });
  // The sheet stays mounted for its 160 ms exit after the URL drops ?peek; reopening mid-exit cancels the exit.
  const reduce = useReducedMotion(), [sheet, setSheet] = useState<string | null>(valid), [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (valid) { setSheet(valid); setLeaving(false); return; }
    if (!sheet) return;
    setLeaving(true);
    const t = setTimeout(() => { setSheet(null); setLeaving(false); }, reduce ? 0 : 170);
    return () => clearTimeout(t);
  }, [valid]); // eslint-disable-line react-hooks/exhaustive-deps
  // Focus returns to the item the sheet came from.
  const last = useRef<string | null>(null);
  useEffect(() => {
    if (!valid && last.current) { const id = last.current; requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-peek="${id}"]`)?.focus()); }
    last.current = valid;
  }, [valid]);
  if (error && !data) return <Problem error={error} />;
  if (!data) return <Skel />;
  const m = data.m;
  return (
    <div className="ov">
      <div className="ov-head"><h1>Your GTM loop</h1>
        {m.from === "api" && m.asOf && <p className="mu">This week against the 4 weeks before, as of <Time iso={m.asOf} /></p>}</div>
      <DoNow m={m} />
      <Flow m={m} />
      <div className="ov-row"><Signals m={m} /><Warnings m={m} /></div>
      <div className="ov-row"><Agents d={data} /><Learned d={data} /></div>
      <p className="note ov-foot">* Hatched stages are inflated (Apple Mail privacy opens every email), so they are never called a leak. Replays re-run a rule change over past leads, so their meetings are estimates. Agents starting replays on their own, and a winning replay becoming the live rule, are next.</p>
      {sheet && <Peek m={m} id={sheet} leaving={leaving} close={close} go={go} />}
    </div>
  );
}

// Landing v2 parts (briefs/landing-v2.md). Every figure comes from the one Model the Overview reads (lib/model.ts:
// GET /channels, or the fixture when the API does not answer) or from the live demo API (traces, experiments), so the
// landing can never show a number, or a fix, that the demo does not.
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { api } from "../../lib/api.js";
import { fmtUsd as usd, fmtPct as pct, fmtNum, issueMath, type Model, type Channel, type Issue } from "../../lib/money";
import { xpView } from "../evaluators.logic.ts";

export const GITHUB = "https://github.com/vidiyala99/plumb";
export const SELFHOST = GITHUB + "/blob/main/SELFHOST.md";
export const Mark = ({ size = 20 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 18 18" aria-hidden="true"><path d="M2 3 L7 8 L11 8 L16 15" fill="none" stroke="#c3341b" strokeWidth="2.5" /><path d="M2 3 L9 3 L16 9" fill="none" stroke="#eef1ec" strokeWidth="1.5" /></svg>
);
// The demo opens on the channel Overview (IA v2).
export const DEMO = "/overview";
const H1 = "Find the funnel leaks that cost you meetings.";
export const LEDE = "Plumb reads your GTM tools and shows which channels make pipeline, what broke, and the fix worth the most.";
export { usd };
const peek = (id: string) => `${DEMO}${DEMO.includes("?") ? "&" : "?"}peek=${id}`;
const chName = (m: Model, key: string | null) => m.channels.find((c) => c.key === key)?.label ?? "several channels";
const dip = (c: Channel) => !!c.leak && c.leak.rate < c.leak.base * 0.95;

// A staggered rise for the CSS keyframes in landing.css (.lv-r): compositor-only, off under reduced motion.
export const rise = (ms: number, dy = 12) => ({ style: { "--d": `${ms}ms`, "--dy": `${dy}px` } as CSSProperties });

// Reveal once when a block scrolls into view (IntersectionObserver, no scroll listener). The hidden state lives only
// in CSS under prefers-reduced-motion: no-preference, so without motion, or without JS, the content is simply there.
export function useReveal<T extends HTMLElement>() {
  const ref = useRef<T>(null), [inView, set] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || !("IntersectionObserver" in window)) { set(true); return; }
    const io = new IntersectionObserver(([e]) => { if (e.isIntersecting) { set(true); io.disconnect(); } }, { threshold: 0.2 });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return [ref, inView] as const;
}

export function Nav() {
  return (
    <header className="lv-nav">
      <Link className="brand" to="/" aria-label="Plumb home"><Mark /><span>Plumb</span></Link>
      <nav aria-label="Site"><Link to="/" aria-current="page">Home</Link><Link to={DEMO}>Try the demo</Link><a href={GITHUB}>Docs on GitHub</a></nav>
      <div className="end"><Link className="si" to="/signin">Sign in</Link><a className="lv-b sm ghost" href={SELFHOST}>Deploy your own</a></div>
    </header>
  );
}

export function Ctas({ ms = 300 }: { ms?: number }) {
  return (
    <div className="lv-ctas lv-r" {...rise(ms)}>
      <Link className="lv-b red" to={DEMO}>Try the demo</Link>
      <a className="lv-b ghost" href={SELFHOST}>Deploy your own</a>
    </div>
  );
}

export function Headline() {
  return <h1 id="lv-h">{H1.split(" ").map((w, i) => <span key={i}><span className="w lv-r" {...rise(i * 22, 18)}>{w}</span>{" "}</span>)}</h1>;
}

export const Sample = ({ m }: { m: Model }) => <p className="lv-sample">{m.from === "api" ? "Live from the demo's sample workspace, fictional companies." : "Sample workspace, fictional companies: the same rows the demo shows."}</p>;

// The Overview's top card: the one issue worth the most, in plain words, then every fix ranked as a bar of the pipeline
// it puts at stake (Model.issues is already ranked by $; dataviz: one hue for magnitude, the top fix in red, numbers in
// text ink). The math behind each $ is the hover title, never the line itself.
export function DoNow({ m, ms = 0 }: { m: Model; ms?: number }) {
  const [a] = m.issues, rows = m.issues.slice(0, 4);
  if (!a) return null;
  return (
    <section className="lv-now lv-r" {...rise(ms)} aria-labelledby="lv-now-h">
      <h3 id="lv-now-h" className="lbl">Do this now</h3>
      <p className="act">{a.title}</p>
      <p className="why"><b>{usd(a.usd)} pipeline at stake</b> in {chName(m, a.channel)}: <Link to={a.drill.href} title={issueMath(a)}>{a.behind}</Link>.</p>
      {rows.length > 1 && <><p className="nx">Pipeline at stake, by fix</p>
        <ol className="then">{rows.map((x, i) => <li key={x.id} title={`${x.title}: ${usd(x.usd)}, ${issueMath(x)}`}>
          <span>{x.title}</span><i className={"lb" + (i ? "" : " first")} style={{ width: `${Math.max(4, (100 * x.usd) / a.usd)}%` }} aria-hidden="true" /><b>{usd(x.usd)}</b></li>)}</ol></>}
    </section>
  );
}

// The channel's funnel as columns (square-root heights so the tail stays visible), the leak step in red.
function Funnel({ c }: { c: Channel }) {
  const top = Math.max(...c.stages.map((s) => s.n), 1), bad = dip(c);
  const leakAt = (s: string) => !!c.leak && (s === c.leak.from || s === c.leak.to);
  return (
    <span className="fn" role="img" aria-label={c.stages.map((s) => `${s.label} ${fmtNum(s.n)}`).join(", ")}>
      {c.stages.map((s) => <i key={s.key} className={leakAt(s.label) ? (bad ? "lk bad" : "lk") : undefined} style={{ height: `${Math.max(8, Math.sqrt(s.n / top) * 100)}%` }} />)}
    </span>
  );
}

// One channel per row. `compact` is the hero's cropped canvas; the full rows use the width: name and tools, the funnel
// with its leak step, the money well, the ranked fix.
export function ChannelRows({ m, ms = 0, step = 60, n, compact }: { m: Model; ms?: number; step?: number; n?: number; compact?: boolean }) {
  return (
    <ul className={"lv-chs" + (compact ? "" : " big")}>{m.channels.slice(0, n).map((c, i) => {
      const bad = dip(c), f = c.issue;
      const leak = c.leak && <>{c.leak.from} to {c.leak.to} <b>{pct(c.leak.rate)}</b>, usually {pct(c.leak.base)}</>;
      return (
        <li key={c.key} className="lv-r" {...rise(ms + i * step, 10)}>
          <Link className="lv-ch" to={peek(`channel:${c.key}`)} aria-label={`${c.label}: ${usd(c.pipeline)} pipeline. Open it in the demo`}>
            <span className="nm"><b>{c.label}</b><span>from {c.tools.join(", ")}</span></span>
            {compact ? <span className={"leak" + (bad ? " bad" : "")}>{leak}</span>
              : <span className={"lk-col" + (bad ? " bad" : "")}><Funnel c={c} /><span className="leak">{leak}</span></span>}
            <span className="well"><b>{usd(c.pipeline)}</b><span>{fmtNum(c.meetings)} meetings</span></span>
            <span className="fx">{f ? <><span>{f.title}</span><b>{usd(f.usd)}</b></> : <span className="mu">{c.statusLine}</span>}</span>
          </Link>
        </li>
      );
    })}</ul>
  );
}

// Incidents: each warning that fired, its rate now against its usual level, the dollars at risk.
export function Incidents({ m }: { m: Model }) {
  return (
    <ul className="lv-inc">{m.warnings.map((w) => {
      const top = Math.max(w.now, w.base) || 1, up = w.now > w.base;
      return (
        <li key={w.id}><Link to={peek(`warning:${w.id}`)}>
          <span className="nm"><b>{w.title}</b><span>{chName(m, w.channel)}{w.firstSeen ? `, first seen ${new Date(w.firstSeen).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}` : ""}</span></span>
          <span className="cmp" role="img" aria-label={`${pct(w.now)} now, usually ${pct(w.base)}`}><i style={{ height: `${Math.max(6, (w.base / top) * 100)}%` }} /><i className="now" style={{ height: `${Math.max(6, (w.now / top) * 100)}%` }} /></span>
          <span className="vs"><b>{pct(w.now)}</b> {up ? "up from" : "down from"} {pct(w.base)}</span>
          <span className="usd"><b>{usd(w.usd)}</b> at stake</span>
        </Link></li>
      );
    })}</ul>
  );
}

// Experiments: a replay the demo already ran on a ranked fix (Issue.replay), else the ranked fixes ready to replay.
// An experiment no ranked fix points to is not shown: its premise is no longer one of the leaks.
export function Experiments({ m }: { m: Model }) {
  const [d, setD] = useState<any[] | null>(null);
  useEffect(() => {
    let on = true;
    api.experiments({ page_size: 100 }).then((r: any) => on && setD(r.items), () => on && setD([]));
    return () => { on = false; };
  }, []);
  if (!d) return <ul className="lv-exp" aria-busy="true">{[0, 1, 2].map((i) => <li key={i} className="sk" />)}</ul>;
  const ran = m.issues.flatMap((i) => { const x = d.find((e) => e.id === i.replay); return x ? [{ i, x }] : []; });
  // A derived leak:<channel> issue is a drill into stuck leads, not a rule change, so there is nothing to replay.
  const ready = m.issues.filter((i) => !i.id.startsWith("leak:") && !ran.some((r) => r.i === i)).slice(0, Math.max(0, 3 - ran.length));
  const cards = [...ran.map(({ i, x }) => <Ran key={i.id} i={i} x={x} />), ...ready.map((i) => <Ready key={i.id} m={m} i={i} />)];
  return <ul className="lv-exp" style={{ "--n": cards.length } as CSSProperties}>{cards}</ul>;
}

function Ran({ i, x }: { i: Issue; x: any }) {
  const v = xpView(x, new Date()), w = v.with, wo = v.without;
  if (!w || !wo) return null;
  const bar = (a: { n: number; meetings: number }) => `${a.n ? (100 * a.meetings) / a.n : 0}%`;
  return (
    <li><Link to={`/experiments?id=${x.id}`}>
      <span className="stt">Tested on {fmtNum(w.n + wo.n)} past leads</span>
      <span className="nm">{i.title}</span>
      <span className="ba" role="img" aria-label={`${wo.meetings} of ${wo.n} booked without it, ${w.meetings} of ${w.n} with it`}>
        <i style={{ width: bar(wo) }} /><i className="after" style={{ width: bar(w) }} />
      </span>
      <span className="mt"><b>{fmtNum(w.meetings)} of {fmtNum(w.n)}</b> booked with it vs {fmtNum(wo.meetings)} of {fmtNum(wo.n)} without{v.meetings != null ? <>, <b className="up">+{Math.round(v.meetings)} meetings</b></> : null}</span>
    </Link></li>
  );
}

function Ready({ m, i }: { m: Model; i: Issue }) {
  return (
    <li><Link to={i.drill.href}>
      <span className="stt">Ready to test in {chName(m, i.channel)}</span>
      <span className="nm">{i.title}</span>
      <span className="mt">{i.behind}</span>
      <span className="usd"><b>{usd(i.usd)}</b> pipeline at stake</span>
      <span className="go">Open the leads it would test</span>
    </Link></li>
  );
}

// How it works: three real steps, each with a small live piece of the demo that opens into it.
const DUR = (s: number) => s >= 86400 ? `${Math.round(s / 86400)} d` : s >= 3600 ? `${Math.round(s / 3600)} h` : "same hour";
const STAGE: Record<string, string> = { entered: "Entered", email: "First email", reply: "Replied", meeting: "Meeting", deal: "Deal" };
const STATUS: Record<string, string> = { connected: "Connected", via_agent: "Through your agent", not_connected: "Not connected" };

function Tools({ m }: { m: Model }) {
  return (
    <ul className="v-tools">{m.sources.slice(0, 6).map((s) => (
      <li key={s.key}><Link to={peek(`source:${s.key}`)} className={s.status}>
        <b>{s.tool}</b><span>{STATUS[s.status]}{s.rows != null ? `, ${fmtNum(s.rows)} rows` : ""}</span>
      </Link></li>
    ))}</ul>
  );
}

function TraceRow() {
  const [t, setT] = useState<any | null | false>(null);
  useEffect(() => {
    let on = true;
    api.traces({ page_size: 100 }).then((r: any) => on && setT([...r.items].sort((a, b) => b.stages.length - a.stages.length)[0] ?? false), () => on && setT(false));
    return () => { on = false; };
  }, []);
  if (t === null) return <div className="v-trace sk" aria-busy="true" />;
  if (!t) return <Link className="v-trace" to="/traces">Open the traces in the demo</Link>;
  return (
    <Link className="v-trace" to={`/traces/${encodeURIComponent(t.id)}?project=${encodeURIComponent(t.project)}`} aria-label={`Open the trace for ${t.account}`}>
      <b>{t.account}</b>
      <ol>{t.stages.map((s: any, i: number) => <li key={s.stage} style={{ "--i": i } as CSSProperties}><span>{STAGE[s.stage] || s.stage}</span>{i < t.stages.length - 1 && <small>{DUR(s.wait_s)}</small>}</li>)}</ol>
    </Link>
  );
}

function TopFix({ m }: { m: Model }) {
  const a = m.issues[0];
  if (!a) return null;
  return (
    <Link className="v-fix" to={a.drill.href}>
      <span className="t">{a.title}</span>
      <b>{usd(a.usd)}</b>
      <span className="mth">{issueMath(a)}</span>
    </Link>
  );
}

const STEPS: { h: string; p: string; v: (m: Model) => ReactNode }[] = [
  { h: "Connect your tools", p: "HubSpot with a read-only key. Apollo, Sales Navigator or any other CRM through your own agent and Plumb's MCP server.", v: (m) => <Tools m={m} /> },
  { h: "Trace every lead", p: "Each lead, deal and account becomes a trace of its steps across your tools, like an agent run you can open.", v: () => <TraceRow /> },
  { h: "Fix what costs the most", p: "Plumb prices each leak in pipeline dollars and puts the biggest fix first, with the leads behind it.", v: (m) => <TopFix m={m} /> },
];
export const INC_H = "Sentry for your funnel.";
export const INC_P = "When a rate moves off its usual level, Plumb opens an incident with the cause, the pipeline at risk and the leads it touched. Acknowledge it or resolve it; if the number comes back, it reopens as regressed.";
export const EXP_H = "Test the fix on past leads first.";
export const EXP_P = "An experiment replays a rule change over leads you already worked and counts what would have changed. Claude Code reads the same traces and fixes through Plumb's MCP server.";

export function Steps({ m }: { m: Model }) {
  const [ref, inView] = useReveal<HTMLOListElement>();
  return (
    <ol ref={ref} className="lv-steps" data-in={inView ? "1" : "0"}>{STEPS.map((s, i) => (
      <li key={s.h} style={{ "--d": `${i * 90}ms` } as CSSProperties}><h3>{s.h}</h3><p>{s.p}</p><div className="vis">{s.v(m)}</div></li>
    ))}</ol>
  );
}

export function Trust() {
  return (
    <section className="lv-trust" aria-labelledby="lv-trust-h">
      <div className="lv-col lv-grid">
        <div><h2 id="lv-trust-h">Yours to run, and it only reads.</h2><p className="lk"><a href={SELFHOST}>Read the self-host guide</a></p></div>
        <dl>
          <div><dt>Open source</dt><dd>MIT licensed. Every line is on GitHub.</dd></div>
          <div><dt>Your own Cloudflare</dt><dd>It runs on your Cloudflare account, set up with one Deploy button.</dd></div>
          <div><dt>Read-only HubSpot</dt><dd>A read-only service key. Plumb never writes to your CRM.</dd></div>
          <div><dt>Any CRM, through your agent</dt><dd>On Salesforce, Attio or your own? Your coding agent maps the records and sends them through Plumb's MCP server.</dd></div>
        </dl>
      </div>
    </section>
  );
}

export function Foot() {
  return (
    <footer className="lv-foot">
      <div className="lv-col">
        <span className="brand"><Mark size={16} /><span>Plumb</span></span>
        <span>Open source under the MIT license.</span>
        <nav aria-label="Footer"><a href={GITHUB}>Docs on GitHub</a><a href={SELFHOST}>Self-host guide</a><Link to="/signin">Sign in</Link></nav>
      </div>
    </footer>
  );
}

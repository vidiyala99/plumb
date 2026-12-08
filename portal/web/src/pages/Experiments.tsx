// Experiments (owner 22:52, 22:56; the 10-second rule, briefs/ten-second-rule.md): one big number (meetings the tests
// that worked added), then one row per test: the with/without meeting bars, a short title, what it moved, one action;
// the rule and its limits sit behind Details. With no test yet: one example card, clearly labelled, and the Model's top
// three leaks to test. Tests on a premise the owner ruled out fold to the bottom. Gaps: briefs/api-gaps-evals.md.
// One experiment's leads: ?id=.
import { useEffect, type ReactNode } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { api } from "../lib/api.js";
import { exact, withParams, pageParams, pager, NOW, dayLabel, REJECTED } from "../lib/ui.js";
import { useModel } from "../lib/model";
import { fmtUsd } from "../lib/money";
import { useLoad, useUrlKey, Problem, Skel, Html, Time } from "../shell";
import { Stagger, StaggerItem, Num } from "../motion";
import { xpView, type Arm, type Xp } from "./evaluators.logic.ts";
import { GrowthHead } from "../components/GrowthHead";
import { experimentsGrowth } from "../lib/growth";
import "./evaluators.css";
import "./experiments.css";

const FLIPS = ["win", "loss", "any", "none"];
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const signed = (v: number) => { const r = Math.round(v); return `${r > 0 ? "+" : ""}${r}`; }; // whole meetings: an estimate of 11.5 reads as +12
const rate = (a: Arm) => (a.n ? a.meetings / a.n : 0);
const pc = (r: number) => `${Math.round(r * 100)}%`;
const STATUS: Record<Xp["status"], string> = { worked: "Worked", did_not: "Did not work", running: "Running", pending: "Result not in yet" };

export default function Experiments() {
  const [p] = useSearchParams();
  useEffect(() => { document.title = "Experiments, Plumb"; }, []);
  const id = p.get("id");
  return id ? <Compare id={id} /> : <List />;
}

// Meeting rate without the change against with it, on one scale (dataviz: magnitude as bars from a shared baseline,
// 4px rounded data ends, no track, numbers in text ink). An estimate is hatched so it never reads as measured. With no
// arms (the example card) the bars are drawn at fixed lengths and carry no numbers.
export function Pair({ without, with: w, est = false, small = false, k = ["Without", "With"] }: { without: Arm | null; with: Arm | null; est?: boolean; small?: boolean; k?: [string, string] }) {
  const r0 = without ? rate(without) : 0.35, r1 = w ? rate(w) : 0.8, top = Math.max(r0, r1, 0.01);
  const said = without && w ? `Meeting rate, ${k[0].toLowerCase()} ${pc(r0)} (${without.meetings} of ${without.n}), ${k[1].toLowerCase()} ${est ? "about " : ""}${pc(r1)} (${w.meetings} of ${w.n})`
    : "Example: meetings without the change, and more with it";
  const len = (r: number) => `${Math.max(3, (100 * r) / top)}%`;
  return <div className={"xp-pair" + (small ? " sm" : "")} role="img" aria-label={said} title={said}>
    <span className="k">{without ? k[0] : "Meetings without the change"}</span><span className="t"><i className="a" style={{ width: len(r0) }}></i></span><b>{without ? pc(r0) : ""}</b>
    <span className="k">{w ? k[1] : "Meetings with it"}</span><span className="t"><i className={"b" + (est ? " est" : "")} style={{ width: len(r1) }}></i></span><b>{w ? `${est ? "~" : ""}${pc(r1)}` : ""}</b>
  </div>;
}

function List() {
  // shortcut: one page of 100 experiments; page through when a workspace holds more.
  const { data: res, error } = useLoad(() => api.experiments({ page_size: 100 }), []);
  if (error) return <Problem error={error} />;
  if (!res) return <Skel />;
  const xs: Xp[] = res.items.filter((x: any) => !REJECTED.has(x.id)).map((x: any) => xpView(x, NOW));
  const legacy: Xp[] = res.items.filter((x: any) => REJECTED.has(x.id)).map((x: any) => xpView(x, NOW));
  const won = xs.filter((x) => x.status === "worked" && x.meetings != null), est = xs.filter((x) => x.est && x.meetings != null);
  const sum = (ys: Xp[], k: "meetings" | "usd") => ys.reduce((t, x) => t + (x[k] || 0), 0);
  const usd = sum(won, "usd");
  return (
    <Stagger className="ev">
      <StaggerItem><GrowthHead title="Experiments" of={(ch) => experimentsGrowth(ch, res.items.filter((x: any) => !REJECTED.has(x.id)))} /></StaggerItem>
      <StaggerItem as="section" className="ev-now" aria-labelledby="xp-out">
        <div className="lead">
          <h2 id="xp-out" className="act">{won.length
            ? <><span className="big up">{signed(sum(won, "meetings"))} meetings</span> from {won.length} test{won.length === 1 ? "" : "s"} that worked{usd ? <>, {fmtUsd(usd)} pipeline</> : null}</>
            : est.length ? <><span className="big up">About {signed(sum(est, "meetings"))} meetings</span> estimated from {est.length} test{est.length === 1 ? "" : "s"} on past leads</>
              : xs.length ? <><span className="big">{xs.length} test{xs.length === 1 ? "" : "s"}</span> on your leaks, no result in yet</>
                : <><span className="big">No tests yet</span> on your leaks</>}</h2>
          <p className="why">A test compares the leads you followed up the new way with the ones you did not, and counts the meetings each side booked.</p>
          <div className="btns"><Link className="btn primary" to="/opportunities">Pick a leak to test</Link></div>
        </div>
      </StaggerItem>
      {xs.length ? <StaggerItem as="section" aria-labelledby="xp-c">
        <h2 id="xp-c" className="ev-h">Tests</h2>
        <ol className="ev-blk xp-rows">{xs.map((x) => <Row key={x.id} x={x} />)}</ol>
      </StaggerItem> : <Empty />}
      {legacy.length ? <StaggerItem as="section"><details className="xp-legacy"><summary>{legacy.length} older test{legacy.length === 1 ? "" : "s"} on a premise you ruled out</summary>
        <ol className="ev-blk xp-rows">{legacy.map((x) => <Row key={x.id} x={x} />)}</ol></details></StaggerItem> : null}
    </Stagger>
  );
}

// No test yet: what a test gives (one labelled example, no numbers), then the three leaks worth the most to test.
function Empty() {
  const m = useModel(), top = m ? m.issues.slice(0, 3) : [];
  return <>
    <StaggerItem as="section" className="ev-blk xp-example" aria-labelledby="xp-ex">
      <span className="badge xp-ex-tag">Example</span>
      <h2 id="xp-ex" className="ev-h">What a test shows you</h2>
      <Pair without={null} with={null} />
      <p className="mu">Leads you did not follow up the new way book fewer meetings than the ones you did. The gap is the meetings the change adds, and the pipeline they are worth.</p>
    </StaggerItem>
    {top.length ? <StaggerItem as="section" aria-labelledby="xp-top">
      <h2 id="xp-top" className="ev-h">Your top leaks to test</h2>
      <ol className="ev-blk xp-rows xp-leaks">{top.map((i) => <li key={i.id} className="xp-leak">
        <div className="ttl"><Link to={`/opportunities?peek=${encodeURIComponent(`opp:${i.id}`)}`}><b>{i.title}</b></Link></div>
        <div className="res"><b>{fmtUsd(i.usd)}</b><span className="mu">pipeline at stake</span></div>
        <div className="do"><Link className="btn" to={i.replay ? `/experiments?id=${encodeURIComponent(i.replay)}` : i.drill.href}>{i.replay ? "See the test" : "Open the leads"}</Link></div>
      </li>)}</ol>
    </StaggerItem> : null}
  </>;
}

// One test: its with/without bars, a short title and its status, what it moved, one action; the rule behind Details.
function Row({ x }: { x: Xp }) {
  const row = (k: string, val: ReactNode) => <><dt>{k}</dt><dd>{val}</dd></>;
  return (
    <li className="xp-row">
      <span className="xp-vis">{x.without && x.with ? <Pair without={x.without} with={x.with} est={x.est} small /> : <span className="mu">not measured</span>}</span>
      <div className="ttl"><b>{cap(x.title)}</b><span className={"xp-tag " + x.status}>{STATUS[x.status]}{x.note ? `, ${x.note}` : ""}</span>
        <details className="xp-more"><summary>Details</summary>
          <dl className="xp-kv">
            {row("What was tried", x.rule)}
            {row("On", <>{x.leads} past leads{x.at ? <> <span className="mu">checked <Time iso={x.at} /></span></> : null}</>)}
            {x.without && x.with ? row("Meetings", <>{x.without.meetings} of {x.without.n} without, {x.est ? "about " : ""}{x.with.meetings} of {x.with.n} with{x.est ? ", an estimate" : ""}</>) : null}
            {row("Pipeline", x.usd != null ? fmtUsd(x.usd) : <span className="mu">priced once a test works</span>)}
          </dl></details></div>
      <div className="res">{x.meetings != null ? <><b className={x.meetings > 0 ? "up" : x.meetings < 0 ? "late" : ""}>{signed(x.meetings)}</b><span className="mu">meetings{x.est ? ", est." : ""}{x.usd ? `, ${fmtUsd(x.usd)}` : ""}</span></> : <span className="mu">{x.status === "did_not" ? "no lift" : "no lift yet"}</span>}</div>
      <div className="do"><Link className="btn" to={`/experiments?id=${encodeURIComponent(x.id)}`}>See the {x.leads} leads</Link></div>
    </li>
  );
}

function Compare({ id }: { id: string }) {
  const urlKey = useUrlKey(), { hash } = useLocation();
  const [p] = useSearchParams();
  const flip = FLIPS.includes(p.get("flip") || "") ? p.get("flip") : null;
  const x = useLoad(() => api.experiment(id), [id]);
  const rows = useLoad(() => api.experimentRows(id, { ...pageParams(), flip }), [urlKey]);
  // A chip lands on #rows: scroll there once its rows are drawn.
  useEffect(() => { if (hash && rows.data) document.querySelector(hash)?.scrollIntoView(); }, [rows.data, hash]);
  const error = x.error || rows.error;
  if (error) return <Problem error={error} />;
  if (!x.data || !rows.data) return <Skel />;
  const e = x.data, res = rows.data, v = xpView(e, NOW);
  const to = (f: string | null) => `${withParams({ flip: f, page: null })}#rows`;
  const chip = (label: string, f: string | null) => <a className="chip" aria-current={flip === f ? "true" : undefined} href={to(f)}>{label}</a>;
  return (
    <Stagger className="ev">
      <StaggerItem as="p" className="crumbs"><Link to="/experiments">Experiments</Link> / {cap(v.title)}</StaggerItem>
      <StaggerItem className="ev-head"><div><h1>{cap(v.title)}</h1><p className="sub">{cap(v.rule)}. {v.leads} past leads{v.at ? <>, checked <Time iso={v.at} /></> : null}.</p></div></StaggerItem>
      <StaggerItem as="section" className="ev-now" aria-label="Result">
        <div className="lead">
          <h2 className="act">{v.meetings != null ? <>{v.est ? "About " : ""}{signed(v.meetings)} meetings on {v.leads} past leads{v.usd ? <>, {fmtUsd(v.usd)} pipeline</> : null}</> : "No lift measured yet"}</h2>
          {v.without && v.with ? <Pair without={v.without} with={v.with} est={v.est} /> : null}
          <p className="why">{v.est ? "An estimate on past leads: see the limits below." : "Measured on past leads: see the limits below."}</p>
        </div>
        <dl className="ev-facts">
          <div><dt>Result</dt><dd className={v.status === "worked" ? "up" : ""}>{STATUS[v.status]}</dd></div>
          {v.with ? <div><dt>Leads with the change</dt><dd>{v.with.n}</dd></div> : null}
          {v.without ? <div><dt>Leads without it</dt><dd>{v.without.n}</dd></div> : null}
        </dl>
      </StaggerItem>
      <StaggerItem as="section" id="rows" className="ev-blk" style={{ scrollMarginTop: "calc(var(--top, 46px) + 12px)" }}>
        <div className="xp-rowhead"><h2 className="ev-h">Leads <span className="mu"><Num value={res.total} /></span></h2>
          <div className="filters">{chip("All", null)}{chip("Better", "win")}{chip("Worse", "loss")}{chip("Changed", "any")}{chip("Same", "none")}</div></div>
        {res.items.length
          ? <table className="list xrows"><thead><tr><th scope="col">Lead</th><th scope="col">Entered</th><th scope="col">Routed to AE</th><th scope="col">Under the change</th><th scope="col">Outcome</th></tr></thead><tbody>
            {res.items.map((r: any) => <tr key={r.trace_id}><td className="lead"><Link to={`/traces/${encodeURIComponent(r.trace_id)}`}>{r.company || r.account || "No company"}</Link><small className="mono">{r.person}</small></td>
              <td data-label="Entered"><time dateTime={r.scan_at ?? r.at} title={exact(r.scan_at ?? r.at)}>{dayLabel(r.scan_at ?? r.at)}</time></td><td data-label="Routed to AE">{r.routed ?? r.arm === "acted" ? "Yes" : <span className="note">No</span>}</td>
              <td className={`flipc ${r.flip || ""}`} data-label="Under the change">{r.arm ? (r.arm === "acted" ? "Followed up" : r.arm === "ignored" ? <span className="note">Not followed up</span> : <span className="note">Still open</span>) : r.flip === "win" ? "Better" : r.flip === "loss" ? "Worse" : <span className="note">Same</span>}</td>
              <td data-label="Outcome">{r.meeting_14d ?? r.meeting ? "Meeting" : r.replied_30d ? "Replied" : <span className="note">Neither</span>}</td></tr>)}
          </tbody></table>
          : <p className="empty">No lead matches. <a href={to(null)}>Show all</a></p>}
        <Html html={pager(res, { hash: "#rows" })} />
      </StaggerItem>
      <StaggerItem as="section" className="ev-blk"><h2 className="ev-h">Limits of this test</h2><ul className="lim">{(e.limits || []).map((l: string, i: number) => <li key={i}>{l}</li>)}</ul></StaggerItem>
    </Stagger>
  );
}

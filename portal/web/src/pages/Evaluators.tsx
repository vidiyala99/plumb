// Evaluators (owner 22:50 and 22:56, briefs/page-audit-2026-12-07.md): the outcome the graders guard first, then one row
// per grader (what it grades, the meetings and $ it moves, pass rate by day, trust in her labels) ending in one action.
// Folded in: labels and labelled sets (row drawer, ?view=labels, ?dataset=) and review (?review=<grader>|all).
// One grader's detail is ?name=. Meetings per grader come from GET /evaluators `outcome` (pass vs fail side, data lane,
// backend/workspace/experiments.py); with no row measured, the column is hidden behind one muted line.
import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../lib/api.js";
import { nm, evName, pct, withParams, pageParams, pager, project, dayLabel, REJECTED } from "../lib/ui.js";
import { passGrid } from "../lib/charts.js";
import { useLoad, useUrlKey, Problem, Skel, Html, Limits, Time } from "../shell";
import { Num, Stagger, StaggerItem, Expand } from "../motion";
import { Review } from "./Annotation";
import { DatasetList, DatasetDetail } from "./Datasets";
import { learned, nextAction, TRUST_OK, type Act } from "./evaluators.logic.ts";
import { Pair } from "./Experiments";
import { fmtUsd } from "../lib/money";
import { GrowthHead } from "../components/GrowthHead";
import { evaluatorsGrowth } from "../lib/growth";
import "./evaluators.css";

// A pass-rate bar: the filled part is the share passed; the number sits beside it, never color alone.
const Bar = ({ k, n }: { k: number; n: number }) => (
  <span className="rate"><span className="rbar" role="img" aria-label={`${k} of ${n} passed`}><i style={{ width: `${n ? (100 * k) / n : 0}%` }}></i></span><b>{n ? Math.round((100 * k) / n) + "%" : "n/a"}</b> <span className="note">{k} of {n}</span></span>
);
const kind = (e: any) => (e.kind === "code" ? (e.custom ? "Rule" : "Code check") : "AI check");
const OPS: Record<string, string> = { eq: "is", ne: "is not", in: "is one of", contains: "contains", not_contains: "does not contain", gt: ">", gte: ">=", lt: "<", lte: "<=", exists: "is present", missing: "is missing", len_lte: "length <=", len_gte: "length >=" };
const Cond = ({ c }: { c: any }) => (
  <><span className="mono">{c.field}</span> {OPS[c.op] || c.op}{c.op === "exists" || c.op === "missing" ? null : <> <b>{Array.isArray(c.value) ? c.value.join(", ") : String(c.value)}</b></>}</>
);
const joinAll = (cs: any[], sep: string) => cs.map((c, i) => <span key={i}>{i ? sep : ""}<Cond c={c} /></span>);
// Her evaluator's spec, read back in the words the draft form uses.
const SpecView = ({ sp }: { sp: any }) => (
  <dl className="kv spec">
    <dt>Grades every</dt><dd>{sp.applies_to.event_name} step{sp.applies_to.where.length ? <>, only when {joinAll(sp.applies_to.where, " and ")}</> : null}</dd>
    {sp.kind === "rule"
      ? <><dt>Passes when</dt><dd>{sp.mode === "any" ? "any of" : "all of"}: {joinAll(sp.checks, "; ")}</dd></>
      : <><dt>Judge is asked</dt><dd>{sp.prompt}</dd><dt>Rubric</dt><dd>{sp.rubric}</dd></>}
  </dl>
);

export default function Evaluators() {
  const [sp] = useSearchParams();
  const name = sp.get("name"), review = sp.get("review"), dataset = sp.get("dataset");
  useEffect(() => { document.title = "Evaluators, Plumb"; }, []);
  if (review) return <Review key={review} evaluator={review === "all" ? null : review} />;
  if (dataset) return <DatasetDetail key={dataset} name={dataset} />;
  if (sp.get("view") === "labels") return <DatasetList />;
  if (name) return <Detail key={name} name={name} />;
  return <List />;
}

// Pass rate by day for one version: a line over the days that had grades, the last value beside it in words.
function Trend({ pts }: { pts: { day: string; n: number; value: number | null }[] }) {
  const xs = pts.map((p, i) => ({ ...p, i })).filter((p) => p.value != null);
  if (!xs.length) return <span className="mu">No grades yet</span>;
  const W = 96, H = 28, x = (i: number) => (pts.length > 1 ? (i * W) / (pts.length - 1) : W / 2), y = (v: number) => H - 2 - v * (H - 4);
  const said = xs.map((p) => `${dayLabel(p.day)} ${pct(p.value)}`).join(", ");
  return <span className="ev-trend">
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Pass rate by day: ${said}`}>
      <line x1="0" x2={W} y1={y(0.5)} y2={y(0.5)} className="mid" />
      {xs.length > 1 ? <polyline points={xs.map((p) => `${x(p.i)},${y(p.value!)}`).join(" ")} /> : null}
      {xs.map((p) => <circle key={p.day} cx={x(p.i)} cy={y(p.value!)} r={xs.length > 1 ? 1.75 : 3} />)}
    </svg>
    
  </span>;
}

function List() {
  // shortcut: one page of 100 graders, sets and pending verdicts; page through when a workspace holds more.
  const { data, error } = useLoad(async () => {
    const [res, days, queues, sets] = await Promise.all([
      api.evaluators({ page_size: 100 }),
      api.timeseries({ metric: "evaluator_pass_rate", group_by: "evaluator_version" }).catch(() => null),
      api.queues().catch(() => ({ items: [] })),
      api.evalDatasets({ page_size: 100 }).catch(() => ({ items: [] })),
    ]);
    const Q = queues.items[0];
    const items = Q ? (await api.queueItems(Q.name, { status: "pending", page_size: 100 })).items : [];
    const pending = new Map<string, number>();
    for (const f of items) pending.set(f.evaluator, (pending.get(f.evaluator) || 0) + 1);
    const evs = res.items.filter((e: any) => !REJECTED.has(e.name));
    return { evs, days, pending, sets: sets.items };
  }, []);
  const [open, setOpen] = useState<string | null>(null);
  if (error) return <Problem error={error} />;
  if (!data) return <Skel />;
  const { evs, days, pending, sets } = data;
  const series = (e: any) => days?.series.find((s: any) => s.labels.evaluator === e.name && s.labels.version === e.version)?.points || [];
  const acts = new Map<string, Act>(evs.map((e: any) => [e.name, nextAction(e, pending.get(e.name) || 0)]));
  const shaky = evs.filter((e: any) => acts.get(e.name)!.urgent);
  const waiting = evs.reduce((t: number, e: any) => t + (pending.get(e.name) || 0), 0);
  const verdicts = evs.reduce((t: number, e: any) => t + e.runs, 0);
  const first = evs.find((e: any) => acts.get(e.name)!.urgent) || evs.find((e: any) => pending.get(e.name));
  const fa = first && acts.get(first.name)!;
  // A check predicts meetings when its pass side books more of them than its fail side, and the gap is significant.
  const measured = evs.filter((e: any) => e.outcome?.pass?.n && e.outcome?.fail?.n);
  const predicts = measured.filter((e: any) => e.outcome.significance?.significant && e.outcome.pass.meetings / e.outcome.pass.n > e.outcome.fail.meetings / e.outcome.fail.n);
  const cols = measured.length ? " meet" : "";
  return (
    <Stagger className="ev">
      <StaggerItem><GrowthHead title="Evaluators" of={(ch) => evaluatorsGrowth(ch, evs.map((e: any) => ({ ...e, title: evName(e) })))}>
        <p className="sd-act"><Link className="btn" to={`/evaluators/new?project=${project()}`}>New check</Link></p>
      </GrowthHead></StaggerItem>
      <StaggerItem as="section" className="ev-now" aria-labelledby="ev-out">
        <div className="lead">
          {measured.length
            ? <><h2 id="ev-out" className="act"><span className={"big" + (predicts.length ? " up" : "")}>{predicts.length} of {measured.length}</span> checks pick the work that wins meetings</h2>
              <p className="why">When those pass, leads book more meetings than when they fail.{shaky.length ? <> <b>{shaky.length}</b> {shaky.length === 1 ? "check disagrees" : "checks disagree"} with you: fix {shaky.length === 1 ? "it" : "them"} before trusting {shaky.length === 1 ? "it" : "them"}.</> : null}</p></>
            : <><h2 id="ev-out" className="act"><span className={"big" + (shaky.length ? " late" : "")}>{shaky.length} of {evs.length}</span> checks on your agents' work disagree with you</h2>
              <p className="why">Fix those before trusting them.</p></>}
          {fa ? <div className="btns"><Link className="btn primary" to={fa.to}>{fa.label}</Link><span className="mu">{evName(first)}</span></div> : null}
        </div>
        <dl className="ev-facts">
          <div><dt>AI work checked</dt><dd><Num value={verdicts} /></dd></div>
          <div><dt>Wait for your review</dt><dd>{waiting}</dd></div>
        </dl>
      </StaggerItem>
      <StaggerItem as="section" aria-labelledby="ev-g">
        <h2 id="ev-g" className="ev-h">Checks{measured.length ? null : <span className="mu ev-later">Meeting impact appears once checked work has 14 days of outcomes.</span>}</h2>
        {evs.length ? <ol className={"ev-blk ev-rows" + cols}>
          <li className="ev-cols" aria-hidden="true"><span>Check</span>{cols ? <span>Meetings when it passes vs fails</span> : null}<span>Pass rate</span><span>You and the check agree</span><span></span></li>
          {evs.map((e: any) => {
            const cur = e.versions.find((v: any) => v.version === e.version) || e, a = acts.get(e.name)!, on = open === e.name, n = pending.get(e.name) || 0, o = e.outcome;
            const toggle = () => setOpen(on ? null : e.name);
            return <li key={e.name} className={on ? "on" : ""}>
              {/* the whole row opens its details; the one action button keeps its own click */}
              <div className="ev-row" onClick={(ev) => { if (!(ev.target as HTMLElement).closest("a, button, details")) toggle(); }}>
                <div className="who"><button type="button" className="nm ev-tog" aria-expanded={on} aria-controls={`ev-d-${e.name}`} onClick={toggle}>{evName(e)}</button>
                  <Learned c={e.calibration} name={e.name} /></div>
                {cols ? <div className="out" data-label="Meetings, pass vs fail">{o?.pass?.n && o?.fail?.n
                  ? <><Pair without={o.fail} with={o.pass} k={["Fails", "Passes"]} small />{o.pipeline_usd_per_100 ? <span className="mu">{fmtUsd(o.pipeline_usd_per_100)} pipeline per 100 passes</span> : null}</>
                  : <span className="mu">not enough outcomes yet</span>}</div> : null}
                <div className="pass" data-label="Pass rate"><b>{pct(cur.pass_rate)}</b><Trend pts={series(e)} /></div>
                <div className="trust" data-label="You and the check agree">{e.labelled ? <Meter v={e.agreement} bad={!!a.urgent} label={`${e.agreed} of ${e.labelled}`} /> : <span className="mu">not checked yet</span>}</div>
                <div className="do"><Link className={"btn" + (a.urgent ? " dark" : "")} to={a.to} title={a.why}>{a.label}</Link></div>
              </div>
              <Expand open={on}><div className="ev-drawer" id={`ev-d-${e.name}`}>
                <div><h3>Your labels</h3>
                  {e.labelled ? <Bar k={e.agreed} n={e.labelled} /> : <p className="mu">None yet. Each Right or Wrong you give is how this check's trust is measured.</p>}
                  <p className="mu">{n ? <>{n} wait. <Link to={`?review=${encodeURIComponent(e.name)}`}>Review them one at a time</Link></> : "Nothing waits for review."}</p></div>
                <div><h3>Labelled sets</h3>
                  {sets.length ? <ul className="ev-sets">{sets.map((d: any) => <li key={d.name}><Link to={`?dataset=${encodeURIComponent(d.name)}`}>{d.name}</Link> <span className="mu">{d.example_count} steps</span></li>)}</ul>
                    : <p className="mu">No labelled set yet. A set is steps you mark good or bad; a new version is checked against it.</p>}
                  <p><Link to="?view=labels">Make or open a set</Link></p></div>
                <div><h3>How it checks</h3><p className="mu">Checks {e.target}. {kind(e)}{e.judge ? `, ${e.judge.provider} ${e.judge.model}` : ""}, version {e.version}, {cur.passed} of {cur.runs} passed. {e.description}</p>
                  <p><Link to={`?name=${encodeURIComponent(e.name)}`}>All its results</Link></p></div>
              </div></Expand>
            </li>;
          })}
        </ol> : <p className="ev-blk empty">No check yet. <Link to={`/evaluators/new?project=${project()}`}>Describe one in your own words</Link> and it checks every new step.</p>}
      </StaggerItem>
      <StaggerItem as="p" className="ev-foot mu">To try a change on past leads before it goes live, see <Link to="/experiments">Experiments</Link>.</StaggerItem>
    </Stagger>
  );
}

// What the check learned from her labels (the calibration loop): one line, the proof behind details.
function Learned({ c, name }: { c: any; name: string }) {
  const l = learned(c);
  if (!l) return null;
  return <details className={"ev-learn" + (l.promoted ? " up" : "")}>
    <summary>{l.line}</summary>
    {l.change ? <p>{l.promoted ? "Now it also reads: " : "It tried: "}<q>{l.change}</q></p> : null}
    <p className="mu">{l.gate} {l.reason}</p>
    {l.fixed ? <p><Link to={`?name=${encodeURIComponent(name)}&labelled=true#results`}>See the {l.fixed === 1 ? "step" : `${l.fixed} steps`} it now gets right</Link></p> : null}
  </details>;
}

// Agreement with her labels as a meter, with the 80% trust line marked.
function Meter({ v, bad, label }: { v: number; bad: boolean; label: string }) {
  return <span className="ev-meter" role="img" aria-label={`Agrees with your labels ${pct(v)}, ${label}`} title={`${label} of your labels`}>
    <b className={bad ? "late" : ""}>{pct(v)}</b><span className="track"><i className={bad ? "bad" : ""} style={{ width: `${Math.max(2, v * 100)}%` }}></i><s style={{ left: `${TRUST_OK * 100}%` }}></s></span>
  </span>;
}

function Detail({ name }: { name: string }) {
  const [p] = useSearchParams();
  const passed = p.get("passed"), wrong = p.get("wrong") === "true", labelled = wrong ? "true" : p.get("labelled");
  const { data, error } = useLoad(async () => {
    // shortcut: "wrong" (her label says the check erred) is filtered here over the first 100 labelled steps (the API max page); add a ?wrong= API filter when a check carries more labels
    const params = { ...pageParams(), passed: passed === "true" || passed === "false" ? passed : null, labelled, ...(wrong ? { page: 1, page_size: 100 } : {}) };
    const [e, days, res, ws] = await Promise.all([api.evaluator(name), api.timeseries({ metric: "evaluator_pass_rate", group_by: "evaluator_version" }), api.results(name, params), api.wsSettings().catch(() => null)]);
    days.series = days.series.filter((s: any) => s.labels.evaluator === name);
    if (wrong) { res.items = res.items.filter((r: any) => r.label && !r.label.right); res.total = res.items.length; }
    return { e, days, res, ws };
  }, [useUrlKey()]);
  if (error) return <Problem error={error} />;
  if (!data) return <Skel />;
  const { e, days, res, ws } = data, c = e.custom;
  const Chip = ({ label, patch, on }: { label: string; patch: Record<string, string>; on: boolean }) => (
    <Link className="chip" aria-current={on ? "true" : undefined} to={withParams({ passed: null, labelled: null, wrong: null, page: null, ...patch }) + "#results"} preventScrollReset>{label}</Link>
  );
  return (
    <Stagger>
      <StaggerItem className="crumbs"><Link to={`/evaluators?project=${project()}`}>Evaluators</Link> / {evName(e)}</StaggerItem>
      <StaggerItem className="head">
        <div>
          <h1>{evName(e)}</h1>
          <p className="sub">{c ? <>Yours, approved by {c.approved_by} <Time iso={c.approved_at} /></> : e.description} <span className="mono">{name} v{e.version}</span></p>
          <div className="meta">
            <span>{kind(e)}</span><span>Grades: {e.target}</span>
            <span>Your labels: <b>{e.labelled}</b>{e.labelled ? <>, agree on <b>{pct(e.agreement)}</b></> : null}</span>
          </div>
        </div>
        {e.judge ? <details className="mu"><summary>How it is set up</summary><span className="mono">{e.judge.provider} {e.judge.model}, prompt {e.judge.prompt_id} {e.judge.prompt_version}</span></details> : null}
        {c ? <Link className="btn" to={`/evaluators/new?name=${encodeURIComponent(name)}&project=${project()}`}>New version</Link> : null}
      </StaggerItem>
      {c ? <StaggerItem as="section" className="sheet" style={{ marginBottom: 16 }}><h2>v{e.version} spec</h2>{c.requirement ? <p className="lede">{c.requirement}</p> : null}<SpecView sp={c.spec} /></StaggerItem> : null}
      <StaggerItem className="grid2">
        <section className="sheet"><h2>Pass rate per version</h2><table className="list"><thead><tr><th scope="col">Version</th><th scope="col">Pass rate</th><th scope="col">Grades</th></tr></thead><tbody>
          {e.versions.length ? null : <tr><td colSpan={3} className="note">No grades yet.{ws?.grading === "off" ? <> Grading is off in this workspace, so approved versions wait. Turn it on in <Link to="/settings#judge">Settings</Link>.</> : " The graders run within a few minutes of an approval."}</td></tr>}
          {e.versions.map((v: any) => <tr key={v.version}><td><b>v{v.version}</b>{v.version === e.version ? <> <span className="note">current</span></> : null}</td><td><Bar k={v.passed} n={v.runs} /></td><td>{v.runs}</td></tr>)}
        </tbody></table></section>
        <section className="sheet"><h2>Pass rate by day and version, all projects</h2><Html html={passGrid(days, { link: false, hash: "" })} /></section>
      </StaggerItem>
      <StaggerItem as="section" className="sheet" id="results" style={{ marginTop: 16 }}>
        <div className="head trh"><h2>Results <span className="note"><Num value={res.total} /></span></h2>
          <div className="filters">
            <Chip label="All" patch={{}} on={!passed && !labelled} />{wrong && <Chip label="Wrong" patch={{ wrong: "true" }} on />}
            <Chip label="Failed" patch={{ passed: "false" }} on={passed === "false"} />
            <Chip label="Passed" patch={{ passed: "true" }} on={passed === "true"} />
            <Chip label="Labelled by you" patch={{ labelled: "true" }} on={labelled === "true"} />
          </div>
        </div>
        {res.items.length ? (
          <table className="list"><thead><tr><th scope="col">Lead step</th><th scope="col">Result</th><th scope="col">Why</th><th scope="col">Your label</th><th scope="col">Project</th><th scope="col">Graded</th></tr></thead><tbody>
            {res.items.map((f: any) => (
              <tr key={f.span_id + f.version}>
                <td>{f.trace_id ? <Link to={`/traces/${f.trace_id}?observation=${f.span_id}&tab=grades&project=${f.project}`}>Open the step</Link> : <span className="note">No lead</span>}<small className="mono">{f.span_id}</small></td>
                <td><span className={"grade" + (f.passed ? "" : " bad")}>{f.passed ? "pass" : "fail"} <small>v{f.version}</small></span></td>
                <td className="why">{f.rationale}</td>
                <td>{f.label ? <>{f.label.right ? "Right" : "Wrong"} <span className="note">by {f.label.by === "workspace owner" ? "you" : f.label.by}</span></> : f.in_queue ? <Link to={`?review=${encodeURIComponent(name)}`}>Waits for review</Link> : <span className="note">None</span>}</td>
                <td>{nm("project", f.project)}</td><td className="nw"><Time iso={f.at} /></td>
              </tr>
            ))}
          </tbody></table>
        ) : <p className="empty">No results match. <Link to={withParams({ passed: null, labelled: null, page: null })}>Show all</Link></p>}
        <Html html={pager(res, { hash: "#results" })} />
      </StaggerItem>
      <Limits i={[1]} />
    </Stagger>
  );
}

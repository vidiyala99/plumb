// Opportunities: chronic leaks ranked by pipeline $, each with a fix to test (briefs/incidents.md "two queues",
// briefs/ia-v2.md). The list is the Model's issues (lib/money.ts: GET /channels fixes[] plus the channel leaks past the
// noise), the same figures the Overview prints, so one problem has one $. Each row: its basis (units x $ per unit),
// "Open the N leads" (N and the list from GET /traces with the exact drill params), and "Test this fix" when a replay
// exists, else "Replay next". A row opens the side sheet (?peek=opp:<id>). Replaces /audit.
import { useEffect } from "react";
import { Link } from "react-router-dom";
import { get } from "../lib/api.js";
import { fmtUsd, fmtNum, type Issue } from "../lib/money";
import { loadModel } from "../lib/model";
import { useLoad, Problem, Skel, Time } from "../shell";
import { Chip, PeekLink, STATUS, Sheet, channelName, moneyMath, usePeek, type Inc } from "./Incidents";
import { GrowthHead } from "../components/GrowthHead";
import { opportunitiesGrowth } from "../lib/growth";
import "../incidents.css";

type Trace = { id: string; name: string | null; company: string | null; start: string };
type Opp = Issue & { leads: number | null; incident: Inc | null; label: string };

const math = (o: Issue) => moneyMath(o.units, o.unit, o.usdPerUnit, o.usd);

async function load() {
  const [model, inc] = await Promise.all([loadModel(), get("/incidents").then((r: { items: Inc[] }) => r.items, () => [] as Inc[])]);
  // shortcut: a leak on a channel that already has a fix is the same problem (the API lists that fix in leak.actions); drop the
  // duplicate here until money.ts finish() does it for every page.
  const issues = model.issues.filter((i) => !(i.id.startsWith("leak:") && model.issues.some((j) => j !== i && !j.id.startsWith("leak:") && j.channel === i.channel)));
  const opps: Opp[] = issues.map((i) => ({
    ...i, leads: null, // filled by leadCounts after the list is on screen: one count per row can take seconds on a big log
    // A fix for a warning or a signal is also an incident when it fired: same cause, id without the "warn:" prefix.
    incident: inc.find((x) => x.id === i.id.replace(/^warn:/, "")) || null,
    label: i.id.startsWith("leak:") ? `${channelName(i.channel)}: ${i.behind}` : i.title,
  }));
  return { opps, inc, sample: model.from === "fixture" };
}

const isSignal = (o: Opp) => o.id.startsWith("signal:");
const leadCounts = (opps: Opp[]) => Promise.allSettled(opps.map((o) => (isSignal(o) ? Promise.reject() : get("/traces", { ...o.drill.api, page_size: 1 })) as Promise<{ total: number }>))
  .then((r) => r.map((x) => (x.status === "fulfilled" ? x.value.total : null)));

function OppBody({ o }: { o: Opp }) {
  const { data, error } = useLoad(() => (isSignal(o) ? Promise.resolve(null) : get("/traces", { ...o.drill.api, page_size: 25 })) as Promise<{ items: Trace[]; total: number } | null>, [o.id]);
  return (
    <>
      <header className="inc-sh-h">
        <h2 id="inc-sh-t">{o.label}</h2>
        <p className="inc-sh-usd"><b>{fmtUsd(o.usd)}</b> pipeline at stake</p>
        <p className="note">{math(o)}</p>
      </header>
      <dl className="inc-kv">
        <div><dt>Basis</dt><dd>{o.behind}</dd></div>
        <div><dt>Channel</dt><dd>{channelName(o.channel) || "Every channel"}</dd></div>
      </dl>
      <section>
        <h3>Test the fix</h3>
        <p className="note">{o.replay ? <Link className="btn primary" to={`/experiments?id=${encodeURIComponent(o.replay)}`}>Test this fix in Experiments</Link> : "No test on this fix yet."}</p>
        {o.incident && <p className="note">Also an incident: <Link to={`/incidents?peek=incident:${encodeURIComponent(o.incident.id)}`}>{o.incident.title.replace(/\.$/, "")}</Link> <Chip s={o.incident.status} /></p>}
      </section>
      <section>
        <h3>The leads behind it {data && <span className="note">{fmtNum(data.total)}</span>}</h3>
        {isSignal(o) ? <p><Link className="btn primary" to={o.drill.href}>Open the accounts nobody followed up</Link></p> : error && !data ? <Problem error={error} /> : !data ? <Skel /> : data.items.length ? <ul className="inc-leads">{data.items.map((t) => (
          <li key={t.id}><Link to={`/traces/${encodeURIComponent(t.id)}`}>
            <span className="nm">{t.name || t.id}</span>
            <span className="note">{t.company || ""}</span>
            <span className="note"><Time iso={t.start} /></span>
          </Link></li>))}</ul> : <p className="note">No lead-level rows for this fix: its count comes from a tool, not from leads.</p>}
        {data && data.total > data.items.length && <p className="note">Showing the newest {data.items.length} of {fmtNum(data.total)}.</p>}
      </section>
    </>
  );
}

export default function Opportunities() {
  useEffect(() => { document.title = "Opportunities, Plumb"; }, []);
  const { data, error } = useLoad(load, []);
  const { data: counts } = useLoad(() => (data ? leadCounts(data.opps) : Promise.resolve(null)), [data]);
  const peek = usePeek("opp", (data?.opps || []).map((o) => o.id));
  if (error && !data) return <Problem error={error} />;
  if (!data) return <Skel />;
  const opps = data.opps.map((o, k) => ({ ...o, leads: counts?.[k] ?? null })), top = opps[0], open = opps.find((o) => o.id === peek.open);
  return (
    <div className="inc">
      {/* the head's lever is the top fix, so the lede no longer repeats "Start with" it */}
      <GrowthHead title="Opportunities" of={(ch) => opportunitiesGrowth(ch, data.inc)}>
        <div className="head"><p className="sub inc-lede">{top
          ? <>{fmtNum(opps.length)} fixes worth <b>{fmtUsd(opps.reduce((n, o) => n + o.usd, 0))}</b> pipeline, ranked by $.</>
          : "No chronic leak is costing pipeline right now."}{data.sample && <> Demo data.</>}</p>
        <Link className="btn" to="/incidents">What broke: Incidents</Link></div>
      </GrowthHead>

      <section className="sheet inc-list" aria-label="Opportunities, ranked by pipeline at stake">
        {opps.length ? <ol>{opps.map((o, k) => (
          <li key={o.id} className="opp-row">
            <span className="opp-rank" aria-hidden="true">{k + 1}</span>
            <div className="opp-main">
              <h2 className="opp-title">{o.label}</h2>
              <span className="inc-meta">{o.id.startsWith("leak:") ? math(o) : o.behind}<span className="sep">{channelName(o.channel) || "Every channel"}</span></span>
              <div className="opp-acts">
                <PeekLink id={`opp:${o.id}`} className="btn">{o.leads != null ? `Open the ${fmtNum(o.leads)} lead${o.leads === 1 ? "" : "s"}` : isSignal(o) ? "Open the accounts" : "Open the leads"}</PeekLink>
                {o.replay ? <Link to={`/experiments?id=${encodeURIComponent(o.replay)}`}>Test this fix</Link> : null}
                {o.incident && <Link to={`/incidents?peek=incident:${encodeURIComponent(o.incident.id)}`}>Incident: {STATUS[o.incident.status].toLowerCase()}</Link>}
              </div>
            </div>
            <span className="inc-usd" title={math(o)}><b>{fmtUsd(o.usd)}</b><span className="note">at stake</span></span>
          </li>))}</ol>
          : <p className="empty inc-empty">Nothing ranked yet. Opportunities appear once a channel has a month of history to compare against.</p>}
      </section>
      {open && peek.open && <Sheet p={peek} noun="Opportunity"><OppBody o={open} /></Sheet>}
    </div>
  );
}

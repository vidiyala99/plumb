// Accounts (/traces, nav "Accounts"; briefs/HANDOFF.md "Owner note 22:48", page-audit-2026-12-07.md "Accounts"):
// how much pipeline her accounts carry, how it stands (won, open, lost), which open incident each belongs to, and one
// row per account (people nested). Toggle Accounts | Leads | Deals; filters are the API params as removable chips, so
// the Overview, Incidents and Opportunities drills land here. A row opens the account's trace; an incident chip opens
// the incident's side sheet (?peek=incident:<id>).
import { useEffect, type FormEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { nm, withParams, pageParams, pager } from "../lib/ui.js";
import { fmtUsd as usd, fmtNum } from "../lib/money";
import { filtersOf, summary, type Account } from "../lib/accounts.ts";
import { loadAccounts, allAccounts, allDeals, type Loaded } from "../lib/accounts.load.ts";
import { accountsGrowth } from "../lib/growth.ts";
import { GrowthHead } from "../components/GrowthHead";
import { Html, Problem, Skel, Time, useLoad } from "../shell";
import { Stagger, StaggerItem } from "../motion";
import { PeekLink, Sheet, usePeek, channelName, toolName } from "./Incidents";
import type { ReactNode } from "react";
import TraceTable, { Ladder } from "./TraceTable";
import "../accounts.css";

const VIEWS = [["accounts", "Accounts"], ["leads", "Leads"], ["deals", "Deals"]] as const;
const plural = (n: number, w: string) => `${fmtNum(n)} ${n === 1 ? w : w === "person" ? "people" : w + "s"}`;
const label = (s: string) => s.replace(/_/g, " ").toLowerCase().replace(/^./, (x) => x.toUpperCase());
const TOOLS: Record<string, string> = { hubspot: "HubSpot forms", "linkedin-ads": "LinkedIn Ads" };
const tool = (t: string | null) => (t && toolName(t) === t ? TOOLS[t] || label(t) : toolName(t));
const SAY: Record<string, string> = { stalled_first_email: "emailed, no reply", no_first_email: "never contacted", yes: "qualified", unqualified: "marked unqualified" };
const say = (k: string, v: string) => (k === "outcome" || k === "qualified") && SAY[v] ? SAY[v] : k === "evaluator_failing" ? nm("evaluator", v) : k === "channel" ? channelName(v)! : k === "source_tool" ? tool(v)! : k === "project" ? nm("project", v)
  : k === "at" ? v.split(",").map((s) => nm("stage", s)).join(", ") : k === "team" || k === "q" ? v : label(v.replace(/,/g, " or ")); // a list param (deals=won,lost) reads "Won or lost"
const X = () => <svg width="9" height="9" viewBox="0 0 9 9" aria-hidden="true"><path d="M1 1 L8 8 M8 1 L1 8" stroke="currentColor" strokeWidth="1.6" /></svg>;

// The account's row link: its trace when the API serves it; on demo data the trace ids are not in the API, so the row
// opens the Leads view searched by its domain (shortcut: drop once the deployed Worker serves GET /accounts).
const openHref = (a: Account, from: Loaded["from"]) => from === "api" ? `/traces/${encodeURIComponent(a.id)}` : `/traces?view=leads&q=${encodeURIComponent(a.account)}`;

function Money({ a }: { a: Account }) {
  if (!a.deals) return <span className="none">No deal yet</span>;
  return <span className="ac-usd"><b>{usd(a.pipeline_usd)}</b>
    <small className={a.deal_outcome === "lost" ? "lost" : a.deal_outcome === "won" ? "won" : ""}>
      {a.deal_outcome === "won" ? `Won ${usd(a.won_usd)}` : a.deal_outcome === "lost" ? `Lost: ${a.lost_reason}` : `Open, ${plural(a.deals, "deal")}`}</small></span>;
}

function AccountRows({ d }: { d: Loaded }) {
  const pp = pageParams("", 25), total = d.items.length, total_pages = Math.ceil(total / pp.page_size);
  const rows = d.items.slice((pp.page - 1) * pp.page_size, pp.page * pp.page_size);
  if (!rows.length) return <p className="empty">No account matches these filters. <a href="/traces">Show every account</a></p>;
  return (<>
    <table className="list ac-list"><thead><tr><th scope="col">Account</th><th scope="col">Furthest stage</th><th scope="col">Came in through</th><th scope="col">Pipeline</th><th scope="col">Open incident</th><th scope="col">Last touch</th></tr></thead>
      <tbody>{rows.map((a) => <tr key={a.id}>
        <td className="lead"><Link to={openHref(a, d.from)}>{a.name}</Link><small>{[a.team, a.vertical && label(a.vertical)].filter(Boolean).join(", ") || "No team in the CRM"}</small>
          <details className="ac-people"><summary>{plural(a.people.length, "person")}{a.people.length < a.people_total ? ` of ${a.people_total}` : ""}</summary>
            <ul>{a.people.map((x) => <li key={x.id}>{d.from === "api" ? <Link to={`/traces/${encodeURIComponent(x.id)}`}>{x.name}</Link> : <span>{x.name}</span>}
              <span className="note">{[channelName(x.funnel), tool(x.source_tool), nm("stage", x.current_stage)].filter(Boolean).join(", ")}</span></li>)}</ul></details></td>
        <td data-label="Stage"><Ladder stage={a.furthest_stage} /> <span className="note">{nm("stage", a.furthest_stage)}</span></td>
        <td data-label="Through">{a.channels.map((c) => channelName(c)).join(", ")}<small>{a.source_tools.map(tool).join(", ")}</small></td>
        <td data-label="Pipeline"><Money a={a} /></td>
        <td data-label="Incident">{a.incident ? <PeekLink id={`incident:${a.incident.id}`} className="ac-inc" label={`${a.incident.title} ${usd(a.incident.usd_at_stake)} at stake. Open details`}>{a.incident.title.replace(/\.$/, "")}</PeekLink> : <span className="none">None</span>}</td>
        <td data-label="Last touch"><Time iso={a.last_touch} /></td></tr>)}</tbody></table>
    <Html html={pager({ page: pp.page, page_size: pp.page_size, total, total_pages }, { options: [25, 50, 100] })} />
  </>);
}

// Pipeline by where each account's deals stand: one bar, labelled, so the split never rests on color alone.
function Split({ s }: { s: ReturnType<typeof summary> }) {
  const parts = ([["won", "Won", s.byOutcome.won], ["open", "Open", s.byOutcome.open], ["lost", "Lost", s.byOutcome.lost]] as const).filter(([, , x]) => x.usd > 0);
  if (!s.pipeline) return null;
  return (
    <figure className="ac-split" aria-label={parts.map(([, l, x]) => `${l} ${usd(x.usd)} on ${plural(x.accounts, "account")}`).join(", ")}>
      <div className="ac-bar">{parts.map(([k, l, x]) => <Link key={k} to={withParams({ deals: k, page: null })} className={k} style={{ flexGrow: x.usd }} title={`${l}: ${usd(x.usd)} on ${plural(x.accounts, "account")}. Show them`} aria-hidden="true" tabIndex={-1} />)}</div>
      <figcaption>{parts.map(([k, l, x]) => <Link key={k} to={withParams({ deals: k, page: null })} className={k}><i aria-hidden="true" />{l} <b>{usd(x.usd)}</b> <span className="note">{plural(x.accounts, "account")}</span></Link>)}</figcaption>
    </figure>
  );
}

function AccountsView({ params, tools, deals }: { params: Record<string, string>; tools: ReactNode; deals: string | null }) {
  const all = useLoad(() => loadAccounts(params), [JSON.stringify(params)]);
  if (all.error) return <Problem error={all.error} />;
  if (!all.data) return <Skel />;
  // ?deals=won|open|lost (or a list, won,lost = closed): the Won / Open / Lost split and the growth head link here;
  // /accounts has no such param, so it filters the rows
  // ?team=: GET /accounts matches an account when any of its leads is on that team, so a row could show another team
  // under the chip; keep the accounts whose own team it is (the team each row shows, and the one the growth head counts)
  const keep = (a: Account) => (!deals || deals.split(",").includes(a.deal_outcome as string)) && (!params.team || a.team === params.team);
  const d = { data: deals || params.team ? { ...all.data, items: all.data.items.filter(keep) } : all.data };
  const s = summary(d.data.items);
  return (<>
    <StaggerItem className="ac-head">
      <p className="ac-lede"><b>{fmtNum(s.withPipeline)}</b> {s.withPipeline === 1 ? "account carries" : "accounts carry"} <b>{usd(s.pipeline)}</b> pipeline{s.incidents.length
        ? <>; <b className="late">{usd(s.atStake)}</b> at stake in {plural(s.incidents.length, "open incident")}.</> : "; none is in an open incident."}</p>
      {/* the growth head names the one place to start, so this line no longer names a second one */}
      <p className="sub">{plural(s.accounts, "account")} in all{d.data.from === "sample" ? ", demo data" : ""}.
        {d.data.skipped.length > 0 && <> Demo data cannot filter by {d.data.skipped.map((k) => label(k)).join(", ")}; those filters are not applied.</>}</p>
      <Split s={s} />
    </StaggerItem>
    {tools}
    <StaggerItem as="section" className="sheet" aria-label="Accounts"><AccountRows d={d.data} /></StaggerItem>
    <IncidentPeek items={d.data.items} from={d.data.from} ids={s.incidents.map((i) => i.id)} />
  </>);
}

// The incident's side sheet, from this page's rows: what is at stake and which of these accounts are in it.
function IncidentPeek({ items, from, ids }: { items: Account[]; from: Loaded["from"]; ids: string[] }) {
  const p = usePeek("incident", ids);
  if (!p.open) return null;
  const inc = items.find((a) => a.incident?.id === p.open)!.incident!, members = items.filter((a) => a.incident?.id === p.open);
  return (
    <Sheet p={p} noun="Incident">
      <header className="inc-sh-h"><h2 id="inc-sh-t">{inc.title}</h2><p className="inc-sh-usd"><b>{usd(inc.usd_at_stake)}</b> pipeline at stake</p></header>
      <section><h3>{plural(members.length, "account")} here in it</h3>
        <ul className="inc-leads">{members.map((a) => <li key={a.id}><Link to={openHref(a, from)}>
          <span className="nm">{a.name}</span><span className="note">{a.deals ? usd(a.pipeline_usd) : "No deal yet"}</span>
          <span className="note">{nm("stage", a.furthest_stage)}, {a.channels.map((c) => channelName(c)).join(", ")}</span></Link></li>)}</ul></section>
      <p><Link className="btn primary" to={`/incidents?peek=incident:${encodeURIComponent(inc.id)}`}>Open the incident</Link></p>
    </Sheet>
  );
}

function DealsView({ params, tools }: { params: Record<string, string>; tools: ReactNode }) {
  const d = useLoad<any[]>(() => allDeals(params), [JSON.stringify(params)]);
  if (d.error) return <Problem error={d.error} />;
  if (!d.data) return <Skel />;
  const sum = (o?: string) => d.data!.filter((t) => !o || t.outcome === o).reduce((s, t) => s + (t.deal?.amount ?? 0), 0);
  const pp = pageParams("", 25), total = d.data.length, rows = d.data.slice((pp.page - 1) * pp.page_size, pp.page * pp.page_size);
  return (<>
    <StaggerItem className="ac-head"><p className="ac-lede"><b>{fmtNum(total)}</b> {total === 1 ? "deal carries" : "deals carry"} <b>{usd(sum())}</b> pipeline; <b>{usd(sum("won"))}</b> won, <b className="late">{usd(sum("lost"))}</b> lost.</p></StaggerItem>
    {tools}
    <StaggerItem as="section" className="sheet" aria-label="Deals">{rows.length
      ? <><table className="list ac-list"><thead><tr><th scope="col">Deal</th><th scope="col">Amount</th><th scope="col">Where it stands</th><th scope="col">Team</th><th scope="col">Last touch</th></tr></thead>
        <tbody>{rows.map((t) => <tr key={t.id}>
          <td className="lead"><Link to={`/traces/${encodeURIComponent(t.id)}`}>{t.deal?.name || t.name}</Link><small>{t.company || t.account || "No company"}</small></td>
          <td data-label="Amount"><b className="ac-amt">{t.deal?.amount != null ? usd(t.deal.amount) : "No amount"}</b></td>
          <td data-label="Stands">{t.outcome === "won" ? <span className="ac-won">Won</span> : t.outcome === "lost" ? <span className="ac-lost">Lost: {t.deal?.lost_reason || "No reason given"}</span> : "Open"}</td>
          <td data-label="Team">{t.team || <span className="none">None</span>}</td>
          <td data-label="Last touch"><Time iso={t.end} /></td></tr>)}</tbody></table>
        <Html html={pager({ page: pp.page, page_size: pp.page_size, total, total_pages: Math.ceil(total / pp.page_size) }, { options: [25, 50, 100] })} /></>
      : <p className="empty">No deal matches these filters.</p>}</StaggerItem>
  </>);
}

export default function Traces() {
  const [p] = useSearchParams();
  const navigate = useNavigate();
  useEffect(() => { document.title = "Accounts, Plumb"; }, []);
  const view = VIEWS.find(([k]) => k === p.get("view"))?.[0] || "accounts";
  const { api, chips } = filtersOf(p, say);
  // the growth head reads every account (one cached load), whatever the filters below show
  const every = useLoad(() => (view === "accounts" ? allAccounts() : Promise.resolve(null)), [view]);
  const search = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    navigate(withParams({ q: (new FormData(e.currentTarget).get("q") as string) || null, page: null }));
  };
  const clear = withParams({ ...Object.fromEntries(chips.map((c) => [c.key, null])), page: null, peek: null });
  const tools = (
      <StaggerItem className="ac-tools">
        <form className="search" role="search" onSubmit={search} key={p.get("q") || ""}><label className="vh" htmlFor="aq">Search</label>
          <input id="aq" name="q" type="search" placeholder={view === "deals" ? "Deal or company" : "Name, company, email"} defaultValue={p.get("q") || ""} /></form>
        {chips.length > 0 && <div className="filters">{chips.map((c) => <Link key={c.key} className="chip on" to={withParams({ [c.key]: null, page: null })} aria-label={`Remove filter ${c.label}`}>{c.label} <X /></Link>)}
          <Link className="chip" to={clear}>Clear all</Link></div>}
      </StaggerItem>);
  return (
    <Stagger className="ac">
      {view === "accounts" && <StaggerItem><GrowthHead title="Accounts" of={every.data ? (ch) => accountsGrowth(ch, every.data!.items) : null} /></StaggerItem>}
      <StaggerItem className="head ac-top">{view !== "accounts" && <h1>Accounts</h1>}
        <nav className="ac-views" aria-label="Show">{VIEWS.map(([k, l]) => <Link key={k} to={withParams({ view: k === "accounts" ? null : k, page: null, peek: null })} aria-current={k === view ? "page" : undefined}>{l}</Link>)}</nav></StaggerItem>
      {view === "accounts" ? <AccountsView params={api} tools={tools} deals={p.get("deals")} />
        : view === "deals" ? <DealsView params={api} tools={tools} />
        : <><StaggerItem className="ac-head"><p className="ac-lede">Every lead, newest first.</p><p className="sub">Open one to see each step across your tools, with its account's pipeline and open incident on top.</p></StaggerItem>
          {tools}<StaggerItem as="section" className="sheet" aria-label="Leads"><TraceTable params={api} /></StaggerItem></>}
    </Stagger>
  );
}

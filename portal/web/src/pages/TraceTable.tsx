// The Leads view of Accounts (/traces?view=leads): one row per lead from GET /traces with the page's filter params,
// server pagination ("1-10 of N", page in the URL). The filter chips and search live on the page (Traces.tsx).
import { Link } from "react-router-dom";
import { api } from "../lib/api.js";
import { nm, dur, pageParams, pager } from "../lib/ui.js";
import { ROWS, lead } from "../lib/charts.js";
import { Html, Problem, Skel, Time, useLoad, useUrlKey } from "../shell";

// Furthest stage as five boxes; meeting and deal fill green. Shared with the account rows.
export const Ladder = ({ stage }: { stage: string }) => {
  const at = ROWS.indexOf(stage);
  return (
    <span className="ladder" role="img" aria-label={`Reached ${nm("stage", stage)}`}>
      {ROWS.map((k, i) => <i key={k} className={i <= at ? "on" + (k === "meeting" || k === "deal" ? " met" : "") : ""} title={nm("stage", k)}></i>)}
    </span>
  );
};
const Flags = ({ list }: { list: string[] }) => list.length
  ? <>{list.map((x, i) => <span key={x}>{i ? " " : ""}<span className="flag" title={x}>{nm("monitor", x)}</span></span>)}</>
  : <span className="none">None</span>;

export default function TraceTable({ params }: { params: Record<string, string> }) {
  const pp = pageParams();
  const res = useLoad<any>(() => api.traces({ ...params, kind: "lead", sort: "-start", ...pp }), [useUrlKey()]);
  if (res.error) return <Problem error={res.error} />;
  if (!res.data) return <Skel />;
  const page = res.data;
  if (!page.items.length) return <p className="empty">No lead matches these filters.</p>;
  return (<>
    <table className="list"><thead><tr><th scope="col">Lead</th><th scope="col">Furthest stage</th><th scope="col">Waiting</th><th scope="col">Alerts</th><th scope="col">Entered</th></tr></thead>
      <tbody>{page.items.map((r: any) => { const t = lead(r); return <tr key={t.id}>
        <td className="lead"><Link to={`/traces/${encodeURIComponent(t.id)}`}>{t.name}</Link><small>{t.co || "No company"}</small></td>
        <td><Ladder stage={t.last} /> <span className="note">{nm("stage", t.last)}</span></td>
        <td data-label="Waiting">{t.last === "deal" ? <span className="note">Done</span> : `${dur(t.wait_h)} at ${nm("stage", t.last)}`}</td>
        <td data-label="Alerts"><Flags list={t.alerts} /></td>
        <td data-label="Entered"><Time iso={r.start} /></td></tr>; })}</tbody></table>
    <Html html={pager(page)} />
  </>);
}

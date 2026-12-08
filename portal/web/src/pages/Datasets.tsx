// Labelled sets (route /datasets until routes.tsx sends it to /evaluators; Evaluators shows these at ?view=labels and
// ?dataset=): her labelled use cases (spans marked good or bad, with a note) that evaluator previews check agreement
// against. List (server pages) and one dataset (?name=; examples paged in the URL), where each example can flip,
// take a note or go. Examples are added from any trace step or annotation item ("Add to a labelled dataset").
import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { api } from "../lib/api.js";
import { nm, pageParams, pager, project } from "../lib/ui.js";
import { useLoad, useUrlKey, Problem, Skel, Html, Time } from "../shell";
import { Stagger, StaggerItem, Num } from "../motion";
import { DS_NAME } from "../components/DsAdd";

const ExChip = ({ x }: { x: string }) => <span className={`grade${x === "pass" ? "" : " bad"}`}>{x === "pass" ? "Good, should pass" : "Bad, should fail"}</span>;

export default function Datasets() {
  const [p] = useSearchParams();
  useEffect(() => { document.title = "Datasets, Plumb"; }, []);
  const name = p.get("name");
  return name ? <DatasetDetail key={name} name={name} /> : <DatasetList />;
}

export function DatasetList() {
  const navigate = useNavigate();
  const { data: res, error } = useLoad(() => api.evalDatasets(pageParams()), [useUrlKey()]);
  const [out, setOut] = useState("");
  if (error) return <Problem error={error} />;
  if (!res) return <Skel />;
  const proj = project();
  const create = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = e.currentTarget.elements as any, n = f.name.value.trim();
    if (!DS_NAME.test(n)) return setOut("Use lower-case letters, digits, - or _.");
    if (res.items.some((d: any) => d.name === n)) return setOut(`${n} exists.`);
    try { await api.putEvalDataset(n, { description: f.description.value.trim() || null, examples: [] }); navigate(`/evaluators?dataset=${encodeURIComponent(n)}`); }
    catch (err: any) { setOut(`${err.title}. ${err.detail || ""}`); }
  };
  return (
    <Stagger>
      <StaggerItem className="crumbs"><Link to="/evaluators">Evaluators</Link> / Labelled sets</StaggerItem>
      <StaggerItem className="head"><div><h1>Labelled sets</h1><p className="sub">Steps you marked good or bad. A new grader version is checked against them before it goes live.</p></div></StaggerItem>
      <StaggerItem className="grid2 dsg">
        <section className="sheet">{res.items.length ? <>
          <table className="list"><thead><tr><th scope="col">Dataset</th><th scope="col">Examples</th><th scope="col">Updated</th></tr></thead><tbody>
            {res.items.map((d: any) => <tr key={d.name}><td className="lead"><Link to={`/evaluators?dataset=${encodeURIComponent(d.name)}`}>{d.name}</Link>{d.description && <small>{d.description}</small>}</td>
              <td data-label="Examples"><b>{d.example_count}</b></td><td className="nw"><Time iso={d.updated_at} /></td></tr>)}
          </tbody></table><Html html={pager(res)} /></>
          : <p className="empty">No labelled dataset yet. Make one here, then add steps to it from any <Link to={`/traces?project=${proj}`}>trace</Link> or from <Link to="/evaluators?review=all">Review</Link>.</p>}</section>
        <section className="sheet" aria-labelledby="h-new"><h2 id="h-new">New dataset</h2><form className="form wide" id="new" noValidate onSubmit={create}>
          <label className="fld">Name<input name="name" required placeholder="enterprise-firsts" spellCheck={false} autoComplete="off" /></label>
          <label className="fld">What it is for, optional<input name="description" maxLength={2000} placeholder="First emails to enterprise leads" autoComplete="off" /></label>
          <div className="row2"><button className="btn primary" type="submit">Create</button><span className={out ? "errline" : "note"} role="status">{out}</span></div>
          <p className="note">Then open a lead's step or an annotation item and use Add to a labelled dataset.</p></form></section>
      </StaggerItem>
    </Stagger>
  );
}

type Ex = { span_id: string; expected: "pass" | "fail"; note: string | null };

export function DatasetDetail({ name }: { name: string }) {
  const urlKey = useUrlKey();
  const { data: ds, error, setData } = useLoad(() => api.evalDataset(name), [name]);
  const [msg, setMsg] = useState<{ text: string; bad?: boolean }>({ text: "" });
  const { page, page_size: per } = pageParams();
  const ex: Ex[] = ds?.examples ?? [], total = ex.length, pages = Math.max(1, Math.ceil(total / per)), cur = Math.min(page, pages);
  const slice = ex.slice((cur - 1) * per, cur * per), ids = slice.map((x) => x.span_id).join(",");
  // Each example names its lead: the span gives the trace, the traces endpoint (id=, 20 at a time) gives the name.
  // Keyed on the visible span ids, so a flip or a note does not refetch them.
  const looked = useLoad(async () => {
    const spans = await Promise.all(slice.map((x) => api.span(x.span_id).catch(() => null)));
    const tids = [...new Set(spans.filter(Boolean).map((s: any) => s.trace_id))];
    const leads = new Map<string, any>();
    for (let i = 0; i < tids.length; i += 20) (await api.traces({ id: tids.slice(i, i + 20), page_size: 20 })).items.forEach((t: any) => leads.set(t.id, t));
    return new Map(slice.map((x, k) => [x.span_id, spans[k] && { s: spans[k], t: leads.get(spans[k].trace_id) }]));
  }, [ids, urlKey]);
  if (error) return <Problem error={error} />;
  if (!ds) return <Skel />;
  const proj = project(), good = ex.filter((x) => x.expected === "pass").length;
  const save = async (examples: Ex[], ok: string) => {
    setMsg({ text: "Saving" });
    try { setData((await api.putEvalDataset(name, { description: ds.description, examples })).data); setMsg({ text: ok }); }
    catch (e: any) { setMsg({ bad: true, text: `Not saved: ${e.title}. ${e.detail || ""}` }); }
  };
  // The old page saved on the input's change event (blur or Enter, only when the value changed).
  const note = (x: Ex, v: string) => { const n = v.trim() || null; if (n !== (x.note || null)) save(ex.map((y) => (y.span_id === x.span_id ? { ...y, note: n } : y)), "Note saved."); };
  return (
    <Stagger>
      <StaggerItem className="crumbs"><Link to="/evaluators">Evaluators</Link> / <Link to="/evaluators?view=labels">Labelled sets</Link> / {name}</StaggerItem>
      <StaggerItem className="head"><div><h1>{name}</h1><p className="sub">{ds.description || "Labelled steps"} <span className="note">updated <Time iso={ds.updated_at} /></span></p>
        <div className="meta"><span className="rate"><span className="rbar split2" role="img" aria-label={`${good} good, ${total - good} bad`}><i style={{ width: `${total ? (100 * good) / total : 0}%` }}></i></span><b><Num value={good} /></b> good, <b><Num value={total - good} /></b> bad</span></div></div>
        <Link className="btn primary" to={`/evaluators/new?dataset=${encodeURIComponent(name)}&project=${proj}`}>Draft an evaluator against it</Link></StaggerItem>
      <StaggerItem as="section" className="sheet">{total ? <>
        <table className="list"><thead><tr><th scope="col">Lead and step</th><th scope="col">Should</th><th scope="col">Note</th><th scope="col"><span className="vh">Actions</span></th></tr></thead><tbody>
          {slice.map((x) => { const l = looked.data?.get(x.span_id); return <tr key={x.span_id}>
            <td className="lead">{l ? <><Link to={`/traces/${encodeURIComponent(l.s.trace_id)}?observation=${encodeURIComponent(l.s.id)}`}>{l.t ? l.t.name + (l.t.company ? ", " + l.t.company : "") : "Open the lead"}</Link><small>{nm("span", l.s.name)} <Time iso={l.s.start} /></small></>
              : looked.data?.has(x.span_id) && <span className="note">Step gone</span>}<small className="mono">{x.span_id}</small></td>
            <td><button className="linkbtn" type="button" title="Switch good and bad" onClick={() => save(ex.map((y) => (y.span_id === x.span_id ? { ...y, expected: y.expected === "pass" ? "fail" : "pass" } : y)), "Switched.")}><ExChip x={x.expected} /></button></td>
            <td><input className="inl" aria-label="Note" defaultValue={x.note || ""} placeholder="Add a note" onBlur={(e) => note(x, e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} /></td>
            <td className="nw"><button className="btn sm" type="button" onClick={() => save(ex.filter((y) => y.span_id !== x.span_id), "Removed.")}>Remove</button></td></tr>; })}
        </tbody></table>
        <Html html={pager({ page: cur, page_size: per, total, total_pages: pages })} /></>
        : <p className="empty">Empty. Open any lead's step in <Link to={`/traces?project=${proj}`}>Traces</Link> or a verdict in <Link to="/evaluators?review=all">Review</Link> and use Add to a labelled dataset.</p>}
        <p className={msg.bad ? "errline" : "note"} role="status">{msg.text}</p></StaggerItem>
    </Stagger>
  );
}

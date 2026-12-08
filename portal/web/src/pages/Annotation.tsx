// Review: check a grader before you trust it (owner 22:52, folded into Evaluators as "Review N verdicts"). One verdict
// at a time in plain words: the claim, what the step was given and said, Right / Wrong (keys 1 / 2), raw JSON behind a
// toggle. Each click appends one `review` row through POST .../feedback/{id}/label with an Idempotency-Key made once per
// click and reused on retry. Keyboard moves do not animate (react-style.md).
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, label, settings, saveSettings, ApiError } from "../lib/api.js";
import { nm, evName, REJECTED } from "../lib/ui.js";
import { useLoad, Problem, Skel, Time } from "../shell";
import { DsAdd } from "../components/DsAdd";
import "./evaluators.css";

// The route /annotation until routes.tsx sends it to /evaluators?review=all.
export default function Annotation() { return <Review evaluator={null} />; }

// Pending verdicts for one grader (null: every grader).
// shortcut: reads the first 100 pending items of the first queue; page through when a queue holds more.
export function Review({ evaluator }: { evaluator: string | null }) {
  useEffect(() => { document.title = "Review results, Plumb"; }, []);
  const { data, error } = useLoad(async () => {
    const [queues, evs] = await Promise.all([api.queues(), api.evaluators({ page_size: 100 })]);
    const Q = queues.items[0];
    const items = Q ? (await api.queueItems(Q.name, { status: "pending", page_size: 100 })).items : [];
    const names = new Map<string, string>(evs.items.map((e: any) => [e.name, evName(e)]));
    return { items: items.filter((f: any) => !REJECTED.has(f.evaluator) && (!evaluator || f.evaluator === evaluator)), names };
  }, [evaluator]);
  if (error) return <Problem error={error} />;
  if (!data) return <Skel />;
  return <One items={data.items} names={data.names} title={evaluator ? data.names.get(evaluator) || evaluator : "every check"} />;
}

const words = (k: string) => k.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
const plain = (v: unknown) => typeof v === "string" || typeof v === "number" || (Array.isArray(v) && v.every((x) => typeof x === "string"));
// What the graded step was given, in plain lines (strings, numbers, lists of strings); everything else is in the raw view.
function Given({ s }: { s: any }) {
  const inp = s.inputs?.inputs ?? s.inputs ?? {}, out = s.outputs?.output;
  const rows = Object.entries(inp).filter(([, v]) => plain(v));
  return <dl className="ev-given">
    {rows.map(([k, v]) => [<dt key={k + "t"}>{words(k)}</dt>, <dd key={k + "d"}>{Array.isArray(v) ? <ul>{v.map((x, i) => <li key={i}>{x}</li>)}</ul> : String(v)}</dd>])}
    {typeof out === "string" ? <><dt>It said</dt><dd className="said">{out}</dd></> : null}
  </dl>;
}

function One({ items, names, title }: { items: any[]; names: Map<string, string>; title: string }) {
  const [i, setI] = useState(0);
  const [done, setDone] = useState(() => new Map<string, boolean>());
  const [msg, setMsg] = useState("");
  const [by, setBy] = useState(() => settings().by || "");
  const [span, setSpan] = useState<{ id: string; s?: any; err?: string } | null>(null);
  const byRef = useRef<HTMLInputElement>(null);
  const f = items[i], left = items.length - done.size;

  // The graded step; a late answer for a verdict we already left is dropped.
  useEffect(() => {
    if (!f) return;
    let live = true;
    setSpan({ id: f.id });
    api.span(f.span_id).then((s: any) => live && setSpan({ id: f.id, s }), (e: any) => live && setSpan({ id: f.id, err: e.message }));
    return () => { live = false; };
  }, [f?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  async function commit(right: boolean) {
    const who = by.trim();
    if (!who) { setMsg("Add your name in Signed as, then answer again."); byRef.current?.focus(); return; }
    saveSettings({ by: who });
    const idem = `lbl-${crypto.randomUUID()}`; // once per click, reused on the one retry
    setMsg("Saving");
    for (let t = 0; t < 2; t++) {
      try { await label(f.id, { right, by: who }, idem); break; }
      catch (e: any) { if (!(e instanceof ApiError && e.status === 0) || t) { setMsg(`Not saved: ${e.title}. ${e.detail}`); return; } }
    }
    const next = new Map(done).set(f.id, right);
    setDone(next);
    setMsg(`Saved: ${right ? "right" : "wrong"}.`);
    const k = items.findIndex((x, k) => k > i && !next.has(x.id));
    setI(k >= 0 ? k : items.length);
  }

  const onKey = useRef<(e: KeyboardEvent) => void>(() => {});
  onKey.current = (e) => {
    if ((e.target as Element).closest?.("input, textarea, select") || e.metaKey || e.ctrlKey || e.altKey || !f) return;
    const act = ({ 1: () => commit(true), 2: () => commit(false), ArrowRight: () => setI(Math.min(items.length - 1, i + 1)), ArrowLeft: () => setI(Math.max(0, i - 1)) } as Record<string, () => void>)[e.key];
    if (act) { e.preventDefault(); act(); }
  };
  useEffect(() => {
    const h = (e: KeyboardEvent) => onKey.current(e);
    document.addEventListener("keydown", h);
    return () => document.removeEventListener("keydown", h);
  }, []);

  const back = <Link to="/evaluators">Evaluators</Link>;
  if (!items.length) return <div className="ev"><p className="crumbs">{back} / Review</p><section className="ev-blk ev-done"><h1>Nothing waits for review on {title}</h1><p className="sub">Every result in the queue has your answer. <Link to="/evaluators">Back to Evaluators</Link></p></section></div>;
  if (!f) return <div className="ev"><p className="crumbs">{back} / Review</p><section className="ev-blk ev-done"><h1>All {items.length} results reviewed</h1>
    <p className="sub">{[...done.values()].filter((x) => !x).length} marked wrong. Agreement on Evaluators counts them on its next load.</p><p><Link className="btn primary" to="/evaluators">Back to Evaluators</Link></p></section></div>;
  const s = span && span.id === f.id ? span : null;
  return (
    <div className="ev">
      <p className="crumbs">{back} / Review {title}</p>
      <div className="ev-head"><div><h1>Is this check right?</h1><p className="sub">Result {i + 1} of {items.length}, {left} left. Your answers decide how far this check can be trusted.</p></div></div>
      <div className="ev-review">
        <section className="ev-blk ev-claim" aria-live="polite">
          <p className="who">{f.lead ? `${f.lead.name}${f.lead.company ? ", " + f.lead.company : ""}` : "No lead"} <span className="mu">{nm("project", f.project)}, <Time iso={f.at} /></span></p>
          <h2><span className={"ev-verdict" + (f.passed ? "" : " bad")}>{f.passed ? "Passed" : "Failed"}</span> {names.get(f.evaluator) || f.evaluator}</h2>
          <p className="claim">{f.rationale}</p>
          {!s || (!s.s && !s.err) ? <p className="mu">Loading what the step was given</p>
            : s.err ? <p className="mu">Could not load the step: {s.err}</p>
            : <><h3>What the step was given</h3><Given s={s.s} /></>}
          <details className="ev-raw"><summary>Raw</summary><pre>{JSON.stringify(s?.s ? { verdict: f, step: { inputs: s.s.inputs, outputs: s.s.outputs } } : f, null, 2)}</pre></details>
          {f.trace_id ? <p><Link to={`/traces/${encodeURIComponent(f.trace_id)}?observation=${encodeURIComponent(f.span_id)}&tab=grades`}>Open the account's trace</Link></p> : null}
        </section>
        <aside className="ev-blk ev-answer" aria-label="Your answer">
          <div className="opts" role="group" aria-label="Is the check right">
            <button className="btn ev-big" type="button" onClick={() => commit(true)}><kbd>1</kbd> Right</button>
            <button className="btn ev-big" type="button" onClick={() => commit(false)}><kbd>2</kbd> Wrong</button>
          </div>
          <button className="linkbtn" type="button" onClick={() => setI(Math.min(items.length, i + 1))}>Skip</button>
          <label className="fld">Signed as<input ref={byRef} value={by} onChange={(e) => setBy(e.target.value)} placeholder="Your name" autoComplete="name" /></label>
          <p className="mu" role="status">{msg}</p>
          <DsAdd key={f.span_id} spanId={f.span_id} />
        </aside>
      </div>
    </div>
  );
}

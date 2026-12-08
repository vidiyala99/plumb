// Context docs (ICP, pricing, messaging) her LLM judges and the evaluator drafter read. The API replaces the whole
// set on each PUT, so every add, edit and remove writes the full list and redraws from the answer.
// Settings embeds it (no tabs: no page head); Evaluators' ?view=context passes its tabs until that view is removed.
import { useState, type ChangeEvent, type FormEvent, type ReactNode } from "react";
import { api } from "../lib/api.js";
import { useLoad, Problem, Skel, Time } from "../shell";
import { Expand, Stagger, StaggerItem } from "../motion";
import "./contextdocs.css";

type Doc = { name: string; text: string; updated_at: string };
const DOC_MAX = 20000, ALL_MAX = 100000, N_MAX = 20;
const n$ = (n: number) => n.toLocaleString("en-US");

// Fill of a limit: the bar is the share used; the numbers sit beside it.
const Use = ({ n, max, label }: { n: number; max: number; label: string }) => (
  <span className="rate"><span className="rbar" role="img" aria-label={`${n} of ${max} ${label}`}><i style={{ width: `${Math.min(100, (100 * n) / max)}%` }}></i></span><span className="note">{n$(n)} of {n$(max)} {label}</span></span>
);

export default function ContextDocs({ tabs }: { tabs?: ReactNode }) {
  const load = useLoad(async () => (await api.contextDocs()).docs as Doc[], []);
  const [msg, setMsg] = useState({ text: "", bad: false });
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [add, setAdd] = useState({ name: "", text: "" });
  if (load.error) return <Problem error={load.error} />;
  if (!load.data) return <Skel />;
  const docs = load.data;
  const total = docs.reduce((n, d) => n + d.text.length, 0);
  const out = (text: string, bad = false) => setMsg({ text, bad });

  const save = async (next: { name: string; text: string }[], ok: string, after?: () => void) => {
    out("Saving");
    try { load.setData((await api.putContextDocs(next.map(({ name, text }) => ({ name, text })))).data.docs); out(ok); after?.(); }
    catch (e: any) { out(`Not saved: ${e.title}. ${e.detail || ""}`, true); }
  };
  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f) return;
    if (f.size > DOC_MAX * 4) { out(`${f.name} is too big: a doc holds ${n$(DOC_MAX)} characters.`, true); return; }
    const text = (await f.text()).slice(0, DOC_MAX);
    setAdd((a) => ({ text, name: a.name || f.name.replace(/\.[^.]+$/, "").slice(0, 100) }));
  };
  const onAdd = (e: FormEvent) => {
    e.preventDefault();
    const name = add.name.trim(), text = add.text.trim();
    if (!name || !text) { out("Give the doc a name and some text.", true); return; }
    if (docs.some((d) => d.name === name)) { out(`A doc named ${name} exists; open it to edit.`, true); return; }
    save([...docs, { name, text }], `Added ${name}.`, () => setAdd({ name: "", text: "" }));
  };
  const onEdit = (i: number) => (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const text = String(new FormData(e.currentTarget).get("text") || "").trim();
    if (!text) { out("A doc needs text; use Remove to drop it.", true); return; }
    save(docs.map((d, k) => (k === i ? { ...d, text } : d)), "Saved.");
  };
  const toggle = (name: string) => setOpen((s) => { const n = new Set(s); if (n.has(name)) n.delete(name); else n.add(name); return n; });

  return (
    <Stagger>
      {tabs ? <StaggerItem className="head"><div><h1>Context docs</h1><p className="sub">What your LLM judges and the drafter read before grading: your ICP, pricing, messaging.</p></div><div className="row2">{tabs}</div></StaggerItem> : null}
      <div className="grid2 ctx">
        <StaggerItem as="section" className="sheet" aria-labelledby="h-docs">
          <div className="sh"><h2 id="h-docs">{docs.length} of {N_MAX} docs</h2><Use n={total} max={ALL_MAX} label="characters in all" /></div>
          {docs.length ? (
            <ol className="docs">{docs.map((d, i) => (
              <li key={d.name}>
                <button type="button" className="sum" aria-expanded={open.has(d.name)} onClick={() => toggle(d.name)}>
                  <b>{d.name}</b><Use n={d.text.length} max={DOC_MAX} label="characters" /><span className="note"><Time iso={d.updated_at} /></span>
                </button>
                <Expand open={open.has(d.name)}>
                  <form className="form wide" noValidate onSubmit={onEdit(i)}>
                    <label className="fld">Text<textarea key={d.updated_at} name="text" rows={8} maxLength={DOC_MAX} defaultValue={d.text}></textarea></label>
                    <div className="row2"><button className="btn primary" type="submit">Save changes</button><button className="btn" type="button" onClick={() => save(docs.filter((_, k) => k !== i), "Removed.")}>Remove</button></div>
                  </form>
                </Expand>
              </li>
            ))}</ol>
          ) : <p className="empty">No docs yet. Judges then grade from the requirement alone.</p>}
          <p className={msg.bad ? "errline" : "note"} role="status" id="ctx-out">{msg.text}</p>
        </StaggerItem>
        <StaggerItem as="section" className="sheet" aria-labelledby="h-add">
          <h2 id="h-add">Add a doc</h2>
          <form className="form wide" id="add" noValidate onSubmit={onAdd}>
            <label className="fld">Name<input name="name" required maxLength={100} placeholder="ICP" autoComplete="off" value={add.name} onChange={(e) => setAdd({ ...add, name: e.target.value })} /></label>
            <label className="fld">Upload a text file<input name="file" type="file" accept=".md,.txt,.csv,.json,text/plain,text/markdown" onChange={onFile} /></label>
            <label className="fld">Or paste it<textarea name="text" rows={8} maxLength={DOC_MAX} placeholder="Who we sell to, what we charge, how we say it" value={add.text} onChange={(e) => setAdd({ ...add, text: e.target.value })}></textarea></label>
            <div className="row2"><button className="btn primary" type="submit" disabled={docs.length >= N_MAX}>Add</button></div>
          </form>
        </StaggerItem>
      </div>
    </Stagger>
  );
}

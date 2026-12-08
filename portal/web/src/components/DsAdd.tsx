// "Add to a labelled dataset": mark one span good (should pass) or bad (should fail), with a note, in one of her
// datasets (LangSmith's Add to Dataset). Used by the trace view and the annotation queue. Port of app/js/dsadd.js.
import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api.js";

const LAST = "gtm.dataset";
export const DS_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
let names: Promise<string[]> | null = null;
const known = () => (names ||= api.evalDatasets({ page_size: 100 }).then((r: any) => r.items.map((d: any) => d.name)).catch(() => []));

// Read, change one example, write back (the API replaces a dataset whole).
// shortcut: two tabs editing one dataset at once can drop the other's change; upgrade when the API takes a per-example write.
export async function upsertExample(name: string, ex: { span_id: string; expected: string; note: string | null }) {
  // Look the name up in the list first, so a new dataset costs no 404 (the browser logs every failed request).
  const ds = (await api.evalDatasets({ page_size: 100 })).items.some((d: any) => d.name === name) ? await api.evalDataset(name) : { description: null, examples: [] };
  const examples = ds.examples.filter((x: any) => x.span_id !== ex.span_id).concat(ex);
  return (await api.putEvalDataset(name, { description: ds.description, examples })).data;
}

export function DsAdd({ spanId }: { spanId: string }) {
  const [ds, setDs] = useState(() => localStorage.getItem(LAST) || "");
  const [note, setNote] = useState("");
  const [exp, setExp] = useState<"pass" | "fail" | null>(null);
  const [opts, setOpts] = useState<string[]>([]);
  const [out, setOut] = useState<{ bad?: boolean; text?: string; saved?: { name: string; n: number } }>({});
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = ds.trim();
    if (!DS_NAME.test(name)) return setOut({ bad: true, text: "Name the dataset: lower-case letters, digits, - or _." });
    if (!exp) return setOut({ bad: true, text: "Pick good or bad first." });
    setOut({ text: "Saving" });
    try {
      const r = await upsertExample(name, { span_id: spanId, expected: exp, note: note.trim() || null });
      localStorage.setItem(LAST, name);
      names = null;
      setOut({ saved: { name, n: r.examples.length } });
    } catch (err: any) { setOut({ bad: true, text: `Not saved: ${err.title || err.message}. ${err.detail || ""}` }); }
  };
  return (
    <form className="dsadd" noValidate onSubmit={submit}>
      <h4>Add to a labelled dataset</h4>
      <div className="dsrow"><label className="fld">Dataset<input name="ds" list={`ds-names-${spanId}`} value={ds} onChange={(e) => setDs(e.target.value)}
        onFocus={() => { if (!opts.length) known().then(setOpts); }} placeholder="enterprise-firsts" required spellCheck={false} autoComplete="off" /></label>
        <datalist id={`ds-names-${spanId}`}>{opts.map((n) => <option key={n} value={n} />)}</datalist>
        <div className="opts sm" role="group" aria-label="This step should">
          <button className="opt" type="button" aria-pressed={exp === "pass"} onClick={() => setExp("pass")}>Good, should pass</button>
          <button className="opt" type="button" aria-pressed={exp === "fail"} onClick={() => setExp("fail")}>Bad, should fail</button>
        </div></div>
      <label className="fld">Note, optional<input name="note" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Why" autoComplete="off" /></label>
      <div className="row2"><button className="btn" type="submit">Save example</button>
        <span className={out.bad ? "errline" : "note"} role="status">{out.saved
          ? <>Saved in <Link to={`/datasets?name=${encodeURIComponent(out.saved.name)}`}>{out.saved.name}</Link>, {out.saved.n} example{out.saved.n === 1 ? "" : "s"}.</>
          : out.text}</span></div>
    </form>
  );
}

// New evaluator from a requirement in plain words: draft (POST evaluators/drafts, stores nothing), read and adjust the
// spec as a form, preview it on past spans (POST evaluators/preview, appends nothing; pass/fail strip, agreement with a
// labelled dataset), then approve (POST evaluators with an Idempotency-Key; each approval is the next version and the
// old versions keep their results). ?name=<evaluator> starts a new version of one of her evaluators.
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, settings, saveSettings, ApiError } from "../lib/api.js";
import { esc, project, narrow, evName } from "../lib/ui.js";
import { useLoad, Problem, Skel, Chart } from "../shell";
import { Expand, Stagger, StaggerItem } from "../motion";

const EVENTS = [["email", "Email"], ["llm", "LLM call"], ["crm", "CRM change"], ["meeting", "Meeting"], ["call", "Call"], ["demo", "Demo"],
  ["badge_scan", "Badge scan"], ["booth_note", "Booth note"], ["page_view", "Page view"], ["product", "Product event"], ["support_chat", "Support chat"], ["identity", "Identity match"]];
const OPS = [["contains", "contains"], ["not_contains", "does not contain"], ["eq", "is"], ["ne", "is not"], ["in", "is one of"], ["gt", ">"], ["gte", ">="],
  ["lt", "<"], ["lte", "<="], ["exists", "is present"], ["missing", "is missing"], ["len_lte", "length <="], ["len_gte", "length >="]];
const NUM = new Set(["gt", "gte", "lt", "lte", "len_lte", "len_gte"]), NOVAL = new Set(["exists", "missing"]);
const canon = (x: unknown) => JSON.stringify(x, (_k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v));
// An id from her words, cut at a word boundary within the API's 41 characters.
const slug = (s: string) => { let x = s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^[^a-z]+|_+$/g, ""); if (x.length > 41) x = x.slice(0, 41).replace(/_[^_]*$/, ""); return x.length >= 3 ? x : "my_check"; };
const fmtVal = (c: any) => (NOVAL.has(c.op) ? "" : Array.isArray(c.value) ? c.value.join(", ") : c.value ?? "");
const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

// The form keeps each value as typed (raw); the spec is parsed from it, as the old page read its inputs.
type Row = { field: string; op: string; raw: string };
type Form = { kind: "rule" | "llm_judge"; event: string; where: Row[]; mode: string; checks: Row[]; prompt: string; rubric: string };
const toRow = (c: any): Row => ({ field: c.field, op: c.op, raw: String(fmtVal(c)) });
const fromSpec = (s: any): Form => ({ kind: s.kind, event: s.applies_to.event_name, where: s.applies_to.where.map(toRow), mode: s.mode || "all", checks: (s.checks || []).map(toRow), prompt: s.prompt || "", rubric: s.rubric || "" });
const readCond = ({ field, op, raw }: Row) => {
  const r = raw.trim();
  const value = NOVAL.has(op) ? null : op === "in" ? r.split(",").map((s) => s.trim()).filter(Boolean) : NUM.has(op) && r !== "" && !isNaN(+r) ? +r : r;
  return { field: field.trim(), op, value };
};
const toSpec = (f: Form) => {
  const applies_to = { event_name: f.event, where: f.where.map(readCond) };
  return f.kind === "rule" ? { kind: "rule", applies_to, mode: f.mode, checks: f.checks.map(readCond) }
    : { kind: "llm_judge", applies_to, prompt: f.prompt.trim(), rubric: f.rubric.trim() };
};
const NEW_ROW: Row = { field: "fields.text", op: "contains", raw: "" };

// Pass/fail strip: one mark per graded span, newest first; pass rises above the line, fail drops below it, so the two
// read apart by position as well as colour (green/red sit in the CVD floor band). Each mark opens its step.
function strip(results: any[], W: number) {
  const cw = narrow() ? 6 : 7, gap = 2, per = Math.max(1, Math.floor((W + gap) / (cw + gap))), rows = Math.ceil(results.length / per), rh = 30, h = 11;
  const marks = results.map((r, i) => {
    const x = (i % per) * (cw + gap), y = Math.floor(i / per) * rh + rh / 2;
    const href = r.trace_id ? `/traces/${r.trace_id}?observation=${r.span_id}&project=${project()}` : null;
    const m = `<rect class="${r.passed ? "pm" : "fm"}" x="${x}" y="${r.passed ? y - h : y + 1}" width="${cw}" height="${h}" rx="1"/><rect class="hit" x="${x - 1}" y="${y - rh / 2}" width="${cw + gap}" height="${rh}"/><title>${r.passed ? "Pass" : "Fail"}: ${esc(r.rationale)}</title>`;
    return href ? `<a href="${href}">${m}</a>` : `<g>${m}</g>`;
  }).join("");
  const lines = Array.from({ length: rows }, (_, k) => `<line class="base" x1="0" x2="${Math.min(per, results.length - k * per) * (cw + gap) - gap}" y1="${k * rh + rh / 2 + 0.5}" y2="${k * rh + rh / 2 + 0.5}"/>`).join("");
  return `<svg class="pfstrip" width="${W}" height="${rows * rh}" viewBox="0 0 ${W} ${rows * rh}" role="img" aria-label="${results.filter((r) => r.passed).length} pass, ${results.filter((r) => !r.passed).length} fail">${lines}${marks}</svg>`;
}

// Agreement with her labels: one bar, agreed in ink, disagreed in red, examples the spec does not grade in the band.
function AgreeBar({ a }: { a: any }) {
  const tot = Math.max(1, a.examples);
  const seg = (n: number, cls: string, label: string) => (n ? <i className={cls} style={{ flex: n }} title={`${n} ${label}`}></i> : null);
  return (
    <div className="agree">
      <div className="abar" role="img" aria-label={`${a.agreed} of ${a.graded} labelled examples agree`}>{seg(a.agreed, "ok", "agree")}{seg(a.graded - a.agreed, "no", "disagree")}{seg(a.examples - a.graded, "na", "not graded by this spec")}</div>
      <p className="big2"><b>{a.graded ? Math.round((100 * a.agreed) / a.graded) + "%" : "n/a"}</b> agree with <Link to={`/datasets?name=${encodeURIComponent(a.dataset)}`}>{a.dataset}</Link>: {a.agreed} of {a.graded} graded{a.examples - a.graded ? `, ${a.examples - a.graded} of ${tot} not this spec's type` : ""}</p>
      <div className="key"><span><i className="sw ok"></i>Agrees</span><span><i className="sw no"></i>Disagrees</span><span><i className="sw na"></i>Not graded</span></div>
    </div>
  );
}

const Opts = ({ list }: { list: string[][] }) => <>{list.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</>;
const Msg = ({ m, id }: { m: { text: ReactNode; bad?: boolean }; id: string }) => <span className={m.bad ? "errline" : "note"} role="status" id={id}>{m.text}</span>;
const errText = (err: any) => `${err.title}. ${err.detail || ""}`;

export default function NewEvaluator() {
  const [p] = useSearchParams();
  const base = p.get("name");
  useEffect(() => { document.title = "New evaluator, Plumb"; }, []);
  const load = useLoad(async () => {
    const [dss, prior] = await Promise.all([api.evalDatasets({ page_size: 100 }), base ? api.evaluator(base) : null]);
    if (prior && !prior.custom) throw new ApiError(409, "Built-in evaluator", `${base} is built in; start a new evaluator instead.`);
    return { dss, prior };
  }, [base]);
  if (load.error) return <Problem error={load.error} />;
  if (!load.data) return <Skel />;
  return <Flow key={base || ""} base={base} dss={load.data.dss} prior={load.data.prior} preset={p.get("dataset")} />;
}

function Flow({ base, dss, prior, preset }: { base: string | null; dss: any; prior: any; preset: string | null }) {
  const [requirement, setRequirement] = useState<string>(prior?.custom.requirement || "");
  const [dataset, setDataset] = useState(dss.items.some((d: any) => d.name === preset) ? preset! : "");
  const [form, setForm] = useState<Form | null>(prior ? fromSpec(prior.custom.spec) : null);
  const [draftedBy, setDraftedBy] = useState("");
  // What was previewed: the server's spec (sent on approve) and the form's spec it came from (freshness check).
  const [pv, setPv] = useState<{ data: any; from: string; leads: Map<string, any> } | null>(null);
  const [reqMsg, setReqMsg] = useState<{ text: ReactNode; bad?: boolean }>({ text: "" });
  const [pvMsg, setPvMsg] = useState<{ text: ReactNode; bad?: boolean }>({ text: "" });
  const [okMsg, setOkMsg] = useState<{ text: ReactNode; bad?: boolean }>({ text: "" });
  const [ok, setOk] = useState({ name: base || "", by: settings().by as string, description: prior?.description || "" });
  const keyRef = useRef<{ key: string; sig: string } | null>(null);
  const specRef = useRef<HTMLElement>(null), reqRef = useRef<HTMLTextAreaElement>(null);
  const [scrollTo, setScrollTo] = useState(0);
  useEffect(() => { if (scrollTo) specRef.current?.scrollIntoView({ block: "start", behavior: reduced() ? "auto" : "smooth" }); }, [scrollTo]);

  const spec = form ? toSpec(form) : null;
  // The approve step only opens for the exact spec that was previewed; any edit after that asks for a new preview.
  const fresh = !!pv && !!spec && pv.from === canon(spec);
  const ds = dataset || null;

  const onDraft = async (e: FormEvent) => {
    e.preventDefault();
    const r = requirement.trim();
    if (!r) { setReqMsg({ text: "Write the requirement first.", bad: true }); reqRef.current?.focus(); return; }
    setReqMsg({ text: "Drafting" });
    try {
      const d = (await api.draft({ requirement: r, dataset: ds })).data;
      setForm(fromSpec(d.spec)); setRequirement(r); setPv(null);
      setDraftedBy(`Drafted by ${d.drafted_by.provider} ${d.drafted_by.model}. ${d.note}`);
      setOk((o) => ({ ...o, ...(!base && { name: slug(r) }), ...(!prior && { description: r.slice(0, 500) }) }));
      setReqMsg({ text: "" });
      setScrollTo((n) => n + 1);
    } catch (err) { setReqMsg({ text: errText(err), bad: true }); }
  };

  const edit = (patch: Partial<Form>) => setForm((f) => ({ ...f!, ...patch }));
  const setRow = (role: "where" | "checks", i: number, patch: Partial<Row>) => setForm((f) => ({ ...f!, [role]: f![role].map((r, k) => (k === i ? { ...r, ...patch } : r)) }));
  const switchKind = (k: "rule" | "llm_judge") => {
    if (!form || k === form.kind) return;
    const r = requirement || "The step meets the requirement";
    setForm(k === "rule" ? { ...form, kind: "rule", mode: "all", checks: [{ ...NEW_ROW }] } : { ...form, kind: "llm_judge", prompt: r, rubric: r });
  };

  async function preview() {
    if (!spec) return;
    setPvMsg({ text: "Grading past leads" });
    let data: any;
    try {
      // An LLM judge previews only with a workspace judge set; ask first instead of collecting the API's 422.
      if (spec.kind === "llm_judge" && !(await api.wsSettings()).judge) throw new ApiError(422, "No judge configured", "");
      data = (await api.preview({ spec, name: ok.name || null, dataset: ds, limit: 200 })).data;
    } catch (err: any) {
      if (err.status === 422 && /judge/i.test(err.title + err.detail)) {
        const useStub = async () => {
          try { const s = await api.wsSettings(); await api.putWsSettings({ ...s, judge: { provider: "stub", model: "stub-rules-v1", base_url: null } }); preview(); }
          catch (e2) { setPvMsg({ text: errText(e2), bad: true }); }
        };
        setPvMsg({ bad: true, text: <>An LLM judge needs a judge model. <button className="btn sm" type="button" id="use-stub" onClick={useStub}>Use the free stand-in judge</button> or pick a model in <Link to="/settings#judge">Settings</Link>.</> });
      } else setPvMsg({ text: errText(err), bad: true });
      return;
    }
    const fails = data.results.filter((r: any) => !r.passed).slice(0, 3), passes = data.results.filter((r: any) => r.passed).slice(0, 3);
    const named = new Set<string>(fails.concat(passes).map((r: any) => r.trace_id).concat(data.agreement?.disagreements.slice(0, 20).map((d: any) => d.trace_id) || []).filter(Boolean));
    const leads = named.size ? new Map<string, any>((await api.traces({ id: [...named].slice(0, 20), page_size: 20 })).items.map((t: any) => [t.id, t])) : new Map();
    setPvMsg({ text: "" });
    keyRef.current = null;
    setPv({ data, from: canon(spec), leads });
  }

  const onApprove = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!e.currentTarget.reportValidity() || !pv) return;
    const by = ok.by.trim();
    saveSettings({ by });
    const body = { name: ok.name.trim(), spec: pv.data.spec, description: ok.description.trim(), requirement: requirement || null, by, dataset: ds };
    // One key per approved body: a retried click replays instead of appending a second version.
    const sig = canon(body);
    if (!keyRef.current || keyRef.current.sig !== sig) keyRef.current = { key: `ev-${crypto.randomUUID()}`, sig };
    setOkMsg({ text: "Approving" });
    try {
      const r = (await api.approve(body, keyRef.current.key)).data;
      const s = await api.wsSettings().catch(() => null);
      setOkMsg({ text: <>Approved <b>{r.name} v{r.version}</b>{r.created ? "" : " (already stored)"}. {r.backfill_queued ? "Grading every lead now." : s?.grading === "off" ? <>Grading is off in this workspace, so results appear once it is on (<Link to="/settings#judge">Settings</Link>).</> : ""} <Link className="btn" to={`/evaluators?name=${encodeURIComponent(r.name)}&project=${project()}`}>Open it</Link></> });
    } catch (err) { setOkMsg({ text: errText(err), bad: true }); }
  };

  const condRow = (r: Row, i: number, role: "where" | "checks") => (
    <div key={i} className="cond" data-role={role === "where" ? "where" : "check"}>
      <input aria-label="Field" name="field" list="spec-fields" value={r.field} spellCheck={false} onChange={(e) => setRow(role, i, { field: e.target.value })} />
      <select aria-label="Test" name="op" value={r.op} onChange={(e) => setRow(role, i, { op: e.target.value })}><Opts list={OPS} /></select>
      <input aria-label="Value" name="value" value={r.raw} disabled={NOVAL.has(r.op)} onChange={(e) => setRow(role, i, { raw: e.target.value })} />
      <button className="btn icon" type="button" aria-label="Remove this test" onClick={() => edit({ [role]: form![role].filter((_, k) => k !== i) })}><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" strokeWidth="1.6" /></svg></button>
    </div>
  );

  const d = pv?.data;
  const who = (id: string) => { const t = pv?.leads.get(id); return t ? `${t.name}${t.company ? `, ${t.company}` : ""}` : "Open the lead"; };
  const Ex = ({ r }: { r: any }) => <li><Link to={`/traces/${r.trace_id}?observation=${r.span_id}&project=${project()}`}>{who(r.trace_id)}</Link><span className="why">{r.rationale}</span></li>;
  const fails = d ? d.results.filter((r: any) => !r.passed).slice(0, 3) : [], passes = d ? d.results.filter((r: any) => r.passed).slice(0, 3) : [];
  const rate = d?.graded ? Math.round((100 * d.passed) / (d.passed + d.failed || 1)) : null;

  return (
    <Stagger>
      <StaggerItem className="crumbs"><Link to={`/evaluators?project=${project()}`}>Evaluators</Link> / {prior ? <>{evName(prior)} / New version</> : "New evaluator"}</StaggerItem>
      <StaggerItem className="head"><div><h1>{prior ? `New version of ${evName(prior)}` : "New evaluator"}</h1><p className="sub">Say what good looks like. Check the draft on past leads, then approve it. Old versions keep their results.</p></div></StaggerItem>
      <div className="flow">
        <StaggerItem as="section" className="sheet step" id="s-req" aria-labelledby="h-req"><h2 id="h-req">Requirement</h2>
          <form id="req" className="form wide" noValidate onSubmit={onDraft}>
            <label className="fld">In plain words<textarea ref={reqRef} name="requirement" rows={2} required placeholder="Every enterprise lead gets an AE reply within 4 h" value={requirement} onChange={(e) => setRequirement(e.target.value)}></textarea></label>
            <p className="note">Quote an exact phrase to check for it, as in: first email mentions "SOC 2".</p>
            <div className="specrow"><label className="fld">Check against my labels<select name="dataset" value={dataset} onChange={(e) => setDataset(e.target.value)}><option value="">No dataset</option>{dss.items.map((x: any) => <option key={x.name} value={x.name}>{x.name} ({x.example_count})</option>)}</select></label>
              <div className="row2 end"><button className="btn primary" type="submit">{prior ? "Draft again" : "Draft it"}</button></div></div>
            <p className={reqMsg.bad ? "errline" : "note"} role="status" id="req-out">{reqMsg.text}</p>
          </form>
        </StaggerItem>
        <Expand open={!!form}>
          <section className="sheet step" id="s-spec" aria-labelledby="h-spec" ref={specRef}><div className="sh"><h2 id="h-spec">Draft</h2><span className="note" id="drafted-by">{draftedBy}</span></div>
            {form && <form id="spec" noValidate onSubmit={(e) => e.preventDefault()}><div className="specf">
              <div className="specrow"><label className="fld">Grades every<select name="event" value={form.event} onChange={(e) => edit({ event: e.target.value })}><Opts list={EVENTS} /></select></label>
                <div className="fld"><span>Kind</span><div className="seg sm" role="group" aria-label="Kind"><button type="button" aria-pressed={form.kind === "rule"} onClick={() => switchKind("rule")}>Rule</button><button type="button" aria-pressed={form.kind !== "rule"} onClick={() => switchKind("llm_judge")}>LLM judge</button></div></div></div>
              <fieldset className="conds"><legend>Only when <span className="note">all must hold; empty grades every one</span></legend>
                {form.where.map((r, i) => condRow(r, i, "where"))}
                <button className="btn sm" type="button" onClick={() => edit({ where: [...form.where, { ...NEW_ROW }] })}>Add a condition</button></fieldset>
              {form.kind === "rule"
                ? <fieldset className="conds"><legend>Passes when <select name="mode" aria-label="Mode" value={form.mode} onChange={(e) => edit({ mode: e.target.value })}><Opts list={[["all", "all of these hold"], ["any", "any of these holds"]]} /></select></legend>
                  {form.checks.map((r, i) => condRow(r, i, "checks"))}
                  <button className="btn sm" type="button" onClick={() => edit({ checks: [...form.checks, { ...NEW_ROW }] })}>Add a test</button></fieldset>
                : <><label className="fld">What the judge is asked<textarea name="prompt" rows={3} value={form.prompt} onChange={(e) => edit({ prompt: e.target.value })}></textarea></label>
                  <label className="fld">How it decides pass or fail<textarea name="rubric" rows={3} value={form.rubric} onChange={(e) => edit({ rubric: e.target.value })}></textarea></label></>}
              <datalist id="spec-fields"><option value="fields.text" /><option value="fields.subject" /><option value="source.system" /><option value="event_name" /></datalist>
            </div></form>}
            <div className="row2"><button className="btn primary" type="button" id="go-preview" onClick={preview}>Preview on past leads</button>
              <Msg id="pv-out" m={pv && !fresh ? { text: "Changed since the preview: preview again to approve." } : pvMsg} /></div>
          </section>
        </Expand>
        <Expand open={!!d}>
          {d && <section className={"sheet step" + (!fresh ? " stale" : "")} id="s-pv" aria-labelledby="h-pv"><div className="sh"><h2 id="h-pv">Preview</h2><span className="note" id="pv-sub">{d.graded} newest of {d.matched} matching steps, nothing stored</span></div>
            <div id="pv">
              <div className="pvhead"><p className="big2"><b>{rate == null ? "n/a" : rate + "%"}</b> pass: {d.passed} pass, {d.failed} fail{d.unjudged ? `, ${d.unjudged} the judge could not grade` : ""}{d.judge?.provider === "stub" ? <> <span className="flag soft" title="Rules standing in for a model: a rubric with no quoted phrase passes everything. Pick a real judge in Settings.">Stand-in judge</span></> : null}</p>
                <div className="key"><span><svg width="8" height="12" aria-hidden="true"><rect className="pm" width="7" height="11" rx="1" /></svg>Pass, above the line</span><span><svg width="8" height="12" aria-hidden="true"><rect className="fm" width="7" height="11" rx="1" /></svg>Fail, below</span><span>Newest first. Each mark opens its step.</span></div></div>
              {d.results.length ? <>
                <Chart key={pv!.from} draw={(W) => strip(d.results, W)} />
                <div className="grid3 eq exs"><div><h3>Fails</h3>{fails.length ? <ol className="exl">{fails.map((r: any) => <Ex key={r.span_id} r={r} />)}</ol> : <p className="note">None failed.</p>}</div><div><h3>Passes</h3>{passes.length ? <ol className="exl">{passes.map((r: any) => <Ex key={r.span_id} r={r} />)}</ol> : <p className="note">None passed.</p>}</div></div>
              </> : <p className="empty">No past step matches this spec. Widen "Only when" or pick another step type.</p>}
              {d.agreement ? <><h3 className="agh">Against your labels</h3><AgreeBar a={d.agreement} />
                {d.agreement.disagreements.length ? <table className="list dis"><thead><tr><th scope="col">Lead</th><th scope="col">You said</th><th scope="col">It said</th><th scope="col">Why</th><th scope="col">Your note</th></tr></thead><tbody>
                  {d.agreement.disagreements.slice(0, 20).map((x: any) => <tr key={x.span_id}><td className="lead">{x.trace_id ? <Link to={`/traces/${x.trace_id}?observation=${x.span_id}`}>{who(x.trace_id)}</Link> : "No lead"}</td><td data-label="You said"><span className={"grade" + (x.expected === "pass" ? "" : " bad")}>{x.expected}</span></td><td data-label="It said"><span className={"grade" + (x.got === "pass" ? "" : " bad")}>{x.got}</span></td><td className="why">{x.rationale}</td><td>{x.note || ""}</td></tr>)}
                </tbody></table> : null}</>
                : <p className="note">Pick a labelled dataset above to see how often this agrees with you.</p>}
            </div>
          </section>}
        </Expand>
        <Expand open={fresh}>
          <section className="sheet step" id="s-ok" aria-labelledby="h-ok"><h2 id="h-ok">Approve</h2>
            <form id="ok" className="form wide" noValidate onSubmit={onApprove}>
              <div className="specrow"><label className="fld">Id<input name="name" required pattern="[a-z][a-z0-9_]{2,40}" value={ok.name} readOnly={!!base} spellCheck={false} onChange={(e) => setOk({ ...ok, name: e.target.value })} /></label>
                <label className="fld">Signed as<input name="by" required value={ok.by} placeholder="Your name" autoComplete="name" onChange={(e) => setOk({ ...ok, by: e.target.value })} /></label></div>
              <label className="fld">Name shown on screens<input name="description" required maxLength={500} value={ok.description} onChange={(e) => setOk({ ...ok, description: e.target.value })} /></label>
              <div className="row2"><button className="btn primary" type="submit">Approve{prior ? " as the next version" : ""}</button><Msg id="ok-out" m={okMsg} /></div>
            </form>
          </section>
        </Expand>
      </div>
    </Stagger>
  );
}

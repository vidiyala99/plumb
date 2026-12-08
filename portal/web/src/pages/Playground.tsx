// Playground: re-run the follow-up prompt on one lead with a provider and model she picks (LangSmith's playground:
// model config, inputs, Start). The provider key is typed per page load, kept in this module only, and sent only as
// the X-Provider-Key header of the run request: never stored, never in a body or URL. Runs below, newest first.
import { Fragment, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, getAll } from "../lib/api.js";
import { pageParams, pager, project, secs } from "../lib/ui.js";
import { useLoad, useUrlKey, Problem, Skel, Html, Time } from "../shell";
import { Stagger, StaggerItem, Expand } from "../motion";

const PRESETS: Record<string, { label: string; provider: string; model: string; base_url: string }> = {
  runware: { label: "Runware", provider: "openai-compatible", model: "anthropic:claude@haiku-5.5", base_url: "https://api.runware.ai/v1" },
  anthropic: { label: "Anthropic", provider: "anthropic", model: "", base_url: "" },
  openai: { label: "OpenAI", provider: "openai", model: "", base_url: "" },
  custom: { label: "Your endpoint", provider: "openai-compatible", model: "", base_url: "" },
  stub: { label: "Stand-in, no key", provider: "stub", model: "stub-rules-v1", base_url: "" },
};
let providerKey = ""; // this page load only: module memory, never localStorage, never the URL

const lead = (t: any) => `${t.name}${t.company ? ", " + t.company : ""}`;

export default function Playground() {
  const [p] = useSearchParams();
  useEffect(() => { document.title = "Playground, Plumb"; }, []);
  const proj = project();
  const { data, error, reload } = useLoad(async () => {
    const [leads, runs] = await Promise.all([getAll("/traces", { project: proj }), api.playgroundRuns(pageParams())]);
    leads.sort((a: any, b: any) => a.name.localeCompare(b.name));
    const ids = [...new Set(runs.items.map((r: any) => r.lead_trace_id).filter(Boolean))] as string[], named = new Map(leads.map((t: any) => [t.id, t]));
    for (let i = 0; i < ids.length; i += 20) {
      const miss = ids.slice(i, i + 20).filter((x) => !named.has(x));
      if (miss.length) (await api.traces({ id: miss, page_size: 20 })).items.forEach((t: any) => named.set(t.id, t));
    }
    return { leads, runs, named };
  }, [useUrlKey()]);

  const [preset, setPreset] = useState<string | null>("runware");
  const [cfg, setCfg] = useState({ provider: PRESETS.runware.provider, model: PRESETS.runware.model, base_url: PRESETS.runware.base_url });
  const [key, setKey] = useState(providerKey);
  const [trace, setTrace] = useState<string | null>(null);
  const [pv, setPv] = useState("v1");
  const [out, setOut] = useState<{ text: string; bad?: boolean }>({ text: "" });
  const [result, setResult] = useState<any>(null);
  const pending = useRef<{ sig: string; key: string } | null>(null); // one Idempotency-Key per distinct request, reused when the same click is retried
  const form = useRef<HTMLFormElement>(null);

  if (error) return <Problem error={error} />;
  if (!data) return <Skel />;
  const { leads, runs, named } = data;
  const who = (id: string) => { const t = named.get(id); return t ? lead(t) : "No lead"; };
  const maxMs = Math.max(1, ...runs.items.map((r: any) => r.latency_ms));
  const pick = trace ?? (p.get("trace") && named.has(p.get("trace")) ? p.get("trace")! : leads[0]?.id);
  const stub = cfg.provider === "stub";

  const choose = (k: string) => { const v = PRESETS[k]; setPreset(k); setCfg({ provider: v.provider, model: v.model, base_url: v.base_url }); };
  const focus = (n: string) => (form.current?.elements.namedItem(n) as HTMLElement | null)?.focus();
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const { provider } = cfg, body = { trace_id: pick, prompt_version: pv, provider, model: cfg.model.trim(), base_url: provider === "openai-compatible" ? cfg.base_url.trim() || null : null };
    if (!body.model) { setOut({ bad: true, text: "Name the model." }); return focus("model"); }
    if (provider === "openai-compatible" && !body.base_url) { setOut({ bad: true, text: "Add the base URL." }); return focus("base_url"); }
    if (provider !== "stub" && !providerKey) { setOut({ bad: true, text: "Type the provider key; it is used for this run only." }); return focus("key"); }
    const sig = JSON.stringify(body);
    if (pending.current?.sig !== sig) pending.current = { sig, key: `pg-${crypto.randomUUID()}` };
    setOut({ text: "Running" });
    try {
      const { data: d } = await api.runPlayground(body, provider === "stub" ? null : providerKey, pending.current.key);
      pending.current = null;
      setOut({ text: d.created ? "" : "Same request as before: showing that run." });
      setResult(d.run);
    } catch (err: any) { setOut({ bad: true, text: `${err.title}. ${err.detail || ""}` }); }
  };
  const r = result;

  return (
    <Stagger>
      <StaggerItem className="head"><div><h1>Playground</h1><p className="sub">Re-run the follow-up draft on one lead with your own model. Each run is logged like your AI SDR's own calls.</p></div></StaggerItem>
      <StaggerItem className="pg">
        <form className="sheet form wide" id="pg" ref={form} noValidate aria-labelledby="h-cfg" onSubmit={submit}><h2 id="h-cfg">Model</h2>
          <div className="fld"><span>Preset</span><div className="seg sm wrap" role="group" aria-label="Preset">{Object.entries(PRESETS).map(([k, v]) =>
            <button key={k} type="button" aria-pressed={preset === k} onClick={() => choose(k)}>{v.label}</button>)}</div></div>
          <div className="specrow"><label className="fld">Provider<select name="provider" value={cfg.provider} onChange={(e) => { setPreset(null); setCfg({ ...cfg, provider: e.target.value }); }}>
            {["openai-compatible", "anthropic", "openai", "stub"].map((x) => <option key={x}>{x}</option>)}</select></label>
            <label className="fld">Model<input name="model" required spellCheck={false} autoComplete="off" value={cfg.model} onChange={(e) => setCfg({ ...cfg, model: e.target.value })} /></label></div>
          <label className="fld">Base URL<input name="base_url" type="url" spellCheck={false} autoComplete="off" placeholder="https://api.example.com/v1" disabled={cfg.provider !== "openai-compatible"} value={cfg.base_url} onChange={(e) => setCfg({ ...cfg, base_url: e.target.value })} /></label>
          <label className="fld">Provider key<input name="key" type="password" autoComplete="off" spellCheck={false} placeholder="Used for this run only, never stored" disabled={stub} value={stub ? "" : key} onChange={(e) => { providerKey = e.target.value; setKey(e.target.value); }} /></label>
          <h2>Input</h2>
          <div className="specrow"><label className="fld">Lead<select name="trace_id" value={pick} onChange={(e) => setTrace(e.target.value)}>{leads.map((t: any) => <option key={t.id} value={t.id}>{lead(t)}</option>)}</select></label>
            <div className="fld"><span>Prompt version</span><div className="seg sm" role="group" aria-label="Prompt version">{["v1", "v2"].map((v) =>
              <button key={v} type="button" aria-pressed={pv === v} onClick={() => setPv(v)}>{v}</button>)}</div></div></div>
          <div className="row2"><button className="btn primary" type="submit">Run</button><span className={out.bad ? "errline" : "note"} role="status">{out.text}</span></div>
        </form>
        <section className="sheet pgout" aria-labelledby="h-out" aria-live="polite"><h2 id="h-out">Output</h2><div id="out">{!r && <p className="empty">Pick a model and a lead, then Run.</p>}
          <Expand open={!!r}>{r && <>
            <div className="meta"><span className={`grade${r.status === "ok" ? "" : " bad"}`}>{r.status}</span><span><b>{secs(r.latency_ms / 1000)}</b></span><span className="mono">{r.ran_on.provider} {r.ran_on.model}</span><span className="mono">{r.prompt_id} {r.prompt_version}</span>{r.lead_trace_id && <Link to={`/traces/${encodeURIComponent(r.lead_trace_id)}`}>Open the lead</Link>}</div>
            {r.error && <p className="errline">{r.error}</p>}{r.output != null && <pre className="answer">{r.output}</pre>}<h4>Inputs</h4>
            <dl className="kv">{Object.entries(r.inputs).map(([k, v]) => <Fragment key={k}><dt>{k}</dt><dd>{typeof v === "object" ? JSON.stringify(v) : String(v)}</dd></Fragment>)}</dl>
            <p><button className="btn" type="button" onClick={reload}>Refresh the run list</button></p></>}</Expand></div></section>
      </StaggerItem>
      <StaggerItem as="section" className="sheet" style={{ marginTop: 16 }} aria-labelledby="h-runs"><div className="sh"><h2 id="h-runs">Runs <span className="note">{runs.total}</span></h2></div>
        {runs.items.length ? <>
          <table className="list"><thead><tr><th scope="col">Lead</th><th scope="col">Status</th><th scope="col">Ran on</th><th scope="col">Prompt</th><th scope="col">Latency</th><th scope="col">When</th></tr></thead><tbody>
            {runs.items.map((x: any) => <tr key={x.id ?? x.at}><td className="lead">{x.lead_trace_id ? <Link to={`/traces/${encodeURIComponent(x.lead_trace_id)}`}>{who(x.lead_trace_id)}</Link> : "No lead"}<details className="rout"><summary>Output</summary>{x.output != null ? <pre>{x.output}</pre> : <p className="note">None</p>}</details></td>
              <td data-label="Status"><span className={`grade${x.status === "ok" ? "" : " bad"}`}>{x.status}</span>{x.error && <small>{x.error}</small>}</td>
              <td><span className="mono">{x.ran_on.provider} {x.ran_on.model}</span>{x.byok && x.byok.model !== x.ran_on.model && <small>asked for {x.byok.provider} {x.byok.model}</small>}</td>
              <td data-label="Prompt"><span className="mono">{x.prompt_id} {x.prompt_version}</span></td>
              <td data-label="Latency"><span className="rate"><span className="rbar sm" aria-hidden="true"><i style={{ width: `${(100 * x.latency_ms) / maxMs}%` }}></i></span>{secs(x.latency_ms / 1000)}</span></td><td className="nw"><Time iso={x.at} /></td></tr>)}
          </tbody></table><Html html={pager(runs)} /></>
          : <p className="empty">No runs yet.</p>}</StaggerItem>
    </Stagger>
  );
}

// Playground: re-run the follow-up prompt on one lead with a provider and model she picks (LangSmith's playground:
// model config, inputs, Start). The provider key is typed per page load, kept in this module only, and sent only as
// the X-Provider-Key header of the run request: never stored, never in a body or URL. Runs below, newest first.
import { api, getAll } from "./api.js";
import { run, render, esc, time, q, pageParams, pager, project, secs } from "./ui.js";

const PRESETS = {
  runware: { label: "Runware", provider: "openai-compatible", model: "anthropic:claude@haiku-5.5", base_url: "https://api.runware.ai/v1" },
  anthropic: { label: "Anthropic", provider: "anthropic", model: "", base_url: "" },
  openai: { label: "OpenAI", provider: "openai", model: "", base_url: "" },
  custom: { label: "Your endpoint", provider: "openai-compatible", model: "", base_url: "" },
  stub: { label: "Stand-in, no key", provider: "stub", model: "stub-rules-v1", base_url: "" },
};
let providerKey = ""; // this page load only

run("Playground", async () => {
  const proj = project(), p = q();
  const [leads, runs] = await Promise.all([getAll("/traces", { project: proj }), api.playgroundRuns(pageParams())]);
  leads.sort((a, b) => a.name.localeCompare(b.name));
  const ids = [...new Set(runs.items.map((r) => r.lead_trace_id).filter(Boolean))], named = new Map(leads.map((t) => [t.id, t]));
  for (let i = 0; i < ids.length; i += 20) {
    const miss = ids.slice(i, i + 20).filter((x) => !named.has(x));
    if (miss.length) (await api.traces({ id: miss, page_size: 20 })).items.forEach((t) => named.set(t.id, t));
  }
  const who = (id) => { const t = named.get(id); return t ? `${t.name}${t.company ? ", " + t.company : ""}` : "No lead"; };
  const maxMs = Math.max(1, ...runs.items.map((r) => r.latency_ms));
  const pick = p.get("trace") && named.has(p.get("trace")) ? p.get("trace") : leads[0]?.id;

  render(`<div class="head"><div><h1>Playground</h1><p class="sub">Re-run the follow-up draft on one lead with your own model. Each run is logged like your AI SDR's own calls.</p></div></div>
<div class="pg">
<form class="sheet form wide" id="pg" novalidate aria-labelledby="h-cfg"><h2 id="h-cfg">Model</h2>
  <div class="fld"><span>Preset</span><div class="seg sm wrap" role="group" aria-label="Preset">${Object.entries(PRESETS).map(([k, v], i) => `<button type="button" data-preset="${k}" aria-pressed="${i === 0}">${esc(v.label)}</button>`).join("")}</div></div>
  <div class="specrow"><label class="fld">Provider<select name="provider">${["openai-compatible", "anthropic", "openai", "stub"].map((x) => `<option>${x}</option>`).join("")}</select></label>
  <label class="fld">Model<input name="model" required spellcheck="false" autocomplete="off"></label></div>
  <label class="fld">Base URL<input name="base_url" type="url" spellcheck="false" autocomplete="off" placeholder="https://api.example.com/v1"></label>
  <label class="fld">Provider key<input name="key" type="password" autocomplete="off" spellcheck="false" placeholder="Used for this run only, never stored"></label>
  <h2>Input</h2>
  <div class="specrow"><label class="fld">Lead<select name="trace_id">${leads.map((t) => `<option value="${t.id}"${t.id === pick ? " selected" : ""}>${esc(t.name)}${t.company ? ", " + esc(t.company) : ""}</option>`).join("")}</select></label>
  <div class="fld"><span>Prompt version</span><div class="seg sm" role="group" aria-label="Prompt version"><button type="button" data-pv="v1" aria-pressed="true">v1</button><button type="button" data-pv="v2" aria-pressed="false">v2</button></div></div></div>
  <div class="row2"><button class="btn primary" type="submit">Run</button><span class="note" role="status" id="pg-out"></span></div>
</form>
<section class="sheet pgout" aria-labelledby="h-out" aria-live="polite"><h2 id="h-out">Output</h2><div id="out"><p class="empty">Pick a model and a lead, then Run.</p></div></section>
</div>
<section class="sheet" style="margin-top:16px" aria-labelledby="h-runs"><div class="sh"><h2 id="h-runs">Runs <span class="note">${runs.total}</span></h2></div>
${runs.items.length ? `<table class="list"><thead><tr><th scope="col">Lead</th><th scope="col">Status</th><th scope="col">Ran on</th><th scope="col">Prompt</th><th scope="col">Latency</th><th scope="col">When</th></tr></thead><tbody>
${runs.items.map((r) => `<tr><td class="lead">${r.lead_trace_id ? `<a href="trace.html?id=${r.lead_trace_id}">${esc(who(r.lead_trace_id))}</a>` : "No lead"}<details class="rout"><summary>Output</summary>${r.output != null ? `<pre>${esc(r.output)}</pre>` : `<p class="note">None</p>`}</details></td>
<td data-label="Status"><span class="grade${r.status === "ok" ? "" : " bad"}">${r.status}</span>${r.error ? `<small>${esc(r.error)}</small>` : ""}</td>
<td><span class="mono">${esc(r.ran_on.provider)} ${esc(r.ran_on.model)}</span>${r.byok && r.byok.model !== r.ran_on.model ? `<small>asked for ${esc(r.byok.provider)} ${esc(r.byok.model)}</small>` : ""}</td>
<td data-label="Prompt"><span class="mono">${esc(r.prompt_id)} ${esc(r.prompt_version)}</span></td>
<td data-label="Latency"><span class="rate"><span class="rbar sm" aria-hidden="true"><i style="width:${(100 * r.latency_ms) / maxMs}%"></i></span>${secs(r.latency_ms / 1000)}</span></td><td class="nw">${time(r.at)}</td></tr>`).join("")}</tbody></table>${pager(runs)}`
  : `<p class="empty">No runs yet.</p>`}</section>`);

  const f = document.getElementById("pg"), out = document.getElementById("pg-out"), el = (n) => f.elements.namedItem(n);
  const preset = (k) => {
    const v = PRESETS[k];
    el("provider").value = v.provider; el("model").value = v.model; el("base_url").value = v.base_url;
    f.querySelectorAll("[data-preset]").forEach((b) => b.setAttribute("aria-pressed", b.dataset.preset === k));
    sync();
  };
  const sync = () => {
    const pr = el("provider").value;
    el("key").disabled = pr === "stub"; el("base_url").disabled = pr !== "openai-compatible";
    el("key").value = pr === "stub" ? "" : providerKey;
  };
  f.addEventListener("click", (e) => {
    const b = e.target.closest("button[type=button]");
    if (b?.dataset.preset) preset(b.dataset.preset);
    if (b?.dataset.pv) f.querySelectorAll("[data-pv]").forEach((x) => x.setAttribute("aria-pressed", x === b));
  });
  f.addEventListener("change", (e) => { if (e.target.name === "provider") { f.querySelectorAll("[data-preset]").forEach((b) => b.setAttribute("aria-pressed", "false")); sync(); } });
  f.addEventListener("input", (e) => { if (e.target.name === "key") providerKey = e.target.value; });
  preset("runware");

  let pending = null; // one Idempotency-Key per distinct request, reused when the same click is retried
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const provider = el("provider").value, body = { trace_id: el("trace_id").value, prompt_version: f.querySelector('[data-pv][aria-pressed="true"]').dataset.pv,
      provider, model: el("model").value.trim(), base_url: provider === "openai-compatible" ? el("base_url").value.trim() || null : null };
    out.className = "errline";
    if (!body.model) { out.textContent = "Name the model."; el("model").focus(); return; }
    if (provider === "openai-compatible" && !body.base_url) { out.textContent = "Add the base URL."; el("base_url").focus(); return; }
    if (provider !== "stub" && !providerKey) { out.textContent = "Type the provider key; it is used for this run only."; el("key").focus(); return; }
    const sig = JSON.stringify(body);
    if (pending?.sig !== sig) pending = { sig, key: `pg-${crypto.randomUUID()}` };
    out.className = "note"; out.textContent = "Running";
    try {
      const { data } = await api.runPlayground(body, provider === "stub" ? null : providerKey, pending.key);
      const r = data.run;
      pending = null;
      out.textContent = data.created ? "" : "Same request as before: showing that run.";
      document.getElementById("out").innerHTML = `<div class="meta"><span class="grade${r.status === "ok" ? "" : " bad"}">${r.status}</span><span><b>${secs(r.latency_ms / 1000)}</b></span><span class="mono">${esc(r.ran_on.provider)} ${esc(r.ran_on.model)}</span><span class="mono">${esc(r.prompt_id)} ${esc(r.prompt_version)}</span>${r.lead_trace_id ? `<a href="trace.html?id=${r.lead_trace_id}">Open the lead</a>` : ""}</div>
${r.error ? `<p class="errline">${esc(r.error)}</p>` : ""}${r.output != null ? `<pre class="answer">${esc(r.output)}</pre>` : ""}<h4>Inputs</h4><dl class="kv">${Object.entries(r.inputs).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(typeof v === "object" ? JSON.stringify(v) : v)}</dd>`).join("")}</dl>
<p><a class="btn" href="playground.html?project=${proj}&trace=${body.trace_id}">Refresh the run list</a></p>`;
    } catch (err) { out.className = "errline"; out.textContent = `${err.title}. ${err.detail || ""}`; }
  });
});

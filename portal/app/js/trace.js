// Trace view: one lead's journey. Header (stats, grade chips, alerts), this lead over its project's cohort lane, then
// the 30/70 split: span tree in time order (gap bars, grade and alert marks) and the selected span's detail.
// Deep links: ?id=<trace>&observation=<span>&tab=preview|metadata|grades.
import { api, getAll } from "./api.js";
import { run, render, nm, esc, prose, time, exact, dur, secs, money, q, withParams, pager, grade, limits, mountCharts, project } from "./ui.js";
import { lead, lanes, quant } from "./charts.js";
import { dsAdd } from "./dsadd.js";

const TABS = [["preview", "Preview"], ["metadata", "Metadata"], ["grades", "Grades"]];

function flatten(root) {
  const out = [];
  const walk = (n, d) => { out.push({ ...n, depth: d }); n.children.forEach((c) => walk(c, d + 1)); };
  root.children.forEach((c) => walk(c, 0));
  return out;
}

const val = (x) => x && typeof x === "object" ? `<pre>${esc(JSON.stringify(x, null, 2))}</pre>` : x == null ? `<span class="note">none</span>` : `<span class="pre">${esc(x)}</span>`;
const kv = (o, skip = []) => { const e = Object.entries(o).filter(([k]) => !skip.includes(k)); return e.length ? `<dl class="kv">${e.map(([k, x]) => `<dt>${esc(k)}</dt><dd>${val(x)}</dd>`).join("")}</dl>` : `<p class="note">Empty</p>`; };

function preview(s) {
  const o = s.outputs, i = s.inputs;
  if (s.run_type === "llm") return `<h4>Input</h4>${kv(i)}<h4>Output</h4>${o.status === "error" ? `<p class="errline">Error: ${esc(o.error)}</p>` : ""}${o.output != null ? `<pre>${esc(o.output)}</pre>` : ""}
    <dl class="kv"><dt>tokens_in</dt><dd>${o.tokens_in}</dd><dt>tokens_out</dt><dd>${o.tokens_out}</dd><dt>latency</dt><dd>${secs(o.latency_ms / 1000)}</dd><dt>cost_usd</dt><dd>${money(o.cost_usd)}</dd>${o.byok ? `<dt>byok</dt><dd>${esc(o.byok.provider)} ${esc(o.byok.model)}</dd>` : ""}</dl>`;
  if (s.run_type === "call") return `<h4>Call</h4><p>${esc(o.text)}</p><p class="note">${secs(o.duration_s)} long</p><h4>Excerpts</h4><dl class="kv">${o.excerpts.map((x) => `<dt>${secs(x.at_s)} ${esc(x.speaker)}</dt><dd>${esc(x.text)}</dd>`).join("")}</dl>`;
  return `${Object.keys(i).length ? `<h4>Input</h4>${kv(i)}` : ""}<h4>Output</h4>${kv(o)}`;
}
function metadata(s) {
  return `<dl class="kv">${[["id", s.id], ["parent_id", s.parent_id], ["trace_id", s.trace_id], ["run_type", s.run_type], ["source", s.source], ["by", s.by], ["status", s.status],
    ["start", `${s.start} (${exact(s.start)})`], ["end", s.end], ["duration", secs(s.duration_s)], ["time_from", s.time_from === "observed_at" ? "observed_at: the source gave no time, start is when we saw it" : "occurred_at"],
    ["source_record", s.source_record ? `${s.source_record.system} ${s.source_record.ref}` : null], ["tokens", s.tokens], ["cost_usd", money(s.cost_usd)]].map(([k, v]) => `<dt>${k}</dt><dd>${v == null ? `<span class="note">none</span>` : esc(v)}</dd>`).join("")}</dl>`;
}
function grades(s) {
  if (!s.feedback.length && !s.alerts.length) return `<p class="note">No evaluator graded this span and no monitor fired on it. Evaluators grade the step they target; see Evaluators for which steps those are.</p>`;
  return `${s.feedback.length ? `<table class="list"><thead><tr><th scope="col">Evaluator</th><th scope="col">Result</th><th scope="col">Why</th><th scope="col">Graded by</th><th scope="col">Your label</th><th scope="col">When</th></tr></thead><tbody>${s.feedback.map((f) => `<tr>
    <td><a href="evaluators.html?name=${f.evaluator}">${esc(nm("evaluator", f.evaluator))}</a> <span class="mono">v${esc(f.version)}</span></td><td>${grade(f)}</td><td>${esc(f.rationale)}</td>
    <td>${f.judge ? `<span class="mono">${esc(f.judge.provider)} ${esc(f.judge.model)}, ${esc(f.judge.prompt_id)} ${esc(f.judge.prompt_version)}</span>` : "Code check"}</td>
    <td>${f.label ? `${f.label.right ? "Right" : "Wrong"} <span class="note">by ${esc(f.label.by)}</span>` : f.in_queue ? `<a href="annotation.html">In the queue</a>` : `<span class="note">None</span>`}</td><td>${time(f.at)}</td></tr>`).join("")}</tbody></table>` : ""}
  ${s.alerts.map((a) => `<p class="alert">${esc(nm("monitor", a.monitor))} fired ${time(a.fired_at)}: ${prose(a.reason)} <span class="mono">${esc(a.monitor)} v${esc(a.version)}</span></p>`).join("")}`;
}
function detail(s, tab) {
  const i = s.inputs, model = s.run_type === "llm" ? `${i.provider} ${i.model}, prompt ${i.prompt_id} ${i.prompt_version}` : "";
  return `<h3>${esc(nm("span", s.name))} <span class="mono">${esc(s.name)}</span>${s.status === "error" ? ` <span class="flag">Error</span>` : ""}</h3>
  <div class="meta">${time(s.start)}<span>${esc(nm("source", s.source) || "No source")}${s.source_record ? ` record <span class="mono srcref" title="The record this span came from in ${esc(s.source_record.system)}">${esc(s.source_record.ref)}</span>` : ""}</span>${s.by ? `<span>by ${esc(s.by.split("@")[0])}</span>` : ""}${s.duration_s ? `<span><b>${secs(s.duration_s)}</b></span>` : ""}${s.tokens ? `<span><b>${s.tokens}</b> tokens</span>` : ""}${s.cost_usd ? `<span><b>${money(s.cost_usd)}</b></span>` : ""}${model ? `<span>${esc(model)}</span>` : ""}</div>
  ${s.feedback.length ? `<div class="grades">${s.feedback.map(grade).join("")}</div>` : ""}
  <div class="tabs" role="tablist">${TABS.map(([k, l]) => `<a role="tab" href="${withParams({ tab: k === "preview" ? null : k })}" aria-selected="${k === tab}" data-tab="${k}">${l}${k === "grades" ? " " + (s.feedback.length + s.alerts.length) : ""}</a>`).join("")}</div>
  <div role="tabpanel">${tab === "metadata" ? metadata(s) : tab === "grades" ? grades(s) : preview(s)}</div>
  ${s.run_type === "llm" && s.trace_id ? `<p><a class="btn" href="playground.html?trace=${s.trace_id}">Re-run this lead in the Playground</a></p>` : ""}
  ${dsAdd(s.id)}`;
}

run("Traces", async () => {
  const id = q().get("id");
  if (!id) { location.replace(`index.html?project=${project()}#traces`); return; }
  const d = await api.trace(id), t = d.trace;
  const [cohortRaw] = await Promise.all([getAll("/traces", { project: t.project })]);
  const me = lead(t), cohort = cohortRaw.map(lead);
  const spans = flatten(d.root);
  const byTime = [...spans].sort((a, b) => a.start.localeCompare(b.start));
  const gapH = Object.fromEntries(byTime.map((s, i) => [s.id, i ? (new Date(s.start) - new Date(byTime[i - 1].start)) / 36e5 : 0]));
  const maxGap = Math.max(...Object.values(gapH), 1 / 60);
  const sel = () => spans.find((s) => s.id === q().get("observation")) || spans.find((s) => s.run_type === "llm") || spans[0];
  const tab = () => (TABS.some(([k]) => k === q().get("tab")) ? q().get("tab") : "preview");
  const scan = spans.find((s) => s.run_type === "badge_scan");
  const title = scan?.outputs?.title;
  const allFb = spans.flatMap((s) => s.feedback), alerts = spans.flatMap((s) => s.alerts);
  const byEv = {};
  for (const f of allFb) (byEv[f.evaluator] ||= []).push(f.passed);
  const median = (k) => quant(cohort.map((x) => x.stages[k]).filter((v) => v != null), 0.5);
  const vsMedian = ["email", "reply", "meeting"].map((k) => {
    const m = median(k), mine = me.stages[k];
    return m == null ? "" : `<span>${nm("stage", k)}: <b class="${mine != null && mine > m ? "hrs late" : ""}">${mine == null ? "not yet" : dur(mine)}</b> vs project median ${dur(m)}</span>`;
  }).join("");

  // Spans paginate in the URL like every list (10 a page); a page that does not hold the selected span still links to it.
  const per = Math.min(100, +q().get("srows") || 10), pages = Math.max(1, Math.ceil(spans.length / per));
  const selIdx = spans.indexOf(sel());
  const cur = q().get("spage") ? Math.min(pages, Math.max(1, +q().get("spage"))) : Math.floor(selIdx / per) + 1;
  const slice = spans.slice((cur - 1) * per, cur * per);
  const row = (s) => {
    const g = gapH[s.id], bad = s.feedback.filter((f) => !f.passed), lateGap = g > 24;
    return `<a class="stop" href="${withParams({ observation: s.id })}" data-id="${s.id}" aria-current="${s.id === sel().id}" style="--d:${s.depth}">
      <time class="clock" datetime="${s.start}" title="${exact(s.start)}">${s.start.slice(11, 16)}<br>${new Date(s.start).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}</time>
      <span class="nmw"><span class="nm">${esc(nm("span", s.name))}</span><span class="src">${esc(nm("source", s.source) || s.run_type)}${s.run_type === "llm" ? ", " + secs(s.duration_s) : ""}${s.cost_usd ? ", " + money(s.cost_usd) : ""}${s.status === "error" ? `, <b class="err">error</b>` : ""}${bad.length ? `, <b class="err">${bad.length} failed</b>` : s.feedback.length ? `, ${s.feedback.length} passed` : ""}${s.alerts.length ? `, <b class="err">alert</b>` : ""}</span></span>
      <span class="gap${lateGap ? " late" : ""}">${g < 0.02 ? "same time" : "+" + dur(g)}<i style="width:${Math.max(2, (g / maxGap) * 64)}px"></i></span></a>`;
  };

  render(`
<div class="crumbs"><a href="index.html?project=${t.project}">${esc(nm("project", t.project))}</a> / <a href="traces.html?project=${t.project}">Traces</a> / ${esc(t.name)}</div>
<div class="head"><div><h1>${esc(t.name)}</h1><p class="sub">${title ? esc(title) + " at " : ""}${esc(t.company || "No company")}${t.rating ? ", rated " + esc(t.rating) + " at the booth" : ""} <span class="mono">${esc(t.id)}</span></p>
<div class="meta">Entered ${time(t.start)}<span><b>${spans.length}</b> spans</span><span><b>${t.llm_calls}</b> LLM calls</span><span><b>${t.tokens}</b> tokens</span><span><b>${money(t.cost_usd)}</b></span>${t.error_count ? `<span class="err"><b>${t.error_count}</b> errors</span>` : ""}<span>Outcome: <b>${esc(nm("outcome", t.outcome))}</b></span></div></div></div>
<div class="grades">${Object.entries(byEv).map(([e, v]) => `<span class="grade${v.every(Boolean) ? "" : " bad"}">${esc(nm("evaluator", e))}: ${v.filter(Boolean).length}/${v.length}</span>`).join("") || `<span class="note">No grades on this lead yet</span>`}</div>
${alerts.map((a) => `<div class="alert"><a href="${withParams({ observation: a.span_id })}">${esc(nm("monitor", a.monitor))}</a> fired ${time(a.fired_at)} <span class="mono">${esc(a.monitor)} v${esc(a.version)}</span></div>`).join("")}
${d.truncated ? `<p class="alert">This trace has more than 1000 spans; the rest are cut.</p>` : ""}
<section class="sheet tt-sec" aria-labelledby="h-me"><h2 id="h-me">${esc(t.name)} against the ${cohort.length} leads of ${esc(nm("project", t.project))}</h2>
<div data-chart="me"></div>
<p class="note">Red: this lead, flat where it waits. Bold line: a typical lead of the project, each leg at its median time. Band: each leg's middle half.</p>
<div class="meta">${vsMedian}</div></section>
<div class="split"><nav class="tt2" aria-label="Spans in time order"><div class="tb"><span>Time</span><span>${spans.length} spans</span><span>Wait</span></div><div class="stops">${slice.map(row).join("")}</div>
${pages > 1 || spans.length > 10 ? pager({ page: cur, page_size: per, total: spans.length, total_pages: pages }, { prefix: "s", options: [10, 50, 100] }) : ""}</nav>
<section class="detail" aria-live="polite">${detail(sel(), tab())}</section></div>
${limits()}`);

  mountCharts({ me: (W) => lanes([["all", "All " + nm("project", t.project), cohort]], { me, W }) });
  // Selecting a span or tab rewrites the URL in place (deep link) and redraws only the detail pane.
  const redraw = () => {
    document.querySelectorAll(".stop").forEach((n) => n.setAttribute("aria-current", n.dataset.id === sel().id));
    document.querySelector(".detail").innerHTML = detail(sel(), tab());
  };
  const go = (href) => { history.replaceState(null, "", href); redraw(); };
  document.querySelector(".split").addEventListener("click", (e) => {
    const a = e.target.closest(".stop, [data-tab]");
    if (!a || e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    if (a.dataset.tab) go(withParams({ tab: a.dataset.tab === "preview" ? null : a.dataset.tab }));
    else { go(withParams({ observation: a.dataset.id })); a.focus(); }
  });
  // Arrow keys move through the tree, like the Langfuse and LangSmith trees.
  document.querySelector(".stops").addEventListener("keydown", (e) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const a = e.target.closest(".stop"), n = e.key === "ArrowDown" ? a?.nextElementSibling : a?.previousElementSibling;
    if (!n) return;
    e.preventDefault(); n.focus(); go(withParams({ observation: n.dataset.id }));
  });
  const on = document.querySelector('.stop[aria-current="true"]'), box = document.querySelector(".tt2");
  if (on && on.offsetTop + on.offsetHeight > box.clientHeight) box.scrollTop = on.offsetTop - box.clientHeight / 2;
});

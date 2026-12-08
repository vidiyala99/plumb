// Evaluators: the list (pass rate per version, agreement with her labels) and one evaluator's detail
// (?name=): versions, pass rate by day and version, and its results with failing examples one click away.
import { api } from "./api.js";
import { run, render, nm, evName, esc, time, pct, q, withParams, pageParams, pager, project, limits } from "./ui.js";
import { contextDocs } from "./context.js";
import { passGrid } from "./charts.js";

// A pass-rate bar: the filled part is the share passed; the number sits beside it, never color alone.
const bar = (k, n) => `<span class="rate"><span class="rbar" role="img" aria-label="${k} of ${n} passed"><i style="width:${n ? (100 * k) / n : 0}%"></i></span><b>${n ? Math.round((100 * k) / n) + "%" : "n/a"}</b> <span class="note">${k} of ${n}</span></span>`;
const kind = (e) => (e.kind === "code" ? (e.custom ? "Rule" : "Code check") : "LLM judge");
// Evaluators | Context docs, the two places her evals are defined.
export const evTabs = (cur) => `<div class="seg" role="navigation" aria-label="Evaluator views"><a href="evaluators.html?project=${project()}"${cur === "list" ? ' aria-current="page"' : ""}>Evaluators</a><a href="evaluators.html?view=context&project=${project()}"${cur === "context" ? ' aria-current="page"' : ""}>Context docs</a></div>`;
const OPS = { eq: "is", ne: "is not", in: "is one of", contains: "contains", not_contains: "does not contain", gt: ">", gte: ">=", lt: "<", lte: "<=", exists: "is present", missing: "is missing", len_lte: "length <=", len_gte: "length >=" };
const condText = (c) => `<span class="mono">${esc(c.field)}</span> ${OPS[c.op] || esc(c.op)}${c.op === "exists" || c.op === "missing" ? "" : ` <b>${esc(Array.isArray(c.value) ? c.value.join(", ") : c.value)}</b>`}`;
// Her evaluator's spec, read back in the words the draft form uses.
const specView = (sp) => `<dl class="kv spec"><dt>Grades every</dt><dd>${esc(sp.applies_to.event_name)} step${sp.applies_to.where.length ? `, only when ${sp.applies_to.where.map(condText).join(" and ")}` : ""}</dd>
${sp.kind === "rule" ? `<dt>Passes when</dt><dd>${sp.mode === "any" ? "any of" : "all of"}: ${sp.checks.map(condText).join("; ")}</dd>` : `<dt>Judge is asked</dt><dd>${esc(sp.prompt)}</dd><dt>Rubric</dt><dd>${esc(sp.rubric)}</dd>`}</dl>`;

async function list() {
  const res = await api.evaluators(pageParams());
  render(`<div class="head"><div><h1>Evaluators</h1><p class="sub">Each grades one step of a lead's path. A new version keeps the old version's results and gets its own row.</p></div><div class="row2">${evTabs("list")}<a class="btn primary" href="new-evaluator.html?project=${project()}">New evaluator</a></div></div>
<section class="sheet"><table class="list"><thead><tr><th scope="col">Evaluator</th><th scope="col">Kind</th><th scope="col">Grades</th><th scope="col">Pass rate, current version</th><th scope="col">Versions</th><th scope="col">Your labels agree</th></tr></thead><tbody>
${res.items.map((e) => { const cur = e.versions.find((v) => v.version === e.version) || e; return `<tr>
  <td class="lead"><a href="?name=${e.name}&project=${project()}">${esc(evName(e))}</a><small class="mono">${esc(e.name)} v${esc(e.version)}${e.custom ? ` <span class="yours">yours</span>` : ""}</small></td>
  <td>${kind(e)}${e.judge ? `<small class="mono">${esc(e.judge.provider)} ${esc(e.judge.model)}</small>` : ""}</td>
  <td class="target">${esc(e.target)}</td>
  <td>${bar(cur.passed, cur.runs)}</td>
  <td>${e.versions.map((v) => `<span class="vchip">v${esc(v.version)} ${pct(v.pass_rate)}</span>`).join(" ") || `<span class="note">v${esc(e.version)} waiting for grades</span>`}</td>
  <td>${e.labelled ? `${pct(e.agreement)} <span class="note">${e.agreed} of ${e.labelled} labels</span>` : `<span class="note">No labels yet</span>`}</td></tr>`; }).join("")}
</tbody></table>${pager(res)}</section>${limits([1])}`);
}

async function detail(name) {
  const p = q(), passed = p.get("passed");
  const params = { ...pageParams(), passed: passed === "true" || passed === "false" ? passed : null, labelled: p.get("labelled") };
  const [e, days, res, ws] = await Promise.all([api.evaluator(name), api.timeseries({ metric: "evaluator_pass_rate", group_by: "evaluator_version" }), api.results(name, params), api.wsSettings().catch(() => null)]);
  days.series = days.series.filter((s) => s.labels.evaluator === name);
  const chip = (label, patch, on) => `<a class="chip"${on ? ' aria-current="true"' : ""} href="${withParams({ passed: null, labelled: null, page: null, ...patch })}#results">${label}</a>`;
  const c = e.custom;
  render(`<div class="crumbs"><a href="evaluators.html?project=${project()}">Evaluators</a> / ${esc(evName(e))}</div>
<div class="head"><div><h1>${esc(evName(e))}</h1><p class="sub">${c ? `Yours, approved by ${esc(c.approved_by)} ${time(c.approved_at)}` : esc(e.description)} <span class="mono">${esc(name)} v${esc(e.version)}</span></p>
<div class="meta"><span>${kind(e)}${e.judge ? `: <span class="mono">${esc(e.judge.provider)} ${esc(e.judge.model)}, prompt ${esc(e.judge.prompt_id)} ${esc(e.judge.prompt_version)}</span>` : ""}</span><span>Grades: ${esc(e.target)}</span>
<span>Your labels: <b>${e.labelled}</b>${e.labelled ? `, agree on <b>${pct(e.agreement)}</b>` : ""}</span></div></div>
${c ? `<a class="btn" href="new-evaluator.html?name=${encodeURIComponent(name)}&project=${project()}">New version</a>` : ""}</div>
${c ? `<section class="sheet" style="margin-bottom:16px"><h2>v${esc(e.version)} spec</h2>${c.requirement ? `<p class="lede">${esc(c.requirement)}</p>` : ""}${specView(c.spec)}</section>` : ""}
<div class="grid2">
<section class="sheet"><h2>Pass rate per version</h2><table class="list"><thead><tr><th scope="col">Version</th><th scope="col">Pass rate</th><th scope="col">Grades</th></tr></thead><tbody>
${e.versions.length ? "" : `<tr><td colspan="3" class="note">No grades yet.${ws?.grading === "off" ? ` Grading is off in this workspace, so approved versions wait. Turn it on in <a href="settings.html#judge">Settings</a>.` : " The graders run within a few minutes of an approval."}</td></tr>`}
${e.versions.map((v) => `<tr><td><b>v${esc(v.version)}</b>${v.version === e.version ? ` <span class="note">current</span>` : ""}</td><td>${bar(v.passed, v.runs)}</td><td>${v.runs}</td></tr>`).join("")}</tbody></table></section>
<section class="sheet"><h2>Pass rate by day and version, all projects</h2>${passGrid(days, { link: false, hash: "" })}</section>
</div>
<section class="sheet" id="results" style="margin-top:16px"><div class="head trh"><h2>Results <span class="note">${res.total}</span></h2>
<div class="filters">${chip("All", {}, !passed && !p.get("labelled"))}${chip("Failed", { passed: "false" }, passed === "false")}${chip("Passed", { passed: "true" }, passed === "true")}${chip("Labelled by you", { labelled: "true" }, p.get("labelled") === "true")}</div></div>
${res.items.length ? `<table class="list"><thead><tr><th scope="col">Lead step</th><th scope="col">Result</th><th scope="col">Why</th><th scope="col">Your label</th><th scope="col">Project</th><th scope="col">Graded</th></tr></thead><tbody>
${res.items.map((f) => `<tr><td>${f.trace_id ? `<a href="trace.html?id=${f.trace_id}&observation=${f.span_id}&tab=grades&project=${f.project}">Open the step</a>` : `<span class="note">No lead</span>`}<small class="mono">${esc(f.span_id)}</small></td>
<td><span class="grade${f.passed ? "" : " bad"}">${f.passed ? "pass" : "fail"} <small>v${esc(f.version)}</small></span></td><td class="why">${esc(f.rationale)}</td><td>${f.label ? `${f.label.right ? "Right" : "Wrong"} <span class="note">by ${esc(f.label.by)}</span>` : f.in_queue ? `<a href="annotation.html">In the queue</a>` : `<span class="note">None</span>`}</td>
<td>${esc(nm("project", f.project))}</td><td class="nw">${time(f.at)}</td></tr>`).join("")}</tbody></table>` : `<p class="empty">No results match. <a href="${withParams({ passed: null, labelled: null, page: null })}">Show all</a></p>`}
${pager(res, { hash: "#results" })}</section>${limits([1])}`);
}

run("Evaluators", () => (q().get("name") ? detail(q().get("name")) : q().get("view") === "context" ? contextDocs(evTabs) : list()));

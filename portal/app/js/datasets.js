// Datasets: her labelled use cases (spans marked good or bad, with a note) that evaluator previews check agreement
// against. List (server pages) and one dataset (?name=; examples paged 50 in the URL), where each example can flip,
// take a note or go. Examples are added from any trace step or annotation item ("Add to a labelled dataset").
import { api } from "./api.js";
import { run, render, esc, time, q, pageParams, pager, project, nm } from "./ui.js";
import { DS_NAME } from "./dsadd.js";

const exChip = (x) => `<span class="grade${x === "pass" ? "" : " bad"}">${x === "pass" ? "Good, should pass" : "Bad, should fail"}</span>`;

async function list() {
  const res = await api.evalDatasets(pageParams());
  render(`<div class="head"><div><h1>Datasets</h1><p class="sub">Steps you marked good or bad. A new evaluator's preview shows how often it agrees with them.</p></div></div>
<div class="grid2 dsg"><section class="sheet">${res.items.length ? `<table class="list"><thead><tr><th scope="col">Dataset</th><th scope="col">Examples</th><th scope="col">Updated</th></tr></thead><tbody>
${res.items.map((d) => `<tr><td class="lead"><a href="?name=${encodeURIComponent(d.name)}&project=${project()}">${esc(d.name)}</a>${d.description ? `<small>${esc(d.description)}</small>` : ""}</td><td data-label="Examples"><b>${d.example_count}</b></td><td class="nw">${time(d.updated_at)}</td></tr>`).join("")}</tbody></table>${pager(res)}`
  : `<p class="empty">No labelled dataset yet. Make one here, then add steps to it from any <a href="traces.html?project=${project()}">trace</a> or from <a href="annotation.html?project=${project()}">Annotation</a>.</p>`}</section>
<section class="sheet" aria-labelledby="h-new"><h2 id="h-new">New dataset</h2><form class="form wide" id="new" novalidate>
<label class="fld">Name<input name="name" required placeholder="enterprise-firsts" spellcheck="false" autocomplete="off"></label>
<label class="fld">What it is for, optional<input name="description" maxlength="2000" placeholder="First emails to enterprise leads" autocomplete="off"></label>
<div class="row2"><button class="btn primary" type="submit">Create</button><span class="note" role="status" id="new-out"></span></div>
<p class="note">Then open a lead's step or an annotation item and use Add to a labelled dataset.</p></form></section></div>`);
  document.getElementById("new").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target, out = document.getElementById("new-out"), name = f.elements.name.value.trim();
    out.className = "errline";
    if (!DS_NAME.test(name)) { out.textContent = "Use lower-case letters, digits, - or _."; return; }
    if (res.items.some((d) => d.name === name)) { out.textContent = `${name} exists.`; return; }
    try { await api.putEvalDataset(name, { description: f.elements.description.value.trim() || null, examples: [] }); location.href = `?name=${encodeURIComponent(name)}&project=${project()}`; }
    catch (err) { out.textContent = `${err.title}. ${err.detail || ""}`; }
  });
}

async function detail(name) {
  let ds = await api.evalDataset(name);
  const { page, page_size: per } = pageParams();
  const draw = async (msg = "") => {
    const ex = ds.examples, total = ex.length, pages = Math.max(1, Math.ceil(total / per)), cur = Math.min(page, pages), slice = ex.slice((cur - 1) * per, cur * per);
    const good = ex.filter((x) => x.expected === "pass").length;
    // Each example names its lead: the span gives the trace, the traces endpoint (id=, 20 at a time) gives the name.
    const spans = await Promise.all(slice.map((x) => api.span(x.span_id).catch(() => null)));
    const tids = [...new Set(spans.filter(Boolean).map((s) => s.trace_id))];
    const leads = new Map();
    for (let i = 0; i < tids.length; i += 20) (await api.traces({ id: tids.slice(i, i + 20), page_size: 20 })).items.forEach((t) => leads.set(t.id, t));
    render(`<div class="crumbs"><a href="datasets.html?project=${project()}">Datasets</a> / ${esc(name)}</div>
<div class="head"><div><h1>${esc(name)}</h1><p class="sub">${esc(ds.description || "Labelled steps")} <span class="note">updated ${time(ds.updated_at)}</span></p>
<div class="meta"><span class="rate"><span class="rbar split2" role="img" aria-label="${good} good, ${total - good} bad"><i style="width:${total ? (100 * good) / total : 0}%"></i></span><b>${good}</b> good, <b>${total - good}</b> bad</span></div></div>
<a class="btn primary" href="new-evaluator.html?dataset=${encodeURIComponent(name)}&project=${project()}">Draft an evaluator against it</a></div>
<section class="sheet">${total ? `<table class="list"><thead><tr><th scope="col">Lead and step</th><th scope="col">Should</th><th scope="col">Note</th><th scope="col"><span class="vh">Actions</span></th></tr></thead><tbody>
${slice.map((x, k) => { const s = spans[k], t = s && leads.get(s.trace_id); return `<tr data-span="${x.span_id}">
<td class="lead">${s ? `<a href="trace.html?id=${s.trace_id}&observation=${s.id}">${esc(t ? t.name + (t.company ? ", " + t.company : "") : "Open the lead")}</a><small>${esc(nm("span", s.name))} ${time(s.start)}</small>` : `<span class="note">Step gone</span>`}<small class="mono">${esc(x.span_id)}</small></td>
<td><button class="linkbtn" type="button" data-flip title="Switch good and bad">${exChip(x.expected)}</button></td>
<td><input class="inl" aria-label="Note" data-note value="${esc(x.note || "")}" placeholder="Add a note"></td>
<td class="nw"><button class="btn sm" type="button" data-drop>Remove</button></td></tr>`; }).join("")}</tbody></table>
${pager({ page: cur, page_size: per, total, total_pages: pages })}`
  : `<p class="empty">Empty. Open any lead's step in <a href="traces.html?project=${project()}">Traces</a> or an item in <a href="annotation.html">Annotation</a> and use Add to a labelled dataset.</p>`}
<p class="note" role="status" id="ds-out">${esc(msg)}</p></section>`);
  };
  const save = async (examples, ok) => {
    const out = document.getElementById("ds-out");
    out.className = "note"; out.textContent = "Saving";
    try { ds = (await api.putEvalDataset(name, { description: ds.description, examples })).data; await draw(ok); }
    catch (e) { out.className = "errline"; out.textContent = `Not saved: ${e.title}. ${e.detail || ""}`; }
  };
  await draw();
  const main = document.getElementById("main");
  main.addEventListener("click", (e) => {
    const tr = e.target.closest("tr[data-span]");
    if (!tr) return;
    const id = tr.dataset.span;
    if (e.target.closest("[data-flip]")) save(ds.examples.map((x) => (x.span_id === id ? { ...x, expected: x.expected === "pass" ? "fail" : "pass" } : x)), "Switched.");
    else if (e.target.closest("[data-drop]")) save(ds.examples.filter((x) => x.span_id !== id), "Removed.");
  });
  main.addEventListener("change", (e) => {
    if (!e.target.matches("[data-note]")) return;
    const id = e.target.closest("tr").dataset.span, note = e.target.value.trim() || null;
    save(ds.examples.map((x) => (x.span_id === id ? { ...x, note } : x)), "Note saved.");
  });
}

run("Datasets", () => (q().get("name") ? detail(q().get("name")) : list()));

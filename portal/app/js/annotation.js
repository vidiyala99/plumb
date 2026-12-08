// Annotation queue: one evaluator result at a time, keyboard first (LangSmith / Langfuse queues).
// 1 = the grade is right, 2 = wrong (commits and advances), arrows move, ? shows the keys. Each click appends one
// `review` row through POST .../feedback/{id}/label with an Idempotency-Key made once per click and reused on retry.
import { api, label, settings, saveSettings, ApiError } from "./api.js";
import { run, render, nm, esc, time, q, withParams, pageParams, pager, grade } from "./ui.js";
import { dsAdd } from "./dsadd.js";

const val = (x) => x && typeof x === "object" ? `<pre>${esc(JSON.stringify(x, null, 2))}</pre>` : `<span class="pre">${esc(x ?? "none")}</span>`;
const kv = (o) => { const e = Object.entries(o || {}); return e.length ? `<dl class="kv">${e.map(([k, x]) => `<dt>${esc(k)}</dt><dd>${val(x)}</dd>`).join("")}</dl>` : `<p class="note">Empty</p>`; };

run("Annotation", async () => {
  const queues = await api.queues();
  if (!queues.items.length) { render(`<h1>Annotation</h1><p class="empty">No annotation queue in this workspace yet.</p>`); return; }
  const qn = q().get("queue") || queues.items[0].name, Q = queues.items.find((x) => x.name === qn) || queues.items[0];
  const status = q().has("status") ? q().get("status") || null : "pending";
  const res = await api.queueItems(Q.name, { ...pageParams(), status });
  const who = (f) => (f.lead ? `${f.lead.name}${f.lead.company ? ", " + f.lead.company : ""}` : "No lead");
  const items = res.items, done = new Map(items.filter((f) => f.label).map((f) => [f.id, f.label.right]));
  let i = Math.max(0, items.findIndex((f) => f.id === q().get("item")));
  const chip = (l, v) => `<a class="chip"${status === v ? ' aria-current="true"' : ""} href="${withParams({ status: v ?? "", item: null, page: null })}">${l}</a>`;

  render(`<div class="head"><div><h1>Annotation</h1><p class="sub">Is each grade right? Your clicks are the ground truth the evaluators are checked against. Queue <span class="mono">${esc(Q.name)}</span>: ${esc(Q.rule)}.</p>
<div class="meta"><span><b id="pend">${Q.pending}</b> pending</span><span><b>${Q.labelled}</b> labelled</span><span><b>${Q.item_count}</b> in the queue</span></div></div>
<div class="filters">${chip("Pending", "pending")}${chip("Labelled", "labelled")}${chip("All", null)}</div></div>
${items.length ? `<div class="ann">
<nav class="alist" aria-label="Queue items"><ol>${items.map((f, k) => `<li><a href="${withParams({ item: f.id })}" data-k="${k}"><span class="st" data-st="${f.id}"></span><span><b>${esc(who(f))}</b><small>${esc(nm("evaluator", f.evaluator))}: ${f.passed ? "passed" : "failed"}. ${esc(nm("project", f.project))}</small></span></a></li>`).join("")}</ol>${pager(res, { options: [10, 25, 50] })}</nav>
<section class="aitem" aria-live="polite"></section>
<aside class="aform" aria-label="Your label">
  <h2>Is this grade right?</h2>
  <div class="opts" role="group" aria-label="Label"><button class="opt" type="button" data-right="true"><kbd>1</kbd> Right</button><button class="opt" type="button" data-right="false"><kbd>2</kbd> Wrong</button></div>
  <label class="fld">Note, optional<textarea id="note" rows="3" placeholder="Why the grade is wrong"></textarea></label>
  <label class="fld">Signed as<input id="by" value="${esc(settings().by)}" placeholder="Your name" autocomplete="name"></label>
  <p id="msg" class="note" role="status"></p>
  <details class="keys"><summary>Keys <kbd>?</kbd></summary><dl><dt><kbd>1</kbd> <kbd>2</kbd></dt><dd>Right or wrong, then next</dd><dt><kbd>Up</kbd> <kbd>Down</kbd></dt><dd>Previous or next item</dd><dt><kbd>Esc</kbd></dt><dd>Leave a text field</dd></dl></details>
</aside></div>` : `<p class="empty">Nothing ${status === "pending" ? "pending" : "here"} in this queue. ${status === "pending" ? `<a href="${withParams({ status: "labelled" })}">See what you labelled</a>` : ""}</p>`}`);
  if (!items.length) return;

  const box = document.querySelector(".aitem"), msg = document.getElementById("msg");
  const marks = () => items.forEach((f) => { const e = document.querySelector(`[data-st="${f.id}"]`); const v = done.get(f.id); e.className = "st" + (v === true ? " ok" : v === false ? " no" : ""); e.title = v == null ? "Needs review" : v ? "Labelled right" : "Labelled wrong"; });
  async function show(k) {
    i = Math.min(items.length - 1, Math.max(0, k));
    const f = items[i];
    history.replaceState(null, "", withParams({ item: f.id }));
    document.querySelectorAll(".alist a").forEach((a) => a.setAttribute("aria-current", +a.dataset.k === i));
    document.querySelector(`.alist a[data-k="${i}"]`).scrollIntoView({ block: "nearest" });
    box.innerHTML = `<p class="note">${esc(who(f))}, ${esc(nm("project", f.project))}</p><h3>${esc(nm("evaluator", f.evaluator))} <span class="mono">${esc(f.evaluator)} v${esc(f.version)}</span></h3>
      <div class="grades">${grade(f)}</div><p class="why big">${esc(f.rationale)}</p>
      <div class="meta">${time(f.at)}<span>${f.judge ? `${esc(f.judge.provider)} ${esc(f.judge.model)}, ${esc(f.judge.prompt_id)} ${esc(f.judge.prompt_version)}` : "Code check"}</span>${f.trace_id ? `<a href="trace.html?id=${f.trace_id}&observation=${f.span_id}&tab=grades">Open in its trace</a>` : ""}</div>
      <div class="spanbox"><p class="note">Loading the graded step</p></div>${dsAdd(f.span_id)}`;
    document.querySelectorAll(".aform .opt").forEach((b) => b.setAttribute("aria-pressed", done.get(f.id) === (b.dataset.right === "true")));
    try {
      const s = await api.span(f.span_id);
      if (items[i] !== f) return;
      box.querySelector(".spanbox").innerHTML = `<h4>The graded step: ${esc(nm("span", s.name))}</h4><h4>Input</h4>${kv(s.inputs)}<h4>Output</h4>${kv(s.outputs)}`;
    } catch (e) { box.querySelector(".spanbox").innerHTML = `<p class="note">Could not load the step: ${esc(e.message)}</p>`; }
  }
  async function commit(right) {
    const f = items[i], by = document.getElementById("by").value.trim(), note = document.getElementById("note").value.trim() || null;
    if (!by) { msg.textContent = "Add your name in Signed as, then press the key again."; document.getElementById("by").focus(); return; }
    saveSettings({ by });
    const key = `lbl-${crypto.randomUUID()}`;
    msg.textContent = "Saving";
    let r;
    for (let t = 0; t < 2; t++) {
      try { r = await label(f.id, { right, by, note }, key); break; }
      catch (e) { if (!(e instanceof ApiError && e.status === 0) || t) { msg.textContent = `Not saved: ${e.title}. ${e.detail}`; return; } }
    }
    const wasPending = !done.has(f.id);
    done.set(f.id, right); marks();
    if (wasPending && !f.label) { const p = document.getElementById("pend"); p.textContent = Math.max(0, +p.textContent - 1); }
    msg.textContent = `Saved: ${right ? "right" : "wrong"}${r.status === 200 ? " (already stored)" : ""}.`;
    document.getElementById("note").value = "";
    const next = items.findIndex((x, k) => k > i && !done.has(x.id));
    if (next >= 0) show(next); else if (i < items.length - 1) show(i + 1); else msg.textContent += " End of this page.";
  }
  document.querySelector(".alist ol").addEventListener("click", (e) => { const a = e.target.closest("a"); if (a) { e.preventDefault(); show(+a.dataset.k); } });
  document.querySelector(".aform .opts").addEventListener("click", (e) => { const b = e.target.closest(".opt"); if (b) commit(b.dataset.right === "true"); });
  document.addEventListener("keydown", (e) => {
    if (e.target.closest("input, textarea, select")) { if (e.key === "Escape") e.target.blur(); return; }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const act = { 1: () => commit(true), 2: () => commit(false), ArrowDown: () => show(i + 1), ArrowRight: () => show(i + 1), ArrowUp: () => show(i - 1), ArrowLeft: () => show(i - 1),
      "?": () => { const d = document.querySelector(".keys"); d.open = !d.open; } }[e.key];
    if (act) { e.preventDefault(); act(); }
  });
  marks(); show(i);
});

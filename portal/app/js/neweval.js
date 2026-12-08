// New evaluator from a requirement in plain words: draft (POST evaluators/drafts, stores nothing), read and adjust the
// spec as a form, preview it on past spans (POST evaluators/preview, appends nothing; pass/fail strip, agreement with a
// labelled dataset), then approve (POST evaluators with an Idempotency-Key; each approval is the next version and the
// old versions keep their results). ?name=<evaluator> starts a new version of one of her evaluators.
import { api, settings, saveSettings, ApiError } from "./api.js";
import { run, render, esc, q, project, mountCharts, narrow, evName } from "./ui.js";

const EVENTS = [["email", "Email"], ["llm", "LLM call"], ["crm", "CRM change"], ["meeting", "Meeting"], ["call", "Call"], ["demo", "Demo"],
  ["badge_scan", "Badge scan"], ["booth_note", "Booth note"], ["page_view", "Page view"], ["product", "Product event"], ["support_chat", "Support chat"], ["identity", "Identity match"]];
const OPS = [["contains", "contains"], ["not_contains", "does not contain"], ["eq", "is"], ["ne", "is not"], ["in", "is one of"], ["gt", ">"], ["gte", ">="],
  ["lt", "<"], ["lte", "<="], ["exists", "is present"], ["missing", "is missing"], ["len_lte", "length <="], ["len_gte", "length >="]];
const NUM = new Set(["gt", "gte", "lt", "lte", "len_lte", "len_gte"]), NOVAL = new Set(["exists", "missing"]);
const canon = (x) => JSON.stringify(x, (k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v));
// An id from her words, cut at a word boundary within the API's 41 characters.
const slug = (s) => { let x = s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^[^a-z]+|_+$/g, ""); if (x.length > 41) x = x.slice(0, 41).replace(/_[^_]*$/, ""); return x.length >= 3 ? x : "my_check"; };
const opt = (list, cur) => list.map(([v, l]) => `<option value="${v}"${v === cur ? " selected" : ""}>${esc(l)}</option>`).join("");
const F = (form, n) => form.elements.namedItem(n); // named form fields, never shadowed by form properties (name, dataset)
const fmtVal = (c) => (NOVAL.has(c.op) ? "" : Array.isArray(c.value) ? c.value.join(", ") : c.value ?? "");

// One test row: field, operator, value. Plain inputs; the field list names the paths the graders read.
const cond = (c, role) => `<div class="cond" data-role="${role}"><input aria-label="Field" name="field" list="spec-fields" value="${esc(c.field)}" spellcheck="false">
<select aria-label="Test" name="op">${opt(OPS, c.op)}</select><input aria-label="Value" name="value" value="${esc(fmtVal(c))}"${NOVAL.has(c.op) ? " disabled" : ""}>
<button class="btn icon" type="button" data-del aria-label="Remove this test"><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" stroke-width="1.6"/></svg></button></div>`;
const readCond = (el) => {
  const op = el.querySelector("[name=op]").value, raw = el.querySelector("[name=value]").value.trim();
  const value = NOVAL.has(op) ? null : op === "in" ? raw.split(",").map((s) => s.trim()).filter(Boolean) : NUM.has(op) && raw !== "" && !isNaN(+raw) ? +raw : raw;
  return { field: el.querySelector("[name=field]").value.trim(), op, value };
};

function specForm(spec) {
  const rule = spec.kind === "rule";
  return `<div class="specf">
<div class="specrow"><label class="fld">Grades every<select name="event">${opt(EVENTS, spec.applies_to.event_name)}</select></label>
<div class="fld"><span>Kind</span><div class="seg sm" role="group" aria-label="Kind"><button type="button" data-kind="rule" aria-pressed="${rule}">Rule</button><button type="button" data-kind="llm_judge" aria-pressed="${!rule}">LLM judge</button></div></div></div>
<fieldset class="conds"><legend>Only when <span class="note">all must hold; empty grades every one</span></legend>${spec.applies_to.where.map((c) => cond(c, "where")).join("")}
<button class="btn sm" type="button" data-add="where">Add a condition</button></fieldset>
${rule ? `<fieldset class="conds"><legend>Passes when <select name="mode" aria-label="Mode">${opt([["all", "all of these hold"], ["any", "any of these holds"]], spec.mode)}</select></legend>
${spec.checks.map((c) => cond(c, "check")).join("")}<button class="btn sm" type="button" data-add="check">Add a test</button></fieldset>`
  : `<label class="fld">What the judge is asked<textarea name="prompt" rows="3">${esc(spec.prompt)}</textarea></label>
<label class="fld">How it decides pass or fail<textarea name="rubric" rows="3">${esc(spec.rubric)}</textarea></label>`}
<datalist id="spec-fields"><option value="fields.text"><option value="fields.subject"><option value="source.system"><option value="event_name"></datalist></div>`;
}

// Pass/fail strip: one mark per graded span, newest first; pass rises above the line, fail drops below it, so the two
// read apart by position as well as colour (green/red sit in the CVD floor band). Each mark opens its step.
function strip(results, W) {
  const cw = narrow() ? 6 : 7, gap = 2, per = Math.max(1, Math.floor((W + gap) / (cw + gap))), rows = Math.ceil(results.length / per), rh = 30, h = 11;
  const marks = results.map((r, i) => {
    const x = (i % per) * (cw + gap), y = Math.floor(i / per) * rh + rh / 2;
    const href = r.trace_id ? `trace.html?id=${r.trace_id}&observation=${r.span_id}&project=${project()}` : null;
    const m = `<rect class="${r.passed ? "pm" : "fm"}" x="${x}" y="${r.passed ? y - h : y + 1}" width="${cw}" height="${h}" rx="1"/><rect class="hit" x="${x - 1}" y="${y - rh / 2}" width="${cw + gap}" height="${rh}"/><title>${r.passed ? "Pass" : "Fail"}: ${esc(r.rationale)}</title>`;
    return href ? `<a href="${href}">${m}</a>` : `<g>${m}</g>`;
  }).join("");
  const lines = Array.from({ length: rows }, (_, k) => `<line class="base" x1="0" x2="${Math.min(per, results.length - k * per) * (cw + gap) - gap}" y1="${k * rh + rh / 2 + 0.5}" y2="${k * rh + rh / 2 + 0.5}"/>`).join("");
  return `<svg class="pfstrip" width="${W}" height="${rows * rh}" viewBox="0 0 ${W} ${rows * rh}" role="img" aria-label="${results.filter((r) => r.passed).length} pass, ${results.filter((r) => !r.passed).length} fail">${lines}${marks}</svg>`;
}

// Agreement with her labels: one bar, agreed in ink, disagreed in red, examples the spec does not grade in the band.
function agreeBar(a) {
  const tot = Math.max(1, a.examples), seg = (n, cls, label) => (n ? `<i class="${cls}" style="flex:${n}" title="${n} ${label}"></i>` : "");
  return `<div class="agree"><div class="abar" role="img" aria-label="${a.agreed} of ${a.graded} labelled examples agree">${seg(a.agreed, "ok", "agree")}${seg(a.graded - a.agreed, "no", "disagree")}${seg(a.examples - a.graded, "na", "not graded by this spec")}</div>
<p class="big2"><b>${a.graded ? Math.round((100 * a.agreed) / a.graded) + "%" : "n/a"}</b> agree with <a href="datasets.html?name=${encodeURIComponent(a.dataset)}">${esc(a.dataset)}</a>: ${a.agreed} of ${a.graded} graded${a.examples - a.graded ? `, ${a.examples - a.graded} of ${tot} not this spec's type` : ""}</p>
<div class="key"><span><i class="sw ok"></i>Agrees</span><span><i class="sw no"></i>Disagrees</span><span><i class="sw na"></i>Not graded</span></div></div>`;
}

run("Evaluators", async () => {
  const p = q(), base = p.get("name");
  const [dss, prior] = await Promise.all([api.evalDatasets({ page_size: 100 }), base ? api.evaluator(base) : null]);
  if (prior && !prior.custom) throw new ApiError(409, "Built-in evaluator", `${base} is built in; start a new evaluator instead.`);
  const st = { spec: prior?.custom.spec || null, requirement: prior?.custom.requirement || "", previewed: null, key: null };

  render(`<div class="crumbs"><a href="evaluators.html?project=${project()}">Evaluators</a> / ${prior ? `${esc(evName(prior))} / New version` : "New evaluator"}</div>
<div class="head"><div><h1>${prior ? `New version of ${esc(evName(prior))}` : "New evaluator"}</h1><p class="sub">Say what good looks like. Check the draft on past leads, then approve it. Old versions keep their results.</p></div></div>
<div class="flow">
<section class="sheet step" id="s-req" aria-labelledby="h-req"><h2 id="h-req">Requirement</h2>
<form id="req" class="form wide" novalidate>
  <label class="fld">In plain words<textarea name="requirement" rows="2" required placeholder="Every enterprise lead gets an AE reply within 4 h">${esc(st.requirement)}</textarea></label>
  <p class="note">Quote an exact phrase to check for it, as in: first email mentions "SOC 2".</p>
  <div class="specrow"><label class="fld">Check against my labels<select name="dataset"><option value="">No dataset</option>${dss.items.map((d) => `<option value="${esc(d.name)}"${d.name === p.get("dataset") ? " selected" : ""}>${esc(d.name)} (${d.example_count})</option>`).join("")}</select></label>
  <div class="row2 end"><button class="btn primary" type="submit">${prior ? "Draft again" : "Draft it"}</button></div></div>
  <p class="note" role="status" id="req-out"></p>
</form></section>
<section class="sheet step" id="s-spec" aria-labelledby="h-spec"${st.spec ? "" : " hidden"}><div class="sh"><h2 id="h-spec">Draft</h2><span class="note" id="drafted-by"></span></div><form id="spec" novalidate></form>
<div class="row2"><button class="btn primary" type="button" id="go-preview">Preview on past leads</button><span class="note" role="status" id="pv-out"></span></div></section>
<section class="sheet step" id="s-pv" aria-labelledby="h-pv" hidden><div class="sh"><h2 id="h-pv">Preview</h2><span class="note" id="pv-sub"></span></div><div id="pv"></div></section>
<section class="sheet step" id="s-ok" aria-labelledby="h-ok" hidden><h2 id="h-ok">Approve</h2>
<form id="ok" class="form wide" novalidate>
  <div class="specrow"><label class="fld">Id<input name="name" required pattern="[a-z][a-z0-9_]{2,40}" value="${esc(base || "")}"${base ? " readonly" : ""} spellcheck="false"></label>
  <label class="fld">Signed as<input name="by" required value="${esc(settings().by)}" placeholder="Your name" autocomplete="name"></label></div>
  <label class="fld">Name shown on screens<input name="description" required maxlength="500" value="${esc(prior?.description || "")}"></label>
  <div class="row2"><button class="btn primary" type="submit">Approve${prior ? " as the next version" : ""}</button><span class="note" role="status" id="ok-out"></span></div>
</form></section></div>`);

  const $ = (s) => document.querySelector(s), specBox = $("#spec"), dataset = () => F($("#req"), "dataset").value || null;
  const draw = () => { specBox.innerHTML = specForm(st.spec); stale(); };
  const readSpec = () => {
    const where = [...specBox.querySelectorAll('.cond[data-role="where"]')].map(readCond), event_name = F(specBox, "event").value;
    return st.spec.kind === "rule" ? { kind: "rule", applies_to: { event_name, where }, mode: F(specBox, "mode").value, checks: [...specBox.querySelectorAll('.cond[data-role="check"]')].map(readCond) }
      : { kind: "llm_judge", applies_to: { event_name, where }, prompt: F(specBox, "prompt").value.trim(), rubric: F(specBox, "rubric").value.trim() };
  };
  // The approve step only opens for the exact spec that was previewed; any edit after that asks for a new preview.
  const stale = () => {
    const fresh = st.previewed && canon(st.previewed) === canon(st.spec);
    $("#s-pv").classList.toggle("stale", !!st.previewed && !fresh);
    $("#s-ok").hidden = !fresh;
    $("#pv-out").textContent = st.previewed && !fresh ? "Changed since the preview: preview again to approve." : "";
  };
  if (st.spec) draw();

  $("#req").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target, out = $("#req-out"), requirement = F(f, "requirement").value.trim();
    if (!requirement) { out.className = "errline"; out.textContent = "Write the requirement first."; F(f, "requirement").focus(); return; }
    out.className = "note"; out.textContent = "Drafting";
    try {
      const d = (await api.draft({ requirement, dataset: dataset() })).data;
      Object.assign(st, { spec: d.spec, requirement, previewed: null });
      $("#drafted-by").textContent = `Drafted by ${d.drafted_by.provider} ${d.drafted_by.model}. ${d.note}`;
      $("#s-spec").hidden = false; $("#s-pv").hidden = true;
      const ok = $("#ok");
      if (!base) F(ok, "name").value = slug(requirement);
      if (!prior) F(ok, "description").value = requirement.slice(0, 500);
      draw(); out.textContent = "";
      $("#s-spec").scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    } catch (err) { out.className = "errline"; out.textContent = `${err.title}. ${err.detail || ""}`; }
  });

  specBox.addEventListener("input", () => { st.spec = readSpec(); stale(); });
  specBox.addEventListener("change", (e) => {
    if (e.target.name === "op") { const v = e.target.closest(".cond").querySelector("[name=value]"); v.disabled = NOVAL.has(e.target.value); }
    st.spec = readSpec(); stale();
  });
  specBox.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    st.spec = readSpec();
    if (b.dataset.kind && b.dataset.kind !== st.spec.kind) {
      const r = st.requirement || "The step meets the requirement";
      st.spec = b.dataset.kind === "rule" ? { kind: "rule", applies_to: st.spec.applies_to, mode: "all", checks: [{ field: "fields.text", op: "contains", value: "" }] }
        : { kind: "llm_judge", applies_to: st.spec.applies_to, prompt: r, rubric: r };
    } else if (b.dataset.add) (b.dataset.add === "where" ? st.spec.applies_to.where : st.spec.checks).push({ field: "fields.text", op: "contains", value: "" });
    else if (b.hasAttribute("data-del")) { b.closest(".cond").remove(); st.spec = readSpec(); }
    else return;
    draw();
  });

  async function preview() {
    st.spec = readSpec();
    const out = $("#pv-out");
    out.className = "note"; out.textContent = "Grading past leads";
    let pv;
    try {
      // An LLM judge previews only with a workspace judge set; ask first instead of collecting the API's 422.
      if (st.spec.kind === "llm_judge" && !(await api.wsSettings()).judge) throw new ApiError(422, "No judge configured", "");
      pv = (await api.preview({ spec: st.spec, name: F($("#ok"), "name").value || null, dataset: dataset(), limit: 200 })).data;
    } catch (err) {
      out.className = "errline";
      if (err.status === 422 && /judge/i.test(err.title + err.detail)) {
        out.innerHTML = `An LLM judge needs a judge model. <button class="btn sm" type="button" id="use-stub">Use the free stand-in judge</button> or pick a model in <a href="settings.html#judge">Settings</a>.`;
        $("#use-stub").onclick = async () => {
          try { const s = await api.wsSettings(); await api.putWsSettings({ ...s, judge: { provider: "stub", model: "stub-rules-v1", base_url: null } }); preview(); }
          catch (e2) { out.textContent = `${e2.title}. ${e2.detail || ""}`; }
        };
      } else out.textContent = `${err.title}. ${err.detail || ""}`;
      return;
    }
    out.textContent = "";
    st.previewed = pv.spec; st.spec = pv.spec; st.key = null;
    const fails = pv.results.filter((r) => !r.passed).slice(0, 3), passes = pv.results.filter((r) => r.passed).slice(0, 3);
    const named = new Set(fails.concat(passes).map((r) => r.trace_id).concat(pv.agreement?.disagreements.slice(0, 20).map((d) => d.trace_id) || []).filter(Boolean));
    const leads = named.size ? new Map((await api.traces({ id: [...named].slice(0, 20), page_size: 20 })).items.map((t) => [t.id, t])) : new Map();
    const who = (id) => { const t = leads.get(id); return t ? `${esc(t.name)}${t.company ? `, ${esc(t.company)}` : ""}` : "Open the lead"; };
    const ex = (r) => `<li><a href="trace.html?id=${r.trace_id}&observation=${r.span_id}&project=${project()}">${who(r.trace_id)}</a><span class="why">${esc(r.rationale)}</span></li>`;
    const rate = pv.graded ? Math.round((100 * pv.passed) / (pv.passed + pv.failed || 1)) : null;
    $("#pv-sub").textContent = `${pv.graded} newest of ${pv.matched} matching steps, nothing stored`;
    $("#pv").innerHTML = `<div class="pvhead"><p class="big2"><b>${rate == null ? "n/a" : rate + "%"}</b> pass: ${pv.passed} pass, ${pv.failed} fail${pv.unjudged ? `, ${pv.unjudged} the judge could not grade` : ""}${pv.judge?.provider === "stub" ? ` <span class="flag soft" title="Rules standing in for a model: a rubric with no quoted phrase passes everything. Pick a real judge in Settings.">Stand-in judge</span>` : ""}</p>
<div class="key"><span><svg width="8" height="12" aria-hidden="true"><rect class="pm" width="7" height="11" rx="1"/></svg>Pass, above the line</span><span><svg width="8" height="12" aria-hidden="true"><rect class="fm" width="7" height="11" rx="1"/></svg>Fail, below</span><span>Newest first. Each mark opens its step.</span></div></div>
${pv.results.length ? `<div data-chart="strip"></div>` : `<p class="empty">No past step matches this spec. Widen "Only when" or pick another step type.</p>`}
${pv.results.length ? `<div class="grid3 eq exs"><div><h3>Fails</h3>${fails.length ? `<ol class="exl">${fails.map(ex).join("")}</ol>` : `<p class="note">None failed.</p>`}</div><div><h3>Passes</h3>${passes.length ? `<ol class="exl">${passes.map(ex).join("")}</ol>` : `<p class="note">None passed.</p>`}</div></div>` : ""}
${pv.agreement ? `<h3 class="agh">Against your labels</h3>${agreeBar(pv.agreement)}${pv.agreement.disagreements.length ? `<table class="list dis"><thead><tr><th scope="col">Lead</th><th scope="col">You said</th><th scope="col">It said</th><th scope="col">Why</th><th scope="col">Your note</th></tr></thead><tbody>
${pv.agreement.disagreements.slice(0, 20).map((d) => `<tr><td class="lead">${d.trace_id ? `<a href="trace.html?id=${d.trace_id}&observation=${d.span_id}">${who(d.trace_id)}</a>` : "No lead"}</td><td data-label="You said"><span class="grade${d.expected === "pass" ? "" : " bad"}">${d.expected}</span></td><td data-label="It said"><span class="grade${d.got === "pass" ? "" : " bad"}">${d.got}</span></td><td class="why">${esc(d.rationale)}</td><td>${esc(d.note || "")}</td></tr>`).join("")}</tbody></table>` : ""}`
  : `<p class="note">Pick a labelled dataset above to see how often this agrees with you.</p>`}`;
    $("#s-pv").hidden = false;
    mountCharts({ strip: (W) => strip(pv.results, W) });
    stale();
  }
  $("#go-preview").addEventListener("click", preview);

  $("#ok").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target, out = $("#ok-out");
    if (!f.reportValidity()) return;
    const by = F(f, "by").value.trim();
    saveSettings({ by });
    const body = { name: F(f, "name").value.trim(), spec: st.previewed, description: F(f, "description").value.trim(), requirement: st.requirement || null, by, dataset: dataset() };
    // One key per approved body: a retried click replays instead of appending a second version.
    const sig = canon(body);
    if (!st.key || st.keySig !== sig) { st.key = `ev-${crypto.randomUUID()}`; st.keySig = sig; }
    out.className = "note"; out.textContent = "Approving";
    try {
      const r = (await api.approve(body, st.key)).data;
      const s = await api.wsSettings().catch(() => null);
      out.innerHTML = `Approved <b>${esc(r.name)} v${esc(r.version)}</b>${r.created ? "" : " (already stored)"}. ${r.backfill_queued ? "Grading every lead now." : s?.grading === "off" ? `Grading is off in this workspace, so results appear once it is on (<a href="settings.html#judge">Settings</a>).` : ""} <a class="btn" href="evaluators.html?name=${encodeURIComponent(r.name)}&project=${project()}">Open it</a>`;
    } catch (err) { out.className = "errline"; out.textContent = `${err.title}. ${err.detail || ""}`; }
  });
});

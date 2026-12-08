// The traces table, shared by the project home (#traces) and traces.html: URL filters (at, late, g, by, leg, f, q),
// removable chips, search, server pagination ("1-10 of N", page in the URL).
import { api } from "./api.js";
import { NOW, nm, esc, time, dur, money, withParams, pageParams, pager } from "./ui.js";
import { ROWS, lead, groupLabel } from "./charts.js";

// URL filters -> GET .../traces parameters. Stage constraints intersect (current stage `at`, `leg` reached, chip "met").
function traceParams(p, proj, by) {
  const out = { project: proj, q: p.get("q") || null };
  let stages = new Set(ROWS);
  const keep = (list) => { stages = new Set([...stages].filter((s) => list.includes(s))); };
  const from = (k) => ROWS.slice(ROWS.indexOf(k));
  const at = p.get("at"), leg = p.get("leg"), g = p.get("g"), f = p.get("f");
  if (at) keep([at]);
  if (leg) keep(from(leg));
  if (f === "met") keep(from("meeting"));
  if (f === "alert") out.alert = "any";
  if (f === "failing") out.evaluator_failing = "any";
  // "Late": at Entered that is past the 24 h first-email line (wait there = time since start); elsewhere a monitor fired.
  if (p.get("late")) at === "entered" ? (out.start_before = new Date(NOW - 24 * 36e5).toISOString().slice(0, 19) + "Z") : (out.alert = "any");
  if (g) by === "rating" ? (g === "none" ? (out.unrated = "true") : (out.rating = g)) : (out.outcome = g);
  if (stages.size < ROWS.length) out.stage = [...stages].join(",");
  out.sort = at ? "start" : "-start"; // shortcut: no sort by current wait in the API; oldest start first is exact only at Entered
  return { params: out, empty: stages.size === 0 };
}

const ladder = (t) => `<span class="ladder" role="img" aria-label="Reached ${nm("stage", t.last)}">${ROWS.map((k) => `<i class="${t.stages[k] != null ? "on" + (k === "meeting" || k === "deal" ? " met" : "") : ""}" title="${nm("stage", k)}"></i>`).join("")}</span>`;

// p: URL params; total: leads in the project; hash: "#traces" on the home, "" on traces.html.
export async function tracesSection({ p, proj, total, by, hash, h = "h2" }) {
  const { params, empty } = traceParams(p, proj, by);
  const pp = pageParams();
  const page = empty ? { items: [], page: 1, page_size: pp.page_size, total: 0, total_pages: 0 } : await api.traces({ ...params, ...pp });
  const clear = withParams({ at: null, late: null, g: null, leg: null, f: null, q: null, page: null }) + hash;
  const at = p.get("at");
  const active = [
    at && [at === "deal" ? "Reached a deal" : `At ${nm("stage", at)} now`, "at"], p.get("late") && [at === "entered" ? "Past 24 h" : "Monitor fired", "late"],
    p.get("g") && [groupLabel(by, p.get("g")), "g"], p.get("leg") && [`Reached ${nm("stage", p.get("leg"))}`, "leg"],
    p.get("f") && [{ alert: "Monitor fired", failing: "Failing a grade", met: "Reached a meeting" }[p.get("f")], "f"], p.get("q") && [`Search: ${p.get("q")}`, "q"],
  ].filter(Boolean);
  const chips = [["alert", "Monitor fired"], ["failing", "Failing a grade"], ["met", "Reached a meeting"]];
  return `<div class="head trh"><${h} id="h-tr">Traces <span class="note">${page.total ? `${(page.page - 1) * page.page_size + 1}-${Math.min(page.total, page.page * page.page_size)} of ${page.total}` : "0"}${page.total < total ? `, filtered from ${total}` : ""}</span></${h}>
  <form class="search" role="search" action="${hash}"><input type="hidden" name="project" value="${esc(proj)}">${["at", "late", "g", "leg", "f", "by"].filter((k) => p.get(k)).map((k) => `<input type="hidden" name="${k}" value="${esc(p.get(k))}">`).join("")}<label class="vh" for="tq">Search leads</label><input id="tq" name="q" type="search" placeholder="Name, company, email" value="${esc(p.get("q") || "")}"></form>
  <div class="filters">${active.length ? active.map(([l, k]) => `<a class="chip on" href="${withParams({ [k]: null, page: null })}${hash}" aria-label="Remove filter ${esc(l)}">${esc(l)} <svg width="9" height="9" viewBox="0 0 9 9" aria-hidden="true"><path d="M1 1 L8 8 M8 1 L1 8" stroke="currentColor" stroke-width="1.6"/></svg></a>`).join("") + `<a class="chip" href="${clear}">Clear, all ${total}</a>` : chips.map(([k, l]) => `<a class="chip" href="${withParams({ f: k, page: null })}${hash}">${l}</a>`).join("")}</div></div>
  ${page.items.length ? `<table class="list"><thead><tr><th scope="col">Lead</th><th scope="col">Stages reached</th><th scope="col">Hours to first email</th><th scope="col">Waiting at stage</th><th scope="col">Monitor</th><th scope="col">Failing grades</th><th scope="col">Entered</th><th scope="col">Cost</th></tr></thead>
  <tbody>${page.items.map((r) => { const t = lead(r), h1 = t.stages.email; return `<tr>
    <td class="lead"><a href="trace.html?id=${t.id}&project=${proj}">${esc(t.name)}</a><small>${esc(t.co || "No company")}${t.rating ? ", " + esc(t.rating) : ""}</small></td>
    <td>${ladder(t)} <span class="note">${nm("stage", t.last)}</span></td>
    <td data-label="First email after">${h1 == null ? `<span class="hrs late">none yet</span>` : `<span class="hrs${h1 > 24 ? " late" : ""}">${dur(h1)}</span>`}</td>
    <td data-label="Waiting">${t.last === "deal" ? `<span class="note">Done</span>` : `${dur(t.wait_h)} at ${nm("stage", t.last)}`}</td>
    <td data-label="Monitor">${t.alerts.map((m) => `<span class="flag" title="${esc(m)}">${esc(nm("monitor", m))}</span>`).join(" ") || `<span class="note">None</span>`}</td>
    <td data-label="Failing grades">${r.failing_evaluators.map((e) => `<span class="flag soft" title="${esc(e)}">${esc(nm("evaluator", e))}</span>`).join(" ") || `<span class="note">None</span>`}</td>
    <td data-label="Entered">${time(r.start)}</td><td class="mono" data-label="Cost">${money(r.cost_usd)}</td></tr>`; }).join("")}</tbody></table>` : `<p class="empty">No trace matches these filters. <a href="${clear}">Show all ${total}</a></p>`}
  ${pager(page, { hash })}`;
}

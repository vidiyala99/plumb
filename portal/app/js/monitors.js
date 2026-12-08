// Monitors and alerts: every online monitor with its rule and fire count, fires per day, and the alerts list
// (newest first), filtered by monitor and project through the URL; each alert opens the step it fired on.
import { api } from "./api.js";
import { run, render, nm, esc, prose, time, q, withParams, pageParams, pager, limits, mountCharts } from "./ui.js";
import { monitorChart } from "./charts.js";

run("Monitors", async () => {
  const p = q(), mon = p.get("monitor"), proj = p.get("aproject");
  const [mons, projects, fires, res] = await Promise.all([
    api.monitors(pageParams("m")), api.projects(), api.timeseries({ metric: "monitor_fires", group_by: "monitor" }),
    api.alerts({ ...pageParams("a"), monitor: mon, project: proj }),
  ]);
  const chip = (label, patch, on) => `<a class="chip"${on ? ' aria-current="true"' : ""} href="${withParams({ apage: null, ...patch })}#alerts">${esc(label)}</a>`;
  render(`<div class="head"><div><h1>Monitors</h1><p class="sub">Online rules that fire when a lead stalls. They only fire for moments after the workspace connected.</p></div></div>
<div class="grid3">
<section class="sheet"><h2>Monitors</h2><table class="list"><thead><tr><th scope="col">Monitor</th><th scope="col">Rule</th><th scope="col">Fired</th></tr></thead><tbody>
${mons.items.map((m) => `<tr><td class="lead"><a href="${withParams({ monitor: m.name, page: null })}#alerts">${esc(nm("monitor", m.name))}</a><small class="mono">${esc(m.name)} v${esc(m.version)}</small></td><td>${esc(m.description)}</td><td><b>${m.fired}</b></td></tr>`).join("")}
</tbody></table>${pager(mons, { prefix: "m" })}</section>
<section class="sheet chart"><h2>Fires per day, all projects</h2><div data-chart="mon"></div></section>
</div>
<section class="sheet" id="alerts" style="margin-top:16px"><div class="head trh"><h2>Alerts <span class="note">${res.total}</span></h2>
<div class="filters">${chip("All monitors", { monitor: null }, !mon)}${mons.items.map((m) => chip(nm("monitor", m.name), { monitor: m.name }, mon === m.name)).join("")}</div>
<div class="filters">${chip("All projects", { aproject: null }, !proj)}${projects.items.map((x) => chip(nm("project", x.name), { aproject: x.name }, proj === x.name)).join("")}</div></div>
${res.items.length ? `<table class="list"><thead><tr><th scope="col">Fired</th><th scope="col">Monitor</th><th scope="col">Why</th><th scope="col">Lead step</th><th scope="col">Project</th></tr></thead><tbody>
${res.items.map((a) => `<tr><td>${time(a.fired_at)}</td><td><span class="flag">${esc(nm("monitor", a.monitor))}</span> <span class="mono">v${esc(a.version)}</span></td><td class="why">${prose(a.reason)}</td>
<td>${a.trace_id ? `<a href="trace.html?id=${a.trace_id}&observation=${a.span_id}&tab=grades&project=${a.project}">Open the step</a>` : `<span class="note">No lead</span>`}</td><td>${esc(nm("project", a.project))}</td></tr>`).join("")}</tbody></table>`
  : `<p class="empty">No alert matches. <a href="${withParams({ monitor: null, aproject: null, apage: null })}#alerts">Show all</a></p>`}
${pager(res, { prefix: "a", hash: "#alerts" })}</section>${limits([3])}`);
  if (location.hash) document.querySelector(location.hash)?.scrollIntoView();
  mountCharts({ mon: (W) => monitorChart(fires, mons.items, { scope: "any project", W }) });
});

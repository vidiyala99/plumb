// Project home: where leads wait, the timetable by group, monitor fires, evaluator pass rates, and the traces table.
// Every count links to the traces table, filtered through the URL (at, late, g, leg, f, q) and back on page 1.
import { api, getAll } from "./api.js";
import { run, render, nm, esc, money, q, withParams, narrow, project, limits, mountCharts } from "./ui.js";
import { lead, groups, hasRating, waiting, lanes, laneList, passGrid, monitorChart, headline } from "./charts.js";
import { tracesSection } from "./tracetable.js";

run("Projects", async () => {
  const p = q(), proj = project();
  const [P, projects, raw, fires, passes, mons] = await Promise.all([
    api.project(proj), api.projects(), getAll("/traces", { project: proj }),
    api.timeseries({ metric: "monitor_fires", group_by: "monitor", project: proj }),
    api.timeseries({ metric: "evaluator_pass_rate", group_by: "evaluator_version", project: proj }), api.monitors(),
  ]);
  const all = raw.map(lead);
  const by = p.get("by") || (hasRating(all) ? "rating" : "outcome");
  const G = groups(all, by);
  const link = (patch) => withParams({ at: null, late: null, g: null, leg: null, f: null, q: null, page: null, ...patch }) + "#traces";
  const table = await tracesSection({ p, proj, total: all.length, by, hash: "#traces" });
  const sw = (c) => `<svg width="14" height="10" aria-hidden="true">${c}</svg>`;
  const key = `<p class="key"><span>${sw('<circle class="dot" cx="7" cy="5" r="4"/>')}one lead</span><span>${sw('<rect width="14" height="10" fill="var(--band)"/>')}middle half</span><span>${sw('<rect x="6" width="2.5" height="10" fill="var(--ink)"/>')}median</span><span>${sw('<circle class="dot late" cx="7" cy="5" r="4"/>')}past 24 h or monitor fired</span></p>`;

  render(`
<div class="head">
  <div><h1>${esc(nm("project", proj))}</h1><p class="sub">${P.traces} leads, ${P.spans} spans, ${P.llm_calls} LLM calls, ${money(P.cost_usd)} spent <span class="mono">${esc(proj)}</span></p></div>
  <nav class="seg" aria-label="Projects">${projects.items.map((x) => `<a href="?project=${x.name}"${x.name === proj ? ' aria-current="page"' : ""}>${esc(nm("project", x.name))} ${x.traces}</a>`).join("")}</nav>
</div>
<p class="lede">${headline(G, by, link)}</p>
<section class="sheet" aria-labelledby="h-w"><div class="sh"><h2 id="h-w">Where leads wait now</h2>${key}</div><div data-chart="wait"></div><p class="note">Time at the current stage. Click a dot for that lead, a count for the list.</p></section>
<section class="sheet tt-sec" aria-labelledby="h-l"><div class="sh"><h2 id="h-l">Timetable by ${by === "rating" ? "booth rating" : "outcome"}</h2>
  <nav class="seg sm" aria-label="Group by">${[["rating", "Booth rating"], ["outcome", "Outcome"]].filter(([k]) => k === "outcome" || hasRating(all)).map(([k, l]) => `<a href="${withParams({ by: k, g: null, leg: null, page: null })}"${by === k ? ' aria-current="page"' : ""}>${l}</a>`).join("")}</nav></div>
  <div data-chart="lanes"></div>
</section>
<div class="grid3">
  <section class="sheet chart" id="monitors" aria-labelledby="h-mon"><div class="sh"><h2 id="h-mon">Monitor fires per day</h2><a class="note" href="monitors.html?project=${proj}">All alerts</a></div><div data-chart="mon"></div></section>
  <section class="sheet" id="evaluators" aria-labelledby="h-ev"><div class="sh"><h2 id="h-ev">Evaluator pass rate by day and version</h2><a class="note" href="evaluators.html?project=${proj}">All evaluators</a></div>${passGrid(passes)}
  <p class="note">Percent passed per day on this project. A new evaluator version gets its own row.</p></section>
</div>
<section class="sheet" id="traces" style="margin-top:16px" aria-labelledby="h-tr">${table}</section>
${limits([0, 3])}`);
  mountCharts({
    wait: (W) => waiting(all, { W, link }),
    // Phones (and any slot under 700 px) get the lanes as a list: HTML text keeps the numbers readable.
    lanes: (W) => (narrow() || W < 700 ? laneList(G, link) : `${lanes(G, { W, link })}<p class="note">Hours since entry. Bold line: a typical lead, each leg at its median. Band: each leg's middle half. Point at a leg to see its leads.</p>`),
    mon: (W) => monitorChart(fires, mons.items, { W }),
  });
  if (location.hash) document.querySelector(location.hash)?.scrollIntoView();
});

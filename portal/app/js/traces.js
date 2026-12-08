// Traces: every lead in the project as one paginated table, with the same URL filters as the home's table.
import { getAll } from "./api.js";
import { run, render, q, project, limits, esc, nm } from "./ui.js";
import { lead, hasRating } from "./charts.js";
import { tracesSection } from "./tracetable.js";

run("Traces", async () => {
  const p = q(), proj = project();
  // shortcut: fetches every trace only to know the total and the default grouping; a project total endpoint would do.
  const all = (await getAll("/traces", { project: proj })).map(lead);
  const by = p.get("by") || (hasRating(all) ? "rating" : "outcome");
  render(`<div class="head"><div><h1>Traces</h1><p class="sub">${esc(nm("project", proj))}, one row per lead. Open a lead for its steps and grades.</p></div></div>
<section class="sheet" id="traces" aria-labelledby="h-tr">${await tracesSection({ p, proj, total: all.length, by, hash: "" })}</section>
${limits([0])}`);
});

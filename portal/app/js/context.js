// Context docs (ICP, pricing, messaging) her LLM judges and the evaluator drafter read. The API replaces the whole
// set on each PUT, so every add, edit and remove writes the full list and redraws from the answer.
import { api } from "./api.js";
import { render, esc, time } from "./ui.js";

const DOC_MAX = 20000, ALL_MAX = 100000, N_MAX = 20;
// Fill of a limit: the bar is the share used; the numbers sit beside it.
const use = (n, max, label) => `<span class="rate"><span class="rbar" role="img" aria-label="${n} of ${max} ${label}"><i style="width:${Math.min(100, (100 * n) / max)}%"></i></span><span class="note">${n.toLocaleString("en-US")} of ${max.toLocaleString("en-US")} ${label}</span></span>`;

export async function contextDocs(tabs) {
  let docs = (await api.contextDocs()).docs;
  const draw = (msg = "") => {
    const total = docs.reduce((n, d) => n + d.text.length, 0);
    render(`<div class="head"><div><h1>Context docs</h1><p class="sub">What your LLM judges and the drafter read before grading: your ICP, pricing, messaging.</p></div><div class="row2">${tabs("context")}</div></div>
<div class="grid2 ctx">
<section class="sheet" aria-labelledby="h-docs"><div class="sh"><h2 id="h-docs">${docs.length} of ${N_MAX} docs</h2>${use(total, ALL_MAX, "characters in all")}</div>
${docs.length ? `<ol class="docs">${docs.map((d, i) => `<li><details><summary><b>${esc(d.name)}</b>${use(d.text.length, DOC_MAX, "characters")}<span class="note">${time(d.updated_at)}</span></summary>
<form class="form wide" data-edit="${i}" novalidate><label class="fld">Text<textarea name="text" rows="8" maxlength="${DOC_MAX}">${esc(d.text)}</textarea></label>
<div class="row2"><button class="btn primary" type="submit">Save changes</button><button class="btn" type="button" data-del="${i}">Remove</button></div></form></details></li>`).join("")}</ol>`
  : `<p class="empty">No docs yet. Judges then grade from the requirement alone.</p>`}
<p class="note" role="status" id="ctx-out">${msg}</p></section>
<section class="sheet" aria-labelledby="h-add"><h2 id="h-add">Add a doc</h2>
<form class="form wide" id="add" novalidate>
  <label class="fld">Name<input name="name" required maxlength="100" placeholder="ICP" autocomplete="off"></label>
  <label class="fld">Upload a text file<input name="file" type="file" accept=".md,.txt,.csv,.json,text/plain,text/markdown"></label>
  <label class="fld">Or paste it<textarea name="text" rows="8" maxlength="${DOC_MAX}" placeholder="Who we sell to, what we charge, how we say it"></textarea></label>
  <div class="row2"><button class="btn primary" type="submit"${docs.length >= N_MAX ? " disabled" : ""}>Add</button></div>
</form></section></div>`);
  };
  const out = (t, bad) => { const o = document.getElementById("ctx-out"); o.className = bad ? "errline" : "note"; o.textContent = t; };
  const save = async (next, ok) => {
    out("Saving");
    try { docs = (await api.putContextDocs(next.map(({ name, text }) => ({ name, text })))).data.docs; draw(ok); }
    catch (e) { out(`Not saved: ${e.title}. ${e.detail || ""}`, true); }
  };
  draw();
  const main = document.getElementById("main");
  main.addEventListener("change", async (e) => {
    if (e.target.name !== "file" || !e.target.files[0]) return;
    const f = e.target.files[0], form = e.target.form;
    if (f.size > DOC_MAX * 4) { out(`${f.name} is too big: a doc holds ${DOC_MAX.toLocaleString("en-US")} characters.`, true); return; }
    form.elements.text.value = (await f.text()).slice(0, DOC_MAX);
    if (!form.elements.name.value) form.elements.name.value = f.name.replace(/\.[^.]+$/, "").slice(0, 100);
  });
  main.addEventListener("submit", (e) => {
    e.preventDefault();
    const f = e.target, text = f.elements.text.value.trim();
    if (f.id === "add") {
      const name = f.elements.name.value.trim();
      if (!name || !text) { out("Give the doc a name and some text.", true); return; }
      if (docs.some((d) => d.name === name)) { out(`A doc named ${name} exists; open it to edit.`, true); return; }
      save([...docs, { name, text }], `Added ${name}.`);
    } else if (f.dataset.edit) {
      if (!text) { out("A doc needs text; use Remove to drop it.", true); return; }
      save(docs.map((d, i) => (i === +f.dataset.edit ? { ...d, text } : d)), "Saved.");
    }
  });
  main.addEventListener("click", (e) => {
    const b = e.target.closest("[data-del]");
    if (b) save(docs.filter((_, i) => i !== +b.dataset.del), "Removed.");
  });
}

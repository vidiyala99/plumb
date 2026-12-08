// "Add to dataset": mark one span good (should pass) or bad (should fail), with a note, in one of her labelled
// datasets (LangSmith's Add to Dataset, one click from the item). Rendered as plain HTML by the caller; one delegated
// listener handles every instance, so redrawn panes need no rewiring.
import { api } from "./api.js";
import { esc } from "./ui.js";

const LAST = "gtm.dataset";
let names = null;
const known = () => (names ||= api.evalDatasets({ page_size: 100 }).then((r) => r.items.map((d) => d.name)).catch(() => []));

export const DS_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;

// Read, change one example, write back (the API replaces a dataset whole).
// shortcut: two tabs editing one dataset at once can drop the other's change; upgrade when the API takes a per-example write.
export async function upsertExample(name, ex) {
  // Look the name up in the list first, so a new dataset costs no 404 (the browser logs every failed request).
  const ds = (await api.evalDatasets({ page_size: 100 })).items.some((d) => d.name === name) ? await api.evalDataset(name) : { description: null, examples: [] };
  const examples = ds.examples.filter((x) => x.span_id !== ex.span_id).concat(ex);
  return (await api.putEvalDataset(name, { description: ds.description, examples })).data;
}

export function dsAdd(spanId) {
  const last = localStorage.getItem(LAST) || "";
  return `<form class="dsadd" data-span="${esc(spanId)}" novalidate>
  <h4>Add to a labelled dataset</h4>
  <div class="dsrow"><label class="fld">Dataset<input name="ds" list="ds-names" value="${esc(last)}" placeholder="enterprise-firsts" required pattern="[a-z0-9][a-z0-9_\\-]{0,62}" spellcheck="false" autocomplete="off"></label>
  <div class="opts sm" role="group" aria-label="This step should"><button class="opt" type="button" data-exp="pass" aria-pressed="false">Good, should pass</button><button class="opt" type="button" data-exp="fail" aria-pressed="false">Bad, should fail</button></div></div>
  <label class="fld">Note, optional<input name="note" placeholder="Why" autocomplete="off"></label>
  <div class="row2"><button class="btn" type="submit">Save example</button><span class="note" role="status"></span></div>
</form>`;
}

document.addEventListener("focusin", async (e) => {
  if (!e.target.matches?.(".dsadd [name=ds]") || document.getElementById("ds-names")) return;
  const dl = document.createElement("datalist");
  dl.id = "ds-names";
  document.body.append(dl);
  dl.innerHTML = (await known()).map((n) => `<option value="${esc(n)}">`).join("");
});
document.addEventListener("click", (e) => {
  const b = e.target.closest(".dsadd .opt");
  if (!b) return;
  b.closest(".opts").querySelectorAll(".opt").forEach((o) => o.setAttribute("aria-pressed", o === b));
});
document.addEventListener("submit", async (e) => {
  const f = e.target.closest(".dsadd");
  if (!f) return;
  e.preventDefault();
  const out = f.querySelector("[role=status]"), name = f.ds.value.trim(), exp = f.querySelector('.opt[aria-pressed="true"]')?.dataset.exp;
  out.className = "note";
  if (!DS_NAME.test(name)) { out.className = "errline"; out.textContent = "Name the dataset: lower-case letters, digits, - or _."; f.ds.focus(); return; }
  if (!exp) { out.className = "errline"; out.textContent = "Pick good or bad first."; return; }
  out.textContent = "Saving";
  try {
    const ds = await upsertExample(name, { span_id: f.dataset.span, expected: exp, note: f.note.value.trim() || null });
    localStorage.setItem(LAST, name);
    names = null;
    out.innerHTML = `Saved in <a href="datasets.html?name=${encodeURIComponent(name)}">${esc(name)}</a>, ${ds.examples.length} example${ds.examples.length === 1 ? "" : "s"}.`;
  } catch (err) { out.className = "errline"; out.textContent = `Not saved: ${err.title || err.message}. ${err.detail || ""}`; }
});

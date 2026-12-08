// Audit home: WHERE the funnel leaks (map strip: stages as bars, each gap a numbered red pin on its leg, sized by
// meetings lost) and WHAT TO CHANGE (ranked fix list, first row open). A pin opens its row; an open row rings its pin.
import { api } from "./api.js";
import { run, render, esc, nm, project, limits } from "./ui.js";
import { audit, lede, fmt, evid, segbar, leg, testBtn, sampleLine, projSeg, STAGES } from "./audit-data.js";

const H = 104; // tallest stage bar in px at desktop; the strip stays near 240px tall at 1440

run("Audit", async () => {
  const proj = project();
  const [A, projects] = await Promise.all([audit(proj), api.projects()]);
  const G = A.gaps, top3 = G.slice(0, 3), rest = G.slice(3), MISS = A.missing;
  const sum = top3.reduce((s, g) => s + g.lost, 0);
  const R = Object.fromEntries(A.reached);

  // Pin area ~ the gap's size: meetings lost, or leads affected when no lead in the project has met yet.
  const byLeads = !A.all.k, val = (g) => (byLeads ? g.n : g.lost);
  const maxV = Math.max(0.1, ...G.map(val));
  const D = (v) => Math.round(20 + 22 * Math.sqrt(Math.max(0, v) / maxV));
  const unit = byLeads ? "leads affected" : "meetings lost (est.)";
  const size = (g) => (byLeads ? `${g.n} leads, no meetings yet` : `about ${fmt(g.lost)} meetings lost, ${g.n} leads`);
  // One pin per row of its leg's column, its gap name beside it, so no pin can be read as belonging to the next leg.
  const pin = (g) => `<span class="pr"><a class="pin" href="#g-${g.id}" style="width:${D(val(g))}px;height:${D(val(g))}px" aria-label="Gap ${g.rank}: ${esc(g.title)}, ${size(g)}" title="${g.rank}. ${esc(g.title)}: ${size(g)}">${g.rank}</a><a class="pn" href="#g-${g.id}" tabindex="-1" aria-hidden="true">${esc(g.title)}</a></span>`;
  const keyVals = [...new Set([Math.min(...G.map(val)), maxV / 4, maxV].map((v) => +fmt(v)))].filter((v) => v >= 0);
  const key = G.length ? `<p class="pkey"><span>Red pin = one gap, numbered by rank. Size = ${unit}:</span>${keyVals.map((v) => `<span class="kv"><i style="width:${D(v)}px;height:${D(v)}px"></i>${fmt(v)}</span>`).join("")}<span class="kv"><i class="ph"></i>needs data</span></p>` : "";

  const station = (s) => `<div class="stn"><span class="cnt">${R[s]}</span><span class="col" style="height:${Math.max(3, (H * R[s]) / Math.max(1, R.entered))}px;--w:${Math.max(2, (100 * R[s]) / Math.max(1, R.entered))}%"></span><span class="lab">${nm("stage", s)}</span></div>`;
  const gapcol = (from, to, extra = "", conv) => `<div class="gp"><div class="pins">${G.filter((g) => g.from === from).map(pin).join("")}${extra}</div>${conv ?? (R[from] ? `<span class="conv"><b>${R[to]} of ${R[from]}</b> go on</span>` : "")}</div>`;
  const named = A.channels.filter((c) => c.c !== "unknown");
  const source = named.length
    ? `<div class="stn src chs"><div class="chl">${A.channels.slice(0, 4).map((c) => `<span title="${esc(nm("channel", c.c))}: ${c.n} leads, ${c.k} met"><span>${esc(nm("channel", c.c))} <b>${c.n}</b></span><i style="width:${Math.max(2, (100 * c.n) / A.ts.length)}%"></i></span>`).join("")}${A.channels.length > 4 ? `<span class="tn">${A.channels.length - 4} more</span>` : ""}</div><span class="lab">Channels</span></div>`
    : `<div class="stn src ph"><span class="col"></span><span class="lab">Channels</span><span class="phtag">Needs data</span></div>`;
  const qpins = MISS.map((m, i) => `<span class="pr"><a class="pin ph" href="#m-${i}" aria-label="${esc(m.title)}: needs ${esc(m.needs)}" title="${esc(m.title)}: needs ${esc(m.needs)}">?</a><a class="pn" href="#m-${i}" tabindex="-1" aria-hidden="true">${esc(m.title)}</a></span>`).join("");
  const map = `<div class="fmap amap" role="img" aria-label="Funnel: ${STAGES.map((s) => `${nm("stage", s)} ${R[s]}`).join(", ")}; ${G.length} gaps pinned on their leg, numbered by rank">
  ${source}${gapcol("source", "entered", qpins, named.length ? "" : `<span class="conv">no channel field yet</span>`)}
  ${STAGES.map((s, i) => station(s) + (i < STAGES.length - 1 ? gapcol(s, STAGES[i + 1]) : "")).join("")}
</div>`;

  const fx = (g, sm = false) => `<details class="fx${g.rank === 1 ? " first" : ""}${sm ? " sm" : ""}" id="g-${g.id}"${g.rank === 1 ? " open" : ""}>
  <summary><span class="gr">${g.rank}</span>
    <div><h3>${esc(g.fix)}</h3><span class="chipw">${esc(g.title)}</span> <span class="chipw">${leg(g)}</span>${g.step ? ` <span class="chipw">${esc(g.step)}</span>` : ""}</div>
    <div class="big3w"><div class="big3"><div>${A.all.k ? `<b class="late">${fmt(g.lost)}</b>meetings lost (est.)` : `<b>n/a</b>meetings lost (no meetings yet)`}</div><div><b>${g.n}</b>leads</div></div>${sampleLine(g)}</div>
    <div class="fixc">${testBtn(g)}</div><span class="chev" aria-hidden="true"></span></summary>
  <div class="drill">
    <div><h4>Who</h4>${segbar(g.seg, g.n)}<details class="basis" open><summary>How this is estimated</summary>${esc(g.basis)}</details><h4>Why</h4>${g.why.map(evid).join("")}</div>
    <div><h4>First ${Math.min(10, g.n)} of ${g.n} leads</h4><ol>${g.leads.slice(0, 10).map((t) => `<li><a href="trace.html?id=${t.id}&project=${proj}">${esc(t.name)}</a> <span class="tn">${esc(t.company)}${t.rating ? ", " + esc(t.rating) : ""}</span></li>`).join("")}</ol></div>
  </div>
</details>`;

  render(`<div class="head"><div><h1>Audit</h1><p class="sub">${esc(nm("project", proj))}, ${A.ts.length} leads. The map shows where leads leak; the list, what to change.</p></div>${projSeg(projects, proj)}</div>
${!A.all.k ? lede(A) : top3.length ? `<p class="lede big">Top fix: <b>${esc(top3[0].fix)}</b>. It closes <b>${esc(top3[0].title.toLowerCase())}</b> on <b>${top3[0].n} leads</b>, about <b class="late">${fmt(top3[0].lost)} meetings</b>. The top 3 together touch about <b class="late">${fmt(sum)}</b> (they overlap).</p>` : `<p class="lede big">No gap found in this project.</p>`}
<section class="sheet mapsheet" aria-labelledby="h-map"><div class="sh"><h2 id="h-map">Where leads leak</h2>${key}</div>${map}</section>
<section class="sheet fixes" aria-labelledby="h-fix"><div class="sh"><h2 id="h-fix">What to change, biggest first</h2><p class="note">Gaps overlap, so sizes do not add up.</p></div>${top3.map((g) => fx(g)).join("") || `<p class="note">No gap found.</p>`}</section>
<section class="sheet fixes" aria-labelledby="h-also"><div class="sh"><h2 id="h-also">Also found</h2></div>
${rest.map((g) => fx(g, true)).join("")}
${MISS.map((m, i) => `<div class="fx sm miss ph" id="m-${i}" tabindex="-1"><span class="gr">?</span><div><h3>${esc(m.title)}</h3><span class="tn">${esc(m.where)}. The API has no ${esc(m.needs)}.</span></div><span class="phtag">Needs data</span></div>`).join("")}</section>
${limits([0, 2])}`);

  // Pin -> row: open it and bring it into view. Row -> pin: an open row rings its pin; a hovered row lights it.
  const main = document.getElementById("main");
  const pinOf = (row) => main.querySelector(`.amap a.pin[href="#${CSS.escape(row.id)}"]`);
  // The open row lives in the hash as gap=<row id>, merged with any other hash params (a bare #<row id> still works).
  const hashParams = () => { const p = new URLSearchParams(location.hash.slice(1)); [...p.keys()].forEach((k) => !p.get(k) && document.getElementById(k) && p.delete(k)); return p; };
  const sync = () => main.querySelectorAll("details.fx").forEach((d) => pinOf(d)?.classList.toggle("on", d.open));
  const go = (id, smooth) => {
    const row = document.getElementById(id);
    if (!row) return;
    if (row.tagName === "DETAILS") row.open = true;
    row.scrollIntoView({ block: "start", behavior: smooth && !matchMedia("(prefers-reduced-motion: reduce)").matches ? "smooth" : "auto" });
    row.classList.remove("hl"); void row.offsetWidth; row.classList.add("hl");
    (row.querySelector("summary") || row).focus?.({ preventScroll: true });
    const p = hashParams(); p.set("gap", id);
    history.replaceState(null, "", location.pathname + location.search + "#" + p);
  };
  main.addEventListener("click", (e) => { const a = e.target.closest(".amap a[href^='#']"); if (a) { e.preventDefault(); go(a.hash.slice(1), true); } });
  main.addEventListener("toggle", sync, true);
  const light = (e) => { const row = e.target.closest?.("details.fx"); main.querySelectorAll(".amap a.pin.hot").forEach((p) => p.classList.remove("hot")); if (row && e.type !== "pointerout") pinOf(row)?.classList.add("hot"); };
  ["pointerover", "pointerout", "focusin"].forEach((t) => main.addEventListener(t, light));
  sync();
  const start = hashParams().get("gap") || location.hash.slice(1);
  if (start && document.getElementById(start)) go(start, false);
});

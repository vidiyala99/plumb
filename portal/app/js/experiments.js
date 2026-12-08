// Experiments: a rule change replayed over a dataset of past leads. List, then compare (?id=): A is today's rule
// (the source), B the change; wins and losses per lead, click a count to see exactly those leads.
import { api } from "./api.js";
import { run, render, esc, time, exact, dur, q, withParams, pageParams, pager, limits } from "./ui.js";

const letter = (k) => `<span class="xl x${k}">${k}</span>`;
const pctOf = (k, n) => (n ? Math.round((100 * k) / n) : 0);

async function list() {
  const res = await api.experiments(pageParams());
  render(`<div class="head"><div><h1>Experiments</h1><p class="sub">Each replays one rule change over a dataset of past leads and counts the leads it would win or lose.</p></div></div>
<section class="sheet">${res.items.length ? `<table class="list"><thead><tr><th scope="col">Change</th><th scope="col">Dataset</th><th scope="col">Run</th><th scope="col">Leads</th><th scope="col">Wins</th><th scope="col">Losses</th><th scope="col">Effect</th></tr></thead><tbody>
${res.items.map((x) => `<tr><td class="lead"><a href="?id=${x.id}">${esc(x.change.name)}</a><small>${esc(x.change.rule)}</small></td><td class="mono" data-label="Dataset">${esc(x.dataset)}</td><td data-label="Run">${time(x.decided_at)}</td>
<td data-label="Leads">${x.summary.leads}</td><td data-label="Better (wins)"><b class="up">${x.summary.wins}</b></td><td data-label="Worse (losses)"><b class="${x.summary.losses ? "down" : ""}">${x.summary.losses}</b></td><td data-label="Effect">${x.summary.effect_pts > 0 ? "+" : ""}${x.summary.effect_pts} pts</td></tr>`).join("")}</tbody></table>` : `<p class="empty">No experiment yet. An experiment appears here when a rule change is replayed over a dataset.</p>`}
${pager(res)}</section>`);
}

async function compare(id) {
  const flip = q().get("flip");
  const [x, res] = await Promise.all([api.experiment(id), api.experimentRows(id, { ...pageParams(), flip: ["win", "loss", "any", "none"].includes(flip) ? flip : null })]);
  const s = x.summary, n = s.leads;
  const pair = (label, a, b, note) => `<div class="cmp"><h3>${label}</h3>
    <div class="cbar">${letter("A")}<span class="rbar"><i class="a" style="width:${pctOf(a, n)}%"></i></span><b>${pctOf(a, n)}%</b><span class="note">${a} of ${n}</span></div>
    <div class="cbar">${letter("B")}<span class="rbar"><i class="b" style="width:${pctOf(b, n)}%"></i></span><b>${pctOf(b, n)}%</b><span class="note">${b} of ${n}</span></div>${note || ""}</div>`;
  const chip = (label, v) => `<a class="chip"${(flip || null) === v ? ' aria-current="true"' : ""} href="${withParams({ flip: v, page: null })}#rows">${label}</a>`;
  const arm = (r, k) => `${r[k].first_touch_h == null ? `<span class="note">no email</span>` : dur(r[k].first_touch_h)} <span class="grade${r[k].followup_24h ? "" : " bad"}">${r[k].followup_24h ? "pass" : "fail"}</span>`;
  render(`<div class="crumbs"><a href="experiments.html">Experiments</a> / ${esc(x.change.name)}</div>
<div class="head"><div><h1>Comparing</h1><div class="xchips"><span class="xchip">${letter("A")} Today's rule <span class="note">source</span></span><span class="xchip">${letter("B")} ${esc(x.change.name)}</span></div>
<p class="sub">${esc(x.change.rule)}. Dataset <span class="mono">${esc(x.dataset)}</span>, run ${time(x.decided_at)}, AE capacity ${s.ae_daily_capacity} a day.</p></div></div>
<div class="grid3 eq">
<section class="sheet">${pair("First email within 24 h of the scan", s.base_pass, s.cand_pass, `<p class="deltas">B against A: <a class="up" href="${withParams({ flip: "win", page: null })}#rows">${s.wins} leads better</a> <a class="down" href="${withParams({ flip: "loss", page: null })}#rows">${s.losses} worse</a> <span class="note">exact under the rule; ${s.routed} leads routed to the AE</span></p>`)}</section>
<section class="sheet"><div class="cmp"><h3>Meetings within 14 days</h3>
<p class="big2"><b>${s.meetings_14d}</b> today <span class="note">of ${n} leads</span></p><p class="big2"><b>${s.est_meetings_14d}</b> estimated under B <span class="note">${s.effect_pts > 0 ? "+" : ""}${s.effect_pts} pts; registered prediction ${x.predicted_effect_pts == null ? "none" : (x.predicted_effect_pts > 0 ? "+" : "") + x.predicted_effect_pts + " pts"}</span></p>
<p class="note">Meeting rate when the first email was fast: ${Math.round(s.meeting_rate_if_fast * 100)}%, when slow: ${Math.round(s.meeting_rate_if_slow * 100)}%. An estimate, not a replay: see the limits below.</p></div></section>
</div>
<section class="sheet" id="rows" style="margin-top:16px"><div class="head trh"><h2>Leads <span class="note">${res.total}</span></h2>
<div class="filters">${chip("All", null)}${chip("Better under B", "win")}${chip("Worse under B", "loss")}${chip("Changed", "any")}${chip("Same", "none")}</div></div>
${res.items.length ? `<table class="list xrows"><thead><tr><th scope="col">Lead</th><th scope="col">Scanned</th><th scope="col">Routed to AE</th><th scope="col">${letter("A")} first email</th><th scope="col">${letter("B")} first email</th><th scope="col">B against A</th><th scope="col">Outcome</th></tr></thead><tbody>
${res.items.map((r) => `<tr><td class="lead"><a href="trace.html?id=${r.trace_id}">${esc(r.company || r.account || "No company")}</a><small class="mono">${esc(r.person)}</small></td>
<td data-label="Scanned"><time datetime="${r.scan_at}" title="${exact(r.scan_at)}">${exact(r.scan_at).replace(/, \d{4}.*/, "")}</time></td><td data-label="Routed to AE">${r.routed ? "Yes" : `<span class="note">No</span>`}</td>
<td data-label="A first email">${arm(r, "base")}</td><td data-label="B first email">${arm(r, "cand")}</td>
<td class="flipc ${r.flip || ""}" data-label="B against A">${r.flip === "win" ? "Better" : r.flip === "loss" ? "Worse" : `<span class="note">Same</span>`}</td>
<td data-label="Outcome">${r.meeting_14d ? "Meeting" : r.replied_30d ? "Replied" : `<span class="note">Neither</span>`}</td></tr>`).join("")}</tbody></table>` : `<p class="empty">No lead matches. <a href="${withParams({ flip: null, page: null })}#rows">Show all</a></p>`}
${pager(res, { hash: "#rows" })}</section>
<section class="sheet" style="margin-top:16px"><h2>Limits of this replay</h2><ul class="lim">${x.limits.map((l) => `<li>${esc(l)}</li>`).join("")}</ul></section>`);
  if (location.hash) document.querySelector(location.hash)?.scrollIntoView();
}

run("Experiments", () => (q().get("id") ? compare(q().get("id")) : list()));

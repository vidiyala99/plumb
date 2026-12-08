// The "Timetable" view. Stages are the stations, time runs left to right.
// Aggregates first: where leads wait now (one dot per lead) and, per group, the middle half of leads moving leg by leg.
// Individual lines appear only for the leg under the pointer.
import { NOW, esc, dur, nm, pageParams, pager, project, dayLabel, narrow, vw } from "./ui.js";

export const ROWS = ["entered", "email", "reply", "meeting", "deal"];
export const SLA = 24; // first email due within 24 h of entry (evaluator followup_24h)

// API trace -> the shape the charts read: hours since entry per reached stage, age, monitors that fired.
export function lead(t) {
  const t0 = new Date(t.start);
  const stages = Object.fromEntries(t.stages.map((s) => [s.stage, (new Date(s.entered_at) - t0) / 36e5]));
  const cur = t.stages[t.stages.length - 1];
  return { id: t.id, p: t.project, name: t.name, co: t.company, rating: t.rating, outcome: t.outcome, stages, alerts: t.monitors,
    age_h: (NOW - t0) / 36e5, wait_h: cur.wait_s / 3600, last: t.current_stage };
}
export const lastStage = (t) => t.last;
export const waitH = (t) => t.wait_h;
// Nearest-rank quantile, the same rule as GET .../stats/stage-legs.
export const quant = (v, p) => { const s = [...v].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))] : null; };
export const late = (t) => (t.last === "entered" && t.wait_h > SLA) || t.alerts.length > 0;

// Groups: booth rating when the project has one, else outcome. Each: [key, label, leads].
const RATING = [["Hot", "Hot at the booth"], ["Warm", "Warm at the booth"], ["Cold", "Cold at the booth"], ["none", "No booth rating"]];
const OUTCOMES = ["meeting_14d", "replied_30d", "moving", "stalled_first_email", "no_first_email"];
export const hasRating = (ts) => ts.some((t) => t.rating);
export function groups(ts, by) {
  if (by === "rating") return RATING.map(([k, l]) => [k, l, ts.filter((t) => (t.rating || "none") === k)]).filter((g) => g[2].length);
  return OUTCOMES.map((k) => [k, nm("outcome", k), ts.filter((t) => t.outcome === k)]).filter((g) => g[2].length);
}
export const groupLabel = (by, k) => (by === "rating" ? (RATING.find((r) => r[0] === k) || [k, k])[1] : nm("outcome", k));
const firstEmail = (ts) => ({ med: quant(ts.map((t) => t.stages.email).filter((v) => v != null), 0.5), past: ts.filter((t) => (t.stages.email ?? t.age_h) > SLA).length });

const tick = (x, y1, y2, cls = "") => `<line class="${cls}" x1="${x}" x2="${x}" y1="${y1}" y2="${y2}"/>`;
const txt = (x, y, s, cls = "", anchor = "start") => `<text class="${cls}" x="${x}" y="${y}" text-anchor="${anchor}">${s}</text>`;
const traceHref = (t) => `trace.html?id=${t.id}&project=${t.p}`;

// Where leads wait now: one row per stage, one dot per lead placed by hours waited there; band = middle half, bar = median.
export function waiting(ts, { W: CW, link }) {
  const W = narrow() ? CW : CW - 236;
  const rows = ROWS.slice(0, 4).map((k) => [k, ts.filter((t) => t.last === k)]).filter(([k, v]) => v.length || k !== "meeting");
  const done = ts.filter((t) => t.last === "deal").length;
  const hs0 = ts.filter((t) => t.last !== "deal").map(waitH);
  if (!hs0.length) return `<p class="note">No lead is waiting: every lead in this project reached a deal.</p>`;
  const maxH = Math.max(SLA * 2, ...hs0);
  // When every lead has waited past a week, start the axis at the day below the shortest wait (no 24 h line then).
  const days = Math.ceil(maxH / 24), lo = Math.min(...hs0) > 7 * 24 ? Math.floor(Math.min(...hs0) / 24) : 0, step = days - lo <= 14 ? 1 : 7;
  const R = 4, PAD = 10, xs = (h) => PAD + ((h - lo * 24) / ((days - lo) * 24)) * (W - 2 * PAD);
  const strip = (k, v) => {
    const cols = {}, pts = v.map((t) => { const x = xs(waitH(t)), c = Math.round(x / (2 * R + 1)), n = (cols[c] = (cols[c] || 0) + 1) - 1; return [t, x, n]; });
    const stack = Math.max(1, ...Object.values(cols)), H = Math.max(40, stack * (2 * R + 1) + 10), mid = H / 2;
    const hs = v.map(waitH);
    let g = "";
    for (let d = lo; d <= days; d += step) g += tick(xs(d * 24), 0, H, "grid");
    if (v.length) g += `<rect class="iqr" x="${xs(quant(hs, 0.25))}" y="2" width="${Math.max(2, xs(quant(hs, 0.75)) - xs(quant(hs, 0.25)))}" height="${H - 4}"><title>Middle half: ${dur(quant(hs, 0.25))} to ${dur(quant(hs, 0.75))}</title></rect>`;
    if (k === "entered" && !lo) g += tick(xs(SLA), 0, H, "sla");
    for (const [t, x, n] of pts) {
      const y = mid + (n % 2 ? 1 : -1) * Math.ceil(n / 2) * (2 * R + 1);
      g += `<a href="${traceHref(t)}"><circle class="dot${late(t) ? " late" : ""}" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${R}"/><circle class="hit" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${R + 3}"><title>${esc(t.name)}, ${esc(t.co)}${t.rating ? ", " + esc(t.rating) : ""}: ${dur(waitH(t))} at ${nm("stage", k)}${t.alerts.length ? ". " + t.alerts.map((m) => nm("monitor", m)).join(", ") : ""}</title></circle></a>`;
    }
    if (v.length) g += tick(xs(quant(hs, 0.5)), 2, H - 2, "med");
    return `<svg class="strip" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${v.length} leads waiting at ${nm("stage", k)}, median ${v.length ? dur(quant(hs, 0.5)) : "none"}">${g}</svg>`;
  };
  const axis = () => {
    let g = "";
    for (let d = lo; d <= days; d += step) g += txt(xs(d * 24), 14, d === 0 ? "0" : d + " d", "ax", d === lo ? "start" : d === days ? "end" : "middle");
    g += lo ? txt(xs(lo * 24), 30, `Axis starts at ${lo} d: every lead here has waited longer`, "ax") : txt(xs(SLA) + 4, 30, "24 h: first email due", "ax sla-t");
    return `<svg class="strip" viewBox="0 0 ${W} 36" width="${W}" height="36" aria-hidden="true">${g}</svg>`;
  };
  const row = ([k, v]) => {
    const hs = v.map(waitH), past = v.filter(late).length;
    return `<div class="wrow"><div class="wl">
      <a class="wn" href="${link({ at: k })}"><b>${v.length}</b> <span>at ${nm("stage", k)}</span></a>
      <span class="ws">${v.length ? `median ${dur(quant(hs, 0.5))}, longest ${dur(Math.max(...hs))}` : "none waiting"}</span>
      ${past ? `<a class="wlate" href="${link({ at: k, late: 1 })}">${past} ${k === "entered" ? "past 24 h" : "monitor fired"}</a>` : ""}
    </div>${strip(k, v)}</div>`;
  };
  return `<div class="waits">${rows.map(row).join("")}<div class="wrow axis"><div class="wl"><a class="wn" href="${link({ at: "deal" })}"><b>${done}</b> <span>reached a deal</span></a></div>${axis()}</div></div>`;
}

// Lanes: one lane per group sharing one time axis (hours since entry). Point at a leg to see each of its leads.
export function lanes(gs, { W = 1360, me = null, link = null } = {}) {
  const nar = W < 700;
  const L = nar ? 104 : 210, Rt = nar ? 8 : 200, gap = nar ? 17 : 20, top = 36, laneH = top + gap * 4 + 16, AX = 34;
  const H = gs.length * laneH + AX;
  // Chained legs: each leg's 25th, 50th and 75th percentile duration (over the leads that made it) added onto the
  // previous stage, so the bold line is the pace of a typical lead and always moves forward in time.
  const chains = gs.map(([, , ts]) => {
    const c = { entered: [0, 0, 0] }, legs = [];
    for (let j = 1; j < ROWS.length; j++) {
      const a = ROWS[j - 1], b = ROWS[j], S = ts.filter((t) => t.stages[b] != null && t.stages[a] != null);
      if (!S.length || !c[a]) continue;
      const legH = S.map((t) => t.stages[b] - t.stages[a]);
      c[b] = [0.25, 0.5, 0.75].map((p, n) => c[a][n] + quant(legH, p));
      legs.push({ a, b, S, legH, far: c[a][1] + Math.max(...legH) });
    }
    return { c, legs };
  });
  // x domain: whole days that hold every chain, fan and the trace's own stages; a compressed tail only for waiting.
  const reach = Math.max(48, ...chains.flatMap(({ c, legs }) => [...Object.values(c).map((v) => v[2]), ...legs.map((l) => l.far)]), ...(me ? [me.age_h] : []));
  const days = Math.min(7, Math.ceil(reach / 24)), lin = days * 24, tail = me && me.age_h > lin;
  const split = tail ? L + (W - L - Rt) * 0.86 : W - Rt, far = tail ? Math.max(me.age_h, lin + 1) : lin;
  const xs = (h) => (h <= lin ? L + (h / lin) * (split - L) : split + (Math.min(h, far) - lin) / (far - lin) * (W - Rt - split));
  let g = "";
  for (let d = 0; d <= days; d++) if (!nar || days <= 4 || d % 2 === 0 || d === 1) g += tick(xs(d * 24), 6, H - AX + 4, d === 1 ? "sla" : "grid") + txt(xs(d * 24), H - 12, d === 0 ? "entry" : "day " + d, "ax", d === 0 ? "start" : d === days && !tail ? "end" : "middle");
  if (tail) g += tick(split, 6, H - AX + 4, "split") + txt((split + W - Rt) / 2, H - 12, nar ? "later" : `day ${days} to ${Math.ceil(far / 24)}, compressed`, "ax", "middle");
  gs.forEach(([key, label, ts], i) => {
    const y0 = i * laneH, ys = (k) => y0 + top + ROWS.indexOf(k) * gap;
    g += `<rect class="lane${i % 2 ? " odd" : ""}" x="0" y="${y0}" width="${W}" height="${laneH - 4}"/>`;
    const head = txt(4, y0 + 17, `${esc(label)} <tspan class="n">${ts.length}</tspan>`, "lt");
    g += link ? `<a href="${link({ g: key })}">${head}</a>` : head;
    ROWS.forEach((k) => {
      const n = ts.filter((t) => t.stages[k] != null).length;
      g += `<line class="row" x1="${L}" x2="${W - Rt}" y1="${ys(k)}" y2="${ys(k)}"/>` + txt(L - 8, ys(k) + 4, `${nm("stage", k)} <tspan class="n${n ? "" : " zero"}">${n}</tspan>`, "sl", "end");
    });
    const { c, legs } = chains[i];
    for (const { a, b, S, legH } of legs) {
      const qa = c[a].map(xs), qb = c[b].map(xs);
      const ind = S.map((t) => `<line x1="${qa[1].toFixed(1)}" y1="${ys(a)}" x2="${xs(c[a][1] + t.stages[b] - t.stages[a]).toFixed(1)}" y2="${ys(b)}"/>`).join("");
      const body = `<polygon class="iqr" points="${qa[0]},${ys(a)} ${qa[2]},${ys(a)} ${qb[2]},${ys(b)} ${qb[0]},${ys(b)}"/><g class="ind">${ind}</g><line class="med" x1="${qa[1]}" y1="${ys(a)}" x2="${qb[1]}" y2="${ys(b)}"/><title>${esc(label)}, ${nm("stage", a)} to ${nm("stage", b)}: ${S.length} leads, median ${dur(quant(legH, 0.5))}, middle half ${dur(quant(legH, 0.25))} to ${dur(quant(legH, 0.75))}</title>`;
      g += link ? `<a class="leg" href="${link({ g: key, leg: b })}">${body}</a>` : `<g class="leg">${body}</g>`;
    }
    if (!nar) {
      const fe = firstEmail(ts);
      g += txt(W - Rt + 14, y0 + top + 4, `First email: median <tspan class="b">${fe.med == null ? "none" : dur(fe.med)}</tspan>`, "sum") + txt(W - Rt + 14, y0 + top + 22, `<tspan class="b${fe.past ? " late" : ""}">${fe.past} of ${ts.length}</tspan> past 24 h`, "sum");
    }
    if (me && ts.some((t) => t.id === me.id)) {
      const st = ROWS.filter((k) => me.stages[k] != null), ls = st[st.length - 1];
      const d = "M" + st.map((k) => `${xs(me.stages[k]).toFixed(1)} ${ys(k)}`).join(" L") + (ls !== "deal" ? ` L${xs(me.age_h).toFixed(1)} ${ys(ls)}` : "");
      g += `<path class="me" d="${d}"><title>${esc(me.name)}: at ${nm("stage", ls)} ${dur(me.wait_h)}</title></path>`;
    }
  });
  if (!nar) g += txt(xs(SLA) + 4, 4 + 12, "24 h: first email due", "ax sla-t");
  return `<svg class="lanes" viewBox="0 0 ${W} ${H}" role="img" aria-label="Stage timetable for ${gs.length} groups: middle half of leads per leg, median in bold">${g}</svg>`;
}

// Lanes as a list for phones: each group's stage counts and first-email timing, linked to its leads.
export const laneList = (gs, link) => `<ul class="lanelist">${gs.map(([key, label, ts]) => {
  const fe = firstEmail(ts);
  return `<li><a href="${link({ g: key })}"><b>${esc(label)}</b> <span class="n">${ts.length}</span></a>
  <span class="steps">${ROWS.map((k) => `<span>${nm("stage", k)} <b>${ts.filter((t) => t.stages[k] != null).length}</b></span>`).join("")}</span>
  <span class="ws">First email median ${fe.med == null ? "none" : dur(fe.med)}, <b class="${fe.past ? "hrs late" : ""}">${fe.past} of ${ts.length}</b> past 24 h</span></li>`;
}).join("")}</ul>`;

// Evaluator pass rate per day, one row per (evaluator, version): a cell is k of n passed that day.
export function passGrid(ts, { prefix = "ev", rows = 10, link = true, hash = "#evaluators" } = {}) {
  const series = ts.series.slice().sort((a, b) => (a.labels.evaluator + a.labels.version).localeCompare(b.labels.evaluator + b.labels.version));
  if (!series.length) return `<p class="note">No evaluator has run here yet.</p>`;
  const p = pageParams(prefix, rows), total = series.length, total_pages = Math.ceil(total / p.page_size);
  const slice = series.slice((p.page - 1) * p.page_size, p.page * p.page_size);
  const shade = ({ n, k }) => {
    if (!n) return `<span class="none" title="No results this day">.</span>`;
    const r = k / n;
    const bg = r >= 0.8 ? `rgba(29,107,76,${0.25 + r * 0.55})` : `rgba(195,52,27,${0.25 + (1 - r) * 0.6})`;
    return `<span style="background:${bg};color:${r >= 0.8 ? "#0d3a29" : "#fff"}" title="${k} of ${n} passed">${Math.round(100 * r)}</span>`;
  };
  const all = (pts) => { const n = pts.reduce((a, x) => a + x.n, 0), k = pts.reduce((a, x) => a + (x.k || 0), 0); return n ? Math.round((100 * k) / n) + "%" : "n/a"; };
  return `<div class="hscroll"><table class="tt"><thead><tr><th scope="col">Evaluator and version</th>${ts.days.map((d) => `<th scope="col">${dayLabel(d)}</th>`).join("")}<th scope="col">All</th></tr></thead><tbody>${slice.map(({ labels: { evaluator: e, version: v }, points }) => `<tr><td class="evn">${link ? `<a href="evaluators.html?name=${e}&project=${project()}">${esc(nm("evaluator", e))}</a>` : esc(nm("evaluator", e))} <span class="mono">v${esc(v)}</span><small>${esc(e)}</small></td>${points.map((x) => `<td class="cell">${shade(x)}</td>`).join("")}<td class="cell"><span class="all">${all(points)}</span></td></tr>`).join("")}</tbody></table></div>
  ${pager({ page: p.page, page_size: p.page_size, total, total_pages }, { prefix, options: [10, 25], hash })}`;
}


// Monitor fires per day: one block per fire, stacked per day, colored by monitor (legend names each, with its count).
const MON_COLOR = { hot_no_reply_48h: "#c3341b", trial_no_touch_72h: "#d98b2b" };
const monColor = (m) => MON_COLOR[m] || "#7d8a86";

export function monitorChart(ts, mons, { scope = "this project", W = narrow() ? vw() - 58 : 520 } = {}) {
  if (!ts.days.length || !ts.series.length) return `<p class="note">No monitor has fired on ${scope}.</p>`;
  const days = ts.days, H = 170, L = 8, b = 28, cw = (W - L) / days.length;
  const bw = Math.min(28, cw - 6);
  let s = "";
  days.forEach((d, i) => {
    let y = H - b, n = 0;
    for (const se of ts.series) {
      const m = se.labels.monitor, v = se.points[i].n;
      for (let k = 0; k < v; k++) {
        y -= 12; n++;
        s += `<rect x="${L + i * cw + cw / 2 - bw / 2}" y="${y}" width="${bw}" height="10" rx="1" fill="${monColor(m)}"><title>${esc(nm("monitor", m))}, ${dayLabel(d)}</title></rect>`;
      }
    }
    const lab = narrow() || days.length > 10 ? d.slice(8).replace(/^0/, "") : dayLabel(d);
    if (days.length <= 10 || i % 2 === 0) s +=`<text x="${L + i * cw + cw / 2}" y="${H - 10}" text-anchor="middle" class="ax">${lab}</text>`;
    if (n) s += `<text x="${L + i * cw + cw / 2}" y="${y - 5}" text-anchor="middle" font-size="12" font-weight="700" fill="#1f2a2e">${n}</text>`;
  });
  const tot = (m) => ts.series.filter((x) => x.labels.monitor === m).flatMap((x) => x.points).reduce((a, p) => a + p.n, 0);
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Monitor fires per day on ${scope}, one block per fire">${s}<line x1="${L}" x2="${W}" y1="${H - b + 1}" y2="${H - b + 1}" stroke="#1f2a2e"/></svg>
  <div class="legend">${mons.map((m) => `<a href="monitors.html?project=${project()}&monitor=${m.name}"><svg width="14" height="10" aria-hidden="true"><rect width="14" height="10" fill="${monColor(m.name)}"/></svg>${esc(nm("monitor", m.name))}: <b>${tot(m.name)}</b> <span class="mono">${esc(m.name)} v${esc(m.version)}</span></a>`).join("")}</div>`;
}


// The one-line answer to "which group is slow": median hours to a first email per group, slowest against fastest,
// computed from the same leads as the charts. Falls back to the stage holding the most waiting leads.
export function headline(gs, by, link) {
  const name = (k, l) => (by === "rating" ? (k === "none" ? "Unrated" : k) + " leads" : l);
  const ms = gs.map(([k, l, ts]) => ({ k, n: name(k, l), ts, ...firstEmail(ts) })).filter((g) => g.med != null);
  if (ms.length >= 2) {
    ms.sort((a, b) => b.med - a.med);
    const s = ms[0], f = ms[ms.length - 1];
    const go = link({ g: s.k, by });
    return `Slowest to a first email: <a href="${go}"><b>${esc(s.n)}</b> (median <b class="late">${dur(s.med)}</b>)</a>. Fastest: ${esc(f.n)} (${dur(f.med)}). <a href="${go}">${s.past} of ${s.ts.length} in that group are past 24 h</a>.`;
  }
  const at = ROWS.slice(0, 4).map((k) => [k, gs.flatMap((g) => g[2]).filter((t) => t.last === k)]).sort((a, b) => b[1].length - a[1].length)[0];
  return at && at[1].length ? `Most leads wait at <a href="${link({ at: at[0] })}"><b>${nm("stage", at[0])}</b>: ${at[1].length}, median ${dur(quant(at[1].map(waitH), 0.5))}</a>.` : "";
}

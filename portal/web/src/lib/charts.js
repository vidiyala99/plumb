// Direction B, "Timetable" (portal/design/b/b.js, approved 12:18): the per-group stage lanes the trace page draws,
// and the evaluator pass-rate grid. The project-home charts (waiting strips, monitor fires) left with /projects.
import { NOW, esc, dur, nm, pageParams, pager, project, dayLabel } from "./ui.js";

export const ROWS = ["entered", "email", "reply", "meeting", "deal"];

// API trace -> the shape the charts read: hours since entry per reached stage, age, monitors that fired.
export function lead(t) {
  const t0 = new Date(t.start);
  const stages = Object.fromEntries(t.stages.map((s) => [s.stage, (new Date(s.entered_at) - t0) / 36e5]));
  const cur = t.stages[t.stages.length - 1];
  return { id: t.id, p: t.project, name: t.name, co: t.company, rating: t.rating, outcome: t.outcome, stages, alerts: t.monitors,
    age_h: (NOW - t0) / 36e5, wait_h: cur.wait_s / 3600, last: t.current_stage };
}
// Nearest-rank quantile, the same rule as GET .../stats/stage-legs.
export const quant = (v, p) => { const s = [...v].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))] : null; };


const tick = (x, y1, y2, cls = "") => `<line class="${cls}" x1="${x}" x2="${x}" y1="${y1}" y2="${y2}"/>`;
const txt = (x, y, s, cls = "", anchor = "start") => `<text class="${cls}" x="${x}" y="${y}" text-anchor="${anchor}">${s}</text>`;
// Lanes: one lane per group sharing one time axis (hours since entry). Point at a leg to see each of its leads.
export function lanes(gs, { W = 1360, me = null, link = null } = {}) {
  const nar = W < 700;
  const L = nar ? 104 : 210, Rt = nar ? 8 : 24, gap = nar ? 17 : 20, top = 36, laneH = top + gap * 4 + 16, AX = 34;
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
  for (let d = 0; d <= days; d++) if (!nar || days <= 4 || d % 2 === 0) g += tick(xs(d * 24), 6, H - AX + 4, "grid") + txt(xs(d * 24), H - 12, d === 0 ? "entry" : "day " + d, "ax", d === 0 ? "start" : d === days && !tail ? "end" : "middle");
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
    if (me && ts.some((t) => t.id === me.id)) {
      const st = ROWS.filter((k) => me.stages[k] != null), ls = st[st.length - 1];
      const d = "M" + st.map((k) => `${xs(me.stages[k]).toFixed(1)} ${ys(k)}`).join(" L") + (ls !== "deal" ? ` L${xs(me.age_h).toFixed(1)} ${ys(ls)}` : "");
      g += `<path class="me" d="${d}"><title>${esc(me.name)}: at ${nm("stage", ls)} ${dur(me.wait_h)}</title></path>`;
    }
  });
  return `<svg class="lanes" viewBox="0 0 ${W} ${H}" role="img" aria-label="Stage timetable for ${gs.length} groups: middle half of leads per leg, median in bold">${g}</svg>`;
}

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
  return `<div class="hscroll"><table class="tt"><thead><tr><th scope="col">Evaluator and version</th>${ts.days.map((d) => `<th scope="col">${dayLabel(d)}</th>`).join("")}<th scope="col">All</th></tr></thead><tbody>${slice.map(({ labels: { evaluator: e, version: v }, points }) => `<tr><td class="evn">${link ? `<a href="/evaluators?name=${e}&project=${project()}">${esc(nm("evaluator", e))}</a>` : esc(nm("evaluator", e))} <span class="mono">v${esc(v)}</span><small>${esc(e)}</small></td>${points.map((x) => `<td class="cell">${shade(x)}</td>`).join("")}<td class="cell"><span class="all">${all(points)}</span></td></tr>`).join("")}</tbody></table></div>
  ${pager({ page: p.page, page_size: p.page_size, total, total_pages }, { prefix, options: [10, 25], hash })}`;
}

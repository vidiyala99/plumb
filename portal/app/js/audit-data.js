// Audit: the funnel's gaps, ranked by meetings lost. Every number is computed here from the live API (traces,
// evaluators, monitors, experiments); nothing is typed in. Used by audit.html.
import { api, getAll } from "./api.js";
import { NOW, nm, esc, withParams, project } from "./ui.js";

const H = 36e5;
export const STAGES = ["entered", "email", "reply", "meeting", "deal"];
const reached = (t, s) => t.stages.some((x) => x.stage === s);
const met = (t) => reached(t, "meeting") || reached(t, "deal");
const firstEmailH = (t) => { const e = t.stages.find((x) => x.stage === "email"); return e ? (new Date(e.entered_at) - new Date(t.start)) / H : null; };
const ageH = (t) => (NOW - new Date(t.start)) / H;
export const rate = (ts) => { const k = ts.filter(met).length; return { k, n: ts.length, r: ts.length ? k / ts.length : 0 }; };
const pc = (x) => Math.round(x.r * 100) + "%";
const of = (x) => `${pc(x)} (${x.k} of ${x.n})`;
// The sample under a rate, printed next to every estimate so a 14% from 5 of 35 never reads like a census.
const SMALL = 30;
const smp = (...xs) => ({ text: xs.map(([x, who]) => `${x.k} of ${x.n} ${who} met`).join(", "), small: Math.min(...xs.map(([x]) => x.n)) < SMALL });
const SEGS = ["Hot", "Warm", "Cold"];
export const segs = (ts) => [...SEGS, null].map((s) => [s || "No rating", ts.filter((t) => (t.rating || null) === s).length]).filter((x) => x[1]);

// One gap: where it sits (leg from -> to, segment counts), how big (leads, meetings lost with its basis), why
// (evidence links into traces / evaluators / monitors), how to tighten (change + replay link when one exists).
export async function audit(proj = project()) {
  const [ts, evs, exps, mons, pj] = await Promise.all([
    getAll("/traces", { project: proj }), api.evaluators({ page_size: 100 }), api.experiments({ page_size: 100 }), api.monitors(), api.project(proj),
  ]);
  const P = `project=${encodeURIComponent(proj)}`;
  // A replay tests a gap only on this project's own leads. Experiments carry no project field, so a replay counts as
  // this project's when its rows are this project's traces (row.trace_id); a `project` field wins once the API has it.
  const ids = new Set(ts.map((t) => t.id));
  const mine = await Promise.all(exps.items.map(async (x) => x.project != null ? x.project === proj
    : (await api.experimentRows(x.id, { page_size: 1 })).items.some((r) => ids.has(r.trace_id))));
  const own = exps.items.filter((_, i) => mine[i]);
  // Pass rates for this project (GET /projects/{name} feedback), not the workspace-wide rate on /evaluators.
  const ev = Object.fromEntries(evs.items.map((e) => { const f = pj.feedback?.[e.name]; return [e.name, f && f.runs ? { ...e, pass_rate: f.passed / f.runs, runs: f.runs, passed: f.passed } : f ? null : e]; }).filter((x) => x[1]));
  const all = rate(ts);
  const gaps = [];

  // 1. First email later than 24\u00a0h after the scan.
  const slow = ts.filter((t) => { const h = firstEmailH(t); return h == null ? ageH(t) > 24 : h > 24; });
  const fast = ts.filter((t) => { const h = firstEmailH(t); return h != null && h <= 24; });
  const rf = rate(fast), rs = rate(slow);
  const xp = own.find((x) => x.change?.within_h != null);
  if (slow.length) gaps.push({
    id: "slow-first-email", title: "First email after 24\u00a0h", from: "entered", to: "email", leads: slow, seg: segs(slow),
    lost: Math.max(0, slow.length * rf.r - rs.k),
    sample: smp([rf, "fast leads"], [rs, "slow leads"]),
    basis: `${slow.length} slow leads x ${pc(rf)} met when emailed within 24\u00a0h, minus the ${rs.k} who met anyway. Fast ${of(rf)}, slow ${of(rs)}. Overstates: Hot leads are emailed faster and meet more.`,
    why: [
      ev.followup_24h && { label: "First email within 24\u00a0h", v: ev.followup_24h.pass_rate, of: ev.followup_24h, kind: "pass", href: `evaluators.html?name=followup_24h&${P}` },
      { label: "still at Entered past 24\u00a0h", v: ts.filter((t) => t.current_stage === "entered" && ageH(t) > 24).length, kind: "n", href: `traces.html?${P}&at=entered&late=1` },
    ].filter(Boolean),
    fix: xp ? xp.change.name[0].toUpperCase() + xp.change.name.slice(1) : "Send the first email within 24\u00a0h of the scan",
    test: xp && { href: `experiments.html?id=${xp.id}&${P}`, label: "Test it", win: xp.summary.wins, loss: xp.summary.losses, on: xp.dataset },
    testNote: "No replay on this project yet",
  });

  // 2. Emailed, no reply yet: still at First email.
  const emailed = ts.filter((t) => reached(t, "email")), re = rate(emailed);
  const wait = ts.filter((t) => t.current_stage === "email");
  if (wait.length) gaps.push({
    id: "no-reply", title: "No reply after first email", from: "email", to: "reply", leads: wait, seg: segs(wait),
    lost: wait.length * re.r,
    sample: smp([re, "emailed leads"]),
    basis: `${wait.length} waiting x ${of(re)} of emailed leads that met. No replay exists for a second touch, so this is the share at stake, not a tested gain.`,
    why: [
      { label: "waiting at First email", v: wait.length, kind: "n", href: `traces.html?${P}&at=email` },
      ev.reply_answered && { label: "Reply got its question answered", v: ev.reply_answered.pass_rate, of: ev.reply_answered, kind: "pass", href: `evaluators.html?name=reply_answered&${P}` },
    ].filter(Boolean),
    fix: "Second touch 48\u00a0h after the first email when there is no reply",
    test: null, testNote: "No replay for follow-up rules yet",
  });

  // 3. Each monitor that fired in this project.
  for (const m of mons.items) {
    const hit = ts.filter((t) => t.monitors.includes(m.name));
    if (!hit.length) continue;
    const seg = /hot/i.test(m.name) ? ts.filter((t) => t.rating === "Hot") : ts, rr = rate(seg);
    gaps.push({
      id: "mon-" + m.name, title: nm("monitor", m.name), from: /trial/.test(m.name) ? "entered" : "email", to: /trial/.test(m.name) ? "email" : "reply",
      leads: hit, seg: segs(hit), lost: hit.length * rr.r, sample: smp([rr, seg === ts ? "leads" : "Hot leads"]),
      basis: `${hit.length} leads x ${of(rr)} ${seg === ts ? "of all leads" : "of Hot leads"} that met.`,
      why: [{ label: "monitor fires", v: hit.length, kind: "n", href: `monitors.html?${P}&monitor=${m.name}` }],
      fix: /hot/i.test(m.name) ? "AE calls a Hot lead with no reply at 48\u00a0h" : "Email every trial within 72\u00a0h",
      test: null, testNote: "No replay for this rule yet",
    });
  }

  // 4. LLM steps failing their judge: meeting rate of leads with a failed draft vs a passing one.
  for (const [name, title, step, fix] of [
    ["persona_match", "AI SDR draft pitched at the wrong role", "AI SDR", "Give the SDR prompt the lead's title and seniority"],
    ["grounded_in_inputs", "Research summary states unsupported facts", "Research agent", "Make the research prompt cite its inputs line by line"],
  ]) {
    const bad = ts.filter((t) => t.failing_evaluators.includes(name));
    if (!bad.length || !ev[name]) continue;
    const rb = rate(bad), rg = rate(ts.filter((t) => !t.failing_evaluators.includes(name)));
    gaps.push({
      id: "ev-" + name, title, from: "entered", to: "email", leads: bad, seg: segs(bad), step,
      lost: Math.max(0, bad.length * (rg.r - rb.r)), sample: smp([rb, "failing"], [rg, "passing"]),
      basis: `${bad.length} failing x (${pc(rg)} passing met minus ${pc(rb)} failing met). Passing ${of(rg)}, failing ${of(rb)}.${rg.r <= rb.r ? " No measured loss." : ""}`,
      why: [{ label: nm("evaluator", name), v: ev[name].pass_rate, of: ev[name], kind: "pass", href: `evaluators.html?name=${name}&passed=false&${P}` }],
      fix, test: { href: `playground.html?${P}`, label: "Try in Playground" }, testNote: "Playground re-runs one prompt; no replay over past leads yet",
    });
  }

  // 5. Channels, once traces carry `channel` (HubSpot original source): a source whose leads meet less than the rest.
  const hasChannel = ts.some((t) => t.channel !== undefined);
  const chan = (t) => t.channel?.source || "unknown";
  const channels = hasChannel ? [...new Set(ts.map(chan))].map((c) => { const mineC = ts.filter((t) => chan(t) === c); return { c, leads: mineC, ...rate(mineC) }; }).sort((a, b) => b.n - a.n) : [];
  for (const ch of channels) {
    const rest = rate(ts.filter((t) => chan(t) !== ch.c));
    if (ch.c === "unknown" || ch.n < 5 || ch.r >= rest.r) continue;
    gaps.push({
      id: "ch-" + ch.c, title: `${nm("channel", ch.c)} leads meet less`, from: "source", to: "entered", leads: ch.leads, seg: segs(ch.leads),
      lost: ch.n * (rest.r - ch.r), sample: smp([ch, nm("channel", ch.c)], [rest, "other"]),
      basis: `${ch.n} ${nm("channel", ch.c)} leads x (${pc(rest)} of other leads met minus ${pc(ch)} of these). ${nm("channel", ch.c)} ${of(ch)}, other ${of(rest)}. Source mix, not cause: the channel may bring a different buyer.`,
      why: [{ label: `leads from ${nm("channel", ch.c)}`, v: ch.n, kind: "n", href: `traces.html?${P}&channel=${encodeURIComponent(ch.c)}` }],
      fix: `Find what ${nm("channel", ch.c)} leads miss before the first email`, test: null, testNote: "No replay by channel yet",
    });
  }

  gaps.sort((a, b) => b.lost - a.lost || b.leads.length - a.leads.length);
  gaps.forEach((g, i) => { g.rank = i + 1; g.n = g.leads.length; });
  return { proj, ts, all, gaps, channels, hasChannel, reached: STAGES.map((s) => [s, ts.filter((t) => reached(t, s)).length]),
    missing: hasChannel ? MISSING.slice(1) : MISSING };
}

// The 10-second read. With no meeting in the project, "meetings lost" is 0 everywhere, so say so and rank by leads.
export const lede = (A) => { const t = A.gaps[0]; if (!t) return `<p class="lede big">No gap found in this project.</p>`;
  return A.all.k ? `<p class="lede big">Biggest leak: <b>${esc(t.title)}</b> at ${leg(t)}. About <b class="late">${fmt(t.lost)} meetings lost</b> across <b>${t.n} leads</b>. Change: ${esc(t.fix)}.</p>`
    : `<p class="lede big">No lead here has reached a meeting yet, so gaps rank by leads affected. Biggest: <b>${esc(t.title)}</b> at ${leg(t)}, <b>${t.n} leads</b>. Change: ${esc(t.fix)}.</p>`; };

// What the API cannot answer yet. Shown as marked placeholder rows, never with numbers.
export const MISSING = [
  { title: "Leak by marketing channel", where: "Before Entered", needs: "channel or UTM field per trace" },
  { title: "Cost per meeting by channel", where: "Before Entered", needs: "spend data per channel" },
];

// Small shared marks. Bars use one ink for leads and the one red for meetings lost.
export const fmt = (x) => (x >= 10 ? Math.round(x) : Math.round(x * 10) / 10).toString();
export const evid = (w) => `<a class="ev" href="${w.href}">${w.kind === "pass"
  ? `<span class="meter" role="img" aria-label="${Math.round(w.v * 100)}% pass"><i style="width:${Math.round(w.v * 100)}%"></i></span><b>${Math.round(w.v * 100)}%</b>${w.of?.runs ? ` <span class="tn">(${w.of.passed} of ${w.of.runs})</span>` : ""} ${esc(w.label)}`
  : `<b>${w.v}</b> ${esc(w.label)}`}</a>`;
export const segbar = (seg, total) => `<span class="segbar" role="img" aria-label="${seg.map(([s, n]) => `${s} ${n}`).join(", ")}">${seg.map(([s, n]) => `<i class="s-${s.split(" ")[0].toLowerCase()}" style="flex:${n}" title="${s} ${n}">${n / total > 0.12 ? `${s} ${n}` : ""}</i>`).join("")}</span>`;
export const leg = (g) => `${nm("stage", g.from)} to ${nm("stage", g.to)}`;
export const testBtn = (g) => g.test
  ? `<a class="btn${g.test.win != null ? " primary" : ""}" href="${g.test.href}">${g.test.label}</a>${g.test.win != null ? `<span class="tn"><b class="up">${g.test.win} better</b> <b class="down">${g.test.loss} worse</b> on ${esc(g.test.on)}</span>` : ""}`
  : `<span class="tn">${esc(g.testNote)}</span>`;
export const sampleLine = (g) => `<span class="smp${g.sample.small ? " small" : ""}">from ${esc(g.sample.text)}${g.sample.small ? ", small sample" : ""}</span>`;
export const projSeg = (projects, proj) => `<nav class="seg" aria-label="Projects">${projects.items.map((x) => `<a href="${withParams({ project: x.name })}"${x.name === proj ? ' aria-current="page"' : ""}>${esc(nm("project", x.name))}</a>`).join("")}</nav>`;

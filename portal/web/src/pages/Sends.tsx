// The breakdown behind a channel's tool counts (Sent, Delivered, Opened, Clicked, Spend...): GET /channels/{c}/sends.
// The tools report these as daily counts per campaign, not per email, so campaign by day is the finest split there is.
// Owner 2026-12-08 08:40 ("looks stale", briefs/funnel-redesign.md): the headline is the one growth finding, then the
// outcome line, the page opens on the step with the biggest lever, tabs split Funnel / List health. Layout B, the
// two-column workbench (owner pick 09:02): lever and chart left, breakdowns stacked right.
import { useEffect, type ReactNode } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { get } from "../lib/api.js";
import { fmtUsd as usd, fmtNum } from "../lib/money";
import { withParams, nm, dur, NOW } from "../lib/ui.js";
import { stepBreakdown, lever, extremes, series, finding, biggest, cadence, reached, type Lead, type Pt, type Split } from "../lib/step.ts";
import { Problem, Skel, useLoad } from "../shell";
import { Stagger, StaggerItem } from "../motion";
import { toolName } from "./Incidents";
import { LeadHealth } from "../components/LeadHealth";
import "../accounts.css";
import "../growth.css";

type Metric = { key: string; label: string; health?: boolean };
type Counts = Record<string, number>;
type Day = Counts & { day: string };
type Campaign = Counts & { tool: string | null; campaign: string | null; days: Day[] };
type Sends = { channel: string; label: string; metrics: Metric[]; totals: Counts; rows: number; campaigns: Campaign[] };
type Stage = { key: string; label: string; kind: string; value: number; conv?: number };
type Ch = { channel: string; stages: Stage[]; outcome: { pipeline_usd: number; meetings: number } };
const STEP = new Set(["agg", "leads", "reached"]); // funnel steps; pipeline and won are money, shown on the card
const isLead = (x?: Stage) => !!x && (x.kind === "leads" || x.kind === "reached");
const fs = (x: Stage) => (x.kind === "leads" ? "lead" : x.key); // its GET /traces funnel_stage
// A tool count's rate: what it is out of. Paid clicks are out of impressions; list-health counts out of sent.
const DEN: Record<string, string> = { delivered: "sent", opened: "delivered", clicked: "delivered", replied: "delivered", positive: "replied",
  signups: "visitors", activated: "signups", bounced: "sent", unsub: "sent", spam: "sent" };
const RATE: Record<string, string> = { delivered: "Delivery rate", opened: "Open rate", clicked: "Click rate", replied: "Reply rate",
  positive: "Positive share of replies", signups: "Signup rate", activated: "Activation rate", bounced: "Bounce rate", unsub: "Unsubscribe rate", spam: "Spam complaint rate" };
// General practice for each lever, said as where to start, not a diagnosis.
const START: Record<string, string> = {
  delivered: "a delivery rate under 98% means bad addresses or a sending problem: remove bounced addresses and check your domain's sender authentication.",
  opened: "opens follow the subject line and sender name. Compare the subject of your best day with your worst and test the winner on the next send.",
  clicked: "clicks follow the offer and the link. Keep one clear link near the top and match it to what the subject promised.",
  replied: "replies follow the first two lines and how well the list fits. Lead health below shows which checks fail on the leads that did not reply.",
  positive: "positive replies follow fit: compare who said yes with who said no in the leads list.",
  signups: "signups follow the page the visitors land on. Compare your best day's traffic source with your worst.",
  activated: "activation follows the first session: look at where new signups stop in the leads list.",
  bounced: "remove the bounced addresses in your email tool before the next send.", unsub: "unsubscribes rise when sends get more frequent or less relevant.",
  spam: "complaints over 0.1% put all your email at risk: send only to people who asked for it.",
};
const pc = (r: number) => (r === 0 ? "0" : r < 0.001 ? (r * 100).toFixed(2) : r < 0.1 ? (r * 100).toFixed(1) : Math.round(r * 100)) + "%";
// a project the names list does not know is a campaign slug (ai-code-review-q4): say it in words
const group = (k: string, key: string) => key === "unknown" ? "Not recorded" : k === "project" ? (nm("project", key) !== key ? nm("project", key) : words(key).replace(/\bq(\d)\b/g, "Q$1")) : k === "source_tool" ? (toolName(key) || key) : key;
const PLURAL: Record<string, string> = { meeting: "meetings", lead: "leads", leads: "leads" };
const word = (label: string, n: number) => { const l = label.toLowerCase(); return n === 1 ? l : PLURAL[l] ?? l; };
// lever() rounds meetings to 0.1, so 0 means a lift too small to count as a meeting; say so rather than "0 meetings"
const few = (n: number) => `${n < 0.1 ? "under 0.1" : `about ${n}`} ${word("meeting", n || 2)}`;
const SPLIT_NAME = { project: "By event or campaign", team: "By team", source_tool: "By source tool" } as const;

const SHOW = 14; // days listed before "Show all"
const val = (k: string, n: number) => (k === "spend_usd" ? usd(n) : fmtNum(n));
const name = (m?: Metric) => (m ? m.label.replace(/ \$$/, "") : "");
const words = (s: string | null) => (s ? s.replace(/[-_]+/g, " ").replace(/\bai\b/gi, "AI").replace(/^./, (x) => x.toUpperCase()) : "No campaign name");
const short = (d: string) => new Date(d + "T00:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

// Every campaign's days summed per day, oldest first, for the chart.
function perDay(cs: Campaign[], k: string) {
  const m = new Map<string, number>();
  for (const c of cs) for (const d of c.days) m.set(d.day, (m.get(d.day) ?? 0) + (d[k] ?? 0));
  return [...m.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
}

// The page's main action names the leads to start on: the ones going nowhere (no reply after 48 h, or never contacted),
// counted with the same GET /traces filter Lead health uses, so the button and the panel agree. Visual-judge 09:24.
const STUCK = "stalled_first_email,no_first_email";
function StartCta({ channel, drill, all }: { channel: string; drill: string; all?: number }) {
  const d = useLoad(() => get("/traces", { channel, outcome: STUCK, page_size: 1 }).then((r: { total: number }) => r.total), [channel]);
  const n = d.data ?? 0;
  return n ? <Link className="btn primary" to={`${drill}&outcome=${STUCK}`}>Open the {fmtNum(n)} leads going nowhere</Link>
    : <Link className="btn primary" to={drill}>{all ? `Open the ${fmtNum(all)} leads` : "Open the leads"}</Link>;
}

// A step over time against its usual level: every bar carries its value and date (labels thin out past 8 bars), the
// dashed line is the usual level, bars well under it are flagged. Owner 08:33: equal grey bars from zero said nothing.
type Mark = { bad?: string; best?: string };
function Chart({ title, pts, fmt, usual, note, mark }: { title: string; pts: Pt[]; fmt: (n: number) => string; usual?: number | null; note?: ReactNode; mark?: Mark }) {
  if (pts.length < 2) return null;
  const max = Math.max(...pts.map((p) => p.v), usual ?? 0) * 1.18 || 1, every = Math.ceil(pts.length / 8); // the chart sits in half the page: 8 labels fit, 16 collided (judge 09:24, outbound)
  const low = (v: number) => usual != null && v < usual * 0.85;
  const odd = (i: number) => (pts.length > 8 && i % (2 * every) ? " odd" : ""); // labels a phone drops to stay legible
  return (
    <figure className="sd-chart" aria-label={`${title}, ${short(pts[0].d)} to ${short(pts[pts.length - 1].d)}${usual != null ? `, usual ${fmt(usual)}` : ""}: ${pts.map((p) => `${short(p.d)} ${fmt(p.v)}`).join(", ")}`}>
      <figcaption><b>{title}</b>{note ? <span className="note"> {note}</span> : null}</figcaption>
      <div className="sd-plot" aria-hidden="true">
        {usual != null && <div className="sd-usual" style={{ bottom: `${(usual / max) * 100}%` }}><span>usual {fmt(usual)}</span></div>}
        {pts.map((p, i) => <div key={p.d} className={"sd-bar" + (low(p.v) || p.d === mark?.bad ? " low" : "") + (p.d === mark?.best ? " best" : "")}>
          {i % every === 0 && <span className={"v" + odd(i)}>{fmt(p.v)}</span>}
          <i style={{ height: `${Math.max(1.5, (p.v / max) * 100)}%` }} />
        </div>)}
      </div>
      <div className="sd-dates" aria-hidden="true">{pts.map((p, i) => <span key={p.d} className={odd(i)}>{i % every === 0 ? short(p.d) : ""}</span>)}</div>
    </figure>
  );
}

// The growth lever on top of every step: where it stands, what your own best shows is possible, and what that is worth.
function Lever({ now, worth, start }: { now: ReactNode; worth?: ReactNode; start?: ReactNode }) {
  return (
    <section className="sheet sd-lever" aria-labelledby="sd-lever-h">
      <h2 id="sd-lever-h">Growth lever</h2>
      <p className="sd-now">{now}</p>
      {worth && <p className="sd-worth">{worth}</p>}
      {start && <p className="sd-start"><b>Where to start:</b> {start}</p>}
      {worth && <p className="note">An estimate: it assumes the later steps keep converting as they do now.</p>}
    </section>
  );
}

// List health from the counts the email tool already sends (bounced, unsub, spam), each as a share of sent, against
// the line senders are held to: Google's sender guidelines ask for spam complaints under 0.1% (never 0.3%); a bounce
// rate over 2% is the common sign a list needs cleaning. Unsubscribes have no hard line, so they are only shown.
const LINE: Record<string, [number, string]> = { bounced: [0.02, "over the 2% that says a list needs cleaning"], spam: [0.001, "over Google's 0.1% guideline"] };
function ListHealth({ s }: { s: Sends }) {
  const sent = s.totals.sent, hs = s.metrics.filter((m) => m.health);
  if (!sent || !hs.length) return null;
  const rows = hs.map((m) => ({ m, n: s.totals[m.key] ?? 0, r: (s.totals[m.key] ?? 0) / sent })), bad = rows.filter((x) => LINE[x.m.key] && x.r > LINE[x.m.key][0]);
  const pct = (r: number) => (r < 0.001 ? (r * 100).toFixed(2) : (r * 100).toFixed(1)) + "%";
  return (
    <section className={"sheet sd-health" + (bad.length ? " bad" : "")} aria-labelledby="sd-h-health">
      <h2 id="sd-h-health">List health</h2>
      <p className="sd-hl">{bad.length ? <><b className="late">{bad.map((x) => `${name(x.m)} ${pct(x.r)}`).join(", ")}</b>: {bad.map((x) => LINE[x.m.key][1]).join("; ")}. Remove these addresses in your email tool before the next send.</>
        : "Bounces and spam complaints are inside the usual lines."}</p>
      <dl className="sd-strip">{rows.map((x) => <div key={x.m.key} className={bad.includes(x) ? "on late" : ""}><dt>{name(x.m)}</dt><dd>{fmtNum(x.n)} <span className="note">{pct(x.r)} of sent</span></dd></div>)}</dl>
    </section>
  );
}

// shortcut: reads up to 500 leads (5 pages of the API's 100); a channel with more shows a sample, said on the page.
async function leadsAt(channel: string, funnel_stage: string) {
  const out: Lead[] = []; let total = 0;
  for (let page = 1; page <= 5; page++) {
    const r = await get("/traces", { channel, funnel_stage, page_size: 100, page });
    out.push(...r.items); total = r.total;
    if (out.length >= total) break;
  }
  return { items: out, total };
}

type Breakdown = ReturnType<typeof stepBreakdown>;
type Lv = ReturnType<typeof lever>;
type Pick = { k: keyof typeof SPLIT_NAME; rs: Split[]; ex: NonNullable<ReturnType<typeof extremes<Split>>> };
// The split whose best and worst groups are furthest apart: where a lead step's lever and finding come from.
const pickOf = (b: Breakdown): Pick | undefined => b.splits.map(([k, rs]) => ({ k, rs, ex: extremes(rs)! })).filter((x) => x.ex)
  .sort((x, y) => (y.ex.best.rate - y.ex.worst.rate) - (x.ex.best.rate - x.ex.worst.rate))[0];
const GROUPS = { project: "events or campaigns", team: "teams", source_tool: "source tools" } as const;

function LeadLever({ ch, st, next, b, here, pick, L }: { ch: Ch; st: Stage; next?: Stage; b: Breakdown; here: string; pick?: Pick; L: Lv | null }) {
  const mt = ch.outcome.meetings ?? 0, per = mt ? ch.outcome.pipeline_usd / mt : 0, lab = st.label.toLowerCase();
  if (!next) return <Lever now={<>{fmtNum(st.value)} {word(st.label, st.value)}, behind <b>{usd(ch.outcome.pipeline_usd)}</b> pipeline: <b>{usd(per)}</b> per meeting.</>}
    start="every extra lead that reaches this step is worth that much. Raise the earlier steps; their pages show where." />;
  const all = b.wentOn / (st.value || 1), wait = b.waiting ? <> <b className="late">{fmtNum(b.waiting)}</b> are still waiting here: following them up is the quickest gain.</> : null;
  if (!pick || !L) return <Lever now={<>{pc(all)} of leads at {lab} went on to {next.label.toLowerCase()}.{wait}</>} />;
  const { best, worst } = pick.ex;
  return <Lever now={<>{pc(all)} of leads at {lab} went on to {next.label.toLowerCase()}. <b>{group(pick.k, best.key)}</b> converts <b>{pc(best.rate)}</b>, <b>{group(pick.k, worst.key)}</b> {pc(worst.rate)}.{wait}</>}
    worth={L.units ? <>If every lead converted like {group(pick.k, best.key)}: {next.key === "meeting" ? <>about <b>{fmtNum(L.units)}</b> more {word("meeting", L.units)}</> : <>about <b>{fmtNum(L.units)}</b> more reach {next.label.toLowerCase()}, about <b>{L.meetings}</b> more meetings,</>} and <b>{usd(L.usd)}</b> pipeline.</> : undefined}
    start={<>compare the <Link to={`${here}&${pick.k}=${encodeURIComponent(worst.key)}`}>{fmtNum(worst.n)} leads from {group(pick.k, worst.key)}</Link> with <Link to={`${here}&${pick.k}=${encodeURIComponent(best.key)}`}>{group(pick.k, best.key)}'s</Link>: a different message, a worse fit, or slower follow-up?</>} />;
}


function AggLever({ s, ch, k, pts, rate, best, L }: { s: Sends; ch: Ch | null; k: string; pts: Pt[]; rate: number | null; best: Pt | null; L: Lv | null }) {
  const m = s.metrics.find((x) => x.key === k), nmk = name(m).toLowerCase(), total = s.totals[k] ?? 0, mt = ch?.outcome.meetings ?? 0;
  const per = mt ? (ch!.outcome.pipeline_usd / mt) : 0, den = denOf(s, k), health = !!m?.health;
  if (rate == null || !den) {
    let unit = 1000; while (total && mt && (mt / total) * unit < 1) unit *= 10; // a block big enough to hold a whole meeting
    const mtPer = total ? (mt / total) * unit : 0;
    return <Lever now={<>{val(k, total)} {nmk} over {fmtNum(pts.length)} days, about {val(k, total / (pts.length || 1))} a day.</>}
      worth={mt && total ? <>At today's rates every {k === "spend_usd" ? `${usd(unit)} spent` : `${fmtNum(unit)} ${nmk}`} becomes about <b>{Math.round(mtPer * 10) / 10}</b> meetings and <b>{usd(mtPer * per)}</b> pipeline.</> : undefined}
      start={START[k]} />;
  }
  const label = RATE[k] ?? `${name(m)} rate`, dn = name(s.metrics.find((x) => x.key === den)).toLowerCase();
  if (health) return <Lever now={<>{label} is <b>{pc(rate)}</b> ({fmtNum(total)} of {fmtNum(s.totals[den])} {dn}).{best ? <> Your best day was {pc(best.v)} on {short(best.d)}.</> : null}</>} start={START[k]} />;
  return <Lever now={<>{label} is <b>{pc(rate)}</b> ({fmtNum(total)} of {fmtNum(s.totals[den])} {dn}).{best ? <> Your best day reached <b>{pc(best.v)}</b> on {short(best.d)}.</> : null}</>}
    worth={L?.units ? <>Matching your best day {s.totals.sent == null ? "every day" : "on every send"}: about <b>{fmtNum(L.units)}</b> more {nmk}, which is {few(L.meetings)} and <b>{usd(L.usd)}</b> pipeline.</> : undefined}
    start={den === "impressions" ? "click rate follows the ad and who sees it. Compare the ads and keywords running on your best day with your worst, and move budget to the winners." : START[k]} />;
}
const denOf = (s: Sends, k: string) => { const d = k === "clicked" && s.totals.impressions ? "impressions" : DEN[k]; return d && s.totals[d] ? d : null; };


// One step of the funnel, worked out once.
type Panel = { id: string; body: ReactNode };
type Model = {
  key: string; label: string; v: string; health: boolean;
  head: string | null; // the one growth finding
  usd: number; // what the lever is worth; the biggest opens first
  lift: ReactNode | null; // what the lever adds, for the outcome line (same lever() result as the card)
  strip?: ReactNode; lever: ReactNode; chart: ReactNode; panels: Panel[];
};

function CampaignPanel({ s, c, focus }: { s: Sends; c: Campaign; focus: string }) {
  return (
    <section className="sheet sd-camp" aria-label={words(c.campaign)}>
      <h2>{words(c.campaign)} <span className="note">from {(c.tool && toolName(c.tool)) || "an unknown tool"}</span></h2>
      <dl className="sd-strip">{s.metrics.map((m) => <div key={m.key} className={m.key === focus ? "on" : ""}><dt>{name(m)}</dt><dd>{val(m.key, c[m.key])}</dd></div>)}
        <div><dt>Days</dt><dd>{fmtNum(c.days.length)}</dd></div></dl>
      <div className="sd-scroll" tabIndex={0} aria-label="Days, scrolls sideways"><DayRows days={c.days} metrics={s.metrics} focus={focus} /></div>
    </section>
  );
}

function aggModel(s: Sends, ch: Ch | null, k: string, channel: string, v: string): Model {
  const m = s.metrics.find((x) => x.key === k), health = !!m?.health, den = denOf(s, k), days = perDay(s.campaigns, k);
  const dd = new Map(den ? perDay(s.campaigns, den) : []);
  const pts = days.map(([d, n]) => ({ d, v: den ? n / (dd.get(d) || NaN) : n })).filter((x) => Number.isFinite(x.v));
  const rate = den ? (s.totals[k] ?? 0) / s.totals[den] : null;
  const pickPt = (worse: boolean) => (pts.length > 1 ? pts.reduce((a, x) => ((health !== worse ? x.v < a.v : x.v > a.v) ? x : a)) : null);
  const best = pickPt(false), worst = pickPt(true);
  const usual = rate ?? (pts.length ? pts.reduce((a, x) => a + x.v, 0) / pts.length : null);
  const fmt = den ? pc : (n: number) => val(k, n), total = s.totals[k] ?? 0, mt = ch?.outcome.meetings ?? 0, per = mt ? ch!.outcome.pipeline_usd / mt : 0;
  const L = rate != null && den && !health && best ? lever(rate, best.v, s.totals[den], total ? mt / total : 0, per) : null;
  const title = den ? RATE[k] ?? `${name(m)} rate` : name(m), f = usual != null ? finding(pts, usual, !health) : null;
  const head = f && `${title} ${f.latest ? (health ? "rose to" : "fell to") : !den && /s$/.test(title) ? "were" : "was"} ${fmt(f.v)} on ${short(f.d)}, ${health ? "highest" : "lowest"} of ${f.of} ${s.totals.sent != null ? "sends" : "days"}`;
  const panels: Panel[] = [
    ...s.campaigns.map((c) => ({ id: `c:${c.tool}:${c.campaign}`, body: <CampaignPanel s={s} c={c} focus={k} /> })),
    ...(s.totals.sent && s.metrics.some((x) => x.health) ? [{ id: "list", body: <ListHealth s={s} /> }] : []),
    { id: "lead", body: <LeadHealth channel={channel} /> },
  ];
  return {
    key: k, label: name(m), v, health, head, usd: L?.usd ?? 0, panels,
    lift: L?.usd ? <>matching your best day {s.totals.sent == null ? "every day" : "on every send"} adds {few(L.meetings)}, {usd(L.usd)}</> : null,
    lever: <AggLever s={s} ch={ch} k={k} pts={pts} rate={rate} best={best} L={L} />,
    chart: <Chart title={`${title} per day`} pts={pts} fmt={fmt} usual={usual} mark={{ bad: f?.d, best: best?.d }}
      note={worst && best ? <>best {fmt(best.v)} on {short(best.d)}, lowest {fmt(worst.v)} on {short(worst.d)}</> : null} />,
  };
}

function leadModel(ch: Ch, st: Stage, all: { items: Lead[]; total: number }, channel: string): Model {
  const steps = ch.stages.filter((x) => STEP.has(x.kind)), i = steps.indexOf(st);
  const prev = steps.slice(0, i).reverse().find(isLead), next = steps.slice(i + 1).find(isLead), before = steps[i - 1];
  const b = stepBreakdown(all.items.filter((t) => reached(t, fs(st))), fs(st), prev ? fs(prev) : null, next ? fs(next) : null);
  const c = encodeURIComponent(channel), here = `/traces?view=leads&channel=${c}&funnel_stage=${fs(st)}`;
  const mt = ch.outcome.meetings ?? 0, per = mt ? ch.outcome.pipeline_usd / mt : 0, went = b.wentOn / (st.value || 1);
  const pick = next ? pickOf(b) : undefined;
  const L = pick && next ? lever(went, pick.ex.best.rate, st.value, next.key === "meeting" ? 1 : mt / (next.value || 1), per) : null;
  const ser = series(b.perDay), wk = !!ser[0]?.week, unit = wk ? "week" : "day", many = word(st.label, 2).replace(/^./, (x) => x.toUpperCase());
  let head: string | null = null;
  if (pick && next) {
    const f = finding(pick.rs.filter((r) => r.n >= 5).map((r) => ({ d: r.key, v: r.on / r.n })), went);
    if (f) head = `Leads from ${group(pick.k, f.d)} went on to ${next.label.toLowerCase()} at ${pc(f.v)}${f.of > 2 ? `, lowest of ${f.of} ${GROUPS[pick.k]}` : ""}`; // "lowest of 2" reads thin
  }
  if (!head) {
    const f = finding(ser, ser.reduce((a, x) => a + x.v, 0) / (ser.length || 1));
    if (f) head = `${many} per ${unit} ${f.latest ? "fell to" : "was"} ${fmtNum(f.v)} ${wk ? "in the week of" : "on"} ${short(f.d)}${f.of > 2 ? `, lowest of ${f.of} ${unit}s` : ""}`;
  }
  const pct = (a: number, n: number) => (n ? Math.round((100 * a) / n) + "%" : "none");
  const mx = (lo: boolean) => (ser.length > 1 ? ser.reduce((a, x) => ((lo ? x.v < a.v : x.v > a.v) ? x : a)).d : undefined);
  return {
    key: st.key, label: st.label.replace(/ \$$/, ""), v: fmtNum(st.value), health: false, head, usd: L?.usd ?? 0,
    lift: L?.usd && pick && next ? <>if every lead converted like {group(pick.k, pick.ex.best.key)}: about {next.key === "meeting" ? L.units : L.meetings} more {word("meeting", next.key === "meeting" ? L.units : L.meetings)}, {usd(L.usd)}</> : null,
    strip: <div className="sd-at">
      <p className="ac-lede sd-sub">{before && st.conv != null ? <>{fmtNum(st.value)} of {fmtNum(before.value)} {before.label.toLowerCase()} got here (<b>{Math.round(st.conv * 100)}%</b>). </> : null}
        {next ? <><b>{fmtNum(b.wentOn)}</b> went on to {next.label.toLowerCase()}, {pct(b.wentOn, st.value)}.</> : null}</p>
      <dl className="sd-strip" aria-label={`${st.label} at a glance`}>
        <div className="on"><dt>{st.label}</dt><dd><Link to={here}>{fmtNum(st.value)}</Link></dd></div>
        {prev && <div><dt>Time from {prev.label.toLowerCase()}</dt><dd>{b.medianWaitS == null ? "none" : dur(b.medianWaitS / 3600)} <span className="note">median</span></dd></div>}
        {/* the funnel's last lead step has nowhere to go, so "still waiting" means nothing there */}
        {next && <div className={b.waiting ? "on late" : ""}><dt>Still waiting here</dt><dd>{b.waiting ? <Link to={`/traces?view=leads&channel=${c}&at=${st.kind === "leads" ? "entered" : st.key}`}>{fmtNum(b.waiting)}</Link> : "0"}</dd></div>}
        {next && <div><dt>Went on to {next.label.toLowerCase()}</dt><dd>{b.wentOn ? <Link to={`/traces?view=leads&channel=${c}&funnel_stage=${fs(next)}`}>{fmtNum(b.wentOn)}</Link> : "0"}</dd></div>}
      </dl>
      {all.items.length < all.total && <p className="note">Read from the first {fmtNum(all.items.length)} of {fmtNum(all.total)} leads.</p>}
    </div>,
    lever: <LeadLever ch={ch} st={st} next={next} b={b} here={here} pick={pick} L={L} />,
    chart: <Chart title={`${many} per ${unit}`} pts={ser} fmt={fmtNum} usual={ser.length ? ser.reduce((a, x) => a + x.v, 0) / ser.length : null}
      note={`by the ${unit} each lead reached this step`} mark={{ bad: mx(true), best: mx(false) }} />,
    panels: [
      ...b.splits.map(([k, rows]) => ({ id: k, body: <section className="sheet sd-camp" aria-label={SPLIT_NAME[k]}>
        <h2>{SPLIT_NAME[k]}</h2>
        <div className="sd-scroll" tabIndex={0} aria-label={`${SPLIT_NAME[k]}, scrolls sideways`}><table className="sd-days">
          <thead><tr><th scope="col">{k === "project" ? "Event or campaign" : k === "team" ? "Team" : "Tool"}</th><th scope="col" className="on">{st.label}</th>
            {next && <><th scope="col">Went on to {next.label.toLowerCase()}</th><th scope="col">Rate</th></>}</tr></thead>
          <tbody>{rows.map((x) => <tr key={x.key}>
            <th scope="row">{group(k, x.key)}</th>
            <td className="on">{x.key === "unknown" ? fmtNum(x.n) : <Link to={`${here}&${k}=${encodeURIComponent(x.key)}`}>{fmtNum(x.n)}</Link>}</td>
            {next && <><td>{x.on && x.key !== "unknown" ? <Link to={`/traces?view=leads&channel=${c}&funnel_stage=${fs(next)}&${k}=${encodeURIComponent(x.key)}`}>{fmtNum(x.on)}</Link> : fmtNum(x.on)}</td><td>{pct(x.on, x.n)}</td></>}</tr>)}</tbody>
        </table></div>
      </section> })),
      { id: "lead", body: <LeadHealth channel={channel} /> },
    ],
  };
}

function DayRows({ days, metrics, focus }: { days: Day[]; metrics: Metric[]; focus: string }) {
  const row = (x: Day) => <tr key={x.day}><th scope="row">{short(x.day)}</th>{metrics.map((m) => <td key={m.key} className={m.key === focus ? "on" : ""}>{val(m.key, x[m.key])}</td>)}</tr>;
  const head = <thead><tr><th scope="col">Day</th>{metrics.map((m) => <th key={m.key} scope="col" className={m.key === focus ? "on" : ""}>{name(m)}</th>)}</tr></thead>;
  return (<>
    <table className="sd-days">{head}<tbody>{days.slice(0, SHOW).map(row)}</tbody></table>
    {days.length > SHOW && <details className="sd-more"><summary>Show all {days.length} days</summary>
      <table className="sd-days">{head}<tbody>{days.slice(SHOW).map(row)}</tbody></table></details>}
  </>);
}


// Step tabs in two groups (owner 08:40): the funnel steps, then list health (bounced, unsubscribed, spam).
function Tabs({ ms, cur, top }: { ms: Model[]; cur: string; top?: string }) {
  const nav = (xs: Model[], label: string) => xs.length > 0 && <nav className="sd-tg" aria-label={label}><span className="sd-tgl">{label}</span>
    <div className="sd-tgs">{xs.map((m) => <Link key={m.key} to={withParams({ step: m.key, metric: null })} aria-current={m.key === cur ? "true" : undefined}>
      <span>{m.label}</span><b>{m.v}</b>{m.key === top && <em>biggest lever</em>}</Link>)}</div></nav>;
  return <div className="sd-tabs2">{nav(ms.filter((m) => !m.health), "Funnel")}{nav(ms.filter((m) => m.health), "List health")}</div>;
}

export default function SendsPage() {
  const { channel = "" } = useParams(), [p] = useSearchParams();
  const d = useLoad(() => Promise.all([get(`/channels/${encodeURIComponent(channel)}/sends`) as Promise<Sends>,
    get("/channels").then((r: { channels: Ch[] }) => r.channels.find((c) => c.channel === channel) ?? null, () => null),
    leadsAt(channel, "lead").catch(() => null)]), [channel]); // every lead of the channel; each lead step filters its own
  useEffect(() => { document.title = `${d.data?.[0].label ?? "Channel"} funnel, Plumb`; }, [d.data]);
  if (d.error) return <Problem error={d.error} />;
  if (!d.data) return <Skel />;
  const [s, ch, all] = d.data, want = p.get("step") ?? p.get("metric"); // ?metric= is the old spelling of ?step=
  const funnel = (ch?.stages ?? []).filter((x) => STEP.has(x.kind)), c = encodeURIComponent(channel);
  const agg = (k: string, n: number) => aggModel(s, ch, k, channel, val(k, n));
  const models: Model[] = [
    ...funnel.flatMap((x) => isLead(x) ? (ch && all ? [leadModel(ch, x, all, channel)] : []) : s.rows && s.metrics.some((m) => m.key === x.key) ? [agg(x.key, s.totals[x.key] ?? x.value)] : []),
    ...(s.rows ? s.metrics.filter((m) => !funnel.some((x) => x.key === m.key)).map((m) => agg(m.key, s.totals[m.key] ?? 0)) : []),
  ];
  const top = biggest(models.filter((m) => !m.health));
  const m = models.find((x) => x.key === want) ?? top ?? models.find((x) => x.key !== "spend_usd") ?? models[0];
  const leads = ch?.stages.find((x) => x.kind === "leads"), drill = `/traces?view=leads&channel=${c}`;
  const leadSt = funnel.find((x) => x.key === m?.key && isLead(x));
  // freshness: from the send days, or for a channel without sends, the days leads came in
  const today = NOW.toISOString().slice(0, 10), sendDays = s.campaigns.flatMap((x) => x.days.map((y) => y.day));
  const cd = cadence(sendDays.length ? sendDays : (all?.items ?? []).flatMap((t) => t.stages[0]?.entered_at ? [t.stages[0].entered_at.slice(0, 10)] : []), today);
  const mt = ch?.outcome.meetings ?? 0;

  const head = (
    <StaggerItem className="sd-top">
      <h1 className="sd-h">{m?.head ?? `${s.label}: ${leadSt ? `${fmtNum(leadSt.value)} ${word(leadSt.label, leadSt.value)}` : m ? `${m.v} ${m.label.toLowerCase()}` : "no counts yet"}`}</h1>
      {ch && <p className="sd-out"><Link to={`${drill}&funnel_stage=meeting`}>{fmtNum(mt)} {word("meeting", mt)}</Link>, <Link to={`/traces?view=accounts&channel=${c}`}>{usd(ch.outcome.pipeline_usd)} pipeline</Link>{m?.lift ? <>; {m.lift}</> : null}.</p>}
      {cd && <p className="sd-fresh">Last {!sendDays.length ? "lead in" : s.totals.sent != null ? "send" : "report"} {short(cd.last)}, {cd.ago <= 0 ? "today" : cd.ago === 1 ? "yesterday" : `${cd.ago} days ago`}{cd.next ? <>; {cd.next < today ? `expected ${short(cd.next)}, not seen yet` : `next expected ${short(cd.next)}`}</> : null}.</p>}
      <p className="sd-act">{leadSt ? <Link className="btn" to={`${drill}&funnel_stage=${fs(leadSt)}`}>{`Open the ${fmtNum(leadSt.value)} leads at ${leadSt.label}`}</Link>
          : <StartCta channel={channel} drill={drill} all={leads?.value} />}
        <Link className="btn" to="/overview">Back to Overview</Link></p>
    </StaggerItem>
  );
  const foot = !leadSt && s.rows > 0 && <StaggerItem as="p" className="note sd-foot">Your tools report daily totals per campaign, not one row per person, so this is the finest split Plumb has.</StaggerItem>;

  return (
    <Stagger className="ac sd">
      <StaggerItem className="crumbs"><Link to="/overview">Overview</Link> / {s.label}</StaggerItem>
      {head}
      {!m ? <StaggerItem><LeadHealth channel={channel} /></StaggerItem> : <>
        {models.length > 1 && <StaggerItem><Tabs ms={models} cur={m.key} top={top?.key} /></StaggerItem>}
        {/* one flow in two balanced columns: strip, lever and chart lead the left, breakdowns follow */}
        <div className="sd-cols2">
          {m.strip && <StaggerItem>{m.strip}</StaggerItem>}<StaggerItem>{m.lever}</StaggerItem><StaggerItem>{m.chart}</StaggerItem>
          {m.panels.map((x) => <StaggerItem key={x.id}>{x.body}</StaggerItem>)}
        </div>
      </>}
      {foot}
    </Stagger>
  );
}

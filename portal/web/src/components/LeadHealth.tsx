// Lead health for one channel: the customer's own qualification (HubSpot lifecycle stage / lead status) and the leads
// going nowhere (emailed with no reply after 48 h, never contacted). Each count opens exactly those leads.
// Counts come from GET /traces totals with the same filters the links use, so the number and the list cannot disagree.
import { Link } from "react-router-dom";
import { get } from "../lib/api.js";
import { fmtNum } from "../lib/money";
import { useLoad } from "../shell";
import { nm } from "../lib/ui.js";
import { topChecks, type T } from "../lib/leadhealth.ts";

// What to change when a built-in check fails: each check grades one agent, so the fix names that agent.
const FIX: Record<string, string> = {
  icp_fit: "The account scorer rates these accounts higher than your ICP rule allows, so poor-fit accounts get emailed. Fix the scorer's ICP rule, then score these accounts again.",
  grounded_personalization: "The personal line is not about this lead. Tell the sales bot to use something the lead said or did, or leave the line out.",
  persona_match: "The first email is pitched at the wrong role. Give the sales bot the lead's job title, and write to leaders and engineers differently.",
  grounded_in_inputs: "The research summary says things its sources do not, and the email repeats them. Tell the research bot to state only what its sources show.",
  reply_classified: "Reply sorting misreads replies, so interested leads wait. Show it the replies it got wrong and correct its instructions.",
  right_owner: "Replies reach the wrong owner. Check the owner lookup against the account owners in HubSpot.",
  reply_answered: "Our answer misses what the lead asked. Make sure the answer bot sees the lead's question.",
  demo_covered_booth_pain: "Reps skip the pain the lead named at the booth. Put the booth note in the meeting brief.",
  no_false_promise: "Answers promise what the product cannot keep. Give the answer bot the list of claims it may make.",
};
/** The checks that fail more often on these dead leads than on leads that replied: a lead for debugging, not a proven cause.
 *  shortcut: reads the first 100 of each group (the API page cap); exact up to 100 leads per group, a sample past that. */
function Why({ channel, outcome, label, n }: { channel: string; outcome: string; label: string; n: number }) {
  const d = useLoad(() => Promise.all([get("/traces", { channel, outcome, page_size: 100 }), get("/traces", { channel, outcome: "replied_30d,meeting_14d", page_size: 100 })])
    .then(([a, b]: any[]) => [a.items as T[], b.items as T[]] as const), [channel, outcome]);
  if (!d.data || !n) return null;
  const [dead, ok] = d.data;
  const top = topChecks(dead, ok);
  const c = encodeURIComponent(channel);
  return (
    <div className="lh-why-b">
      <h4>Why {label.toLowerCase()}</h4>
      {top.length ? top.map((x) => <p key={x.e}>
        The check <b>“{nm("evaluator", x.e)}”</b> fails on <b className="late">{x.a}%</b> of these leads, against {x.b}% of leads that replied. {FIX[x.e] ?? "Open the leads to see which step failed."}{" "}
        <Link to={`/traces?view=leads&channel=${c}&outcome=${outcome}&evaluator_failing=${encodeURIComponent(x.e)}`}>Open the {fmtNum(x.k)} leads</Link>
        {" · "}<Link to={`/evaluators?name=${encodeURIComponent(x.e)}`}>How this check grades</Link></p>)
        : <p>No check fails more often here than on leads that replied, so the cause is outside what Plumb grades (timing, the list or the offer). <Link to={`/traces?view=leads&channel=${c}&outcome=${outcome}`}>{outcome === "no_first_email" ? "See where each one stopped" : "Read their emails"}</Link></p>}
    </div>
  );
}

const ROWS = [
  ["qualified", "yes", "Qualified", "sales-qualified or later in your CRM"],
  ["outcome", "stalled_first_email", "No reply", "emailed, nothing back after 48 h"],
  ["outcome", "no_first_email", "Never contacted", "no email sent yet"],
  ["qualified", "unqualified", "Marked unqualified", "lead status set in your CRM"],
] as const;

export function LeadHealth({ channel, as: H = "h2" }: { channel: string; as?: "h2" | "h3" }) {
  const c = encodeURIComponent(channel);
  const d = useLoad(() => Promise.all([get("/traces", { channel, page_size: 1 }),
    ...ROWS.map(([k, v]) => get("/traces", { channel, [k]: v, page_size: 1 }))]).then((rs: any[]) => rs.map((r) => r.total as number)), [channel]);
  if (d.error) return null; // shortcut: no error line; the panel is secondary, the page above stands without it
  if (!d.data) return <section className="sheet lh" aria-busy="true"><H>Lead health</H><p className="note">Counting this channel's leads…</p></section>;
  const [all, ...n] = d.data, dead = n[1] + n[2];
  if (!all) return null;
  return (
    <section className="sheet lh" aria-label="Lead health">
      <H>Lead health</H>
      <p className="lh-line">{dead ? <><b className="late">{fmtNum(dead)} of {fmtNum(all)} leads are going nowhere</b>: no reply, or never contacted.</>
        : `All ${fmtNum(all)} leads are contacted and moving.`} {fmtNum(n[0])} {n[0] === 1 ? "is" : "are"} qualified in your CRM.</p>
      <dl className="sd-strip">{ROWS.map(([k, v, label, why], i) => (i === 3 && !n[3]) ? null :
        <div key={v} className={i === 1 || i === 2 ? (n[i] ? "on late" : "") : i === 0 ? "on" : ""}>
          <dt>{label}</dt>
          <dd>{n[i] ? <Link to={`/traces?view=leads&channel=${c}&${k}=${v}`} aria-label={`${label}: ${fmtNum(n[i])} leads, ${why}. Open them`}>{fmtNum(n[i])}</Link> : "0"}</dd>
          <dd className="note lh-why">{why}</dd>
        </div>)}</dl>
      <Why channel={channel} outcome="stalled_first_email" label="No reply" n={n[1]} />
      <Why channel={channel} outcome="no_first_email" label="Never contacted" n={n[2]} />
    </section>
  );
}

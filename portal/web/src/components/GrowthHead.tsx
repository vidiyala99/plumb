// The growth head every page opens on (briefs/growth-head-all-pages.md): the finding as the headline, the outcome line
// (meetings, pipeline $, what the lever adds), then the lever card (now, your own best, what matching it is worth, where
// to start). The funnel page's head (pages/Sends.tsx) lifted into one component, same classes, no restyle.
// With no lever the head still states the finding, then the outcome, where to start and a short why: no empty card.
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { useLoad } from "../shell";
import { loadChannels } from "../lib/model";
import { fmtNum, fmtUsd } from "../lib/money";
import { pc, type Channels, type Growth, type Lever, type Start as StartT } from "../lib/growth";
import "../growth.css";

const val = (l: Lever, v: number) => (l.unit === "days" ? `${fmtNum(v)} ${v === 1 ? "day" : "days"}` : pc(v));
const mtg = (n: number) => `${fmtNum(n)} ${n === 1 ? "meeting" : "meetings"}`;
// accountsGrowth prices won $ on deals that already have their meetings, so its worth has no meetings
const worth = (l: Lever, to: string) => (l.worth.meetings ? <>about <Link to={to}>{mtg(l.worth.meetings)}</Link> and <Link to={to}>{fmtUsd(l.worth.usd)} pipeline</Link></>
  : <>about <Link to={to}>{fmtUsd(l.worth.usd)} won</Link></>);
const Start = ({ s, top }: { s: StartT; top?: boolean }) => <p className={top ? "sd-out sd-start" : "sd-start"}><b>Where to start:</b> <Link to={s.href}>{s.text}</Link></p>;

/** `of` turns GET /channels into the page's Growth, closing over the data the page already loaded; null while that data
 *  is still loading. `title` is the headline until both are in (or if /channels fails), so the page always has an h1. `children` follow the outcome line. */
export function GrowthHead({ of, title, children }: { of: ((ch: Channels) => Growth) | null; title: string; children?: ReactNode }) {
  const d = useLoad(() => loadChannels<Channels>(), []);
  let g: Growth | null = null;
  // an API answer growth.ts cannot read leaves the page on its title rather than crashing it
  try { g = d.data && of ? of(d.data) : null; } catch (e) { console.warn("growth head:", e); }
  const l = g?.lever ?? null, to = g?.start?.href ?? "";
  const gain = l?.gain ?? "matching the lever below";
  return (<>
    <div className="sd-top">
      <h1 className="sd-h">{g ? g.head : title}</h1>
      {g && <p className="sd-out"><Link to={g.outcome.href.meetings}>{mtg(g.outcome.meetings)}</Link>, <Link to={g.outcome.href.pipeline}>{fmtUsd(g.outcome.pipelineUsd)} pipeline</Link>{l ? <>; {gain} adds {worth(l, to)}</> : null}.</p>}
      {g && !l && g.start && <Start s={g.start} top />}
      {children}
      {g && !l && g.why && <p className="note">{g.why}.</p>}
    </div>
    {l && g?.start && <section className="sheet sd-lever" aria-labelledby="gh-lever-h">
      <h2 id="gh-lever-h">Growth lever</h2>
      <p className="sd-now"><Link to={l.now.href}>{l.now.label}</Link>, <b>{val(l, l.now.value)}</b>. <Link to={l.best.href}>{l.best.label}</Link>, <b>{val(l, l.best.value)}</b>.</p>
      <p className="sd-worth">{l.gain ? l.gain.replace(/^./, (c) => c.toUpperCase()).replace(/,$/, "") : "Matching it"}: {worth(l, to)}.</p>
      <Start s={g.start} />
      <p className="note">An estimate: it assumes the later steps keep converting as they do now.</p>
    </section>}
  </>);
}

// The landing at / (briefs/landing-v2.md, rollout A picked by the owner). First screen: the headline beside the live
// product (the Overview's "Do this now" and its top channel rows, cropped at the fold); then every channel, how it
// works, incidents, experiments, trust. Every figure is the Overview's own Model (lib/model.ts), so the two cannot drift.
import { useEffect, type ReactNode } from "react";
import { useModel } from "../../lib/model";
import { Nav, Headline, Ctas, LEDE, DoNow, ChannelRows, Incidents, Experiments, Steps, Trust, Foot, Sample, rise, usd,
  INC_H, INC_P, EXP_H, EXP_P } from "./parts";
import "./landing.css";

export default function Landing() {
  useEffect(() => { document.title = "Plumb: find the funnel leaks that cost you meetings"; }, []);
  const m = useModel();
  return (
    <div className="lv">
      <Nav />
      <main>
        <section className="lv-hero" aria-labelledby="lv-h">
          <div className="lv-col">
            <div className="copy"><Headline /><p className="lede lv-r" {...rise(220)}>{LEDE}</p><Ctas /></div>
            <div className="lv-canvas lv-r" {...rise(340, 24)} aria-label="The demo's Overview, live" aria-busy={!m}>
              {m ? <><DoNow m={m} ms={460} /><ChannelRows m={m} ms={540} n={3} compact /></> : <div className="sk" />}
            </div>
          </div>
        </section>
        {m && <>
          <Sec id="lv-chs-h" h="Every channel, priced in pipeline" p={`${usd(m.total.pipeline)} of pipeline across ${m.channels.length} channels. Each row shows where it comes from, where its funnel leaks against its usual rate, and the fix worth the most.`}>
            <ChannelRows m={m} step={0} /><Sample m={m} />
          </Sec>
          <Sec id="lv-how-h" h="From your tools to the fix"><Steps m={m} /></Sec>
          <Sec id="lv-inc-h" h={INC_H} p={INC_P}><Incidents m={m} /></Sec>
          <Sec id="lv-exp-h" h={EXP_H} p={EXP_P}><Experiments m={m} /></Sec>
        </>}
        <Trust />
      </main>
      <Foot />
    </div>
  );
}

function Sec({ id, h, p, children }: { id: string; h: string; p?: string; children: ReactNode }) {
  return (
    <section className="lv-sec" aria-labelledby={id}>
      <div className="lv-col">
        <div className="hd"><h2 id={id}>{h}</h2>{p && <p>{p}</p>}</div>
        {children}
      </div>
    </section>
  );
}

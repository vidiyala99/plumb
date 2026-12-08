// Settings (ten-second rule, briefs/ten-second-rule.md): one status line first (which tools send data, whether the AI
// checker is on) with the way to Sources, then the AI checker's on/off switch and the context docs it reads. Every
// developer field sits in Advanced: API base URL, workspace, token, the name labels are signed with (this browser's
// localStorage only; "Save and test connection" calls GET .../meta), the checker's provider and model (GET/PUT
// .../settings, never a key; the secret's name shows only there), and the Playground.
// Connecting data (HubSpot key, the agent bridge) lives on /sources; old #h-int / #h-bridge links are sent there.
// The shell draws this page even when meta fails, so a wrong base or token can be fixed here.
import { useEffect, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from "react";
import { Link, Navigate, useLocation } from "react-router-dom";
import { api, settings, saveSettings } from "../lib/api.js";
import { exact } from "../lib/ui.js";
import { useModel } from "../lib/model";
import { fmtUsd } from "../lib/money";
import { coverage } from "../lib/sources";
import { Stagger, StaggerItem } from "../motion";
import ContextDocs from "./ContextDocs";
import "./settings.css";

type Line = { err?: boolean; text: ReactNode };
type Judge = { provider: string; model: string; base_url: string; grading: boolean };

const problem = (e: any) => `${e.title}. ${e.detail || ""}`;
// The test result, carried over the reload that hands changed settings to the shell.
const FLASH = "plumb.settings.flash";
const ADV = new Set(["#advanced", "#conn", "#model"]);
const MOVED: Record<string, string> = { "#h-int": "/sources#hubspot", "#h-bridge": "/sources#crm", "#h-mcp": "/sources#crm" };

const Note = ({ line }: { line: Line }) => <p role="status" className={line.err ? "errline" : "note"}>{line.text}</p>;

export default function Settings() {
  const { hash } = useLocation();
  return MOVED[hash] ? <Navigate to={MOVED[hash]} replace /> : <SettingsPage hash={hash} />;
}

function SettingsPage({ hash }: { hash: string }) {
  const s = useRef(settings()).current;
  useEffect(() => { document.title = "Settings, Plumb"; }, []);
  useEffect(() => { if (hash) document.getElementById(hash.slice(1))?.scrollIntoView(); }, [hash]); // /settings#judge

  // Connection
  const [out, setOut] = useState<Line>(() => { const t = sessionStorage.getItem(FLASH) || ""; sessionStorage.removeItem(FLASH); return { text: t }; });
  const m = useModel();
  const [adv, setAdv] = useState(() => ADV.has(hash) || !!out.text);
  async function saveConn(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = e.currentTarget;
    if (!f.reportValidity()) return;
    const before = settings();
    saveSettings(Object.fromEntries(new FormData(f)));
    setOut({ text: "Testing" });
    try {
      const m = await api.meta();
      const text = `Connected. Server clock ${exact(m.now)}, ${Object.values(m.log_rows as Record<string, number>).reduce((a, b) => a + b, 0)} log rows, grading backlog ${m.grading_backlog}.`;
      const now = settings();
      // The shell reads base, workspace and token at mount: a changed one needs a fresh load to reach every screen.
      if (now.base !== before.base || now.ws !== before.ws || now.token !== before.token) { sessionStorage.setItem(FLASH, text); location.reload(); return; }
      setOut({ text });
      loadJudge();
    } catch (err: any) { setOut({ err: true, text: `${err.title}: ${err.detail || err.message}` }); }
  }

  // Judge model and grading
  const [judge, setJudge] = useState<Judge>({ provider: "", model: "", base_url: "", grading: false });
  const [jOut, setJOut] = useState<Line>({ text: "Loading" });
  const [jReady, setJReady] = useState(false);
  const wsRef = useRef<any>(null);
  async function loadJudge() {
    try {
      const w = wsRef.current = await api.wsSettings();
      setJudge({ provider: w.judge?.provider || "", model: w.judge?.model || "", base_url: w.judge?.base_url || "", grading: w.grading === "on" });
      setJReady(true); setJOut({ text: "" });
    } catch (err) { setJOut({ err: true, text: problem(err) }); }
  }
  async function saveJudge(e: FormEvent) {
    e.preventDefault();
    const { provider } = judge, model = judge.model.trim() || (provider === "stub" ? "stub-rules-v1" : "");
    if (provider && !model) { setJOut({ err: true, text: "Name the judge model." }); return; }
    const j = provider ? { provider, model, base_url: judge.base_url.trim() || null } : null;
    setJOut({ text: "Saving" });
    try { wsRef.current = (await api.putWsSettings({ ...wsRef.current, judge: j, grading: judge.grading ? "on" : "off" })).data; setJOut({ text: "Saved." }); }
    catch (err) { setJOut({ err: true, text: problem(err) }); }
  }
  const set = (k: keyof Judge) => (e: ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setJudge((j) => ({ ...j, [k]: k === "grading" ? (e.target as HTMLInputElement).checked : e.target.value }));

  useEffect(() => { loadJudge(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const cov = m && coverage(m);
  const checker = !jReady ? null : judge.provider && judge.grading ? "on" : "off";
  return (
    <Stagger>
      <StaggerItem className="head"><div className="set-h"><h1>Settings</h1><span className="badge set-badge">{s.token ? "Signed in" : "Read-only demo"}</span></div></StaggerItem>
      <StaggerItem as="section" className="set-now" aria-label="Status">
        <p className="set-line">{m ? <>Your sources cover {cov!.covered >= cov!.total * 0.995 ? <>all of your <b>{fmtUsd(cov!.total)}</b></> : <><b>{fmtUsd(cov!.covered)}</b> of your {fmtUsd(cov!.total)}</>} pipeline.</> : "Checking your tools."}{" "}
          {checker ? <>The AI checker is <b className={checker === "on" ? "on" : "off"}>{checker}</b>.</> : null}</p>
        <Link className="btn primary" to="/sources">Connect or manage tools</Link>
      </StaggerItem>
      <StaggerItem>
        <form className="sheet form set-ai" id="judge" noValidate aria-labelledby="h-judge" onSubmit={saveJudge}>
          <h2 id="h-judge">AI checker</h2>
          <p className="note">Reads each step your agents take, marks it good or bad, and drafts new checks from your words.</p>
          <fieldset className="jf" disabled={!jReady}>
            <label className="chk"><input type="checkbox" name="grading" checked={judge.grading} onChange={set("grading")} /> Check new work as it comes in</label>
            {judge.provider ? null : <p className="note">No AI model is chosen yet, so nothing is checked. Pick one under <a href="#advanced" onClick={() => setAdv(true)}>Advanced</a>.</p>}
            <div className="row2"><button className="btn" type="submit">Save</button></div>
          </fieldset>
          <Note line={jOut} />
        </form>
      </StaggerItem>
      <StaggerItem as="section" className="set-sec" id="context">
        <details open={hash === "#context"}><summary><h2>Context docs</h2><span className="note">Your ICP, pricing and messaging, read by the AI checker before it marks a step.</span></summary>
          <ContextDocs /></details>
      </StaggerItem>
      <StaggerItem as="section" className="set-sec" id="advanced">
        <details open={adv} onToggle={(e) => setAdv((e.currentTarget as HTMLDetailsElement).open)}><summary><h2>Advanced</h2><span className="note">For developers: the connection, the AI model and its key, the Playground.</span></summary>
          <div className="setg">
            <form className="sheet form" id="conn" noValidate aria-labelledby="h-conn" onSubmit={saveConn}>
              <h3 id="h-conn">Connection</h3>
              <label className="fld">API base URL<input name="base" type="url" required defaultValue={s.base} placeholder="http://127.0.0.1:8787" spellCheck={false} /></label>
              <label className="fld">Workspace<input name="ws" required pattern="[a-z0-9][a-z0-9\-]{0,62}" defaultValue={s.ws} spellCheck={false} /></label>
              <label className="fld">Workspace token: for scripts and your agent<input name="token" type="password" defaultValue={s.token} autoComplete="off" spellCheck={false} placeholder="Paste the workspace token" /></label>
              <label className="fld">Labels signed as<input name="by" defaultValue={s.by} placeholder="Your name" autoComplete="name" /></label>
              <div className="row2"><button className="btn primary" type="submit">Save and test connection</button></div>
              <Note line={out} />
            </form>
            <form className="sheet form" id="model" noValidate aria-labelledby="h-model" onSubmit={saveJudge}>
              <h3 id="h-model">AI checker model</h3>
              <p className="note">Its key is the workspace secret <span className="mono">JUDGE_KEY_{s.ws.toUpperCase().replace(/-/g, "_")}</span>, never set here.</p>
              <fieldset className="jf" disabled={!jReady}>
                <div className="specrow">
                  <label className="fld">Provider<select name="provider" value={judge.provider} onChange={set("provider")}><option value="">None, the AI checker is off</option>{["stub", "anthropic", "openai", "openai-compatible"].map((x) => <option key={x}>{x}</option>)}</select></label>
                  <label className="fld">Model<input name="model" spellCheck={false} autoComplete="off" placeholder="e.g. gpt-4.1-mini" value={judge.model} onChange={set("model")} /></label>
                </div>
                <label className="fld">Base URL<input name="base_url" type="url" spellCheck={false} autoComplete="off" placeholder="Only for openai-compatible" value={judge.base_url} onChange={set("base_url")} /></label>
                <div className="row2"><button className="btn" type="submit">Save model</button></div>
              </fieldset>
              <Note line={jOut} />
            </form>
          </div>
          <p className="note">Playground: try the follow-up draft on one lead with your own model. <Link to="/playground">Open the Playground</Link></p></details>
      </StaggerItem>
    </Stagger>
  );
}

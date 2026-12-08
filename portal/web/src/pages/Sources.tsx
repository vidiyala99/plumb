// Sources (/sources): where she connects her data, and how much of her pipeline the connected tools cover.
// One tile per tool (lib/sources.ts TOOLS). HubSpot is the one native connector (a pasted read-only service key,
// POST .../connectors/hubspot/token); every other tool goes through her own agent: Plumb's MCP server plus her
// agent's connector for that tool (briefs/agent-bridge.md). Rows, last sync and channel shares come from the Model.
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { api, settings } from "../lib/api.js";
import { loadModel } from "../lib/model.ts";
import { fmtNum, fmtUsd as usd, type Model, type Source } from "../lib/money.ts";
import { TOOLS, assign, coverage, lead, askOf, bridgePrompt, mcpCmd, type Tool } from "../lib/sources.ts";
import { useLoad, useMeta, Problem, Skel, Time } from "../shell";
import { Expand } from "../motion";
import EmptyState from "../components/EmptyState";
import { GrowthHead } from "../components/GrowthHead";
import { sourcesGrowth, type Meta } from "../lib/growth";
import "./sources.css";

type Line = { err?: boolean; text: ReactNode };
type Backfill = { finished_at?: string; rows_added: number; skipped: string[]; phase?: string };
type HsState = { line: Line; connected: boolean; revoked: boolean };
const problem = (e: any) => `${e.title}. ${e.detail || ""}`;
const bf = (b?: Backfill) => !b ? "" : b.finished_at ? ` Read ${fmtNum(b.rows_added)} records${b.skipped.length ? `; skipped ${b.skipped.join(", ")}` : ""}.` : ` Reading ${b.phase}: ${fmtNum(b.rows_added)} records so far.`;
const SELFHOST = "https://github.com/vidiyala99/plumb/blob/main/SELFHOST.md";

async function copy(text: string, done: string, say: (n: ReactNode) => void) {
  try { await navigator.clipboard.writeText(text); say(done); } catch { say("Copy was blocked; select the text and copy it."); }
}

function Copyable({ text, done }: { text: string; done: string }) {
  const [out, setOut] = useState<ReactNode>("");
  return <>
    <div className="src-cmd"><pre>{text}</pre><button className="btn" type="button" onClick={() => copy(text, done, setOut)}>Copy</button></div>
    <p className="note" role="status">{out}</p>
  </>;
}

// The exact bridge steps for one tool (briefs/agent-bridge.md finish line 3). A real sequence, so it is numbered.
function Bridge({ tool }: { tool: Tool }) {
  const s = settings(), csv = tool.key === "csv", name = tool.key === "crm" ? "your CRM" : tool.name;
  return (
    <ol className="src-steps">
      <li><b>Add Plumb to Claude Code</b> or any MCP agent. Your workspace token is in <Link to="/settings">Settings</Link>.
        <Copyable text={mcpCmd(s)} done="Copied. Replace <workspace token> before you run it." /></li>
      <li><b>{csv ? "Put the file where your agent can read it." : `Give your agent ${name} through its own connector.`}</b>{" "}
        {csv ? "Plumb has no upload: your agent reads the file and sends the rows." : `Plumb has no ${tool.key === "crm" ? "Salesforce, Attio or Pipedrive" : tool.name} connector of its own: your agent reads ${name} and writes to Plumb.`}</li>
      <li><b>Paste this prompt.</b> Fill in {csv ? "the path" : tool.key === "crm" ? "the CRM and the start date" : "the start date"}.
        <Copyable text={bridgePrompt(s, askOf(tool))} done="Copied. Fill in the blanks in angle brackets before you send it." /></li>
      <li><b>Check the rows here.</b> They show on this page and on the Overview after the first batch. Sending the same rows twice adds nothing.</li>
      {!s.token && <li className="src-demo">This demo is read-only: your agent can read it, but writing rows needs your own workspace and its token. <a href={SELFHOST}>Deploy your own copy</a>.</li>}
    </ol>
  );
}

// HubSpot's read-only service key (moved from Settings). The key goes only to POST .../connectors/hubspot/token.
function HubSpotKey({ hs, reload }: { hs: HsState; reload: () => void }) {
  const [out, setOut] = useState<Line | null>(null);
  async function connect(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = e.currentTarget;
    if (!f.reportValidity()) return;
    if (!settings().token) { setOut({ err: true, text: <>Connecting writes to this workspace, so it needs the workspace token in <Link to="/settings">Settings</Link>. This demo is read-only: <a href={SELFHOST}>deploy your own copy</a>.</> }); return; }
    setOut({ text: "Connecting" });
    try { await api.connectHubspot((f.elements.namedItem("token") as HTMLInputElement).value.trim()); f.reset(); setOut(null); reload(); }
    catch (err) { setOut({ err: true, text: problem(err) }); }
  }
  async function readAgain() { try { await api.backfillHubspot(); reload(); } catch (err) { setOut({ err: true, text: problem(err) }); } }
  const line = out || hs.line;
  return (
    <form className="src-key" noValidate onSubmit={connect}>
      <label className="fld">Private app token or service key<input name="token" type="password" required minLength={10} autoComplete="off" spellCheck={false} placeholder="pat-na1-..." /></label>
      <p className="note">In HubSpot: a private app token, or a service key (Development, Keys, Service keys), with read scopes for contacts, deals, owners and sales email. Plumb refuses a private app token that can write. It cannot see a service key's scopes, so keep a service key read-only yourself.</p>
      <div className="row2"><button className="btn primary" type="submit">Connect HubSpot</button>{hs.connected && <button className="btn" type="button" onClick={readAgain}>Read HubSpot again</button>}</div>
      {line.text ? <p role="status" className={line.err ? "errline" : "note"}>{line.text}</p> : null}
    </form>
  );
}

type State = "connected" | "rows" | "off";
const STATE: Record<State, string> = { connected: "Connected", rows: "Connected", off: "Not connected" };
// One tool as the page shows it: its state, rows, last sync and the $ it carries into each channel.
type Row = { tool: Tool; state: State; rows: number | null; last: string | null; fed: { key: string; label: string; usd: number }[] };
function summarize(tool: Tool, own: Source[], m: Model, hs: HsState): Row {
  const live = own.filter((s) => s.status !== "not_connected");
  const fed = new Map<string, { key: string; label: string; usd: number }>();
  for (const s of live) for (const x of s.channels) {
    const c = m.channels.find((y) => y.key === x.channel);
    if (c) fed.set(c.key, { key: c.key, label: c.label, usd: (fed.get(c.key)?.usd || 0) + x.share * c.pipeline });
  }
  return { tool, fed: [...fed.values()],
    state: tool.how === "key" && hs.connected && !hs.revoked ? "connected" : live.length ? "rows" : "off",
    rows: live.some((s) => s.rows != null) ? live.reduce((n, s) => n + (s.rows || 0), 0) : null,
    last: live.map((s) => s.lastSync).filter(Boolean).sort().pop() || null };
}

function Tile({ r, hs, open, toggle, reloadHs }: { r: Row; hs: HsState; open: boolean; toggle: () => void; reloadHs: () => void }) {
  const { tool, state } = r;
  const what = tool.key === "crm" ? "your CRM" : tool.key === "csv" ? "a CSV" : tool.name;
  return (
    <article className={"src-tile " + state} id={tool.key} aria-labelledby={`h-${tool.key}`}>
      <header><h2 id={`h-${tool.key}`}>{tool.name}</h2>
        <span className="src-st"><i className={"src-dot " + state} aria-hidden="true" />{STATE[state]}</span></header>
      <p className="src-on">{tool.turnsOn}</p>
      {state !== "off" && (r.rows != null || r.last) && <p className="src-meta">{r.rows != null && <>{fmtNum(r.rows)} rows</>}{r.rows != null && r.last && ", "}{r.last && <>synced <Time iso={r.last} /></>}</p>}
      {tool.how === "key" && hs.revoked && <p className="errline">HubSpot refused the key. Paste a new one.</p>}
      <button className={"btn src-go" + (state === "off" && !open ? " primary" : "")} type="button" aria-expanded={open} aria-controls={`steps-${tool.key}`} onClick={toggle}>
        {open ? "Hide" : tool.how === "key" ? (state === "off" ? "Connect HubSpot" : "Manage") : state === "off" ? `Connect ${what}` : "How it connects"}</button>
      <Expand open={open}><div id={`steps-${tool.key}`} className="src-more">
        <p className="note">{tool.how === "key" ? "Plumb's own HubSpot connector, read-only." : "Through your own AI agent: Plumb has no direct connector for this tool."} Reads {tool.reads}.</p>
        {tool.how === "key" ? <HubSpotKey hs={hs} reload={reloadHs} /> : <Bridge tool={tool} />}
      </div></Expand>
    </article>
  );
}

// The 10-second read (briefs/ten-second-rule.md): the growth head states the count and the gap, so this is the bar
// that draws them, then the tiles that light up.
function Coverage({ m }: { m: Model }) {
  const c = coverage(m);
  const gap = c.byChannel.filter((x) => x.pipeline - x.covered > 0.5).sort((a, b) => (b.pipeline - b.covered) - (a.pipeline - a.covered))[0];
  const share = c.total ? c.covered / c.total : 0;
  return (
    <section className="src-cov" aria-label="Pipeline covered by a connected source">
      <div className="src-bar" role="img" aria-label={`${usd(c.covered)} of ${usd(c.total)} pipeline covered, ${usd(c.missing)} not covered`}>
        <i style={{ width: `${share * 100}%` }} />
      </div>
      <p className="src-key-l"><span><i className="sw met" aria-hidden="true" />{usd(c.covered)} covered</span>
        <span><i className="sw gap" aria-hidden="true" />{usd(c.missing)} not covered{gap ? <>: {gap.label} has no source</> : null}</span></p>
    </section>
  );
}

export default function Sources() {
  useEffect(() => { document.title = "Sources, Plumb"; }, []);
  const { hash } = useLocation();
  const { data: m, error } = useLoad(loadModel, []);
  // Rows already in this workspace (GET /meta log_rows: events are what her tools and agent sent). shortcut: one total,
  // not per tool; split it per tile once /meta or /channels returns rows per source system.
  const meta = useMeta(), inRows = Number((meta?.log_rows as Record<string, number> | undefined)?.event) || 0;
  const [open, setOpen] = useState<Set<string>>(() => new Set(hash ? [hash.slice(1)] : [])); // /sources#apollo opens its steps
  useEffect(() => { if (hash) setOpen((s) => new Set(s).add(hash.slice(1))); }, [hash]); // also from the head's start, on this page
  useEffect(() => { if (m && hash) document.getElementById(hash.slice(1))?.scrollIntoView(); }, [m, hash]);

  const [hs, setHs] = useState<HsState>({ line: { text: "" }, connected: false, revoked: false });
  const poll = useRef<ReturnType<typeof setTimeout>>(undefined);
  async function loadHs() {
    clearTimeout(poll.current);
    try {
      const h = await api.hubspot();
      const revoked = !!h.connected && h.status === "revoked";
      setHs({ connected: !!h.connected, revoked, line: { text: h.connected && !revoked ? `Connected to portal ${h.portal_id}.${bf(h.backfill)}` : "" } });
      if (h.backfill && !h.backfill.finished_at) poll.current = setTimeout(loadHs, 3000);
    } catch (err) { setHs((x) => ({ ...x, line: { err: true, text: `Could not read the HubSpot status: ${problem(err)}` } })); }
  }
  useEffect(() => { loadHs(); return () => clearTimeout(poll.current); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (error && !m) return <Problem error={error} />;
  if (!m) return <Skel />;
  const { own, other } = assign(m);
  const toggle = (k: string) => setOpen((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const rows = TOOLS.map((t) => summarize(t, own.get(t.key)!, m, hs));
  return (
    <div className="src">
      <GrowthHead title="Sources" of={meta && "rows_by_source" in meta ? (ch) => sourcesGrowth(ch, meta as unknown as Meta, rows.filter((r) => r.state !== "off").length) : null}>
        <p className="mu">{m.from === "api" && m.asOf ? <>Rows as of <Time iso={m.asOf} /></> : "Demo data"}</p></GrowthHead>
      {{ coverage: <Coverage m={m} />,
        rows: <EmptyState title={`${fmtNum(inRows)} rows in, no pipeline $ yet`}>Your leads and activities are in: see them under <Link to="/traces?view=leads">Accounts</Link>. Coverage by source shows here once deals with an amount arrive, from HubSpot or through your agent.</EmptyState>,
        none: <EmptyState title="No pipeline from any source yet">Connect HubSpot or send rows through your agent; coverage shows here once deals arrive.</EmptyState> }[lead(m, inRows)]}
      <div className="src-tiles">
        {rows.map((r) => <Tile key={r.tool.key} r={r} hs={hs} open={open.has(r.tool.key)} toggle={() => toggle(r.tool.key)} reloadHs={loadHs} />)}
      </div>
      {other.length > 0 && (
        <section className="src-other" aria-labelledby="h-other">
          <h2 id="h-other">Other tools in your data</h2>
          <ul>{other.map((s) => <li key={s.key}><i className={"src-dot " + (s.status === "not_connected" ? "off" : "rows")} aria-hidden="true" /><b>{s.tool}</b><span>{s.status === "not_connected" ? "no rows yet" : s.feeds}</span></li>)}</ul>
        </section>
      )}
      <p className="note src-foot">Your workspace token, judge model and context docs are in <Link to="/settings">Settings</Link>.</p>
    </div>
  );
}

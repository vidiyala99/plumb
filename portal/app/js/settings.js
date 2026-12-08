// Settings: where the API lives, which workspace, its token, and the name labels are signed with (this browser's
// localStorage only; "Test connection" calls GET .../meta). Then the workspace's judge model and grading switch
// (GET/PUT .../settings, never a key), the Claude Code MCP command built from these values (api/MCP.md), and
// integrations. HubSpot's install route is not in api/openapi.yaml 1.2.0, so its button is a disabled slot.
import { api, settings, saveSettings } from "./api.js";
import { run, render, esc, exact } from "./ui.js";

const mcpCmd = (s) => `claude mcp add --transport http gtm ${s.base.replace(/\/+$/, "")}/v1/workspaces/${s.ws}/mcp \\\n  --header "Authorization: Bearer <workspace token>"`;

run("Settings", async () => {
  const s = settings();
  render(`<div class="head"><div><h1>Settings</h1><p class="sub">Connection details stay in this browser. The token leaves it only as the Authorization header to the API below.</p></div></div>
<div class="setg">
<form class="sheet form" id="f" novalidate aria-labelledby="h-conn"><h2 id="h-conn">Connection</h2>
  <label class="fld">API base URL<input name="base" type="url" required value="${esc(s.base)}" placeholder="http://127.0.0.1:8787" spellcheck="false"></label>
  <label class="fld">Workspace<input name="ws" required pattern="[a-z0-9][a-z0-9\\-]{0,62}" value="${esc(s.ws)}" spellcheck="false"></label>
  <label class="fld">Token<input name="token" type="password" required value="${esc(s.token)}" autocomplete="off" spellcheck="false"></label>
  <label class="fld">Labels signed as<input name="by" value="${esc(s.by)}" placeholder="Your name" autocomplete="name"></label>
  <div class="row2"><button class="btn primary" type="submit">Save and test connection</button><a class="btn" href="audit.html">Open the audit</a></div>
  <p id="out" role="status" class="note"></p>
</form>
<form class="sheet form" id="judge" novalidate aria-labelledby="h-judge"><h2 id="h-judge">Judge model and grading</h2>
  <p class="note">Runs your LLM judges and drafts evaluators. Its key is the workspace secret <span class="mono">JUDGE_KEY_${esc(s.ws.toUpperCase().replace(/-/g, "_"))}</span>, never set here.</p>
  <fieldset class="jf" disabled><div class="specrow"><label class="fld">Provider<select name="provider"><option value="">None, LLM judges off</option>${["stub", "anthropic", "openai", "openai-compatible"].map((x) => `<option>${x}</option>`).join("")}</select></label>
  <label class="fld">Model<input name="model" spellcheck="false" autocomplete="off"></label></div>
  <label class="fld">Base URL<input name="base_url" type="url" spellcheck="false" autocomplete="off" placeholder="Only for openai-compatible"></label>
  <label class="chk"><input type="checkbox" name="grading"> Grade new activity and new evaluator versions</label>
  <div class="row2"><button class="btn primary" type="submit">Save</button></div></fieldset>
  <p id="j-out" role="status" class="note">Loading</p>
</form>
<section class="sheet form" aria-labelledby="h-mcp"><h2 id="h-mcp">Use it from Claude Code</h2>
  <p class="note">Adds this workspace as an MCP server: Claude Code can search traces, draft and preview evaluators, and label results. Put your token where it says.</p>
  <div class="cmd"><pre id="mcp">${esc(mcpCmd(s))}</pre><button class="btn" type="button" id="copy">Copy</button></div>
  <p class="note" role="status" id="c-out">Add <span class="mono">--scope project</span> to share it through the repo's .mcp.json.</p>
</section>
<section class="sheet form" aria-labelledby="h-int"><h2 id="h-int">Integrations</h2>
  <div class="intg"><span class="intn"><b>HubSpot</b><small>Contacts, deals and stage changes become spans.</small></span><button class="btn" type="button" disabled aria-describedby="hs-n">Connect HubSpot</button></div>
  <p class="note" id="hs-n">Coming in this build.</p>
</section></div>`);

  const f = document.getElementById("f"), out = document.getElementById("out");
  f.addEventListener("input", () => { document.getElementById("mcp").textContent = mcpCmd({ base: f.elements.base.value || s.base, ws: f.elements.ws.value || s.ws }); });
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!f.reportValidity()) return;
    saveSettings(Object.fromEntries(new FormData(f)));
    out.className = "note"; out.textContent = "Testing";
    try {
      const m = await api.meta();
      out.innerHTML = `Connected. Server clock ${esc(exact(m.now))}, ${Object.values(m.log_rows).reduce((a, b) => a + b, 0)} log rows, grading backlog ${m.grading_backlog}.`;
      loadJudge();
    } catch (err) { out.className = "errline"; out.textContent = `${err.title}: ${err.detail || err.message}`; }
  });

  document.getElementById("copy").addEventListener("click", async () => {
    const c = document.getElementById("c-out");
    try { await navigator.clipboard.writeText(document.getElementById("mcp").textContent); c.textContent = "Copied. Replace <workspace token> before you run it."; }
    catch { c.textContent = "Copy was blocked; select the command and copy it."; }
  });

  const j = document.getElementById("judge"), jo = document.getElementById("j-out"), el = (n) => j.elements.namedItem(n);
  let ws = null;
  async function loadJudge() {
    try {
      ws = await api.wsSettings();
      el("provider").value = ws.judge?.provider || ""; el("model").value = ws.judge?.model || ""; el("base_url").value = ws.judge?.base_url || "";
      el("grading").checked = ws.grading === "on";
      j.querySelector(".jf").disabled = false; jo.className = "note"; jo.textContent = "";
    } catch (err) { jo.className = "errline"; jo.textContent = `${err.title}. ${err.detail || ""}`; }
  }
  j.addEventListener("submit", async (e) => {
    e.preventDefault();
    const provider = el("provider").value, model = el("model").value.trim() || (provider === "stub" ? "stub-rules-v1" : "");
    if (provider && !model) { jo.className = "errline"; jo.textContent = "Name the judge model."; return; }
    const judge = provider ? { provider, model, base_url: el("base_url").value.trim() || null } : null;
    jo.className = "note"; jo.textContent = "Saving";
    try { ws = (await api.putWsSettings({ ...ws, judge, grading: el("grading").checked ? "on" : "off" })).data; jo.textContent = "Saved."; }
    catch (err) { jo.className = "errline"; jo.textContent = `${err.title}. ${err.detail || ""}`; }
  });
  if (s.token) loadJudge(); else { jo.textContent = "Add the token above first."; }
});

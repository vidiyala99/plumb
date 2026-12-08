// Remote MCP server (owner 12:43: "use the portal through claude-code/mcp"). Streamable HTTP, JSON responses, no
// sessions, dual-era: modern requests (2026-07-28: per-request _meta + mirrored headers, server/discover) and legacy
// clients (2025-03-26 .. 2025-11-25: initialize handshake). Every tool is an internal request through the same route()
// as the REST API, with the caller's own bearer token: one implementation, two faces.
import { canonical, sha } from "./canon";
import { Ctx } from "./store";

type Row = any;
const MODERN = ["2026-07-28"], LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26"];
const SERVER = { name: "plumb", version: "1.2.0" };
const INSTRUCTIONS = "Traces, evaluators, monitors, experiments and a playground over one sales and GTM funnel log. " +
  "Each tool answers with the REST API's JSON (see the API's openapi.yaml). To add an evaluator: draft_evaluator -> preview_evaluator -> approve_evaluator. " +
  "To fill it from her CRM: ingest_schema, then ingest_rows in batches.";

// ---- tools: name -> REST request. Arguments are checked by the REST layer; here only shape and required keys.
const S = { type: "string" }, I = { type: "integer", minimum: 1 }, B = { type: "boolean" }, O = { type: "object" };
const page = { page: I, page_size: { type: "integer", minimum: 1, maximum: 100 } };
const many = { anyOf: [S, { type: "array", items: S }] };
const traceFilters = { project: S, q: S, rating: many, unrated: B, outcome: many, stage: many, evaluator_failing: S, alert: S,
  start_after: S, start_before: S };
type Req = { method: "GET" | "POST" | "PUT"; path: string; query?: string[]; body?: string[]; idem?: boolean };
type Tool = { name: string; description: string; props: Record<string, Row>; required: string[]; req: (a: Row) => Req };
const enc = encodeURIComponent;
const TOOLS: Tool[] = [
  { name: "search_traces", description: "Search leads (one trace per lead): filter by project, text, rating, outcome (meeting_14d, replied_30d, no_first_email, stalled_first_email, moving), stage, a failing evaluator or a monitor; sort and page.",
    props: { ...traceFilters, sort: S, ...page }, required: [], req: () => ({ method: "GET", path: "/traces", query: [...Object.keys(traceFilters), "sort", "page", "page_size"] }) },
  { name: "get_trace", description: "One lead's trace: every span (badge scan, emails, calls, LLM calls...) as a tree, with evaluator results and alerts on each span.",
    props: { trace_id: S }, required: ["trace_id"], req: (a) => ({ method: "GET", path: `/traces/${enc(a.trace_id)}` }) },
  { name: "get_stage_legs", description: "Time between funnel stages (entered -> email -> reply -> meeting -> deal) as quantiles, over the traces the filters select.",
    props: traceFilters, required: [], req: () => ({ method: "GET", path: "/stats/stage-legs", query: Object.keys(traceFilters) }) },
  { name: "list_alerts", description: "Monitor alerts (stalled leads), newest first.",
    props: { monitor: S, project: S, trace_id: S, after: S, before: S, ...page }, required: [], req: () => ({ method: "GET", path: "/alerts", query: ["monitor", "project", "trace_id", "after", "before", "page", "page_size"] }) },
  { name: "list_evaluators", description: "Every evaluator (built-in and hers) with pass rate, per-version results and agreement with her labels.",
    props: page, required: [], req: () => ({ method: "GET", path: "/evaluators", query: ["page", "page_size"] }) },
  { name: "get_evaluator_results", description: "One evaluator's results, newest first; passed=false gives the failing spans.",
    props: { name: S, passed: B, labelled: B, project: S, trace_id: S, after: S, before: S, ...page }, required: ["name"],
    req: (a) => ({ method: "GET", path: `/evaluators/${enc(a.name)}/results`, query: ["passed", "labelled", "project", "trace_id", "after", "before", "page", "page_size"] }) },
  { name: "get_timeseries", description: "A daily series: metric monitor_fires, evaluator_pass_rate or traces_started; group_by monitor, evaluator_version or rating.",
    props: { metric: S, group_by: S, project: S, after: S, before: S }, required: ["metric"], req: () => ({ method: "GET", path: "/timeseries", query: ["metric", "group_by", "project", "after", "before"] }) },
  { name: "list_experiments", description: "Experiments: a rule on a real leak replayed over past leads (acted vs ignored, meetings, p, verdict worked / did_not / running).",
    props: page, required: [], req: () => ({ method: "GET", path: "/experiments", query: ["page", "page_size"] }) },
  { name: "get_experiment", description: "One experiment: the rule, the cohort, the summary (arms, z, p, pipeline $ when it worked) and the verdict.",
    props: { experiment_id: S }, required: ["experiment_id"], req: (a) => ({ method: "GET", path: `/experiments/${enc(a.experiment_id)}` }) },
  { name: "get_experiment_rows", description: "An experiment's per-lead rows; arm = acted, ignored or open (window not closed).",
    props: { experiment_id: S, arm: S, ...page }, required: ["experiment_id"], req: (a) => ({ method: "GET", path: `/experiments/${enc(a.experiment_id)}/rows`, query: ["arm", "page", "page_size"] }) },
  { name: "get_context_docs", description: "Her context documents (ICP, pricing, messaging) that LLM judges and the drafter read.",
    props: {}, required: [], req: () => ({ method: "GET", path: "/context-docs" }) },
  { name: "set_context_docs", description: "Replace her context documents: docs = [{name, text}] (at most 20; 20,000 characters each).",
    props: { docs: { type: "array", items: O } }, required: ["docs"], req: () => ({ method: "PUT", path: "/context-docs", body: ["docs"] }) },
  { name: "get_eval_dataset", description: "One labelled dataset of her use cases: examples [{span_id, expected pass|fail, note}].",
    props: { name: S }, required: ["name"], req: (a) => ({ method: "GET", path: `/eval-datasets/${enc(a.name)}` }) },
  { name: "put_eval_dataset", description: "Create or replace a labelled dataset: examples = [{span_id, expected: pass|fail, note}] (span ids from get_trace).",
    props: { name: S, description: S, examples: { type: "array", items: O } }, required: ["name", "examples"],
    req: (a) => ({ method: "PUT", path: `/eval-datasets/${enc(a.name)}`, body: ["description", "examples"] }) },
  { name: "draft_evaluator", description: "Turn a requirement in plain words into an evaluator spec (a rule over span fields, or an LLM judge). Stores nothing.",
    props: { requirement: S, event_name: S, dataset: S }, required: ["requirement"], req: () => ({ method: "POST", path: "/evaluators/drafts", body: ["requirement", "event_name", "dataset"] }) },
  { name: "preview_evaluator", description: "Dry-run a spec over past spans (and agreement with a labelled dataset). Appends nothing.",
    props: { spec: O, name: S, dataset: S, limit: I }, required: ["spec"], req: () => ({ method: "POST", path: "/evaluators/preview", body: ["spec", "name", "dataset", "limit"] }) },
  { name: "approve_evaluator", description: "Approve a spec as the next version of her evaluator; every lead is re-graded with it, older versions and results stay. The same arguments again change nothing.",
    props: { name: S, spec: O, description: S, requirement: S, by: S, dataset: S, force: B, idempotency_key: S }, required: ["name", "spec", "description", "by"],
    req: () => ({ method: "POST", path: "/evaluators", body: ["name", "spec", "description", "requirement", "by", "dataset", "force"], idem: true }) },
  { name: "run_playground", description: "Re-run the follow-up prompt (v1 or v2) on one lead. provider stub needs no key; a live provider uses the X-Provider-Key header configured on this MCP server, never an argument.",
    props: { trace_id: S, prompt_version: S, provider: S, model: S, base_url: S, idempotency_key: S }, required: ["trace_id", "prompt_version", "provider", "model"],
    req: () => ({ method: "POST", path: "/playground/runs", body: ["trace_id", "prompt_version", "provider", "model", "base_url"], idem: true }) },
  { name: "ingest_schema", description: "How to write her CRM into this workspace: the draft row shape and one worked example per event (lead created, email sent and replied, meeting, stage change, deal). Read it before ingest_rows.",
    props: {}, required: [], req: () => ({ method: "GET", path: "/ingest/schema" }) },
  // no idempotency key: a draft's id hangs on its content, so the same rows again are duplicates that add nothing
  { name: "ingest_rows", description: "Append rows (drafts as ingest_schema shows) from her CRM, at most 1000 per call, oldest first. All or nothing: a rejection lists each bad row as rows[<index>] with the rule; fix those and send again. Re-sending the same rows adds nothing (counted as duplicates).",
    props: { rows: { type: "array", minItems: 1, maxItems: 1000, items: O } }, required: ["rows"], req: () => ({ method: "POST", path: "/ingest", body: ["rows"] }) },
  { name: "label_feedback", description: "Mark one evaluator result right or wrong (her labels calibrate the judges). The same arguments again change nothing.",
    props: { feedback_id: S, right: B, by: S, note: S, idempotency_key: S }, required: ["feedback_id", "right", "by"],
    req: (a) => ({ method: "POST", path: `/feedback/${enc(a.feedback_id)}/label`, body: ["right", "by", "note"], idem: true }) },
];
export const TOOL_NAMES = TOOLS.map((t) => t.name);
const toolList = () => TOOLS.map((t) => ({ name: t.name, description: t.description,
  inputSchema: { type: "object", properties: t.props, required: t.required, additionalProperties: false } }));

// ---- JSON-RPC over HTTP
const rpc = (status: number, body: Row) => new Response(JSON.stringify({ jsonrpc: "2.0", ...body }), { status, headers: { "content-type": "application/json" } });
const err = (status: number, id: Row, code: number, message: string, data?: Row) => rpc(status, { id, error: { code, message, ...(data ? { data } : {}) } });
const decodeName = (h: string) => { const m = /^=\?base64\?(.*)\?=$/.exec(h); return m ? new TextDecoder().decode(Uint8Array.from(atob(m[1]), (ch) => ch.charCodeAt(0))) : h; };

export async function mcp(req: Request, c: Ctx, url: URL, dispatch: (r: Request) => Promise<Response>): Promise<Response> {
  const origin = req.headers.get("origin");
  const allowed = (c.env.ALLOWED_ORIGINS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (origin && !allowed.includes(origin)) return err(403, null, -32600, "Origin not allowed");
  let m: Row;
  try { m = JSON.parse(await req.text()); } catch { return err(400, null, -32700, "Parse error"); }
  if (!m || typeof m !== "object" || Array.isArray(m) || m.jsonrpc !== "2.0" || typeof m.method !== "string") return err(400, m?.id ?? null, -32600, "Invalid request: one JSON-RPC request or notification per POST");
  if (!("id" in m)) return new Response(null, { status: 202 }); // notifications (notifications/initialized ...): accepted, nothing to do
  const id = m.id, params = m.params ?? {}, method = m.method;
  const asked = params?._meta?.["io.modelcontextprotocol/protocolVersion"], header = req.headers.get("mcp-protocol-version");
  const modern = typeof asked === "string";
  if (modern) {
    if (header !== asked) return err(400, id, -32020, `Header mismatch: MCP-Protocol-Version ${header ?? "(missing)"} does not match _meta protocolVersion ${asked}`);
    if (req.headers.get("mcp-method") !== method) return err(400, id, -32020, "Header mismatch: Mcp-Method is missing or does not match method");
    if (method === "tools/call" && decodeName(req.headers.get("mcp-name") ?? "") !== params.name) return err(400, id, -32020, "Header mismatch: Mcp-Name is missing or does not match params.name");
    if (!MODERN.includes(asked)) return err(400, id, -32022, "Unsupported protocol version", { supported: [...MODERN, ...LEGACY], requested: asked });
  } else if (method !== "initialize" && header !== null && !LEGACY.includes(header)) {
    return err(400, id, -32022, "Unsupported protocol version", { supported: [...MODERN, ...LEGACY], requested: header });
  }
  const ok = (result: Row) => rpc(200, { id, result: modern ? { resultType: "complete", ...result } : result });
  switch (method) {
    case "initialize": {
      const v = LEGACY.includes(params.protocolVersion) ? params.protocolVersion : LEGACY[0];
      return ok({ protocolVersion: v, capabilities: { tools: {} }, serverInfo: SERVER, instructions: INSTRUCTIONS });
    }
    case "server/discover":
      return ok({ supportedVersions: [...MODERN, ...LEGACY], capabilities: { tools: {} }, _meta: { "io.modelcontextprotocol/serverInfo": SERVER }, instructions: INSTRUCTIONS });
    case "ping": return ok({});
    case "tools/list": return ok({ tools: toolList() });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) return err(200, id, -32602, `Unknown tool: ${String(params.name)}`);
      const a = params.arguments ?? {};
      if (!a || typeof a !== "object" || Array.isArray(a)) return err(200, id, -32602, "arguments must be an object");
      const unknown = Object.keys(a).filter((k) => !(k in tool.props)), missing = tool.required.filter((k) => a[k] === undefined || a[k] === null);
      if (unknown.length || missing.length) {
        return ok({ content: [{ type: "text", text: [unknown.length ? `unknown argument(s): ${unknown.join(", ")}` : "", missing.length ? `missing: ${missing.join(", ")}` : ""].filter(Boolean).join("; ") }], isError: true });
      }
      const r = tool.req(a), target = new URL(`/v1/workspaces/${c.ws}${r.path}`, url);
      for (const k of r.query ?? []) {
        const v = a[k];
        if (v === undefined || v === null) continue;
        for (const x of Array.isArray(v) ? v : [v]) target.searchParams.append(k, String(x));
      }
      const headers: Record<string, string> = { authorization: req.headers.get("authorization")! };
      const key = req.headers.get("x-provider-key");
      if (key) headers["x-provider-key"] = key; // configured on the MCP server entry (claude mcp add --header), never a tool argument
      let body: string | undefined;
      if (r.body) {
        const b = Object.fromEntries(r.body.filter((k) => a[k] !== undefined).map((k) => [k, a[k]]));
        body = JSON.stringify(b);
        headers["content-type"] = "application/json";
        // the same arguments make the same key, so a repeated call replays instead of acting twice
        if (r.idem) headers["idempotency-key"] = a.idempotency_key ?? "mcp-" + (await sha(canonical({ tool: tool.name, ...b }))).slice(0, 40);
      }
      const res = await dispatch(new Request(target.toString(), { method: r.method, headers, body }));
      const text = await res.text();
      let structured: Row;
      try { structured = JSON.parse(text); } catch { structured = undefined; }
      return ok({ content: [{ type: "text", text }], ...(structured && typeof structured === "object" && !Array.isArray(structured) ? { structuredContent: structured } : {}),
        isError: res.status >= 400 });
    }
  }
  return err(modern ? 404 : 200, id, -32601, `Method not found: ${method}`);
}

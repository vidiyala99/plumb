// The one client for the Plumb API (api/openapi.yaml). Base URL, workspace and token live in localStorage,
// set in Settings. Every call is GET .../v1/workspaces/{ws}/<path> with a bearer token; errors are RFC 9457 problems.
const KEY = "gtm.settings";
// The Worker serves this portal, so the API is this origin (the Vite dev server proxies /v1 to `wrangler dev`).
const DEFAULTS = { base: location.origin, ws: "sample", token: "", by: "" };

export const settings = () => ({ ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || "{}") });
export const saveSettings = (s) => localStorage.setItem(KEY, JSON.stringify({ ...settings(), ...s }));
// The demo is the workspace named "sample". Every demo-only thing (banner, sample notes, saved demo answers, the demo's
// event) keys off this, never off what an API answer says, since a self-hosted Worker returns the same /meta notes.
export const onSample = () => settings().ws === "sample";

// One-click sign-in: a link like /#ws=sample&token=... stores them and wipes the fragment (a fragment is
// never sent to any server, so the token stays in this browser).
{
  const h = new URLSearchParams(location.hash.slice(1));
  if (h.get("token")) {
    saveSettings(Object.fromEntries(["base", "ws", "token", "by"].filter((k) => h.get(k)).map((k) => [k, h.get(k)])));
    history.replaceState(null, "", location.pathname + location.search);
  }
}

export class ApiError extends Error {
  constructor(status, title, detail) { super(detail || title); this.status = status; this.title = title; this.detail = detail; }
}

function url(path, params = {}) {
  const s = settings();
  const u = new URL(`${s.base.replace(/\/+$/, "")}/v1/workspaces/${encodeURIComponent(s.ws)}${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v == null || v === "") continue;
    for (const x of Array.isArray(v) ? v : [v]) u.searchParams.append(k, x);
  }
  return u;
}

async function call(method, path, { params, body, headers = {} } = {}) {
  const s = settings();
  let res;
  try {
    res = await fetch(url(path, params), {
      method, body: body && JSON.stringify(body),
      headers: { ...(s.token ? { authorization: `Bearer ${s.token}` } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers },
    });
  } catch {
    throw new ApiError(0, "API unreachable", `No answer from ${s.base}. Check the base URL in Settings and that the Worker is running.`);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.title || `HTTP ${res.status}`, data?.detail || "");
  return { status: res.status, data };
}

export const get = async (path, params) => (await call("GET", path, { params })).data;
// Writes return { status, data } so a caller can tell a first write (201) from an idempotent replay (200).
export const send = (method, path, body, headers) => call(method, path, { body, headers });

// Every page of a paged list (views are one workspace's leads, so a project is a few pages of 100).
export async function getAll(path, params = {}) {
  const first = await get(path, { ...params, page: 1, page_size: 100 });
  const rest = await Promise.all(Array.from({ length: Math.max(0, first.total_pages - 1) }, (_, i) => get(path, { ...params, page: i + 2, page_size: 100 })));
  return [first, ...rest].flatMap((p) => p.items);
}

// The key is made once per click by the caller and reused on retry, so a retried click appends at most one label.
export const label = (feedbackId, { right, by, note = null }, idempotencyKey) =>
  call("POST", `/feedback/${encodeURIComponent(feedbackId)}/label`, { body: { right, by, note }, headers: { "Idempotency-Key": idempotencyKey } });

export const api = {
  meta: () => get("/meta"),
  projects: (p) => get("/projects", p),
  project: (name) => get(`/projects/${encodeURIComponent(name)}`),
  traces: (p) => get("/traces", p),
  allTraces: (p) => getAll("/traces", p),
  trace: (id) => get(`/traces/${encodeURIComponent(id)}`),
  allAccounts: (p) => getAll("/accounts", p), // accounts with their leads nested (the Accounts page)
  span: (id) => get(`/spans/${encodeURIComponent(id)}`),
  evaluators: (p) => get("/evaluators", p),
  evaluator: (name) => get(`/evaluators/${encodeURIComponent(name)}`),
  results: (name, p) => get(`/evaluators/${encodeURIComponent(name)}/results`, p),
  monitors: (p) => get("/monitors", p),
  alerts: (p) => get("/alerts", p),
  experiments: (p) => get("/experiments", p),
  experiment: (id) => get(`/experiments/${encodeURIComponent(id)}`),
  experimentRows: (id, p) => get(`/experiments/${encodeURIComponent(id)}/rows`, p),
  queues: (p) => get("/annotation-queues", p),
  queueItems: (name, p) => get(`/annotation-queues/${encodeURIComponent(name)}/items`, p),
  stageLegs: (p) => get("/stats/stage-legs", p),
  timeseries: (p) => get("/timeseries", p),
  // bring-your-own evals (api 1.2.0)
  contextDocs: () => get("/context-docs"),
  putContextDocs: (docs) => send("PUT", "/context-docs", { docs }),
  evalDatasets: (p) => get("/eval-datasets", p),
  evalDataset: (name) => get(`/eval-datasets/${encodeURIComponent(name)}`),
  putEvalDataset: (name, body) => send("PUT", `/eval-datasets/${encodeURIComponent(name)}`, body),
  draft: (body) => send("POST", "/evaluators/drafts", body),
  preview: (body) => send("POST", "/evaluators/preview", body),
  approve: (body, idempotencyKey) => send("POST", "/evaluators", body, { "Idempotency-Key": idempotencyKey }),
  wsSettings: () => get("/settings"),
  putWsSettings: (body) => send("PUT", "/settings", body),
  playgroundRuns: (p) => get("/playground/runs", p),
  channels: () => get("/channels"), // channel funnels, warnings, signals, fixes; every $ = units x usd_per_unit
  hubspot: () => get("/connectors/hubspot"),
  connectHubspot: (token) => send("POST", "/connectors/hubspot/token", { token }),
  backfillHubspot: () => send("POST", "/connectors/hubspot/backfill"),
  // The provider key rides only in X-Provider-Key for this one request; it is never stored here or sent in a body.
  runPlayground: (body, providerKey, idempotencyKey) => send("POST", "/playground/runs", body,
    { "Idempotency-Key": idempotencyKey, ...(providerKey ? { "X-Provider-Key": providerKey } : {}) }),
};

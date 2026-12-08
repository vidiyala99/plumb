// Shell, names and formatting shared by every screen.
import { api, settings, ApiError } from "./api.js";

// Plain-language names, ids shown beside them in mono. The API has no display names yet (see the build report);
// anything not listed here shows its id.
export const NAMES = {
  monitor: {
    hot_no_reply_48h: "Hot lead, no reply in 2 days",
    trial_no_touch_72h: "Trial started, no email in 3 days",
    no_show_not_rebooked_24h: "No-show not rebooked in a day",
  },
  evaluator: {
    followup_24h: "First email within 24 h",
    reply_answered: "Reply got its question answered",
    demo_covered_booth_pain: "Demo spoke to the booth pain",
    grounded_in_inputs: "Research summary sticks to sources",
    persona_match: "First email pitched at their role",
  },
  project: { "reinvent-2026": "AWS re:Invent 2026", "kubecon-2026": "KubeCon NA 2026", "inbound-selfserve": "Inbound self-serve" },
  span: {
    lead: "Lead journey", badge_scan: "Badge scan", booth_note: "Booth note", "crm:contact_created": "Contact created",
    "crm:stage_changed": "Stage changed", "crm:deal_created": "Deal created", "llm:research-agent": "Research agent",
    "llm:ai-sdr": "AI SDR draft", "llm:playground": "Playground run", "email:sent": "Email sent", "email:replied": "Reply received",
    "email:opened": "Email opened", "email:received": "Email received", "product:signup": "Signed up",
    "product:repo_connected": "Repo connected", "product:trial_started": "Trial started", "meeting:booked": "Meeting booked",
    "meeting:no_show": "No-show", "meeting:held": "Meeting held", call: "Call", demo: "Demo", support_chat: "Support chat",
    page_view: "Page view", identity: "Identity match",
  },
  source: {
    socio: "Booth scanner", hubspot: "HubSpot", gmail: "Gmail", "llm-log": "LLM", segment: "Product",
    "google-calendar": "Calendar", "call-recorder": "Call recorder", playground: "Playground",
  },
  stage: { source: "Channel", entered: "Entered", email: "First email", reply: "Replied", meeting: "Meeting", deal: "Deal" },
  // HubSpot's original traffic source (trace.channel.source).
  channel: {
    ORGANIC_SEARCH: "Organic search", PAID_SEARCH: "Paid search", EMAIL_MARKETING: "Email marketing", SOCIAL_MEDIA: "Social",
    REFERRALS: "Referrals", OTHER_CAMPAIGNS: "Other campaigns", DIRECT_TRAFFIC: "Direct", OFFLINE: "Offline", PAID_SOCIAL: "Paid social",
    AI_REFERRALS: "AI referrals", unknown: "No source",
  },
  outcome: {
    meeting_14d: "Meeting within 14 days", replied_30d: "Replied, no meeting", moving: "Emailed, still in 48 h",
    stalled_first_email: "Emailed, stalled", no_first_email: "Never emailed",
  },
};
export const nm = (kind, id) => NAMES[kind][id] || id;
// Her own evaluators have no built-in name; their description (her words) is the name.
export const evName = (e) => NAMES.evaluator[e.name] || (e.custom ? e.description : e.name);

export let NOW = new Date();
export const setNow = (iso) => { NOW = new Date(iso); };
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
export const exact = (iso) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" }) + " UTC";
export const rel = (iso) => {
  const h = (NOW - new Date(iso)) / 36e5;
  if (h < 0) return "in " + dur(-h);
  if (h < 1) return Math.max(1, Math.round(h * 60)) + " min ago";
  if (h < 24) return Math.round(h) + " h ago";
  const d = Math.round(h / 24);
  return d < 45 ? d + " d ago" : Math.round(d / 30) + " mo ago";
};
// Server prose (alert reasons) carries raw ISO times; show them the way every other time on screen reads.
export const prose = (s) => esc(s).replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/g, (m) => exact(m)).replace(/(\d{4}-\d\d-\d\d) (\d\d:\d\d) UTC/g, (_, d, t) => exact(`${d}T${t}:00Z`));
export const time = (iso) => `<time datetime="${iso}" title="${exact(iso)}">${rel(iso)}</time>`;
export const dur = (h) => {
  if (h == null) return "none";
  if (h < 1 / 60) return Math.round(h * 3600) + " s";
  if (h < 1) return Math.round(h * 60) + " min";
  if (h < 48) return Math.round(h) + " h";
  const d = Math.floor(h / 24), r = Math.round(h - d * 24);
  return d + " d" + (r ? " " + r + " h" : "");
};
export const secs = (s) => (s < 60 ? (Math.round(s * 100) / 100) + " s" : dur(s / 3600));
export const money = (x) => (x < 0.01 ? "$" + x.toFixed(4) : "$" + x.toFixed(2));
export const pct = (r) => (r == null ? "n/a" : Math.round(r * 100) + "%");
export const dayLabel = (d) => new Date(d.length === 10 ? d + "T12:00:00Z" : d).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
export const q = () => new URLSearchParams(location.search);
export const withParams = (patch, base = location.search) => {
  const p = new URLSearchParams(base);
  for (const [k, v] of Object.entries(patch)) v == null ? p.delete(k) : p.set(k, v);
  const s = p.toString();
  return s ? "?" + s : location.pathname.split("/").pop() || "./";
};
// Layout width without the scrollbar, so SVG charts drawn at this width are never scaled below their 12px text.
export const vw = () => document.documentElement.clientWidth;
export const narrow = () => vw() < 600;
export const project = () => q().get("project") || "reinvent-2026";

// Page and rows from the URL (prefix lets one screen hold several paged lists); the server pages, we only render.
export function pageParams(prefix = "", rows = 10) {
  const p = q();
  return { page: Math.max(1, +p.get(prefix + "page") || 1), page_size: Math.min(100, +p.get(prefix + "rows") || rows) };
}
export function pager(res, { prefix = "", options = [10, 25, 50], hash = "" } = {}) {
  const { page, page_size: per, total, total_pages } = res;
  const pages = Math.max(1, total_pages);
  const from = total ? (page - 1) * per + 1 : 0, to = Math.min(total, page * per);
  const link = (n, label, dis) => dis ? `<span class="pg-btn" aria-disabled="true">${label}</span>` : `<a class="pg-btn" href="${withParams({ [prefix + "page"]: n })}${hash}">${label}</a>`;
  const sel = `<label class="pg-rows">Rows <select data-rows="${prefix}" data-hash="${hash}">${options.map((o) => `<option${o === per ? " selected" : ""}>${o}</option>`).join("")}</select></label>`;
  return `<nav class="pager" aria-label="Pagination">${sel}<span class="pg-count">${from}-${to} of ${total}</span>${link(page - 1, "Previous", page <= 1)}<span class="pg-of">Page ${Math.min(page, pages)} of ${pages}</span>${link(page + 1, "Next", page >= pages)}</nav>`;
}
document.addEventListener("change", (e) => {
  const s = e.target.closest("select[data-rows]");
  if (s) location.href = withParams({ [s.dataset.rows + "page"]: 1, [s.dataset.rows + "rows"]: s.value }) + s.dataset.hash;
});

const NAV = [
  ["Audit", "audit.html"], ["Projects", "index.html"], ["Traces", "traces.html"], ["Evaluators", "evaluators.html"], ["Monitors", "monitors.html"],
  ["Datasets", "datasets.html"], ["Experiments", "experiments.html"], ["Annotation", "annotation.html"], ["Playground", "playground.html"],
];
let meta = null;
// Draws the top bar and main; returns meta (server clock, honest limits). The body arrives via render().
export async function shell(active) {
  const proj = project();
  document.body.innerHTML = `
<a class="skip" href="#main">Skip to content</a>
<header class="top"><div class="row">
  <a class="brand" href="audit.html?project=${proj}"><svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M2 3 L7 8 L11 8 L16 15" fill="none" stroke="#c3341b" stroke-width="2.5"/><path d="M2 3 L9 3 L16 9" fill="none" stroke="#eef1ec" stroke-width="1.5"/></svg><span>Plumb</span></a>
  <nav aria-label="Main" class="mainnav">${NAV.map(([l, h, hash = ""]) => `<a href="${h}?project=${proj}${hash}"${l === active ? ' aria-current="page"' : ""}>${l} <span class="n" data-n="${l}"></span></a>`).join("")}</nav>
  <div class="act"><span class="tag" id="sample" hidden>Sample data</span><a class="btn ghost" href="settings.html?project=${proj}"${active === "Settings" ? ' aria-current="page"' : ""}>Settings</a></div>
</div></header>
<main id="main"><div class="skel" aria-busy="true" aria-label="Loading"><i></i><i></i><i></i></div></main>`;
  // Sticky table heads sit under the top bar, whose height changes when the phone nav wraps.
  const top = document.querySelector(".top");
  new ResizeObserver(() => document.documentElement.style.setProperty("--top", top.offsetHeight + "px")).observe(top);
  if (active === "Settings") return null;
  try {
    meta = await api.meta();
  } catch (e) { fail(e); throw e; }
  setNow(meta.now);
  const tag = document.getElementById("sample");
  if (meta.limits[0]?.startsWith("Sample data")) { tag.hidden = false; tag.title = meta.limits[0]; }
  counts();
  return meta;
}
// Nav counts fill in after the screen; a failure leaves them blank.
async function counts() {
  const set = (l, n) => { const e = document.querySelector(`[data-n="${l}"]`); if (e) e.textContent = n; };
  const [p, e, a, qs, ds] = await Promise.allSettled([api.projects({ page_size: 1 }), api.evaluators({ page_size: 1 }), api.alerts({ page_size: 1 }), api.queues(), api.evalDatasets({ page_size: 1 })]);
  if (p.value) set("Projects", p.value.total);
  if (e.value) set("Evaluators", e.value.total);
  if (a.value) set("Monitors", a.value.total);
  if (qs.value) set("Annotation", qs.value.items.reduce((s, x) => s + x.pending, 0));
  if (ds.value) set("Datasets", ds.value.total);
}
export const render = (html) => { document.getElementById("main").innerHTML = html; };
export const limits = (i = [0]) => (meta ? `<p class="note foot">${i.map((k) => esc(meta.limits[k] || "")).join(" ")}</p>` : "");

export function fail(e) {
  const s = settings();
  const fix = e instanceof ApiError && (e.status === 401 || e.status === 0)
    ? `<a class="btn primary" href="settings.html">Open Settings</a>` : `<a class="btn" href="${location.href}">Try again</a>`;
  const what = e instanceof ApiError ? `${esc(e.title)}${e.status ? ` (${e.status})` : ""}` : "This screen failed to draw";
  const main = document.getElementById("main");
  if (main) main.innerHTML = `<section class="sheet problem" role="alert"><h1>${what}</h1><p>${esc(e.detail || e.message)}</p><p class="note">API ${esc(s.base)}, workspace <span class="mono">${esc(s.ws)}</span></p>${fix}</section>`;
  if (!(e instanceof ApiError)) console.warn(e);
}
// Runs one screen: shell, then the screen's async body; any error becomes a problem block with the way out.
export async function run(active, body) {
  let m;
  try { m = await shell(active); } catch { return; }
  try { await body(m); } catch (e) { fail(e); }
}

export const grade = (f) => `<span class="grade${f.passed ? "" : " bad"}" title="${esc(f.rationale)}">${esc(nm("evaluator", f.evaluator))}: ${f.passed ? "pass" : "fail"} <small>v${esc(f.version)}, ${f.kind === "code" ? "code" : "judge"}${f.label ? `, you: ${f.label.right ? "right" : "wrong"}` : ""}</small></span>`;

// Charts draw at their slot's measured width (so SVG text stays at its 12px) and redraw when that width changes
// (window resize, rotation, scrollbar appearing). `draws` maps a slot's data-chart key to (width) => html.
export function mountCharts(draws) {
  const slots = [...document.querySelectorAll("[data-chart]")].filter((el) => draws[el.dataset.chart]);
  const drawn = new Map();
  const draw = () => slots.forEach((el) => {
    const w = Math.floor(el.clientWidth), key = w + (narrow() ? "n" : "w");
    if (!w || drawn.get(el) === key) return;
    drawn.set(el, key);
    el.innerHTML = draws[el.dataset.chart](w);
  });
  draw();
  let t;
  const ro = new ResizeObserver(() => { clearTimeout(t); t = setTimeout(draw, 80); });
  slots.forEach((el) => ro.observe(el));
}

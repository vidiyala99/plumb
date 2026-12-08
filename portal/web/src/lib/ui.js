// Shell, names and formatting shared by every screen. Look and encodings: portal/design/b (direction B, Timetable).
// Pure helpers only (names, time, numbers, URL params, the string pager charts.js uses); the React shell owns the page.
import { onSample } from "./api.js";

// Plain-language names, ids shown beside them in mono. The API has no display names yet (see the build report);
// anything not listed here shows its id.
export const NAMES = {
  monitor: {
    hot_no_reply_48h: "Hot lead, no reply in 2 days",
    trial_no_touch_72h: "Trial started, no email in 3 days",
    no_show_not_rebooked_24h: "No-show not rebooked in a day",
  },
  evaluator: {
    reply_answered: "Reply got its question answered",
    demo_covered_booth_pain: "Demo spoke to the booth pain",
    grounded_in_inputs: "Research summary sticks to sources",
    persona_match: "Outreach draft pitched at their role",
    icp_fit: "Account grade matches your ICP",
    grounded_personalization: "Personal line comes from this lead",
    reply_classified: "Reply sorted into the right class",
    right_owner: "Reply routed to the account owner",
    no_false_promise: "Answer promises nothing false",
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
// Records built on the rejected "first email within 24 h" premise (owner 2026-12-07 22:47-22:52) that the deployed API
// still returns. shortcut: hidden by id on Evaluators and Experiments; delete once the data lane's sample is deployed.
export const REJECTED = new Set(["followup_24h", "dc_b68b3cb5d438bab430cd"]);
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
  return s ? "?" + s : location.pathname;
};
// Layout width without the scrollbar, so SVG charts drawn at this width are never scaled below their 12px text.
export const vw = () => document.documentElement.clientWidth;
export const narrow = () => vw() < 600;
// No default event on her own workspace (every lead shows); the demo opens on its sample event.
export const project = () => q().get("project") || (onSample() ? "reinvent-2026" : "");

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
// The router installs its navigate here, so the rows select inside string-built HTML changes the URL without a reload.
let go = (u) => { location.href = u; };
export const setGo = (f) => { go = f; };
document.addEventListener("change", (e) => {
  const s = e.target.closest("select[data-rows]");
  if (s) go(withParams({ [s.dataset.rows + "page"]: 1, [s.dataset.rows + "rows"]: s.value }) + s.dataset.hash);
});

export const grade = (f) => `<span class="grade${f.passed ? "" : " bad"}" title="${esc(f.rationale)}">${esc(nm("evaluator", f.evaluator))}: ${f.passed ? "pass" : "fail"} <small>v${esc(f.version)}, ${f.kind === "code" ? "code" : "judge"}${f.label ? `, you: ${f.label.right ? "right" : "wrong"}` : ""}</small></span>`;

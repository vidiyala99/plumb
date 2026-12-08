// Plain names for the API's tool slugs, shared by the pages and lib/growth.ts (pure, so it runs under node).
const TOOL: Record<string, string> = { "hubspot-web": "HubSpot (site)", "hubspot-marketing": "HubSpot (email)", "sales-navigator": "Sales Navigator", bombora: "Bombora", apollo: "Apollo", "google-ads": "Google Ads", plausible: "Plausible" };
export const toolName = (t: string | null) => (t ? TOOL[t] || t : null);
/** An API action sentence in plain words: tool slugs become their names, campaign slugs (a digit or 2+ hyphens:
 *  ai-code-review-q4, q4-platform-leaders) become words. shortcut: a one-hyphen slug with no digit (devex-newsletter)
 *  stays as sent, since it cannot be told from an English compound (follow-up); send campaign names in params to fix. */
export const plain = (s: string) => s.replace(/\b[a-z0-9]+(?:-[a-z0-9]+)+\b|\b[a-z]+\b/g, (w) =>
  TOOL[w] ?? (/\d/.test(w) && w.includes("-") || (w.match(/-/g) ?? []).length >= 2 ? w.replace(/-/g, " ").replace(/\bai\b/g, "AI").replace(/\bq(\d)\b/g, "Q$1") : w));
